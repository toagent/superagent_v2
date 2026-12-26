import { Database } from 'bun:sqlite';
import { parseLedger } from './ledger';
import { readPolicyAttempts, indexPolicyAttempts } from '@archon/workflows/provider-attempts';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { home } from './config';
import {
  MUTABLE_RUN_STATUSES,
  type StateAsk,
  type StateRun,
  deriveLedgerDisposition,
  deriveRunStatus,
  openStateDb,
  readEngineRunStatuses,
  sourceHash,
  upsertAsk,
  upsertRun,
  withStateTransaction,
} from './state-db';

const now = (): string => new Date().toISOString();
const valueText = (value: unknown, fallback: string): string =>
  typeof value === 'string' ? value : fallback;
const STATUS_TX_BATCH = 200;
const MUTABLE_SQL = MUTABLE_RUN_STATUSES.map(s => `'${s}'`).join(',');
const parseStoredLedger = (raw: string, archonRunId: string): Record<string, unknown> => {
  try {
    const p = JSON.parse(raw) as unknown;
    return p && typeof p === 'object' && !Array.isArray(p)
      ? (p as Record<string, unknown>)
      : { archon_run_id: archonRunId };
  } catch {
    return { archon_run_id: archonRunId };
  }
};

export function importState(path = join(home().sa, 'state.db')): { runs: number; asks: number } {
  const { sa, archon } = home();
  const runDir = join(sa, 'runs'),
    files = existsSync(runDir) ? [...new Bun.Glob('*.json').scanSync(runDir)] : [];
  const asksPath = join(sa, 'asks.json'),
    archive = join(archon, 'archon.db');
  const readDb = openStateDb(path);
  let sources: Map<string, number>;
  let candidates: { run_id: string; archon_run_id: string; status: string; ledger_json: string }[];
  try {
    const rows = readDb.query('SELECT source_path,source_mtime FROM state_sources').all() as {
      source_path: string;
      source_mtime: number;
    }[];
    sources = new Map(rows.map(r => [r.source_path, r.source_mtime]));
    candidates = readDb
      .query(
        `SELECT run_id,archon_run_id,status,ledger_json FROM runs WHERE status IN (${MUTABLE_SQL})`
      )
      .all() as typeof candidates;
  } finally {
    readDb.close();
  }
  const unreadable: [string, string][] = [];
  const imported = files.flatMap(name => {
    const source = join(runDir, name),
      mtimeMs = statSync(source).mtimeMs;
    if (sources.get(source) === mtimeMs) return [];
    const content = readFileSync(source, 'utf8'),
      id = name.slice(0, -5);
    try {
      const value = parseLedger(id, content) as unknown as Record<string, unknown>;
      return [
        { id, source, mtimeMs, content, value, archonRunId: valueText(value.archon_run_id, id) },
      ];
    } catch (error) {
      unreadable.push([id, String(error)]);
      return [];
    }
  });
  const importedIds = new Set(imported.map(i => i.id));
  const lookupIds = imported.filter(i => !deriveLedgerDisposition(i.value)).map(i => i.archonRunId);
  const parsedCandidates = candidates
    .filter(row => !importedIds.has(row.run_id))
    .map(row => {
      const ledger = parseStoredLedger(row.ledger_json, row.archon_run_id);
      if (!deriveLedgerDisposition(ledger)) lookupIds.push(row.archon_run_id);
      return { row, ledger };
    });
  const engineStatuses = lookupIds.length ? readEngineRunStatuses(lookupIds, archon) : null;
  let asks = 0;
  const legacy: string[] = [];
  withStateTransaction(db => {
    db.run("UPDATE unreadable_ledgers SET error='' WHERE error!=''");
    for (const [id, err] of unreadable)
      db.run('INSERT OR REPLACE INTO unreadable_ledgers VALUES (?,?)', [id, err]);
    const ts = now();
    for (const item of imported) {
      const run: StateRun = {
        run_id: item.id,
        archon_run_id: item.archonRunId,
        repo: valueText(item.value.repo, ''),
        branch: valueText(item.value.branch, ''),
        workflow: valueText(item.value.workflow, ''),
        started_at: typeof item.value.started_at === 'string' ? item.value.started_at : null,
        status: deriveRunStatus(item.value, engineStatuses?.get(item.archonRunId)),
        ledger_json: item.content,
        source_mtime: item.mtimeMs,
        source_hash: sourceHash(item.content),
        updated_at: ts,
      };
      upsertRun(db, run);
      legacy.push(run.archon_run_id);
      db.query(
        `INSERT INTO state_sources(source_path, source_mtime, source_hash, imported_at) VALUES(?,?,?,?)
        ON CONFLICT(source_path) DO UPDATE SET source_mtime=excluded.source_mtime, source_hash=excluded.source_hash, imported_at=excluded.imported_at`
      ).run(item.source, run.source_mtime, run.source_hash, ts);
    }
    asks = syncAsks(db, asksPath);
  }, path);
  const updates = parsedCandidates.flatMap(({ row, ledger }) => {
    const next = deriveRunStatus(ledger, engineStatuses?.get(row.archon_run_id));
    if (engineStatuses === null && next === 'unknown' && row.status !== 'unknown') return [];
    return next !== row.status
      ? [{ run_id: row.run_id, archon_run_id: row.archon_run_id, prev: row.status, next }]
      : [];
  });
  for (let i = 0; i < updates.length; i += STATUS_TX_BATCH) {
    const chunk = updates.slice(i, i + STATUS_TX_BATCH);
    withStateTransaction(db => {
      const ts = now();
      const stmt = db.query(
        'UPDATE runs SET status=?, updated_at=? WHERE run_id=? AND archon_run_id=? AND status=?'
      );
      for (const u of chunk) stmt.run(u.next, ts, u.run_id, u.archon_run_id, u.prev);
    }, path);
  }
  if (legacy.length) {
    const roots = new Map<string, string>();
    if (existsSync(archive)) {
      let engine: Database | undefined;
      try {
        engine = new Database(archive, { readonly: true });
        if (
          engine
            .query(
              "SELECT 1 FROM pragma_table_info('remote_agent_workflow_runs') WHERE name='output_root'"
            )
            .get()
        )
          for (const row of engine
            .query<
              { id: string; output_root: string },
              []
            >('SELECT id,output_root FROM remote_agent_workflow_runs WHERE output_root IS NOT NULL')
            .all())
            roots.set(row.id, row.output_root);
      } catch {
        /* archon.db 不可读时跳过 output_root 回溯，不中断主同步流程。 */
      } finally {
        engine?.close();
      }
    }
    for (const id of legacy) {
      const dir = join(roots.get(id) ?? archon, 'artifacts', 'runs', id);
      if (existsSync(join(dir, 'policy-attempts.json')))
        indexPolicyAttempts(dir, readPolicyAttempts(dir), undefined, path);
    }
  }
  return { runs: imported.length, asks };
}

type Db = import('bun:sqlite').Database;
export function syncAsks(db: Db, file = join(home().sa, 'asks.json')) {
  if (!existsSync(file)) return 0;
  const stamp = statSync(file).mtimeMs;
  if (
    db.query('SELECT 1 FROM state_sources WHERE source_path=? AND source_mtime=?').get(file, stamp)
  )
    return 0;
  const content = readFileSync(file, 'utf8');
  const hash = sourceHash(content);
  if (db.query('SELECT 1 FROM state_sources WHERE source_path=? AND source_hash=?').get(file, hash))
    return 0;
  const value = JSON.parse(content) as Record<string, Record<string, unknown>>;
  db.run("UPDATE asks SET status='removed'");
  for (const [key, ask] of Object.entries(value)) {
    const [run_id, hold = ''] = key.split(':');
    upsertAsk(db, {
      key,
      run_id,
      hold,
      status: valueText(ask.status, 'unknown'),
      ask_json: JSON.stringify(ask),
      generation: typeof ask.generation === 'number' ? ask.generation : null,
      updated_at: now(),
    });
  }
  db.run('INSERT OR REPLACE INTO state_sources VALUES (?,?,?,?)', [file, stamp, hash, now()]);
  return Object.keys(value).length;
}

export function stateAsks<T>(db: Db): Record<string, T> {
  return Object.fromEntries(
    (
      db
        .query("SELECT key,ask_json FROM asks WHERE status!='removed' ORDER BY rowid")
        .all() as StateAsk[]
    ).map(row => [row.key, JSON.parse(row.ask_json) as T])
  );
}

export function ensureStateImported(): void {
  importState();
}

export function stateLedgers() {
  importState();
  const db = openStateDb();
  try {
    return (
      db
        .query(
          "SELECT run_id,ledger_json,source_hash FROM runs WHERE run_id NOT IN (SELECT run_id FROM unreadable_ledgers WHERE error<>'') ORDER BY run_id"
        )
        .all() as StateRun[]
    ).map(row => ({
      ledger: JSON.parse(row.ledger_json) as import('./ledger').Ledger,
      stamp: row.source_hash,
    }));
  } finally {
    db.close();
  }
}

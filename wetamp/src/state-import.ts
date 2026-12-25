import { Database } from 'bun:sqlite';
import { parseLedger } from './ledger';
import {
  readPolicyAttempts,
  indexPolicyAttempts,
} from '../../packages/workflows/src/provider-attempts';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { home } from './config';
import {
  type StateAsk,
  openStateDb,
  sourceHash,
  upsertAsk,
  upsertRun,
  withStateTransaction,
  type StateRun,
} from './state-db';

const now = (): string => new Date().toISOString();
const valueText = (value: unknown, fallback: string): string =>
  typeof value === 'string' ? value : fallback;

export function importState(path = join(home().sa, 'state.db')): { runs: number; asks: number } {
  const sa = home().sa;
  const runDir = join(sa, 'runs');
  const files = existsSync(runDir) ? [...new Bun.Glob('*.json').scanSync(runDir)] : [];
  const asksPath = join(sa, 'asks.json');
  let runs = 0;
  let asks = 0;
  const legacy: string[] = [];
  const archive = join(home().archon, 'archon.db');
  withStateTransaction(db => {
    const sources = new Map(
      (
        db.query('SELECT source_path,source_mtime FROM state_sources').all() as {
          source_path: string;
          source_mtime: number;
        }[]
      ).map(r => [r.source_path, r.source_mtime])
    );
    db.run("UPDATE unreadable_ledgers SET error='' WHERE error!=''");
    for (const name of files) {
      const source = join(runDir, name);
      const stat = statSync(source);
      if (sources.get(source) === stat.mtimeMs) continue;
      const content = readFileSync(source, 'utf8');
      let value: Record<string, unknown>;
      const id = name.slice(0, -5);
      try {
        value = parseLedger(id, content) as unknown as Record<string, unknown>;
      } catch (error) {
        db.run('INSERT OR REPLACE INTO unreadable_ledgers VALUES (?,?)', [id, String(error)]);
        continue;
      }
      const run: StateRun = {
        run_id: id,
        archon_run_id: valueText(value.archon_run_id, id),
        repo: valueText(value.repo, ''),
        branch: valueText(value.branch, ''),
        workflow: valueText(value.workflow, ''),
        started_at: typeof value.started_at === 'string' ? value.started_at : null,
        status: valueText(value.status, 'unknown'),
        ledger_json: content,
        source_mtime: stat.mtimeMs,
        source_hash: sourceHash(content),
        updated_at: now(),
      };
      upsertRun(db, run);
      legacy.push(run.archon_run_id);
      db.query(
        `INSERT INTO state_sources(source_path, source_mtime, source_hash, imported_at) VALUES(?,?,?,?)
        ON CONFLICT(source_path) DO UPDATE SET source_mtime=excluded.source_mtime, source_hash=excluded.source_hash, imported_at=excluded.imported_at`
      ).run(source, run.source_mtime, run.source_hash, now());
      runs++;
    }
    asks = syncAsks(db, asksPath);
  }, path);
  if (legacy.length) {
    const roots = new Map<string, string>();
    if (existsSync(archive)) {
      const engine = new Database(archive, { readonly: true });
      try {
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
      } finally {
        engine.close();
      }
    }
    for (const id of legacy) {
      const dir = join(roots.get(id) ?? home().archon, 'artifacts', 'runs', id);
      if (existsSync(join(dir, 'policy-attempts.json')))
        indexPolicyAttempts(dir, readPolicyAttempts(dir), undefined, path);
    }
  }
  return { runs, asks };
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

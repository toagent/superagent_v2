import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { home } from './config';
import {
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
  withStateTransaction(db => {
    for (const name of files) {
      const source = join(runDir, name);
      const content = readFileSync(source, 'utf8');
      const value = JSON.parse(content) as Record<string, unknown>;
      if (typeof value.run_id !== 'string') continue;
      const stat = statSync(source);
      const run: StateRun = {
        run_id: value.run_id,
        archon_run_id: valueText(value.archon_run_id, value.run_id),
        repo: valueText(value.repo, ''),
        branch: valueText(value.branch, ''),
        workflow: valueText(value.workflow, ''),
        started_at: typeof value.started_at === 'string' ? value.started_at : null,
        status: valueText(value.status, 'unknown'),
        ledger_json: content,
        source_mtime: Math.trunc(stat.mtimeMs),
        source_hash: sourceHash(content),
        updated_at: now(),
      };
      const old = db
        .query('SELECT source_mtime, source_hash FROM state_sources WHERE source_path=?')
        .get(source) as { source_mtime: number; source_hash: string } | null;
      if (old?.source_mtime === run.source_mtime && old.source_hash === run.source_hash) continue;
      upsertRun(db, run);
      db.query(
        `INSERT INTO state_sources(source_path, source_mtime, source_hash, imported_at) VALUES(?,?,?,?)
        ON CONFLICT(source_path) DO UPDATE SET source_mtime=excluded.source_mtime, source_hash=excluded.source_hash, imported_at=excluded.imported_at`
      ).run(source, run.source_mtime, run.source_hash, now());
      runs++;
    }
    if (existsSync(asksPath)) {
      const content = readFileSync(asksPath, 'utf8');
      const value = JSON.parse(content) as Record<string, Record<string, unknown>>;
      for (const [key, ask] of Object.entries(value)) {
        const parts = key.split(':');
        upsertAsk(db, {
          key,
          run_id: parts[0] ?? key,
          hold: parts[1] ?? '',
          status: valueText(ask.status, 'unknown'),
          ask_json: JSON.stringify(ask),
          generation: typeof ask.generation === 'number' ? ask.generation : null,
          updated_at: now(),
        });
        asks++;
      }
    }
  }, path);
  return { runs, asks };
}

export function ensureStateImported(): void {
  const path = join(home().sa, 'state.db');
  if (!existsSync(path)) importState(path);
  else openStateDb(path).close();
}

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { RunView } from './archon';
import { executionAdmissionLock } from '@archon/workflows/execution-lifecycle';
import { confined } from './board/workflow';
import { home, writeAtomic } from './config';
import type { Ledger } from './cli';
import {
  deriveLedgerDisposition,
  deriveRunStatus,
  getStateRun,
  readEngineRunStatuses,
  sourceHash,
  stateDbPath,
  withStateTransaction,
  upsertRun,
} from './state-db';
export type { Ledger } from './cli';

export const ledgerPath = (run: string): string => join(home().sa, 'runs', `${run}.json`);

const LEDGER_STRINGS = ['run_id', 'archon_run_id', 'gen_dir', 'repo', 'branch', 'workflow'];
/** 读并校验 ledger；坏文件抛带路径的错误，不当成空对象。 */
export function loadLedger(run: string): Ledger {
  const p = ledgerPath(run);
  if (!existsSync(p) && existsSync(stateDbPath())) {
    const record = getStateRun(run);
    if (record) return parseLedger(run, record.ledger_json);
  }
  if (!existsSync(p)) throw new Error(`unknown run ${run} (no ${p})`);
  return parseLedger(run, readFileSync(p, 'utf8'));
}

export function parseLedger(run: string, content: string): Ledger {
  const p = ledgerPath(run);
  let o: Partial<Record<string, unknown>> | null;
  try {
    o = JSON.parse(content) as typeof o;
  } catch (e) {
    throw new Error(`ledger ${p}: ${(e as Error).message}`);
  }
  if (o === null || typeof o !== 'object' || Array.isArray(o))
    throw new Error(
      `ledger ${p}: not a JSON object (${
        o === null ? 'null' : Array.isArray(o) ? 'array' : typeof o
      })`
    );
  const bad = LEDGER_STRINGS.filter(k => typeof o[k] !== 'string');
  if (o.recoveries !== undefined && !Array.isArray(o.recoveries)) bad.push('recoveries');
  if (o.run_id !== run) bad.push('run_id≠file');
  if (bad.length) throw new Error(`ledger ${p}: bad ${bad.join(',')}`);
  return o as unknown as Ledger;
}

const serializeLedger = (ledger: Ledger): string => JSON.stringify(ledger, null, 2) + '\n';

const deriveLedgerStatus = (l: Ledger): string => {
  const rec = l as unknown as Record<string, unknown>;
  return (
    deriveLedgerDisposition(rec) ??
    deriveRunStatus(
      rec,
      readEngineRunStatuses([l.archon_run_id], home().archon)?.get(l.archon_run_id)
    )
  );
};

const toStateRun = (l: Ledger, ledger_json: string, status: string, source_mtime: number) => ({
  run_id: l.run_id,
  archon_run_id: l.archon_run_id,
  repo: l.repo,
  branch: l.branch,
  workflow: l.workflow,
  started_at: typeof l.started_at === 'string' ? l.started_at : null,
  status,
  ledger_json,
  source_mtime,
  source_hash: sourceHash(ledger_json),
  updated_at: new Date().toISOString(),
});

/** 原子写入 ledger JSON，并在 state.db 所在目录可写时同步 runs 投影与 state_sources。 */
export function saveLedger(ledger: Ledger, content = serializeLedger(ledger)): void {
  const path = ledgerPath(ledger.run_id);
  writeAtomic(path, content);
  const run = toStateRun(ledger, content, deriveLedgerStatus(ledger), statSync(path).mtimeMs);
  try {
    withStateTransaction(db => {
      upsertRun(db, run);
      db.run('INSERT OR REPLACE INTO state_sources VALUES (?,?,?,?)', [
        path,
        run.source_mtime,
        run.source_hash,
        run.updated_at,
      ]);
    }, stateDbPath(home().sa));
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const msg = error instanceof Error ? error.message : String(error);
    if (
      code !== 'EACCES' &&
      code !== 'EPERM' &&
      code !== 'EROFS' &&
      !/SQLITE_(?:READONLY|CANTOPEN)|readonly database|unable to open database/i.test(msg)
    )
      throw error;
  }
}

/** Mutate a ledger under the same admission lock used by recovery and GC. */
export function mutateLedger(
  ledger: Ledger,
  mutate: (current: Ledger) => void,
  sleep: (ms: number) => void = Bun.sleepSync
): void {
  const admission = ledger.adoptions?.[0]?.from ?? ledger.archon_run_id;
  for (let attempt = 0; ; attempt++) {
    const lock = executionAdmissionLock(home().archon, admission);
    if (lock.ok) {
      try {
        const current = loadLedger(ledger.run_id);
        const before = serializeLedger(current);
        mutate(current);
        const after = serializeLedger(current);
        if (after !== before) {
          const path = ledgerPath(current.run_id);
          const run = toStateRun(current, after, deriveLedgerStatus(current), Date.now());
          withStateTransaction(db => {
            upsertRun(db, run);
            writeAtomic(path, after);
            const stamp = statSync(path).mtimeMs;
            db.run('UPDATE runs SET source_mtime=? WHERE run_id=?', [stamp, current.run_id]);
            db.run('INSERT OR REPLACE INTO state_sources VALUES (?,?,?,?)', [
              path,
              stamp,
              run.source_hash,
              run.updated_at,
            ]);
          });
        }
        Object.assign(ledger, current);
        return;
      } finally {
        lock.release();
      }
    }
    if (attempt >= 100)
      throw new Error(`ledger ${ledger.run_id}: execution admission ${admission} busy`);
    sleep(100);
  }
}

export const artifactsOf = (run: RunView): string =>
  join(run.output_root ?? '', 'artifacts', 'runs', run.id);
export const readJson = (p: string): unknown =>
  existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as unknown) : undefined;
export const evidenceJson = (l: Ledger, art: string, file: string): unknown => {
  const path = confined(l, join(art, file));
  return path ? readJson(path) : undefined;
};

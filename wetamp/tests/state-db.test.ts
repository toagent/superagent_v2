import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readPolicyAttempts, writePolicyAttempts } from '../src/spi/policy-attempts';
import { importState } from '../src/state-import';
import { DecisionStore } from '../src/decisions';
import { getStateRun, openStateDb, upsertRun, withStateTransaction } from '../src/state-db';
import { mutateLedger, saveLedger, type Ledger } from '../src/ledger';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const runIds = (path?: string): string[] => {
  const db = openStateDb(path);
  try {
    return (
      db.query('SELECT run_id FROM runs ORDER BY started_at, run_id').all() as { run_id: string }[]
    ).map(r => r.run_id);
  } finally {
    db.close();
  }
};

const activeAsks = (path?: string): { status: string }[] => {
  const db = openStateDb(path);
  try {
    return db.query("SELECT status FROM asks WHERE status!='removed' ORDER BY key").all() as {
      status: string;
    }[];
  } finally {
    db.close();
  }
};

describe('state db', () => {
  test('creates WAL schema and writes atomically', () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-state-'));
    roots.push(root);
    const path = join(root, 'state.db');
    withStateTransaction(
      db =>
        upsertRun(db, {
          run_id: 'r1',
          archon_run_id: 'a1',
          repo: 'repo',
          branch: 'main',
          workflow: 'sa',
          status: 'running',
          ledger_json: '{}',
          source_mtime: 1,
          source_hash: 'h',
          updated_at: new Date().toISOString(),
        }),
      path
    );
    expect(runIds(path)).toEqual(['r1']);
    const db = openStateDb(path);
    expect((db.query('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe(
      'wal'
    );
    db.close();
  });

  test('rollback leaves no partial state', () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-state-'));
    roots.push(root);
    const path = join(root, 'state.db');
    expect(() =>
      withStateTransaction(db => {
        db.run("INSERT INTO runs VALUES ('x','a','r','b','w',NULL,'running','{}',1,'h','now')");
        throw new Error('stop');
      }, path)
    ).toThrow('stop');
    expect(runIds(path)).toEqual([]);
  });
});

test('legacy asks and attempt settlement survive repeated imports and receipt rollback', () => {
  const root = mkdtempSync(join(tmpdir(), 'sa-state-'));
  roots.push(root);
  const saved = [process.env.SUPERAGENT_HOME, process.env.ARCHON_HOME];
  Object.assign(process.env, { SUPERAGENT_HOME: root, ARCHON_HOME: root });
  try {
    writeFileSync(join(root, 'asks.json'), JSON.stringify({ 'r:approval': { status: 'pending' } }));
    expect(importState().asks).toBe(1);
    expect(importState().asks).toBe(0);
    const store = new DecisionStore(join(root, 'decisions'));
    expect(() =>
      store.transaction(
        () => {
          throw new Error('abort');
        },
        { 'r:approval': { status: 'yes' } }
      )
    ).toThrow('abort');
    expect(activeAsks()[0]?.status).toBe('pending');
    store.transaction(() => {}, { 'r:approval': { status: 'yes' } });
    expect(importState().asks).toBe(0);
    expect(activeAsks()[0]?.status).toBe('yes');
    const attempt = {
      id: 'one',
      node: 'code',
      provider: 'codex',
      model: 'm',
      status: 'started',
    } as const;
    writePolicyAttempts(root, [attempt]);
    writePolicyAttempts(root, [{ ...attempt, status: 'completed' }]);
    expect(readPolicyAttempts(root)[0]?.status).toBe('completed');
    const db = openStateDb();
    try {
      expect(db.query('SELECT status FROM policy_attempts').all()).toEqual([
        { status: 'completed' },
      ]);
    } finally {
      db.close();
    }
  } finally {
    ['SUPERAGENT_HOME', 'ARCHON_HOME'].forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    });
  }
});

// prettier-ignore
const withTempHome = (fn: (root: string) => void) => {
  const root = mkdtempSync(join(tmpdir(), 'sa-state-')), saved = [process.env.SUPERAGENT_HOME, process.env.ARCHON_HOME];
  roots.push(root); Object.assign(process.env, { SUPERAGENT_HOME: root, ARCHON_HOME: root }); mkdirSync(join(root, 'runs'), { recursive: true });
  try { fn(root); } finally { ['SUPERAGENT_HOME', 'ARCHON_HOME'].forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); }
};

// prettier-ignore
test('importState derives real status, backfills unknown, calibrates mutable runs, and tolerates missing archon.db', () => withTempHome(root => {
  const mk = (id: string, aid: string, extra: Record<string, unknown> = {}) =>
    ({ run_id: id, archon_run_id: aid, gen_dir: root, repo: root, branch: 'b', workflow: 'w', started_at: '2026-12-26T00:00:00Z', ...extra });
  const put = (id: string, aid: string, extra?: Record<string, unknown>) => writeFileSync(join(root, `runs/${id}.json`), JSON.stringify(mk(id, aid, extra)));
  put('ab', 'a-ab', { rejected: 'a-ab', status: 'running', intervention_events: [{ at: '2026-12-26T00:01:00Z', action: 'abandon', ok: true }] });
  put('rej', 'a-rej', { rejected: 'a-rej' }); put('leg', 'a-leg', { status: 'completed' }); put('live', 'a-live'); put('miss', 'a-miss');
  expect(importState().runs).toBe(5);
  expect(['ab', 'rej', 'leg', 'live', 'miss'].map(id => getStateRun(id)?.status)).toEqual(['abandoned', 'rejected', 'completed', 'unknown', 'unknown']);
  const engine = new Database(join(root, 'archon.db'));
  engine.run("CREATE TABLE remote_agent_workflow_runs (id TEXT PRIMARY KEY, status TEXT); INSERT INTO remote_agent_workflow_runs VALUES ('a-live','running'),('a-new','paused'),('a-over','failed')");
  engine.close();
  put('over', 'a-over', { status: 'completed' });
  expect(importState().runs).toBe(1);
  expect(['live', 'miss', 'over'].map(id => getStateRun(id)?.status)).toEqual(['running', 'unknown', 'failed']);
  const e2 = new Database(join(root, 'archon.db')); e2.run("UPDATE remote_agent_workflow_runs SET status='completed' WHERE id='a-live'"); e2.close();
  expect(importState().runs).toBe(0); expect(getStateRun('live')?.status).toBe('completed');
  put('live', 'a-new');
  expect(importState().runs).toBe(1); expect(getStateRun('live')?.status).toBe('paused');
}));

// prettier-ignore
test('saveLedger and mutateLedger project status to state.db and tolerate read-only state.db dir', () => withTempHome(root => {
  const engine = new Database(join(root, 'archon.db'));
  engine.run("CREATE TABLE remote_agent_workflow_runs (id TEXT PRIMARY KEY, status TEXT); INSERT INTO remote_agent_workflow_runs VALUES ('a1','running'),('a2','paused')");
  engine.close();
  const base = { run_id: 'r1', archon_run_id: 'a1', gen_dir: root, repo: root, branch: 'b', workflow: 'w', started_at: '2026-12-26T00:00:00Z' } as unknown as Ledger;
  saveLedger(base); expect(getStateRun('r1')?.status).toBe('running');
  saveLedger({ ...base, archon_run_id: 'a2' }); expect(getStateRun('r1')?.status).toBe('paused');
  mutateLedger({ ...base, archon_run_id: 'a2' }, cur => {
    cur.rejected = cur.archon_run_id;
    (cur.intervention_events ??= []).push({ at: '2026-12-26T00:02:00Z', action: 'abandon', ok: true, source: 'cli' });
  });
  expect(getStateRun('r1')?.status).toBe('abandoned');
  const ro = mkdtempSync(join(tmpdir(), 'sa-ro-')); roots.push(ro); mkdirSync(join(ro, 'runs'), { recursive: true });
  process.env.SUPERAGENT_HOME = ro; chmodSync(ro, 0o555);
  try {
    expect(() => saveLedger({ ...base, run_id: 'ro1' })).not.toThrow();
    expect(JSON.parse(readFileSync(join(ro, 'runs/ro1.json'), 'utf8')).run_id).toBe('ro1');
  } finally { chmodSync(ro, 0o755); }
}));

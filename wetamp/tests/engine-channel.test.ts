import { afterEach, expect, spyOn, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { Database } from 'bun:sqlite';
import * as archon from '../src/archon';
import {
  adoptEngineSnapshot,
  assertEngineAccess,
  continuationOnCurrent,
  engineCommand,
  engineStatus,
  runningEngineSnapshot,
  type EngineReceipt,
} from '../src/engine';
import { collectEngineSnapshots } from '../src/gc';
import { gitRepo, sh, tmp } from './helpers';

const saved = { ...process.env };
let query: ReturnType<typeof spyOn<typeof archon, 'getRun'>> | undefined;
afterEach(() => {
  query?.mockRestore();
  query = undefined;
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

function engineHome() {
  const root = tmp(),
    sa = join(root, '.superagent'),
    engine = join(sa, 'engine');
  mkdirSync(join(engine, 'receipts'), { recursive: true });
  mkdirSync(join(sa, 'runs'), { recursive: true });
  mkdirSync(join(root, 'repo'), { recursive: true });
  Object.assign(process.env, {
    HOME: root,
    SUPERAGENT_HOME: sa,
    ARCHON_HOME: join(root, 'archon'),
  });
  return { root, sa, engine };
}

function receipt(engine: string, sha: string, at: string): void {
  const value: EngineReceipt = {
    sha,
    protocol_version: 1,
    acceptance_hash: 'accepted',
    results: [],
    at,
  };
  writeFileSync(join(engine, 'receipts', `${sha}.json`), JSON.stringify(value));
}

function ledger(
  sa: string,
  run: string,
  options: { snapshot?: string; rejected?: boolean; repo?: string } = {}
): void {
  writeFileSync(
    join(sa, 'runs', `${run}.json`),
    JSON.stringify({
      run_id: run,
      archon_run_id: `archon-${run}`,
      repo: options.repo ?? join(sa, '..', 'repo'),
      plan: '/plan.json',
      gen_dir: '/gen',
      branch: `sa/${run}`,
      workflow: `sa-${run}`,
      console: 'codex',
      started_at: '',
      transcript: '',
      log: '',
      recoveries: [],
      engine_snapshot: options.snapshot,
      rejected: options.rejected ? `archon-${run}` : undefined,
    })
  );
}

test('status exposes current and served identities with live run-state groups', () => {
  const { sa, engine } = engineHome(),
    first = '1'.repeat(40),
    second = '2'.repeat(40),
    firstPath = join(engine, first),
    secondPath = join(engine, second);
  mkdirSync(firstPath);
  mkdirSync(secondPath);
  receipt(engine, first, '2026-01-01T00:00:00.000Z');
  receipt(engine, second, '2026-01-02T00:00:00.000Z');
  symlinkSync(secondPath, join(engine, 'current'));
  ledger(sa, 'failed', { snapshot: firstPath });
  ledger(sa, 'done', { snapshot: secondPath });
  query = spyOn(archon, 'getRun').mockImplementation(id => ({
    id,
    status: id.endsWith('failed') ? 'failed' : 'completed',
  }));

  const status = engineStatus() as {
    snapshots: { sha: string; identity: string; runs: Record<string, number> }[];
  };
  expect(status.snapshots).toEqual([
    expect.objectContaining({ sha: first, identity: 'served', runs: { failed: 1 } }),
    expect.objectContaining({ sha: second, identity: 'current', runs: { completed: 1 } }),
  ]);
});

test('status batches local run states and treats missing rows as unknown', () => {
  const { root, sa } = engineHome();
  mkdirSync(join(root, 'archon'));
  const db = new Database(join(root, 'archon', 'archon.db'));
  db.run('create table remote_agent_workflow_runs (id text, status text)');
  db.run("insert into remote_agent_workflow_runs values ('archon-done', 'completed')");
  ledger(sa, 'done');
  ledger(sa, 'missing');
  query = spyOn(archon, 'getRun').mockImplementation(() => {
    throw new Error('getRun must not be called');
  });
  expect(engineStatus()).toMatchObject({
    runs: { bootstrap: { completed: 1, unknown: 1 } },
  });
  expect(query).not.toHaveBeenCalled();
  db.close();
});

test('explicit adopt is the only operation that changes a run snapshot', () => {
  const { root, sa, engine } = engineHome(),
    source = gitRepo(root),
    sha = sh('git rev-parse HEAD', source).trim(),
    target = join(engine, sha),
    old = join(engine, 'old');
  process.env.SA_ENGINE_SOURCE = source;
  mkdirSync(target);
  mkdirSync(old);
  receipt(engine, sha, '2026-01-01T00:00:00.000Z');
  symlinkSync(target, join(engine, 'current'));
  ledger(sa, 'run', { snapshot: old });

  expect(JSON.parse(readFileSync(join(sa, 'runs', 'run.json'), 'utf8')).engine_snapshot).toBe(old);
  expect(adoptEngineSnapshot('run', sha)).toMatchObject({ run: 'run', from: old, to: target });
  expect(JSON.parse(readFileSync(join(sa, 'runs', 'run.json'), 'utf8'))).toMatchObject({
    engine_snapshot: target,
    engine_snapshot_identity: 'current',
    engine_adoptions: [{ from: old, to: target }],
  });
  unlinkSync(join(engine, 'current'));
  symlinkSync(runningEngineSnapshot(), join(engine, 'current'));
  expect(() => assertEngineAccess(['recover', 'run'])).not.toThrow();
  expect(() => assertEngineAccess(['decide', 'run', 'approve'])).toThrow('engine adopt run');
});

test('current continuation query admits only stale terminal non-rejected runs', () => {
  const { sa, engine } = engineHome(),
    running = runningEngineSnapshot(),
    old = join(engine, 'old');
  symlinkSync(running, join(engine, 'current'));
  for (const run of ['failed', 'cancelled', 'paused', 'rejected'])
    ledger(sa, run, { snapshot: old, rejected: run === 'rejected' });
  query = spyOn(archon, 'getRun').mockImplementation(id => ({
    id,
    status: id.slice(7) as 'failed' | 'cancelled' | 'paused',
  }));
  expect(
    ['failed', 'cancelled', 'paused', 'rejected'].map(run => continuationOnCurrent(run).current)
  ).toEqual([true, true, false, false]);
});

test('served runs remain scoped across promotion rejection and rollback', () => {
  const { sa, engine } = engineHome(),
    running = runningEngineSnapshot(),
    sha = basename(running),
    other = join(engine, 'f'.repeat(40));
  mkdirSync(other);
  receipt(engine, sha, '2026-01-01T00:00:00.000Z');
  symlinkSync(running, join(engine, sha));
  symlinkSync(other, join(engine, 'current'));
  writeFileSync(join(engine, 'rejected.json'), JSON.stringify([sha]));
  for (const run of ['running', 'paused', 'crashed']) {
    ledger(sa, run, { snapshot: running });
    process.env.SA_SERVED_RUN = run;
    expect(() => assertEngineAccess(['resume', run])).not.toThrow();
  }
  unlinkSync(join(engine, 'current'));
  symlinkSync(running, join(engine, 'current'));
  delete process.env.SA_SERVED_RUN;
  for (const run of ['running', 'paused', 'crashed'])
    expect(() => assertEngineAccess(['resume', run])).not.toThrow();
});

test('snapshot gc keeps current, previous and recoverable references, then collects completed history', () => {
  const { sa, engine } = engineHome(),
    first = '1'.repeat(40),
    second = '2'.repeat(40),
    third = '3'.repeat(40);
  for (const [index, sha] of [first, second, third].entries()) {
    mkdirSync(join(engine, sha));
    receipt(engine, sha, `2026-01-0${String(index + 1)}T00:00:00.000Z`);
  }
  symlinkSync(join(engine, third), join(engine, 'current'));
  ledger(sa, 'history', { snapshot: join(engine, first) });
  ledger(sa, 'legacy');
  query = spyOn(archon, 'getRun').mockImplementation(id => ({
    id,
    status: id.endsWith('legacy') ? 'failed' : 'completed',
  }));

  expect(collectEngineSnapshots(true)).toEqual([]);
  ledger(sa, 'legacy', { rejected: true });
  expect(collectEngineSnapshots(true)).toEqual([
    expect.objectContaining({
      object: 'engine',
      action: 'would_remove',
      path: join(engine, first),
    }),
  ]);
  expect(collectEngineSnapshots(false)[0]).toMatchObject({ action: 'removed' });
  expect(existsSync(join(engine, first))).toBe(false);
  expect(existsSync(join(engine, second))).toBe(true);
  expect(existsSync(join(engine, third))).toBe(true);
  expect(engineStatus()).toMatchObject({ runs: { [first]: { completed: 1 } } });
});

test('snapshot gc resolves symlinked homes and fails closed on an unreadable ledger', () => {
  const { root, sa, engine } = engineHome(),
    first = '1'.repeat(40),
    second = '2'.repeat(40),
    third = '3'.repeat(40);
  for (const [index, sha] of [first, second, third].entries()) {
    mkdirSync(join(engine, sha));
    receipt(engine, sha, `2026-01-0${String(index + 1)}T00:00:00.000Z`);
  }
  symlinkSync(join(engine, first), join(engine, 'current'));
  ledger(sa, 'history', { snapshot: join(engine, first) });
  query = spyOn(archon, 'getRun').mockImplementation(id => ({ id, status: 'completed' }));
  const alias = join(root, 'sa-alias');
  symlinkSync(sa, alias);
  process.env.SUPERAGENT_HOME = alias;
  expect(collectEngineSnapshots(true)).toEqual([
    expect.objectContaining({
      object: 'engine',
      action: 'skipped',
      reason: 'unreferenced snapshot has no promotion record',
      path: join(engine, second),
    }),
  ]);

  unlinkSync(join(engine, 'current'));
  symlinkSync(join(engine, third), join(engine, 'current'));
  writeFileSync(join(sa, 'runs', 'broken.json'), '{');
  expect(collectEngineSnapshots(false)[0]).toMatchObject({
    run_id: 'broken',
    object: 'engine',
    action: 'skipped',
  });
  expect(existsSync(join(engine, first))).toBe(true);
});

test('engineStatus compacts retired history by default and returns full view with --all', () => {
  const { sa, engine } = engineHome();
  const shas = Array.from({ length: 80 }, (_, i) => i.toString(16).padStart(40, '0'));
  for (const [index, sha] of shas.entries()) {
    const at = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
    writeFileSync(
      join(engine, 'receipts', `${sha}.json`),
      JSON.stringify({
        sha,
        protocol_version: 1,
        acceptance_hash: 'accepted',
        results: [{ command: 'wetamp/scripts/engine-acceptance.sh', exit: 0, duration_ms: 1200 }],
        at,
      })
    );
    ledger(sa, `done-${index}`, { snapshot: join(engine, sha) });
  }
  const activeSha = shas[0],
    servedSha = shas[5],
    currentSha = shas[79];
  mkdirSync(join(engine, servedSha));
  mkdirSync(join(engine, currentSha));
  symlinkSync(join(engine, currentSha), join(engine, 'current'));
  ledger(sa, 'active-old', { snapshot: join(engine, activeSha) });
  ledger(sa, 'boot-run');
  query = spyOn(archon, 'getRun').mockImplementation(id => ({
    id,
    status: id === 'archon-active-old' ? 'running' : 'completed',
  }));

  const compact = engineCommand(['status']) as {
    snapshots: { sha: string }[];
    snapshots_total: number;
    receipts: { sha: string }[];
    receipts_total: number;
    runs: Record<string, Record<string, number>>;
    runs_total: number;
  };
  const full = engineCommand(['status', '--all']) as typeof compact;

  expect(compact.snapshots.map(item => item.sha)).toEqual([servedSha, currentSha]);
  expect(compact.receipts.map(item => item.sha)).toEqual([servedSha, currentSha]);
  expect(compact).toMatchObject({ snapshots_total: 80, receipts_total: 80, runs_total: 81 });
  expect(compact.runs[activeSha]).toEqual({ completed: 1, running: 1 });
  expect(compact.runs.bootstrap).toEqual({ completed: 1 });
  expect(compact.runs[servedSha]).toEqual({ completed: 1 });
  expect(compact.runs[shas[70]]).toEqual({ completed: 1 });
  expect(compact.runs[shas[1]]).toBeUndefined();
  expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(full).length * 0.05);
  expect(full.snapshots).toHaveLength(80);
  expect(full.receipts).toHaveLength(80);
  expect(Object.keys(full.runs)).toHaveLength(81);
  expect(existsSync(join(engine, 'receipts', `${shas[1]}.json`))).toBe(true);
});

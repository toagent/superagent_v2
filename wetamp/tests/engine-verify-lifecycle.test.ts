import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
// prettier-ignore
import { lock } from '../src/archon';
// prettier-ignore
import { autoVerify, executeVerifyShards, finishVerifyGroup, recordVerifyGroup, runVerify, verifyRecord, type EngineVerifyRecord } from '../src/engine';
import { gitRepo, sh, tmp } from './helpers';
const saved = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});
// prettier-ignore
function fixture() {
  const root = tmp(),
    source = gitRepo(root);
  sh('git branch -M 1.0.0', source);
  const base = sh('git rev-parse HEAD', source).trim();
  writeFileSync(join(source, 'change'), 'change');
  sh('git add change && git commit -qm change', source);
  const sha = sh('git rev-parse HEAD', source).trim(),
    sa = join(root, 'sa'),
    promotions = join(sa, 'engine/promotions');
  mkdirSync(promotions, { recursive: true });
  Object.assign(process.env, { HOME: root, SUPERAGENT_HOME: sa, SA_ENGINE_SOURCE: source });
  return { root, base, sha, sa, promotions };
}
// prettier-ignore
const projection = (f: ReturnType<typeof fixture>, patch: Partial<EngineVerifyRecord> = {}) => {
  const value: EngineVerifyRecord = {
    sha: f.sha, base: f.base, status: 'running', files: [], failed_files: [],
    log: join(f.promotions, `${f.sha}.verify.log`),
    at: 'start', attempt: 'attempt-1',
    checkout: join(f.sa, 'engine/verify', f.sha, 'attempt-1'),
    pid: 10, pid_start: 'parent-start', host: hostname(), token: 'token', ...patch,
  };
  writeFileSync(join(f.promotions, `${f.sha}.verify.json`), JSON.stringify(value));
  return value;
};
// prettier-ignore
test('each verify attempt gets an independent checkout and append-only history', () => {
  const f = fixture(),
    prepared: string[] = [],
    cleaned: string[] = [],
    signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const,
    listeners = signals.map(signal => process.listenerCount(signal));
  const dependencies = {
    // prettier-ignore
    prepare: (path: string) => {
      prepared.push(path);
      mkdirSync(path, { recursive: true });
    },
    // prettier-ignore
    cleanup: (path: string) => {
      cleaned.push(path);
      rmSync(path, { recursive: true, force: true });
    },
    execute: (_path: string, _args: string[], report: string) => (expect(signals.map(signal => process.listenerCount(signal))).toEqual(listeners), writeFileSync(report, '<testsuites><testsuite tests="0"/></testsuites>'), { exit: 0, duration_ms: 1 }),
  };
  const first = runVerify(f.sha, f.base, dependencies),
    second = runVerify(f.sha, f.base, dependencies);
  expect(first.attempt).not.toBe(second.attempt);
  expect(new Set(prepared).size).toBe(2);
  expect(cleaned).toEqual(prepared);
  expect(prepared.every(path => !existsSync(path))).toBe(true);
  expect(signals.map(signal => process.listenerCount(signal))).toEqual(listeners);
  const attempts = readFileSync(join(f.promotions, `${f.sha}.verify.attempts.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as EngineVerifyRecord);
  expect(new Set(attempts.map(item => item.attempt))).toEqual(new Set([first.attempt, second.attempt]));
  expect(verifyRecord(f.sha)?.attempt).toBe(second.attempt);
});
// prettier-ignore
test('manual verify rejects an identity-confirmed live attempt', () => {
  const f = fixture();
  projection(f);
  expect(() =>
    runVerify(f.sha, f.base, { inspect: () => ({ state: 'online', start: 'parent-start' }) })
  ).toThrow('attempt already running pid=10 at=start');
});
// prettier-ignore
test('auto verify waits for a live process group, then cleans and retries after exit', () => {
  const f = fixture(),
    prior = projection(f, { pgid: 20, pgid_start: 'group-start' });
  mkdirSync(prior.checkout!, { recursive: true });
  const inspect = (pid: number) =>
    pid === 30 ? ({ state: 'online', start: 'retry-start' } as const) : ({ state: 'offline' } as const);
  let alive = true,
    spawned = 0;
  const dependencies = {
    inspect,
    groupAlive: () => alive,
    spawn: () => (spawned++, { pid: 30, unref() {} }),
  };
  expect(autoVerify(join(f.root, f.base), dependencies)).toMatchObject({
    started: false,
    error: 'verify_process_group_alive',
  });
  expect(existsSync(prior.checkout!)).toBe(true);
  alive = false;
  expect(autoVerify(join(f.root, f.base), dependencies)).toMatchObject({ started: true, base: f.base });
  expect(existsSync(prior.checkout!)).toBe(false);
  expect({ spawned, retries: verifyRecord(f.sha)?.retries }).toEqual({ spawned: 1, retries: 1 });
});
// prettier-ignore
test('process-group transitions append identity and termination signal', () => {
  const f = fixture(),
    prior = projection(f);
  recordVerifyGroup(f.sha, prior.attempt, prior.token, 20, () => ({ state: 'online', start: 'group-start' }));
  finishVerifyGroup(f.sha, prior.attempt, prior.token, 'SIGTERM');
  const attempts = readFileSync(join(f.promotions, `${f.sha}.verify.attempts.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as EngineVerifyRecord);
  expect(attempts[0]).toMatchObject({ pgid: 20, pgid_start: 'group-start' });
  expect(attempts[1]).toMatchObject({ signal: 'SIGTERM' });
  expect(verifyRecord(f.sha)).not.toHaveProperty('pgid');
});
// prettier-ignore
test('verify.lock gates autoVerify and manual verify while token child claims without locking', () => {
  const f = fixture(), receipts = join(f.sa, 'engine/receipts');
  mkdirSync(receipts, { recursive: true });
  writeFileSync(join(receipts, `${f.base}.json`), '{}');
  const held = lock(join(f.sa, 'engine/verify.lock'));
  expect(held.ok).toBe(true);
  let spawned = 0;
  const reports: string[] = [];
  try {
    expect(autoVerify(join(f.root, f.base), { spawn: () => (spawned++, { pid: 99, unref() {} }) })).toEqual({ sha: f.sha, started: false });
    expect(spawned).toBe(0);
    expect(() => runVerify(f.sha, f.base)).toThrow('engine verify: locked');
    projection(f, { token: 'tok-1', pid: process.pid, pid_start: 'child-start' });
    process.env.SA_ENGINE_VERIFY_TOKEN = 'tok-1';
    const claimed = runVerify(f.sha, f.base, { inspect: () => ({ state: 'online', start: 'child-start' }), prepare: () => {}, cleanup: () => {}, execute: (_w, _a, report) => (reports.push(report), writeFileSync(report, '<testsuites><testsuite tests="0"/></testsuites>'), { exit: 0, duration_ms: 1 }) });
    expect(claimed).toMatchObject({ status: 'passed', attempt: 'attempt-1' });
    expect(reports[0]).toContain(`${f.sha}.attempt-1.shard-1.xml`);
    expect(reports.every(r => !existsSync(r))).toBe(true);
    delete process.env.SA_ENGINE_VERIFY_TOKEN;
  } finally { if (held.ok) held.release(); }
  const manual = runVerify(f.sha, f.base, { prepare: () => {}, cleanup: () => {}, execute: (_w, _a, report) => (writeFileSync(report, '<testsuites><testsuite tests="0"/></testsuites>'), { exit: 0, duration_ms: 1 }) });
  expect(manual.status).toBe('passed');
  expect(manual.attempt).not.toBe('attempt-1');
});
// prettier-ignore
test('parallel verify shards overlap in time and skip budget deduction while queued', () => {
  const root = tmp(), wetamp = join(root, 'wetamp'), trace = join(root, 'trace'), log = join(root, 'verify.log');
  mkdirSync(join(wetamp, 'scripts'), { recursive: true }); mkdirSync(join(wetamp, 'tests'), { recursive: true }); mkdirSync(trace, { recursive: true });
  writeFileSync(join(wetamp, 'scripts/heavy-slot.sh'), readFileSync(join(import.meta.dir, '../scripts/heavy-slot.sh')));
  for (const name of ['a', 'b'])
    writeFileSync(join(wetamp, 'tests', `${name}.test.ts`), `import { expect, test } from 'bun:test'; import { existsSync, writeFileSync } from 'node:fs'; test('${name}', async () => { const s = Date.now(); writeFileSync('${trace}/s-${name}', String(s)); const end = Date.now() + 3000; while (Date.now() < end && !(existsSync('${trace}/s-a') && existsSync('${trace}/s-b'))) await Bun.sleep(10); await Bun.sleep(120); writeFileSync('${trace}/${name}.json', JSON.stringify({ s, e: Date.now(), tmp: process.env.TMPDIR })); console.log('SHARD_${name}'); expect(true).toBe(true); });`);
  const heavyLock = join(root, 'heavy.lock'), queueDir = `${heavyLock}.queue`, tmpRoot = join(root, 'vtmp'), reports = [join(root, 's1.xml'), join(root, 's2.xml')];
  mkdirSync(queueDir, { recursive: true });
  process.env.SA_HEAVY_LOCK_FILE = heavyLock; process.env.SA_HEAVY_LOCK_HELD = '';
  const blockerPid = Number(sh('sleep 3 </dev/null >/dev/null 2>&1 & echo $!', root).trim());
  writeFileSync(join(queueDir, `${String(blockerPid)}.json.foreground`), '');
  const t0 = Date.now();
  try {
    const batch = executeVerifyShards(root, '', reports, log, 2000, { tmpRoot }), wall = Date.now() - t0;
    expect(batch).toMatchObject({ exits: [0, 0], lingering: false, failed: false });
    expect(wall).toBeGreaterThanOrEqual(2800);
    expect(batch.duration_ms).toBeLessThan(2000);
    expect(batch.duration_ms).toBeLessThan(wall - 1500);
    const a = JSON.parse(readFileSync(join(trace, 'a.json'), 'utf8')) as { s: number; e: number; tmp: string },
      b = JSON.parse(readFileSync(join(trace, 'b.json'), 'utf8')) as { s: number; e: number; tmp: string };
    expect(Math.max(a.s, b.s)).toBeLessThan(Math.min(a.e, b.e));
    expect(a.tmp).not.toBe(b.tmp);
    expect(existsSync(tmpRoot)).toBe(false);
    expect(reports.every(r => !existsSync(`${r}.log`) && !existsSync(`${r}.ready`))).toBe(true);
    const merged = readFileSync(log, 'utf8');
    expect(merged).toContain('SHARD_a'); expect(merged).toContain('SHARD_b');
  } finally { try { process.kill(blockerPid, 'SIGKILL'); } catch {} }
}, 30_000);
// prettier-ignore
test('lingering process group preserves running record and checkout until ESRCH', () => {
  const f = fixture();
  process.env.SA_ENGINE_ACCEPTANCE_KILL_GRACE_MS = '20';
  let cleaned = 0, alive: boolean | 'unknown' = true, spawned = 0;
  const prepare = (worktree: string) => { mkdirSync(join(worktree, 'wetamp/scripts'), { recursive: true }); writeFileSync(join(worktree, 'wetamp/scripts/heavy-slot.sh'), 'heavy_exec() { return 0; }\n'); };
  const first = runVerify(f.sha, f.base, { prepare, cleanup: () => { cleaned++; }, groupAlive: () => alive });
  expect(first).toMatchObject({ status: 'failed', error: 'verify_process_group_lingering' });
  const disk = verifyRecord(f.sha)!;
  expect(disk).toMatchObject({ status: 'running', attempt: first.attempt });
  expect(disk.pgid).toBeGreaterThan(0);
  expect(cleaned).toBe(0);
  expect(existsSync(disk.checkout!)).toBe(true);
  const autoDeps = { inspect: (pid: number) => pid === 44444 ? ({ state: 'online', start: 'retry-start' } as const) : ({ state: 'offline' } as const), groupAlive: () => alive, spawn: () => (spawned++, { pid: 44444, unref() {} }) };
  expect(autoVerify(join(f.root, f.base), autoDeps)).toMatchObject({ sha: f.sha, started: false, error: 'verify_process_group_alive' });
  expect(existsSync(disk.checkout!)).toBe(true);
  alive = 'unknown';
  expect(autoVerify(join(f.root, f.base), autoDeps)).toMatchObject({ sha: f.sha, started: false, error: 'verify_process_group_unknown' });
  expect(existsSync(disk.checkout!)).toBe(true);
  alive = false;
  expect(autoVerify(join(f.root, f.base), autoDeps)).toMatchObject({ sha: f.sha, base: f.base, started: true });
  expect(existsSync(disk.checkout!)).toBe(false);
  expect({ spawned, retries: verifyRecord(f.sha)?.retries }).toEqual({ spawned: 1, retries: 1 });
  writeFileSync(join(process.env.SA_ENGINE_SOURCE!, 'change2'), 'change2');
  sh('git add change2 && git commit -qm change2', process.env.SA_ENGINE_SOURCE!);
  const sha2 = sh('git rev-parse HEAD', process.env.SA_ENGINE_SOURCE!).trim();
  const second = runVerify(sha2, f.sha, { prepare, cleanup: () => { cleaned++; }, groupAlive: () => 'unknown' });
  const disk2 = verifyRecord(sha2)!;
  expect(second).toMatchObject({ status: 'failed', error: 'verify_process_group_lingering' });
  expect(disk2).toMatchObject({ status: 'running', attempt: second.attempt });
  expect(disk2.pgid).toBeGreaterThan(0);
  expect(existsSync(disk2.checkout!)).toBe(true);
}, 30_000);

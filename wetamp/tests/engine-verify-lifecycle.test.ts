import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
// prettier-ignore
import { lock } from '../src/archon';
// prettier-ignore
import { VERIFY_SHARD_CONCURRENCY, autoVerify, cloneNodeModules, dependencyManifestFingerprint, engineCommand, executeVerifyBatches, finishVerifyGroup, recordVerifyGroup, removeTreeForce, runVerify, verifyRecord, type EngineVerifyRecord } from '../src/engine';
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
    const batch = executeVerifyBatches(root, [['tests/a.test.ts'], ['tests/b.test.ts']], reports, log, 2000, { tmpRoot }), wall = Date.now() - t0;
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
  const f = fixture(), src = process.env.SA_ENGINE_SOURCE!;
  mkdirSync(join(src, 'wetamp/tests'), { recursive: true });
  writeFileSync(join(src, 'wetamp/tests/lingering.test.ts'), "import { test } from 'bun:test'; test('l1', () => {});\n");
  sh('git add wetamp/tests/lingering.test.ts && git commit -qm l1', src);
  const sha1 = sh('git rev-parse HEAD', src).trim();
  process.env.SA_ENGINE_ACCEPTANCE_KILL_GRACE_MS = '20';
  let cleaned = 0, alive: boolean | 'unknown' = true, spawned = 0;
  const prepare = (worktree: string) => {
    mkdirSync(join(worktree, 'wetamp/scripts'), { recursive: true });
    mkdirSync(join(worktree, 'wetamp/tests'), { recursive: true });
    writeFileSync(join(worktree, 'wetamp/scripts/heavy-slot.sh'), 'heavy_exec() { return 0; }\n');
    writeFileSync(join(worktree, 'wetamp/tests/lingering.test.ts'), readFileSync(join(src, 'wetamp/tests/lingering.test.ts')));
  };
  const first = runVerify(sha1, f.base, { prepare, cleanup: () => { cleaned++; }, groupAlive: () => alive });
  expect(first).toMatchObject({ status: 'failed', error: 'verify_process_group_lingering' });
  const disk = verifyRecord(sha1)!;
  expect(disk).toMatchObject({ status: 'running', attempt: first.attempt });
  expect(disk.pgid).toBeGreaterThan(0);
  expect(cleaned).toBe(0);
  expect(existsSync(disk.checkout!)).toBe(true);
  const autoDeps = { inspect: (pid: number) => pid === 44444 ? ({ state: 'online', start: 'retry-start' } as const) : ({ state: 'offline' } as const), groupAlive: () => alive, spawn: () => (spawned++, { pid: 44444, unref() {} }) };
  expect(autoVerify(join(f.root, f.base), autoDeps)).toMatchObject({ sha: sha1, started: false, error: 'verify_process_group_alive' });
  expect(existsSync(disk.checkout!)).toBe(true);
  alive = 'unknown';
  expect(autoVerify(join(f.root, f.base), autoDeps)).toMatchObject({ sha: sha1, started: false, error: 'verify_process_group_unknown' });
  expect(existsSync(disk.checkout!)).toBe(true);
  alive = false;
  expect(autoVerify(join(f.root, f.base), autoDeps)).toMatchObject({ sha: sha1, base: f.base, started: true });
  expect(existsSync(disk.checkout!)).toBe(false);
  expect({ spawned, retries: verifyRecord(sha1)?.retries }).toEqual({ spawned: 1, retries: 1 });
  writeFileSync(join(src, 'wetamp/tests/lingering.test.ts'), "import { test } from 'bun:test'; test('l2', () => {});\n");
  sh('git add wetamp/tests/lingering.test.ts && git commit -qm l2', src);
  const sha2 = sh('git rev-parse HEAD', src).trim();
  const second = runVerify(sha2, sha1, { prepare, cleanup: () => { cleaned++; }, groupAlive: () => 'unknown' });
  const disk2 = verifyRecord(sha2)!;
  expect(second).toMatchObject({ status: 'failed', error: 'verify_process_group_lingering' });
  expect(disk2).toMatchObject({ status: 'running', attempt: second.attempt });
  expect(disk2.pgid).toBeGreaterThan(0);
  expect(existsSync(disk2.checkout!)).toBe(true);
}, 30_000);
// prettier-ignore
test('autoVerify preempts a live ancestor verify, marks superseded, cleans checkout, and starts successor', () => {
  expect(VERIFY_SHARD_CONCURRENCY).toBe(3);
  const f = fixture(), receipts = join(f.sa, 'engine/receipts');
  mkdirSync(receipts, { recursive: true }); writeFileSync(join(receipts, `${f.base}.json`), '{}');
  const prior = projection(f, { pid: 10, pid_start: 'parent-start', pgid: 20, pgid_start: 'group-start' });
  mkdirSync(prior.checkout!, { recursive: true });
  writeFileSync(join(process.env.SA_ENGINE_SOURCE!, 'next'), 'next');
  sh('git add next && git commit -qm next', process.env.SA_ENGINE_SOURCE!);
  const sha2 = sh('git rev-parse HEAD', process.env.SA_ENGINE_SOURCE!).trim();
  process.env.SA_ENGINE_ACCEPTANCE_KILL_GRACE_MS = '20';
  let parentAlive = true, groupAliveFlag = true, spawned = 0;
  const killed: [number, NodeJS.Signals][] = [], handoffs: string[] = [];
  const res = autoVerify(join(f.root, f.base), {
    inspect: (pid: number) => pid === 10 && parentAlive ? ({ state: 'online', start: 'parent-start' } as const) : pid === 30 ? ({ state: 'online', start: 'next-start' } as const) : ({ state: 'offline' } as const),
    groupAlive: () => groupAliveFlag,
    kill: (target, signal) => { killed.push([target, signal]); if (target === 10 && signal === 'SIGTERM') parentAlive = false; if (target === -20 && signal === 'SIGKILL') groupAliveFlag = false; },
    spawn: () => (spawned++, { pid: 30, unref() {} }),
    handoff: (_record, title) => { handoffs.push(title); },
  });
  expect(res).toEqual({ sha: sha2, base: f.base, started: true });
  expect(killed).toEqual([[-20, 'SIGTERM'], [10, 'SIGTERM'], [-20, 'SIGKILL']]);
  expect(verifyRecord(f.sha)).toMatchObject({ status: 'superseded', error: 'verify_superseded', signal: 'SIGKILL' });
  expect(verifyRecord(f.sha)).not.toHaveProperty('pgid');
  expect(existsSync(prior.checkout!)).toBe(false);
  expect({ spawned, handoffs: handoffs.length, next: verifyRecord(sha2)?.status }).toEqual({ spawned: 1, handoffs: 0, next: 'running' });
});
// prettier-ignore
test('manual runVerify preempts live ancestor without killing reused pid and still rejects same-sha running', () => {
  const f = fixture(), prior = projection(f, { pid: 10, pid_start: 'parent-start', pgid: 20, pgid_start: 'group-start' });
  mkdirSync(prior.checkout!, { recursive: true });
  const killed: [number, NodeJS.Signals][] = [], cleaned: string[] = [];
  expect(() => runVerify(f.sha, f.base, {
    inspect: (pid: number) => pid === 10 ? ({ state: 'online', start: 'parent-start' } as const) : ({ state: 'offline' } as const),
    kill: (target, signal) => { killed.push([target, signal]); },
  })).toThrow('attempt already running pid=10 at=start');
  expect(killed).toEqual([]);
  writeFileSync(join(process.env.SA_ENGINE_SOURCE!, 'next2'), 'next2');
  sh('git add next2 && git commit -qm next2', process.env.SA_ENGINE_SOURCE!);
  const sha2 = sh('git rev-parse HEAD', process.env.SA_ENGINE_SOURCE!).trim();
  let groupAliveFlag = true;
  const result = runVerify(sha2, f.base, {
    inspect: (pid: number) => pid === process.pid ? ({ state: 'online', start: 'self-start' } as const) : pid === 10 ? ({ state: 'online', start: 'reused-other' } as const) : ({ state: 'offline' } as const),
    groupAlive: () => groupAliveFlag,
    kill: (target, signal) => { killed.push([target, signal]); if (target === -20 && signal === 'SIGTERM') groupAliveFlag = false; },
    prepare: () => {},
    cleanup: (path: string) => { cleaned.push(path); rmSync(path, { recursive: true, force: true }); },
    execute: (_w, _a, report) => (writeFileSync(report, '<testsuites><testsuite tests="0"/></testsuites>'), { exit: 0, duration_ms: 1 }),
  });
  expect(result.status).toBe('passed');
  expect(killed).toEqual([[-20, 'SIGTERM']]);
  expect(verifyRecord(f.sha)).toMatchObject({ status: 'superseded', error: 'verify_superseded', signal: 'SIGTERM' });
  expect(verifyRecord(f.sha)).not.toHaveProperty('pgid');
  expect(existsSync(prior.checkout!)).toBe(false);
  expect(cleaned).toContain(prior.checkout!);
});
// prettier-ignore
test('lingering or unknown ancestor preserves running record and checkout', () => {
  const f = fixture(), receipts = join(f.sa, 'engine/receipts');
  mkdirSync(receipts, { recursive: true }); writeFileSync(join(receipts, `${f.base}.json`), '{}');
  const prior = projection(f, { pid: 10, pid_start: 'parent-start', pgid: 20, pgid_start: 'group-start' });
  mkdirSync(prior.checkout!, { recursive: true });
  writeFileSync(join(process.env.SA_ENGINE_SOURCE!, 'next3'), 'next3');
  sh('git add next3 && git commit -qm next3', process.env.SA_ENGINE_SOURCE!);
  process.env.SA_ENGINE_ACCEPTANCE_KILL_GRACE_MS = '20';
  let alive: boolean | 'unknown' = true, spawned = 0;
  const killed: [number, NodeJS.Signals][] = [];
  const deps = {
    inspect: () => ({ state: 'offline' } as const),
    groupAlive: () => alive,
    kill: (target: number, signal: NodeJS.Signals) => { killed.push([target, signal]); },
    spawn: () => (spawned++, { pid: 30, unref() {} }),
  };
  expect(autoVerify(join(f.root, f.base), deps)).toMatchObject({ sha: f.sha, started: false, error: 'verify_process_group_alive' });
  expect(killed).toEqual([[-20, 'SIGTERM'], [-20, 'SIGKILL']]);
  expect(verifyRecord(f.sha)).toMatchObject({ status: 'running', pgid: 20 });
  expect(existsSync(prior.checkout!)).toBe(true);
  killed.length = 0; alive = 'unknown';
  expect(autoVerify(join(f.root, f.base), deps)).toMatchObject({ sha: f.sha, started: false, error: 'verify_process_group_unknown' });
  expect(killed).toEqual([]);
  expect(verifyRecord(f.sha)).toMatchObject({ status: 'running', pgid: 20 });
  expect(existsSync(prior.checkout!)).toBe(true);
  expect(spawned).toBe(0);
});
// prettier-ignore
test('runVerify skips CAS-hit tests with zero subprocesses and runs only uncached LPT batches', () => {
  const f = fixture(), src = process.env.SA_ENGINE_SOURCE!, trace = join(f.root, 'trace.log');
  process.env.SA_HEAVY_LOCK_FILE = join(f.root, 'heavy.lock');
  mkdirSync(join(src, 'wetamp/tests'), { recursive: true });
  const testCode = (name: string, v: number) => `import { test } from 'bun:test'; import { appendFileSync } from 'node:fs'; test('${name}-${String(v)}', () => { appendFileSync('${trace}', '${name}\\n'); });\n`;
  writeFileSync(join(src, 'wetamp/tests/alpha.test.ts'), testCode('alpha', 1));
  writeFileSync(join(src, 'wetamp/tests/beta.test.ts'), testCode('beta', 1));
  sh('git add wetamp/tests && git commit -qm both', src);
  const sha1 = sh('git rev-parse HEAD', src).trim();
  const prepare = (worktree: string) => {
    mkdirSync(join(worktree, 'wetamp/scripts'), { recursive: true });
    mkdirSync(join(worktree, 'wetamp/tests'), { recursive: true });
    writeFileSync(join(worktree, 'wetamp/scripts/heavy-slot.sh'), readFileSync(join(import.meta.dir, '../scripts/heavy-slot.sh')));
    for (const n of ['alpha', 'beta']) writeFileSync(join(worktree, `wetamp/tests/${n}.test.ts`), readFileSync(join(src, `wetamp/tests/${n}.test.ts`)));
  };
  expect(runVerify(sha1, f.base, { prepare })).toMatchObject({ status: 'passed', failed_files: [] });
  expect(readFileSync(trace, 'utf8').trim().split('\n').sort()).toEqual(['alpha', 'beta']);
  expect(existsSync(join(f.sa, 'cache/test-timings.json'))).toBe(true);
  rmSync(trace, { force: true });
  expect(runVerify(sha1, f.base, { prepare })).toMatchObject({ status: 'passed', failed_files: [] });
  expect(existsSync(trace)).toBe(false);
  writeFileSync(join(src, 'wetamp/tests/beta.test.ts'), testCode('beta', 2));
  sh('git add wetamp/tests/beta.test.ts && git commit -qm beta2', src);
  const sha2 = sh('git rev-parse HEAD', src).trim();
  expect(runVerify(sha2, f.base, { prepare })).toMatchObject({ status: 'passed', failed_files: [] });
  expect(readFileSync(trace, 'utf8').trim().split('\n')).toEqual(['beta']);
}, 30_000);
// prettier-ignore
test('readonly CoW clone restores owner write perms, semantic manifest ignores metadata, and runVerify cleans readonly checkout', () => {
  const f = fixture(), src = join(f.root, 'ro-src'), dst = join(f.root, 'ro-dst');
  mkdirSync(join(src, 'wetamp/node_modules/typescript'), { recursive: true }); mkdirSync(join(dst, 'wetamp'), { recursive: true });
  writeFileSync(join(src, 'wetamp/node_modules/typescript/index.js'), 'export {};\n');
  writeFileSync(join(src, 'wetamp/package.json'), JSON.stringify({ name: 'w', description: 'a', dependencies: { a: '1' } }));
  writeFileSync(join(dst, 'wetamp/package.json'), JSON.stringify({ name: 'w', description: 'b', dependencies: { a: '1' } }));
  expect(dependencyManifestFingerprint(src)).toBe(dependencyManifestFingerprint(dst));
  chmodSync(join(src, 'wetamp/node_modules/typescript/index.js'), 0o444); chmodSync(join(src, 'wetamp/node_modules/typescript'), 0o555); chmodSync(join(src, 'wetamp/node_modules'), 0o555);
  try {
    if (process.platform === 'darwin') {
      expect(cloneNodeModules(src, dst)).toBe(true);
      expect([lstatSync(join(dst, 'wetamp/node_modules')).mode & 0o200, lstatSync(join(dst, 'wetamp/node_modules/typescript')).mode & 0o200]).toEqual([0o200, 0o200]);
    }
    writeFileSync(join(dst, 'wetamp/package.json'), JSON.stringify({ name: 'w', dependencies: { a: '2' } }));
    expect(dependencyManifestFingerprint(src)).not.toBe(dependencyManifestFingerprint(dst));
    let worktree = '';
    const verified = runVerify(f.sha, f.base, {
      prepare: dir => { worktree = dir; mkdirSync(join(dir, 'wetamp/node_modules/pkg'), { recursive: true }); writeFileSync(join(dir, 'wetamp/node_modules/pkg/a.js'), 'x'); chmodSync(join(dir, 'wetamp/node_modules/pkg/a.js'), 0o444); chmodSync(join(dir, 'wetamp/node_modules/pkg'), 0o555); chmodSync(join(dir, 'wetamp/node_modules'), 0o555); },
      execute: (_w, _a, report) => (writeFileSync(report, '<testsuites><testsuite tests="0"/></testsuites>'), { exit: 0, duration_ms: 1 }),
    });
    expect({ status: verified.status, gone: !existsSync(worktree) }).toEqual({ status: 'passed', gone: true });
  } finally { removeTreeForce(src); removeTreeForce(dst); }
});
// prettier-ignore
test('autoVerify converges dead attempts under engine hold without spawning, then resumes after hold off', () => {
  const f = fixture(), receipts = join(f.sa, 'engine/receipts');
  mkdirSync(receipts, { recursive: true }); writeFileSync(join(receipts, `${f.base}.json`), '{}');
  const prior = projection(f, { pid: 10, pid_start: 'parent-start' });
  mkdirSync(prior.checkout!, { recursive: true });
  let spawned = 0;
  const deps = {
    inspect: (pid: number) => pid === 30 ? ({ state: 'online', start: 'next-start' } as const) : ({ state: 'offline' } as const),
    groupAlive: () => false,
    spawn: () => (spawned++, { pid: 30, unref() {} }),
  };
  expect(engineCommand(['hold', 'on'])).toMatchObject({ hold: { by: expect.any(String), at: expect.any(String) } });
  expect(autoVerify(join(f.root, f.base), deps)).toEqual({ sha: f.sha, started: false });
  expect({ spawned, status: verifyRecord(f.sha)?.status, checkoutGone: !existsSync(prior.checkout!) }).toEqual({ spawned: 0, status: 'failed', checkoutGone: true });
  expect(engineCommand(['hold', 'off'])).toEqual({ hold: null });
  expect(spawned).toBe(0);
  expect(autoVerify(join(f.root, f.base), deps)).toEqual({ sha: f.sha, base: f.base, started: true });
  expect({ spawned, status: verifyRecord(f.sha)?.status }).toEqual({ spawned: 1, status: 'running' });
});

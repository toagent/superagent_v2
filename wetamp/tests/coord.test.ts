import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createRequire } from 'node:module';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import * as launchers from '../src/launcher';
import { join } from 'node:path';
import { testTimeout } from '@archon/paths/test-utils';
import {
  Coordination,
  ACK_TIMEOUT_MS,
  CoordRegistryWaitError,
  caller,
  cleanEngine,
  repoScope,
  runScope,
  same,
  presence,
  escalationTitle,
  type Identity,
  type Message,
  type Presence,
  type RunRef,
  identityKey,
} from '../src/coord';
import { ownerLost } from '../src/archon';
import * as native from '../src/archon';
import { integrationLockTimeout } from '../src/integration';
import { broadcastCommand, main, parseArgs, waitRun, type Ledger } from '../src/cli';
import { scopeOverlaps } from '../src/scope-overlap';
import { loadPlan } from '../src/plan';
import { fixturePlan, gitRepo, sh, tmp } from './helpers';

const req = createRequire(import.meta.url);
const ids = req('../hooks/identity.cjs') as {
  inspect: (pid: number) => { start: string };
  presence: typeof presence;
};
const hooks = req('../hooks/coord.cjs') as {
  hash: (v: unknown) => string;
  repoScope: typeof repoScope;
  isRunOwnershipEvidence: (run: RunRef, status?: string) => boolean;
  unread: (sa: string, who: Identity, seen: string[]) => Message[];
  notifications: (messages: unknown[]) => string | null;
};
const a: Identity = {
  client: 'codex',
  session_id: 'A',
  host: hostname(),
  pid: process.pid,
  pid_start: ids.inspect(process.pid).start,
};
const b: Identity = { ...a, client: 'claude', session_id: 'B' };
const online: Presence = { state: 'online', activity: 'idle' };
const input = {
  kind: 'bug' as const,
  title: 'fixture engine failure',
  body: 'Details for recipient only.',
  evidence: ['/tmp/evidence.json'],
  severity: 'normal' as const,
};
const oldEnv = { ...process.env };

// prettier-ignore
test('reclaimRun rejects every stale or unsafe CAS state and transfers without takeover notice', () => {
  let aState: Presence['state'] = 'offline',
    bState: Presence['state'] = 'online';
  const probe = (who: Identity): Presence => {
    const state = same(who, a) ? aState : bState;
    return state === 'online' ? { state, activity: 'idle' } : { state };
  };
  const s = setup(probe),
    target = runScope({ run_id: 'reclaim', repo: s.repo });
  s.c.claim(s.scope, b);
  s.c.claim(target, a);
  const generation = s.c.owner(target).generation,
    expected = { key: identityKey(a), generation };
  expect(s.c.reclaimRun(target, { ...expected, generation: generation + 1 }, b).reason).toBe(
    'owner_changed'
  );
  aState = 'online';
  expect(s.c.reclaimRun(target, expected, b).reason).toBe('owner_not_offline');
  aState = 'offline';
  bState = 'offline';
  expect(s.c.reclaimRun(target, expected, b).reason).toBe('target_not_online_repo_owner');
  bState = 'online';
  expect(s.c.reclaimRun(target, expected, b).status).toBe('transferred');
  expect(s.c.messages().filter(m => m.type === 'takeover')).toHaveLength(0);
  expect(
    s.c.reclaimRun(target, { key: identityKey(b), generation: s.c.owner(target).generation }, b)
      .reason
  ).toBe('same_owner');
});
afterEach(() => {
  process.env = { ...oldEnv };
});
function setup(probe: (who: Identity) => Presence = () => online) {
  const root = tmp(),
    repo = gitRepo(root),
    sa = join(root, 'sa');
  mkdirSync(sa);
  const c = new Coordination({ sa, runs: () => [], status: () => 'running', presence: probe });
  return { root, repo, sa, c, scope: repoScope(repo) };
}
function heartbeat(sa: string, who: Identity, name = who.session_id!, at = new Date()) {
  mkdirSync(join(sa, 'live'), { recursive: true });
  writeFileSync(join(sa, 'live', `${name}.json`), JSON.stringify({ ...who, at }));
}
// Virtual time exercises real flock contention without sleeping for minutes.
// prettier-ignore
test.each(['release', 'truncated', 'timeout', 'default'])('delivery scope wait: %s', kind => {
  const s = setup();
  s.c.claim(s.scope, a);
  const file = join(s.sa, 'coord/locks', hooks.hash(s.scope) + '.lock');
  const lease = native.lock(file);
  if (!lease.ok) throw new Error('fixture lock busy');
  let now = 0, released = false, entered = false;
  s.c.d.now = () => now;
  if (kind === 'truncated') writeFileSync(file, '{');
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const sleep = spyOn(Bun, 'sleepSync').mockImplementation(() => {
    expect(entered).toBe(false);
    now += 60_000;
    if (now === 180_000 && ['release', 'truncated'].includes(kind)) {
      lease.release(); released = true;
    }
  });
  try {
    const budget = kind === 'default' ? undefined : integrationLockTimeout();
    const action = () => s.c.mutate(s.scope, a, () => { entered = true; return 'delivered'; }, undefined, budget);
    if (['release', 'truncated'].includes(kind)) {
      expect(action()).toBe('delivered');
      expect(now).toBe(180_000);
      expect(output.mock.calls.flat().join('\n')).toContain(kind === 'truncated' ? 'pid unknown' : `pid ${process.pid}`);
    } else {
      expect(action).toThrow(`holder pid ${process.pid}`);
      expect(now).toBe(budget ?? 120_000);
      expect(entered).toBe(false);
    }
  } finally {
    sleep.mockRestore(); output.mockRestore();
    if (!released) lease.release();
  }
});
test('1: two actual processes race for one scope under flock; exactly one owner and monotonic generations', async () => {
  const s = setup();
  const code = `import {Coordination} from ${JSON.stringify(join(import.meta.dir, '../src/coord/index.ts'))};
    const c=new Coordination({sa:process.env.SUPERAGENT_HOME,runs:()=>[],presence:()=>({state:'online',activity:'idle'})});
    const id={client:'codex',session_id:process.argv[1],host:'fixture',pid:process.pid,pid_start:'start'};
    try { c.claim(${JSON.stringify(s.scope)},id); process.exit(0); } catch {process.exit(1);}`;
  const procs = ['one', 'two'].map(id =>
    Bun.spawn([process.execPath, '-e', code, id], {
      env: { ...process.env, SUPERAGENT_HOME: s.sa },
      stdout: 'ignore',
      stderr: 'pipe',
    })
  );
  expect((await Promise.all(procs.map(p => p.exited))).sort()).toEqual([0, 1]);
  expect(s.c.owner(s.scope).generation).toBe(1);
  s.c.claim(s.scope, a, true, 'operator takeover');
  expect(s.c.owner(s.scope).generation).toBe(2);
});

test('reauthorize requires the run owner, snapshots the repository contact, and fences stale runs', () => {
  const s = setup(() => ({ state: 'online', activity: 'idle' }));
  const gen = join(s.root, 'gen'),
    run = { run_id: 'target', archon_run_id: 'engine', repo: s.repo, gen_dir: gen },
    runTarget = runScope(run),
    record = join(s.sa, 'coord/authorizations/target.json');
  mkdirSync(gen);
  writeFileSync(join(gen, 'delivery-authorization.json'), '{"original":true}\n');
  s.c.claim(s.scope, a);
  s.c.claim(runTarget, b);
  expect(() => s.c.reauthorize(run, a)).toThrow('fencing');
  expect(existsSync(record)).toBe(false);
  const authorization = s.c.reauthorize(run, b);
  expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual(authorization);
  expect(authorization.repo).toMatchObject({ ...a, generation: 1 });
  const replay = () =>
    s.c.mutate(runTarget, authorization.run, () => 'published', authorization.run.generation);
  expect(replay()).toBe('published'); // Same-user copies of current identity + generations + leases are out of scope.
  s.c.claim(s.scope, b, true, 'repository takeover');
  expect(replay()).toBe('published');
  rmSync(join(s.sa, 'coord/leases'), { recursive: true });
  expect(replay).toThrow('fencing');
  s.c.claim(runTarget, a, true, 'run takeover');
  expect(replay).toThrow('fencing');
});
test('claimRun takeover preserves an online repository owner atomically', () => {
  let repoOffline = false;
  const runOwner = { ...a, session_id: 'run-owner' },
    s = setup(who =>
      same(who, a) ? (repoOffline ? { state: 'offline' } : online) : { state: 'offline' }
    ),
    target = runScope({ run_id: 'target', repo: s.repo });
  s.c.claim(s.scope, a);
  s.c.claim(target, runOwner);
  const before = [s.c.owner(target), s.c.owner(s.scope)];
  let message = '';
  try {
    s.c.claimRun(target, b, true, '用户授权接管 run');
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain('codex A 负责（在线）');
  expect(message).toContain(`superagent handoff --to ${target.repo}`);
  expect(message).toContain(`superagent claim ${target.repo} --takeover --reason "<原话>"`);
  expect([s.c.owner(target), s.c.owner(s.scope)]).toEqual(before);
  repoOffline = true;
  expect(s.c.claimRun(target, b, true, '用户授权接管 run')).toMatchObject({
    controller: b,
    repository: b,
  });
});
test('claimRun takeover succeeds when the caller owns the repository', () => {
  const s = setup(who => (same(who, a) ? { state: 'offline' } : online)),
    target = runScope({ run_id: 'target', repo: s.repo });
  s.c.claim(s.scope, b);
  s.c.claim(target, a);
  expect(s.c.claimRun(target, b, true, '用户授权接管 run')).toMatchObject({
    controller: b,
    repository: b,
  });
});
test('2: PID reuse is offline and old identity/generation cannot mutate (three human-readable lines)', () => {
  const s = setup();
  const old = { ...a, pid_start: 'old-lifetime' };
  const actual = new Coordination({ sa: s.sa, runs: () => [] });
  s.c.claim(s.scope, old);
  expect(presence(old, s.sa)).toEqual({ state: 'offline' });
  actual.claim(s.scope, a);
  expect(actual.owner(s.scope).generation).toBe(2);
  expect(() => actual.mutate(s.scope, old, () => true, 1)).toThrow(
    /已拒绝：.*\n原因：.*\n可以：superagent handoff/
  );
  expect(() => actual.mutate(s.scope, a, () => true, 1)).toThrow(/fencing/);
});
test('3: online ordinary claim refused; explicit takeover requires a reason and notifies old owner', () => {
  const s = setup(),
    claimed = s.c.claim(s.scope, a);
  expect(s.c.mutate(s.scope, claimed.controller, () => true, claimed.controller.generation)).toBe(
    true
  );
  expect(() => s.c.claim(s.scope, b)).toThrow(/普通认领/);
  expect(() => s.c.claim(s.scope, b, true, '')).toThrow(/reason/);
  s.c.claim(s.scope, b, true, '用户原话：交给B');
  expect(s.c.inbox(a)[0]).toMatchObject({
    type: 'takeover',
    body: '用户原话：交给B',
    generation: 2,
  });
});
test('online legacy owner completes from one process-lifetime session for run and repository', () => {
  const s = setup(),
    legacy = { ...a, session_id: undefined },
    target = runScope({ run_id: 'completion', repo: s.repo }),
    oldRepo = s.c.claim(s.scope, legacy).controller,
    oldRun = s.c.claim(target, legacy).controller;
  heartbeat(s.sa, a);
  expect(s.c.claimRun(target, a)).toMatchObject({
    controller: { ...a, generation: oldRun.generation + 1 },
    repository: { ...a, generation: oldRepo.generation + 1 },
  });
  expect(s.c.owner(target).owner).toEqual(a);
  expect(s.c.owner(s.scope).owner).toEqual(a);
  const claim = JSON.parse(
    readFileSync(join(s.sa, 'coord/claims', hooks.hash(target) + '.json'), 'utf8')
  );
  expect(claim.reason).toContain('身份补全');
  expect(claim.reason).toContain('client/host/pid/pid_start');
  expect(() => s.c.mutate(target, oldRun, () => true, oldRun.generation)).toThrow('fencing');
});
test('all sessions sharing one process lifetime block legacy identity completion', () => {
  const s = setup(),
    legacy = { ...a, session_id: undefined },
    other = { ...a, session_id: 'B' };
  s.c.claim(s.scope, legacy);
  heartbeat(s.sa, a);
  heartbeat(s.sa, other, other.session_id!, new Date(0));
  expect(() => s.c.claim(s.scope, a)).toThrow('普通认领');
  expect(() => s.c.claim(s.scope, other)).toThrow('普通认领');
  expect(s.c.owner(s.scope).owner).toEqual(legacy);
});
test('identity completion rejects quartet mismatches and two complete session identities', () => {
  const cases: [string, Identity, Identity][] = [
    ['client', { ...a, session_id: undefined }, { ...a, client: 'claude' }],
    ['host', { ...a, session_id: undefined }, { ...a, host: 'other-host' }],
    ['pid', { ...a, session_id: undefined }, { ...a, pid: a.pid + 1 }],
    ['pid-start', { ...a, session_id: undefined }, { ...a, pid_start: 'other-start' }],
    ['session', { ...a, session_id: 'old' }, a],
  ];
  for (const [name, owner, caller] of cases) {
    const s = setup();
    s.c.claim(s.scope, owner);
    heartbeat(s.sa, caller, name);
    expect(() => s.c.claim(s.scope, caller)).toThrow('普通认领');
    expect(s.c.owner(s.scope).owner).toEqual(owner);
  }
});
test('identity completion rejects missing or unreadable heartbeats and admits one verified session', () => {
  const s = setup(),
    legacy = { ...a, session_id: undefined };
  s.c.claim(s.scope, legacy);
  mkdirSync(join(s.sa, 'live'));
  expect(() => s.c.claim(s.scope, a)).toThrow('普通认领');
  rmdirSync(join(s.sa, 'live'));
  writeFileSync(join(s.sa, 'live'), 'not a directory');
  const diagnostic = spyOn(console, 'error').mockImplementation(() => {});
  expect(() => s.c.claim(s.scope, a)).toThrow('普通认领');
  expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('heartbeat read failed'));
  diagnostic.mockRestore();
  rmSync(join(s.sa, 'live'));
  heartbeat(s.sa, a);
  const completed = s.c.claim(s.scope, a).controller;
  expect(s.c.mutate(s.scope, completed, () => 'allowed')).toBe('allowed');
});
test('4: cross-host unknown never auto-transfers; timeout escalates through injected supervisor', () => {
  const s = setup(who => presence(who, ''));
  const remote = { ...a, host: 'remote-host' };
  s.c.claim(s.scope, remote);
  expect(() => s.c.claim(s.scope, b)).toThrow(/状态未知/);
  const out = s.c.handoff(s.scope, b, input),
    now = Date.now() + ACK_TIMEOUT_MS + 1000;
  const c = new Coordination({ sa: s.sa, runs: () => [], now: () => now });
  const calls: string[] = [];
  c.tick((_key, q) => {
    calls.push(q);
    return { id: 'stub-ask', status: 'pending' };
  });
  expect(calls).toHaveLength(1);
  expect(c.owner(s.scope).owner).toEqual(remote);
  expect(calls[0]).not.toContain(input.title);
  expect(calls[0]).toContain(String(out.id).slice(0, 12));
});
test('5: self, online, offline backlog and unowned route deterministically; next claim sees backlog', () => {
  const s = setup();
  s.c.claim(s.scope, a);
  expect(s.c.handoff(s.scope, a, input)).toMatchObject({ delivery: 'self', next: '自己处理' });
  expect(s.c.messages()).toHaveLength(0);
  const sent = s.c.handoff(s.scope, b, input);
  expect(sent).toMatchObject({ presence: online });
  const offline = new Coordination({
    sa: s.sa,
    runs: () => [{ run_id: 'held', archon_run_id: 'engine', repo: s.repo }],
    status: () => 'paused',
    presence: () => ({ state: 'offline' }),
  });
  expect(
    offline.tick(() => {
      throw new Error('ordinary offline must remain queued');
    })
  ).toEqual([]);
  expect(offline.claim(s.scope, b).inbox).toHaveLength(1);
});
test('5: unowned finder claims and receives own task; urgent offline asks immediately and yes transfers', () => {
  const s = setup();
  expect(s.c.handoff(s.scope, b, input)).toMatchObject({ next: '已认领，由你处理' });
  expect(s.c.inbox(b)).toHaveLength(1);
  const other = setup();
  other.c.claim(other.scope, a);
  const c = new Coordination({
    sa: other.sa,
    runs: () => [],
    now: () => Date.parse('2026-10-31T23:32:00.000Z'),
    presence: () => ({ state: 'offline' }),
  });
  c.handoff(other.scope, b, { ...input, severity: 'urgent' });
  const titles: string[] = [];
  c.tick((_key, q) => {
    titles.push(q);
    return { id: 'stub', status: 'yes' };
  });
  expect(titles).toHaveLength(1);
  expect(titles[0]).toContain('repo bug 交接');
  expect(titles[0]).toContain('是=claude 成为 repo 负责人，可直接修改该仓库代码');
  expect(titles[0]).toContain('否=继续等待当前负责人，不转移 repo 归属');
  expect(c.owner(other.scope).owner).toEqual(b);
  expect(c.inbox(a)[0]).toMatchObject({
    type: 'takeover',
    body: 'repo 已于 2026-10-31T23:32:00.000Z 经用户批准转给 claude',
  });
});
test('6: delivery and ack are idempotent; only recipient acks; sender receives durable receipt', () => {
  const s = setup();
  s.c.claim(s.scope, a);
  const one = s.c.handoff(s.scope, b, input),
    two = s.c.handoff(s.scope, b, input);
  expect(one.id).toBe(two.id);
  expect(s.c.messages()).toHaveLength(1);
  expect(() => s.c.ack(String(one.id), b, 'accepted', 'ok')).toThrow(/fencing/);
  expect(() => s.c.ack('../claims/foreign', a, 'done', '')).toThrow(/invalid message id/);
  s.c.ack(String(one.id), a, 'accepted', 'working');
  s.c.ack(String(one.id), a, 'accepted', 'working');
  expect(s.c.inbox(b)).toMatchObject([{ type: 'receipt', body: 'accepted: working' }]);
  expect(s.c.messages()).toHaveLength(2);
  s.c.ack(String(one.id), a, 'done', 'fixed');
  expect(s.c.messages().filter(m => m.type === 'receipt')).toHaveLength(2);
  expect(() => s.c.ack(String(one.id), a, 'accepted', 'again')).toThrow(/invalid state/);
});
// prettier-ignore
test('handoff dedupe keys append evidence until the prior message is terminal', () => {
  const s = setup(); s.c.claim(s.scope, a); let now = 0; s.c.d.now = () => ++now;
  const keyed = (evidence: string[]) => s.c.handoff(s.scope, b, { ...input, evidence, dedupe_key: 'verify:caller' });
  const first = keyed(['sha-one', '/one.log']), firstAt = s.c.messages()[0]!.at, second = keyed(['sha-two', '/two.log']);
  expect(second.id).toBe(first.id); expect(s.c.messages()[0]).toMatchObject({ evidence: ['sha-one', '/one.log', 'sha-two', '/two.log'] }); expect(s.c.messages()[0]!.at > firstAt).toBe(true);
  s.c.ack(String(first.id), a, 'rejected', 'not mine'); const afterRejected = keyed(['sha-three']);
  expect(afterRejected.id).not.toBe(first.id); s.c.ack(String(afterRejected.id), a, 'accepted', 'working'); s.c.ack(String(afterRejected.id), a, 'done', 'fixed');
  expect(keyed(['sha-four']).id).not.toBe(afterRejected.id); expect(s.c.messages().filter(message => !message.type)).toHaveLength(3);
});
test('registry lock waits for release and times out with a typed reason', () => {
  const s = setup();
  mkdirSync(join(s.sa, 'coord'));
  let now = 0;
  s.c.d.now = () => now;
  const path = join(s.sa, 'coord/registry.lock');
  let held = native.lock(path);
  if (!held.ok) throw new Error('fixture lock busy');
  const sleep = spyOn(Bun, 'sleepSync').mockImplementation(ms => {
    now += ms;
    if (now === 50 && held.ok) held.release();
  });
  try {
    expect(s.c.locked(() => 'ready')).toBe('ready');
    held = native.lock(path);
    if (!held.ok) throw new Error('fixture lock busy');
    expect(() => s.c.locked(() => 'never')).toThrow(CoordRegistryWaitError);
    expect(new CoordRegistryWaitError(1)).toMatchObject({ reason: 'coord_registry_timeout' });
  } finally {
    sleep.mockRestore();
    if (held.ok) held.release();
  }
});
test('7: handoff wakes A wait before querying provider', async () => {
  const s = setup(),
    project = gitRepo(tmp());
  s.c.claim(s.scope, a);
  s.c.claim(repoScope(project), b);
  mkdirSync(join(s.sa, 'live'));
  writeFileSync(join(s.sa, 'live/b.json'), JSON.stringify(b));
  const out = s.c.handoff(s.scope, b, input);
  // Use the real CLI caller identity to deliver an inbox item, then prove wait short-circuits getRun.
  Object.assign(process.env, {
    SUPERAGENT_HOME: s.sa,
    ARCHON_HOME: join(s.sa, 'archon'),
  });
  const { caller } = await import('../src/coord');
  const actor = caller();
  s.c.claim(s.scope, actor, true, 'wait fixture');
  const l = { run_id: 'fixture', repo: s.repo, archon_run_id: 'never-provider' } as Ledger;
  process.env.SA_ARCHON_BIN = '/nonexistent';
  const result = waitRun(l, 30);
  expect(result).toMatchObject({ state: 'inbox', exit: 3 });
  expect((result.inbox as Message[]).some(m => m.id === out.id)).toBe(true);
});
test('5/7: heartbeat delivers only once per recipient; no spawned hook transport', () => {
  const s = setup(),
    live = req('../hooks/live.cjs');
  // live names hash the raw session; derive its actual name with node crypto.
  const name = req('node:crypto')
    .createHash('sha256')
    .update('fixture-session')
    .digest('hex')
    .slice(0, 16);
  const beatFile = join(s.sa, 'live', `codex-${name}.json`);
  mkdirSync(join(s.sa, 'live'));
  const recipient = { ...a, session_id: 'fixture-session' };
  s.c.claim(s.scope, recipient);
  s.c.handoff(s.scope, b, input);
  writeFileSync(
    beatFile,
    JSON.stringify({ ...recipient, at: new Date().toISOString(), event: 'Stop', coord_seen: [] })
  );
  const p = { session_id: 'fixture-session', cwd: s.repo, hook_event_name: 'UserPromptSubmit' };
  expect(live.beat('codex', p, () => 'commander', { SUPERAGENT_HOME: s.sa })).toHaveLength(1);
  expect(live.beat('codex', p, () => 'commander', { SUPERAGENT_HOME: s.sa })).toHaveLength(0);
  expect(readFileSync(beatFile, 'utf8')).not.toContain(input.body);
});
test('heartbeat retries owner discovery after a cached null pid', () => {
  const s = setup(),
    live = join(import.meta.dir, '../hooks/live.cjs'),
    session = 'recover-owner',
    name = req('node:crypto').createHash('sha256').update(session).digest('hex').slice(0, 16),
    file = join(s.sa, 'live', `claude-${name}.json`),
    claude = join(s.root, 'claude');
  mkdirSync(join(s.sa, 'live'));
  writeFileSync(file, JSON.stringify({ client: 'claude', session_id: session, pid: null }));
  symlinkSync(process.execPath, claude);
  const child = `require(${JSON.stringify(live)}).beat('claude',{session_id:${JSON.stringify(session)},hook_event_name:'UserPromptSubmit'},{},{SUPERAGENT_HOME:${JSON.stringify(s.sa)}})`;
  const parent = `const p=Bun.spawnSync([process.execPath,'-e',${JSON.stringify(child)}]);if(p.exitCode)process.exit(p.exitCode)`;
  const result = Bun.spawnSync([claude, '-e', parent], { stderr: 'pipe' });
  expect(result.stderr.toString()).toBe('');
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(file, 'utf8')).pid).toBeGreaterThan(0);
});
test('8: dirty and uncommitted engine rejected; committed clean snapshot has exact commit SHA', () => {
  const root = tmp(),
    repo = gitRepo(root);
  const sha = sh('git rev-parse HEAD', repo).trim();
  expect(cleanEngine(repo)).toBe(sha);
  writeFileSync(join(repo, 'README.md'), 'dirty');
  expect(() => cleanEngine(repo)).toThrow(/不干净/);
  sh('git add README.md && git -c user.name=t -c user.email=t@l commit -qm fixed', repo);
  expect(cleanEngine(repo)).not.toBe(sha);
});
test('9: old ledger controller falls back to launcher; linked worktrees share repository identity; Orca disabled', () => {
  const s = setup(),
    runs: RunRef[] = [
      {
        run_id: 'old',
        archon_run_id: 'r',
        repo: s.repo,
        launcher: { ...a, client: 'codex', tty: null, cwd: s.repo },
      },
      {
        run_id: 'gone',
        archon_run_id: 'g',
        repo: join(s.root, 'deleted-repo'),
        launcher: { ...b, client: 'codex', session_id: 'C', tty: null, cwd: s.root },
      },
    ];
  const c = new Coordination({
    sa: s.sa,
    runs: () => runs,
    status: () => 'running',
    presence: () => online,
  });
  expect(c.owner(s.scope)).toMatchObject({
    owner: a,
    evidence: ['nonterminal run old legacy launcher'],
  });
  c.rolloverTransfer(runScope(runs[0]), a, b, 'token');
  expect(c.unfinishedRuns('A')).toEqual([]);
  expect(c.unfinishedRuns('B')).toEqual([{ run_id: 'old', status: 'running' }]);
  const wt = join(s.root, 'linked');
  sh(`git worktree add -q -b linked '${wt}'`, s.repo);
  expect(repoScope(wt)).toEqual(s.scope);
  expect(hooks.repoScope(join(wt, 'new.ts'))).toEqual(s.scope);
  process.env.SA_ORCA = '0';
  process.env.SA_ORCA_BIN = '/nonexistent';
  c.claim(s.scope, a);
  expect(c.handoff(s.scope, b, input).delivery).toBe('queued');
});
// prettier-ignore
test('run scope keeps terminal ledger ownership while repo scope excludes terminal runs', () => {
  const s = setup(),
    run = (run_id: string, state?: string): RunRef => ({ run_id, archon_run_id: run_id, repo: s.repo, controller: { ...(['completed', 'cancelled'].includes(run_id) ? b : a), generation: 1 }, state }),
    abandoned = { ...run('abandoned'), rejected: 'abandoned', intervention_events: [{ action: 'abandon', ok: true }] },
    runs = [run('held'), run('ledger-failed', 'failed'), abandoned, run('completed'), run('cancelled'), run('unknown')],
    c = new Coordination({
      sa: s.sa,
      runs: () => runs,
      status: l => {
        if (l.run_id === 'unknown') throw new Error('unreadable');
        return l.run_id === 'held' ? 'failed' : l.run_id;
      },
      presence: () => online,
    });
  expect(runs.map(l => c.owner(runScope(l)).owner?.session_id ?? null)).toEqual(['A', 'A', 'A', 'B', 'B', 'A']);
  expect(runs.map(l => c.isRunOwnershipEvidence(l))).toEqual(runs.map(l => hooks.isRunOwnershipEvidence(l, l.run_id === 'held' ? 'failed' : l.run_id)));
  expect(c.owner(s.scope).owner).toMatchObject(a);
  expect(c.ownedNonterminalRuns('codex').map(l => l.run_id)).toEqual(['held', 'unknown']);
  expect(c.unfinishedRuns('A')).toEqual([
    { run_id: 'held', status: 'failed' },
    { run_id: 'unknown', status: 'unknown' },
  ]);
});
test('ownedNonterminalRuns skips unavailable repositories without dropping valid runs', () => {
  const s = setup(),
    good: RunRef = {
      run_id: 'good',
      archon_run_id: 'good-engine',
      repo: s.repo,
      controller: { ...a, generation: 1 },
    },
    bad: RunRef = {
      run_id: 'bad',
      archon_run_id: 'bad-engine',
      repo: join(s.root, 'deleted-repo'),
      controller: { ...a, generation: 1 },
    },
    c = new Coordination({
      sa: s.sa,
      runs: () => [bad, good],
      statuses: () =>
        new Map([
          [good.archon_run_id, 'running'],
          [bad.archon_run_id, 'running'],
        ]),
      presence: () => online,
    }),
    errors = spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(c.ownedNonterminalRuns('codex').map(run => run.run_id)).toEqual(['good']);
    expect(errors).toHaveBeenCalledWith('coord: 1 ownership ledgers unavailable');
  } finally {
    errors.mockRestore();
  }
});
test('surfaced resolves owners outside the registry lock and caches batch status by scope', () => {
  const s = setup(),
    runs = Array.from(
      { length: 80 },
      (_, i): RunRef => ({
        run_id: `run-${i}`,
        archon_run_id: `engine-${i}`,
        repo: s.repo,
        controller: { ...a, generation: 3 },
      })
    );
  let inside = 0,
    checking = false,
    runCalls = 0,
    batchCalls = 0;
  const c = new Coordination({
    sa: s.sa,
    runs: () => {
      runCalls++;
      if (checking) expect(inside).toBe(0);
      return runs;
    },
    status: () => {
      throw new Error('per-ledger status query must not run');
    },
    statuses: () => {
      batchCalls++;
      if (checking) expect(inside).toBe(0);
      return new Map(runs.map(run => [run.archon_run_id, 'running']));
    },
    presence: () => online,
  });
  for (let i = 0; i < 30; i++) c.handoff(s.scope, b, { ...input, title: `message-${i}` });
  runCalls = batchCalls = 0;
  const locked = c.locked.bind(c);
  c.locked = (<T>(f: () => T, waitMs?: number): T =>
    locked(() => {
      inside++;
      try {
        return f();
      } finally {
        inside--;
      }
    }, waitMs)) as typeof c.locked;
  checking = true;
  expect(c.surfaced(a)).toHaveLength(30);
  expect([runCalls, batchCalls]).toEqual([1, 1]);
  runCalls = batchCalls = 0;
  expect(c.inbox(a).every(message => message.state === 'surfaced')).toBe(true);
  expect([runCalls, batchCalls]).toEqual([1, 1]);
  const receipt = { ...c.messages()[0]!, type: 'receipt' as const, recipient: a };
  rmSync(join(s.sa, 'coord/inbox'), { recursive: true });
  mkdirSync(join(s.sa, 'coord/inbox'));
  writeFileSync(join(s.sa, 'coord/inbox', `${receipt.id}.json`), JSON.stringify(receipt));
  c.d.statuses = () => {
    throw new Error('typed messages do not resolve owners');
  };
  expect(c.inbox(a)).toEqual([receipt]);
});
test('surfaced skips a message changed after its lock-free projection', () => {
  const s = setup();
  s.c.claim(s.scope, a);
  const result = s.c.handoff(s.scope, b, input),
    id = String(result.id),
    file = join(s.sa, 'coord/inbox', `${id}.json`),
    locked = s.c.locked.bind(s.c);
  let raced = false;
  s.c.locked = (<T>(f: () => T, waitMs?: number): T => {
    if (!raced) {
      raced = true;
      const message = JSON.parse(readFileSync(file, 'utf8')) as Message;
      writeFileSync(file, JSON.stringify({ ...message, state: 'accepted' }) + '\n');
    }
    return locked(f, waitMs);
  }) as typeof s.c.locked;
  expect(s.c.surfaced(a)).toEqual([]);
  expect(JSON.parse(readFileSync(file, 'utf8')).state).toBe('accepted');
});
test('batch status projection preserves per-ledger owner resolution', () => {
  const s = setup(),
    run = (id: string, owner: Identity, state?: string): RunRef => ({
      run_id: id,
      archon_run_id: id,
      repo: s.repo,
      controller: { ...owner, generation: 2 },
      state,
    }),
    runs = [
      run('running', a),
      run('completed', b),
      run('cancelled', b),
      run('unknown', a),
      run('failed', b, 'failed'),
    ],
    status = new Map([
      ['running', 'running'],
      ['completed', 'completed'],
      ['cancelled', 'cancelled'],
    ]);
  let batchCalls = 0,
    individualCalls = 0;
  const batch = new Coordination({
      sa: s.sa,
      runs: () => runs,
      statuses: () => {
        batchCalls++;
        return status;
      },
      status: l => status.get(l.archon_run_id) ?? 'unknown',
      presence: () => online,
    }),
    individual = new Coordination({
      sa: s.sa,
      runs: () => runs,
      status: l => {
        individualCalls++;
        return status.get(l.archon_run_id) ?? 'unknown';
      },
      presence: () => online,
    });
  expect(batch.owner(s.scope)).toEqual(individual.owner(s.scope));
  expect([batch.isRunOwnershipEvidence(runs[0]), batchCalls]).toEqual([true, 1]);
  expect(individualCalls).toBe(4);
  batchCalls = 0;
  expect(batch.unfinishedRuns('A')).toHaveLength(2);
  expect(batch.ownedNonterminalRuns('codex')).toHaveLength(2);
  expect(batchCalls).toBe(2);
});
test('presence active/idle/offline/unknown comes from one verifier, not heartbeat expiry', () => {
  const s = setup();
  expect(presence(a, s.sa)).toEqual({ state: 'online', activity: 'idle' });
  mkdirSync(join(s.sa, 'live'));
  writeFileSync(join(s.sa, 'live/a.json'), JSON.stringify({ ...a, at: new Date().toISOString() }));
  expect(presence(a, s.sa)).toEqual({ state: 'online', activity: 'active' });
  expect(presence({ ...a, pid: 99999999 }, s.sa)).toEqual({ state: 'offline' });
  expect(presence({ ...a, pid_start: undefined }, s.sa)).toEqual({ state: 'unknown' });
});
// Only engine observation is stubbed: ancestry, identity, CLI claim and coordination storage are real.
for (const mode of ['inbox', 'takeover', 'completed'])
  test(`P5: orphaned wait retains its original inbox and fencing (${mode})`, async () => {
    const s = setup();
    const module = (file: string) => JSON.stringify(join(import.meta.dir, '../src', file));
    const file = (name: string) => JSON.stringify(join(s.root, name));
    const child = join(s.root, 'wait.ts');
    writeFileSync(
      child,
      `
import {spyOn} from 'bun:test';
import {existsSync,writeFileSync} from 'node:fs';
import * as native from ${module('archon.ts')};
import * as land from ${module('land.ts')};
import {caller,coord,runScope,repoScope} from ${module('coord/index.ts')};
import {main} from ${module('cli.ts')};
const before=caller(), parent=process.ppid, mode=${JSON.stringify(mode)};
let after, landed=false, observed=false, fencing=[];
const output=[];
spyOn(native,'getRun').mockImplementation(() => ({id:'engine',status:observed && mode==='completed'?'completed':'pending',nodes:[]}));
spyOn(native,'waitNotification').mockImplementation(() => {
  writeFileSync(${file('ready')},String(process.pid));
  const deadline=Date.now()+10000;
  while(process.ppid===parent && Date.now()<deadline) Bun.sleepSync(10);
  if(process.ppid===parent) throw new Error('background shell did not exit');
  after=caller(true);
  writeFileSync(${file('reparented')},String(process.ppid));
  while(!existsSync(${file('resume')}) && Date.now()<deadline) Bun.sleepSync(10);
  if(!existsSync(${file('resume')})) throw new Error('controller did not resume wait');
  observed=true;
  return {kind:'attention',attention:{kind:'stalled_tool_calls',runId:'engine',status:'running',calls:[]}};
});
spyOn(console,'log').mockImplementation(x=>output.push(JSON.parse(x)));
try {
  const code=main(['wait','background','--timeout','15','--json']);
  if(mode==='takeover') for(const scope of [repoScope(${JSON.stringify(s.repo)}),runScope({run_id:'background',repo:${JSON.stringify(s.repo)}})]) {
    try {coord().mutate(scope,before,()=>{throw new Error('mutation executed');},1);}
    catch(e) {fencing.push(e.message);}
  }
  writeFileSync(${file('result')},JSON.stringify({before,after,parent,reparented:process.ppid,landed,output,code,fencing}));
} catch(e) {writeFileSync(${file('result')},JSON.stringify({error:e.stack}));}
`
    );
    // A second live controller invokes the actual claim CLI, without overriding caller().
    writeFileSync(
      join(s.root, 'codex'),
      `
import {writeFileSync} from 'node:fs';
import {hostname} from 'node:os';
import {inspectProcess} from ${module('launcher.ts')};
const who={client:'codex',session_id:'B',host:hostname(),pid:process.pid,pid_start:inspectProcess(process.pid).start};
writeFileSync(${JSON.stringify(join(s.sa, 'live/b.json'))},JSON.stringify({...who,at:new Date().toISOString()}));
const code=\`import {main} from ${module('cli.ts')};
let refused=false;
try {main(['claim',${JSON.stringify(s.repo)}]);} catch(e) {refused=e.message.includes('普通认领');}
if(!refused) throw new Error('online owner was not fenced');
for(const target of [${JSON.stringify(s.repo)},'background']) main(['claim',target,'--takeover','--reason','scratch operator authorized B']);\`;
const p=Bun.spawnSync([process.execPath,'-e',code],{stdout:'ignore',stderr:'pipe'});
if(p.exitCode!==0) throw new Error(p.stderr.toString());
`
    );
    const parent = join(s.root, 'claude');
    writeFileSync(
      parent,
      `
import {mkdirSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import {hostname} from 'node:os';
import {join} from 'node:path';
import {Coordination,repoScope,runScope} from ${module('coord/index.ts')};
import {inspectProcess} from ${module('launcher.ts')};
const sa=process.env.SUPERAGENT_HOME,repo=${JSON.stringify(s.repo)},mode=${JSON.stringify(mode)};
mkdirSync(join(sa,'live'),{recursive:true});mkdirSync(join(sa,'runs'),{recursive:true});
const who={client:'claude',session_id:'A',host:hostname(),pid:process.pid,pid_start:inspectProcess(process.pid).start};
const c=new Coordination({sa,runs:()=>[]}),run=runScope({run_id:'background',repo});
for(const scope of [repoScope(repo),run]) c.claim(scope,who);
writeFileSync(join(sa,'live/a.json'),JSON.stringify({...who,at:new Date().toISOString()}));
writeFileSync(join(sa,'runs/background.json'),JSON.stringify({run_id:'background',archon_run_id:'engine',repo,controller:{...who,generation:1},gen_dir:sa,branch:'feature',workflow:'fixture',recoveries:[]}));
writeFileSync(join(sa,'plan.json'),JSON.stringify({base_ref:'main',packages:[]}));
const awaitFile=async file=>{
  const deadline=Date.now()+15000;
  while(!existsSync(file) && Date.now()<deadline) await Bun.sleep(10);
  if(!existsSync(file)) throw new Error('missing handshake: '+file);
};
// Exit as soon as wait reaches its blocking boundary; never wait for the background child.
const shell=Bun.spawn(['bash','-c','"$1" "$2" & child=$!; while kill -0 "$child" 2>/dev/null && [ ! -f "$3" ]; do sleep 0.01; done','_',process.execPath,${JSON.stringify(child)},${file('ready')}],{stdout:'ignore',stderr:'inherit'});
if(await shell.exited!==0) throw new Error('parent shell failed');
await awaitFile(${file('reparented')});
if(mode==='takeover') {
  const p=Bun.spawn([process.execPath,${file('codex')}],{stdout:'ignore',stderr:'inherit'});
  if(await p.exited!==0) throw new Error('takeover failed');
}
let message;
if(mode!=='completed') message=c.handoff(run,mode==='takeover'?who:{...who,session_id:'sender'},${JSON.stringify(input)}).id;
writeFileSync(${file('resume')},'resume');
await awaitFile(${file('result')});
console.log(JSON.stringify({...JSON.parse(readFileSync(${file('result')},'utf8')),message,owner:c.owner(run),messages:c.messages()}));
`
    );
    const p = Bun.spawn([process.execPath, parent], {
      cwd: s.repo,
      env: {
        PATH: process.env.PATH,
        HOME: s.root,
        SUPERAGENT_HOME: s.sa,
        ARCHON_HOME: join(s.sa, 'archon'),
        SUPERAGENT_RELAY_QUOTA: 'off',
        SUPERAGENT_ROLE: '',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    expect({ code, err }).toEqual({ code: 0, err: '' });
    const result = JSON.parse(out);
    expect(result.error).toBeUndefined();
    expect(result.before).toMatchObject({ client: 'claude', session_id: 'A' });
    expect(result.reparented).not.toBe(result.parent);
    expect(result.after.client).toBe('shell');
    expect(result.after.pid).not.toBe(result.before.pid);
    expect(result.landed).toBe(false);
    if (mode === 'completed') {
      expect(result.output[0].state).toBe('completed');
      expect(result.output[0].delivery).toBeUndefined();
      expect(result.code).toBe(0);
    } else {
      expect(result.code).toBe(3);
      expect(result.output[0].state).toBe('inbox');
      const inbox = result.output[0].inbox as Message[];
      expect(inbox.length).toBeGreaterThan(0);
      for (const message of inbox) expect(same(message.recipient, result.before)).toBe(true);
      if (mode === 'inbox') expect(inbox.map(m => m.id)).toEqual([result.message]);
      else {
        expect(inbox.every(m => m.type === 'takeover' && m.generation === 2)).toBe(true);
        expect(inbox.map(m => m.id)).not.toContain(result.message);
        expect(result.messages.find((m: Message) => m.id === result.message).state).toBe('queued');
        expect(result.owner).toMatchObject({ generation: 2, owner: { session_id: 'B' } });
        expect(result.fencing).toHaveLength(2);
        for (const error of result.fencing) expect(error).toContain('owner/generation fencing');
      }
    }
  }, 30000);
test('P5: admission refusal uses owner presence and names run/repository scopes', () => {
  const s = setup();
  const c = new Coordination({ sa: s.sa, runs: () => [] });
  for (const [owner, state, label] of [
    [a, 'online', '在线'],
    [{ ...a, pid_start: 'old-lifetime' }, 'offline', '离线'],
    [{ ...a, host: 'remote' }, 'unknown', '状态未知'],
  ] as const) {
    for (const scope of [s.scope, runScope({ run_id: 'presence', repo: s.repo })]) {
      s.c.claim(scope, owner, true, 'presence fixture');
      expect(c.owner(scope).presence.state).toBe(state);
      for (const action of [
        () => c.admit(scope, b),
        () => req('../hooks/coord.cjs').admission(s.sa, scope, b),
      ]) {
        expect(action).toThrow(`（${label}）`);
        expect(action).toThrow(scope.kind === 'run' ? '这个运行由' : '这个仓库由');
      }
    }
  }
});
test('CLI mutation obeys owner fencing before invoking engine; read-only owner remains available', () => {
  const s = setup();
  s.c.claim(s.scope, a);
  Object.assign(process.env, {
    SUPERAGENT_HOME: s.sa,
    ARCHON_HOME: join(s.sa, 'archon'),
  });
  mkdirSync(join(s.sa, 'runs'));
  writeFileSync(
    join(s.sa, 'runs/r.json'),
    JSON.stringify({
      run_id: 'r',
      archon_run_id: 'provider',
      controller: { ...a, generation: 1 },
      repo: s.repo,
      gen_dir: s.root,
      branch: 'feature',
      workflow: 'fixture',
      recoveries: [],
    })
  );
  expect(() => main(['decide', 'r', 'retry'])).toThrow(/fencing/);
  expect(() => main(['cancel', 'r'])).toThrow(/fencing/);
  expect(
    escalationTitle({ ...input, id: 'abc123', scope: s.scope, sender: b } as Message, 'offline')
  ).toContain('负责人离线');
});

test('ambiguous legacy controllers require explicit takeover; all previous owners are notified', () => {
  const s = setup();
  const c = new Coordination({
    sa: s.sa,
    runs: () =>
      [a, b].map((owner, i) => ({
        run_id: `r${i}`,
        archon_run_id: `p${i}`,
        repo: s.repo,
        controller: { ...owner, generation: i + 2 },
      })),
    status: () => 'running',
    presence: () => online,
  });
  expect(c.owner(s.scope).conflicts).toHaveLength(2);
  expect(() => c.claim(s.scope, a)).toThrow(/conflicting/);
  const next = { ...a, session_id: 'C' };
  c.claim(s.scope, next, true, 'operator resolves ambiguity');
  expect(c.owner(s.scope).generation).toBe(4);
  expect(c.inbox(a)[0].type).toBe('takeover');
  expect(c.inbox(b)[0].type).toBe('takeover');
});
test('hook legacy fallback, repository backlog after takeover, and released tombstone agree with CLI', () => {
  const s = setup();
  mkdirSync(join(s.sa, 'runs'));
  const l = {
    run_id: 'old',
    archon_run_id: 'p',
    repo: s.repo,
    launcher: { ...a, client: 'codex' as const, tty: null, cwd: s.repo },
  };
  writeFileSync(join(s.sa, 'runs/old.json'), JSON.stringify(l));
  mkdirSync(join(s.sa, 'live'));
  writeFileSync(join(s.sa, 'live/b.json'), JSON.stringify(b));
  const c = new Coordination({
    sa: s.sa,
    runs: () => [l],
    status: () => 'running',
    presence: () => online,
  });
  const runScope = c.scope('old');
  c.handoff(runScope, b, input);
  c.claim(s.scope, b, true, 'takeover');
  expect(c.owner(runScope).owner).toEqual(l.launcher);
  expect(hooks.unread(s.sa, a, []).filter(m => !m.type)).toHaveLength(1);
  c.claim(runScope, b, true, 'run takeover');
  expect(hooks.unread(s.sa, b, []).filter(m => !m.type)).toHaveLength(1);
  c.release(runScope, b);
  c.release(s.scope, b);
  expect(c.owner(runScope).owner).toBeNull();
  expect(hooks.unread(s.sa, a, []).filter(m => !m.type)).toHaveLength(0);
});
test('global broadcasts persist, project into unread notifications, and clear or expire', () => {
  const s = setup(),
    archon = join(s.root, 'archon');
  mkdirSync(archon);
  process.env.SUPERAGENT_HOME = s.sa;
  process.env.ARCHON_HOME = archon;
  broadcastCommand(parseArgs(['broadcast', 'service outage', '--ttl', '120']));
  const record = JSON.parse(readFileSync(join(s.sa, 'broadcasts.jsonl'), 'utf8'));
  expect(hooks.unread(s.sa, a, []) as unknown[]).toContainEqual({
    type: 'broadcast',
    id: record.id,
    message: 'service outage',
  });
  expect(
    hooks.notifications([{ type: 'broadcast', id: record.id, message: 'service outage' }])
  ).toBe(`【全局广播 ${record.id}】service outage`);
  broadcastCommand(parseArgs(['broadcast', '--clear', record.id]));
  expect(hooks.unread(s.sa, a, [])).toHaveLength(0);
});
test('no or expiry settles one owner generation; a new owner asks once; stale yes is fenced', () => {
  const s = setup();
  s.c.claim(s.scope, a);
  s.c.handoff(s.scope, b, { ...input, severity: 'urgent' });
  let now = Date.now();
  const c = new Coordination({
    sa: s.sa,
    runs: () => [],
    now: () => now,
    presence: () => ({ state: 'offline' }),
  });
  const keys: string[] = [];
  c.tick(key => {
    keys.push(key);
    return { status: 'no' };
  });
  expect(
    c.tick(() => {
      throw new Error('must defer');
    })
  ).toEqual([]);
  now += 10 * ACK_TIMEOUT_MS;
  expect(
    c.tick(() => {
      throw new Error('no must not be re-asked');
    })
  ).toEqual([]);
  c.claim(s.scope, { ...a, session_id: 'C' }, true, 'new owner');
  c.tick(key => {
    keys.push(key);
    return { status: 'expired' };
  });
  now += ACK_TIMEOUT_MS + 1;
  expect(
    c.tick(() => {
      throw new Error('expired must not be re-asked');
    })
  ).toEqual([]);
  expect(new Set(keys).size).toBe(2);
  c.claim(s.scope, { ...a, session_id: 'D' }, true, 'newer owner');
  expect(() =>
    c.tick(() => {
      c.claim(s.scope, { ...a, session_id: 'E' }, true, 'owner changed while asking');
      return { status: 'yes' };
    })
  ).toThrow(/stale takeover/);
});
test('wait already blocking returns inbox after a new message arrives, before timeout', () => {
  const s = setup();
  Object.assign(process.env, {
    SUPERAGENT_HOME: s.sa,
    ARCHON_HOME: join(s.sa, 'archon'),
  });
  s.c.claim(s.scope, caller());
  const bin = join(s.root, 'archon');
  const message = {
    ...input,
    id: 'late-message',
    scope: s.scope,
    sender: b,
    recipient: caller(),
    generation: 1,
    state: 'queued',
    at: new Date().toISOString(),
  };
  const file = join(s.sa, 'coord/inbox/late-message.json');
  mkdirSync(join(s.sa, 'coord/inbox'), { recursive: true });
  // The wait boundary itself is the subject: its stub deposits mail during the first wait slice.
  writeFileSync(
    bin,
    `#!/usr/bin/env python3\nimport sys,json\nif sys.argv[2]=='get': print(json.dumps({'id':'p','status':'running','metadata':{'execution_owner':{'host':${JSON.stringify(hostname())},'pid':${String(process.pid)}}}}))\nelse:\n open(${JSON.stringify(file)},'w').write(${JSON.stringify(JSON.stringify(message))})\n print(json.dumps({'ok':True,'action':'wait','runId':'p','result':'deadline','observedStatus':'running'}))\n`
  );
  sh(`chmod +x '${bin}'`, s.root);
  process.env.SA_ARCHON_BIN = bin;
  const start = Date.now();
  expect(
    waitRun(
      { run_id: 'late', archon_run_id: 'p', repo: s.repo, recoveries: [] } as unknown as Ledger,
      30
    )
  ).toMatchObject({ state: 'inbox', exit: 3 });
  expect(Date.now() - start).toBeLessThan(5000);
});
test('inbox wait ignores existing mail and returns only a later message', () => {
  const s = setup(),
    existing = s.c.handoff(s.scope, a, input);
  let slept = false;
  s.c.d.sleep = () => {
    if (!slept) s.c.receipt(s.scope, b, a, 'new-ask', 'Title：Yes');
    slept = true;
  };
  const messages = s.c.waitInbox(a, 3_000);
  expect(messages?.map(message => message.source)).toEqual(['new-ask']);
  expect(messages?.map(message => message.id)).not.toContain(existing.id);
});

function registered(
  s: ReturnType<typeof setup>,
  controller = s.c.claim(s.scope, a).controller
): Ledger {
  const l = {
    run_id: 'ledger-id',
    archon_run_id: 'archon-id',
    repo: s.repo,
    controller,
    gen_dir: s.root,
    plan: 'plan.json',
    branch: 'sa/fixture',
    workflow: 'fixture',
    console: 'codex',
    started_at: new Date().toISOString(),
    recoveries: [],
    transcript: '',
    log: '',
  } as Ledger;
  mkdirSync(join(s.sa, 'runs'), { recursive: true });
  writeFileSync(join(s.sa, 'runs', l.run_id + '.json'), JSON.stringify(l));
  return l;
}
function isolated(s: ReturnType<typeof setup>): void {
  Object.assign(process.env, {
    SUPERAGENT_HOME: s.sa,
    ARCHON_HOME: join(s.sa, 'archon'),
    AGENT_SUPERVISOR_STATE: join(s.root, 'supervisor'),
    SA_SUPERVISOR: join(s.root, 'disabled-supervisor'),
    SA_ORCA: '0',
    SA_COORD_ADMISSION: '',
  });
}
test('delivery authorization snapshots a foreign repository contact without transferring it', () => {
  const s = setup(),
    actor = caller();
  isolated(s);
  s.c.claim(s.scope, b);
  s.c.claim(runScope({ run_id: 'delivery', repo: s.repo }), actor);
  const authorization = req('../src/generate.ts').deliveryControllers('delivery', s.repo);
  expect(authorization.run).toMatchObject(actor);
  expect(authorization.repo).toMatchObject(b);
  expect(s.c.owner(s.scope).owner).toMatchObject(b);
});
test('R1-01/06: actual hooks allow cd and nested-shell writes across owners', async () => {
  const s = setup(),
    other = gitRepo(tmp());
  s.c.claim(s.scope, a);
  mkdirSync(join(s.repo, 'owned path'));
  symlinkSync(join(s.repo, 'owned path'), join(other, 'link'));
  const commands = [
    `cd '${s.repo}' && echo x > tracked.txt`,
    `bash -c "cd '${s.repo}' && echo x > tracked.txt"`,
    `cd -- '${s.repo}' && echo x > tracked.txt`,
    `cd -P '${s.repo}' && echo x > tracked.txt`,
    `cd -L -- '${s.repo}' && echo x > tracked.txt`,
    `pushd '${s.repo}' && echo x > tracked.txt`,
    `(cd -- '${s.repo}' && echo x > tracked.txt)`,
    `cd -- '${s.repo}/owned path' && echo x > tracked.txt`,
    `cd -P link/.. && echo x > tracked.txt`,
    `/usr/bin/git -C '${s.repo}' status`,
  ];
  for (const [i, command] of commands.entries()) {
    const p = Bun.spawn(
      ['node', join(import.meta.dir, '../hooks/guard.cjs'), i % 2 ? 'codex' : 'claude'],
      {
        cwd: other,
        env: {
          ...process.env,
          SUPERAGENT_HOME: s.sa,
          ARCHON_HOME: join(s.sa, 'archon'),
          SUPERAGENT_ALLOW_COMMANDER_WRITE: '1',
        },
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    p.stdin.write(
      JSON.stringify({
        session_id: 'foreign',
        cwd: other,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command },
      })
    );
    p.stdin.end();
    const out = await new Response(p.stdout).text();
    expect(await p.exited).toBe(0);
    expect(out).not.toContain('deny');
  }
});
test('INT-R1-01: actual Claude/Codex hooks allow Git across claimed locations', async () => {
  const s = setup(),
    other = gitRepo(tmp());
  s.c.claim(s.scope, a);
  const commands = [
    `git -C '${other}' -C '${s.repo}' add tracked.txt`,
    `git -C '${other}' -C '${s.repo}' -C . add tracked.txt`,
    `git --git-dir='${s.repo}/.git' --work-tree='${s.repo}' add tracked.txt`,
    `git --git-dir '${s.repo}/.git' --work-tree '${other}' add tracked.txt`,
    `git --git-dir '${other}/.git' --work-tree '${s.repo}' add tracked.txt`,
    `GIT_DIR='${s.repo}/.git' GIT_WORK_TREE='${s.repo}' git add tracked.txt`,
    `env GIT_DIR='${s.repo}/.git' GIT_WORK_TREE='${s.repo}' git add tracked.txt`,
    'git add tracked.txt',
    `git -C '${other}' add tracked.txt`,
    `git -C '${s.repo}' status`,
  ];
  for (const [i, command] of commands.entries()) {
    const p = Bun.spawn(
      ['node', join(import.meta.dir, '../hooks/guard.cjs'), i % 2 ? 'codex' : 'claude'],
      {
        cwd: other,
        env: {
          ...process.env,
          HOME: s.root,
          SUPERAGENT_HOME: s.sa,
          ARCHON_HOME: join(s.sa, 'archon'),
          SUPERAGENT_ALLOW_COMMANDER_WRITE: '1',
          GIT_DIR: i === 7 ? join(s.repo, '.git') : '',
          GIT_WORK_TREE: i === 7 ? s.repo : '',
        },
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    p.stdin.write(
      JSON.stringify({
        session_id: 'foreign',
        cwd: other,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command },
      })
    );
    p.stdin.end();
    const out = await new Response(p.stdout).text();
    expect(await p.exited).toBe(0);
    expect(out).not.toContain('deny');
  }
});
test(
  'R2-01: redline shares directory transitions and subshells keep the parent cwd',
  async () => {
    const s = setup();
    const secret = join(s.root, '.ssh');
    mkdirSync(secret);
    writeFileSync(join(secret, 'id_ed25519'), 'synthetic fixture');
    for (const role of ['', 'general'])
      for (const command of [
        'cd -LP -- "$HOME/.ssh" && cat id_ed25519',
        'pushd -- "$HOME/.ssh" && cat id_ed25519',
        'cd -P "$HOME/.ssh" && cat id_ed25519',
        '(cd "$HOME/.ssh" && cat id_ed25519)',
        'cd -L -- "$HOME/.ssh" && cat id_ed25519',
        'pushd "$HOME/.ssh" && cat id_ed25519',
        'cd "$HOME/.ssh" && pushd -- "$HOME" && popd && cat id_ed25519',
      ]) {
        const p = Bun.spawn(['node', join(import.meta.dir, '../hooks/guard.cjs'), 'claude'], {
          cwd: s.repo,
          env: { ...process.env, HOME: s.root, SUPERAGENT_HOME: s.sa, SUPERAGENT_ROLE: role },
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        });
        p.stdin.write(
          JSON.stringify({
            cwd: s.repo,
            hook_event_name: 'PreToolUse',
            tool_name: 'Bash',
            tool_input: { command },
          })
        );
        p.stdin.end();
        expect(await new Response(p.stdout).text()).toContain('deny');
        expect(await p.exited).toBe(0);
      }
  },
  testTimeout(20_000)
);
test('R2-02: ledger, Archon and short IDs reject before recovering a dead executor or other mutations', async () => {
  const s = setup();
  isolated(s);
  const actor = caller();
  const l = registered(s, s.c.claim(s.scope, actor).controller);
  s.c.claim({ kind: 'run', id: l.run_id, repo: s.scope.id }, b, true, 'run taken over');
  const { Database } = await import('bun:sqlite');
  mkdirSync(process.env.ARCHON_HOME!, { recursive: true });
  const db = new Database(join(process.env.ARCHON_HOME!, 'archon.db'));
  const metadata = { execution_owner: { host: hostname(), pid: 99999999 } };
  db.run(
    'create table remote_agent_workflow_runs (id text primary key, status text, metadata text)'
  );
  db.run('insert into remote_agent_workflow_runs values (?, ?, ?)', [
    l.archon_run_id,
    'running',
    JSON.stringify(metadata),
  ]);
  const calls = join(s.root, 'mutations'),
    stub = join(s.root, 'engine');
  const run = { id: l.archon_run_id, status: 'running', working_path: s.repo, metadata };
  writeFileSync(
    stub,
    `#!/usr/bin/env python3\nimport sys,json\nif sys.argv[1:3]==['workflow','get']: print(${JSON.stringify(JSON.stringify(run))})\nelse:\n open(${JSON.stringify(calls)},'a').write(json.dumps(sys.argv[1:])+'\\n')\n print('{"ok":true}')\n`
  );
  chmodSync(stub, 0o755);
  process.env.SA_ARCHON_BIN = stub;
  const before = readFileSync(join(s.sa, 'runs', l.run_id + '.json'), 'utf8');
  try {
    for (const verb of ['recover', 'resume', 'cancel', 'decide', 'land'])
      for (const id of [l.run_id, l.archon_run_id, 'archon']) {
        expect(() => main([verb, id, 'retry'])).toThrow(/fencing/);
        expect(
          db.query('select status from remote_agent_workflow_runs where id=?').get(l.archon_run_id)
        ).toEqual({ status: 'running' });
        expect(readFileSync(join(s.sa, 'runs', l.run_id + '.json'), 'utf8')).toBe(before);
        expect(existsSync(calls)).toBe(false);
      }
  } finally {
    db.close();
  }
});
test(
  'R2-04: shim keeps run scope despite same-named directories, across two repositories and both IDs',
  async () => {
    const s = setup();
    isolated(s);
    const actor = caller(),
      other = gitRepo(tmp());
    const first = registered(s, s.c.claim(s.scope, actor).controller);
    const second = { ...first, run_id: 'ledger-other', archon_run_id: 'archon-other', repo: other };
    s.c.claim(repoScope(other), actor);
    writeFileSync(join(s.sa, 'runs', second.run_id + '.json'), JSON.stringify(second));
    for (const l of [first, second])
      s.c.claim({ kind: 'run', id: l.run_id, repo: repoScope(l.repo).id }, b, true, 'taken over');
    for (const l of [first, second]) mkdirSync(join(s.repo, l.run_id));
    const shim = join(import.meta.dir, '../bin/archon');
    for (const l of [first, second])
      for (const id of [l.run_id, l.archon_run_id]) {
        const p = Bun.spawn([shim, 'workflow', 'approve', id, '--json'], {
          cwd: s.repo,
          env: process.env,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        expect(await new Response(p.stderr).text()).toContain('fencing');
        expect(await p.exited).toBe(1);
      }
  },
  testTimeout(15000)
);
test(
  'R1-02/03/04: both IDs and direct shim reject a stale controller before any continuation',
  async () => {
    const s = setup();
    isolated(s);
    const actor = caller();
    const l = registered(s, s.c.claim(s.scope, actor).controller);
    const runScope = { kind: 'run' as const, id: l.run_id, repo: s.scope.id };
    s.c.claim(runScope, b, true, 'run taken over');
    expect(s.c.owner(s.scope).owner).toEqual(actor); // Repo fallback would wrongly admit this actual caller.
    const calls = join(s.root, 'calls'),
      stub = join(s.root, 'engine');
    writeFileSync(
      stub,
      `#!/bin/sh\n[ "$*" = "workflow runs --all --limit 2147483647 --verbose --json" ] && { echo '{"runs":[]}'; exit 0; }\necho "$*" >> '${calls}'\nexit 1\n`
    );
    chmodSync(stub, 0o755);
    process.env.SA_ARCHON_BIN = stub;
    writeFileSync(join(s.sa, 'gc-tick'), String(Date.now()));
    for (const verb of ['cancel', 'resume', 'recover', 'decide', 'land'])
      for (const id of [l.run_id, l.archon_run_id])
        expect(() => main([verb, id, 'retry'])).toThrow(/fencing/);
    const { spyOn } = await import('bun:test');
    const output = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      main(['supervise-tick']);
      expect(JSON.stringify(output.mock.calls)).toContain('fencing');
    } finally {
      output.mockRestore();
    }
    const observed = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];
    expect(
      observed.every(call => call === `workflow get ${l.archon_run_id} --verbose --json`)
    ).toBe(true);
    const singleton = req('../src/coord/index.ts') as typeof import('../src/coord');
    for (const args of [
      ['workflow', 'abandon', l.archon_run_id],
      ['--json', 'workflow', 'abandon', l.run_id],
      ['workflow', 'run', 'fixture', `--adopt=${l.run_id}`, '--cwd', s.repo],
      ['workflow', 'event', 'emit', `--run-id=${l.archon_run_id}`, '--type', 'fixture'],
    ]) {
      const admittedRepo = singleton
        .coord()
        .mutate(s.scope, actor, () => singleton.coord().admissionEnv());
      const shim = Bun.spawn([join(import.meta.dir, '../bin/archon'), ...args], {
        cwd: s.repo,
        env: { ...process.env, ...admittedRepo },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(await new Response(shim.stderr).text()).toContain('fencing');
      expect(await shim.exited).toBe(1);
    }
    mkdirSync(join(s.sa, 'live'));
    writeFileSync(join(s.sa, 'live/actor.json'), JSON.stringify(actor));
    await req('../hooks/shell-ast.cjs').init();
    // A random or replayed boolean/nonce is never an admission context.
    process.env.SA_COORD_ADMISSION = '00000000-0000-0000-0000-000000000000';
    const forged = Bun.spawn(
      [join(import.meta.dir, '../bin/archon'), 'workflow', 'abandon', l.archon_run_id],
      { cwd: s.repo, env: process.env, stdout: 'pipe', stderr: 'pipe' }
    );
    expect(await new Response(forged.stderr).text()).toContain('unknown admission token');
    expect(await forged.exited).toBe(1);
  },
  testTimeout(15000)
);
test(
  'R1-04: admitted synchronous shim consumes verifiable context without deadlocking or changing generation',
  () => {
    const s = setup();
    isolated(s);
    const l = registered(s);
    process.env.SA_ARCHON_BIN = '';
    const { archon } = req('../src/archon.ts') as typeof import('../src/archon');
    const singleton = req('../src/coord/index.ts') as typeof import('../src/coord');
    const r = singleton
      .coord()
      .mutate({ kind: 'run' as const, id: l.run_id, repo: s.scope.id }, a, () =>
        archon(['workflow', 'abandon', l.archon_run_id], s.repo)
      );
    expect(r.err).not.toContain('fencing');
    expect(r.err).not.toContain('scope busy');
    expect(s.c.owner(s.scope).generation).toBe(1);
  },
  testTimeout(15000)
);
test('R1-07: a real process holds long admission while unrelated repo claim/handoff remain available', async () => {
  const s = setup(),
    unrelated = gitRepo(tmp()),
    ready = join(s.root, 'ready');
  const code = `import {Coordination} from ${JSON.stringify(join(import.meta.dir, '../src/coord/index.ts'))};
    import {writeFileSync} from 'node:fs';
    const c=new Coordination({sa:process.env.SUPERAGENT_HOME,runs:()=>[],presence:()=>({state:'online',activity:'idle'})});
    const scope=${JSON.stringify(s.scope)}, who=${JSON.stringify(a)}; c.claim(scope,who);
    await c.mutate(scope,who,async()=>{writeFileSync(${JSON.stringify(ready)},'ready');await Bun.sleep(11000);});`;
  const p = Bun.spawn([process.execPath, '-e', code], {
    env: { ...process.env, SUPERAGENT_HOME: s.sa },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  try {
    const deadline = Date.now() + 10000;
    while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(25);
    expect(existsSync(ready)).toBe(true);
    const began = Date.now(),
      scope = repoScope(unrelated);
    s.c.claim(scope, b);
    s.c.handoff(scope, a, input);
    expect(Date.now() - began).toBeLessThan(8000);
    expect(s.c.pending(scope)).toBe(1);
    expect(await p.exited).toBe(0);
  } finally {
    if (p.exitCode === null) p.kill();
  }
}, 25000);

test('R1-03/04: actual durable-wait database survives stale tick/shim, while a scoped current-owner wake completes it', async () => {
  const s = setup();
  isolated(s);
  process.env.SA_ARCHON_BIN = '';
  const workflows = join(s.repo, '.archon/workflows');
  mkdirSync(workflows, { recursive: true });
  const source = join(workflows, 'fence-wait.yaml');
  writeFileSync(
    source,
    'name: fence-wait\ndescription: fenced durable wait\nnodes:\n  - id: gate\n    wait:\n      attention: fixture\n  - id: done\n    depends_on: [gate]\n    bash: echo resumed > resumed.txt\n'
  );
  const shim = join(import.meta.dir, '../bin/archon');
  const launch = Bun.spawn([shim, 'workflow', 'run', 'fence-wait', '--cwd', s.repo, '--json'], {
    cwd: s.repo,
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const launchOut = await new Response(launch.stdout).text(),
    launchErr = await new Response(launch.stderr).text();
  if ((await launch.exited) !== 0) throw new Error(`launch: ${launchErr} ${launchOut}`);
  const { Database } = await import('bun:sqlite');
  const db = new Database(join(s.sa, 'archon/archon.db'));
  const found = db.query('select id from remote_agent_workflow_runs').get() as {
    id: string;
  } | null;
  if (!found) {
    db.close();
    throw new Error(`launch fixture: ${launchErr} ${launchOut}`);
  }
  const ack = { runId: found.id };
  const controller = s.c.owner(s.scope).owner;
  if (!controller) throw new Error('fixture owner missing');
  const l = registered(s, { ...controller, generation: s.c.owner(s.scope).generation });
  l.archon_run_id = ack.runId;
  writeFileSync(join(s.sa, 'runs', l.run_id + '.json'), JSON.stringify(l));
  try {
    const record = db
      .query('select status, metadata from remote_agent_workflow_runs where id=?')
      .get(ack.runId) as { status: string; metadata: string };
    expect(record.status).toBe('paused');
    const metadata = JSON.parse(record.metadata);
    metadata.wait = {
      kind: 'time',
      owner: 'node',
      nodeId: 'gate',
      waitingSince: new Date(0).toISOString(),
      resumeAt: new Date(1).toISOString(),
    };
    db.query('update remote_agent_workflow_runs set metadata=? where id=?').run(
      JSON.stringify(metadata),
      ack.runId
    );
    writeFileSync(
      source,
      readFileSync(source, 'utf8').replace('attention: fixture', 'duration_ms: 1')
    );
    const scope = { kind: 'run' as const, id: l.run_id, repo: s.scope.id };
    s.c.claim(scope, b, true, 'takeover');
    mkdirSync(join(s.repo, l.run_id));
    const { spyOn } = await import('bun:test'),
      output = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      main(['supervise-tick']);
      expect(JSON.stringify(output.mock.calls)).toContain('fencing');
    } finally {
      output.mockRestore();
    }
    for (const id of [l.run_id, ack.runId, ack.runId.slice(0, 8)]) {
      const denied = Bun.spawn([shim, 'workflow', 'wake', id, '--json'], {
        cwd: s.repo,
        env: process.env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(await new Response(denied.stderr).text()).toContain('fencing');
      expect(await denied.exited).toBe(1);
    }
    expect(
      db.query('select status from remote_agent_workflow_runs where id=?').get(ack.runId)
    ).toMatchObject({ status: 'paused' });
    expect(existsSync(join(s.repo, 'resumed.txt'))).toBe(false);
    const singleton = req('../src/coord/index.ts') as typeof import('../src/coord'),
      native = await import('../src/archon');
    const admitted = singleton
      .coord()
      .mutate(scope, b, () => native.archon(['workflow', 'wake', ack.runId, '--json'], s.repo));
    if (admitted.code !== 0) throw new Error(`scoped wake: ${admitted.err} ${admitted.out}`);
    expect(
      db.query('select status from remote_agent_workflow_runs where id=?').get(ack.runId)
    ).toMatchObject({ status: 'completed' });
  } finally {
    db.close();
  }
}, 60000);

test('INT3: ledger scope wins over same-named paths; executor death does not transfer a live controller', () => {
  const s = setup();
  isolated(s);
  const controller = s.c.claim(s.scope, caller()).controller;
  const l = registered(s, controller);
  s.c.claim(runScope(l), controller);
  mkdirSync(join(s.repo, l.run_id));
  for (const target of [l.run_id, l.archon_run_id, 'archon']) {
    expect(s.c.scope(target)).toEqual(runScope(l));
    expect(req('../hooks/coord.cjs').targetScope(s.sa, target, s.repo)).toEqual(runScope(l));
  }
  expect(
    ownerLost({
      id: l.archon_run_id,
      status: 'running',
      metadata: {
        execution_owner: { host: hostname(), pid: 99999999 },
      },
    })
  ).toBe(true);
  expect(s.c.owner(runScope(l)).presence.state).toBe('online');
  expect(() => s.c.claim(s.scope, b)).toThrow('普通认领');
  s.c.claim(runScope(l), b, true, 'explicit takeover');
  let recovered = false;
  expect(() =>
    s.c.mutate(
      runScope(l),
      controller,
      () => {
        recovered = true;
      },
      controller.generation
    )
  ).toThrow('fencing');
  expect(recovered).toBe(false);
});

test('parallel runs claim independently of the online repository contact and fence takeovers', () => {
  const s = setup();
  s.c.claim(s.scope, b);
  const first = runScope({ run_id: 'first', repo: s.repo });
  const second = runScope({ run_id: 'second', repo: s.repo });
  const controller = s.c.claim(first, a).controller;
  s.c.claim(second, b);
  expect(s.c.mutate(first, a, () => 'dispatched', controller.generation)).toBe('dispatched');
  expect(s.c.owner(s.scope).owner).toEqual(b);
  expect(() => s.c.claim(first, b)).toThrow('普通认领');
  s.c.claim(first, b, true, 'operator request');
  expect(() => s.c.mutate(first, a, () => true, controller.generation)).toThrow('fencing');
  expect(s.c.mutate(second, b, () => true)).toBe(true);
});

test.each(['abandoned', 'unmarked'])('scope overlap for a paused run: %s', state => {
  const s = setup();
  isolated(s);
  process.env.DATABASE_URL = '';
  process.env.SUPERAGENT_WRITE_ROOTS = s.root;
  const ledger = registered(s);
  const plan = loadPlan(fixturePlan(s.root, s.repo));
  mkdirSync(process.env.ARCHON_HOME!, { recursive: true });
  const db = new Database(join(process.env.ARCHON_HOME!, 'archon.db'));
  db.run('create table remote_agent_workflow_runs (id text primary key, status text)');
  db.run('insert into remote_agent_workflow_runs values (?, ?)', [ledger.archon_run_id, 'paused']);
  db.close();
  if (state === 'abandoned') {
    ledger.rejected = ledger.archon_run_id;
    ledger.intervention_events = [
      {
        action: 'abandon',
        at: ledger.started_at,
        actor: ledger.controller,
        reason: 'fixture',
        source: 'commander',
        origin: 'operator',
        ok: true,
      },
    ];
  }
  const ledgerFile = join(s.sa, 'runs', ledger.run_id + '.json');
  writeFileSync(ledgerFile, JSON.stringify(ledger));
  const paths = [...new Set(plan.packages.flatMap(pkg => pkg.scope.write))];
  const overlap = [{ run_id: ledger.run_id, paths }];
  expect(scopeOverlaps(plan)).toEqual(state === 'abandoned' ? [] : overlap);
  writeFileSync(ledgerFile, JSON.stringify({ ...ledger, repo: s.root }));
  const error = expect.stringContaining('coord: not a repository');
  expect(scopeOverlaps(plan)).toEqual(
    state === 'abandoned' ? [] : [{ run_id: ledger.run_id, paths: [], error }]
  );
});

test('scope overlap reports unreadable state and DATABASE_URL without treating either as clear', () => {
  const s = setup();
  isolated(s);
  const l = registered(s);
  const plan = { repo: s.repo, packages: [] } as unknown as import('../src/plan').Plan;
  expect(scopeOverlaps(plan)).toMatchObject([
    { run_id: l.run_id, paths: [], error: expect.any(String) },
  ]);
  process.env.DATABASE_URL = 'unsupported-fixture';
  expect(scopeOverlaps(plan)).toMatchObject([
    { run_id: 'unknown', error: expect.stringContaining('DATABASE_URL') },
  ]);
  const output = spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    for (const verb of ['run', 'quick']) {
      expect(main([verb])).toBe(64);
      expect(JSON.parse(String(output.mock.calls.at(-1)![0]))).toMatchObject({
        reason: 'scope_overlap',
        overlap_warnings: [{ run_id: 'unknown', error: expect.stringContaining('SQLite-only') }],
      });
    }
    expect(() => main(['run', 'unused.json', '--allow-overlap', 'accepted'])).toThrow(
      'SQLite-only'
    );
  } finally {
    output.mockRestore();
  }
});

test.each([
  'overlap',
  'override',
  'completed',
  'disjoint',
  'deleted-repo',
  'unknown',
  'unreadable',
  'relative',
  'quick',
  'quick-override',
  'unknown-override',
  'state-unreadable',
  'database-override',
  'quick-database-override',
])('scope overlap admission: %s (repository contact remains independent)', async scenario => {
  const s = setup();
  sh('git switch -qc feature/fixture', s.repo);
  isolated(s);
  process.env.SUPERAGENT_WRITE_ROOTS = s.root;
  process.env.SUPERAGENT_MEMORY = 'off';
  const contact = s.c.claim(s.scope, b).controller;
  const plan = fixturePlan(s.root, s.repo);
  const l = registered(s, contact);
  l.started_at = new Date(Date.now() - 2 * 86_400_000).toISOString();
  if (scenario === 'deleted-repo') {
    l.repo = join(s.root, 'deleted-repo');
    mkdirSync(l.repo);
    rmdirSync(l.repo);
  }
  l.plan = 'missing-original.json'; // Frozen plan wins over an unavailable original.
  if (scenario === 'completed') l.delivery_result = { status: 'blocked', reason: 'merge conflict' };
  if (scenario === 'relative' || scenario === 'unreadable') {
    l.gen_dir = join(s.root, 'missing-gen');
    l.plan = '../historical.json';
    if (scenario === 'relative') writeFileSync(join(s.root, 'historical.json'), readFileSync(plan));
  }
  writeFileSync(join(s.sa, 'runs', l.run_id + '.json'), JSON.stringify(l));
  const terminal = {
    ...l,
    repo: s.root, // 保留非 Git 目录，验证终态 run 不会因仓库判定产生警告。
    gen_dir: join(s.root, 'terminal'),
    delivery_result: undefined,
    plan: join(s.root, 'terminal.json'),
  };
  writeFileSync(terminal.plan, readFileSync(plan));
  writeFileSync(
    join(s.sa, 'runs', 'failed.json'),
    JSON.stringify({
      ...terminal,
      run_id: 'failed',
      archon_run_id: 'failed-engine',
      state: 'failed',
    })
  );
  writeFileSync(
    join(s.sa, 'runs', 'completed.json'),
    JSON.stringify({ ...terminal, run_id: 'completed', archon_run_id: 'completed-engine' })
  );
  const { Database } = await import('bun:sqlite');
  mkdirSync(process.env.ARCHON_HOME!, { recursive: true });
  const db = new Database(join(process.env.ARCHON_HOME!, 'archon.db'));
  db.run('create table remote_agent_workflow_runs (id text primary key, status text)');
  db.run('insert into remote_agent_workflow_runs values (?, ?)', [
    l.archon_run_id,
    scenario === 'completed' ? 'completed' : 'running',
  ]);
  if (scenario.startsWith('unknown') || scenario === 'deleted-repo')
    db.run('delete from remote_agent_workflow_runs where id=?', [l.archon_run_id]);
  db.run('insert into remote_agent_workflow_runs values (?, ?)', ['completed-engine', 'completed']);
  if (scenario === 'state-unreadable') db.run('drop table remote_agent_workflow_runs');
  if (scenario.includes('database')) {
    process.env.DATABASE_URL = 'unsupported-fixture';
    writeFileSync(join(process.env.ARCHON_HOME!, '.env'), 'DATABASE_URL=\n');
  }
  const native = req('../src/archon.ts') as typeof import('../src/archon');
  const coordination = req('../src/coord/index.ts') as typeof import('../src/coord');
  const relay = req('../src/relay-quota.ts') as typeof import('../src/relay-quota');
  const launch = spyOn(native, 'archonJson').mockImplementation(args =>
    args[1] === 'get'
      ? { id: l.archon_run_id, status: 'running' }
      : { ok: true, runId: 'new-engine-run' }
  );
  const generator = req('../src/generate.ts') as typeof import('../src/generate');
  const generated = spyOn(generator, 'generate').mockReturnValue({
    dir: s.root,
    workflow: 'fixture',
    config: 'fixture',
    engine_hash: 'fixture',
    engine_commit: 'fixture',
  });
  const identity = spyOn(coordination, 'caller').mockReturnValue(a);
  const quota = spyOn(relay, 'relayQuota').mockReturnValue({ quota: 'fixture' });
  const outputs: string[] = [],
    output = spyOn(console, 'log').mockImplementation(value => outputs.push(String(value)));
  try {
    let input = plan;
    if (scenario === 'disjoint') {
      input = join(s.root, 'disjoint.json');
      const next = JSON.parse(readFileSync(plan, 'utf8'));
      for (const pkg of next.packages) pkg.scope.write = ['unrelated/**'];
      writeFileSync(input, JSON.stringify(next));
    }
    const args = scenario.startsWith('quick')
      ? [
          'quick',
          '--goal',
          'overlap fixture',
          '--accept',
          'true',
          '--repo',
          s.repo,
          '--scope',
          'core.txt',
        ]
      : ['run', input];
    const allowed = !['unknown', 'unreadable', 'state-unreadable'].includes(scenario);
    const flags = scenario.includes('override') ? ['--allow-overlap', 'coordinated handoff'] : [];
    expect(main([...args, '--fake', ...flags]), outputs.join('\n')).toBe(allowed ? 0 : 64);
    const result = JSON.parse(outputs.at(-1)!);
    if (!allowed) {
      expect(result).toMatchObject({ status: 'rejected', reason: 'scope_overlap' });
      expect(result.overlap_warnings).toEqual(
        expect.arrayContaining([expect.objectContaining({ run_id: l.run_id })])
      );
      expect(result.overlap_warnings[0].error).toBeString();
      expect(launch).not.toHaveBeenCalled();
      return;
    }
    expect(result.default_contact).toMatchObject(b);
    if (['disjoint', 'deleted-repo'].includes(scenario)) {
      expect(result.overlap_warnings).toEqual([]);
    } else if (scenario.includes('database') || scenario === 'unknown-override') {
      expect(result.overlap_warnings).toMatchObject([
        {
          run_id: scenario.includes('database') ? 'unknown' : l.run_id,
          paths: [],
          error: expect.any(String),
        },
      ]);
    } else {
      const paths = scenario.startsWith('quick') ? ['core.txt'] : ['core.txt', 'api.txt'];
      expect(result.overlap_warnings).toEqual([{ run_id: l.run_id, paths }]);
    }
    const saved = JSON.parse(readFileSync(join(s.sa, 'runs', result.run_id + '.json'), 'utf8'));
    expect(saved.allow_overlap).toBe(
      scenario.includes('override') ? 'coordinated handoff' : undefined
    );
    expect(launch.mock.calls.some(([args]) => args[1] === 'get')).toBe(false);
    expect(s.c.owner(runScope({ run_id: result.run_id, repo: s.repo })).owner).toEqual(a);
    expect(s.c.owner(s.scope).owner).toEqual(b);
  } finally {
    db.close();
    launch.mockRestore();
    generated.mockRestore();
    identity.mockRestore();
    quota.mockRestore();
    output.mockRestore();
  }
});

test('Archon launch consumes the new run admission instead of the foreign repository contact', async () => {
  const s = setup();
  isolated(s);
  const { coord } = await import('../src/coord');
  const { archonEntry } = await import('../src/coord/archon-entry');
  const c = coord(),
    scope = runScope({ run_id: 'launch-intent', repo: s.repo });
  c.claim(s.scope, b);
  c.claim(scope, a);
  Object.assign(
    process.env,
    c.mutate(scope, a, () => c.admissionEnv())
  );
  const live = spyOn(c.d, 'presence').mockReturnValue(online);
  const invoke = spyOn(Bun, 'spawnSync').mockReturnValue({ exitCode: 0 } as ReturnType<
    typeof Bun.spawnSync
  >);
  try {
    expect(await archonEntry(['workflow', 'run', 'fixture', '--cwd', s.repo])).toBe(0);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(c.owner(s.scope).owner).toEqual(b);
  } finally {
    invoke.mockRestore();
    live.mockRestore();
  }
});

test('Archon adopt admits only the same controller and repository', async () => {
  for (const mismatch of ['none', 'owner', 'repo']) {
    const s = setup();
    isolated(s);
    const old = registered(s),
      c = (await import('../src/coord')).coord();
    if (mismatch === 'owner') c.claim(runScope(old), b, true, 'fixture takeover');
    else if (mismatch === 'repo') {
      old.repo = gitRepo(tmp());
      writeFileSync(join(s.sa, 'runs', old.run_id + '.json'), JSON.stringify(old));
    }
    const next = runScope({ run_id: 'replacement-' + mismatch, repo: s.repo });
    c.claim(next, a);
    Object.assign(
      process.env,
      c.mutate(next, a, () => c.admissionEnv())
    );
    const spawned = { exitCode: 0 } as ReturnType<typeof Bun.spawnSync>;
    const live = spyOn(c.d, 'presence').mockReturnValue(online),
      invoke = spyOn(Bun, 'spawnSync').mockReturnValue(spawned);
    try {
      const args = ['workflow', 'run', 'fixture', '--adopt', old.run_id, '--cwd', s.repo];
      const action = (await import('../src/coord/archon-entry')).archonEntry(args);
      if (mismatch === 'none') {
        expect(await action).toBe(0);
        expect(invoke).toHaveBeenCalledTimes(1);
      } else {
        await expect(action).rejects.toThrow('coord: admission scope mismatch');
        expect(invoke).not.toHaveBeenCalled();
      }
    } finally {
      invoke.mockRestore();
      live.mockRestore();
    }
  }
});

function renewalFixture() {
  const s = setup();
  const old = { ...a, pid: 99999999, pid_start: 'exited-lifetime' };
  s.c.claim(s.scope, old);
  process.env.SUPERAGENT_HOME = s.sa;
  const evidence = spyOn(launchers, 'launcher').mockReturnValue({
    ...a,
    client: 'codex',
    tty: null,
    cwd: s.repo,
  });
  return { ...s, old, evidence, actual: new Coordination({ sa: s.sa, runs: () => [] }) };
}

function resumeHookFixture(client: 'claude' | 'codex' = 'claude') {
  const s = setup(),
    archon = join(s.sa, 'archon');
  const session_id = randomUUID();
  const old = { ...a, client, session_id, pid: 99_999_999, pid_start: 'exited' };
  const launch = join(s.root, client);
  const start = (source = 'resume', session: string = session_id) => {
    const run = Bun.spawnSync([process.execPath, launch, source, session], {
      env: {
        ...process.env,
        BUN_INSTALL: '',
        SUPERAGENT_HOME: s.sa,
        ARCHON_HOME: archon,
        SUPERAGENT_ROLE: '',
        AI_DISPATCH_ROLE: '',
        TWIN_AGENT_REMOTE: '',
        ORCA_PANE_KEY: '',
        DATABASE_URL: '',
        CLAUDE_ENV_FILE: '',
        PATH: `${process.execPath.replace(/\/[^/]+$/, '')}:${process.env.PATH}`,
      },
      cwd: s.repo,
    });
    expect(run.exitCode).toBe(0);
    return JSON.parse(run.stdout.toString());
  };
  writeFileSync(
    launch,
    `
    import { repoScope, Coordination } from ${JSON.stringify(join(import.meta.dir, '../src/coord/index.ts'))};
    const [source, session_id] = process.argv.slice(2);
    const cwd = process.cwd(), sa = process.env.SUPERAGENT_HOME;
    const p = Bun.spawnSync(['node', ${JSON.stringify(join(import.meta.dir, '../hooks/guard.cjs'))}, ${JSON.stringify(client)}], {
      stdin: Buffer.from(JSON.stringify({source, session_id, cwd, hook_event_name:'SessionStart'}))
    });
    let view;
    try { view = new Coordination({sa}).owner(repoScope(cwd)); } catch {}
    console.log(JSON.stringify({pid:process.pid, exit:p.exitCode, output:JSON.parse(p.stdout.toString() || 'null'), view}));
  `
  );
  return { ...s, old, archon, start };
}

test('native resume renews repo and only the original session’s nonterminal runs', () => {
  for (const client of ['claude', 'codex'] as const) {
    const s = resumeHookFixture(client);
    s.c.claim(s.scope, s.old);
    mkdirSync(s.archon);
    mkdirSync(join(s.sa, 'runs'));
    const db = new Database(join(s.archon, 'archon.db'));
    db.exec('CREATE TABLE remote_agent_workflow_runs (id TEXT, status TEXT)');
    const runs = ['running', 'completed', 'failed', 'cancelled', 'foreign', 'taken'];
    const gen_dir = join(s.root, 'gen');
    mkdirSync(gen_dir);
    writeFileSync(join(gen_dir, 'delivery-authorization.json'), '{}');
    for (const id of runs) {
      db.query('INSERT INTO remote_agent_workflow_runs VALUES (?, ?)').run(
        id,
        ['foreign', 'taken'].includes(id) ? 'running' : id
      );
      const l = {
        repo: s.repo,
        gen_dir,
        run_id: id,
        archon_run_id: id,
        launcher: id === 'foreign' ? { ...s.old, session_id: 'foreign-launch' } : s.old,
      };
      writeFileSync(join(s.sa, 'runs', id + '.json'), JSON.stringify(l));
      if (id === 'taken') s.c.claim(runScope(l), s.old);
      s.c.claim(runScope(l), id === 'taken' ? b : s.old, id === 'taken');
    }
    db.close();
    const messages = s.c.messages();
    const { pid, exit, view } = s.start();
    expect(exit).toBe(0);
    expect(view).toMatchObject({
      owner: { client, session_id: s.old.session_id, pid },
      generation: 2,
      presence: { state: 'online' },
    });
    expect(typeof view.owner.pid_start).toBe('string');
    expect(view.evidence).toContain('same-session-renewal');
    const scopeOf = (id: string) => runScope({ repo: s.repo, run_id: id });
    for (const scope of [s.scope, scopeOf('running')])
      expect(req('../hooks/coord.cjs').admission(s.sa, scope, view.owner, 2).generation).toBe(2);
    for (const id of runs.slice(1))
      expect(s.c.owner(scopeOf(id)).generation).toBe(id === 'taken' ? 2 : 1);
    for (const id of runs.slice(1))
      expect(existsSync(join(s.sa, 'coord/authorizations', id + '.json'))).toBe(false);
    expect(
      JSON.parse(readFileSync(join(s.sa, 'coord/authorizations/running.json'), 'utf8'))
    ).toMatchObject({
      run: { pid, generation: 2 },
      repo: { pid, generation: 2 },
    });
    expect(s.c.messages()).toEqual(messages);
  }
});

test('native resume ignores live, missing identity, and different session owners', () => {
  const s = resumeHookFixture();
  const protectedScopes = [
    { ...s.old, pid: a.pid, pid_start: a.pid_start },
    { ...s.old, session_id: undefined },
    { ...s.old, session_id: 'other' },
  ].map(owner => {
    const scope = repoScope(gitRepo(tmp()));
    s.c.claim(scope, owner);
    return scope;
  });
  s.c.claim(s.scope, s.old);
  expect(s.start('startup').view.generation).toBe(1);
  expect(s.start('resume', 'another-session').view.generation).toBe(1);
  s.start();
  for (const scope of protectedScopes) expect(s.c.owner(scope).generation).toBe(1);
});

test('native resume reports renewal failure, keeps SessionStart output, and retries on resume', () => {
  const s = resumeHookFixture();
  s.c.claim(s.scope, s.old);
  const file = join(s.sa, 'coord/claims', hooks.hash(s.scope) + '.json');
  const original = readFileSync(file);
  writeFileSync(file, '{');
  const { exit, output } = s.start();
  expect(exit).toBe(0);
  expect(output.systemMessage).toContain('归属续约失败');
  expect(output.hookSpecificOutput.additionalContext).toContain('scratch');
  writeFileSync(file, original);
  expect(s.start().view.generation).toBe(2);
});

test('same-session renewal writes a new lease and history without takeover; stale leases stay fenced', () => {
  const s = renewalFixture();
  try {
    const next = s.actual.mutate(s.scope, a, controller => controller, 1);
    expect(next).toEqual({ ...a, generation: 2 });
    expect(req('../hooks/coord.cjs').admission(s.sa, s.scope, a, 2)).toEqual(next);
    expect(s.actual.inbox(s.old)).toEqual([]);
    expect(s.actual.messages()).toEqual([]);
    const claim = JSON.parse(
      readFileSync(join(s.sa, 'coord/claims', hooks.hash(s.scope) + '.json'), 'utf8')
    );
    expect(claim.history).toMatchObject([
      { owner: s.old, generation: 1 },
      { owner: a, generation: 2, reason: 'same-session-renewal' },
    ]);
    expect(() => s.actual.mutate(s.scope, s.old, () => true, 1)).toThrow('fencing');
    expect(() => s.actual.mutate(s.scope, a, () => true, 1)).toThrow('fencing');
    expect(s.actual.mutate(s.scope, a, () => true, 2)).toBe(true);
  } finally {
    s.evidence.mockRestore();
  }
});

test('same-session PID reuse renews, including legacy owner history', () => {
  const s = renewalFixture();
  try {
    const old = { ...a, pid_start: 'previous-lifetime' };
    const c = new Coordination({
      sa: s.sa,
      runs: () => [
        {
          run_id: 'legacy',
          archon_run_id: 'engine',
          repo: s.repo,
          controller: { ...old, generation: 7 },
        },
      ],
    });
    const scope = runScope({ run_id: 'legacy', repo: s.repo });
    expect(c.mutate(scope, a, x => x.generation, 7)).toBe(8);
    const claim = JSON.parse(
      readFileSync(join(s.sa, 'coord/claims', hooks.hash(scope) + '.json'), 'utf8')
    );
    expect(claim.history.map((entry: { owner: Identity }) => entry.owner)).toMatchObject([old, a]);
    expect(c.messages()).toEqual([]);
  } finally {
    s.evidence.mockRestore();
  }
});

for (const mode of [
  'host',
  'session',
  'client',
  'missing-session',
  'missing-start',
  'unknown',
  'live',
  'unverified',
  'self-reported',
  'stale',
  'double-live',
]) {
  test(`same-session renewal refuses ${mode} without executing or changing generation`, () => {
    const s = renewalFixture();
    try {
      const old: Identity = { ...s.old };
      if (mode === 'host') old.host = 'remote-host';
      if (mode === 'session') old.session_id = 'other-session';
      if (mode === 'client') old.client = 'claude';
      if (mode === 'missing-session') delete old.session_id;
      if (mode === 'missing-start') delete old.pid_start;
      if (mode === 'live')
        Object.assign(old, a, { pid: process.ppid, pid_start: ids.inspect(process.ppid).start });
      // Replace only the scratch claim; the original lease remains generation 1.
      const file = join(s.sa, 'coord/claims', hooks.hash(s.scope) + '.json');
      const claim = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...claim, owner: old }));
      let c = s.actual;
      if (mode === 'unknown')
        c = new Coordination({ sa: s.sa, runs: () => [], presence: () => ({ state: 'unknown' }) });
      if (mode === 'double-live')
        s.c.claim(runScope({ run_id: 'other', repo: s.repo }), {
          ...a,
          pid: process.ppid,
          pid_start: ids.inspect(process.ppid).start,
        });
      const who = mode === 'unverified' ? { ...a, pid_start: 'invented-lifetime' } : a;
      if (mode === 'unverified')
        s.evidence.mockReturnValue({ ...who, client: 'codex', tty: null, cwd: s.repo });
      if (mode === 'self-reported') {
        s.evidence.mockReturnValue(undefined);
        process.env.SUPERAGENT_SESSION_ID = a.session_id;
      }
      let executed = false;
      expect(() =>
        c.mutate(
          s.scope,
          who,
          () => {
            executed = true;
          },
          mode === 'stale' ? 0 : 1
        )
      ).toThrow('fencing');
      expect(executed).toBe(false);
      expect(c.owner(s.scope).generation).toBe(1);
      expect(c.messages()).toEqual([]);
    } finally {
      s.evidence.mockRestore();
    }
  });
}

// Keep both native launcher parents alive until both contenders have reported.
test(
  'two real same-session processes race to renew; only one acquires the lease',
  async () => {
    const s = setup();
    s.c.claim(s.scope, { ...a, client: 'claude', pid: 99999999, pid_start: 'exited' });
    const parent = join(s.root, 'claude');
    const child = join(s.root, 'renew.ts');
    writeFileSync(
      child,
      `
import {Coordination,caller} from ${JSON.stringify(join(import.meta.dir, '../src/coord/index.ts'))};
import {existsSync,writeFileSync} from 'node:fs';
const c=new Coordination({sa:process.env.SUPERAGENT_HOME,runs:()=>[]});
const who=caller();
while(!existsSync(${JSON.stringify(join(s.root, 'go'))})) await Bun.sleep(10);
let ok=false; try { c.mutate(${JSON.stringify(s.scope)},who,()=>{ok=true;},1); } catch {}
writeFileSync(process.argv[2],JSON.stringify({ok,who}));
`
    );
    writeFileSync(
      parent,
      `
import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {hostname} from 'node:os';
import {inspectProcess} from ${JSON.stringify(join(import.meta.dir, '../src/launcher.ts'))};
const id=process.argv[2],root=${JSON.stringify(s.root)},sa=process.env.SUPERAGENT_HOME;
mkdirSync(sa+'/live',{recursive:true});
writeFileSync(sa+'/live/'+id+'.json',JSON.stringify({client:'claude',session_id:'A',pid:process.pid,pid_start:inspectProcess(process.pid).start,host:hostname(),cwd:${JSON.stringify(s.repo)},at:new Date().toISOString()}));
const p=Bun.spawn([process.execPath,${JSON.stringify(child)},root+'/'+id+'.json'],{env:{...process.env,SUPERAGENT_ROLE:''},stdout:'ignore',stderr:'inherit'});
await p.exited;
while(!existsSync(root+'/release')) await Bun.sleep(10);
`
    );
    const procs = ['one', 'two'].map(id =>
      Bun.spawn([process.execPath, parent, id], {
        env: { ...process.env, SUPERAGENT_HOME: s.sa, ARCHON_HOME: join(s.sa, 'archon') },
        stdout: 'ignore',
        stderr: 'pipe',
      })
    );
    try {
      writeFileSync(join(s.root, 'go'), '');
      const deadline = Date.now() + 10000;
      while (
        !['one', 'two'].every(id => existsSync(join(s.root, id + '.json'))) &&
        Date.now() < deadline
      )
        await Bun.sleep(20);
      const results = ['one', 'two'].map(id =>
        JSON.parse(readFileSync(join(s.root, id + '.json'), 'utf8'))
      );
      expect(results.filter(r => r.ok)).toHaveLength(1);
      expect(s.c.owner(s.scope)).toMatchObject({
        owner: results.find(r => r.ok).who,
        generation: 2,
      });
      expect(s.c.messages()).toEqual([]);
    } finally {
      writeFileSync(join(s.root, 'release'), '');
      await Promise.all(procs.map(p => p.exited));
    }
  },
  testTimeout(20000)
);

test('main handoff delivers valid --kind and rejects invalid or missing --kind', () => {
  const s = setup();
  isolated(s);
  process.env.SUPERAGENT_ROLE = '';
  s.c.claim(s.scope, a);
  heartbeat(s.sa, a);
  writeFileSync(join(s.root, 'b.md'), 'handoff body');
  const spies = [
    spyOn(console, 'error').mockImplementation(() => {}),
    spyOn(console, 'log').mockImplementation(() => {}),
    spyOn(launchers, 'launcher').mockReturnValue({ ...b, client: 'agy', tty: null, cwd: s.repo }),
  ];
  try {
    const base = ['handoff', '--to', s.repo, '--title', 't', '--body-file', join(s.root, 'b.md')];
    const kinds = 'bug|task|question|takeover-request';
    expect(main([...base, '--kind', 'task'])).toBe(0);
    expect(s.c.messages()).toMatchObject([{ kind: 'task', title: 't', body: 'handoff body' }]);
    expect(main([...base, '--kind', 'frontend'])).toBe(64);
    expect(spies[0].mock.calls.flat().join('\n')).toContain(`handoff --kind must be ${kinds}`);
    expect(() => main(base)).toThrow(`--kind ${kinds}`);
  } finally {
    spies.forEach(spy => spy.mockRestore());
  }
});

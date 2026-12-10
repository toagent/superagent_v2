import { expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { cockpit } from '../src/board/cockpit';
import { rowOf, type BoardRow, type Snapshot } from '../src/board/data';
// prettier-ignore
import { adoptedRuns, heartbeat, responsibilities, queueTickStaleAlert, shouldWriteHeartbeat, tickHealth, type TickRecord } from '../src/heartbeat';
import { coord, repoScope, same, type Identity, type Presence } from '../src/coord';
import { EXIT, type Ledger } from '../src/cli';
import { inspectProcess } from '../src/launcher';
import { cwdFilter, renderPanel } from '../src/panel';
import { generalKey } from '../src/stall';
import { gitRepo, sh, tmp } from './helpers';
const now = Date.parse('2026-10-29T10:00:00Z');
// prettier-ignore
const owner = (pid: number): Identity => ({ client: 'codex', host: 'host', pid, pid_start: `start-${String(pid)}` });
const row = (id: string, who: Identity | null, state = 'running'): BoardRow => ({
  run_id: id,
  archon_id: id,
  repo: `/repo/${id}`,
  state,
  exit: 4,
  nativeState: 'running',
  nodes: { done: 0, total: 2, current: 'code-core', currentRole: 'coder' },
  activeNodes: [
    { id: 'code-core', role: 'coder', model: 'gpt' },
    { id: 'review-core', role: 'reviewer', model: 'opus' },
  ],
  coordination: {
    owner: who,
    presence: who ? { state: 'online', activity: 'active' } : { state: 'unknown' },
    pending: 0,
  },
  started_at: '2026-10-29T09:00:00Z',
  span: { started_ms: now - 3_600_000, ended_ms: null },
  elapsed_s: 3600,
  held: null,
  lastEvent: '2026-10-29T09:55:00Z',
  recoveries: 0,
  auto_retries: 0,
  console: 'codex',
  branch: 'sa/x',
  evidence: '',
  plan: '',
  stale: false,
});

test('heartbeat groups only online owners and counts unreadable and unowned rows', () => {
  const a = owner(1),
    b = owner(2),
    dead = owner(3);
  const snap: Snapshot = {
    at: new Date(now).toISOString(),
    summary: {},
    rows: [
      row('a', a),
      row('b', b),
      row('dead', dead, 'failed'),
      row('orphan', dead, 'held:gate'),
      ...Array.from({ length: 100 }, (_, i) => ({
        ...row(`unowned-${String(i)}`, null),
        stale: true,
      })),
      ...Array.from({ length: 100 }, (_, i) => row(`unreadable-${String(i)}`, a, 'unreadable')),
    ],
  };
  const presence = (who: Identity): Presence =>
    who.pid === 3 ? { state: 'offline' } : { state: 'online', activity: 'active' };
  const result = heartbeat(snap, cockpit(snap, now), now, presence, new Set(['dead']));
  expect(result.marshals.map(m => m.owner_key)).toEqual([
    ['codex', null, 'host', 1, 'start-1'],
    ['codex', null, 'host', 2, 'start-2'],
    'unknown',
  ]);
  expect(result).toMatchObject({ unowned: 101, unreadable: 100, reclaim_pending: 0, legacy: 1 });
  expect(JSON.stringify(result).length).toBeLessThan(3000);
  expect(result.marshals[0]?.running.map(item => item.role)).toEqual(['将军·gpt', '军师·opus']);
  expect(result.reclaim_pending).toBe(0);
  expect(JSON.stringify(result)).not.toContain('dead');
  expect(result.marshals.find(item => item.owner === 'unknown')?.waiting[0]).toMatchObject({
    id: 'orphan',
    waiting_for: '无人负责',
  });
});

function runningSnapshot(repo: string): Snapshot {
  const ledger: Ledger = {
    run_id: 'run-quick',
    archon_run_id: 'archon-quick',
    repo,
    branch: 'sa/quick',
    workflow: 'quick',
    console: 'codex',
    started_at: new Date(now - 120_000).toISOString(),
    gen_dir: join(repo, 'gen'),
    plan: 'plan.json',
    log: join(repo, 'run.log'),
    transcript: join(repo, 'run.jsonl'),
    recoveries: [],
  };
  const current = rowOf(
    ledger,
    {
      id: ledger.archon_run_id,
      status: 'running',
      metadata: { execution_owner: { host: hostname(), pid: process.pid } },
      nodes: [{ nodeId: 'code-quick', state: 'running' }],
    },
    {
      now,
      roles: new Map([['code-quick', 'coder']]),
      coordination: { owner: owner(3), presence: { state: 'offline' } },
    }
  );
  return { at: new Date(now).toISOString(), summary: {}, rows: [current] };
}

const offline = (): Presence => ({ state: 'offline' });

test('heartbeat counts historical failed and cancelled deliveries and shows how to claim them', () => {
  const root = tmp(),
    repo = gitRepo(root),
    sa = join(root, 'sa'),
    path = join(root, 'worktree');
  const previous = process.env.SUPERAGENT_HOME;
  process.env.SUPERAGENT_HOME = sa;
  try {
    const head = sh('git rev-parse HEAD', repo).trim();
    sh(
      `git worktree add -qb sa/quick "${path}" && git -C "${path}" commit --allow-empty -qm task`,
      repo
    );
    mkdirSync(join(sa, 'runs'), { recursive: true });
    writeFileSync(
      join(sa, 'runs/run-quick.json'),
      JSON.stringify({
        run_id: 'run-quick',
        archon_run_id: 'archon-quick',
        repo,
        branch: 'sa/quick',
        gen_dir: '',
        workflow: 'quick',
        delivery: { branch: 'main', checkout: repo, head },
      })
    );
    for (const state of ['failed', 'cancelled']) {
      const snap = runningSnapshot(repo);
      snap.rows[0] = { ...snap.rows[0]!, state, working_path: path };
      const result = heartbeat(
        snap,
        cockpit(snap, now),
        now,
        offline,
        new Set(['run-quick']),
        new Set()
      );
      expect(result.reclaim_pending).toBe(1);
      expect(result.marshals[0]?.waiting[0]?.next).toBe('superagent claim run-quick');
      expect(result.marshals[0]?.waiting[0]?.actionable).toBe(false);
    }
  } finally {
    if (previous === undefined) delete process.env.SUPERAGENT_HOME;
    else process.env.SUPERAGENT_HOME = previous;
  }
});

test('负责人离线时保留运行详情与认领提示，排除过期的运行快照', () => {
  const snap = runningSnapshot(tmp());
  snap.rows.push({ ...snap.rows[0]!, run_id: 'stale-run', stale: true });
  const result = heartbeat(snap, cockpit(snap, now), now, offline, new Set(), new Set());
  expect(result.unowned).toBe(2);
  expect(result.marshals[0]?.running).toMatchObject([
    { id: 'run-quick', node: 'code-quick', elapsed_s: 120, coder: true },
  ]);
  expect(result.marshals[0]?.waiting[0]).toMatchObject({
    id: 'run-quick',
    code: 'unowned',
    next: 'superagent claim run-quick',
  });
  expect(result.marshals[0]?.waiting[0]?.actionable).not.toBe(false);
});

test('孤儿组用仓库绝对路径，真实路径和符号链接均能筛选并渲染', () => {
  const root = tmp(),
    repo = gitRepo(root),
    alias = join(root, 'alias');
  symlinkSync(repo, alias);
  const snap = runningSnapshot(repo);
  const result = heartbeat(snap, cockpit(snap, now), now, offline, new Set(), new Set());
  expect(result.marshals[0]).toMatchObject({ cwd: repo, project: 'repo', owner: 'unknown' });
  for (const path of [repo, alias]) {
    const output = renderPanel(result, { at: snap.at }, now, cwdFilter(path), 120);
    expect(output).toContain('superagent claim run-quick');
    expect(output).toContain('进行中\nrun-quick｜repo');
    expect(output).toContain('已用 2m');
    expect(output).toContain('将军 未知');
    expect(output).not.toContain('暂无在跑任务');
  }
});

test('仓库元帅在线时保留运行详情、认领提示和待回收计数', () => {
  const root = tmp(),
    repo = gitRepo(root),
    sa = join(root, 'sa');
  const previous = process.env.SUPERAGENT_HOME;
  mkdirSync(sa);
  process.env.SUPERAGENT_HOME = sa;
  try {
    const scope = repoScope(repo);
    const repositoryOwner: Identity = {
      ...owner(process.pid),
      host: hostname(),
      pid_start: inspectProcess(process.pid).start!,
    };
    coord().claim(scope, repositoryOwner);
    const ownership = coord().owner(scope);
    expect(ownership.presence.state).toBe('online');
    const snap = runningSnapshot(repo);
    const result = heartbeat(snap, cockpit(snap, now), now, offline, new Set(), new Set());
    expect(result).toMatchObject({ reclaim_pending: 1, unowned: 0 });
    expect(result.marshals[0]).toMatchObject({
      owner: 'unknown',
      running: [{ id: 'run-quick' }],
      waiting: [{ next: 'superagent claim run-quick', actionable: false }],
    });
    expect(coord().owner(scope)).toEqual(ownership);
  } finally {
    if (previous === undefined) delete process.env.SUPERAGENT_HOME;
    else process.env.SUPERAGENT_HOME = previous;
  }
});

test('旧快照缺少或留空路径和负责人时仍按原仓库路径展示', () => {
  const repo = tmp();
  const snap = runningSnapshot(repo);
  for (const repo_path of [undefined, '']) {
    snap.rows[0] = {
      ...snap.rows[0]!,
      repo,
      repo_path,
      coordination: { owner: null, presence: { state: 'unknown' }, pending: 0 },
      activeNodes: [],
    };
    const result = heartbeat(snap, cockpit(snap, now), now, offline, new Set(), new Set());
    expect(result).toMatchObject({ reclaim_pending: 0, unowned: 1 });
    expect(result.marshals.filter(cwdFilter(repo))[0]?.running).toMatchObject([
      { id: 'run-quick', node: 'code-quick' },
    ]);
    expect(result.marshals[0]?.waiting[0]?.actionable).toBe(false);
  }
});

test('heartbeat omits cleaned lost jobs from responsibilities', () => {
  const launcher = { ...owner(1), tty: null, cwd: '/missing/project', client: 'codex' as const },
    job = {
      id: 'lost',
      title: 'lost',
      card: null,
      log: null,
      cwd: launcher.cwd,
      kind: 'codex' as const,
      model: null,
      launcher,
      wrapper_pid: 0,
      pid: 0,
      started_at: new Date(now - 59 * 60_000).toISOString(),
      state: 'lost' as const,
      tier: 'general' as const,
      guess: false,
      owner: null,
    };
  const snap: Snapshot = {
    at: new Date(now).toISOString(),
    summary: {},
    rows: [],
    activity: {
      jobs: [
        job,
        { ...job, id: 'cleaned', ended_at: new Date(now).toISOString() },
        {
          ...job,
          id: 'unowned-cleaned',
          launcher: undefined,
          ended_at: new Date(now).toISOString(),
        },
      ],
      terms: [],
      procs: [],
      remote: [],
      notes: [],
    },
  };
  const result = heartbeat(snap, cockpit(snap, now), now, () => ({
    state: 'online',
    activity: 'active',
  }));
  expect(result.marshals[0]?.waiting.map(item => item.id)).toEqual(['lost']);
  expect(result.unowned).toBe(0);
  const offline = heartbeat(snap, cockpit(snap, now), now, () => ({ state: 'offline' }));
  expect(offline).toMatchObject({ reclaim_pending: 1, unowned: 0 });
});

// prettier-ignore
test('heartbeat keeps online job launchers and falls back to the repository owner', () => {
  const root = tmp(), repo = gitRepo(root), sa = join(root, 'sa'), previous = process.env.SUPERAGENT_HOME;
  mkdirSync(sa); process.env.SUPERAGENT_HOME = sa;
  const launcher = { ...owner(1), client: 'codex' as const, cwd: repo, tty: null }, repositoryOwner = owner(2);
  try {
    coord().claim(repoScope(repo), repositoryOwner);
    for (const [launcherPresence, repositoryOwnerPresence, state, expected, unowned] of [
      ['online', 'offline', 'running', launcher, false],
      ['offline', 'online', 'lost', repositoryOwner, false],
      ['unknown', 'online', 'running', repositoryOwner, false],
      ['online', 'online', 'running', launcher, false],
      ['offline', 'offline', 'lost', null, false],
      ['offline', 'offline', 'running', null, true],
    ] as const) {
      const job = { id: `job-${state}`, title: 'job', card: null, log: null, cwd: repo, kind: 'codex' as const, model: null, launcher, wrapper_pid: 0, pid: 0, started_at: new Date(now).toISOString(), state, tier: 'general' as const, guess: false, owner: null, pidAlive: true, heartbeatAt: new Date(now).toISOString() };
      const snap: Snapshot = { at: new Date(now).toISOString(), summary: {}, rows: [], activity: { jobs: [job], terms: [], procs: [], remote: [], notes: [] } };
      const presence = (who: Identity): Presence => { const value = same(who, launcher) ? launcherPresence : repositoryOwnerPresence; return value === 'online' ? { state: value, activity: 'active' } : { state: value }; };
      const result = heartbeat(snap, cockpit(snap, now), now, presence), marshal = expected && result.marshals.find(m => m.owner !== 'unknown' && same(m.owner, expected));
      if (expected) expect((state === 'lost' ? marshal?.waiting : marshal?.running)?.map(item => item.id)).toEqual([job.id]);
      expect(result.reclaim_pending).toBe(!expected && state === 'lost' ? 1 : 0);
      expect(result.marshals.some(m => m.owner === 'unknown')).toBe(unowned);
    }
  } finally { if (previous === undefined) delete process.env.SUPERAGENT_HOME; else process.env.SUPERAGENT_HOME = previous; }
});

test('heartbeat separates active runs from typed waits and reports coordination once', () => {
  const who = owner(1),
    failed = row('failed', who, 'failed'),
    held = row('held', who, 'held:gate'),
    needs = row('needs', who, 'held:gate'),
    running = row('running', who),
    unknown = row('unknown', who, 'unreadable');
  unknown.exit = null;
  for (const item of [failed, held, needs, running, unknown]) item.repo = '/repo/project';
  // prettier-ignore
  failed.engine = { title: 'failed', milestones: [], currentMilestone: null, states: [], firstPass: false, reason: 'repair_exhausted:scope_violation', dispositions: [] };
  // prettier-ignore
  held.engine = { title: 'held', milestones: [], currentMilestone: null, states: [], firstPass: false, reason: 'review_limit', dispositions: [] };
  // prettier-ignore
  needs.engine = { title: 'needs', milestones: [], currentMilestone: null, states: [], firstPass: false, reason: 'coder_needs', dispositions: [] };
  running.coordination!.pending = 2;
  const snap: Snapshot = {
    at: new Date(now).toISOString(),
    summary: {},
    rows: [failed, held, needs, running, unknown, row('other', who)],
    coordMessages: [
      {
        id: 'run-queued',
        scope: { kind: 'run', id: 'running', repo: '/repo/project' },
        state: 'queued',
        at: '2026-10-29T09:58:00Z',
      },
      {
        id: 'run-accepted',
        scope: { kind: 'run', id: 'running', repo: '/repo/project' },
        state: 'accepted',
        at: '2026-10-29T09:57:00Z',
      },
      {
        id: 'repo-surfaced',
        scope: { kind: 'repo', id: '/repo/project' },
        state: 'surfaced',
        at: '2026-10-29T09:56:00Z',
      },
    ] as Snapshot['coordMessages'],
  };
  snap.rows.push(row('adopted', who, 'failed'));
  const runs = join(tmp(), 'runs');
  mkdirSync(runs);
  writeFileSync(join(runs, 'next.json'), JSON.stringify({ adoptions: [{ from: 'adopted' }] }));
  snap.rows[5]!.repo = '/repo/project';
  const result = heartbeat(
    snap,
    cockpit(snap, now),
    now,
    () => ({ state: 'online', activity: 'active' }),
    new Set(),
    adoptedRuns(runs)
  );
  const marshal = result.marshals[0]!;
  expect([...new Set(marshal.running.map(item => item.id))]).toEqual(['running', 'other']);
  expect(marshal.waiting.map(item => [item.id, item.waiting_for])).toEqual([
    ['failed', '交付包含 scope.write 之外的路径'],
    ['held', '评审轮次用尽'],
    ['needs', '编码端需要补充能力'],
    ['running', '1 条协调消息'],
    ['repo:/repo/project', '1 条协调消息'],
  ]);
  expect(marshal.waiting[0]).toMatchObject({
    kind: 'run',
    code: 'repair_exhausted:scope_violation',
  });
  expect(marshal.waiting[1]).toMatchObject({ code: 'review_limit' });
  expect(marshal.waiting[2]).toMatchObject({
    code: 'coder_needs',
    next: '在brief中检查needs并补齐明确能力或输入；superagent decide needs retry',
  });
  expect(marshal.waiting[3]).toMatchObject({ code: 'coordination_pending' });
  expect(marshal.waiting.filter(item => item.id.startsWith('repo:'))).toHaveLength(1);
  expect(responsibilities(result, who)).toEqual(marshal.waiting);
  expect(marshal.line).toContain('等待5：交付包含 scope.write 之外的路径、评审轮次用尽');
  unknown.exit = EXIT.completed;
  unknown.state = 'completed';
  expect(
    heartbeat(snap, cockpit(snap, now), now, () => ({ state: 'online', activity: 'active' }))
      .marshals[0]?.waiting[0]?.waiting_for
  ).toBe('交付包含 scope.write 之外的路径');
});

test('heartbeat persistence ignores clocks, refreshes at 900s, and health classifies stages', () => {
  const snap: Snapshot = {
    at: new Date(now).toISOString(),
    summary: {},
    rows: [row('a', owner(1))],
    general: {
      [generalKey('a', 'code-core')]: {
        state: 'working',
        spinning: true,
        idle_s: 420,
        waiting_command: true,
        cpu: 50,
        root: { pid: 7, command: 'bun test' },
        episode: { id: 'episode', since: new Date(now).toISOString() },
      },
    },
  };
  snap.rows[0]!.activeNodes![0]!.progress = {
    started_at: '2026-10-29T09:50:00Z',
    elapsed_s: 600,
    budget_s: 1200,
    last_event_at: '2026-10-29T09:59:20Z',
    last_event_s: 40,
    event_count: 8,
  };
  const online = (): Presence => ({ state: 'online', activity: 'active' });
  const first = heartbeat(snap, cockpit(snap, now), now, online);
  const later = heartbeat(snap, cockpit(snap, now + 60_000), now + 60_000, online);
  expect(first.marshals[0]?.running[0]?.general).toMatchObject({
    state: 'working',
    spinning: true,
  });
  expect(first.marshals[0]?.running[0]?.progress).toMatchObject({ budget_s: 1200, event_count: 8 });
  expect(first.marshals[0]?.line).toContain('10/20 分钟 · 最近事件 40s 前');
  expect(shouldWriteHeartbeat(first, later, now + 60_000)).toBe(false);
  const volatile = structuredClone(later);
  volatile.marshals[0]!.running[0]!.general = {
    ...volatile.marshals[0]!.running[0]!.general!,
    idle_s: 999,
    cpu: 1,
    root: { pid: 8, command: 'changed' },
  };
  expect(shouldWriteHeartbeat(first, volatile, now + 60_000)).toBe(false);
  volatile.marshals[0]!.running[0]!.general!.spinning = false;
  expect(shouldWriteHeartbeat(first, volatile, now + 60_000)).toBe(true);
  expect(shouldWriteHeartbeat(first, { ...later, unowned: 1 }, now + 60_000)).toBe(true);
  expect(shouldWriteHeartbeat(first, later, now + 900_000)).toBe(true);
  const tick = {
    at: new Date(now - 4 * 60_000).toISOString(),
    collect: { ok: true },
    publish: { ok: true },
    reclaim: { ok: true },
    orca: { ok: false, error: 'down' },
    console: { ok: true },
    failover: { ok: true },
    actions: { ok: true },
  } satisfies TickRecord;
  expect(tickHealth(tick, now)).toMatchObject({
    alive: false,
    failedStages: ['orca'],
    messages: ['未收到巡检心跳 4m', 'orca异常：down'],
  });
  const stale = tickHealth({ at: new Date(now - 6 * 60_000).toISOString() }, now).stale;
  const queued: string[] = [];
  let queuedId = queueTickStaleAlert(stale, undefined, alert => queued.push(alert.id));
  queuedId = queueTickStaleAlert(stale, queuedId, alert => queued.push(alert.id));
  expect(queued).toEqual([`tick-stale:${String(Math.floor((now - 6 * 60_000) / 60_000))}`]);
  expect(stale?.message).toContain(
    'launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.wetamp.superagent.supervise-tick.plist'
  );
  expect(queueTickStaleAlert(undefined, queuedId, () => undefined)).toBeUndefined();
  // prettier-ignore
  expect(tickHealth({ at: new Date(now).toISOString(), collect: { ok: true }, publish: { ok: true } }, now)).toEqual({ ok: true, alive: true, messages: [], failedStages: [] });
  expect(
    tickHealth(
      {
        ...tick,
        at: new Date(now).toISOString(),
        collect: { ok: false, error: 'bad ledger' },
        reclaim: { ok: false, error: 'broken' },
        orca: { ok: true },
      },
      now
    )
  ).toMatchObject({
    alive: true,
    failedStages: ['collect', 'reclaim'],
    messages: ['巡检采集失败：bad ledger', 'reclaim异常：broken'],
  });
});

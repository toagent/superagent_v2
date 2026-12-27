import { describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getRunArtifactsDirForRoot } from '@archon/paths';
import { superviseTickCli } from '../src/cli';
import { tmp } from './helpers';
import { cockpit, type Cockpit, type CockpitRun } from '../src/board/cockpit';
import { unreadableRow, type Snapshot } from '../src/board/data';
import { unknownProgress } from '../src/board/eta';
import {
  launchAgent,
  orcaBin,
  orcaView,
  syncOrca,
  syncOrcaDeliveries,
  syncOrcaMerge,
  type OrcaDeps,
} from '../src/orca';
import type { Heartbeat } from '../src/heartbeat';
import type { Hold } from '../src/reasons';

// prettier-ignore
test('tick records project publications, keeps five blocks and retries a warning once', async () => {
  const root = tmp(), target = join(root, 'checkout'), bin = join(root, 'orca'), comment = join(root, 'comment');
  const saved = { ...process.env }, log = spyOn(console, 'log').mockImplementation(() => undefined);
  const warning = spyOn(console, 'warn').mockImplementation(() => undefined);
  const runDir = getRunArtifactsDirForRoot(join(root, 'workspaces', 'owner', 'repo'), 'native');
  mkdirSync(join(root, 'runs')); mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, 'runs', 'r1.json'), JSON.stringify({
    run_id: 'r1', archon_run_id: 'native', repo: target, branch: 'main', gen_dir: root,
    workflow: 'test', delivery: { checkout: target, branch: 'main' },
  }));
  for (let i = 1; i <= 6; i++) {
    const receipt = join(runDir, `publish-m${i}.json`);
    writeFileSync(receipt, JSON.stringify({
      status: 'published', task: 'r1', target: { checkout: target, branch: 'main' },
      integrated: `${i}`.repeat(40), commits: [{ sha: `${i}`.repeat(9), title: `change ${i}` }],
    }));
    const timestamp = Date.parse('2026-11-22T15:59:55Z') / 1000 + i;
    utimesSync(receipt, timestamp, timestamp);
  }
  writeFileSync(bin, `#!${process.execPath}
const [, , group, action, selector, path, ...rest] = process.argv;
if (group !== 'worktree' || selector !== '--worktree' || path !== 'path:' + process.env.TEST_ORCA_TARGET || !rest.includes('--json')) process.exit(2);
const fs = require('node:fs'), file = process.env.TEST_ORCA_COMMENT;
if (!fs.existsSync(file)) { console.log(JSON.stringify({ ok: false })); process.exit(1); }
if (action === 'set') fs.writeFileSync(file, rest[1]);
console.log(JSON.stringify({ ok: true, result: { worktree: { comment: fs.readFileSync(file, 'utf8') } } }));
`, { mode: 0o700 });
  Object.assign(process.env, { SUPERAGENT_HOME: root, ARCHON_HOME: root, DATABASE_URL: '',
    SA_ORCA: '1', SA_ORCA_BIN: bin, TEST_ORCA_TARGET: target, TEST_ORCA_COMMENT: comment, TZ: 'UTC' });
  const tick = () => superviseTickCli(async () => undefined, async () => undefined, {},
    async () => ({ at: '', summary: {}, rows: [] }), () => undefined, () => undefined,
    async () => ({ accepted: 0, ignored: 0, failed: 0 }), async () => undefined,
    () => ({ health: { state: 'up', probe_failures: 0 }, persisted: false }), () => 0);
  try {
    expect(await tick()).toBe(0);
    expect(await tick()).toBe(0);
    expect(warning.mock.calls).toHaveLength(1);
    const manual = '\n  用户原文\n第二行  \n';
    const legacy = '【引擎合入 2026-11-22T16:00:00.500Z】旧版近期记录【/引擎合入】\n';
    const expired = '【引擎合入 2026-11-22T15:59:00.000Z】旧版较早记录【/引擎合入】\n';
    writeFileSync(comment, legacy + expired + manual);
    expect(await tick()).toBe(0);
    const result = readFileSync(comment, 'utf8');
    expect(result.match(/【引擎合入/g)).toHaveLength(5);
    const lines = result.split('\n');
    expect(lines[0]).toStartWith('【引擎合入 2026-11-23 00:00:01+08:00】');
    expect(lines[0]).toContain('666666666 change 6');
    expect(lines[1] + '\n').toBe(legacy);
    expect(lines[2]).toContain('555555555 change 5');
    expect(lines[3]).toStartWith('【引擎合入 2026-11-22 23:59:59+08:00】');
    expect(lines[4]).toContain('333333333 change 3');
    expect(result).not.toContain(expired);
    expect(result).toEndWith(manual);
    writeFileSync(comment, manual);
    expect(await tick()).toBe(0);
    expect(readFileSync(comment, 'utf8')).toBe(manual);
  } finally {
    process.env = saved;
    warning.mockRestore(); log.mockRestore();
  }
});

const item = (id: string, extra: Partial<CockpitRun> = {}): CockpitRun => ({
  id,
  project: id,
  title: 'plan title',
  state: 'running',
  stage: '编码 m1/1',
  progress: unknownProgress(),
  progressText: '73%',
  elapsed: '12m05s',
  tokens: '99K',
  role: '将军',
  round: '1',
  reason: '',
  question: 'private question',
  waiting: '3h',
  ...extra,
});
// prettier-ignore
const view = (active: CockpitRun[] = [], needs: CockpitRun[] = []): Cockpit => ({
  ...cockpit({ at: '2026-10-11T00:00:00Z', summary: {}, rows: [] }),
  active,
  needs,
  runs: [],
  tokens: '99K',
  roleTokens: [],
  tokenRows: null,
  metrics: { completed: 0, decided: 0, firstPass: 0, firstPass_unknown: 0, asks: 0, unreadable_rows: 0, debt: 0, debt_open: 0, debt_new_today: 0, debt_closed_today: 0 },
});
// prettier-ignore
const pulse = (lines: string[] = [], reclaim = 0, unowned = 0, unreadable = 0): Heartbeat => ({ at: '2026-10-11T00:00:00Z', reclaim_pending: reclaim, unowned, unreadable, marshals:
  lines.map((line, i) => ({ owner: { client: 'codex', pid: i + 1 }, owner_key: ['codex', null, null, i + 1, null], cwd: `/repo/${String(i)}`, project: `p${String(i)}`, running: [{ id: `r${String(i)}`, kind: 'run', title: '', stage: '', role: '', state: 'running', elapsed_s: 0, last_activity_s: 0, estimate: unknownProgress() }], waiting: [], line })) });
const frame = (active: string[] = [], needs: string[] = [], why = 'approval'): Snapshot => ({
  at: '2026-10-11T00:00:00Z',
  summary: {},
  rows: [...new Set([...active, ...needs])].map(id => ({
    ...unreadableRow(id, ''),
    repo: id,
    state: active.includes(id) ? 'running' : 'held:gate',
    nativeState: active.includes(id) ? 'running' : 'failed',
    askReason: active.includes(id) ? undefined : (why as Hold),
    lastEvent: '2026-10-11T00:00:00Z',
    coordination: {
      owner: { client: 'codex', pid: 1 },
      presence: { state: 'online', activity: 'active' },
      pending: 0,
    },
    nodes: { current: 'code-core', currentRole: 'coder', total: 1, done: 0 },
    engine: {
      title: 'plan',
      milestones: ['m1'],
      currentMilestone: 'm1',
      states: [],
      firstPass: false,
      reason: why,
      dispositions: [],
    },
  })),
  asks: Object.fromEntries(needs.map(id => [`${id}:${why}:episode`, { status: 'pending' }])),
});

// prettier-ignore
test('agent launch classifies success, operation loss, explicit failure and ambiguity', async () => {
  const run = (value: string | Error) => launchAgent('/orca', [], async () => { if (value instanceof Error) throw value; return value; });
  expect(await run('{"ok":true,"result":{"id":"x"}}')).toEqual({ kind: 'launched', outcome: { id: 'x' } });
  expect(await run('{"ok":false,"error":{"operationId":"op"}}')).toEqual({ kind: 'lost', operation_id: 'op' });
  expect(await run('{"ok":false,"error":{"message":"bad"}}')).toMatchObject({ kind: 'failed' });
  expect(await run(Object.assign(new Error('exit 1'), { stdout: '{"ok":false,"error":{"code":"selector_not_found"}}' }))).toMatchObject({ kind: 'failed' });
  expect(await run(new Error('connection lost'))).toEqual({ kind: 'unknown', evidence: 'connection lost' });
  expect(orcaBin({ SA_ORCA_BIN: '/override' }, path => path === '/override')).toBe('/override');
  expect(orcaBin({}, () => false)).toBeUndefined();
});

function harness(s: Snapshot = frame()) {
  const sa = '/scratch-orca',
    bin = '/test/orca';
  const calls: { bin: string; args: string[]; signal: AbortSignal }[] = [];
  const writes: { path: string; text: string }[] = [];
  const h = {
    snapshot: s,
    saved: undefined as string | undefined,
    probe: {
      ok: true,
      result: { app: { running: true }, runtime: { reachable: true } },
    } as unknown,
    result: { ok: true } as unknown,
    loads: 0,
    locks: [] as string[],
    releases: 0,
  };
  const deps: OrcaDeps = {
    env: { SA_ORCA_BIN: bin },
    sa: () => sa,
    exists: path => [bin, join(sa, 'orca-board')].includes(path),
    read: path => {
      expect(path).toBe(join(sa, 'orca-board.json'));
      return h.saved;
    },
    write: (path, text) => {
      writes.push({ path, text });
      h.saved = text;
    },
    lock: path => {
      h.locks.push(path);
      return {
        ok: true,
        release: () => {
          h.releases++;
        },
      };
    },
    load: async signal => {
      expect(signal).toBeInstanceOf(AbortSignal);
      h.loads++;
      return h.snapshot;
    },
    presence: () => ({ state: 'online', activity: 'active' }),
    now: () => Date.parse('2026-10-11T00:00:00Z'),
    exec: async (path, args, signal) => {
      calls.push({ bin: path, args, signal });
      return JSON.stringify(args[0] === 'status' ? h.probe : h.result);
    },
    timeoutMs: 2000,
    commandTimeoutMs: 1000,
  };
  return { h, deps, calls, writes, sets: () => calls.filter(c => c.args[0] === 'worktree') };
}

describe('orcaView', () => {
  test('empty, active and needs use heartbeat counts and prioritize needs', () => {
    expect(orcaView(view(), pulse())).toEqual({
      status: 'completed',
      comment: '跑 0 · 等你 0',
      needs: [],
    });
    expect(orcaView(view([item('BestIFA')]), pulse(['BestIFA 元帅｜将军 编码'])).status).toBe(
      'in-progress'
    );
    const heartbeat = pulse(['BestIFA 元帅｜将军 编码 m1/1', 'wt-hf10 元帅｜军师 评审'], 2, 1, 3);
    heartbeat.marshals[0]!.waiting.push({
      id: 'xiaopan-translator',
      what: '评审',
      code: 'review_limit',
      waiting_for: '评审轮次用尽',
      waited_s: 0,
    });
    const v = orcaView(
      view(
        [item('BestIFA'), item('wt-hf10', { stage: '评审' })],
        [item('xiaopan-translator', { reason: '评审轮次用尽' })]
      ),
      heartbeat
    );
    expect(v.status).toBe('in-review');
    expect(v.comment).toBe(
      '跑 2 · 等你 1｜BestIFA 元帅｜将军 编码 m1/1｜wt-hf10 元帅｜军师 评审｜待回收 2｜归属未知 1｜不可读 3'
    );
    expect(v.comment).not.toMatch(/%|12m05s|99K|private question|3h/);
  });
  test('drops whole trailing entries with omitted count and keeps the header', () => {
    const v = orcaView(
      view(
        Array.from({ length: 6 }, (_, i) => item(`p${i}-${'项'.repeat(75)}`)),
        [item('need', { reason: 'review_limit' })]
      ),
      pulse(Array.from({ length: 6 }, (_, i) => `p${String(i)}-${'项'.repeat(75)}`))
    );
    expect(v.comment.length).toBeLessThanOrEqual(200);
    expect(v.comment).toStartWith('跑 6 · 等你 0｜p0-');
    expect(v.comment).toEndWith('｜…+4');
    expect(orcaView(view([item('项'.repeat(300))]), pulse(['项'.repeat(300)])).comment).toBe(
      '跑 1 · 等你 0｜…+1'
    );
  });
  test('cockpit needs are ignored when heartbeat has no actionable waiting', () => {
    const v = orcaView(
      view(
        [],
        [
          item('b', { reason: 'secret-node-summary' }),
          item('a', { reason: 'review_limit' }),
          item('a', { reason: 'review_limit' }),
        ]
      ),
      pulse()
    );
    expect(v.comment).not.toContain('secret-node-summary');
    expect(v.comment).toContain('等你 0');
    expect(v.status).toBe('completed');
    expect(v.needs).toEqual([]);
  });
});

describe('syncOrca (injected only)', () => {
  test('disabled, missing board and missing binary perform no commands or loads', async () => {
    for (const mode of ['disabled', 'no-board', 'no-orca']) {
      const s = harness();
      if (mode === 'disabled') {
        s.deps.env.SA_ORCA = '0';
        s.deps.sa = () => {
          throw new Error('must not resolve home');
        };
      } else s.deps.exists = path => mode === 'no-orca' && path.endsWith('/orca-board');
      expect(await syncOrca(s.deps)).toEqual({ skipped: mode });
      expect(s.calls).toHaveLength(0);
      expect(s.h.loads).toBe(0);
      expect(s.writes).toHaveLength(0);
      expect(s.h.locks).toHaveLength(0);
    }
  });
  test('busy projection lock skips before probing or loading', async () => {
    const s = harness();
    s.deps.lock = path => {
      s.h.locks.push(path);
      return { ok: false, reason: 'locked' };
    };
    expect(await syncOrca(s.deps)).toEqual({ skipped: 'locked' });
    expect(s.h.locks).toEqual(['/scratch-orca/orca-board.lock']);
    expect(s.calls).toHaveLength(0);
    expect(s.h.loads).toBe(0);
    expect(s.writes).toHaveLength(0);
    expect(s.h.releases).toBe(0);
  });
  test('binary resolution prefers override, then absolute installation locations', async () => {
    for (const bin of [
      '/test/orca',
      '/usr/local/bin/orca',
      '/Applications/Orca.app/Contents/Resources/bin/orca',
    ]) {
      const s = harness();
      s.deps.exists = path => path.endsWith('/orca-board') || path === bin;
      expect(await syncOrca(s.deps)).toEqual({ synced: true });
      expect(s.calls.every(c => c.bin === bin)).toBe(true);
    }
  });
  test('non-running/unreachable/failed/invalid probes never set, start or load', async () => {
    for (const probe of [
      { ok: true, result: { app: { running: false }, runtime: { reachable: true } } },
      { ok: true, result: { app: { running: true }, runtime: { reachable: false } } },
      { ok: false },
      null,
      { ok: true, result: {} },
    ]) {
      const s = harness();
      s.h.probe = probe;
      expect(await syncOrca(s.deps)).toEqual({ skipped: 'unavailable' });
      expect(s.calls.map(c => c.args)).toEqual([['status', '--json']]);
      expect(s.h.loads).toBe(0);
      expect(s.writes).toHaveLength(0);
      expect(s.h.releases).toBe(1);
    }
    const s = harness();
    s.deps.exec = async () => {
      throw new Error('not reachable');
    };
    expect(await syncOrca(s.deps)).toEqual({ skipped: 'unavailable' });
  });
  test('unchanged successful projection skips set, while changed needs mark unread/read', async () => {
    const s = harness(frame(['active'], ['held']));
    expect(await syncOrca(s.deps)).toEqual({ synced: true });
    expect(s.sets()[0]?.args).toContain('--unread');
    expect(s.writes[0]?.path).toBe('/scratch-orca/orca-board.json');
    expect(await syncOrca(s.deps)).toEqual({ skipped: 'unchanged' });
    expect(s.sets()).toHaveLength(1);
    expect(s.writes).toHaveLength(1);
    expect(s.h.locks).toEqual(Array(2).fill('/scratch-orca/orca-board.lock'));
    expect(s.h.releases).toBe(2);
    s.h.snapshot = frame(['active'], ['held', 'new']);
    await syncOrca(s.deps);
    expect(s.sets().at(-1)?.args).toContain('--unread');
    s.h.snapshot = frame(['active']);
    await syncOrca(s.deps);
    expect(s.sets().at(-1)?.args).toContain('--read');
  });
  test('offline failed run is reclaimable without adding an Orca need or unread flag', async () => {
    const snapshot = frame(['failed']);
    snapshot.rows[0] = { ...snapshot.rows[0]!, state: 'failed', nativeState: 'failed' };
    const s = harness(snapshot);
    s.deps.presence = () => ({ state: 'offline' });
    const saved = { ...process.env };
    process.env.SUPERAGENT_HOME = tmp();
    try {
      expect(await syncOrca(s.deps)).toEqual({ synced: true });
      expect(s.sets()[0]?.args).toContain('跑 0 · 等你 0｜待回收 1');
      expect(s.sets()[0]?.args).not.toContain('--unread');
      expect(JSON.parse(s.h.saved ?? '')).toHaveProperty('needs', []);
    } finally {
      process.env = saved;
    }
  });
  test('unowned identity changes are compacted while removed needs preserve manual read status', async () => {
    const unowned = (active: string[], needs: string[] = []) => {
      const snapshot = frame(active, needs);
      for (const row of snapshot.rows) row.coordination = undefined;
      return snapshot;
    };
    const s = harness(unowned(['one'], ['held', 'other']));
    await syncOrca(s.deps);
    s.h.snapshot = unowned(['two'], ['held', 'other']);
    expect(await syncOrca(s.deps)).toEqual({ skipped: 'unchanged' });
    s.h.snapshot = unowned(['two'], ['held']);
    expect(await syncOrca(s.deps)).toEqual({ synced: true });
    expect(s.sets().at(-1)?.args).not.toContain('--unread');
    expect(s.sets().at(-1)?.args).not.toContain('--read');
    const active = harness(unowned(['one']));
    await syncOrca(active.deps);
    expect(active.sets()[0]?.args).not.toContain('--unread');
    active.h.snapshot = unowned(['two']);
    expect(await syncOrca(active.deps)).toEqual({ skipped: 'unchanged' });
    expect(active.sets().at(-1)?.args).not.toContain('--read');
  });
  test('unowned running count changes refresh Orca without marking unread', async () => {
    const s = harness(frame(['active']));
    s.h.snapshot.rows[0]!.coordination = undefined;
    expect(await syncOrca(s.deps)).toEqual({ synced: true });
    s.h.snapshot.rows[0]!.stale = true;
    expect(await syncOrca(s.deps)).toEqual({ synced: true });
    expect(s.sets().at(-1)?.args).toContain('跑 0 · 等你 0｜归属未知 1');
    expect(s.sets().at(-1)?.args).not.toContain('--unread');
  });
  test('EV-R1-02 liveness expiry never completes nonterminal Orca work', async () => {
    const s = harness(frame(['active']));
    expect(await syncOrca(s.deps)).toEqual({ synced: true });
    s.deps.now = () => Date.parse('2026-10-11T00:10:00Z');
    s.h.snapshot.rows[0].stale = true;
    expect(await syncOrca(s.deps)).toEqual({ synced: true });
    const args = s.sets().at(-1)?.args;
    expect(args).toContain('in-progress');
    expect(args).toContain('跑 0 · 等你 0｜active 元帅｜无执行');
    expect(args).not.toContain('--read');
    expect(args).not.toContain('--unread');
  });
  test('EV-R1-02 queued jobs and unknown run ownership remain unfinished', () => {
    const s = frame();
    s.rows = [unreadableRow('unknown', '')];
    expect(orcaView(cockpit(s), pulse([], 0, 1)).status).toBe('in-progress');
    s.rows = [];
    s.activity = {
      terms: [],
      procs: [],
      remote: [],
      notes: [],
      jobs: [
        {
          id: 'queued',
          title: '',
          cwd: '/repo',
          kind: 'other',
          card: null,
          log: null,
          model: null,
          role: 'general',
          tier: 'general',
          wrapper_pid: 0,
          pid: 0,
          started_at: s.at,
          state: 'queued',
          owner: null,
          guess: false,
        },
      ],
    };
    expect(cockpit(s).tree).toHaveLength(0);
    expect(orcaView(cockpit(s), pulse([], 0, 1)).status).toBe('in-progress');
    s.activity.jobs[0].state = 'done';
    expect(orcaView(cockpit(s), pulse()).status).toBe('completed');
  });
  test('same run with a new registered need marks unread', async () => {
    const s = harness(frame([], ['held']));
    await syncOrca(s.deps);
    s.h.snapshot = frame([], ['held'], 'signoff');
    await syncOrca(s.deps);
    expect(s.sets().at(-1)?.args).toContain('--unread');
  });
  test('ok:false does not overwrite state; the next tick retries', async () => {
    const s = harness(frame(['one']));
    await syncOrca(s.deps);
    const saved = s.h.saved;
    s.h.snapshot = frame([], ['held']);
    s.h.result = { ok: false, error: { code: 'unavailable', message: 'offline' } };
    expect(await syncOrca(s.deps)).toEqual({ error: 'offline' });
    expect(s.h.saved).toBe(saved);
    expect(s.writes).toHaveLength(1);
    s.h.result = { ok: true };
    expect(await syncOrca(s.deps)).toEqual({ synced: true });
    expect(s.sets()).toHaveLength(3);
    expect(s.sets().at(-1)?.args).toContain('--unread');
  });
  test('command timeouts return an error and abort the child signal', async () => {
    for (const verb of ['status', 'worktree']) {
      const s = harness();
      const execute = s.deps.exec;
      let child: AbortSignal | undefined;
      s.deps.commandTimeoutMs = 5;
      s.deps.exec = async (bin, args, signal) => {
        if (args[0] !== verb) return execute(bin, args, signal);
        child = signal;
        return new Promise(() => undefined);
      };
      const result = await syncOrca(s.deps);
      expect('error' in result).toBe(true);
      expect(child?.aborted).toBe(true);
      expect(s.writes).toHaveLength(0);
      expect(s.h.releases).toBe(1);
    }
  });
  test('overall timeout aborts snapshot loading and never writes an incomplete view', async () => {
    const s = harness();
    let loading: AbortSignal | undefined;
    s.deps.timeoutMs = 5;
    s.deps.load = signal => {
      loading = signal;
      return new Promise(() => undefined);
    };
    expect('error' in (await syncOrca(s.deps))).toBe(true);
    expect(loading?.aborted).toBe(true);
    expect(s.sets()).toHaveLength(0);
    expect(s.writes).toHaveLength(0);
  });
  test('bad JSON and invalid cache shapes rebuild as no history and mark needs unread', async () => {
    for (const saved of [
      '{broken',
      '{}',
      'null',
      '[]',
      '{"status":"invalid","comment":"old","needs":[]}',
      '{"status":"completed","comment":1,"needs":[]}',
      '{"status":"completed","comment":"old","needs":[1]}',
    ]) {
      const s = harness(frame([], ['held']));
      s.h.saved = saved;
      expect(await syncOrca(s.deps)).toEqual({ synced: true });
      expect(s.sets()).toHaveLength(1);
      expect(s.sets()[0]?.args).toContain('--unread');
      expect(s.writes).toHaveLength(1);
      expect(s.writes[0]?.path).toBe('/scratch-orca/orca-board.json');
      expect(JSON.parse(s.h.saved ?? '')).toHaveProperty('heartbeat');
      expect(s.h.releases).toBe(1);
    }
  });
  test('unrelated time/token changes do not rewrite; read/write errors remain visible', async () => {
    const s = harness(frame(['active']));
    await syncOrca(s.deps);
    s.deps.now = () => Date.parse('2026-10-11T00:01:00Z');
    expect(JSON.parse(s.h.saved ?? '').comment).not.toContain('%');
    expect(await syncOrca(s.deps)).toEqual({ skipped: 'unchanged' });
    s.deps.now = () => Date.parse('2026-10-11T00:15:00Z');
    expect(await syncOrca(s.deps)).toEqual({ synced: true });
    const read = s.deps.read;
    s.deps.read = () => {
      throw new Error('permission denied');
    };
    expect(await syncOrca(s.deps)).toEqual({ error: 'permission denied' });
    expect(s.sets()).toHaveLength(2);
    expect(s.writes).toHaveLength(2);
    s.deps.read = read;
    s.h.saved = '{}';
    s.deps.write = () => {
      throw new Error('disk full');
    };
    expect(await syncOrca(s.deps)).toEqual({ error: 'disk full' });
    expect(s.writes).toHaveLength(2);
    expect(s.h.saved).toBe('{}');
    expect(s.h.releases).toBe(5);
  });
});

// prettier-ignore
function baseRefFixture(isMain: boolean, branch: string) {
  const root = tmp(), main = join(root, 'main'), child = join(root, 'child'), src = join(root, 'src'), bin = join(root, 'orca'), log = join(root, 'calls.jsonl');
  const checkout = isMain ? main : child, dir = getRunArtifactsDirForRoot(join(root, 'workspaces/o/r'), 'n1');
  const receipt = (c: string, b: string) => ({ task: 'r1', source: src, target: { checkout: c, branch: b }, target_tip: 'b'.repeat(40), contract: '', evidence: '', integrated: 'b'.repeat(40), commits: [{ sha: 'b'.repeat(9), title: 'c' }], status: 'published' as const });
  mkdirSync(join(root, 'runs'), { recursive: true }); mkdirSync(dir, { recursive: true });
  writeFileSync(bin, `#!${process.execPath}\nconst fs=require('node:fs'),a=process.argv.slice(2);fs.appendFileSync(process.env.TEST_ORCA_LOG,JSON.stringify(a)+'\\n');console.log(JSON.stringify(a[0]==='worktree'&&a[1]==='show'?{ok:true,result:{worktree:{comment:'',isMainWorktree:a[3]==='path:'+process.env.TEST_ORCA_MAIN}}}:{ok:true}));\n`, { mode: 0o700 });
  writeFileSync(join(root, 'runs/r1.json'), JSON.stringify({ run_id: 'r1', archon_run_id: 'n1', repo: checkout, branch, gen_dir: root, workflow: 't', delivery: { checkout, branch } }));
  writeFileSync(join(dir, 'publish-m1.json'), JSON.stringify(receipt(checkout, branch)));
  Object.assign(process.env, { SUPERAGENT_HOME: root, ARCHON_HOME: root, DATABASE_URL: '', SA_ORCA: '1', SA_ORCA_BIN: bin, SA_ENGINE_SOURCE: root, TEST_ORCA_MAIN: main, TEST_ORCA_LOG: log });
  return { main, child, src, receipt, calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as string[]) };
}
// prettier-ignore
test('主工作树合入提交时 syncOrcaDeliveries 与 syncOrcaMerge 自动对齐 Orca 基础分支', async () => {
  const saved = { ...process.env }, f = baseRefFixture(true, '2.5.0');
  try {
    await syncOrcaDeliveries();
    await syncOrcaMerge(f.main, f.src, f.receipt(f.main, 'main'), Date.parse('2026-12-27T00:00:00Z'));
    expect(f.calls().filter(c => c[0] === 'repo')).toEqual([['repo', 'set-base-ref', '--repo', `path:${f.main}`, '--ref', '2.5.0', '--json'], ['repo', 'set-base-ref', '--repo', `path:${f.main}`, '--ref', 'main', '--json']]);
  } finally { process.env = saved; }
});
// prettier-ignore
test('子任务 worktree 或 sa/* 分支合入时绝不修改 Orca 基础分支', async () => {
  const saved = { ...process.env }, f = baseRefFixture(false, '2.5.0');
  try {
    await syncOrcaDeliveries();
    await syncOrcaMerge(f.child, f.src, f.receipt(f.child, '2.5.0'), Date.parse('2026-12-27T00:00:00Z'));
    await syncOrcaMerge(f.main, f.src, f.receipt(f.main, 'sa/20261227-114122-a1e6'), Date.parse('2026-12-27T00:00:01Z'));
    expect(f.calls().some(c => c[0] === 'worktree' && c[1] === 'set')).toBe(true);
    expect(f.calls().filter(c => c[0] === 'repo')).toEqual([]);
  } finally { process.env = saved; }
});

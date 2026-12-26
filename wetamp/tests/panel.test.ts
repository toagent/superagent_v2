import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToString } from 'ink';
import { allMarshals, cwdFilter, panelModel, renderPanel } from '../src/panel';
import {
  heartbeat as buildHeartbeat,
  shouldWriteHeartbeat,
  type Heartbeat,
  type TickRecord,
} from '../src/heartbeat';
import { cockpit } from '../src/board/cockpit';
import { rowOf, type Snapshot } from '../src/board/data';
import { HeartbeatFrame } from '../src/board/HeartbeatView';
import { unknownProgress } from '../src/board/eta';
import { generalKey } from '../src/stall';
import { tmp } from './helpers';

const now = Date.parse('2026-10-30T12:10:00Z');
const tick = (minutes = 0): TickRecord => ({ at: new Date(now - minutes * 60_000).toISOString() });
const heartbeat = (at = now): Heartbeat => ({
  at: new Date(at).toISOString(),
  reclaim_pending: 2,
  legacy: 3,
  unowned: 0,
  unreadable: 0,
  marshals: [
    {
      owner: {
        client: 'codex',
        host: 'host',
        pid: 1,
        cwd: '/tmp',
      } as Heartbeat['marshals'][number]['owner'],
      owner_key: [],
      cwd: '/',
      project: 'demo',
      line: '',
      running: [
        {
          id: '20261030-114127-582a',
          kind: 'run',
          title: '实现心跳面板',
          stage: '编码',
          role: '将军·gpt',
          state: 'running',
          elapsed_s: 120,
          last_activity_s: 60,
          estimate: unknownProgress(),
          general: { state: 'working', spinning: true, idle_s: 300, waiting_command: true, cpu: 8 },
        },
      ],
      waiting: [
        {
          id: 'run-2',
          what: '评审',
          code: 'review_limit',
          waiting_for: '评审轮次用尽',
          waited_s: 30 * 60,
          next: '重新确认 blocker',
        },
      ],
    },
  ],
});

test('问题置顶并显示空转、挂起处置和运行详情', () => {
  const output = renderPanel(heartbeat(), tick(), now, allMarshals, 120);
  expect(output.indexOf('需要处理')).toBeLessThan(output.indexOf('进行中'));
  expect(output).toContain('空转 5m（在跑命令）');
  expect(output).toContain('114127-582a｜demo｜实现心跳面板｜空转 5m（在跑命令）');
  expect(output).toContain('run-2｜demo｜评审轮次用尽｜超时｜已等 30m｜下一步：重新确认 blocker');
  expect(output).toContain('阶段 编码｜执行者 将军·gpt');
  const withoutNext = heartbeat();
  delete withoutNext.marshals[0]!.waiting[0]!.next;
  expect(renderPanel(withoutNext, tick(), now, allMarshals, 120)).not.toContain('下一步');
});

test('queued state 显示等待时长和截断后的持有者', () => {
  const value = heartbeat();
  value.heavy_queue = [
    {
      pid: process.pid,
      command: 'accept heavy-test',
      cwd: '/',
      queued_at: new Date(now - 120_000).toISOString(),
      holder: {
        command: 'bun test '.repeat(10),
        started_at: new Date(now - 300_000).toISOString(),
      },
      holders: [
        { command: 'bun test '.repeat(10), started_at: new Date(now - 300_000).toISOString() },
        { command: 'engine acceptance', started_at: new Date(now - 60_000).toISOString() },
      ],
    },
  ];
  expect(renderPanel(value, tick(), now, allMarshals, 120)).toContain(
    '⏳ 排队等重型名额 2m · 持有者 bun test'
  );
  expect(renderPanel(value, tick(), now, allMarshals, 120)).toContain('engine acceptance (1m)');
});

test('用 tick 判断新鲜度并按 heartbeat.at 漂移时长', () => {
  const old = heartbeat(now - 10 * 60_000);
  const fresh = renderPanel(old, tick(), now, allMarshals, 120);
  expect(fresh).toContain('巡检正常');
  expect(fresh).toContain('已用 12m');
  expect(fresh).toContain('最近活动 ≥11m 前');
  expect(renderPanel(old, tick(4), now, allMarshals, 120)).toContain('巡检可能停了');
  const current = heartbeat();
  current.marshals[0]!.running[0]!.last_activity_s = 0;
  current.marshals[0]!.running[0]!.coder = false;
  const compact = renderPanel(
    current,
    { ...tick(), failover: { ok: false, error: 'down' } },
    now,
    allMarshals,
    40
  );
  expect(compact).toContain('巡检运行中·failover异常');
  expect(compact).not.toContain('巡检可能停了');
  expect(compact).toContain('异常 1｜数据 0s前');
  expect(compact).toContain('当前｜114127-582a｜编码｜已用 2m');
  for (const line of compact.split('\n')) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(40);
  const output = renderPanel(current, tick(), now, allMarshals, 120);
  expect(output).toContain('最近活动 刚刚｜将军 已交回');
});

test('--cwd 优先匹配 owner.cwd，无 cwd 时回退 marshal.cwd', () => {
  const value = heartbeat();
  expect(renderPanel(value, tick(), now, cwdFilter('/tmp'), 120)).toContain('实现心跳面板');
  value.marshals[0]!.owner = { client: 'shell', pid: 2 };
  expect(renderPanel(value, tick(), now, cwdFilter('/'), 120)).toContain('实现心跳面板');
  expect(renderPanel(value, tick(), now, cwdFilter('/tmp'), 120)).not.toContain('实现心跳面板');
});

test('中文按显示宽度截断且空数据明确显示无', () => {
  const narrow = renderPanel(heartbeat(), tick(), now, allMarshals, 20);
  for (const line of narrow.split('\n')) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(20);
  expect(narrow).toContain('…');
  const empty = renderPanel(undefined, tick(), now, allMarshals, 80, false, 'BestIFA');
  expect(empty).toContain('心跳面板｜BestIFA');
  expect(empty).toContain('暂无在跑任务');
  expect(empty).toContain('统计｜在跑 0｜等待 0｜待回收 0');
  expect(renderPanel(heartbeat(), tick(), now, allMarshals, 100)).toContain('历史遗留 3（需确认）');
});

test('panelModel 集中结构化统计、阶段键与原始时长', () => {
  const value = heartbeat(now - 10 * 60_000);
  value.marshals[0]!.running[0]!.node = 'verify-m1';
  value.marshals[0]!.running[0]!.progress = {
    started_at: new Date(now - 12 * 60_000).toISOString(),
    elapsed_s: 120,
    budget_s: 1200,
    last_event_at: new Date(now - 40_000).toISOString(),
    last_event_s: 40,
    event_count: 3,
  };
  const model = panelModel(value, tick(), now);
  expect(model.stats).toEqual({ running: 1, waiting: 1, reclaimPending: 2, legacy: 3 });
  expect(model.runs[0]).toMatchObject({ stageKind: 'verify', elapsed_s: 120 });
  expect(renderPanel(value, tick(), now, allMarshals, 120)).toContain(
    '12/20 分钟 · 最近事件 640s 前'
  );
  expect(model.attention).toHaveLength(2);
  expect(model.checkedAt).toBe(tick().at);
  expect(panelModel(value, undefined, now).checkedAt).toBe(value.at);
});

test('等待和空转告警随快照漂移过期，任务与原始快照保留', () => {
  const value = heartbeat();
  value.marshals[0]!.running[0]!.general!.idle_s = 1800;
  for (const [drift, count] of [
    [1740, 1],
    [1800, 1],
    [1801, 0],
  ] as const) {
    const model = panelModel(value, tick(), now + drift * 1000);
    expect(model.attention).toHaveLength(count * 2);
    expect(model.stats.waiting).toBe(count);
    expect(model.runs).toHaveLength(1);
  }
  expect(value.marshals[0]!.waiting).toHaveLength(1);
  Reflect.deleteProperty(value.marshals[0]!.waiting[0]!, 'waited_s');
  expect(panelModel(value, tick(), now + 3_600_000).stats.waiting).toBe(1);
});

test('多包跨里程碑进度透传、非首包停滞状态纠偏与宽窄屏预算', () => {
  const root = tmp(),
    gen = join(root, 'gen'),
    owner = { client: 'codex' as const, host: 'host', pid: 1, cwd: root };
  mkdirSync(gen, { recursive: true });
  writeFileSync(
    join(gen, 'plan.json'),
    JSON.stringify({
      packages: [
        { id: 'p1', title: '一', milestone: 'm1' },
        { id: 'p2', title: '二', milestone: 'm2' },
        { id: 'p3', title: '三', milestone: 'm2' },
      ],
    })
  );
  const ledger = {
    run_id: '20261030-mp1',
    archon_run_id: 'a-mp1',
    repo: root,
    branch: 'sa/mp1',
    workflow: 'w',
    console: 'codex',
    started_at: new Date(now - 120_000).toISOString(),
    gen_dir: gen,
    plan: 'plan.json',
    log: '',
    transcript: '',
    recoveries: [],
  };
  const run = {
    id: 'a-mp1',
    status: 'running' as const,
    metadata: { execution_owner: { host: hostname(), pid: process.pid } },
    nodes: [
      { nodeId: 'code-p1', state: 'completed' as const },
      { nodeId: 'settle-p1', state: 'completed' as const },
      { nodeId: 'code-p2', state: 'running' as const },
      { nodeId: 'verify-p3', state: 'running' as const },
    ],
  };
  const row = rowOf(ledger, run, {
    now,
    roles: new Map([
      ['code-p2', 'coder'],
      ['verify-p3', 'coder'],
    ]),
    coordination: { owner, presence: { state: 'online', activity: 'active' } },
  });
  expect(row.engine?.packages).toMatchObject({ done: 1, total: 3 });
  const snap: Snapshot = {
    at: new Date(now).toISOString(),
    summary: {},
    rows: [row],
    general: {
      [generalKey('20261030-mp1', 'code-p2')]: {
        state: 'working',
        spinning: false,
        idle_s: 0,
        waiting_command: false,
        cpu: 10,
      },
      [generalKey('20261030-mp1', 'verify-p3')]: {
        state: 'stalled',
        spinning: false,
        idle_s: 600,
        waiting_command: false,
        cpu: 0,
      },
    },
  };
  const hb1 = buildHeartbeat(
    snap,
    cockpit(snap, now),
    now,
    () => ({ state: 'online', activity: 'active' }),
    new Set(),
    new Set()
  );
  expect(hb1.marshals[0]?.running[0]?.packages).toMatchObject({ done: 1, total: 3 });
  const hb2 = structuredClone(hb1);
  hb2.marshals[0]!.running[0]!.packages!.done = 2;
  expect(shouldWriteHeartbeat(hb1, hb2, now + 1000)).toBe(true);
  const model = panelModel(hb1, tick(), now);
  expect(model.runs[0]?.activeNodes).toHaveLength(2);
  expect(model.attention.find(a => a.id === '20261030-mp1')?.run?.general).toBe('stalled');
  const wide = renderPanel(hb1, tick(), now, allMarshals, 100);
  expect(wide).toContain('包 1/3 · p2·编码、p3·验收');
  expect(wide).toContain('停滞 10m');
  expect(renderPanel(hb1, tick(), now, allMarshals, 48)).toContain('包 1/3');
  for (const [w, h] of [
    [100, 18],
    [46, 14],
  ] as const) {
    const out = renderToString(
      createElement(HeartbeatFrame, { model, quota: 'q', now, width: w, rows: h }),
      { columns: w }
    )
      .split('\n')
      .map(Bun.stripANSI);
    expect(out.length).toBeLessThanOrEqual(h - 1);
    expect(out.every(l => Bun.stringWidth(l) <= w)).toBe(true);
    expect(out.join('\n')).toContain('包 1/3');
  }
});

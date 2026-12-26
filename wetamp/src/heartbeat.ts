import { parseDbTimestamp } from '@archon/workflows/duration';
import { basename, isAbsolute, join } from 'node:path';
import { hostname } from 'node:os';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { home } from './config';
import { coord, repoScope, same, type Identity, type Presence } from './coord';
import { elapsedAt, type PackageProgress, type Snapshot } from './board/data';
import { reasonText, roleTag, type Cockpit } from './board/cockpit';
import { unknownProgress, type Progress } from './board/eta';
import { HOLD_POLICY, holdAction, reasonOf } from './reasons';
import { generalKey, type GeneralAssessment } from './stall';
import type { NodeProgress } from './node-progress';
import { loadLedger } from './ledger';
import { deliveryEmpty } from './reclaim';
import { readLive, type LastTool } from './board/terminals';
import { inspectProcess, isAgentClient, type Launcher } from './launcher';

const require = createRequire(import.meta.url);
const { gitRoot } = require('../hooks/heartbeat-panel.cjs') as {
  gitRoot: (cwd: string) => string | null;
};

export const HEARTBEAT_TTL_MS = 3_600_000;
export const HEARTBEAT_TTL_S = HEARTBEAT_TTL_MS / 1000;

export interface CommanderActivity {
  client: Launcher['client'];
  session_id: string;
  cwd: string;
  repo_path?: string;
  at: string;
  ended: boolean;
  tool: LastTool | null;
}

/** Read the hook's per-conversation records without depending on the run snapshot. */
export function commanderActivity(root: string, now: number): CommanderActivity[] {
  const host = hostname();
  const starts = new Map<number, string | undefined>();
  const roots = new Map<string, string | null>();
  const rows: CommanderActivity[] = [];
  for (const beat of readLive(join(root, 'live'), now, true)) {
    const { client, session_id, cwd, host: source, pid, pid_start, at, event } = beat;
    const ageMs = now - Date.parse(at);
    if (
      beat.role !== 'commander' ||
      !isAgentClient(client) ||
      !session_id?.trim() ||
      !cwd ||
      !isAbsolute(cwd) ||
      source !== host ||
      pid === null ||
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      !pid_start ||
      !Number.isFinite(ageMs) ||
      ageMs > HEARTBEAT_TTL_MS
    )
      continue;
    if (!starts.has(pid)) starts.set(pid, inspectProcess(pid).start);
    if (starts.get(pid) !== pid_start) continue;
    if (!roots.has(cwd)) roots.set(cwd, gitRoot(cwd));
    const repoPath = roots.get(cwd);
    rows.push({
      client,
      session_id,
      cwd,
      ...(repoPath ? { repo_path: repoPath } : {}),
      at,
      ended: event === 'Stop',
      tool:
        beat.last_tool ??
        (beat.tool ? { name: beat.tool, at, requested: event === 'PreToolUse' } : null),
    });
  }
  return rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

// prettier-ignore
interface Item { id: string; kind: 'run' | 'job'; title: string; stage: string; node?: string; coder?: boolean; role: string; model?: string | null; state: string; elapsed_s: number | null; last_activity_s: number | null; estimate: Progress; attention?: string; general?: GeneralAssessment; progress?: NodeProgress; packages?: PackageProgress }
// prettier-ignore
export interface Responsibility { id: string; kind?: 'run' | 'coord' | 'decision' | 'job'; since?: string; what: string; code: string; waiting_for: string; waited_s: number; next?: string; actionable?: boolean }
export const { filterCleanedLostJobWaiting } = require('../hooks/coord.cjs') as {
  filterCleanedLostJobWaiting: (root: string, items: Responsibility[]) => Responsibility[];
};
// prettier-ignore
interface Marshal { owner: Identity | 'unknown'; owner_key: (string | number | null)[] | 'unknown'; cwd: string; repo_path?: string; project: string; running: Item[]; waiting: Responsibility[]; line: string }
// prettier-ignore
export interface Heartbeat { at: string; reclaim_pending: number; legacy?: number; unowned: number; unreadable: number; heavy_queue?: Snapshot['heavy_queue']; marshals: Marshal[] }
export const HEARTBEAT_INTERVAL_MS = 900_000;
const age = (at: string | null | undefined, now: number): number | null => {
  const value = parseDbTimestamp(at ?? '');
  return Number.isFinite(value) ? Math.max(0, Math.floor((now - value) / 1000)) : null;
};
const { key: ownerKey } = require('../hooks/identity.cjs') as {
  key: (owner: Identity) => (string | number | null)[];
};
const ownerId = (owner: Identity | null): string =>
  owner ? JSON.stringify(ownerKey(owner)) : 'unknown';

export function historicalReclaimRuns(
  path = join(home().sa, 'reclaim', 'observations.json')
): Set<string> {
  try {
    const observations = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!Array.isArray(observations)) return new Set();
    return new Set(
      observations.flatMap(value => {
        if (!value || typeof value !== 'object') return [];
        const row = value as {
          kind?: unknown;
          run?: unknown;
          count?: unknown;
          first_offline_at?: unknown;
          last_offline_at?: unknown;
          last_online_at?: unknown;
        };
        return row.kind !== 'job' &&
          typeof row.run === 'string' &&
          typeof row.count === 'number' &&
          row.count >= 2 &&
          typeof row.first_offline_at === 'number' &&
          typeof row.last_offline_at === 'number' &&
          row.last_offline_at - row.first_offline_at >= 120_000 &&
          row.last_online_at === undefined
          ? [row.run]
          : [];
      })
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw error;
  }
}

export function adoptedRuns(path = join(home().sa, 'runs')): Set<string> {
  return new Set(
    (existsSync(path) ? readdirSync(path) : []).flatMap(file => {
      if (!file.endsWith('.json')) return [];
      try {
        const ledger = JSON.parse(readFileSync(join(path, file), 'utf8')) as {
          adoptions?: { from?: unknown }[];
        };
        return (ledger.adoptions ?? []).flatMap(a => (typeof a.from === 'string' ? [a.from] : []));
      } catch {
        return [];
      }
    })
  );
}

/** Historical evidence is injectable for deterministic projections and tests. */
// prettier-ignore
export function heartbeat(snapshot: Snapshot, cockpit: Cockpit, now: number, presenceOf: (owner: Identity) => Presence, historical = historicalReclaimRuns(), adopted = adoptedRuns()): Heartbeat {
  const groups = new Map<string, Marshal>();
  const coordination = new Map<string, { count: number; oldest: string }>();
  for (const message of snapshot.coordMessages ?? []) if (!message.type && ['queued', 'surfaced', 'escalated'].includes(message.state)) {
    const key = `${message.scope.kind}:${message.scope.id}`, found = coordination.get(key);
    coordination.set(key, { count: (found?.count ?? 0) + 1, oldest: found && found.oldest < message.at ? found.oldest : message.at });
  }
  let reclaim = 0, legacy = 0, unowned = 0, unreadable = 0;
  const group = (owner: Identity, cwd: string, repoPath?: string): Marshal | undefined => {
    if (presenceOf(owner).state !== 'online') return;
    const key = `${ownerId(owner)}\0${cwd}\0${repoPath ?? ''}`, found = groups.get(key);
    if (found) return found;
    // Keep cwd stable for held-run cleanup records written by reclaim.
    const value: Marshal = { owner, owner_key: ownerKey(owner), cwd, ...(repoPath ? { repo_path: repoPath } : {}), project: basename(cwd), running: [], waiting: [], line: '' };
    groups.set(key, value);
    return value;
  };
  const orphanGroup = (cwd: string): Marshal => {
    const key = `unknown\0${cwd}`, found = groups.get(key), value = found ?? { owner: 'unknown' as const, owner_key: 'unknown' as const, cwd, project: basename(cwd), running: [], waiting: [], line: '无人负责' };
    groups.set(key, value);
    return value;
  };
  const projected = new Map(cockpit.runs.map(run => [run.id, run])), active = new Set(cockpit.active.map(run => run.id));
  for (const row of snapshot.rows) {
    if (row.archon_id && adopted.has(row.archon_id)) continue;
    if (['completed', 'abandoned'].includes(row.state)) continue;
    if (row.state === 'unreadable') { unreadable++; continue; }
    const owner = row.coordination?.owner;
    const repoPath = row.repo_path === '' ? undefined : row.repo_path;
    const running = row.state === 'running' && active.has(row.run_id);
    if (row.state === 'cancelled' && (!owner || presenceOf(owner).state === 'online')) continue;
    const online = owner && row.state !== 'cancelled' ? group(owner, row.repo, repoPath) : undefined;
    let marshal = online;
    if (!marshal) {
      if (owner && ['failed', 'cancelled'].includes(row.state)) {
        const legacyRun = historical.has(row.run_id);
        if (legacyRun || row.state === 'cancelled') {
          let keep = false;
          try {
            const ledger = loadLedger(row.run_id);
            keep = ledger.rejected !== ledger.archon_run_id && !deliveryEmpty(ledger, row.working_path);
          } catch { /* Unreadable ledgers cannot confirm recoverable work. */ }
          if (!keep) { if (legacyRun && row.state === 'failed') legacy++; continue; }
        }
        reclaim++;
        const since = row.lastEvent ?? row.started_at;
        orphanGroup(repoPath ?? row.repo).waiting.push({ id: row.run_id, kind: 'run', since, what: row.state, code: 'unowned', waiting_for: '负责人离线', waited_s: age(since, now) ?? 0, next: `superagent claim ${row.run_id}`, actionable: false });
        continue;
      }
      const cwd = repoPath ?? row.repo;
      let repoOnline = false;
      if (owner) try { repoOnline = coord().owner(repoScope(cwd)).presence.state === 'online'; } catch { /* Historical repository may be gone. */ }
      if (repoOnline) reclaim++; else unowned++;
      if (!running && (!owner || repoOnline)) continue;
      marshal = orphanGroup(cwd);
      const since = row.lastEvent ?? row.started_at;
      marshal.waiting.push({ id: row.run_id, kind: 'run', since, what: row.state, code: 'unowned', waiting_for: '无人负责', waited_s: age(since, now) ?? 0, next: `superagent claim ${row.run_id}`, ...(!owner || repoOnline ? { actionable: false } : {}) });
    }
    const run = projected.get(row.run_id), nodes = row.activeNodes?.length ? row.activeNodes : [{ id: row.nodes.current ?? '', role: row.nodes.currentRole, model: row.model, progress: undefined }];
    const packages = row.engine?.packages && row.engine.packages.total > 1 ? row.engine.packages : undefined;
    if (running) for (const node of nodes) marshal.running.push({
      id: row.run_id, kind: 'run', title: row.engine?.title ?? '任务标题未知', stage: run?.stage ?? row.state,
      ...(node.id ? { node: node.id } : {}), coder: node.role === 'coder', role: roleTag(node.role, node.model), model: node.model, state: row.state,
      elapsed_s: elapsedAt(row, now), last_activity_s: age(row.lastEvent, now),
      ...(node.progress ? { progress: node.progress } : {}),
      ...(packages ? { packages } : {}),
      estimate: snapshot.eta?.[row.run_id]?.nodes?.[node.id] ?? snapshot.eta?.[row.run_id]?.progress ?? unknownProgress(),
      ...(run?.reason ? { attention: run.reason } : {}),
      ...(snapshot.general?.[generalKey(row.run_id, node.id)] ? { general: snapshot.general[generalKey(row.run_id, node.id)] } : {}),
    });
    if (!online) continue;
    const runPending = coordination.get(`run:${row.run_id}`);
    if (row.state !== 'running') {
      const code = row.engine?.reason.trim() ? row.engine.reason : row.askReason ?? row.state.replace('held:', ''), registered = reasonOf(code), hold = registered?.hold ?? code, translated = reasonText(code), policy = (HOLD_POLICY as Partial<Record<string, { next?: string }>>)[hold];
      const next = policy?.next ? `${policy.next}；${holdAction(row.run_id, hold)}` : hold === 'acceptance_adjudication' ? holdAction(row.run_id, hold) : undefined;
      const since = row.lastEvent ?? row.started_at;
      marshal.waiting.push({ id: row.run_id, kind: row.humanDecision ? 'decision' : 'run', since, what: run?.stage ?? row.state, code, waiting_for: translated !== code ? translated : registered?.description ?? '需要决策', waited_s: age(since, now) ?? 0, next: next ?? `superagent wait ${row.run_id} --timeout 7000` });
    } else if (runPending) marshal.waiting.push({ id: row.run_id, kind: 'coord', since: runPending.oldest, what: run?.stage ?? row.state, code: 'coordination_pending', waiting_for: `${String(runPending.count)} 条协调消息`, waited_s: age(runPending.oldest, now) ?? 0, next: 'superagent inbox' });
  }
  for (const marshal of groups.values()) {
    const pending = coordination.get(`repo:${marshal.cwd}`);
    if (pending) marshal.waiting.push({ id: `repo:${marshal.cwd}`, kind: 'coord', since: pending.oldest, what: '仓库交接', code: 'coordination_pending', waiting_for: `${String(pending.count)} 条协调消息`, waited_s: age(pending.oldest, now) ?? 0, next: 'superagent inbox' });
  }
  for (const job of snapshot.activity?.jobs.filter(j => ['queued', 'running'].includes(j.state) || (j.state === 'lost' && !j.ended_at)) ?? []) {
    if (!job.launcher) { unowned++; continue; }
    let owner: Identity = job.launcher;
    if (presenceOf(owner).state !== 'online') try { owner = coord().owner(repoScope(job.cwd)).owner ?? owner; } catch { /* Historical cwd may no longer resolve. */ }
    const marshal = group(owner, job.cwd), run = cockpit.active.find(item => item.id === job.id);
    if (!marshal) {
      if (job.state === 'lost') reclaim++;
      else {
        orphanGroup(job.cwd).waiting.push({ id: job.id, kind: 'job', since: job.started_at, what: job.state, code: 'unowned', waiting_for: '无人负责', waited_s: age(job.started_at, now) ?? 0, next: `superagent job clean ${job.id}` });
        unowned++;
      }
      continue;
    }
    if (job.state === 'running' && active.has(job.id)) marshal.running.push({ id: job.id, kind: 'job', title: job.title, stage: run?.stage ?? job.state, role: roleTag(job.tier, job.model), model: job.model, state: job.state, elapsed_s: age(job.started_at, now), last_activity_s: null, estimate: run?.progress ?? unknownProgress() });
    if (job.state === 'lost') marshal.waiting.push({ id: job.id, kind: 'job', since: job.started_at, what: '作业丢失', code: 'lost', waiting_for: job.title, waited_s: age(job.started_at, now) ?? 0, next: `superagent job clean ${job.id}` });
  }
  for (const marshal of groups.values()) {
    const roles = marshal.running.map(item => `${item.role} ${item.general ? ({ working: '干活', idle: `空转 ${String(Math.floor(item.general.idle_s / 60))}m${item.general.waiting_command ? '（在等命令）' : ''}`, stalled: `停滞 ${String(Math.floor(item.general.idle_s / 60))}m`, handed_back: '已交回', unknown: `观测未知${item.general.reason ? `（${item.general.reason}）` : ''}` }[item.general.state]) : item.stage} ${item.progress ? `${String(Math.floor((item.progress.elapsed_s ?? 0) / 60))}/${String(Math.floor(item.progress.budget_s / 60))} 分钟 · ${item.progress.last_event_s === null ? '最近事件未知' : `最近事件 ${String(item.progress.last_event_s)}s 前`}` : item.last_activity_s === null ? '活动未知' : `活动${String(Math.floor(item.last_activity_s / 60))}m前`} ${item.estimate.basis === 'history' ? `历史耗时估算~${String(item.estimate.pct ?? '?')}%` : '估算未知'}`);
    marshal.line = `${marshal.project} 元帅｜${roles.join('｜') || '无执行'}${marshal.waiting.length ? `｜等待${String(marshal.waiting.length)}：${marshal.waiting.slice(0, 2).map(item => item.waiting_for).join('、')}` : ''}`;
  }
  return { at: new Date(now).toISOString(), reclaim_pending: reclaim, legacy, unowned, unreadable, ...(snapshot.heavy_queue?.length ? { heavy_queue: snapshot.heavy_queue } : {}), marshals: [...groups.values()] };
}
// prettier-ignore
const semantic = (value: Heartbeat): unknown => JSON.parse(JSON.stringify(value, (key: string, item: unknown): unknown => ['at', 'elapsed_s', 'last_activity_s', 'last_event_s', 'waited_s', 'line', 'idle_s', 'cpu', 'root'].includes(key) ? undefined : item)) as unknown;
// prettier-ignore
export const heartbeatBatch = (value: Heartbeat): string => createHash('sha256').update(JSON.stringify(semantic(value))).digest('hex');
// prettier-ignore
export const shouldWriteHeartbeat = (previous: Heartbeat | undefined, next: Heartbeat, now: number): boolean => !previous || heartbeatBatch(previous) !== heartbeatBatch(next) || now - Date.parse(previous.at) >= HEARTBEAT_INTERVAL_MS;

export const responsibilities = (value: Heartbeat, who: Identity): Responsibility[] =>
  value.marshals
    .find(item => item.owner !== 'unknown' && same(who, item.owner))
    ?.waiting.filter(item => item.actionable !== false) ?? [];

// prettier-ignore
export interface TickStage { ok: boolean; duration_ms?: number; error?: string; skipped?: string }
type Stage = 'collect' | 'publish' | 'reclaim' | 'orca' | 'console' | 'failover' | 'actions';
export type TickRecord = { at: string } & Partial<Record<Stage, TickStage>>;
export interface TickStaleAlert {
  id: string;
  message: string;
  minutes: number;
}
// prettier-ignore
export function tickStaleAlert(tick: TickRecord | undefined, now: number): TickStaleAlert | undefined {
  const parsed = Date.parse(tick?.at ?? '');
  if (!Number.isFinite(parsed)) return;
  const elapsed = now - parsed, minutes = Math.floor(elapsed / 60_000);
  if (elapsed <= 5 * 60_000) return;
  return { id: `tick-stale:${String(Math.floor(parsed / 60_000))}`, minutes, message: `supervise-tick 已停 ${String(minutes)} 分钟：请从主检出运行 wetamp/scripts/install.sh，修复未加载或程序路径失效的 launchd 配置` };
}
// prettier-ignore
export function queueTickStaleAlert(alert: TickStaleAlert | undefined, previousId: string | undefined, queue: (alert: TickStaleAlert) => void): string | undefined {
  if (!alert) return;
  if (alert.id !== previousId) queue(alert);
  return alert.id;
}
// prettier-ignore
export function tickHealth(tick: TickRecord | undefined, now: number): { ok: boolean; alive: boolean; messages: string[]; failedStages: Stage[]; stale?: TickStaleAlert } {
  const parsed = Date.parse(tick?.at ?? ''), minutes = Number.isFinite(parsed) ? Math.floor((now - parsed) / 60_000) : Infinity;
  const messages = minutes > 3 ? [`未收到巡检心跳${Number.isFinite(minutes) ? ` ${String(minutes)}m` : ''}`] : [];
  const failedStages: Stage[] = [];
  if (tick) for (const stage of ['collect', 'publish', 'reclaim', 'orca', 'console', 'failover', 'actions'] as const) { const record = tick[stage]; if (record && !record.ok) { failedStages.push(stage); messages.push(stage === 'collect' ? `巡检采集失败：${record.error ?? 'unknown'}` : `${stage}异常：${record.error ?? 'unknown'}`); } }
  const stale = tickStaleAlert(tick, now);
  return { ok: messages.length === 0, alive: minutes <= 3, messages, failedStages, ...(stale ? { stale } : {}) };
}

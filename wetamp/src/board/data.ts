import { describeDecision, type Decision } from '../decisions';
import { abandoned, clock, firstPassOf, planOf, cwdOf, interventionCount } from '../ledger-metrics';
// board 数据层：ledger + `workflow get` → BoardRow 与汇总。不渲染；判定与计数全部复用 cli.ts。
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  getRunAsync,
  getRunsAsync,
  reportRunRevisions,
  runStatuses,
  RunQueryError,
  tail,
  type RunView,
} from '../archon';
import { engineDateTime, engineDay, home } from '../config';
import {
  runScope,
  coord,
  Coordination,
  presence,
  type Identity,
  type Presence,
  type Message,
} from '../coord';
import { loadActivity, type Activity } from './activity';
import { authoredNodeId, landEvidence, publishProjection } from '../land';
import { nodeEvidenceTag } from '../cli-classify';
import { milestones } from '../plan';
import { readUsage, type UsageCache } from '../usage';
import { readEta, type Estimate } from './eta';
import { confined, workflowRoles, type Role } from './workflow';
import { memoryData } from '../memory';
import { nodeProgress, type NodeProgress } from '../node-progress';
import {
  EXIT,
  artifactsOf,
  classifyRun,
  holdOf,
  ledgerIds,
  ledgerPath,
  loadLedger,
  summarize,
  evidenceJson,
  evidenceGates,
  decisionOf,
  type Ledger,
  type Pair,
} from '../cli';

export interface PackageProgressItem {
  id: string;
  title?: string;
  milestone?: string;
  state: 'done' | 'running' | 'failed' | 'pending';
  stage?: string;
}
export interface PackageProgress {
  done: number;
  total: number;
  items: PackageProgressItem[];
}

export interface BoardRow {
  humanDecision?: Decision;
  askReason?: ReturnType<typeof holdOf>;
  nativeState?: RunView['status'];
  completed_at?: RunView['completed_at'];
  lastEvent?: string | null;
  // prettier-ignore
  activeNodes?: { id: string; role: string | null; model: string | null; startedAt?: string; progress?: NodeProgress }[];
  working_path?: string | null;
  coordination?: { owner: Identity | null; presence: Presence; pending: number; error?: string };
  landed?: boolean;
  intervened?: boolean;
  interventions?: number;
  archon_id?: string;
  coderModel?: string | null;
  engine?: {
    title: string;
    milestones: string[];
    currentMilestone: string | null;
    states: { id: string; state: string }[];
    packages?: PackageProgress;
    firstPass: boolean | 'unknown';
    round?: number;
    reason: string;
    dispositions: NonNullable<Ledger['dispositions']>;
  };
  model?: string | null;
  run_id: string;
  state: string;
  exit: number | null;
  nodes: { done: number; total: number; current: string | null; currentRole: string | null };
  /** ledger 的提交时刻（resume 不变），ledger 里不可解析才退回 Archon 的（每次 resume 重置）；排序同口径。 */
  started_at: string;
  /** 耗时起止（ms）：ended_ms 为 null 表示非终态、随 now 增长；整体 null 表示算不出（显示 `-`）。 */
  span: { started_ms: number; ended_ms: number | null } | null;
  /** 取数时刻的 elapsedAt（--json 用）；界面按自己的 now 重算。 */
  elapsed_s: number | null;
  held: { node: string | null; event: string | null } | null;
  recoveries: number;
  /** 引擎自动重试次数（ledger.auto_retries），与 recoveries 分开计。 */
  auto_retries: number;
  console: string;
  repo: string;
  repo_path?: string;
  branch: string;
  evidence: string;
  plan: string;
  /** 本轮查询失败，沿用上一轮的 run。 */
  stale: boolean;
  /** The engine confirmed that this historical run no longer exists. */
  missing?: boolean;
  error?: string;
}

export interface Snapshot {
  heavy_queue?: HeavyQueueEntry[];
  general?: Record<string, import('../stall').GeneralAssessment>;
  reflection?: ReturnType<typeof memoryData>['reflection'];
  eta?: Record<string, Estimate>;
  heartbeat_ms?: number;
  asks?: Record<string, { status: string }>;
  coordMessages?: Message[];
  usage?: UsageCache;
  web_url?: string;
  summary: Record<string, unknown>;
  rows: BoardRow[];
  at: string;
  /** 加载器总会带上；手工构造的帧（测试）可省略，此时不画活动区。 */
  activity?: Activity;
}

// prettier-ignore
export interface HeavyQueueEntry { pid: number; command: string; cwd: string; queued_at: string; run?: string; holder?: { command: string; started_at: string }; holders?: { command: string; started_at: string }[] }
// prettier-ignore
export function readHeavyQueue(lock = process.env.SA_HEAVY_LOCK_FILE ?? '/tmp/superagent-heavy-test.lock'): HeavyQueueEntry[] {
  const live = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
  const holders = [lock, `${lock}.1`, `${lock}.2`].flatMap(slot => { try {
    const fields = Object.fromEntries(readFileSync(`${slot}.holder`, 'utf8').trim().split('\n').map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)]; }));
    return live(Number(fields.pid)) && fields.command && fields.started_at ? [{ command: fields.command, started_at: fields.started_at }] : [];
  } catch { return []; } });
  try {
    return readdirSync(`${lock}.queue`).filter(file => file.endsWith('.json')).flatMap(file => {
      try { const value = JSON.parse(readFileSync(join(`${lock}.queue`, file), 'utf8')) as HeavyQueueEntry; return Number.isInteger(value.pid) && live(value.pid) && value.command && value.cwd && value.queued_at ? [{ ...value, ...(holders.length ? { holder: holders[0], holders } : {}) }] : []; } catch { return []; }
    });
  } catch { return []; }
}

const STRINGS = [
  'run_id',
  'archon_run_id',
  'plan',
  'gen_dir',
  'repo',
  'branch',
  'workflow',
  'console',
  'started_at',
] as const;

function validateLedger(l: unknown): Ledger | string {
  if (typeof l !== 'object' || l === null || Array.isArray(l))
    return `ledger is not a JSON object (${l === null ? 'null' : Array.isArray(l) ? 'array' : typeof l})`;
  const o = l as Partial<Record<string, unknown>>;
  const missing: string[] = STRINGS.filter(k => typeof o[k] !== 'string');
  if (o.recoveries !== undefined && !Array.isArray(o.recoveries)) missing.push('recoveries');
  return missing.length ? `ledger missing ${missing.join(', ')}` : (l as Ledger);
}

/** 读 ledger；坏 JSON、非对象（null/数组/字符串）或缺字段返回原因而不抛错（一个坏 ledger 不能拖垮整张表）。 */
export function readLedger(id: string): Ledger | string {
  try {
    return validateLedger(loadLedger(id) as unknown);
  } catch (e) {
    return tail((e as Error).message, 200);
  }
}

export { OUTSIDE, confined, workflowRoles, type Role } from './workflow';

type RunNode = NonNullable<RunView['nodes']>[number];
// 轻量夹具在运行时可能省略 execution 子字段，通过部分视图统一做空值保护。
const partialExecution = (
  n?: RunNode
):
  | {
      invocation?: { loopPath?: NonNullable<RunNode['execution']>['invocation']['loopPath'] };
      binding?: {
        model?: {
          requested?: string;
          resolved?: NonNullable<NonNullable<RunNode['execution']>['binding']['model']>['resolved'];
        };
      };
    }
  | undefined => n?.execution;
const modelOf = (n?: RunNode): string | null => {
  const m = partialExecution(n)?.binding?.model;
  return m?.resolved?.source === 'provider' ? m.resolved.value : (m?.requested ?? null);
};

export function rowOf(
  l: Ledger,
  run: RunView,
  opts: {
    now: number;
    stale?: boolean;
    roles?: Map<string, Role>;
    pending?: number;
    includeCoordination?: boolean;
    coordination?: Omit<NonNullable<BoardRow['coordination']>, 'pending'>;
  }
): BoardRow {
  const classified = classifyRun(l, run);
  const c = abandoned(l) ? { ...classified, state: 'abandoned', exit: EXIT.cancelled } : classified;
  const nodes = run.nodes ?? [];
  const current = nodes.find(n => n.state === 'running')?.nodeId ?? c.node ?? null;
  const started = Number.isFinite(clock(l.started_at))
    ? l.started_at
    : (run.started_at ?? l.started_at);
  const startedMs = clock(started);
  // 终态缺 completed_at 时取最后活动时刻；都缺则不显示，不能随 now 无限增长
  const end =
    c.exit === EXIT.held || c.exit === EXIT.running
      ? null
      : clock(run.completed_at ?? run.last_activity_at ?? '');
  const span =
    Number.isFinite(startedMs) && (end === null || Number.isFinite(end))
      ? { started_ms: startedMs, ended_ms: end }
      : null;
  let plan = planOf(l) ?? undefined;
  let ms: string[] = [];
  try {
    if (plan) ms = milestones(plan).map(m => m.id);
  } catch {
    plan = undefined;
  }
  const currentAuthored = current ? authoredNodeId(current) : null;
  const pkg = plan?.packages.find(p =>
    ['code', 'verify', 'repair', 'settle'].some(k => currentAuthored === `${k}-${p.id}`)
  );
  const progress = nodeProgress(
    run,
    plan ?? null,
    opts.now,
    opts.roles
      ? new Set([...opts.roles].flatMap(([id, role]) => (role === 'coder' ? [id] : [])))
      : undefined
  );
  const roleOf = (id: string): Role | null =>
    opts.roles?.get(id) ?? opts.roles?.get(authoredNodeId(id)) ?? null;
  const currentMs = pkg
    ? (pkg.milestone ?? 'm1')
    : (ms.find(m =>
        // prettier-ignore
        ['diff', 'review', 'fix', 'gate', 'human', 'attempt', 'start', 'review-loop', 'resync-review', 'integrate', 'resync', 'publish', 'sync'].some(
          k => currentAuthored !== null && (currentAuthored === `${k}-${m}` || currentAuthored.startsWith(`${k}-${m}-`) || currentAuthored === `${k}-resync-${m}` || currentAuthored.startsWith(`${k}-resync-${m}-`))
        )
      ) ?? (currentAuthored === 'land' ? ms.at(-1) : null));
  const stats = summarize([{ ledger: l, run }], false);
  let nodeReason = '';
  try {
    const art = artifactsOf(run);
    const file = current
      ? confined(l, join(art, `${nodeEvidenceTag(l, art, current)}.json`))
      : null;
    const value: unknown = file ? JSON.parse(readFileSync(file, 'utf8')) : null;
    nodeReason = decisionOf(value)?.reason ?? '';
  } catch {
    /* Missing outcome provides no reason. */
  }
  const nodeStates = new Map<string, string>();
  const rank = (s?: string): number =>
    s === 'running' ? 4 : s === 'completed' ? 3 : s === 'failed' ? 2 : s === 'skipped' ? 1 : 0;
  for (const n of nodes) {
    const id = authoredNodeId(n.nodeId);
    if (rank(n.state) >= rank(nodeStates.get(id))) nodeStates.set(id, n.state);
  }
  const packages: PackageProgress | undefined = plan?.packages.length
    ? (() => {
        const items: PackageProgressItem[] = plan.packages.map(p => {
          const [code, verify, repair, settle] = ['code', 'verify', 'repair', 'settle'].map(k =>
            nodeStates.get(`${k}-${p.id}`)
          );
          const base = {
            id: p.id,
            ...(p.title ? { title: p.title } : {}),
            ...(p.milestone ? { milestone: p.milestone } : {}),
          };
          if (repair === 'running') return { ...base, state: 'running', stage: '修复' };
          if (verify === 'running' || settle === 'running')
            return { ...base, state: 'running', stage: '验收' };
          if (code === 'running') return { ...base, state: 'running', stage: '编码' };
          if (
            settle === 'completed' ||
            (settle === undefined && verify === 'completed') ||
            (settle === undefined && verify === undefined && code === 'completed')
          )
            return { ...base, state: 'done' };
          if ([settle, repair, verify, code].includes('failed'))
            return {
              ...base,
              state: 'failed',
              stage: repair === 'failed' ? '修复' : code === 'failed' ? '编码' : '验收',
            };
          return { ...base, state: 'pending' };
        });
        return { done: items.filter(i => i.state === 'done').length, total: items.length, items };
      })()
    : undefined;
  return {
    humanDecision:
      c.state === 'abandoned'
        ? undefined
        : (() => {
            try {
              return describeDecision(l, run);
            } catch {
              return undefined;
            }
          })(),
    askReason: c.state === 'abandoned' ? undefined : holdOf(l, run, c),
    ...(opts.includeCoordination === false
      ? {}
      : {
          coordination: (() => {
            if (opts.coordination) return { ...opts.coordination, pending: opts.pending ?? 0 };
            try {
              const c = coord(),
                scope = runScope(l),
                view = c.owner(scope);
              return {
                owner: view.owner,
                presence: view.presence,
                pending:
                  opts.pending ?? c.pending(scope) + c.pending({ kind: 'repo', id: scope.repo }),
              };
            } catch (e) {
              return {
                owner: null,
                presence: { state: 'unknown' as const },
                pending: 0,
                error: (e as Error).message,
              };
            }
          })(),
        }),
    engine: {
      title: plan?.packages[0]?.title
        ? `${plan.packages[0].title}${plan.packages.length > 1 ? ` +${String(plan.packages.length - 1)}` : ''}`
        : '任务标题未知',
      milestones: ms,
      currentMilestone: currentMs ?? null,
      states: nodes
        .filter(n => {
          const id = authoredNodeId(n.nodeId);
          return (
            !plan ||
            !currentMs ||
            !['code', 'verify', 'repair', 'settle'].some(k => id.startsWith(k + '-')) ||
            plan.packages.some(
              p =>
                (p.milestone ?? 'm1') === currentMs &&
                ['code', 'verify', 'repair', 'settle'].some(k => id === `${k}-${p.id}`)
            )
          );
        })
        .filter(n => {
          const id = authoredNodeId(n.nodeId);
          return (
            !['diff', 'review', 'fix', 'gate', 'human'].some(k => id.startsWith(k + '-')) ||
            !currentMs ||
            id === `${id.split('-')[0]}-${currentMs}` ||
            id.startsWith(`${id.split('-')[0]}-${currentMs}-`) ||
            id === `${id.split('-')[0]}-resync-${currentMs}` ||
            id.startsWith(`${id.split('-')[0]}-resync-${currentMs}-`) ||
            id === `review-loop-${currentMs}`
          );
        })
        .map(n => ({ id: n.nodeId, state: n.state })),
      ...(packages ? { packages } : {}),
      firstPass: firstPassOf({ ledger: l, run }, stats),
      round: Math.max(
        0,
        ...Object.keys(stats)
          .filter(k => k.startsWith('rounds:'))
          .map(k => Number(k.slice(7))),
        ...nodes
          .filter(n => n.state !== 'skipped' && n.state !== 'pending')
          .map(n => {
            const id = authoredNodeId(n.nodeId),
              suffix = Number(/-r(\d+)$/.exec(id)?.[1] ?? 0),
              last = partialExecution(n)?.invocation?.loopPath?.at(-1);
            return suffix > 0
              ? suffix
              : last &&
                  (/^(?:review-loop|resync-review)-/.test(last.groupId) ||
                    /^(?:diff|review|fix|gate)-/.test(id))
                ? last.iteration
                : 0;
          })
      ),
      reason:
        l.reason ??
        (nodeReason || undefined) ??
        l.dispositions?.at(-1)?.reason ??
        run.metadata?.stop_reason?.reason ??
        '',
      dispositions: l.dispositions ?? [],
    },
    landed: (() => {
      if (publishProjection(l, run)) return true;
      if (l.delivery_result) return l.delivery_result.status === 'integrated';
      if (c.state !== 'completed' || !plan?.base_ref) return false;
      const evidence = landEvidence(run);
      const land =
        evidence &&
        (evidenceJson(l, artifactsOf(run), evidence.file) as { head?: string } | undefined);
      return (
        !!land?.head &&
        /^[a-f0-9]{40,64}$/.test(land.head) &&
        spawnSync(
          'git',
          [
            'merge-base',
            '--is-ancestor',
            land.head,
            `refs/heads/${plan.base_ref.replace(/^origin\//, '')}`,
          ],
          { cwd: cwdOf(l), timeout: 3000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }
        ).status === 0
      );
    })(),
    interventions: interventionCount(l),
    intervened: nodes.some(n => n.nodeId.startsWith('human-') && n.state === 'completed')
      ? true
      : l.intervention_events
        ? (interventionCount(l) ?? 0) > 0
        : undefined,
    nativeState: run.status,
    completed_at: run.completed_at,
    lastEvent: run.last_activity_at,
    working_path: run.working_path,
    activeNodes: nodes
      .filter(n => n.state === 'running')
      .map(n => ({
        id: n.nodeId,
        role: roleOf(n.nodeId),
        model: modelOf(n),
        ...(n.startedAt ? { startedAt: n.startedAt } : {}),
        ...(progress[n.nodeId] ? { progress: progress[n.nodeId] } : {}),
      })),
    archon_id: l.archon_run_id,
    coderModel: modelOf(
      nodes.find(n => roleOf(n.nodeId) === 'coder' && partialExecution(n)?.binding?.model)
    ),
    model: modelOf(nodes.find(n => n.nodeId === current)),
    run_id: l.run_id,
    state: c.state,
    exit: c.exit,
    nodes: {
      done: nodes.filter(n => n.state === 'completed' || n.state === 'skipped').length,
      total: Math.max(nodes.length, opts.roles?.size ?? 0),
      current,
      currentRole: current === null ? null : roleOf(current),
    },
    started_at: started,
    span,
    elapsed_s: elapsedAt({ span }, opts.now),
    held: c.exit === EXIT.held ? { node: c.node ?? null, event: c.event ?? null } : null,
    recoveries: l.recoveries?.length ?? 0,
    auto_retries: l.auto_retries?.length ?? 0,
    console: l.console,
    repo: basename(l.repo),
    repo_path: l.repo,
    branch: l.branch,
    evidence: artifactsOf(run),
    plan: l.plan,
    stale: opts.stale ?? false,
  };
}

export function unreadableRow(id: string, error: string, l?: Ledger, missing = false): BoardRow {
  return {
    run_id: id,
    state: 'unreadable',
    exit: null,
    nodes: { done: 0, total: 0, current: null, currentRole: null },
    started_at: l?.started_at ?? '',
    span: null,
    elapsed_s: null,
    held: null,
    recoveries: l?.recoveries?.length ?? 0,
    auto_retries: l?.auto_retries?.length ?? 0,
    console: l?.console ?? '',
    repo: l ? basename(l.repo) : '',
    branch: l?.branch ?? '',
    evidence: '',
    plan: l?.plan ?? '',
    stale: false,
    missing,
    error,
  };
}

function safeRowOf(
  l: Ledger,
  run: RunView | Error,
  opts: Parameters<typeof rowOf>[2],
  unreadable: string[]
): BoardRow {
  try {
    if (run instanceof Error) throw run;
    return rowOf(l, run, opts);
  } catch (e) {
    const error = tail((e as Error).message, 200);
    if (!unreadable.some(s => s.startsWith(`${l.run_id}:`)))
      unreadable.push(`${l.run_id}: ${error}`);
    return unreadableRow(l.run_id, error, l);
  }
}

/** 不可逆的终态：failed（含 held:gate/environment）仍可 resume/decide/cancel，不能仅按状态缓存。 */
const FINAL = new Set<RunView['status']>(['completed', 'cancelled']);
const ACTIVITY = new Set<RunView['status']>(['running', 'paused']);
export const QUERY_TIMEOUT_MS = 10_000;
const QUERY_CONCURRENCY = 8;
const INITIAL_QUERY_BATCH = 8;

async function queryRuns(
  entries: { id: string; ledger: Ledger }[],
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<Map<string, RunView | Error>> {
  const queried = new Map<string, RunView | Error>();
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(QUERY_CONCURRENCY, entries.length) }, async () => {
      for (;;) {
        const index = next++;
        if (index >= entries.length) return;
        const entry = entries[index];
        try {
          queried.set(
            entry.id,
            await getRunAsync(entry.ledger.archon_run_id, cwdOf(entry.ledger), {
              timeoutMs,
              signal,
            })
          );
        } catch (e) {
          queried.set(entry.id, e as Error);
        }
      }
    })
  );
  return queried;
}

/**
 * 带缓存的加载器（一个 board 进程一个）。首轮批查，之后只单查非终态或 ledger 已变化的 run；
 * completed/cancelled 在 ledger mtime 不变时不再查；failed 还需引擎 revision 不变。
 * 查询超过 SA_BOARD_QUERY_TIMEOUT_MS（默认 10s）即杀掉；
 * 查询失败沿用上一次的 run 并标 stale，从未查到过则为
 * unreadable 行。signal 中止时杀掉在途查询（board 退出时用）。
 */
export interface LoaderOptions {
  mode?: 'full' | 'live';
  target?: string;
}

function readStateDbSnapshot(sa: string) {
  const path = join(sa, 'state.db');
  if (!existsSync(path)) return null;
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    // prettier-ignore
    const runs = db.query<{ run_id: string; archon_run_id: string; ledger_json: string; source_mtime: number }, []>('SELECT run_id, archon_run_id, ledger_json, source_mtime FROM runs').all();
    // prettier-ignore
    const unreadable = db.query<{ run_id: string; error: string }, []>("SELECT run_id, error FROM unreadable_ledgers WHERE error != ''").all();
    return {
      runs: new Map(runs.map(r => [r.run_id, r])),
      unreadable: new Map(unreadable.map(r => [r.run_id, r.error])),
    };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

// prettier-ignore
export function createLoader(signal?: AbortSignal, ownerOf?: (l: Ledger) => ReturnType<Coordination['owner']>, probe: (who: Identity) => Presence = who => presence(who, home().sa), revisionsOf: (ids: string[]) => Map<string, string> | null = reportRunRevisions, ledgerReader: (id: string) => Ledger | string = readLedger, statusesOf: () => Map<string, RunView['status']> | null = runStatuses, onProfile?: (timings: Record<string, number>) => void, options?: LoaderOptions): (limit: number) => Promise<Snapshot> {
  const env = process.env.SA_BOARD_QUERY_TIMEOUT_MS;
  const timeoutMs = env === undefined ? QUERY_TIMEOUT_MS : Number(env);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new Error(`SA_BOARD_QUERY_TIMEOUT_MS must be a positive number of ms, got ${env ?? ''}`);
  const cache = new Map<string, { run: RunView; mtimeMs: number; revision?: string }>();
  const rowCache = new Map<string, BoardRow>();
  const ledgerCache = new Map<string, Ledger>();
  const ledgerReadCache = new Map<string, { mtimeMs: number; value: Ledger | string }>();
  const gateKeyCache = new Map<string, { dirMtime: number; value: string }>();
  const coordCache = new Map<string, { scope?: ReturnType<typeof runScope>; value: Omit<NonNullable<BoardRow['coordination']>, 'pending'> }>();
  const roles = new Map<string, Map<string, Role> | undefined>();
  let coordMessagesCache: { stamp: number; value: Message[] } | undefined;
  let ledgerListCache: { stamp: number; ids: { id: string; mtimeMs: number }[] } | undefined;
  let summaryCache: { ids: string; key: string; value: Record<string, unknown> } | undefined;
  let slowCache: { ids: string; key: string; reflection?: Snapshot['reflection']; eta: Record<string, Estimate> } | undefined;
  let usageCache: { mtimeMs: number; value: UsageCache } | undefined;
  const presenceCache = new Map<string, { at: number; value: Presence }>();
  let first = true;
  return async limit => {
    const profile = onProfile !== undefined || process.env.SA_BOARD_PROFILE === '1';
    const timings: Record<string, number> = {};
    let checkpoint = performance.now();
    const mark = (stage: string): void => {
      const next = performance.now();
      timings[stage] = Math.round((next - checkpoint) * 10) / 10;
      checkpoint = next;
    };
    const now = Date.now();
    let asks: Snapshot['asks'];
    try { asks = JSON.parse(readFileSync(join(home().sa, 'asks.json'), 'utf8')) as Snapshot['asks']; } catch { /* Missing asks is not proof of a decision. */ }
    const names = ledgerIds();
    const stateSnap = options?.mode === 'live' && !process.env.SA_ARCHON_BIN && ledgerReader === readLedger ? readStateDbSnapshot(home().sa) : null;
    const statuses = statusesOf();
    const liveFast = Boolean(stateSnap && statuses);
    let ids: { id: string; mtimeMs: number }[];
    let initialLedgers: Map<string, Ledger | string>;
    let visibleIds: { id: string; mtimeMs: number }[];
    let terminal = 0;
    if (liveFast && stateSnap && statuses) {
      const pendingAskIds = new Set(Object.entries(asks ?? {}).flatMap(([key, ask]) => ['pending', 'unknown'].includes(ask.status) && !key.startsWith('coord:') ? [/^([^:]+):/.exec(key)?.[1]].filter((v): v is string => !!v) : []));
      const needRow = (id: string, status: RunView['status'] | undefined): boolean => status === undefined || ACTIVITY.has(status) || pendingAskIds.has(id) || options?.target === id;
      ids = [];
      initialLedgers = new Map();
      for (const id of names) {
        const mtimeMs = statSync(ledgerPath(id), { throwIfNoEntry: false })?.mtimeMs ?? 0, dbRow = stateSnap.runs.get(id);
        let value: Ledger | string | undefined;
        if (dbRow && !stateSnap.unreadable.has(id) && dbRow.source_mtime === mtimeMs) {
          if (!needRow(id, statuses.get(dbRow.archon_run_id))) continue;
          try { value = validateLedger(JSON.parse(dbRow.ledger_json) as unknown); } catch (e) { value = tail((e as Error).message, 200); }
        } else {
          const disk = readLedger(id);
          if (typeof disk === 'string' || needRow(id, statuses.get(disk.archon_run_id))) value = disk;
        }
        if (value !== undefined) { ids.push({ id, mtimeMs }); initialLedgers.set(id, value); }
      }
      visibleIds = ids;
      mark('ledgers');
      mark('statuses');
    } else {
      const ledgerStamp = statSync(join(home().sa, 'runs'), { throwIfNoEntry: false })?.mtimeMs ?? 0;
      // 小目录完整核验；大目录以原子 ledger 写入会更新的目录 mtime 作失效信号。
      ids = names.length > 200 && ledgerReader === readLedger && ledgerListCache?.stamp === ledgerStamp ? ledgerListCache.ids : names.map(id => ({ id, mtimeMs: statSync(ledgerPath(id), { throwIfNoEntry: false })?.mtimeMs ?? 0 })).sort((a, b) => b.mtimeMs - a.mtimeMs); ledgerListCache = { stamp: ledgerStamp, ids };
      // prettier-ignore
      initialLedgers = new Map(ids.map(({ id, mtimeMs }) => { const saved = ledgerReadCache.get(id), value = saved?.mtimeMs === mtimeMs ? saved.value : ledgerReader(id); ledgerReadCache.set(id, { mtimeMs, value }); return [id, value] as const; }));
      mark('ledgers');
      const today = engineDay(now);
      visibleIds = statuses ? ids.filter(({ id }) => {
        const ledger = initialLedgers.get(id);
        if (typeof ledger === 'string' || !ledger) return true;
        const status = statuses.get(ledger.archon_run_id) ?? cache.get(id)?.run.status;
        return !status || !FINAL.has(status) || engineDay(clock(ledger.started_at)) >= today || terminal++ < limit;
      }) : ids;
      mark('statuses');
    }
    const visible = new Set(visibleIds.map(({ id }) => id));
    const archonIds = liveFast ? [] : [...initialLedgers.entries()].flatMap(([id, l]) => !visible.has(id) || typeof l === 'string' || FINAL.has(cache.get(id)?.run.status ?? 'pending') ? [] : [l.archon_run_id]);
    let revisions: Map<string, string> | null = null;
    if (!liveFast) try { revisions = revisionsOf(archonIds); } catch { /* Revision cache unavailable: keep mutable runs live. */ }
    mark('revisions');
    // prettier-ignore
    const reusable = new Map(ids.flatMap(({ id, mtimeMs }) => { const hit = cache.get(id), archonId = ledgerCache.get(id)?.archon_run_id, revision = archonId ? revisions?.get(archonId) : undefined; return hit?.mtimeMs === mtimeMs && (FINAL.has(hit.run.status) || (!!hit.revision && hit.revision === revision)) ? [[id, hit] as const] : []; }));
    // A mutable run may rewrite its ledger while preserving mtime, so only reusable rows keep the saved parse.
    const ledgers = new Map(visibleIds.map(({ id }) => { const hit = cache.get(id); return [id, reusable.has(id) || !hit || FINAL.has(hit.run.status) ? (initialLedgers.get(id) ?? ledgerReader(id)) : ledgerReader(id)] as const; }));
    const scopes = new Map<string, ReturnType<typeof runScope>>();
    const owners = new Map<string, Omit<NonNullable<BoardRow['coordination']>, 'pending'>>();
    const validLedgers = [...ledgers.values()].filter((l): l is Ledger => typeof l !== 'string');
    const coordinator = new Coordination({ runs: id => id ? validLedgers.filter(l => l.run_id === id) : validLedgers, presence: who => {
      const key = JSON.stringify([who.host ?? null, who.pid, who.pid_start ?? null]);
      const hit = presenceCache.get(key);
      if (hit && now - hit.at < 10_000) return hit.value;
      const value = probe(who);
      presenceCache.set(key, { at: now, value });
      return value;
    } });
    const findOwner = ownerOf ?? (l => coordinator.owner(runScope(l)));
    for (const [id, l] of ledgers) {
      if (typeof l === 'string') continue;
      const saved = coordCache.get(id);
      if (reusable.has(id) && saved) {
        if (saved.scope) scopes.set(id, saved.scope);
        owners.set(id, saved.value);
        continue;
      }
      try {
        const scope = runScope(l),
          view = findOwner(l);
        scopes.set(l.run_id, scope);
        owners.set(l.run_id, { owner: view.owner, presence: view.presence });
      } catch (e) {
        owners.set(l.run_id, {
          owner: null,
          presence: { state: 'unknown' },
          error: (e as Error).message,
        });
      }
    }
    mark('owners_presence');
    let queried = new Map<string, RunView | Error>();
    const queryEntries = ids.flatMap(({ id }) => { const ledger = visible.has(id) ? ledgers.get(id) : initialLedgers.get(id); return reusable.has(id) || typeof ledger === 'string' || !ledger || (liveFast && !statuses?.has(ledger.archon_run_id)) ? [] : [{ id, ledger }]; });
    for (const { id } of queryEntries) gateKeyCache.delete(id);
    const firstLedger = [...initialLedgers.values()].find((l): l is Ledger => typeof l !== 'string');
    if (queryEntries.length && firstLedger) {
      if (first || !process.env.SA_ARCHON_BIN) {
        try {
          // Event-bearing run projections dominate cold-start memory; release each small batch
          // before asking Archon for the next one. Test CLI stubs remain a single invocation.
          const size = process.env.SA_ARCHON_BIN ? queryEntries.length : INITIAL_QUERY_BATCH;
          for (let offset = 0; offset < queryEntries.length; offset += size) {
            const entries = queryEntries.slice(offset, offset + size);
            const batch = await getRunsAsync(entries.map(entry => entry.ledger.archon_run_id), cwdOf(firstLedger), { timeoutMs, signal });
            for (const { id, ledger } of entries) {
              queried.set(
                id,
                batch.get(ledger.archon_run_id) ?? new RunQueryError('not_found', ledger.archon_run_id)
              );
            }
          }
        } catch {
          queried = await queryRuns(queryEntries, timeoutMs, signal);
        }
      } else {
        queried = await queryRuns(queryEntries, timeoutMs, signal);
      }
    }
    mark('query_runs');
    first = false;
    for (const { id, mtimeMs } of ids) {
      if (visible.has(id) || reusable.has(id)) continue;
      const ledger = initialLedgers.get(id), run = queried.get(id);
      if (typeof ledger !== 'string' && ledger && run && !(run instanceof Error)) {
        // prettier-ignore
        const compact = { id: run.id, status: run.status, output_root: run.output_root, started_at: run.started_at, completed_at: run.completed_at, last_activity_at: run.last_activity_at, metadata: run.metadata, nodes: run.nodes } as RunView;
        cache.set(id, { run: compact, mtimeMs });
        ledgerCache.set(id, ledger);
      }
    }
    terminal = 0;
    const results = visibleIds.map(({ id, mtimeMs }) => {
      const l = ledgers.get(id);
      if (l === undefined) throw new Error(`ledger ${id}: missing from snapshot`);
      if (typeof l === 'string') return { row: unreadableRow(id, l) };
      const hit = cache.get(id);
      if (reusable.has(id) && hit)
        return { l, run: hit.run, stale: false };
      try {
        const run = queried.get(id);
        if (run instanceof Error) throw run;
        if (!run) throw new RunQueryError('not_found', l.archon_run_id);
        cache.set(id, { run, mtimeMs, revision: revisions?.get(l.archon_run_id) });
        ledgerCache.set(id, l);
        const value = owners.get(id);
        if (!value) throw new Error(`coordination ${id}: missing projection`);
        coordCache.set(id, { scope: scopes.get(id), value });
        return { l, run, stale: false };
      } catch (e) {
        const err = e as Error;
        return hit ? { l, run: hit.run, stale: true, err } : { l, err };
      }
    }).filter(r => statuses !== null || !r.run || !FINAL.has(r.run.status) || terminal++ < limit);
    const stamp = statSync(join(home().sa, 'coord', 'inbox'), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    const coordMessages = coordMessagesCache?.stamp === stamp ? coordMessagesCache.value : coordinator.messages(); coordMessagesCache = { stamp, value: coordMessages };
    const pending = new Map<string, number>();
    for (const message of coordMessages)
      if (
        !message.type &&
        ['queued', 'surfaced', 'accepted', 'escalated'].includes(message.state)
      ) {
        const key = `${message.scope.kind}:${message.scope.id}`;
        pending.set(key, (pending.get(key) ?? 0) + 1);
      }
    const rows: BoardRow[] = [];
    const bad: string[] = [];
    for (const r of results) {
      if (r.row) {
        rows.push(r.row);
        bad.push(`${r.row.run_id}: ${r.row.error ?? ''}`);
        continue;
      }
      const { l } = r;
      if (!r.run) {
        rows.push(
          unreadableRow(l.run_id, tail(r.err.message, 200), l, r.err instanceof RunQueryError)
        );
        continue;
      }
      if (!roles.has(l.run_id)) roles.set(l.run_id, workflowRoles(l));
      const scope = scopes.get(l.run_id);
      let pendingCount = 0;
      if (scope)
        pendingCount =
          (pending.get(`run:${scope.id}`) ?? 0) + (pending.get(`repo:${scope.repo}`) ?? 0);
      const saved = reusable.has(l.run_id) ? rowCache.get(l.run_id) : undefined;
      if (saved) {
        let row = saved.coordination && saved.coordination.pending !== pendingCount
          ? { ...saved, coordination: { ...saved.coordination, pending: pendingCount } }
          : saved;
        if (row.span?.ended_ms === null) row = { ...row, elapsed_s: elapsedAt(row, now) };
        if (row.activeNodes?.length) {
          const nodeRoles = roles.get(l.run_id),
            progress = nodeProgress(
              r.run,
              planOf(l),
              now,
              nodeRoles
                ? new Set(
                    [...nodeRoles].flatMap(([id, role]) => (role === 'coder' ? [id] : []))
                  )
                : undefined
            );
          row = {
            ...row,
            activeNodes: row.activeNodes.map(node => ({
              ...node,
              ...(progress[node.id] ? { progress: progress[node.id] } : {}),
            })),
          };
        }
        rowCache.set(l.run_id, row);
        rows.push(row);
        continue;
      }
      const row = safeRowOf(
          l,
          r.run,
          {
            now,
            stale: r.stale,
            roles: roles.get(l.run_id),
            pending: pendingCount,
            coordination: owners.get(l.run_id),
          },
          bad
        );
      rows.push(row);
      if (!r.stale && row.state !== 'unreadable')
        rowCache.set(l.run_id, row);
    }
    mark('rows');
    // prettier-ignore
    const activity = loadActivity(now, signal, results.flatMap(r => 'l' in r && r.run && ACTIVITY.has(r.run.status) ? [{ run_id: r.l.run_id, cwd: r.l.repo, controller: owners.get(r.l.run_id)?.owner ?? null }] : []));
    const ledgerBad = ids.flatMap(({ id }) => { const error = initialLedgers.get(id); return typeof error === 'string' ? [`${id}: ${error}`] : []; });
    let s: Record<string, unknown>;
    let reflection: Snapshot['reflection'];
    let eta: Record<string, Estimate>;
    if (liveFast) {
      s = { runs: names.length, unreadable: [...new Set([...ledgerBad, ...bad])] };
      mark('summarize');
      eta = readEta();
      mark('memory');
    } else {
      const fullPairs = ids.flatMap(({ id }) => {
        const ledger = ledgers.get(id) ?? initialLedgers.get(id);
        if (typeof ledger === 'string' || !ledger) return [];
        return [{ ledger, run: cache.get(id)?.run ?? queried.get(id) ?? new RunQueryError('not_found', ledger.archon_run_id) }];
      });
      const pairIds = fullPairs.map(pair => pair.ledger.run_id).join('\0');
      const gateKey = fullPairs.flatMap(({ ledger, run }) => {
        if (run instanceof Error) return [];
        try {
          const art = artifactsOf(run), dirMtime = statSync(art, { throwIfNoEntry: false })?.mtimeMs ?? 0, cached = gateKeyCache.get(ledger.run_id);
          if (cached?.dirMtime === dirMtime) return [cached.value];
          const value = evidenceGates(ledger, art).map(file => `${ledger.run_id}:${file}:${String(statSync(join(art, file), { throwIfNoEntry: false })?.mtimeMs ?? 0)}`).join(',');
          gateKeyCache.set(ledger.run_id, { dirMtime, value });
          return [value];
        } catch {
          const value = `${ledger.run_id}:gate_unreadable`;
          gateKeyCache.set(ledger.run_id, { dirMtime: 0, value });
          return [value];
        }
      });
      const summaryKey = [...ids.map(({ id, mtimeMs }) => `${id}:${String(mtimeMs)}`), ...gateKey, `closures:${String(statSync(join(home().sa, 'debt', 'closures.jsonl'), { throwIfNoEntry: false })?.mtimeMs ?? 0)}`].join('\0');
      const activeRuns = results.some(r => 'run' in r && r.run && ACTIVITY.has(r.run.status));
      s = summaryCache?.ids === pairIds && summaryCache.key === summaryKey ? summaryCache.value : summarize(fullPairs);
      mark('summarize');
      // 读不出的 ledger 不进 summarize（没有可计的 ledger），但计入 runs 与 unreadable，口径与 report 的“单列不吞错”一致
      s.runs = ids.length;
      s.unreadable = [...new Set([...ledgerBad, ...bad, ...(s.unreadable as string[])])];
      summaryCache = { ids: pairIds, key: summaryKey, value: s };
      if (slowCache?.ids !== pairIds || (slowCache.key !== summaryKey && !activeRuns)) {
        let nextReflection: Snapshot['reflection'];
        try { nextReflection = memoryData(now).reflection; } catch { /* Missing memory remains unknown. */ }
        slowCache = { ids: pairIds, key: summaryKey, reflection: nextReflection, eta: readEta() };
      }
      reflection = slowCache.reflection;
      eta = slowCache.eta;
      mark('memory');
    }
    rows.sort((a, b) => b.started_at.localeCompare(a.started_at));
    const activityValue = await activity;
    mark('load_activity');
    const usageMtime = statSync(join(home().sa, 'usage', 'cache.json'), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    const usage = usageCache?.mtimeMs === usageMtime ? usageCache.value : readUsage();
    usageCache = { mtimeMs: usageMtime, value: usage };
    mark('usage');
    mark('eta');
    const value = {
      reflection,
      heavy_queue: readHeavyQueue(),
      heartbeat_ms: statSync(join(home().sa, 'supervise-tick.log'), { throwIfNoEntry: false })
        ?.mtimeMs,
      asks,
      coordMessages,
      summary: s,
      rows,
      at: new Date(now).toISOString(),
      activity: activityValue,
      usage,
      eta,
    };
    mark('other');
    if (profile) {
      onProfile?.(timings);
      if (process.env.SA_BOARD_PROFILE === '1')
        console.error(JSON.stringify({ type: 'board_profile', ...timings }));
    }
    return value;
  };
}

export function elapsedAt(r: Pick<BoardRow, 'span'>, now: number): number | null {
  if (!r.span) return null;
  return Math.max(0, Math.round(((r.span.ended_ms ?? now) - r.span.started_ms) / 1000));
}

/** 引擎时区的时刻：与 now 同一天 `HH:MM:SS`，否则 `MM-DD HH:MM`；不可解析为 `--:--:--`。 */
export function fmtClock(t: string | number, now: Date | number): string {
  const at = typeof t === 'string' ? clock(t) : t;
  if (!Number.isFinite(at)) return '--:--:--';
  const dateTime = engineDateTime(at);
  return dateTime.slice(0, 10) === engineDay(new Date(now))
    ? dateTime.slice(11)
    : dateTime.slice(5, 16);
}

/** 45s / 12m05s / 3h04m / 2d03h。 */
export function fmtElapsed(s: number | null): string {
  if (s === null) return '-';
  const p = (n: number): string => String(n).padStart(2, '0');
  if (s < 60) return `${String(s)}s`;
  if (s < 3600) return `${String(Math.floor(s / 60))}m${p(s % 60)}s`;
  if (s < 86400) return `${String(Math.floor(s / 3600))}h${p(Math.floor((s % 3600) / 60))}m`;
  return `${String(Math.floor(s / 86400))}d${p(Math.floor((s % 86400) / 3600))}h`;
}

/** ████░░ 4/6（width 格字符条，总数为 0 时全空）。 */
export function bar(done: number, total: number, width = 6): string {
  const full = total > 0 ? Math.round((Math.min(done, total) / total) * width) : 0;
  return `${'█'.repeat(full)}${'░'.repeat(width - full)} ${String(done)}/${String(total)}`;
}

export function snapshotOf(
  pairs: Pair[],
  now = Date.now(),
  options: { includeCoordination?: boolean } = {}
): Snapshot {
  const summary = summarize(pairs);
  const rows = pairs.map(p =>
    safeRowOf(
      p.ledger,
      p.run,
      { now, includeCoordination: options.includeCoordination },
      summary.unreadable as string[]
    )
  );
  return { at: new Date(now).toISOString(), summary, rows };
}

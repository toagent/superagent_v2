import {
  cwdOf,
  interventionCount,
  clock,
  ms,
  planOf,
  criticalPath,
  measurementOf,
  metricsOf,
  firstPassOf,
  runElapsedOf,
} from './ledger-metrics';
export {
  clock,
  ms,
  planOf,
  criticalPath,
  firstPassOf,
  measurementOf,
  metricsOf,
  runElapsedOf,
} from './ledger-metrics';
import { snapshotOf } from './board/data';
import { decisionsFromSnapshot } from './decisions';
// superagent report（F-22）：run 计数摘要 + 执行层用量台账。用量只来自 Archon 事件里的 spend/binding/timing，
// 未回执的用量记 unknown，从不当 0；不折算金额。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { confined } from './board/workflow';
import { basename, isAbsolute, join } from 'node:path';
import { archonJson, archonRunIds, getRun, tail, reportRuns } from './archon';
import { buildNodeSummaries } from '@archon/cli/commands/workflow';
import { home, loadTiers, WETAMP } from './config';
import { parseDateOrTimestamp, parseTimestampMs } from './date-arg';
import {
  type Ledger,
  type Pair,
  artifactsOf,
  evidenceJson,
  evidenceGates,
  decisionOf,
  intakeEvidence,
  reportSince,
} from './cli';
import { Intake, intakeRoot } from './intake';
import { type Plan } from './plan';
import { readJobs, type Job } from './jobs';
import { providerTiming, slowNodes, type AttemptTiming } from './provider-timing';
import {
  normalizeTokens,
  investmentOf,
  tokenTotals,
  tokenFees,
  sessionTokens,
  sessionKey,
  readUsage,
  type ReportTokens,
  type UsageSession,
} from './usage';
import type { SerializedNodeData } from '@archon/workflows/node-record-serialization';
import type { RunView } from './archon';
import { workflowSourceMetadataSchema } from '@archon/workflows/schemas/workflow-run';
import { authoredNodeId, publishProjection } from './land';
import { nodeEvidenceTag } from './cli-classify';
import { reasonOf } from './reasons';
import {
  capturedSourceRoots,
  DEFAULT_WORKFLOW_SOURCE_CONFIG,
} from '@archon/workflows/workflow-source';

/** Only project engine decisions; green commands and model reports are not coverage. */
export function requirementCoverage(l: Ledger, run: Parameters<typeof artifactsOf>[0]) {
  const art = artifactsOf(run);
  const gates = evidenceGates(l, art);
  return Object.fromEntries(
    (planOf(l)?.packages ?? []).map(p => {
      const gate = gates.filter(f => f.startsWith(`gate-${p.milestone ?? 'm1'}-r`)).at(-1);
      const value = gate
        ? evidenceJson(l, art, gate)
        : (evidenceJson(l, art, `settle-${p.id}.json`) ??
          evidenceJson(l, art, `verify-${p.id}.json`));
      return [p.id, decisionOf(value)?.requirements ?? { status: 'legacy', items: [] }];
    })
  );
}
export const retroCoverage = (pairs: Pair[]): { with_retro: number; terminal: number } => {
  const terminal = pairs.filter(
    ({ ledger, run }) =>
      !(run instanceof Error) &&
      (ledger.rejected !== undefined || ['completed', 'failed', 'cancelled'].includes(run.status))
  );
  return {
    with_retro: terminal.filter(({ ledger }) => !!ledger.retro).length,
    terminal: terminal.length,
  };
};
export interface Event {
  workflow_run_id?: string;
  created_at?: string;
  event_type: string;
  step_name?: string | null;
  data?: {
    node?: SerializedNodeData['node'];
    type?: SerializedNodeData['type'];
    invocation?: {
      id?: string;
      startedAt?: string;
      loopPath?: NonNullable<SerializedNodeData['invocation']>['loopPath'];
    };
    attempt?: { id?: string; startedAt?: string };
    binding?: {
      provider?: string;
      model?: { requested?: string; resolved?: { source: string; value?: string } };
      effort?: string;
    };
    timing?: { durationMs?: number; startedAt?: string };
    spend?: {
      tokens?: { source: string; value?: ReportTokens };
      costUsd?: NonNullable<SerializedNodeData['spend']>['costUsd'];
    };
    session_id?: string;
    provider?: string;
    provider_failure?: { class?: string };
    failure_kind?: string;
    cancel_reason?: string;
  };
}

/** Compact CLI projection; internal consumers keep the complete report contract. */
// prettier-ignore
export function reportSummary(report: Record<string, unknown>): Record<string, unknown> {
  const unknown_counts: Record<string, number> = {};
  const maps = new Set(['measurement', 'provider_timing', 'critical_path', 'requirements', 'by_run', 'by_milestone', 'by_role', 'by_attempt', 'by_request', 'current_tasks']);
  const count = (value: unknown, path: string, field = ''): void => {
    if (value === 'unknown') unknown_counts[path] = (unknown_counts[path] ?? 0) + 1;
    else if (Array.isArray(value)) value.forEach(v => { count(v, `${path}[]`); });
    else if (value && typeof value === 'object')
      for (const [key, v] of Object.entries(value)) count(v, path ? `${path}.${maps.has(field) ? '*' : key}` : key, key);
  };
  count(report, '');
  const usage = report.usage as Record<string, unknown>;
  const jobs = report.jobs as { unreadable: unknown[]; phase_coverage: unknown };
  const interventions = Object.fromEntries(Object.entries(report.interventions as Record<string, unknown>).filter(([k]) => k !== 'by_run'));
  const demands = report.demands as Record<string, unknown>;
  return {
    ...Object.fromEntries(Object.entries(report).filter(([, v]) => typeof v === 'number' || typeof v === 'string')),
    delivery: report.delivery, undelivered: report.undelivered,
    metrics: report.metrics, cancellations: report.cancellations, interventions,
    retro_coverage: report.retro_coverage,
    consolidation: report.consolidation, token_value: report.token_value,
    demands: { denominator: demands.denominator, completed: demands.completed, elapsed: demands.elapsed, unknown_runs: (demands.unknown_runs as unknown[]).length, by_request: demands.by_request, unattributed: demands.unattributed },
    usage: Object.fromEntries(['total', 'investment', 'supplemental', 'learning', 'window'].map(k => [k, usage[k]])),
    jobs: { phase_coverage: jobs.phase_coverage }, repo_missing: (report.repo_missing as unknown[]).length,
    ...(report.codegraph ? { codegraph: report.codegraph } : {}),
    ...(report.efficiency_telemetry ? { efficiency_telemetry: report.efficiency_telemetry } : {}),
    ...(report.full_usage ? { full_usage: Object.fromEntries(Object.entries(report.full_usage as Record<string, unknown>).filter(([k]) => ['label', 'status', 'at', 'since', 'coverage', 'total'].includes(k))) } : {}),
    unknown_counts,
    unreadable: { runs: (report.unreadable as unknown[]).length, usage: (usage.unreadable as unknown[]).length, jobs: jobs.unreadable.length },
    next_steps: ['superagent report --full --json: inspect details and unreadable evidence', 'For missing AI measurements, inspect provider event capture; n/a is excluded from unknown counts'],
  };
}
/** 一次 AI attempt；started 与终态按身份合并，未终结时 failure/成本保持 unknown。 */
export interface Call {
  run: string;
  milestone: string;
  role: 'code' | 'repair' | 'fix' | 'review';
  node: string;
  /** 同一节点的第几次调用：>1 即基础设施重试或 recover 后重跑 */
  attempt: number;
  model: string;
  effort: string | null;
  tokens: ReportTokens | null;
  raw: ReportTokens | null;
  provider: string | null;
  session: string | null;
  identity: string | null;
  failure: string | null;
  queue_ms: number | null;
  exec_ms: number | null;
}

const AI_NODE = /^(code|repair|fix|review)-(.+)$/;

/** 节点所属里程碑：code/repair-<pkg> 按 plan 快照的 milestone（缺省 m1）；fix/review-<m>-r<n> 取 <m>。 */
function milestoneOf(role: string, rest: string, plan: Plan | null): string {
  if (role === 'fix' || role === 'review')
    return rest.replace(/^resync-/, '').replace(/-r\d+$/, '');
  const p = plan?.packages.find(k => k.id === rest);
  return p ? (p.milestone ?? 'm1') : '?';
}

/** 实际模型：provider 回执的名字；只有请求名（Codex 不回执）记 `<请求名>(pinned)`；都没有记 unknown。 */
function modelOf(e: Event): string {
  const m = e.data?.binding?.model;
  if (m?.resolved?.source === 'provider' && m.resolved.value) return m.resolved.value;
  return m?.requested ? `${m.requested}(pinned)` : 'unknown';
}

const jobContextBytes = (j: Job): number | 'n/a' => {
  const recorded = (j.receipt as { context_bytes?: unknown } | undefined)?.context_bytes;
  if (typeof recorded === 'number' && Number.isFinite(recorded) && recorded >= 0) return recorded;
  if (!j.card) return 'n/a';
  const path = isAbsolute(j.card) ? j.card : j.cwd ? join(j.cwd, j.card) : j.card;
  try {
    const stat = statSync(path);
    return stat.isFile() ? stat.size : 'n/a';
  } catch {
    return 'n/a';
  }
};

/** No prompt, argv or session body; policy is the resolved execution owner receipt. */
export function jobReceipt(j: Job): Record<string, unknown> {
  const r = j.receipt;
  return {
    id: j.id,
    role: j.role ?? 'unknown',
    state: j.state,
    policy: j.execution ?? 'unknown',
    context_ref: j.card ?? 'unknown',
    phases: r ?? 'unknown',
    queue_ms: ms(r?.enqueued_at, r?.admitted_at) ?? 'unknown',
    prepare_ms: ms(r?.admitted_at, r?.spawned_at) ?? 'unknown',
    exec_ms: ms(r?.spawned_at, r?.settled_at) ?? 'unknown',
    context_bytes: jobContextBytes(j),
    first_token_ms: 'n/a',
    model_calls: 'n/a',
    tool_calls: 'n/a',
    provider_timing: 'n/a',
  };
}

export function callsOf(runId: string, events: Event[], plan: Plan | null): Call[] {
  const seen = new Map<string, number>();
  const attempts = new Map<string, Event>();
  for (const e of events) {
    if (
      !['node_started', 'node_completed', 'node_failed'].includes(e.event_type) ||
      !e.data?.attempt?.id
    )
      continue;
    const loopRound = e.data.invocation?.loopPath?.at(-1)?.iteration;
    const key = JSON.stringify([
      e.workflow_run_id ?? runId,
      e.step_name,
      e.data.invocation?.id,
      loopRound,
      e.data.attempt.id,
    ]);
    const prior = attempts.get(key);
    if (!prior || prior.event_type === 'node_started') attempts.set(key, e);
  }
  const out: Call[] = [];
  for (const e of attempts.values()) {
    const authored = authoredNodeId(e.step_name ?? '');
    if (authored.startsWith('review-loop-')) continue;
    const [rawNode, role, rest] = AI_NODE.exec(authored) ?? [];
    if (!rawNode || !role || !e.data?.attempt?.id) continue;
    // Native node kind owns classification; legacy receipts only expose model binding.
    if (e.data.node ? e.data.node.kind !== 'agent' : !e.data.binding?.model) continue;
    const lp = e.data.invocation?.loopPath;
    const loopRound = lp?.at(-1)?.iteration;
    const node =
      (role === 'fix' || role === 'review') &&
      typeof loopRound === 'number' &&
      Number.isInteger(loopRound) &&
      loopRound >= 1 &&
      !/-r\d+$/.test(rawNode)
        ? `${rawNode}-r${String(loopRound)}`
        : rawNode;
    const seenKey = lp && lp.length > 1 ? JSON.stringify([node, lp]) : node;
    const identity = e.data.invocation?.id
      ? JSON.stringify([e.workflow_run_id ?? runId, e.data.invocation.id, e.data.attempt.id])
      : null;
    const n = (seen.get(seenKey) ?? 0) + 1;
    seen.set(seenKey, n);
    const t = e.event_type === 'node_started' ? undefined : e.data.spend?.tokens;
    const fee = e.data.spend?.costUsd;
    const raw =
      t?.source === 'provider' && t.value
        ? { ...t.value, ...(fee?.source === 'provider' ? { cost: fee.value } : {}) }
        : null;
    out.push({
      run: runId,
      milestone: milestoneOf(role, rest, plan),
      role: role as Call['role'],
      node,
      attempt: n,
      model: modelOf(e),
      effort: e.data.binding?.effort ?? null,
      tokens: raw ? normalizeTokens(raw) : null,
      raw,
      provider: e.data.binding?.provider ?? e.data.provider ?? null,
      session: e.data.session_id ?? null,
      identity,
      failure:
        e.event_type === 'node_failed'
          ? (e.data.provider_failure?.class ?? e.data.failure_kind ?? 'unknown')
          : e.event_type === 'node_started'
            ? 'unknown'
            : null,
      queue_ms: ms(e.data.invocation?.startedAt, e.data.attempt.startedAt),
      exec_ms: e.event_type === 'node_started' ? null : (e.data.timing?.durationMs ?? null),
    });
  }
  return out;
}

/**
 * 一组调用的合计。tokens 各字段只加有回执的调用，一个都没有就是 'unknown'；coverage = 有回执调用/总调用，
 * <1 时合计是下界。infra_retries = attempt>1 的调用数；repair_rounds = 实际跑过的 repair/fix 节点数。
 */
export function rollup(calls: Call[]): Record<string, unknown> {
  const covered = calls.filter(c => c.tokens);
  const tokens = tokenTotals(covered.flatMap(c => (c.tokens ? [c.tokens] : [])));
  const tally = (xs: (string | null)[]): Record<string, number> => {
    const o: Record<string, number> = {};
    for (const x of xs) if (x) o[x] = (o[x] ?? 0) + 1;
    return o;
  };
  const sum = (xs: (number | null)[]): number | 'unknown' =>
    xs.some(x => x !== null) ? xs.reduce<number>((a, b) => a + (b ?? 0), 0) : 'unknown';
  return {
    calls: calls.length,
    coverage: `${String(covered.length)}/${String(calls.length)}`,
    ...tokens,
    raw: tokenTotals(covered.flatMap(c => (c.raw ? [c.raw] : []))),
    providers: tally(calls.map(c => c.provider ?? 'unknown')),
    identity_coverage: `${String(calls.filter(c => c.identity).length)}/${String(calls.length)}`,
    models: tally(calls.map(c => c.model)),
    efforts: tally(calls.map(c => c.effort)),
    failures: tally(calls.map(c => c.failure)),
    infra_retries: calls.filter(c => c.attempt > 1).length,
    repair_rounds: new Set(
      calls.filter(c => c.role === 'repair' || c.role === 'fix').map(c => `${c.run}/${c.node}`)
    ).size,
    queue_ms: sum(calls.map(c => c.queue_ms)),
    exec_ms: sum(calls.map(c => c.exec_ms)),
    phase_coverage: Object.fromEntries(
      ['queue_ms', 'exec_ms'].map(field => [
        field,
        `${String(calls.filter(c => c[field as 'queue_ms' | 'exec_ms'] !== null).length)}/${String(calls.length)}`,
      ])
    ),
  };
}

const group = (calls: Call[], key: (c: Call) => string): Record<string, unknown> => {
  const by = new Map<string, Call[]>();
  for (const c of calls) by.set(key(c), [...(by.get(key(c)) ?? []), c]);
  return Object.fromEntries(
    [...by].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, rollup(v)])
  );
};

// prettier-ignore
export function acceptedPackageTokens({ ledger, run }: Pair, calls: Call[], missing = false) {
  if (run instanceof Error) return [];
  const plan = planOf(ledger); if (!plan) return [];
  const art = artifactsOf(run), gates = evidenceGates(ledger, art);
  return plan.packages.flatMap(p => {
    const gate = gates.filter(f => f.startsWith(`gate-${p.milestone ?? 'm1'}-r`)).at(-1);
    const decision = decisionOf(gate ? evidenceJson(ledger, art, gate) : evidenceJson(ledger, art, `settle-${p.id}.json`) ?? evidenceJson(ledger, art, `verify-${p.id}.json`));
    if (!decision || !['advance', 'debt'].includes(decision.kind)) return [];
    const own = calls.filter(c => c.run === ledger.run_id && (c.node === `code-${p.id}` || c.node === `repair-${p.id}`));
    const weights = own.map(c => typeof c.tokens?.input === 'number' && typeof c.tokens.output === 'number' ? c.tokens.input - (c.tokens.cacheRead ?? 0) + c.tokens.output : null);
    const known = !missing && own.length > 0 && weights.every(v => v !== null);
    const tokens = known ? weights.reduce<number>((n, v) => n + v, 0) : 'unknown' as const;
    const model = own.at(0)?.model.replace(/\(pinned\)$/, '') ?? null;
    const main_node = known ? own[weights.indexOf(Math.max(...weights))]?.node ?? 'unknown' : 'unknown';
    return [{ p, repo: plan.repo, tokens, model, main_node }];
  });
}

// prettier-ignore
function tokenValue(pairs: Pair[], calls: Call[], missing: Record<string, number>): Record<string, unknown> {
  let priors: Record<string, { tokens?: { p50?: number; p90?: number } }> = {};
  try { priors = JSON.parse(readFileSync(join(home().sa, 'memory/priors.json'), 'utf8')) as typeof priors; } catch { /* Missing priors stay unknown. */ }
  const byRun = new Map<string, Call[]>();
  for (const call of calls) {
    const group = byRun.get(call.run);
    if (group) group.push(call);
    else byRun.set(call.run, [call]);
  }
  const packages = pairs.flatMap(pair => {
    const id = pair.ledger.run_id;
    return acceptedPackageTokens(pair, byRun.get(id) ?? [], Boolean(missing[id])).map(({ p, repo, tokens, model, main_node }) => {
      const matches = Object.entries(priors).filter(([key]) => { try { const [priorRepo, , size, risk, priorModel] = JSON.parse(key) as unknown[]; return priorRepo === repo && size === p.size && risk === p.risk && priorModel === model; } catch { return false; } });
      const [priorKey, prior] = matches.length === 1 ? matches[0] : ['unknown', undefined];
      const p50 = typeof prior?.tokens?.p50 === 'number' ? prior.tokens.p50 : 'unknown', p90 = typeof prior?.tokens?.p90 === 'number' ? prior.tokens.p90 : 'unknown';
      return { run_id: id, package: p.id, tokens, prior_key: priorKey, p50, p90,
        p50_ratio: typeof tokens === 'number' && typeof p50 === 'number' && p50 > 0 ? tokens / p50 : 'unknown',
        p90_ratio: typeof tokens === 'number' && typeof p90 === 'number' && p90 > 0 ? tokens / p90 : 'unknown', main_node };
    });
  });
  return { packages, anomalies: packages.filter(p => typeof p.tokens === 'number' && typeof p.p90 === 'number' && p.tokens > p.p90 * 2).map(p => ({ run_id: p.run_id, package: p.package, tokens: p.tokens, p90: p.p90, main_node: p.main_node })) };
}

function capturedGraph(run: RunView, workflow: string): Parameters<typeof criticalPath>[2] {
  const source = workflowSourceMetadataSchema.safeParse(
    (run.metadata as Record<string, unknown> | undefined)?.workflow_source
  );
  if (!source.success) return undefined;
  try {
    const project = capturedSourceRoots({
      ...source.data,
      config: source.data.source_config ?? DEFAULT_WORKFLOW_SOURCE_CONFIG,
    }).project;
    if (project)
      return (
        Bun.YAML.parse(
          readFileSync(join(project, '.archon/workflows', workflow, `${workflow}.yaml`), 'utf8')
        ) as { nodes?: Parameters<typeof criticalPath>[2] }
      ).nodes;
  } catch {
    /* Missing frozen graph stays unknown. */
  }
  return undefined;
}

const REASON_RECORDING_SINCE = Date.parse('2026-10-11T17:56:55.000Z');
const missingReason = (at?: string | null): 'legacy' | 'unrecorded' =>
  at != null && clock(at) < REASON_RECORDING_SINCE ? 'legacy' : 'unrecorded';

const cancelIntervention = (ledger: Ledger) =>
  ledger.intervention_events?.filter(e => e.action === 'cancel' && e.ok).at(-1);

export function replacedRuns(ledgers: Ledger[]): Set<string> {
  return new Set(
    ledgers.flatMap(l =>
      (l.adoptions ?? []).flatMap(a => (a.reason === 'plan_replacement' && a.to ? [a.from] : []))
    )
  );
}

export function reportFirstPassOf(
  pair: Pair & { run: (RunView & { events?: Event[] }) | Error },
  replaced: ReadonlySet<string>
) {
  const { ledger, run } = pair;
  if (run instanceof Error) return 'unknown';
  if (!['completed', 'failed', 'cancelled'].includes(run.status)) return 'active';
  if (
    replaced.has(run.id) ||
    (ledger.rejected === run.id &&
      ledger.intervention_events?.some(
        e => e.action === 'abandon' && e.ok && e.reason === 'superseded'
      ))
  )
    return 'superseded';
  if (run.status === 'cancelled') {
    const cancel = cancelIntervention(ledger);
    if (cancel?.reason === 'superseded' || cancel?.reason === 'replaced') return 'superseded';
    const nativeCancel = run.events?.filter(e => e.event_type === 'workflow_cancelled').at(-1);
    const operator = cancel
      ? cancel.origin !== 'engine'
      : !ledger.reason && !ledger.rejected && nativeCancel?.data?.cancel_reason === 'operator';
    if (operator) return 'operator';
  }
  return firstPassOf(pair);
}

export function cancellationStats(pairs: Pair[]): Record<string, number> {
  const reasons: Record<string, number> = {};
  for (const { ledger, run } of pairs) {
    if (run instanceof Error || run.status !== 'cancelled') continue;
    const reason =
      cancelIntervention(ledger)?.reason ??
      (ledger.reason === 'deadline'
        ? 'deadline'
        : ledger.rejected
          ? 'rejected'
          : missingReason(ledger.started_at));
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  return reasons;
}

// prettier-ignore
export function demandStats( pairs: Pair[], calls: Call[], sessions: UsageSession[] = [], jobs: Job[] = [], unreadable: Record<string, number> = {}, evidenceFor: typeof intakeEvidence = intakeEvidence ): Record<string, unknown> {
  jobs = jobs.map(j => {
    const inferred = sessions.filter(
      s => s.client === j.kind && s.owner?.kind === 'inferred' && s.owner.job_id === j.id
    );
    return {
      ...j,
      request_ref: j.request_ref ?? 'plan-external',
      session_id: j.session_id ?? (inferred.length === 1 ? inferred[0].id : null),
    };
  });
  const allocatedJobs = new Set<UsageSession>();
  const allocated = new Set<UsageSession>();
  const current_tasks = Object.fromEntries<unknown>([...new Set(pairs.map(p => p.ledger.repo))].map(repo => {
    try {
      const root = intakeRoot(home().sa, repo);
      if (!existsSync(join(root, 'state.json'))) return [repo, 'unknown'];
      const view = new Intake(root).backlog(repo, evidenceFor(repo));
      return [repo, { obligations: view.obligations, tasks: view.tasks.map(({ id, revision, requirements, completion, covered, reason, children }) => ({ id, revision, obligations: requirements.length, completion, covered, reason, children })) }];
    } catch { return [repo, 'unknown']; }
  }));
  const by = new Map<string, Pair[]>();
  const unknown: string[] = [];
  for (const pair of pairs) {
    const ref = planOf(pair.ledger)?.request_ref;
    if (typeof ref !== 'string' || !ref.trim() || ref === 'plan-external') {
      unknown.push(pair.ledger.run_id);
      continue;
    }
    by.set(ref, [...(by.get(ref) ?? []), pair]);
  }
  for (const ref of [...sessions.map(s => s.owner?.conflict ? undefined : s.owner?.request_ref), ...jobs.map(j => j.request_ref)])
    if (ref?.trim() && ref !== 'plan-external' && !by.has(ref)) by.set(ref, []);
  const sessionKeys = new Map<string, string>();
  const sessionId = (provider: string, id: string) => { const key = `${provider}:${id}`, cached = sessionKeys.get(key); if (cached !== undefined) return cached; const value = `${provider}:${sessionKey(id)}`; sessionKeys.set(key, value); return value; };
  const claims = new Map<string, Set<string>>();
  const claim = (provider: string, id: string, ref: string) => { const k = sessionId(provider, id); claims.set(k, (claims.get(k) ?? new Set()).add(ref)); };
  for (const [ref, attempts] of by) for (const c of calls)
    if (c.provider && c.session && attempts.some(p => p.ledger.run_id === c.run)) claim(c.provider, c.session, ref);
  const refsByRun = new Map<string, string>();
  for (const [ref, attempts] of by) for (const p of attempts) refsByRun.set(p.ledger.run_id, ref);
  const sessionIndex = new Map<string, UsageSession[]>();
  for (const s of sessions) {
    if (s.owner?.request_ref) claim(s.client, s.id, s.owner.request_ref);
    const ref = s.owner?.kind === 'run' && s.owner.run_id ? refsByRun.get(s.owner.run_id) : undefined;
    if (ref) claim(s.client, s.id, ref);
    for (const key of [s.owner?.request_ref && `ref:${s.owner.request_ref}`, s.owner?.run_id && `run:${s.owner.run_id}`, `session:${sessionId(s.client, s.id)}`]) {
      if (key) { const rows = sessionIndex.get(key) ?? []; rows.push(s); sessionIndex.set(key, rows); }
    }
  }
  for (const j of jobs) if (j.request_ref && j.session_id) claim(j.kind, j.session_id, j.request_ref);
  const conflicts = new Set(sessions.filter(s => s.owner?.conflict).map(s => sessionId(s.client, s.id)));
  const disputed = (provider: string, id: string) => (claims.get(sessionId(provider, id))?.size ?? 0) > 1 || conflicts.has(sessionId(provider, id));
  const demands = Object.fromEntries(
    [...by].map(([ref, attempts]) => {
      const completion = attempts.map(({ ledger, run }) =>
        run instanceof Error ? null : requirementCoverage(ledger, run)
      );
      const complete = completion.some(
        c => c && Object.keys(c).length > 0 && Object.values(c).every(v => v.status === 'verified')
      );
      const runIds = new Set(attempts.map(p => p.ledger.run_id));
      const own = calls.filter(c => runIds.has(c.run));
      const ownedSessions = new Set(own.flatMap(c => c.provider && c.session ? [sessionId(c.provider, c.session)] : []));
      const demandJobs = jobs.filter(j => j.request_ref === ref);
      const jobSessions = new Set(
        demandJobs.flatMap(j => j.session_id ? [sessionId(j.kind, j.session_id)] : [])
      );
      const candidates = [...new Set([`ref:${ref}`, ...[...runIds].map(id => `run:${id}`), ...[...ownedSessions, ...jobSessions].map(id => `session:${id}`)].flatMap(key => sessionIndex.get(key) ?? []))];
      const extra = candidates.filter(
        s => !disputed(s.client, s.id) && (s.owner?.kind === 'run' && (s.owner.request_ref === ref || (!!s.owner.run_id && runIds.has(s.owner.run_id))) || ownedSessions.has(sessionId(s.client, s.id)) || s.owner?.kind !== 'run' && jobSessions.has(sessionId(s.client, s.id)))
      );
      for (const s of extra) allocated.add(s);
      for (const s of extra)
        if (jobSessions.has(sessionId(s.client, s.id)) && s.owner?.kind !== 'run') allocatedJobs.add(s);
      const inferred = demandJobs.filter(j => j.session_id && !disputed(j.kind, j.session_id)).length;
      const attribution = { inferred, unknown: demandJobs.length - inferred };
      const trusted = own.filter(c => !c.provider || !c.session || !disputed(c.provider, c.session));
      const conflicting = [...claims].some(([k, refs]) => refs.has(ref) && (refs.size > 1 || conflicts.has(k)));
      // Job session ownership remains inferred; missing snapshots and engine overlap stay unknown.
      const missingJobs = demandJobs.filter(j => {
        const id = j.session_id;
        return !id || !extra.some(
          s => s.owner?.kind !== 'run' && sessionId(s.client, s.id) === sessionId(j.kind, id)
        );
      }).length;
      const missing = Number(conflicting) + missingJobs + candidates.filter(s => !allocatedJobs.has(s) && s.owner?.kind !== 'run' && (s.owner?.request_ref === ref || (!!s.owner?.run_id && runIds.has(s.owner.run_id))) && !jobs.some(j => j.request_ref === ref && j.id === s.owner?.job_id)).length + attempts.reduce((n, p) => n + Math.max(Number(p.run instanceof Error), unreadable[p.ledger.run_id] ?? 0), 0);
      const starts = attempts.map(p => clock(p.ledger.started_at));
      const ends = attempts.map(p =>
        p.run instanceof Error ? NaN : clock(p.run.completed_at ?? '')
      );
      const elapsed = [...starts, ...ends].every(Number.isFinite)
        ? Math.max(...ends) - Math.min(...starts)
        : NaN;
      return [ref, { attempts: attempts.map(({ ledger, run }) => ({ run: ledger.run_id, status: run instanceof Error ? 'unknown' : run.status, })), completion, complete: complete ? true : completion.length > 0 && completion.every(c => c && Object.values(c).some(v => v.status === 'unmet')) ? false : 'unknown', elapsed_ms: elapsed >= 0 ? elapsed : 'unknown', jobs: attribution, investment: { ...rollup(own), ...investmentOf(trusted, extra, missing) }, }, ];
    })
  );
  const durations = Object.values(demands)
    .map(d => d.elapsed_ms)
    .filter((n): n is number => typeof n === 'number')
    .sort((a, b) => a - b);
  const unownedJobs = jobs.filter(j => !j.request_ref?.trim() || j.request_ref === 'plan-external');
  const unownedSessions = sessions.filter(s => !allocated.has(s));
  const missingUnowned = unownedJobs.filter(j => { const id = j.session_id; return !id || !unownedSessions.some(s => s.client === j.kind && sessionId(s.client, s.id) === sessionId(j.kind, id)); }).length;
  return {
    current_tasks,
    unattributed: { ...rollup(calls.filter(c => !refsByRun.has(c.run))), ...investmentOf(calls.filter(c => !refsByRun.has(c.run)), unownedSessions, missingUnowned), jobs: unownedJobs.length, attribution: 'unknown' },
    denominator: by.size,
    completed: Object.values(demands).filter(d => d.complete === true).length,
    unknown_runs: unknown,
    by_request: demands,
    elapsed: {
      coverage: `${String(durations.length)}/${String(by.size)}`,
      p50_ms: durations[Math.ceil(durations.length * 0.5) - 1] ?? 'unknown',
      p90_ms: durations[Math.ceil(durations.length * 0.9) - 1] ?? 'unknown',
    },
  };
}
/** Delivery receipts are counted for completed runs; missing legacy evidence stays explicit. */
export function deliveryStats(pairs: Pair[]) {
  const counts: Record<string, number> = {};
  const undelivered: { run: string; repo: string; status: string; reason: string }[] = [];
  for (const { ledger: l, run } of pairs) {
    if (run instanceof Error || run.status !== 'completed') continue;
    const receipt = l.delivery_result;
    const published = publishProjection(l, run);
    const status = published?.status ?? receipt?.status ?? (l.delivery ? 'missing' : 'legacy');
    counts[status] = (counts[status] ?? 0) + 1;
    if (!['integrated', 'published'].includes(status))
      undelivered.push({
        run: l.run_id,
        repo: l.repo,
        status,
        reason:
          receipt && 'reason' in receipt
            ? receipt.reason.split(/\r?\n/)[0]
            : receipt
              ? 'delivery not integrated'
              : 'delivery receipt missing',
      });
  }
  return { delivery: counts, undelivered };
}

export function interventionStats(ls: Ledger[]): Record<string, unknown> {
  const by_run = Object.fromEntries(
    ls.map(l => [
      l.run_id,
      interventionCount(l) ?? (missingReason(l.started_at) === 'legacy' ? 'legacy' : 'unknown'),
    ])
  );
  const counts = Object.values(by_run)
    .filter((n): n is number => typeof n === 'number')
    .sort((a, b) => a - b);
  const n = counts.length;
  return {
    by_run,
    known: n,
    legacy: Object.values(by_run).filter(v => v === 'legacy').length,
    unknown: Object.values(by_run).filter(v => v === 'unknown').length,
    median: n ? (counts[Math.floor((n - 1) / 2)] + counts[Math.floor(n / 2)]) / 2 : 'unknown',
    max: counts.at(-1) ?? 'unknown',
    zero_share: n ? counts.filter(c => c === 0).length / n : 'unknown',
  };
}

export function consolidationMetrics(
  pairs: Pair[],
  titles: string[] | null,
  window: { since: string; until: string }
): Record<string, unknown> {
  const replaced = replacedRuns(pairs.map(p => p.ledger));
  const first = pairs.map(pair => reportFirstPassOf(pair, replaced));
  let engine_failures = 0;
  for (const { ledger, run } of pairs) {
    if (run instanceof Error) continue;
    const artifacts = artifactsOf(run);
    for (const node of run.nodes ?? []) {
      const authored = authoredNodeId(node.nodeId);
      if (
        node.state !== 'failed' ||
        (/^(code|repair|fix|review)-/.test(authored) && !authored.startsWith('review-loop-'))
      )
        continue;
      const evidence = evidenceJson(
        ledger,
        artifacts,
        `${nodeEvidenceTag(ledger, artifacts, node.nodeId)}.json`
      ) as {
        reason?: unknown;
        decision?: { reason?: unknown };
      } | null;
      const reason = decisionOf(evidence)?.reason ?? evidence?.reason;
      if (typeof reason === 'string' && reasonOf(reason)?.owner === 'engine') engine_failures++;
    }
  }
  const known = first.filter((value): value is boolean => typeof value === 'boolean');
  const fixes = titles?.filter(title => /fix|repair/i.test(title)).length ?? 0;
  return {
    window,
    fix_commit_share:
      titles === null
        ? 'unknown'
        : {
            matching: fixes,
            commits: titles.length,
            ratio: titles.length ? fixes / titles.length : 0,
          },
    first_pass_rate: {
      passed: known.filter(Boolean).length,
      known: known.length,
      unknown: first.filter(value => value === 'unknown').length,
      excluded: {
        operator: first.filter(value => value === 'operator').length,
        superseded: first.filter(value => value === 'superseded').length,
      },
      ratio: known.length ? known.filter(Boolean).length / known.length : 'unknown',
    },
    engine_failure_count: engine_failures,
  };
}

export interface ReviewWhitelistEvidence {
  id: string;
  paths: string[];
  reviews: number;
  productive_rounds: number;
  defects: number;
  request_ref?: string;
  started_at?: string;
}

/** Deterministic policy: report evidence and candidates; never mutate tiers.json. */
// prettier-ignore
export function reviewWhitelistStats(rules: string[], packages: ReviewWhitelistEvidence[]) {
  const rows = rules.map(rule => {
    const matched = packages.filter(p => p.paths.some(path => new Bun.Glob(rule).match(path)));
    const reviews = matched.reduce((n, p) => n + p.reviews, 0);
    const productive = matched.reduce((n, p) => n + p.productive_rounds, 0);
    return { rule, matched_packages: matched.length, reviews, productive_rounds: productive,
      yield: reviews ? productive / reviews : 0 };
  });
  const defects: Record<string, number> = {};
  for (const p of packages.filter(p => p.reviews === 0 && p.defects > 0))
    for (const path of new Set(p.paths.map(x => `${x.split('/').slice(0, 2).join('/')}/**`)))
      defects[path] = (defects[path] ?? 0) + p.defects;
  const suggestions = {
    remove: rows.filter(r => r.reviews >= 3 && r.productive_rounds === 0).map(r => r.rule),
    add: Object.entries(defects).filter(([, count]) => count >= 2).map(([path]) => path),
  };
  return { rules: rows, unreviewed_defects: defects, suggestions,
    summary: [`规则 ${String(rows.length)} 条；候选移除 ${String(suggestions.remove.length)} 条；候选加入 ${String(suggestions.add.length)} 条。`,
      ...suggestions.remove.map(x => `移除候选: ${x}`), ...suggestions.add.map(x => `加入候选: ${x}`)].slice(0, 20) };
}

// prettier-ignore
export function reviewWhitelistReport(ls: Ledger[], since = '') {
  const sinceMs = since ? parseTimestampMs(parseDateOrTimestamp(since, '--since')) : NaN;
  const inWindow = (at?: string): boolean => !since || parseTimestampMs(at) >= sinceMs;
  const failed = new Set((() => { try { const dir = join(home().sa, 'engine', 'promotions');
    const promotions = readdirSync(dir).filter(f => f.endsWith('.verify.json')).flatMap(f => { try {
      const r = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { at?: string; status?: string; failed_files?: string[] };
      return r.status === 'failed' && inWindow(r.at) ? r.failed_files ?? [] : [];
    } catch { return []; } });
    let inbox: string[] = [];
    try { inbox = readdirSync(join(home().sa, 'coord', 'inbox')).flatMap(f => { try {
      const m = JSON.parse(readFileSync(join(home().sa, 'coord', 'inbox', f), 'utf8')) as { at?: string; dedupe_key?: string };
      const key = m.dedupe_key ? JSON.parse(m.dedupe_key) as unknown : undefined;
      return inWindow(m.at) && Array.isArray(key) && key[0] === 'post-promotion-verify' && Array.isArray(key[2])
        ? key[2].filter((x): x is string => typeof x === 'string') : [];
    } catch { return []; } }); } catch { /* No coordination inbox yet. */ }
    return [...promotions, ...inbox]; } catch { return []; } })());
  const packages: ReviewWhitelistEvidence[] = [];
  for (const l of ls.filter(l => inWindow(l.started_at))) try {
    const run = getRun(l.archon_run_id, cwdOf(l)), plan = planOf(l), art = artifactsOf(run);
    if (!plan) continue;
    for (const p of plan.packages) {
      const paths = [`verify-${p.id}`, `settle-${p.id}`].flatMap(tag => {
        const out = evidenceJson(l, art, `${tag}.coder.json`) as { changed_files?: unknown } | undefined;
        return Array.isArray(out?.changed_files) ? out.changed_files.filter((x): x is string => typeof x === 'string') : [];
      });
      const milestone = p.milestone ?? 'm1';
      const nodes = run.nodes ?? [];
      const staticReviews = nodes.filter(
        n => n.state === 'completed' && new RegExp(`^review-${milestone}-r\\d+$`).test(authoredNodeId(n.nodeId))
      );
      const dynamicReviewed = !staticReviews.length && nodes.some(n => n.state === 'completed' && authoredNodeId(n.nodeId) === `review-${milestone}`);
      const reviewRounds = staticReviews.length
        ? staticReviews.map(n => Number(/-r(\d+)$/.exec(authoredNodeId(n.nodeId))?.[1] ?? 0))
        : dynamicReviewed
          ? evidenceGates(l, art)
              .map(f => Number(new RegExp(`^gate-${milestone}-r(\\d+)\\.json$`).exec(f)?.[1] ?? 0))
              .filter(r => r > 0 && evidenceJson(l, art, `gate-${milestone}-r${String(r)}.review.json`) != null)
          : [];
      const hasDynamicFix = nodes.some(x => x.state === 'completed' && authoredNodeId(x.nodeId) === `fix-${milestone}`);
      const productive = reviewRounds.filter(round => {
        const out = evidenceJson(l, art, `gate-${milestone}-r${String(round)}.review.json`) as { status?: unknown; findings?: { severity?: string }[] } | undefined;
        return out?.status === 'FAIL' && out.findings?.some(f => ['blocker', 'high'].includes(f.severity ?? '')) &&
          (staticReviews.length
            ? nodes.some(x => x.state === 'completed' && authoredNodeId(x.nodeId) === `fix-${milestone}-r${String(round + 1)}`)
            : hasDynamicFix && Boolean(evidenceJson(l, art, `gate-${milestone}-r${String(round + 1)}.json`) ?? evidenceJson(l, art, `diff-${milestone}-r${String(round + 1)}.json`)));
      }).length;
      const prefixes = new Set(paths.map(x => x.split('/').slice(0, 2).join('/')));
      packages.push({ id: `${l.run_id}/${p.id}`, paths, reviews: reviewRounds.length, productive_rounds: productive,
        request_ref: plan.request_ref, started_at: l.started_at,
        defects: reviewRounds.length ? 0 : [...failed].filter(f => [...prefixes].some(prefix => f === prefix || f.startsWith(prefix + '/'))).length });
    }
  } catch { /* Unreadable runs are omitted, never treated as clean evidence. */ }
  for (const p of packages.filter(p => !p.reviews && p.request_ref))
    p.defects += packages.some(q => q.request_ref === p.request_ref && parseTimestampMs(q.started_at) > parseTimestampMs(p.started_at) &&
      q.paths.some(path => p.paths.some(old => path === old || path.startsWith(old.split('/').slice(0, 2).join('/') + '/')))) ? 1 : 0;
  return reviewWhitelistStats(loadTiers().policy.risk_paths, packages);
}

function acceptToolchain(cmd: string) {
  if (/\bbun\s+(?:run\s+)?test\b/.test(cmd)) return 'bun-test';
  if (/\b(?:tsc|type-check)\b/.test(cmd)) return 'tsc';
  if (/\bmvnw?\b/.test(cmd)) return 'maven';
  if (/\bgo\s+test\b/.test(cmd)) return 'go-test';
  if (/\bpytest\b/.test(cmd)) return 'pytest';
  if (/\bcargo\b/.test(cmd)) return 'cargo';
  return 'other';
}

export function efficiencyTelemetry(
  pairs: Pair[],
  attempts: (AttemptTiming & { node: string })[],
  measurement: Record<string, unknown>
) {
  const edits = new Map<string, number[]>();
  const names = new Map<string, number>();
  for (const attempt of attempts) {
    const role = authoredNodeId(attempt.node).split('-')[0];
    if (['code', 'fix', 'repair'].includes(role) && typeof attempt.first_edit_ms === 'number') {
      if (!edits.has(role)) edits.set(role, []);
      edits.get(role)?.push(attempt.first_edit_ms);
    }
    for (const [name, count] of Object.entries(attempt.unrecognized_by_name ?? {}))
      names.set(name, (names.get(name) ?? 0) + count);
  }
  const tools = new Map<
    string,
    { repo: string; toolchain: string; runs: number; accept_cmds: number; times: number[] }
  >();
  const versions = new Map<
    string,
    {
      version: string;
      size: string;
      runs: number;
      completed: number;
      first_pass: number;
      times: number[];
    }
  >();
  const replaced = replacedRuns(pairs.map(p => p.ledger));
  for (const pair of pairs) {
    const { ledger, run } = pair;
    const plan = planOf(ledger);
    if (!plan) continue;
    const repo = basename(ledger.repo);
    const nodes = archonRunIds(ledger)
      .flatMap(id => {
        const row = measurement[`${ledger.run_id}/${id}`] as
          | ReturnType<typeof measurementOf>
          | undefined;
        return row?.nodes ?? [];
      })
      .filter(n => n.type === 'verify' || n.type === 'diff');
    const commands = plan.packages.flatMap(p => {
      const accept = p.accept as unknown;
      return Array.isArray(accept) ? accept.map(c => (c as { cmd: string }).cmd) : [];
    });
    const grouped = new Map<string, string[]>();
    for (const command of commands) {
      const toolchain = acceptToolchain(command);
      grouped.set(toolchain, [...(grouped.get(toolchain) ?? []), command]);
    }
    for (const [toolchain, cmds] of grouped) {
      const key = `${repo}/${toolchain}`;
      const bucket = tools.get(key) ?? {
        repo,
        toolchain,
        runs: 0,
        accept_cmds: 0,
        times: [] as number[],
      };
      bucket.runs++;
      bucket.accept_cmds += cmds.length;
      if (nodes.length && nodes.every(n => typeof n.cumulative_ms === 'number'))
        bucket.times.push(nodes.reduce((total, n) => total + Number(n.cumulative_ms), 0));
      tools.set(key, bucket);
    }
    const version = ledger.engine_commit?.slice(0, 8) ?? 'unknown';
    const elapsed = runElapsedOf(pair);
    const first = reportFirstPassOf(pair, replaced);
    for (const size of new Set(
      plan.packages.map(p => (p.risk === 'G0' && p.size === 'S' ? 'G0-S' : p.size))
    )) {
      const key = `${version}/${size}`;
      const bucket = versions.get(key) ?? {
        version,
        size,
        runs: 0,
        completed: 0,
        first_pass: 0,
        times: [] as number[],
      };
      bucket.runs++;
      bucket.completed += Number(!(run instanceof Error) && run.status === 'completed');
      bucket.first_pass += Number(first === true);
      if (elapsed !== null) bucket.times.push(elapsed);
      versions.set(key, bucket);
    }
  }
  const median = (values: number[]) => {
    values.sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    return values.length ? (values[mid] + values[values.length - mid - 1]) / 2 : 'unknown';
  };
  return {
    first_edit_by_role: Object.fromEntries(
      [...edits].map(([role, times]) => [
        role,
        {
          count: times.length,
          p50_ms: median(times),
          p90_ms: times[Math.ceil(times.length * 0.9) - 1],
        },
      ])
    ),
    unrecognized_action_top: [...names]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([name, count]) => ({ name, count })),
    by_repo_accept_toolchain: [...tools.values()].map(({ times, ...row }) => ({
      ...row,
      verify_diff_total_ms: times.reduce((sum, ms) => sum + ms, 0),
      verify_diff_median_ms: median(times),
    })),
    by_version_size: [...versions.values()].map(({ times, ...row }) => ({
      ...row,
      median_ms: median(times),
    })),
  };
}

/**
 * 全部登记 run：summarize 计数 + usage（总计、按 run / 里程碑 / 角色 / 第几次调用）。`--events` 的输出不带 nodes，
 * 所以当前代际 getRun 供 summarize，全部代际事件流供用量；事件查不到的代际记入 usage.unreadable，不吞错。
 */
// prettier-ignore
export function buildReport(
  ls: Ledger[],
  engine?: { commit: string; baselineDays: number },
  options: { humanDecisions?: boolean; snapshot?:ReturnType<typeof reportRuns>; since?: string } = {}
): Record<string, unknown> {
  const since = options.since !== undefined ? (options.since ? parseDateOrTimestamp(options.since, '--since') : '') : reportSince();
  const sinceMs = since ? parseTimestampMs(since) : NaN;
  const decisionLedgers = ls;
  const decisionBatch = process.env.SA_ARCHON_BIN ? null : options.snapshot ?? reportRuns(since, '9999-12-31T23:59:59.999Z',{history:options.humanDecisions});
  const batch = decisionBatch && since && options.humanDecisions ? new Map([...decisionBatch].filter(([,run])=>parseTimestampMs(run.started_at) >= sinceMs)) : decisionBatch;
  if (batch && since) ls = ls.filter(l => archonRunIds(l).some(id => batch.has(id)));
  const views = new Map<string, RunView & { events: Event[] }>();
  const view = (id: string, source = batch) => {
    const cached = views.get(id); if (cached) return cached;
    const run = source?.get(id);
    if (!run) throw new Error(`run ${id} outside report window or missing`);
    const result = { ...run, nodes: buildNodeSummaries(run.events) };
    views.set(id, result);
    return result;
  };
  const jobs = readJobs();
  const receipts = jobs.jobs.map(jobReceipt);
  const calls: Call[] = [];
  const unreadable: string[] = [];
  const missingGenerations: Record<string, number> = {};
  const paths: Record<string, unknown> = {};
  const timings: Record<string, unknown> = {};
  const measurement: Record<string, unknown> = {};
  const attempts: ReturnType<typeof providerTiming> = [];
  const repo_missing = ls.filter(l => !existsSync(l.repo)).map(l => l.run_id);
  const pairsOf = (ledgers: Ledger[], source: typeof batch): Pair[] => ledgers.map(l => {
    try {
      return { ledger: l, run: source ? view(l.archon_run_id, source) : getRun(l.archon_run_id, cwdOf(l)) };
    } catch (e) {
      return { ledger: l, run: e as Error };
    }
  });
  const pairs = pairsOf(ls, batch);
  const decisionPairs = options.humanDecisions && decisionBatch && since
    ? pairsOf(decisionLedgers.filter(l=>{
        const run=decisionBatch.get(l.archon_run_id);
        return !run || run.status==='paused';
      }), decisionBatch)
    : pairs;
  const pairRuns = new Map(
    pairs.map(({ ledger, run }) => [JSON.stringify([ledger.repo, ledger.archon_run_id]), run])
  );
  const evidenceFor = (repo: string) =>
    intakeEvidence(repo, (id, cwd) => {
      const key = JSON.stringify([cwd, id]);
      if (!pairRuns.has(key)) return batch ? view(id) : getRun(id, cwd);
      const run = pairRuns.get(key);
      if (run instanceof Error) throw run;
      if (!run) throw new Error(`run ${id} missing from report snapshot`);
      return run;
    });
  const measured = new Set<string>();
  const graphs = new Map<string, ReturnType<typeof capturedGraph>>();
  const graphFor = (run:RunView, workflow:string)=>{
    const key=JSON.stringify([workflow,(run.metadata as Record<string,unknown>|undefined)?.workflow_source]);
    if(!graphs.has(key)) graphs.set(key,capturedGraph(run,workflow));
    return graphs.get(key);
  };
  for (const l of ls) {
    const events: Event[] = [];
    const plan = planOf(l);
    const reportPlan = plan as {
      packages?: { accept?: { cmd: string }[] }[];
    } | null;
    const acceptCommands = reportPlan?.packages?.flatMap(p => p.accept?.map(c => c.cmd) ?? []) ?? [];
    for (const id of archonRunIds(l)) {
      try {
        const j = batch ? view(id) : archonJson(['workflow', 'get', id, '--verbose', '--events'], cwdOf(l));
        const rows = (j.events ?? []) as Event[];
        measured.add(id);
        const timing = providerTiming(id, rows, acceptCommands);
        timings[`${l.run_id}/${id}`] = timing;
        attempts.push(...timing);
        events.push(...rows.map(e => ({ ...e, workflow_run_id: e.workflow_run_id ?? id })));
        const graph = graphFor(j as RunView, l.workflow);
        paths[`${l.run_id}/${id}`] = criticalPath(j as unknown as RunView, rows, graph);
        measurement[`${l.run_id}/${id}`] = measurementOf(j as RunView, rows, plan, timing, graph, paths[`${l.run_id}/${id}`] as ReturnType<typeof criticalPath>);
      } catch (e) {
        timings[`${l.run_id}/${id}`] = 'unknown';
        paths[`${l.run_id}/${id}`] = { status: 'unknown', reason: 'unreadable_generation' };
        missingGenerations[l.run_id] = (missingGenerations[l.run_id] ?? 0) + 1;
        unreadable.push(`${l.run_id}/${id}: ${tail((e as Error).message, 200)}`);
      }
    }
    calls.push(...callsOf(l.run_id, events, plan));
  }
  for (const [id, run] of batch ?? []) if (!measured.has(id)) {
    const timing = providerTiming(id, run.events); timings[id] = timing; attempts.push(...timing);
    const graph = graphFor(run, run.workflow_name);
    paths[id] = criticalPath(run, run.events, graph);
    measurement[id] = measurementOf(run, run.events, null, timing, graph, paths[id] as ReturnType<typeof criticalPath>);
    calls.push(...callsOf(id, run.events, null));
  }
  const boardSnapshot = snapshotOf(pairs, Date.now(), { includeCoordination: false });
  const snapshot = {
    ...boardSnapshot,
    reflection: 'unknown' as const,
  };
  // ccusage snapshots are cumulative per session. Never add one to its engine turn receipts.
  const sessions = readUsage();
  const engineSessions = new Set(
    calls.flatMap(c => c.provider && c.session ? [`${c.provider}:${sessionKey(c.session)}`] : [])
  );
  const supplemental = sessions.sessions.filter(s => !engineSessions.has(`${s.client}:${s.id}`));
  // Per-attempt provider receipts are primary. Session snapshots have no turn watermark.
  const inputs = calls.flatMap(c => c.tokens ? [c.tokens] : []);
  const dedupKnown = calls.every(c => c.identity);
  const cancellations = cancellationStats(pairs);
  for (const [id, run] of batch ?? []) {
    if (run.status !== 'cancelled' || pairs.some(p => !(p.run instanceof Error) && p.run.id === id)) continue;
    let reason: string = missingReason(run.started_at);
    try {
      const receipt = JSON.parse(readFileSync(join(home().sa, 'cancellations', `${encodeURIComponent(id)}.json`), 'utf8')) as { reason?: string };
      if (typeof receipt.reason === 'string') reason = receipt.reason;
    } catch { /* No historical reason is inferred from provider errors or run titles. */ }
    cancellations[reason] = (cancellations[reason] ?? 0) + 1;
  }
  const learning = supplemental.filter(
    s =>
      s.owner?.kind === 'job' &&
      jobs.jobs.some(j => j.id === s.owner?.job_id && j.title.startsWith('memory-reflect:'))
  );
  const efficiency = efficiencyTelemetry(pairs, attempts, measurement);
  const report = {
    ...snapshot.summary,
    ...(options.humanDecisions
      ? {
          human_decisions: decisionsFromSnapshot(
            decisionPairs === pairs
              ? boardSnapshot
              : snapshotOf(decisionPairs, Date.now(), { includeCoordination: false })
          ),
        }
      : {}),
    ...deliveryStats(pairs),
    retro_coverage: retroCoverage(pairs),
    repo_missing,
    requirements: Object.fromEntries(
      pairs.map(({ ledger, run }) => [
        ledger.run_id,
        run instanceof Error ? 'unknown' : requirementCoverage(ledger, run),
      ])
    ),
    metrics: metricsOf(snapshot.rows, snapshot.summary, Date.now()),
    cancellations,
    interventions: interventionStats(ls),
    token_value: tokenValue(pairs, calls, missingGenerations),
    demands: { ...demandStats(pairs, calls, sessions.sessions.filter(s => !learning.includes(s)), jobs.jobs.filter(j => !j.title.startsWith('memory-reflect:')), missingGenerations, evidenceFor), shared_learning: investmentOf([], learning, jobs.jobs.filter(j => j.title.startsWith('memory-reflect:') && !learning.some(s => s.owner?.job_id === j.id)).length) },
    critical_path: paths,
    measurement,
    provider_timing: timings,
    ...(Object.keys(efficiency.first_edit_by_role).length > 0 || efficiency.unrecognized_action_top.length > 0 ||
      efficiency.by_repo_accept_toolchain.length > 0 ||
      efficiency.by_version_size.length > 0 ? { efficiency_telemetry: efficiency } : {}),
    codegraph: (() => {
      const ai = attempts.filter(a => a.codegraph_calls !== 'n/a');
      const known = ai.filter(
        (a): a is typeof a & { codegraph_calls: number; rg_glob_calls: number; post_graph_rereads: number } =>
          typeof a.codegraph_calls === 'number' &&
          typeof a.rg_glob_calls === 'number' &&
          typeof a.post_graph_rereads === 'number'
      );
      return {
        codegraph_calls: known.reduce((s, a) => s + a.codegraph_calls, 0),
        rg_glob_calls: known.reduce((s, a) => s + a.rg_glob_calls, 0),
        post_graph_rereads: known.reduce((s, a) => s + a.post_graph_rereads, 0),
        unrecognized_actions: ai.reduce(
          (s, a) => s + (typeof a.unrecognized_actions === 'number' ? a.unrecognized_actions : 0),
          0
        ),
        attempts_with_codegraph: known.filter(a => a.codegraph_calls > 0).length,
        measured_attempts: known.length,
        unknown_attempts: ai.length - known.length,
        coverage: `${String(known.length)}/${String(ai.length)}`,
      };
    })(),
    agent_ran_acceptance: attempts.reduce((sum, attempt) => sum + attempt.agent_ran_acceptance, 0),
    slow_nodes: slowNodes(attempts),
    jobs: {
      receipts,
      unreadable: jobs.bad,
      phase_coverage: Object.fromEntries(
        ['queue_ms', 'prepare_ms', 'exec_ms'].map(field => [
          field,
          `${String(receipts.filter(r => typeof r[field] === 'number').length)}/${String(receipts.length)}`,
        ])
      ),
    },
    usage: {
      // prettier-ignore
      investment: { ...tokenTotals(dedupKnown ? inputs : []), fees: dedupKnown ? tokenFees(inputs) : 'unknown', deduplication: dedupKnown ? 'covered' : 'unknown', source: 'provider_attempt_receipts', coverage: `${String(inputs.length)}/${String(calls.length)}`, completeness: unreadable.length || inputs.length !== calls.length ? 'partial' : 'complete' },
      // prettier-ignore
      supplemental: { status: sessions.status, investment: tokenTotals(supplemental.map(sessionTokens)),
        raw: tokenTotals(supplemental.map(s => ({ input: s.input, output: s.output, cacheRead: s.cacheRead, cacheWrite: s.cacheWrite }))),
        attribution: 'explicit run owner only; other sessions unknown', overlap_excluded: sessions.sessions.length - supplemental.length },
      // prettier-ignore
      learning: { ...tokenTotals(learning.map(sessionTokens)), fees: tokenFees(learning.map(sessionTokens)), policy: snapshot.reflection,
        basis: 'explicit memory-reflect job tag; period only; no per-demand allocation' },
      window: { scope: 'all_retained_events_for_recorded_generations', generated_at: snapshot.at },
      receipts: calls.map(c => Object.fromEntries(Object.entries(c).filter(([key]) => key !== 'session'))),
      total: rollup(calls),
      by_run: group(calls, c => c.run),
      by_milestone: group(calls, c => `${c.run}/${c.milestone}`),
      by_role: group(calls, c => c.role),
      by_attempt: group(calls, c => `attempt:${String(c.attempt)}`),
      unreadable,
    },
  };
  if (!engine) return report;
  const ancestry = new Map<string, boolean | 'unknown'>();
  const rows = pairs.map(pair => {
    const l = pair.ledger, run = pair.run, plan = planOf(l), ids = archonRunIds(l);
    const commit = l.engine_commit;
    if (commit && !ancestry.has(commit)) {
      const result = spawnSync('git', ['merge-base', '--is-ancestor', engine.commit, commit], { cwd: WETAMP, timeout: 5000 });
      ancestry.set(commit, result.status === 0 ? true : result.status === 1 ? false : 'unknown');
    }
    const timing = ids.flatMap(id => Array.isArray(timings[`${l.run_id}/${id}`]) ? timings[`${l.run_id}/${id}`] as ReturnType<typeof providerTiming> : []);
    const intervals = timing.flatMap(t =>
      typeof t.longest_silence_ms === 'number' && t.longest_silence_ms >= ENGINE_SILENCE_MS &&
      typeof t.longest_silence_closed_by === 'object' &&
      t.longest_silence_closed_by.type === 'warning' && t.longest_silence_closed_by.code === 'codex.will_retry'
      ? [{ start: clock(t.longest_silence_at), end: clock(t.longest_silence_at) + t.longest_silence_ms }] : []);
    const elapsed = runElapsedOf(pair) ?? 'unknown';
    const completeTiming = ids.every(id => Array.isArray(timings[`${l.run_id}/${id}`])) && timing.length > 0 && timing.every(t => t.longest_silence_ms !== 'unknown');
    const union: typeof intervals = [];
    for (const i of intervals.sort((a, b) => a.start - b.start)) {
      const last = union.at(-1);
      if (last && i.start <= last.end) last.end = Math.max(last.end, i.end); else union.push({ ...i });
    }
    const silence = completeTiming ? union.reduce((sum, i) => sum + i.end - i.start, 0) : 'unknown';
    const usage = report.usage.by_run[l.run_id] as Record<string, unknown> | undefined;
    const tokens = usage && !missingGenerations[l.run_id] && typeof usage.calls === 'number' && usage.calls > 0 &&
      usage.coverage === `${String(usage.calls)}/${String(usage.calls)}` &&
      usage.identity_coverage === usage.coverage &&
      typeof usage.input === 'number' && typeof usage.output === 'number' ? usage.input + usage.output : 'unknown';
    let diff: number | 'unknown' = 'unknown';
    try {
      const patches = new Map<string, string>();
      for (const id of ids) {
        const v = batch ? view(id) : id === l.archon_run_id && !(run instanceof Error) ? run : getRun(id, cwdOf(l));
        if (!v.output_root) throw new Error('missing_artifacts');
        const art = confined(l, artifactsOf(v));
        if (!art) throw new Error('missing_artifacts');
        const files = readdirSync(art).filter(f => /^diff-[^.]+\.json$/.test(f));
        if (!files.length) throw new Error('missing_diff');
        for (const file of files) {
          const meta = evidenceJson(l, art, file) as { delta?: string } | undefined;
          const path = meta?.delta && confined(l, meta.delta);
          if (!path) throw new Error('missing_delta');
          patches.set(file, path);
        }
      }
      let lines = 0;
      for (const patch of new Set(patches.values())) {
        const stat = spawnSync('git', ['apply', '--numstat', '--', patch], { encoding: 'utf8', timeout: 5000 });
        if (stat.status !== 0) throw new Error('numstat_failed');
        for (const line of stat.stdout.trim().split('\n').filter(Boolean)) {
          const [added, removed] = line.split('\t');
          if (!/^\d+$/.test(added) || !/^\d+$/.test(removed)) throw new Error('binary_diff');
          lines += Number(added) + Number(removed);
        }
      }
      diff = lines;
    } catch { /* Missing or binary deltas cannot be size matched. */ }
    return {
      id: l.run_id, repo: l.repo,
      risk: plan?.packages.map(p => p.risk).sort().at(-1) ?? 'unknown',
      started: clock(l.started_at), newer: commit ? ancestry.get(commit) ?? 'unknown' : 'unknown',
      status: run instanceof Error ? 'unknown' : run.status, elapsed,
      adjusted: typeof elapsed === 'number' && typeof silence === 'number' && silence <= elapsed ? elapsed - silence : 'unknown',
      tokens, first: firstPassOf(pair), diff, silence, disruptions: completeTiming ? intervals.length : 'unknown'
    } satisfies EngineRow;
  });
  return { engine_commit: engine.commit, baseline_days: engine.baselineDays, ...engineComparison(rows, engine.baselineDays) };
}

// Thresholds are the report --by-engine task card's decision policy, not runtime controls.
const ENGINE_MIN_COMPLETED = 15,
  ENGINE_IMPROVEMENT = 0.25,
  ENGINE_REGRESSION = 0.05,
  ENGINE_SILENCE_MS = 180_000;
type Measure = number | 'unknown';
export interface EngineRow {
  id: string;
  repo: string;
  risk: string;
  started: number;
  newer: boolean | 'unknown';
  status: string;
  elapsed: Measure;
  adjusted: Measure;
  tokens: Measure;
  first: boolean | 'unknown';
  diff: Measure;
  silence: Measure;
  disruptions: Measure;
}
const median = (values: Measure[]): Measure => {
  const xs = values
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  return xs.length
    ? (xs[Math.floor((xs.length - 1) / 2)] + xs[Math.floor(xs.length / 2)]) / 2
    : 'unknown';
};
export function engineComparison(rows: EngineRow[], baselineDays = 7) {
  const newer = rows.filter(r => r.newer === true),
    earliest = Math.min(...newer.map(r => r.started).filter(Number.isFinite));
  const older = rows.filter(
    r =>
      r.newer === false && r.started < earliest && r.started >= earliest - baselineDays * 86400000
  );
  const summary = (rs: EngineRow[]) => {
    const done = rs.filter(r => r.status === 'completed');
    const terminal = rs.filter(r => ['completed', 'failed', 'cancelled'].includes(r.status));
    const known = terminal.filter(r => r.first !== 'unknown');
    const sum = (field: 'silence' | 'disruptions' | 'tokens'): Measure =>
      rs.length && rs.every(r => typeof r[field] === 'number')
        ? rs.reduce((n, r) => n + Number(r[field]), 0)
        : 'unknown';
    return {
      runs: rs.length,
      completed: done.length,
      terminal: terminal.length,
      elapsed_ms: median(terminal.map(r => r.elapsed)),
      adjusted_ms: median(terminal.map(r => r.adjusted)),
      tokens:
        done.length && typeof sum('tokens') === 'number'
          ? Number(sum('tokens')) / done.length
          : ('unknown' as const),
      completion_rate: rs.length ? done.length / rs.length : ('unknown' as const),
      first_pass: known.length
        ? known.filter(r => r.first === true).length / known.length
        : ('unknown' as const),
      disruptions: sum('disruptions'),
      disruption_seconds:
        typeof sum('silence') === 'number' ? Number(sum('silence')) / 1000 : 'unknown',
      missing: Object.fromEntries(
        [
          'elapsed',
          'adjusted',
          'tokens',
          'first',
          'diff',
          'silence',
          'disruptions',
          'risk',
          'status',
        ].map(k => [k, rs.filter(r => r[k as keyof EngineRow] === 'unknown').length])
      ),
    };
  };
  const matched = (old: EngineRow[], fresh: EngineRow[]) => {
    const selected = new Map<string, EngineRow>(),
      chosen: EngineRow[] = [];
    for (const r of fresh.filter(r => r.status === 'completed')) {
      if (r.diff === 'unknown' || r.risk === 'unknown') continue;
      const size = r.diff;
      const distance = (o: EngineRow) => Math.abs(Math.log((Number(o.diff) + 1) / (size + 1)));
      const candidates = old
        .filter(
          o =>
            !selected.has(o.id) &&
            o.status === 'completed' &&
            o.repo === r.repo &&
            o.risk === r.risk &&
            typeof o.diff === 'number'
        )
        .sort((a, b) => distance(a) - distance(b) || a.id.localeCompare(b.id))
        .slice(0, 3);
      if (candidates.length) chosen.push(r);
      candidates.forEach(o => selected.set(o.id, o));
    }
    return {
      old: summary([...selected.values()]),
      new: summary(chosen),
      unmatched: fresh.filter(r => r.status === 'completed').length - chosen.length,
    };
  };
  const size_matched = matched(older, newer),
    a = summary(older),
    b = summary(newer);
  const comparable = (x: Measure, y: Measure) => typeof x === 'number' && typeof y === 'number';
  const regressed = (x: Measure, y: Measure, higher: boolean) =>
    comparable(x, y) &&
    (higher
      ? Number(y) < Number(x) * (1 - ENGINE_REGRESSION)
      : Number(y) > Number(x) * (1 + ENGINE_REGRESSION));
  const verdict =
    a.completed < ENGINE_MIN_COMPLETED || b.completed < ENGINE_MIN_COMPLETED
      ? 'insufficient_sample'
      : regressed(a.elapsed_ms, b.elapsed_ms, false) ||
          regressed(a.completion_rate, b.completion_rate, true) ||
          regressed(a.tokens, b.tokens, false) ||
          regressed(a.first_pass, b.first_pass, true)
        ? 'regressed'
        : a.terminal === a.runs &&
            b.terminal === b.runs &&
            !a.missing.elapsed &&
            !b.missing.elapsed &&
            !a.missing.first &&
            !b.missing.first &&
            Number(b.completion_rate) >= Number(a.completion_rate) &&
            comparable(a.elapsed_ms, b.elapsed_ms) &&
            Number(a.elapsed_ms) > 0 &&
            Number(b.elapsed_ms) <= Number(a.elapsed_ms) * (1 - ENGINE_IMPROVEMENT) &&
            comparable(a.first_pass, b.first_pass) &&
            Number(b.first_pass) >= Number(a.first_pass) &&
            comparable(a.tokens, b.tokens) &&
            Number(b.tokens) <= Number(a.tokens)
          ? 'improved'
          : 'unproven';
  const compact = (s: ReturnType<typeof summary>) => ({
    completed: s.completed,
    tokens: s.tokens,
    adjusted_ms: s.adjusted_ms,
    first_pass: s.first_pass,
  });
  return {
    groups: { old: summary(older), new: summary(newer) },
    size_matched,
    verdict,
    excluded: {
      unknown_engine_commit: rows.filter(r => r.newer === 'unknown').length,
      outside_baseline: rows.filter(r => r.newer === false).length - older.length,
      invalid_started_at: rows.filter(r => !Number.isFinite(r.started)).length,
    },
    strata: [...new Set([...older, ...newer].map(r => JSON.stringify([r.repo, r.risk])))].map(
      key => {
        const [repo, risk] = JSON.parse(key) as string[];
        const m = matched(
          older.filter(r => r.repo === repo && r.risk === risk),
          newer.filter(r => r.repo === repo && r.risk === risk)
        );
        return { repo, risk, unmatched: m.unmatched, old: compact(m.old), new: compact(m.new) };
      }
    ),
  };
}

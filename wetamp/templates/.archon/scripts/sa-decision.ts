import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { PolicyAttempt } from './policy-attempts';
import { failureClass, type FailureClass } from './failure-class';
import type {
  Accept,
  Completion,
  DeliveryDecision,
  RequirementContract,
} from '../../../src/contract';
import {
  classifyCoderReport,
  isScopeBlockReport,
  type Coder,
  type Finding,
  type Review,
} from './sa-check';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

const severities = (risk: string): string[] => {
  void risk;
  return ['blocker'];
};

/** 第 2 轮及以后的有效关闭：原 id、carry_over:true、status:closed 且附 evidence；同轮同 id 另有 open 条目则 open 胜出。 */
const closes = (r: Review, id: string): boolean =>
  r.findings.some(
    f => f.id === id && f.carry_over && f.status === 'closed' && f.evidence.trim() !== ''
  ) && !r.findings.some(f => f.id === id && f.status === 'open');

export interface Entry {
  id: string;
  severity: Finding['severity'];
  file: string;
  line: number;
  /** 首次出现的轮次（1 起）。 */
  round: number;
  evidence?: string;
  closed_round?: number;
  failure_class?: FailureClass;
  command?: string | null;
  repair_rounds?: number;
  debt_reason?: 'non_product' | 'repair_limit';
  /** 非阻塞期间仍可在重新分类为 product 后恢复阻塞。 */
  blocking_eligible?: true;
}
export interface Ledger {
  blocking: Entry[];
  debt: Entry[];
  closed: Entry[];
  review_rounds_used?: Record<string, number>;
}

/**
 * F-19/FC 累计台账，由评审与验证历史派生。全轮次仅 product 的 blocker 阻塞，其余记债。
 * 之后只有 closes() 成立的条目才关闭；缺失、改 id、carry_over:false 一律仍 open。不在台账里的 id 一律是新发现——
 * 自报 carry_over:true 也不扩大阻塞集合：只有 blocker 阻塞，其余记债；已在台账里的条目升为 blocker 时转为阻塞。
 */
export function ledgerOf(
  reviews: (Review | null)[],
  risk: string,
  options: {
    strict?: boolean;
    rechecks?: (Accept | null)[];
    initial?: Ledger;
    roundOffset?: number;
  } = {}
): Ledger {
  const sev = severities(risk);
  const open = new Map<string, Entry & { blocks: boolean; eligible: boolean }>();
  for (const entry of options.initial?.blocking ?? [])
    open.set(entry.id, { ...entry, blocks: true, eligible: true });
  for (const entry of options.initial?.debt ?? [])
    open.set(entry.id, {
      ...entry,
      blocks: false,
      eligible: entry.blocking_eligible === true,
    });
  const closed: Entry[] = [...(options.initial?.closed ?? [])];
  const roundOffset = options.roundOffset ?? 0;
  let base = open.size === 0 && closed.length === 0;
  reviews.forEach((r, i) => {
    for (const e of open.values()) if (e.blocks) e.repair_rounds = (e.repair_rounds ?? 0) + 1;
    const check = options.rechecks?.[i];
    // Commands are stable keys. Only validator or reviewer evidence may classify them.
    const checks: Finding[] = (check?.failed ?? []).map(command => {
      const reviewed = r?.findings.filter(f => f.command === command && f.status === 'open') ?? [];
      const classifications = reviewed.map(f =>
        failureClass(f.evidence.trim() ? f.failure_class : undefined)
      );
      const validated = check?.failures?.find(f => f.command === command);
      if (validated)
        classifications.push(
          failureClass(validated.evidence.trim() ? validated.failure_class : undefined)
        );
      return {
        id: `check:${sha(command).slice(0, 16)}`,
        severity: 'blocker',
        file: command,
        line: 0,
        status: 'open',
        carry_over: i > 0,
        command,
        // A non-product finding cannot hide a product or unclassified failure in the same command.
        failure_class: classifications.includes('unknown')
          ? 'unknown'
          : classifications.includes('product')
            ? 'product'
            : (classifications[0] ?? 'unknown'),
        evidence: validated?.evidence.length
          ? validated.evidence
          : reviewed.map(f => f.evidence).join('\n'),
      };
    });
    if (!r && !check) return;
    const current = r ?? { status: 'FAIL', findings: [], debt: [] };
    for (const [id, e] of open)
      if (
        closes(current, id) ||
        (e.command &&
          (check?.ok ||
            (check?.failed &&
              !check.failed.includes(e.command) &&
              check.workspace_clean !== false)))
      ) {
        open.delete(id);
        const { blocks: _, eligible: __, ...entry } = e;
        void _;
        void __;
        const ev = current.findings.find(f => f.id === id)?.evidence ?? '';
        closed.push({ ...entry, evidence: ev, closed_round: roundOffset + i + 1 });
      }
    for (const f of [...current.findings, ...checks]) {
      if (f.status !== 'open') continue;
      const known = open.get(f.id);
      const classification = failureClass(f.evidence.trim() ? f.failure_class : undefined);
      const nonProduct = ['test_env', 'fixture', 'baseline', 'test_data'].includes(classification);
      if (known) {
        known.eligible ||= f.severity === 'blocker';
        Object.assign(known, {
          failure_class: classification,
          evidence: f.evidence,
          blocks: !nonProduct && known.eligible,
          debt_reason: nonProduct ? 'non_product' : undefined,
        });
      } else
        open.set(f.id, {
          id: f.id,
          severity: f.severity,
          file: f.file,
          line: f.line,
          round: roundOffset + i + 1,
          evidence: f.evidence,
          failure_class: classification,
          command: f.command,
          repair_rounds: 0,
          ...(nonProduct ? { debt_reason: 'non_product' as const } : {}),
          blocks: !nonProduct && (base ? sev.includes(f.severity) : f.severity === 'blocker'),
          eligible: base ? sev.includes(f.severity) : f.severity === 'blocker',
        });
    }
    if (r) base = false;
  });
  const strip = (b: boolean): Entry[] =>
    [...open.values()]
      .filter(e => e.blocks === b)
      .map(({ blocks: _, eligible, blocking_eligible: __, ...e }) => {
        void _;
        void __;
        return !b && eligible ? { ...e, blocking_eligible: true } : e;
      });
  return {
    blocking: strip(true),
    debt: strip(false),
    closed,
    ...(options.initial?.review_rounds_used
      ? { review_rounds_used: options.initial.review_rounds_used }
      : {}),
  };
}

/** 评审债 = 末份评审员 debt[] ∪ 台账里 open 且不阻塞的条目（派生项始终并入，不信任评审员只登记部分）。 */
const debtOf = (reviews: (Review | null)[], l: Ledger): string[] => [
  ...new Set([
    ...(reviews.filter(r => r !== null).at(-1)?.debt ?? []),
    ...l.debt.map(
      e =>
        `${e.id} ${e.severity} ${e.file}:${String(e.line)}` +
        (e.debt_reason
          ? ` [${e.failure_class ?? 'product'} ${e.debt_reason}] ${e.evidence ?? ''}`
          : '')
    ),
  ]),
];

type Verdict = 'pass' | 'fix' | 'escalate';
type DecisionCandidate = Pick<DeliveryDecision, 'kind' | 'reason'>;
interface DecisionFacts {
  candidate: DecisionCandidate;
  verified: boolean;
  unchanged: boolean;
}
const CONVERGENCE_REASONS = new Set([
  'acceptance_failed',
  'review_failed',
  'review_inconsistent',
  'no_change',
]);
const DECISION_RULES: {
  when: (facts: DecisionFacts) => boolean;
  decide: (facts: DecisionFacts) => DecisionCandidate;
}[] = [
  {
    when: facts => facts.verified && CONVERGENCE_REASONS.has(facts.candidate.reason ?? ''),
    decide: () => ({ kind: 'advance', reason: null }),
  },
  {
    when: facts =>
      facts.unchanged &&
      ['repair', 'block'].includes(facts.candidate.kind) &&
      CONVERGENCE_REASONS.has(facts.candidate.reason ?? ''),
    decide: () => ({ kind: 'block', reason: 'no_change' }),
  },
  { when: () => true, decide: facts => facts.candidate },
];

/** Ordered convergence policy: verified delivery wins; unchanged real failures stop repair. */
function convergenceDecision(facts: DecisionFacts): DecisionCandidate {
  const rule = DECISION_RULES.find(candidate => candidate.when(facts));
  return rule ? rule.decide(facts) : facts.candidate;
}

function rotatingFailures(rechecks: (Accept | null)[], reviews: (Review | null)[]): boolean {
  const recent = rechecks.slice(-3);
  if (
    recent.length !== 3 ||
    recent.some(c => !c?.head || !c.contract_hash) ||
    new Set(recent.map(c => c?.head)).size !== 1 ||
    new Set(recent.map(c => c?.contract_hash)).size !== 1
  )
    return false;
  const identities = recent.map(c => {
    const ids = new Set<string>();
    c?.failed?.forEach(command => ids.add(`command:${command}`));
    c?.failures?.forEach(failure => {
      failure.failed_tests?.forEach(id => ids.add(`test:${id}`));
      if (!failure.failed_tests?.length && failure.failure_digest)
        ids.add(`digest:${failure.failure_digest}`);
    });
    c?.command_results?.forEach(result =>
      result.structured?.failures.forEach(failure => ids.add(`test:${failure.id}`))
    );
    return JSON.stringify([...ids].sort());
  });
  if (identities.some(identity => identity === '[]') || new Set(identities).size !== 3)
    return false;
  const productIds = reviews
    .slice(-3)
    .map(
      review =>
        new Set(
          review?.findings
            .filter(f => f.status === 'open' && f.failure_class === 'product')
            .map(f => f.id) ?? []
        )
    );
  return ![...productIds[0]].some(id => productIds[1].has(id) && productIds[2].has(id));
}

/** reviews[i]/rechecks[i] 对应第 i+1 轮；权限拒绝优先，未完成自报只阻断已证实的空交付。 */
export function deliveryDecision(input: {
  approved?: { check?: Accept; decision?: DeliveryDecision };
  selfReport?: string;
  selfReportPath?: string;
  reviews?: (Review | null)[];
  permissions?: string[];
  reviewRequired?: boolean;
  rechecks: (Accept | null)[];
  risk?: string;
  expired?: boolean;
  qualifiedReview?: boolean;
  strict?: boolean;
  packages?: RequirementContract[];
  reviewRounds: number | null;
  initialLedger?: Ledger;
  reviewRoundOffset?: number;
}) {
  let coder: Coder | undefined;
  try {
    coder = JSON.parse(input.selfReport ?? '') as Coder;
  } catch {
    /* Self-report is diagnostic only. */
  }
  const report = classifyCoderReport(coder);
  const scopeBlock = isScopeBlockReport(coder);
  const adjudication =
    coder?.status !== 'done' &&
    coder?.error_class === 'plan_invalid' &&
    !scopeBlock &&
    report.reason === 'coder_needs';
  const audit = {
    ...(coder && (report.reason || report.errorClassIgnored)
      ? { self_report_conflict: true as const }
      : {}),
    ...(coder?.status === 'partial' ? { coder_partial: true as const } : {}),
    ...(report.errorClassIgnored && !adjudication ? { error_class_ignored: true as const } : {}),
  };
  const reviews = input.reviews ?? [];
  const rounds = reviews.length;
  const check = input.rechecks.at(-1);
  const packages = input.packages ?? check?.requirement_contract;
  let offset = 0;
  const items: Completion['items'] = [];
  const matching = JSON.stringify(packages) === JSON.stringify(check?.requirement_contract);
  for (const p of packages ?? []) {
    for (const r of p.requirements ?? []) {
      const results = r.verified_by.map(i => {
        const result = check?.command_results?.[offset + i];
        return matching &&
          result?.evidence.trim() &&
          JSON.stringify(result.check) === JSON.stringify(p.accept[i])
          ? result
          : undefined;
      });
      items.push({
        package: p.id,
        id: r.id,
        text: r.text,
        status: results.some(c => c?.pass === false)
          ? 'unmet'
          : results.length && results.every(c => c?.pass === true)
            ? 'verified'
            : 'unknown',
        evidence: results.flatMap(c => (c ? [c.evidence] : [])),
      });
    }
    offset += p.accept.length;
  }
  const completion: Completion = {
    items,
    status: !items.length
      ? 'legacy'
      : items.some(r => r.status === 'unmet')
        ? 'unmet'
        : items.some(r => r.status === 'unknown') || packages?.some(p => !p.requirements)
          ? 'unknown'
          : 'verified',
  };
  const ledger = ledgerOf(reviews.length ? reviews : [null], input.risk ?? 'G1', {
    strict: input.strict,
    rechecks: input.rechecks,
    initial: input.initialLedger,
    roundOffset: input.reviewRoundOffset,
  });
  if (ledger.blocking.length && completion.status === 'verified') completion.status = 'unmet';
  const evidence = [
    ...new Set([
      ...(input.permissions ?? []),
      ...input.rechecks.flatMap(c => [
        ...(c?.decision?.evidence ?? []),
        ...(c?.log ? [c.log] : []),
      ]),
      ...[...ledger.blocking, ...ledger.debt].flatMap(e => (e.evidence ? [e.evidence] : [])),
    ]),
  ];
  // Compare causal inputs, not round-specific log paths or diagnostic self-reports.
  // prettier-ignore
  const signature = (i: number) => { const c = input.rechecks.at(i); return JSON.stringify([c?.head, c?.diff_hash, c?.contract_hash, c?.ok, c?.workspace_clean, c?.failed, c?.failures, c?.decision?.evidence, reviews.at(i)]); };
  const repeated = !!check?.head && input.rechecks.length > 1 && signature(-1) === signature(-2);
  const unchanged = !!check && (check.same || repeated);
  const accepted = !!(
    completion.status !== 'unmet' &&
    check?.workspace_clean !== false &&
    ((check?.ok ?? false) ||
      ((check?.failed?.length ?? 0) > 0 &&
        check?.failed?.every(command =>
          ledger.debt.some(e => e.command === command && e.debt_reason === 'non_product')
        )))
  );
  const prior = reviews
    .map((review, i) => (review ? i : -1))
    .filter(i => i >= 0)
    .at(-1);
  const priorCheck = prior === undefined ? undefined : input.rechecks[prior];
  const priorReview = prior === undefined ? undefined : reviews[prior];
  const reusable =
    input.qualifiedReview === true &&
    reviews.at(-1) === null &&
    check?.ok === true &&
    check.decision?.kind === 'advance' &&
    ledger.blocking.length === 0 &&
    ledger.debt.length === 0 &&
    priorReview?.status === 'PASS' &&
    priorReview.debt.length === 0 &&
    !!check.head &&
    priorCheck?.head === check.head &&
    !!check.diff_hash &&
    priorCheck.diff_hash === check.diff_hash &&
    !!check.contract_hash &&
    priorCheck.contract_hash === check.contract_hash &&
    priorCheck.risk === check.risk &&
    check.risk === input.risk;
  const reviewSatisfied =
    !input.reviews ||
    reviews.at(-1)?.status === 'PASS' ||
    reusable ||
    input.reviewRequired === false;
  const verified =
    reusable ||
    (accepted &&
      completion.status === 'verified' &&
      ledger.blocking.length === 0 &&
      ledger.debt.length === 0 &&
      reviewSatisfied);
  const out = (kind: DeliveryDecision['kind'], reason: string | null, debt: string[] = []) => {
    const selected = convergenceDecision({ candidate: { kind, reason }, verified, unchanged });
    if (selected.reason === 'no_change')
      evidence.push('repair input unchanged: same diff or identical adjacent head and evidence');
    return {
      decision: {
        kind: selected.kind === 'advance' && debt.length ? 'debt' : selected.kind,
        reason: selected.reason,
        evidence,
        debt,
        requirements: completion,
      },
      rounds,
      ledger,
      audit,
    };
  };
  if (input.permissions?.length || check?.decision?.reason === 'coder_redline')
    return out('block', 'coder_redline');
  if (!check) return out('block', 'engine_suspect');
  if (check.decision?.reason === 'coder_needs' || adjudication) {
    if (input.selfReportPath) evidence.push(input.selfReportPath);
    const result = out('block', 'coder_needs');
    Object.assign(result.decision, {
      blockers: coder?.blockers ?? check.decision?.blockers ?? [],
      needs: coder?.needs ?? check.decision?.needs ?? [],
    });
    return result;
  }
  if (check.no_changes === true && coder && coder.status !== 'done' && !scopeBlock) {
    const result = out('block', report.reason);
    Object.assign(result.decision, { blockers: coder.blockers ?? [], needs: coder.needs ?? [] });
    return result;
  }
  if (check.decision?.reason === 'coder_partial') {
    const result = out('block', 'coder_partial');
    Object.assign(result.decision, check.decision);
    return result;
  }
  if (items.some(r => r.status === 'unknown')) return out('block', 'acceptance_failed');
  if (check.adjudication) return out('block', 'acceptance_adjudication');
  if (
    !check.ok &&
    Array.isArray(coder?.needs) &&
    coder.needs.some(n => typeof n === 'object' && 'cap' in n && n.cap === 'environment')
  ) {
    if (input.selfReportPath) evidence.push(input.selfReportPath);
    return out('block', 'environment');
  }
  if (rotatingFailures(input.rechecks, reviews)) {
    evidence.push('structured failures rotated across three checks at the same head and contract');
    return out('block', 'environment');
  }
  if (ledger.blocking.some(e => e.failure_class === 'unknown')) {
    evidence.push('diagnosis required: supply structured failure_class and evidence');
    return out('block', 'acceptance_failed');
  }
  const unknown = check.failures?.some(
    f =>
      !f.adjudicated &&
      (f.failure_class === 'test_env' ||
        (f.failure_class === 'baseline' &&
          (check.base_pass === null || check.baseline === 'incomparable')))
  );
  if (unknown) return out('block', 'environment');
  const approved = input.approved?.check;
  if (
    input.approved &&
    !check.ok &&
    (input.strict ||
      input.risk === 'G2' ||
      input.approved.decision?.kind !== 'debt' ||
      !approved ||
      !check.contract_hash ||
      check.contract_hash !== approved.contract_hash ||
      !check.diff_hash ||
      check.diff_hash !== approved.diff_hash ||
      !approved.failed?.every(command =>
        approved.failures?.some(
          f =>
            f.command === command &&
            f.evidence.trim() &&
            ['baseline', 'fixture', 'test_data', 'test_env'].includes(f.failure_class)
        )
      ) ||
      check.failed?.some(command => !approved.failed?.includes(command)))
  )
    return out('block', 'acceptance_failed');
  if (!input.reviews) {
    const debt = debtOf(reviews, ledger);
    return accepted ? out('advance', null, debt) : out('repair', 'acceptance_failed', debt);
  }
  if (input.expired) return out('block', 'deadline');
  // 同一份评审里 id 重复（含同 id 既 closed 又 open）：账本无法唯一解释，不放行也不降为债务
  if (reviews.some(r => r && new Set(r.findings.map(f => f.id)).size !== r.findings.length))
    return out('block', 'invalid_review');
  const stuck = reviews.length >= 3 ? ledger.blocking.filter(e => (e.repair_rounds ?? 0) >= 2) : [];
  if (stuck.length) {
    const first = reviews.length - 3;
    for (const entry of stuck)
      for (let i = first; i < reviews.length; i++) {
        const finding = reviews[i]?.findings.find(f => f.id === entry.id && f.status === 'open');
        evidence.push(
          `${entry.id} r${String((input.reviewRoundOffset ?? 0) + i + 1)}: ${finding?.evidence ?? 'omitted; remains open'}`
        );
      }
    return out('block', 'finding_stuck', debtOf(reviews, ledger));
  }
  if (accepted && input.reviewRequired === false && reviews.every(r => r === null))
    return out('advance', 'review_not_required', debtOf(reviews, ledger));
  const debt = debtOf(reviews, ledger);
  const last = reviews.at(-1);
  // Non-blocking findings remain debt even when the reviewer labels the review FAIL.
  const debtOnly =
    ledger.blocking.length === 0 &&
    ledger.debt.length > 0 &&
    (last?.status === 'PASS' || (last?.status === 'FAIL' && last.findings.length > 0));
  if (accepted && debtOnly) return out('advance', null, debt);
  let reason: string;
  if (!last) {
    if (accepted && unchanged) return out('block', 'review_failed', debt);
    if (accepted) throw new Error('gate: no review');
    reason = check.reason ?? 'acceptance_failed';
  } else {
    const ok = accepted;
    if (last.status === 'PASS' && ledger.blocking.length === 0 && ok)
      return out('advance', null, debt);
    reason = !ok
      ? 'acceptance_failed'
      : { PASS: 'review_inconsistent', FAIL: 'review_failed', INCOMPLETE: 'review_incomplete' }[
          last.status
        ];
  }
  if (input.reviewRounds !== null && rounds >= input.reviewRounds)
    return out('block', `${reason}+review_limit`, debt);
  return out(last?.status === 'INCOMPLETE' ? 'block' : 'repair', reason, debt);
}

export function decide(input: Parameters<typeof deliveryDecision>[0]) {
  const { decision, ...rest } = deliveryDecision(input);
  return {
    ...rest,
    decision,
    verdict: (decision.kind === 'block'
      ? 'escalate'
      : decision.kind === 'repair'
        ? 'fix'
        : 'pass') as Verdict,
    reason: decision.reason,
    debt: decision.debt,
  };
}

export interface Binding {
  provider?: string;
  model?: { requested?: string; resolved?: { source: string; value?: string; reason?: string } };
}
export interface RunEvent {
  event_type: string;
  step_name?: string;
  data?: {
    attemptId?: string;
    duration_ms?: number;
    attempt?: { id?: string };
    timing?: { durationMs?: number };
    structured_output?: { attempt?: string };
    node_output?: string;
    invocation?: { loopPath?: { iteration: number }[] };
    event?: import('@archon/provider-contract').ProviderEvent;
    hook_event?: string;
    exit_code?: number;
    binding?: Binding;
    spend?: {
      tokens?: { source: string; value?: { input: number; output: number; cacheRead?: number } };
    };
  };
}
export const localStep = (name?: string | null) => name?.split('.').at(-1) ?? '';
const AI_NODE = /^(?:code-|repair-|fix-|resolve-(?!context-)|review-(?!loop-|context-))/;

/**
 * F-16：下一次模型调用前的预算检查。launch = AI 节点每次启动（含失败与重试）；token 按“除缓存读外”的
 * 已知用量（input − cacheRead + output，cacheRead 未报按 0 记，取上界）。缺回执的调用不当 0：
 * 每个按本 run 已知单次最大值（无已知时按 budget_floor.S）预留。超限返回稳定 reason。
 */
export function budgetUsage(
  events: RunEvent[],
  floor: number,
  attempts: PolicyAttempt[] = [],
  accounting: 'reserved' | 'reported' = 'reserved'
): { launches: number; weighted_tokens: number; reserve: number } {
  const owned = new Set(attempts.map(a => localStep(a.node)));
  const ev = events.filter(
    e => AI_NODE.test(localStep(e.step_name)) && !owned.has(localStep(e.step_name))
  );
  const used = ev
    .filter(e => e.event_type === 'node_completed' || e.event_type === 'node_failed')
    .map(e => e.data?.spend?.tokens)
    .map(t =>
      t?.source === 'provider' && t.value
        ? t.value.input - (t.value.cacheRead ?? 0) + t.value.output
        : null
    )
    .concat(
      attempts.map(a =>
        a.tokens ? a.tokens.input - (a.tokens.cacheRead ?? 0) + a.tokens.output : null
      )
    );
  const known = used.filter((n): n is number => n !== null);
  const reserve = Math.max(0, ...known) || floor;
  const starts = ev.filter(e => e.event_type === 'node_started').length;
  const balance = new Map<string, number>();
  for (const e of ev) {
    const delta =
      e.event_type === 'node_started'
        ? 1
        : e.event_type === 'node_completed' || e.event_type === 'node_failed'
          ? -1
          : 0;
    const node = e.step_name ?? '';
    balance.set(node, (balance.get(node) ?? 0) + delta);
  }
  const missing = [...balance.values()].reduce((sum, count) => sum + Math.max(0, count), 0);
  // Titles show reported spend; admission always includes reservations for missing receipts.
  const total =
    known.reduce((a, n) => a + n, 0) +
    (accounting === 'reserved' ? (used.length - known.length + missing) * reserve : 0);
  return {
    launches: starts + attempts.length,
    weighted_tokens: total,
    reserve,
  };
}
/** Absent counters mean zero; malformed or unreadable counters must never become retry state. */
export function readAttempt(path: string): number {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 0)
    throw new Error(`invalid attempt counter: ${path}`);
  return n;
}

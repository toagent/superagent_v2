import { createLogger } from '@archon/paths';
import type {
  IAgentProvider,
  MessageChunk,
  ProviderFailure,
  ProviderWarning,
  ResultChunk,
  SendQueryOptions,
} from '@archon/provider-contract';
import { mergeTokenUsage, type TokenUsage } from '@archon/provider-contract';
import {
  readPolicyAttempts,
  writePolicyAttempts,
  validAttemptTokens,
  budgetReason,
  type DispatchProvider,
  type PolicyAttempt,
  type PolicyBudget,
} from './provider-attempts';
/** These are execution constants, not a second set of operator configuration knobs. */
export const MODEL_FAILURE_COOLDOWN_MS = {
  misconfigured: 24 * 3600_000,
  overloaded: 120_000,
  quota_exhausted: 3600_000,
} as const;
const vendorFailure = (failure?: ProviderFailure['class']): boolean =>
  failure === 'overloaded' || failure === 'quota_exhausted' || failure === 'transient';
interface BudgetUsage {
  launches: number;
  weighted_tokens: number;
  reserve: number;
}
export interface DispatchCandidate {
  provider: DispatchProvider;
  model: string;
}

export interface DispatchExecution<Candidate extends DispatchCandidate> {
  node: string;
  candidates: Candidate[];
  artifacts: string;
  budget: PolicyBudget;
  usage(attempts: PolicyAttempt[]): BudgetUsage;
  provider: DispatchProvider;
  sendQuery: IAgentProvider['sendQuery'];
  sendQueryFor?(candidate: Candidate): IAgentProvider['sendQuery'];
  available?(candidate: Candidate): boolean;
  onSettled?(
    attempt: PolicyAttempt,
    failure?: ProviderFailure
  ): Promise<ProviderWarning | undefined>;
  options(candidate: Candidate): SendQueryOptions;
  now?: () => number;
  requestedModel?: string;
  requiresExactSession?: boolean;
  preserveCandidateOrder?: boolean;
}

/** One execution boundary consumes only typed failure classes; provider prose never selects a route. */
export async function* executePolicy<Candidate extends DispatchCandidate>(
  execution: DispatchExecution<Candidate>,
  prompt: string,
  cwd: string,
  resume?: string
): AsyncGenerator<MessageChunk> {
  const now = execution.now ?? Date.now;
  const attempts = readPolicyAttempts(execution.artifacts);
  const usage: TokenUsage[] = [];
  const accounted = (
    result: ResultChunk,
    model?: string,
    provider = execution.provider
  ): ResultChunk => {
    const out = { ...result, tokens: mergeTokenUsage(usage) };
    // The engine binds sessions to its requested model; fallback ownership cannot be relabelled.
    if (
      provider !== execution.provider ||
      model !== execution.requestedModel ||
      (result.resolvedModel && result.resolvedModel.id !== model)
    ) {
      delete out.sessionId;
      delete out.resumed;
    }
    return out;
  };
  const budgetObservation = (beforeLaunch: boolean): string | undefined => {
    const used = execution.usage(attempts);
    const reason = budgetReason(execution.budget, used, beforeLaunch);
    return reason
      ? JSON.stringify({ reason, used, limits: execution.budget, node: execution.node })
      : undefined;
  };
  let last: ResultChunk | undefined;
  const cooling = (candidate: Candidate): number =>
    Number(
      attempts.some(
        a =>
          a.provider === candidate.provider &&
          a.model === candidate.model &&
          (a.cooldown_until ?? 0) > now()
      )
    );
  const orderedCandidates = execution.preserveCandidateOrder
    ? execution.candidates
    : [...execution.candidates].sort(
        (a, b) =>
          Number(a.provider !== execution.provider) - Number(b.provider !== execution.provider) ||
          cooling(a) - cooling(b)
      );
  const candidates = execution.requiresExactSession
    ? orderedCandidates.filter(
        candidate =>
          candidate.provider === execution.provider && candidate.model === execution.requestedModel
      )
    : orderedCandidates;
  let vendorFailed = true;
  let reassignmentBlocked = false;
  let previousProvider = execution.provider;
  const isAvailable = (candidate: Candidate): boolean => execution.available?.(candidate) ?? true;
  for (const candidate of candidates) {
    const priorFailure = last?.failure?.class;
    if (!isAvailable(candidate)) {
      yield {
        type: 'warning',
        code: 'superagent.vendor_skipped',
        message: JSON.stringify({
          node: execution.node,
          provider: candidate.provider,
          model: candidate.model,
          reason: 'vendor_unavailable',
        }),
      };
      continue;
    }
    const nativeUnavailable = !candidates.some(
      c => c.provider === execution.provider && isAvailable(c)
    );
    const canReassign =
      execution.sendQueryFor &&
      !reassignmentBlocked &&
      ((priorFailure !== undefined && vendorFailed) || nativeUnavailable);
    if (execution.preserveCandidateOrder) {
      if (candidate.provider !== previousProvider && !canReassign) continue;
    } else if (candidate.provider !== execution.provider && !canReassign) break;
    const reassignment =
      candidate.provider !== previousProvider
        ? {
            node: execution.node,
            from: previousProvider,
            to: candidate.provider,
            ...(priorFailure && vendorFailure(priorFailure)
              ? { reason: 'vendor_failure' as const, failure: priorFailure }
              : { reason: 'vendor_unavailable' as const }),
          }
        : undefined;
    const options = execution.options(candidate);
    if (options.abortSignal?.aborted) throw new Error('policy execution aborted');
    const over = budgetObservation(true);
    if (over) yield { type: 'warning', code: 'superagent.budget_observed', message: over };
    const attempt: PolicyAttempt = {
      id: crypto.randomUUID(),
      node: execution.node,
      provider: candidate.provider,
      ...(reassignment ? { reassignment } : {}),
      model: candidate.model,
      status: 'started',
      // persist tracking with the reservation, before any provider code can execute.
      ...(candidate.provider === 'codex' ? { rerouted_models: [] } : {}),
    };
    attempts.push(attempt);
    writePolicyAttempts(execution.artifacts, attempts); // Reserve even if the process dies mid-turn.
    if (reassignment) {
      yield {
        type: 'warning',
        code: 'superagent.vendor_failover',
        message: JSON.stringify(reassignment),
      };
      previousProvider = candidate.provider;
    }
    options.onModelRerouted = (model): void => {
      attempt.rerouted_models ??= [];
      if (model && !attempt.rerouted_models.includes(model)) attempt.rerouted_models.push(model);
      writePolicyAttempts(execution.artifacts, attempts);
    };
    let result: ResultChunk | undefined,
      settled = false,
      toolObserved = false;
    const turnUsage: TokenUsage[] = [];
    const recordUsage = (): Pick<PolicyAttempt, 'provider' | 'model' | 'tokens'> | undefined => {
      const tokens = mergeTokenUsage(turnUsage);
      if (validAttemptTokens(tokens)) {
        attempt.tokens = tokens;
        return;
      }
      return { provider: attempt.provider, model: attempt.model, tokens };
    };
    try {
      // Never pass a session from a different model or vendor to the fallback.
      const session =
        resume?.trim() &&
        !last &&
        candidate.provider === execution.provider &&
        candidate.model === execution.requestedModel
          ? resume
          : undefined;
      const sendQuery =
        candidate.provider === execution.provider
          ? execution.sendQuery
          : execution.sendQueryFor?.(candidate);
      if (!sendQuery) throw new Error('policy: native failover sender missing');
      // 冷启动候选不能继承上一条会话的 fork 选项。
      const candidateOptions =
        session === undefined && options.forkSession ? { ...options, forkSession: false } : options;
      for await (const chunk of sendQuery(prompt, cwd, session, candidateOptions)) {
        if (chunk.type === 'result') {
          result = chunk;
          if (chunk.tokens) {
            turnUsage.push(chunk.tokens);
            usage.push(chunk.tokens);
          }
        } else if (chunk.type === 'settled') settled = true;
        else {
          toolObserved ||= chunk.type === 'tool_call' || chunk.type === 'tool_call_update';
          yield chunk;
        }
      }
    } catch (error) {
      attempt.status = 'failed';
      const invalidUsage = recordUsage();
      attempt.resolved = result?.resolvedModel?.id;
      writePolicyAttempts(execution.artifacts, attempts);
      if (invalidUsage)
        createLogger('workflow.policy-dispatch').warn(
          invalidUsage,
          'superagent.invalid_attempt_usage'
        );
      throw error; // An untyped throw cannot justify switching models.
    }
    if (!result || !settled) {
      const missing = [!result && 'result', !settled && 'settled'].filter(Boolean).join(' and ');
      result = {
        type: 'result',
        isError: true,
        ...(result?.resolvedModel ? { resolvedModel: result.resolvedModel } : {}),
        failure: {
          class: 'transient',
          evidence: `policy provider stream ended without ${missing}`,
        },
      };
    }
    attempt.status =
      settled && result && !result.failure && !result.isError ? 'completed' : 'failed';
    const invalidUsage = recordUsage();
    attempt.resolved = result?.resolvedModel?.id;
    attempt.failure = result?.failure?.class;
    const failure = result?.failure;
    const failureClass = failure?.class;
    const failedByVendor = vendorFailure(failureClass);
    if (execution.preserveCandidateOrder && failedByVendor && !toolObserved)
      attempt.failed_before_tools = true;
    reassignmentBlocked ||= failureClass === 'auth' || failureClass === 'misconfigured';
    const cooldown =
      failureClass && Object.hasOwn(MODEL_FAILURE_COOLDOWN_MS, failureClass)
        ? MODEL_FAILURE_COOLDOWN_MS[failureClass as keyof typeof MODEL_FAILURE_COOLDOWN_MS]
        : undefined;
    if (cooldown !== undefined) attempt.cooldown_until = now() + cooldown;
    writePolicyAttempts(execution.artifacts, attempts);
    if (invalidUsage)
      yield {
        type: 'warning',
        code: 'superagent.invalid_attempt_usage',
        message: JSON.stringify(invalidUsage),
      };
    const settledWarning = await execution.onSettled?.(attempt, failure);
    if (settledWarning) yield { type: 'warning', ...settledWarning };
    const stillAvailable = isAvailable(candidate);
    vendorFailed &&= failedByVendor || (!stillAvailable && !reassignmentBlocked);
    const observed = budgetObservation(false);
    if (observed)
      yield {
        type: 'warning',
        code: 'superagent.budget_observed',
        message: observed,
      };
    if (execution.requiresExactSession && (failure !== undefined || result.isError)) {
      yield accounted({ ...result, resumed: false }, candidate.model, candidate.provider);
      yield { type: 'settled' };
      return;
    }
    if (
      (execution.preserveCandidateOrder && (toolObserved || attempt.status === 'completed')) ||
      (!failedByVendor && stillAvailable && cooldown === undefined) ||
      options.abortSignal?.aborted
    ) {
      yield accounted(result, candidate.model, candidate.provider);
      yield { type: 'settled' };
      return;
    }
    last = result;
    yield {
      type: 'warning',
      code: 'superagent.policy_fallback',
      message: JSON.stringify({
        node: execution.node,
        model: candidate.model,
        failure: failureClass,
        cooldown_until: attempt.cooldown_until,
      }),
    };
  }
  yield accounted(
    last ?? {
      type: 'result',
      isError: true,
      ...(execution.requiresExactSession ? { resumed: false } : {}),
      failure: {
        class: 'misconfigured',
        evidence: `policy: no eligible ${execution.provider} model for ${execution.node}`,
      },
    },
    execution.requiresExactSession ? execution.requestedModel : undefined
  );
  yield { type: 'settled' };
}

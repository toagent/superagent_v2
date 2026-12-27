import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { openSqliteLeaseDatabase } from '@archon/core/workflows/sqlite-lease-store';
import {
  buildProviderSubprocessEnv,
  isEffortRung,
  type IAgentProvider,
  type MessageChunk,
  type ResultChunk,
  type SendQueryOptions,
  mergeTokenUsage,
} from '@archon/provider-contract';
import {
  getRegistration,
  InvalidProviderRunConfigError,
  isRegisteredProvider,
  registerProvider,
} from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { isGeminiModel, routeState, vendorOf, type Alias, type Route, type Tiers } from './config';
import {
  claudeOutcomeTrips,
  isAgyAvailable,
  readAgyHealth,
  recordAgyOutcome,
  recordClaudeOutcome,
  type ClaudeOutcome,
} from './claude-health';
import {
  codingEffortFor,
  executionContract,
  executionForNode,
  executionNode,
  executionRoute,
  readExecutionTable,
  resolvePackageScaling,
} from './execution';
import { type Plan } from './plan';
import {
  readAuthorEvidence,
  reviewRoundLimit,
  budgetUsage,
  effectiveRisk,
  logicalLoopStateFromEvents,
} from '../templates/.archon/scripts/sa-check';
import {
  readPolicyAttempts,
  SUPERAGENT_ATTEMPT_PROVIDERS,
  SUPERAGENT_DISPATCH_PROVIDERS,
  superagentAttemptIndexPath,
} from './spi/policy-attempts';
import { geminiCapabilities, reviewWithGemini, type GeminiReview } from './gemini-review';
import { settledRoleResult } from './gemini-role';
import { validateStructuredOutput } from '@archon/workflows/structured-output';
import { reviewerOutputFormat } from './contract';
import { agyCapabilities, agyLaunch, createAgyProvider } from './agy-provider';

const { loadPolicy } = createRequire(import.meta.url)('../bin/policy-snapshot.cjs') as {
  loadPolicy: (path: string) => ReturnType<typeof import('./config').snapshotPolicy>;
};
import {
  executePolicy as dispatchPolicy,
  type DispatchExecution,
} from '@archon/workflows/policy-dispatch';
export { MODEL_FAILURE_COOLDOWN_MS } from '@archon/workflows/policy-dispatch';
type Events = Parameters<typeof budgetUsage>[0];
interface Execution extends Omit<DispatchExecution<Alias>, 'usage'> {
  floor: number;
  events(): Events;
  role?: string;
  gemini?: GeminiReview;
  coderShare?: {
    model: string;
    provider: Alias['provider'];
    distribution: NonNullable<Route['distribution']>;
  };
}
/** Delivery policy supplies limits and evidence; Archon owns every dispatch and receipt. */
export async function* executePolicy(
  execution: Execution,
  prompt: string,
  cwd: string,
  resume?: string
): AsyncGenerator<MessageChunk> {
  if (execution.coderShare)
    yield {
      type: 'warning',
      code: 'superagent.coder_share',
      message: JSON.stringify({ node: execution.node, ...execution.coderShare }),
    };
  yield* dispatchPolicy(
    {
      ...execution,
      budget: execution.budget,
      usage: attempts => budgetUsage(execution.events(), execution.floor, attempts),
      attemptOptions: execution.attemptOptions ?? {
        allowedProviders: SUPERAGENT_ATTEMPT_PROVIDERS,
        dispatchProviders: SUPERAGENT_DISPATCH_PROVIDERS,
        indexPath: superagentAttemptIndexPath(),
      },
    },
    prompt,
    cwd,
    resume
  );
}

type RunRow = Omit<Parameters<typeof readAuthorEvidence>[0], 'events'> & { output_root: string };
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

function validAgainstSchema(value: unknown, schema: Record<string, unknown>): boolean {
  const compile = { failed: false };
  const result = validateStructuredOutput(value, schema, () => {
    compile.failed = true;
  });
  return !Object.is(value, undefined) && !compile.failed && result.valid;
}

function structuredCandidates(text: string, schema: Record<string, unknown>): unknown[] {
  const snippets = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(match => match[1]);
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{') continue;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const char = text[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') quoted = true;
      else if (char === '{') depth++;
      else if (char === '}' && --depth === 0) {
        snippets.push(text.slice(start, i + 1));
        break;
      }
    }
  }
  const unique = new Map<string, unknown>();
  for (const snippet of snippets) {
    try {
      const value: unknown = JSON.parse(snippet);
      if (validAgainstSchema(value, schema)) unique.set(stableJson(value), value);
    } catch {
      // Text outside a valid JSON object is intentionally ignored.
    }
  }
  return [...unique.values()];
}

function withCodingOutputRepair(
  send: IAgentProvider['sendQuery'],
  candidateProvider: Alias['provider'] | 'gemini',
  assistantConfig?: SendQueryOptions['assistantConfig']
): IAgentProvider['sendQuery'] {
  return async function* (prompt, cwd, resume, opts) {
    const contract = opts?.nodeConfig?.nodeId ? executionContract(opts.nodeConfig.nodeId) : '';
    if (!/^(?:code|repair|fix)-/.test(contract) || opts?.outputFormat?.type !== 'json_schema') {
      yield* send(prompt, cwd, resume, opts);
      return;
    }
    let result: ResultChunk | undefined;
    let lastCodexMessage = '';
    let sawCodexFinalNotJson = false;
    for await (const chunk of send(prompt, cwd, resume, opts)) {
      if (chunk.type === 'agent_message_chunk' && candidateProvider === 'codex')
        lastCodexMessage = chunk.text;
      if (
        candidateProvider === 'codex' &&
        (chunk.type === 'tool_call' ||
          chunk.type === 'tool_call_update' ||
          (chunk.type === 'warning' &&
            (chunk.code === 'codex.stall_interrupt' ||
              chunk.code === 'codex.structured_output_runaway')))
      )
        lastCodexMessage = '';
      if (chunk.type === 'warning' && chunk.code === 'codex.structured_output_not_json')
        sawCodexFinalNotJson = true;
      if (chunk.type === 'result') result = chunk;
      else if (chunk.type !== 'settled') yield chunk;
      if (chunk.type === 'settled') {
        if (!result) {
          yield chunk;
          continue;
        }
        const schema = opts.outputFormat.schema;
        const finalText =
          candidateProvider === 'codex'
            ? (result.text ??
              (sawCodexFinalNotJson || result.structuredOutput !== undefined
                ? lastCodexMessage
                : ''))
            : (result.text ?? '');
        if (
          result.isError ||
          result.failure ||
          validAgainstSchema(result.structuredOutput, schema)
        ) {
          yield result;
          yield chunk;
          continue;
        }
        const valid = structuredCandidates(finalText, schema);
        if (valid.length === 1) {
          yield { ...result, structuredOutput: valid[0] };
          yield chunk;
          continue;
        }
        if (valid.length > 1 || candidateProvider !== 'claude' || !finalText.trim()) {
          yield result;
          yield chunk;
          continue;
        }
        try {
          const repaired = await settledRoleResult(
            send(
              `Extract the single JSON object matching the schema from this conclusion. If there is no single clear conclusion, output {}.\n\n${finalText.slice(0, 8192)}`,
              cwd,
              undefined,
              {
                purpose: 'title-generation',
                model: opts.model,
                execContext: opts.execContext,
                abortSignal: AbortSignal.any([
                  AbortSignal.timeout(60_000),
                  ...(opts.abortSignal ? [opts.abortSignal] : []),
                ]),
                nativeTools: undefined,
                assistantConfig: opts.assistantConfig ?? assistantConfig,
                outputFormat: opts.outputFormat,
                nodeConfig: { allowed_tools: [], effort: 'low' },
              }
            )
          );
          if (repaired && validAgainstSchema(repaired.structuredOutput, schema)) {
            const tokens =
              result.tokens && repaired.tokens
                ? mergeTokenUsage([result.tokens, repaired.tokens])
                : (repaired.tokens ?? result.tokens);
            yield { ...result, structuredOutput: repaired.structuredOutput, tokens };
          } else yield result;
        } catch {
          yield result;
        }
        yield chunk;
      }
    }
  };
}
/** Match the current engine owner exactly; never infer ownership from age or newest run. */
function runtimeExecution(
  path: string,
  cwd: string,
  options: SendQueryOptions,
  sendQuery: IAgentProvider['sendQuery'],
  provider: Alias['provider'] | 'gemini',
  sendQueryFor: NonNullable<Execution['sendQueryFor']>
): Execution {
  const policy = loadPolicy(path),
    dir = dirname(path);
  const plan = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8')) as Plan;
  const node = options.nodeConfig?.nodeId;
  if (!node) throw new Error('policy: node id missing');
  const gemini = provider === 'gemini';
  let startedEvent: Events[number] | undefined;
  let dynamic = false;
  let contract = executionContract(node);
  const tiers: Tiers = { tiers: {}, policy, routing: policy.routing };
  const table = readExecutionTable(join(dir, 'execution.json'), plan, tiers);
  const archonHome = process.env.ARCHON_HOME;
  if (!archonHome) throw new Error('policy: ARCHON_HOME missing');
  const db = openSqliteLeaseDatabase(archonHome);
  let run: RunRow, events: Events;
  let route: ReturnType<typeof executionForNode>, resync: boolean;
  let authors: string[] = [];
  try {
    const rows = db
      .query<
        RunRow,
        [string, number]
      >("SELECT id, output_root, codebase_id, adopted_from_run_id FROM remote_agent_workflow_runs WHERE working_path=? AND status='running' AND json_extract(metadata,'$.execution_owner.pid')=?")
      .all(cwd, process.pid);
    if (rows.length !== 1) throw new Error('policy: engine owner is missing or ambiguous');
    run = rows[0];
    const readEvents = (id: string): Events =>
      db
        .query<{ event_type: string; step_name: string; data: string }, [string]>(
          'SELECT event_type, step_name, data FROM remote_agent_workflow_events WHERE workflow_run_id=? ORDER BY event_order'
        )
        .all(id)
        .map(e => ({ ...e, data: JSON.parse(e.data) as Events[number]['data'] }));
    events = readEvents(run.id);
    startedEvent = [...events]
      .reverse()
      .find(
        e =>
          e.event_type === 'node_started' &&
          (e.step_name === node || e.step_name?.endsWith(`.${node}`))
      );
    const physicalRound = (
      startedEvent?.data as { invocation?: { loopPath?: { iteration?: unknown }[] } } | undefined
    )?.invocation?.loopPath?.at(-1)?.iteration;
    const qualified = startedEvent?.step_name ?? node;
    const milestone = /^(?:review|fix)-(.+)$/.exec(node)?.[1] ?? '';
    const logicalState = logicalLoopStateFromEvents(
      events,
      milestone,
      typeof physicalRound === 'number' ? physicalRound : 0
    );
    const logicalRound = Number(options.env?.INPUTS_ROUND ?? 0) || logicalState.logicalRound;
    dynamic =
      logicalRound > 0 &&
      /^(review|fix)-/.test(node) &&
      (qualified.includes('review-loop-') ||
        qualified.includes('resync-review-') ||
        !/-r\d+$/.test(node));
    if (dynamic) contract = executionContract(node, logicalRound);
    else if (Object.hasOwn(table, node) && !qualified.startsWith('integrate-')) contract = node;
    resync = dynamic ? qualified.includes('resync-review-') : contract !== node;
    route = executionForNode(table, contract, tiers);
    if (
      gemini &&
      (!plan.gemini_review || route.role !== 'review' || options.nodeConfig?.requiresExactSession)
    )
      throw new Error('policy: Gemini requires an opted-in fresh review');
    if (route.role === 'review') {
      const identities = readAuthorEvidence(
        { ...run, events },
        readPolicyAttempts(join(run.output_root, 'artifacts', 'runs', run.id)),
        route.packages,
        plan.packages.filter(p => route.packages.includes(p.id)).map(p => p.milestone ?? 'm1'),
        reviewRoundLimit(policy),
        id => {
          const prior = db
            .query<
              RunRow,
              [string]
            >('SELECT id, output_root, codebase_id, adopted_from_run_id FROM remote_agent_workflow_runs WHERE id=?')
            .get(id);
          if (!prior) throw new Error('policy: author ancestry missing');
          return { ...prior, events: readEvents(id) };
        },
        resync
      );
      if (!identities.length || identities.some(a => !a.model))
        throw new Error('policy: author_unknown');
      authors = [...new Set(identities.flatMap(a => (a.model ? [a.model] : [])))];
    }
  } finally {
    db.close();
  }
  // The engine has already announced this node; its dispatch reservation is written below.
  const started = startedEvent ? events.indexOf(startedEvent) : -1;
  if (started >= 0) events.splice(started, 1);
  const artifacts = join(run.output_root, 'artifacts', 'runs', run.id);
  if (route.role === 'review' || route.round > 1) {
    const rounds = route.role === 'review' ? route.round : route.round - 1;
    const prefix = resync ? 'diff-resync' : 'diff';
    const evidence = Array.from({ length: rounds }, (_, i) => {
      const tag =
        resync && !dynamic && i === 0
          ? `final-accept-${route.milestone}`
          : `${prefix}-${route.milestone}-r${String(i + 1)}`;
      const beforeDirs = existsSync(join(artifacts, 'attempts'))
        ? readdirSync(join(artifacts, 'attempts'), { withFileTypes: true })
            .filter(entry => entry.isDirectory() && /^before-a\d+$/.test(entry.name))
            .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))
        : [];
      const candidates = [
        join(artifacts, `${tag}.json`),
        ...beforeDirs.map(entry => join(artifacts, 'attempts', entry.name, `${tag}.json`)),
      ];
      const path = candidates.find(existsSync);
      if (!path) throw new Error(`policy: missing evidence ${tag}.json`);
      return JSON.parse(readFileSync(path, 'utf8')) as { risk?: string };
    });
    route.risk = effectiveRisk(route.risk, evidence);
  }
  const state = routeState(tiers, plan.mode),
    offline = state.offline ?? [],
    live = executionRoute(
      tiers,
      plan.console ?? 'claude',
      plan.mode,
      route,
      authors,
      state,
      gemini
    ),
    { preserveCandidateOrder } = live;
  const scaling = resolvePackageScaling(plan, route.packages, policy.risk_paths);
  const scaledEffort = codingEffortFor(route.role, scaling, contract.startsWith('fix-'));
  const applyEffort = (candidate: Alias): Alias =>
    scaledEffort ? { ...candidate, effort: scaledEffort } : candidate;
  // 在途节点每次派发实时读 offline：已下线厂商仍列为候选，由 available() 跳过并发 vendor_skipped，
  // 这样原生厂商下线时也能改派；冻结路由只决定顺序，不复活已下线厂商。
  const candidates = [
    ...(offline.length && !gemini && !live.distribution
      ? executionRoute(
          tiers,
          plan.console ?? 'claude',
          plan.mode,
          route,
          authors,
          { ...state, offline: [] },
          true
        ).candidates.filter(a => offline.includes(vendorOf(a.provider)))
      : []),
    ...live.candidates,
  ].map(applyEffort);
  // Neon 首发看路由候选而非模式：下线 Codex 后有序将军链也会以 agy 起步。
  if (
    provider === 'agy' &&
    ((!live.distribution && !candidates.some(a => a.provider === 'agy')) ||
      (route.role !== 'code' && route.role !== 'repair'))
  )
    throw new Error('policy: agy requires a Neon coder or repair node');
  let claudeAvailable =
    plan.mode === 'single:claude' ||
    (state.claude.state === 'up' && (!preserveCandidateOrder || !state.budget.degraded));
  const tracksAgy = live.candidates.some(candidate => candidate.provider === 'agy');
  // 启动前提缺失（网关变量、hook、可执行文件）只跳过 agy，不归为 misconfigured 挡住后续候选，也不加冷却。
  let agyAvailable =
    !tracksAgy ||
    ((!preserveCandidateOrder || options.execContext?.kind !== 'container') &&
      isAgyAvailable(readAgyHealth()) &&
      !agyLaunch(cwd, buildProviderSubprocessEnv(options)).problem);
  const nativeProvider = gemini ? (live.candidates[0]?.provider ?? 'codex') : provider;
  const gitStatus = (dir: string): string | undefined => {
    const check = Bun.spawnSync(['git', '-C', dir, 'status', '--porcelain'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return check.exitCode === 0 ? check.stdout.toString() : undefined;
  };
  const agyContext = (send: IAgentProvider['sendQuery']): IAgentProvider['sendQuery'] =>
    async function* (prompt, dir, resume, opts) {
      const contractPack = join(artifacts, 'contexts', `${contract}.md`);
      const nodePack = join(artifacts, 'contexts', `${node}.md`);
      const pack = existsSync(contractPack) || node === contract ? contractPack : nodePack;
      const variant = `${pack}.no-skills.md`;
      let next = prompt;
      if (!agyCapabilities.skills && prompt.includes(pack)) {
        if (existsSync(variant)) next = prompt.replace(pack, () => variant);
        else
          yield {
            type: 'warning',
            code: 'superagent.agy_no_skills_missing',
            message: JSON.stringify({ run: run.id, node, expected: variant, fallback: pack }),
          };
      }
      const before = gitStatus(dir);
      for await (const chunk of send(next, dir, resume, opts)) {
        if (
          chunk.type === 'result' &&
          chunk.failure &&
          chunk.failure.class !== 'unknown' &&
          before !== undefined &&
          gitStatus(dir) !== before
        ) {
          yield {
            ...chunk,
            failure: {
              ...chunk.failure,
              class: 'unknown',
              evidence: `${chunk.failure.evidence}（工作树已变更，禁止静默重放）`,
            },
          };
          continue;
        }
        yield chunk;
      }
    };
  const nativeSend: typeof sendQueryFor = candidate => {
    if (gemini) return validatedReview((...args) => sendQueryFor(candidate)(...args));
    const send = sendQueryFor(candidate);
    const contextual = candidate.provider === 'agy' ? agyContext(send) : send;
    return withCodingOutputRepair(contextual, candidate.provider, options.assistantConfig);
  };
  // prettier-ignore
  const review = gemini ? {
    models: state.offline?.includes('gemini') ? [] : (policy.routing.gemini?.review ?? []),
    network: route.caps.every(c => c.network) && policy.sandbox.network,
    authors, contract,
  } : undefined;
  return {
    node,
    role: route.role,
    candidates,
    artifacts,
    budget: plan.budget,
    floor: policy.budget_floor.S,
    events: () => events,
    requestedModel: options.model,
    requiresExactSession: options.nodeConfig?.requiresExactSession,
    preserveCandidateOrder,
    ...(live.distribution && {
      coderShare: {
        model: live.candidates[0].model,
        provider: live.candidates[0].provider,
        distribution: live.distribution,
      },
    }),
    provider: nativeProvider,
    sendQuery:
      gemini && candidates[0]
        ? nativeSend(candidates[0])
        : provider === 'agy'
          ? withCodingOutputRepair(agyContext(sendQuery), provider, options.assistantConfig)
          : withCodingOutputRepair(sendQuery, provider, options.assistantConfig),
    sendQueryFor: nativeSend,
    gemini: review,
    ...(live.distribution ||
    tracksAgy ||
    candidates.length !== live.candidates.length ||
    state.claude.state !== 'up' ||
    candidates.some(candidate => candidate.provider === 'claude')
      ? {
          available: (candidate: Alias) =>
            !offline.includes(vendorOf(candidate.provider)) &&
            !live.distribution?.unavailable[vendorOf(candidate.provider)] &&
            (candidate.provider === 'agy'
              ? agyAvailable
              : candidate.provider !== 'claude' || claudeAvailable),
        }
      : {}),
    onSettled: (attempt, failure) => {
      const provider = attempt.provider;
      if (provider !== 'claude' && provider !== 'agy') return Promise.resolve(undefined);
      const outcome: ClaudeOutcome = {
        provider,
        ok: attempt.status === 'completed',
        source: 'dispatch',
        class: failure?.class,
        retries: failure?.retries,
        resetAt: failure?.resetAt,
        evidence: failure?.evidence,
        model: attempt.model,
        run: run.id,
        node,
      };
      const saved = provider === 'agy' ? recordAgyOutcome(outcome) : recordClaudeOutcome(outcome);
      if (provider === 'agy') {
        if (outcome.ok || failure?.class !== 'unknown') agyAvailable = isAgyAvailable(saved.health);
      } else if (outcome.ok) claudeAvailable = true;
      else if (claudeOutcomeTrips(outcome)) claudeAvailable = false;
      if (!saved.persisted) {
        const error = 'error' in saved && typeof saved.error === 'string' ? saved.error : 'unknown';
        return Promise.resolve({
          code: 'superagent.health_persist_failed',
          message: JSON.stringify({ run: run.id, node, error }),
        });
      }
      return Promise.resolve(undefined);
    },
    options: candidate => {
      if (!isEffortRung(candidate.effort)) throw new Error('policy: unsupported effort');
      // prettier-ignore
      const assistantConfig = candidate.provider === 'codex'
        ? { codexBinaryPath: join(dir, 'codex-worker'), webSearchMode: 'disabled' }
        : options.assistantConfig;
      return {
        ...options,
        model: candidate.model,
        fallbackModel: undefined,
        env: {
          ...options.env,
          SA_PKG_SIZE: scaling.pkgSize,
          SA_PKG_THOROUGH: scaling.thorough ? '1' : '0',
          SA_CODEX_EFFORT: candidate.effort,
          ...(candidate.provider === 'agy'
            ? { SUPERAGENT_ROLE: route.role === 'review' ? 'reviewer' : 'general' }
            : {}),
        },
        ...(gemini
          ? { purpose: 'title-generation' as const, nativeTools: undefined, assistantConfig }
          : {}),
        nodeConfig: {
          ...options.nodeConfig,
          denied_tools: undefined,
          sandbox: undefined,
          mcp: undefined,
          ...executionNode(route, candidate),
          ...(preserveCandidateOrder && candidate.provider === 'claude'
            ? { maxBudgetUsd: policy.coder_budget_usd.claude }
            : {}),
          ...(gemini ? { allowed_tools: [] } : {}),
        },
      };
    },
  };
}

function validatedReview(send: IAgentProvider['sendQuery']): IAgentProvider['sendQuery'] {
  return async function* (prompt, cwd, _resume, options) {
    let result = await settledRoleResult(send(prompt, cwd, undefined, options));
    if (!result) return;
    if (!result.isError && !result.failure) {
      if (
        !validateStructuredOutput(result.structuredOutput, reviewerOutputFormat).valid ||
        (result.structuredOutput as { status: string }).status === 'INCOMPLETE'
      )
        result = {
          type: 'result',
          tokens: result.tokens,
          isError: true,
          failure: { class: 'transient', evidence: 'native reviewer returned invalid output' },
        };
      else result = { ...result, text: undefined, sessionId: undefined, resumed: undefined };
    }
    yield result;
    yield { type: 'settled' };
  };
}
/** Decorate the registered factories while retaining native credential/config parsers and provider IDs. */
export function wrapPolicyProvider(
  native: IAgentProvider,
  provider: Alias['provider'] | 'gemini',
  sendQueryFor: NonNullable<Execution['sendQueryFor']> = candidate => {
    const native = nativeFactories[candidate.provider]?.();
    if (!native) throw new Error('policy: native failover factory missing');
    return native.sendQuery.bind(native);
  }
): IAgentProvider {
  const send = native.sendQuery.bind(native);
  native.sendQuery = (prompt, cwd, resume, options) => {
    const path = options?.env?.SA_POLICY_PATH;
    if (!path || !options.nodeConfig?.nodeId || options.purpose === 'title-generation')
      return send(prompt, cwd, resume, options);
    const runtime = runtimeExecution(path, cwd, options, send, provider, sendQueryFor);
    if (runtime.gemini) {
      if (resume !== undefined) throw new Error('policy: Gemini review cannot resume a session');
      return reviewWithGemini(
        runtime.gemini,
        runtime.node,
        runtime.artifacts,
        cwd,
        prompt,
        options.abortSignal,
        material => finalReviewFallback(runtime, material, cwd, options.abortSignal)
      );
    }
    return executePolicy(runtime, prompt, cwd, resume);
  };
  return native;
}

async function* finalReviewFallback(
  runtime: Execution,
  prompt: string,
  cwd: string,
  signal?: AbortSignal
): AsyncGenerator<MessageChunk> {
  try {
    for await (const chunk of executePolicy(runtime, prompt, cwd)) {
      signal?.throwIfAborted();
      yield chunk.type === 'result' && (chunk.isError || chunk.failure)
        ? failedReview(chunk.tokens)
        : chunk;
    }
    return;
  } catch {
    signal?.throwIfAborted();
  }
  yield failedReview();
  yield { type: 'settled' };
}

const failedReview = (tokens?: ResultChunk['tokens']): ResultChunk => ({
  type: 'result',
  isError: true,
  tokens,
  failure: { class: 'unknown', evidence: 'all eligible review attempts failed' },
});
const nativeFactories: Partial<Record<Alias['provider'], () => IAgentProvider>> = {};
const antigravityCredentials = {
  kind: 'static',
  specs: [{ vendor: 'antigravity', displayName: 'Antigravity gateway', kinds: ['ambient'] }],
  vendorFor: () => 'antigravity',
} satisfies Parameters<typeof registerProvider>[0]['credentials'];

function parseNeonConfig(raw: Record<string, unknown>, role: string) {
  const keys = Reflect.ownKeys(raw);
  if (keys.length === 0) return {};
  if (keys.length !== 1 || keys[0] !== 'model')
    throw new Error(`${role} uses the native gateway environment`);
  const { model } = raw;
  if (!isGeminiModel(model))
    throw new InvalidProviderRunConfigError('model', 'expected a Gemini model name');
  return { model };
}

export function installPolicyExecutor(): void {
  registerBuiltinProviders();
  if (!isRegisteredProvider('agy'))
    registerProvider({
      id: 'agy',
      displayName: 'Antigravity CLI',
      builtIn: true,
      capabilities: agyCapabilities,
      credentials: antigravityCredentials,
      parseConfig: raw => parseNeonConfig(raw, 'agy'),
      factory: () => createAgyProvider(),
    });
  // prettier-ignore
  if (!isRegisteredProvider('gemini'))
    registerProvider({
      id: 'gemini', displayName: 'Gemini Neon', builtIn: true,
      capabilities: geminiCapabilities,
      credentials: antigravityCredentials,
      parseConfig: raw => parseNeonConfig(raw, 'Gemini review'),
      factory: () => wrapPolicyProvider({
        getType: () => 'gemini',
        getCapabilities: () => geminiCapabilities,
        checkCredential: () => Promise.resolve({ state: 'not_checked', source: 'native' }),
        sendQuery() { throw new Error('Gemini is available only to opted-in review nodes'); },
      }, 'gemini'),
    });
  for (const provider of ['agy', 'codex', 'claude'] as const) {
    const registration = getRegistration(provider),
      factory = nativeFactories[provider] ?? registration.factory;
    nativeFactories[provider] = factory;
    registration.factory = () => wrapPolicyProvider(factory(), provider);
  }
}

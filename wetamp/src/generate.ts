import {
  bindCoderRoutes,
  executionContract,
  executionTable,
  executionRoute,
  executionNode,
  readExecutionTable,
} from './execution';
import { assertBackgroundDispatchable, parseWorkflow } from '@archon/workflows/loader';
import { isInlineScript } from '@archon/workflows/executor-shared';
import { buildAiProfile, resolveModelSpec } from '@archon/workflows/model-validation';
import {
  isAgentNode,
  isExecNode,
  isIncludeDirective,
  isLoopGroupNode,
} from '@archon/workflows/schemas/dag-node';
import { assertComposedGateDriveable } from '@archon/workflows/utils/workflow-requirements';
// plan → $SUPERAGENT_HOME/gen/<run>/：Archon 工作流源（git 仓库）+ 工作包 brief。
// 计划文本只进 brief 文件、经绝对路径传给节点：with:/command 正文是模板，`$` 无法转义。
import * as fs from 'node:fs';
import {
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { RECOVERY_TIMEOUT_MS } from '../templates/.archon/scripts/env-precheck';
import { selectPrinciples } from '../templates/.archon/scripts/principles';
import { REASONS } from './reasons';
import { injectMemory } from './memory';
import {
  attemptPath,
  netLineInputsPath,
  CHECK_AUX_BUDGET_MS,
  PROCESS_TREE_RECOVERY_MS,
  RESOURCE_WAIT_BUDGET_S,
  environmentChecks,
  reviewRoundLimit,
  type RecoveryEvidence,
} from '../templates/.archon/scripts/sa-check';
import { archon, tail, QUERY_TIMEOUT_MS } from './archon';
import { caller, cleanEngine, coord, repoScope, runScope, type Controller } from './coord';
import { integrationNodeTimeout } from './integration';
import {
  WETAMP,
  assertSQLite,
  engineDateTime,
  home,
  loadTiers,
  effortFor,
  runAliases,
  resolveRoute,
  usesCoderWeights,
  vendorOf,
  routeState,
  type Console,
  type RouteState,
  snapshotPolicy,
  type Tiers,
} from './config';
import {
  assertReviewRouting,
  capsOf,
  coalescePlanPackages,
  GENERATED_OUTPUT_PATHS,
  milestones,
  type Caps,
  type Milestone,
  type Pkg,
  type Plan,
} from './plan';
import {
  acceptOutputFormat,
  attemptOutputFormat,
  coderOutputFormat,
  conditionalOutput,
  contextOutputFormat,
  deliveryOutputFormat,
  gateHashInput,
  output,
  publishOutputFormat,
  ref,
  reviewerOutputFormat,
  syncOutputFormat,
  untilStatus,
  type AcceptOutput,
  type CoderOutput,
  type ContextOutput,
  type DeliveryDecision,
  type DeliveryOutput,
  type PublishOutput,
  type ReviewerOutput,
  type SyncOutput,
} from './contract';

const YAML = createRequire(join(WETAMP, '..', 'packages', 'server', 'package.json'))('yaml') as {
  stringify(v: unknown, opts: Record<string, unknown>): string;
};
type Node = Record<string, unknown>;

export const GENERATED_ENGINE_SCRIPTS = ['browser-slot.sh', 'heavy-slot.sh'] as const;

/** One traversal owns hashing; callers own workflow and resident input scopes. */
function hashInputs(root: string, paths: string[], seed = ''): string {
  const hash = new Bun.CryptoHasher('sha256').update(seed);
  const add = (path: string): void => {
    hash.update(JSON.stringify(path)).update(readFileSync(join(root, path)));
  };
  const walk = (path: string): void => {
    for (const entry of readdirSync(join(root, path), { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else add(child);
    }
  };
  for (const path of paths) {
    if (statSync(join(root, path)).isDirectory()) walk(path);
    else add(path);
  }
  return hash.digest('hex');
}

/** Hash generation-time snapshots; execution-time reads through WETAMP do not require adopt. */
// prettier-ignore
export const engineHash = (root = WETAMP, policyHash = snapshotPolicy(loadTiers(join(root, 'tiers.json'))).hash): string => hashInputs(root, [
  'src/spi/policy-attempts.ts',
  'templates/.archon', 'src/generate.ts', 'src/reasons.ts', 'src/config.ts', 'src/claude-health.ts', 'src/plan.ts',
  ...GENERATED_ENGINE_SCRIPTS.map(script => `scripts/${script}`),
  'schemas/output.schema.json', 'templates/brief.md', 'tiers.json',
  'schemas/nodes', 'src/contract',
  // Lesson selection/injection and node roles freeze into generated briefs, commands and YAML.
  'src/memory.ts', 'src/board/workflow.ts', 'src/execution.ts', 'src/scope-overlap.ts',
], policyHash);
/** Shared by console restart and board refresh; includes their CLI/data consumers. */
export const residentHash = (root = WETAMP): string => hashInputs(root, ['src'], engineHash(root));

export function newRunId(now = new Date()): string {
  const time = engineDateTime(now);
  if (!time) throw new RangeError('Invalid time value');
  const ts = time.replace(/[-:]/g, '').replace(' ', '-');
  return `${ts}-${crypto.getRandomValues(new Uint16Array(1))[0].toString(16).padStart(4, '0')}`;
}

const REVIEW_IDLE_MS = 15 * 60 * 1000;

export interface Continuation {
  from: string;
  packages: string[];
  baselines?: {
    authored?: string;
    review?: string;
    checkpoints?: Partial<Record<string, ReviewCheckpoint>>;
  };
  freshDirectory?: boolean;
  evidence?: Record<string, string>;
  coded?: string[];
  recovery?: RecoveryEvidence & { admitted_by: unknown; admitted_at: string };
}
// prettier-ignore
export interface ReviewCheckpoint { gate: Record<string, unknown> & { decision: DeliveryDecision; reviewed_head: string; reviewed_diff_hash: string; ledger_file: string }; check: Record<string, unknown> & { contract_hash: string } }

const check = (id: string, deps: string[], inputs: Node, extra: Node = {}): Node => ({
  id,
  script: 'sa-check',
  runtime: 'bun',
  ...(deps.length ? { depends_on: deps } : {}),
  with: inputs,
  ...extra,
});

const declareAgentContexts = (nodes: Node[]): void => {
  for (const node of nodes) {
    if ((node.command !== undefined || node.prompt !== undefined) && node.context === undefined)
      node.context = 'fresh';
    declareAgentContexts((node.loop_group as { nodes?: Node[] } | undefined)?.nodes ?? []);
  }
};

// 与 Archon subprocess 默认值的契约由 generate.test.ts 校验；不是 CLI 查询超时。
const ARCHON_SUBPROCESS_DEFAULT_TIMEOUT_MS = 120_000;
// 子进程均有独立上界；额外 5s 仅供 Bun 启动、hash 和本地文件操作。
const CHECK_OVERHEAD_MS = 5_000;
const commandTimeout = (checks: Pkg['accept'], passes: number, setup: Pkg['accept'] = []): Node =>
  checks.length
    ? {
        timeout: Math.max(
          ARCHON_SUBPROCESS_DEFAULT_TIMEOUT_MS,
          checks.reduce((n, c) => n + c.timeout_s, 0) * passes * 1000 +
            setup.reduce((n, c) => n + c.timeout_s, 0) * 1000 +
            CHECK_AUX_BUDGET_MS +
            CHECK_OVERHEAD_MS +
            RESOURCE_WAIT_BUDGET_S * 1000 +
            PROCESS_TREE_RECOVERY_MS
        ),
      }
    : {};
// acceptOnce 串行跑全部命令，再于基线准备环境并 probe 失败命令；settle 修复后也跑 acceptOnce。
const acceptTimeout = (pkgs: Pkg[], plan: Plan): Node =>
  commandTimeout(
    pkgs.flatMap(p => p.accept),
    2,
    environmentChecks(plan)
  );

const coderAlias = (model: string, tiers: Tiers) =>
  `@sa-coder-${String(tiers.routing.coder.models.indexOf(model))}`;

/**
 * 纯函数：plan + 里程碑 → 工作流对象（黄金测试比对此结果；now 固定以得到确定的 deadline_ms）。
 * 每个里程碑：start → 逐包 code/verify/[repair]/settle → 至多 policy 轮次的 diff → review → gate（后续各轮前有 when 守卫的
 * fix）。verify 不 advance 时包内修复一次（repair），settle 复验；失败（fail）即该节点失败、run 终止，后续包与
 * 评审都不启动。验收未 advance 的轮次跳过评审，gate 按验收原因直接进入修复。未走到的轮次被条件跳过，下一里程碑以
 * none_failed_min_one_success 汇合各轮 gate；escalate 即 gate 失败、run 停下。
 * fake：AI 节点换成 bash 桩，零模型调用跑通整条 DAG——首轮评审 FAIL（一条 high），修复追加一行，第 2 轮关闭它并 PASS。
 */
export function buildWorkflow(
  plan: Plan,
  ms: Milestone[],
  run: string,
  gen: string,
  fake = false,
  now = Date.now(),
  tiers: Tiers = loadTiers(),
  carried?: Continuation,
  delivery?: import('./land').DeliveryTarget,
  engineSnapshot?: string,
  state: RouteState = routeState(tiers, plan.mode, now),
  executions = executionTable(plan, tiers),
  priorExecutions?: typeof executions
): Node {
  const engineWetamp = engineSnapshot ? join(engineSnapshot, 'wetamp') : WETAMP;
  // 只拒绝显式 deadline 已过的 plan；缺省没有交付期限。
  if (plan.deadline !== undefined && Date.parse(plan.deadline) <= now)
    throw new Error(`plan invalid: /deadline ${plan.deadline} already passed`);
  assertReviewRouting(plan);
  if (!fake) bindCoderRoutes(executions, plan, tiers, run, state, priorExecutions);
  const aliases = runAliases(plan.console ?? 'claude', tiers, plan.mode, state);
  const reviewModel = (risk: Pkg['risk']) =>
    plan.gemini_review
      ? { model: '@sa-gemini-review', mutates_checkout: false }
      : {
          retry: { on_error: 'transient' },
          model: tiers.routing.reviewer.by_risk?.[risk] ? `@sa-reviewer-${risk}` : '@sa-reviewer',
        };
  const maxRounds = reviewRoundLimit(tiers.policy);
  const evidenceScopeBase = (path: string | undefined): string | undefined => {
    if (!path) return undefined;
    for (const [candidate, json] of [
      [path, true],
      [path.replace(/\.json$/, '.scope-base'), false],
    ] as const) {
      try {
        const raw = readFileSync(candidate, 'utf8');
        const value = json ? (JSON.parse(raw) as { scope_base?: unknown }).scope_base : raw.trim();
        if (typeof value === 'string' && /^[0-9a-f]{40,64}$/.test(value)) return value;
      } catch {
        // Missing or legacy evidence falls through to the next representation.
      }
    }
    return undefined;
  };
  const carriedScopeBase =
    carried?.baselines?.authored ??
    [
      ...Object.values(carried?.evidence ?? {}),
      ...(carried?.recovery?.rounds.flatMap(round => {
        const legacy = round as Partial<typeof round>;
        return [legacy.source?.path, legacy.freeze?.path];
      }) ?? []),
    ]
      .map(evidenceScopeBase)
      .find(Boolean);
  const resuming = Boolean(
    carried &&
    (carried.freshDirectory === true ||
      carried.packages.length > 0 ||
      (carried.coded?.length ?? 0) > 0 ||
      Object.keys(carried.evidence ?? {}).length > 0 ||
      carried.recovery !== undefined ||
      Object.keys(carried.baselines?.checkpoints ?? {}).length > 0)
  );
  const execution = (id: string): Node => {
    if (fake) return {};
    const descriptor = executions[id];
    const candidate = descriptor.coder
      ? {
          ...descriptor.coder,
          effort: effortFor(
            tiers,
            descriptor.role === 'repair' ? 'repair' : 'code',
            descriptor.risk,
            descriptor.round
          ),
        }
      : executionRoute(
          tiers,
          plan.console ?? 'claude',
          plan.mode,
          descriptor,
          descriptor.role === 'review' ? [aliases['@sa-coder'].model] : [],
          state
        ).candidates[0];
    return {
      ...executionNode(descriptor, candidate),
      ...(descriptor.coder || candidate.provider === 'agy' || candidate.provider === 'grok'
        ? {
            model: descriptor.coder
              ? coderAlias(candidate.model, tiers)
              : candidate.provider === 'grok'
                ? '@sa-grok-coder'
                : '@sa-agy-coder',
          }
        : {}),
      ...(descriptor.role !== 'review' && candidate.provider === 'claude'
        ? { maxBudgetUsd: tiers.policy.coder_budget_usd.claude }
        : {}),
    };
  };
  const hotResume = (pkg: Pkg, source = `code-${pkg.id}`): Node => {
    const route = execution(`code-${pkg.id}`);
    return fake || route.context === 'fresh' ? {} : { context: { resume: source } };
  };
  const planPath = join(gen, 'plan.json');
  const policyPath = join(gen, 'policy.json');
  // fake 不查执行层台账：身份记 fake、预算不检查（桩节点没有 spend/binding）
  const ledger = fake ? {} : { archon: join(gen, 'archon') };
  const brief = (p: Pkg): string => join(gen, 'briefs', `${p.id}.md`);
  const nodes: Node[] = [
    check(
      'environment',
      [],
      { kind: 'env', plan: planPath, static_acceptance: '1', ...ledger },
      {
        // Precheck can prescribe one install and one prepare command, each with its own limit.
        timeout:
          Number(
            commandTimeout(environmentChecks(plan), 1).timeout ??
              ARCHON_SUBPROCESS_DEFAULT_TIMEOUT_MS
          ) +
          2 * RECOVERY_TIMEOUT_MS,
        retry: { max_attempts: tiers.policy.auto_retry.environment, on_error: 'all' },
      }
    ),
  ];
  const attemptInputs = (
    counter: string,
    pkg = '',
    review = '',
    gate = '',
    extra: Node = {}
  ): Node => ({
    script: 'sa-context',
    runtime: 'bun',
    with: { counter, gen, pkg, review, ...(gate ? { gate } : {}), ...extra },
  });
  const repairResourceWrappers = {
    heavy_test_wrapper: `sh -c '. "$1"; shift; heavy_exec "$@"' sh '${join(
      gen,
      '.archon/scripts/heavy-slot.sh'
    ).replaceAll("'", "'\\''")}'`,
    browser_wrapper: `sh '${join(gen, '.archon/scripts/browser-slot.sh').replaceAll("'", "'\\''")}'`,
  };
  const integrationCommand = (
    action: 'sync' | 'publish',
    milestone: string,
    extra = '',
    output = `${action}-${milestone}`
  ): string =>
    `INPUTS_ACTION=${action} INPUTS_RUN='${run}' INPUTS_MILESTONE='${milestone}' INPUTS_OUTPUT=${output} ${extra}bun '${join(
      engineWetamp,
      'src/land.ts'
    ).replaceAll("'", "'\\''")}'`;
  const integrationScript = (milestone: string, output: string): string =>
    [
      `const reviewRequired = Object.entries(process.env).some(([key, value]) => key.startsWith('INPUTS_REVIEW_') && (value === '1' || value === 'true'));`,
      `const child = Bun.spawn([process.execPath, ${JSON.stringify(
        join(engineWetamp, 'src/land.ts')
      )}], {`,
      `  env: { ...process.env, INPUTS_ACTION: 'publish', INPUTS_RUN: '${run}', INPUTS_MILESTONE: '${milestone}', INPUTS_OUTPUT: '${output}', INPUTS_REVIEW_REQUIRED: reviewRequired ? '1' : '0' },`,
      `  stdout: 'pipe', stderr: 'pipe',`,
      `});`,
      `const [stdout, stderr, exitCode] = await Promise.all([`,
      `  new Response(child.stdout).arrayBuffer(), new Response(child.stderr).arrayBuffer(), child.exited,`,
      `]);`,
      `process.stdout.write(new Uint8Array(stdout));`,
      `process.stderr.write(new Uint8Array(stderr));`,
      `if (exitCode !== 0) process.exit(exitCode);`,
      `const { closePlannedDebts } = await import(${JSON.stringify(join(engineWetamp, 'src/debt.ts'))});`,
      `closePlannedDebts(${JSON.stringify(planPath)}, '${run}', '${milestone}');`,
    ].join('\n');
  if (delivery && (!run || /[^0-9a-f-]/.test(run))) throw new Error('delivery: invalid run id');
  let after: Node = { depends_on: ['environment'] };
  let runBase = '',
    scopeBase = carriedScopeBase ?? '',
    scopeBaseNode = '';
  const signoff = (
    m: Milestone,
    gates: Node,
    target = nodes,
    attemptId = `attempt-${m.id}`
  ): Node => {
    if (m.human) {
      target.push({
        id: `human-${m.id}`,
        approval: {
          message: `Approve delivery milestone ${m.id}`,
          decisions: [{ id: 'approve' }, { id: 'reject' }],
        },
        ...gates,
        depends_on: [...((gates.depends_on as string[] | undefined) ?? []), attemptId],
      });
      // Native approval owns the decision; the absolute plan deadline still guards delivery.
      const until =
        plan.deadline === undefined ? undefined : Math.floor(Date.parse(plan.deadline) / 1000);
      target.push({
        id: `signoff-${m.id}`,
        bash:
          until === undefined
            ? 'true'
            : [
                `[ "$(date +%s)" -le ${String(until)} ] || { echo 'signoff ${
                  m.id
                }: plan deadline ${String(plan.deadline)} passed' >&2; exit 1; }`,
              ].join('\n'),
        depends_on: [`human-${m.id}`],
        when: `$human-${m.id}.output.decision == 'approve'`,
      });
      return { depends_on: [`signoff-${m.id}`] };
    }
    return gates;
  };
  // Only used before package verification or milestone acceptance, which binds evidence to HEAD.
  const syncReadyScript = (afterSync = ''): string =>
    [
      "import { existsSync } from 'node:fs';",
      "const runGit = (args: string[]) => Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' });",
      'const failure = (args: string[], p: ReturnType<typeof runGit>) =>',
      "  'git ' + args.join(' ') + ' exit=' + p.exitCode + '\\nstdout: ' + p.stdout.toString().trim() + '\\nstderr: ' + p.stderr.toString().trim();",
      'const git = (...args: string[]) => {',
      '  const p = runGit(args);',
      '  if (p.exitCode !== 0) throw new Error(failure(args, p));',
      '  return p.stdout.toString().trim();',
      '};',
      "const tip = process.env.INPUTS_TARGET_TIP ?? '';",
      "let status = process.env.INPUTS_STATUS ?? '';",
      "if (status === 'conflict') {",
      "  const ancestor = ['merge-base', '--is-ancestor', tip, 'HEAD'];",
      '  const check = runGit(ancestor);',
      '  if (check.exitCode === 1) {',
      "    const head = git('rev-parse', 'HEAD');",
      "    const missing = 'target_tip=' + tip + ' 不在 HEAD=' + head + ' 祖先链上，resolver 未完成真实合并';",
      "    const mergeHead = git('rev-parse', '--git-path', 'MERGE_HEAD');",
      "    if (existsSync(mergeHead)) throw new Error(missing + '\\n已有合并正在进行');",
      "    const merge = ['merge', '--no-edit', tip];",
      '    const result = runGit(merge);',
      '    if (result.exitCode !== 0 || existsSync(mergeHead)) {',
      "      const abort = ['merge', '--abort'];",
      '      const aborted = existsSync(mergeHead) ? runGit(abort) : null;',
      "      throw new Error(missing + '\\n' + failure(merge, result) +",
      "        (aborted && aborted.exitCode !== 0 ? '\\n' + failure(abort, aborted) : ''));",
      '    }',
      '    git(...ancestor);',
      "    console.error(JSON.stringify({ event: 'sync_auto_merge', target_tip: tip, previous_head: head, head: git('rev-parse', 'HEAD') }));",
      '  } else if (check.exitCode !== 0) throw new Error(failure(ancestor, check));',
      "  status = 'resolved';",
      '}',
      afterSync,
      "const output = { status, target_tip: tip, merge_base: git('merge-base', 'HEAD', tip), head: git('rev-parse', 'HEAD'), generation: Number(process.env.INPUTS_GENERATION) };",
      'process.stdout.write(JSON.stringify(output));',
    ].join('\n');
  const addSync = (
    target: Node[],
    m: Milestone,
    id: string,
    deps: string[],
    resumable: boolean,
    localRef = plan.base_ref
  ): string => {
    const syncHandle = output<SyncOutput>(id);
    const local = [
      `tip=$(git rev-parse --verify '${localRef.replaceAll("'", "'\\''")}^{commit}') || exit $?`,
      'base=$(git merge-base HEAD "$tip") || exit $?',
      `printf '{"status":"noop","target_tip":"%s","merge_base":"%s","head":"%s","generation":1}' "$tip" "$base" "$(git rev-parse HEAD)"`,
    ].join('\n');
    target.push({
      id,
      bash: delivery && !fake ? integrationCommand('sync', m.id, '', id) : local,
      ...(deps.length ? { depends_on: deps } : {}),
      output_format: syncOutputFormat,
    });
    const resolve = `resolve-${id}`;
    if (delivery && !fake) {
      const context = `resolve-context-${id}`;
      target.push({
        id: context,
        ...attemptInputs(attemptPath(gen, `sync/${m.id}`)),
        with: {
          counter: attemptPath(gen, `sync/${m.id}`),
          gen,
          context_node: resolve,
          context_packages: m.packages.map(p => p.id),
          ...(resumable && m.packages.length === 1
            ? { resume_context: '1', resume_source: `code-${m.packages[0].id}` }
            : {}),
        },
        depends_on: [id],
        when: `$${id}.output.status == 'conflict'`,
        output_format: contextOutputFormat,
      });
      const owner = m.packages[0];
      target.push({
        id: resolve,
        command: 'sa-repair',
        retry: { on_error: 'transient' },
        model: '@sa-coder',
        ...execution(`repair-${owner.id}`),
        ...(resumable && m.packages.length === 1 ? hotResume(owner) : {}),
        with: {
          pkg: owner.id,
          brief: brief(owner),
          hint: join(gen, 'hints', `${owner.id}.md`),
          context_node: context,
          ...(resumable && m.packages.length === 1 ? { resume_context: '1' } : {}),
          prior_work: ref.value(syncHandle),
          reason: 'sync_conflict',
          accept_log: `$ARTIFACTS_DIR/${id}.json`,
          ...repairResourceWrappers,
        },
        depends_on: [id, context],
        when: `$${id}.output.status == 'conflict'`,
        output_format: coderOutputFormat,
      });
    }
    const ready = `${id}-ready`;
    target.push({
      id: ready,
      depends_on: [id, ...(delivery && !fake ? [resolve] : [])],
      trigger_rule: 'none_failed_min_one_success',
      script: syncReadyScript(),
      runtime: 'bun',
      with: {
        target_tip: ref.required(syncHandle, 'target_tip'),
        status: ref.required(syncHandle, 'status'),
        generation: ref.required(syncHandle, 'generation'),
      },
      output_format: syncOutputFormat,
    });
    return ready;
  };
  const integrationNode = (
    m: Milestone,
    approved: Node,
    acceptInputs: Node,
    gateBindings: { round: number; node: string; carried?: boolean }[]
  ): Node => {
    const explicitReview = m.review;
    const resyncMaxRounds = maxRounds;
    const resyncBaseFile = `$ARTIFACTS_DIR/.resync-base-${m.id}`;
    const syncId = `resync-${m.id}`;
    const resolveId = `resolve-${syncId}`;
    const resolveContract = executionContract(resolveId);
    const resolveDecision = `${resolveId}-decision`;
    const syncReady = `${syncId}-ready`;
    const publishId = `publish-${m.id}`;
    const syncHandle = output<SyncOutput>(syncId);
    const readyHandle = output<SyncOutput>(syncReady);
    const resolveHandle = conditionalOutput<CoderOutput | ''>(resolveId);
    const publishHandle = output<PublishOutput>(publishId);
    const outerReviewNode =
      gateBindings.find(binding => binding.node.startsWith('review-loop-'))?.node ??
      gateBindings.at(-1)?.node;
    const gateHashes = Object.fromEntries(
      gateBindings.map(binding => [
        binding.node.startsWith('review-loop-')
          ? 'gate_sha256'
          : gateHashInput(binding.round, binding.carried).workflow,
        ref.optional(
          conditionalOutput<{ artifact_sha256: string }>(binding.node),
          'artifact_sha256',
          ''
        ),
      ])
    );
    // Nested resync loop emits one latest gate artifact per iteration.
    const integrationNodes: Node[] = [
      {
        id: syncId,
        bash: [
          `git rev-parse HEAD > "${resyncBaseFile}" || exit $?`,
          ...(delivery && !fake
            ? [integrationCommand('sync', m.id, '', syncId)]
            : [
                `tip=$(git rev-parse --verify '${plan.base_ref.replaceAll(
                  "'",
                  "'\\''"
                )}^{commit}') || exit $?`,
                'base=$(git merge-base HEAD "$tip") || exit $?',
                `printf '{"status":"noop","target_tip":"%s","merge_base":"%s","head":"%s","generation":1}' "$tip" "$base" "$(git rev-parse HEAD)"`,
              ]),
        ].join('\n'),
        timeout: integrationNodeTimeout(),
        output_format: syncOutputFormat,
      },
      ...(delivery && !fake
        ? [
            {
              id: `resolve-context-${syncId}`,
              ...attemptInputs(attemptPath(gen, `sync/${m.id}`)),
              with: {
                counter: attemptPath(gen, `sync/${m.id}`),
                gen,
                context_node: resolveContract,
                context_packages: m.packages.map(p => p.id),
              },
              depends_on: [syncId],
              when: `$${syncId}.output.status == 'conflict'`,
              output_format: contextOutputFormat,
            },
            {
              id: resolveId,
              command: 'sa-repair',
              retry: { on_error: 'transient' },
              model: '@sa-coder',
              ...execution(resolveContract),
              with: {
                pkg: m.packages[0].id,
                brief: brief(m.packages[0]),
                hint: join(gen, 'hints', `${m.packages[0].id}.md`),
                context_node: `resolve-context-${syncId}`,
                prior_work: ref.value(syncHandle),
                reason: 'sync_conflict',
                accept_log: `$ARTIFACTS_DIR/${syncId}.json`,
                ...repairResourceWrappers,
              },
              depends_on: [syncId, `resolve-context-${syncId}`],
              when: `$${syncId}.output.status == 'conflict'`,
              output_format: coderOutputFormat,
            },
            check(
              resolveDecision,
              [resolveId],
              {
                kind: 'resolveDecision',
                tag: resolveDecision,
                coder: ref.optionalValue(resolveHandle, null),
              },
              { when: `$${syncId}.output.status == 'conflict'` }
            ),
          ]
        : []),
      {
        id: syncReady,
        depends_on: [syncId, ...(delivery && !fake ? [resolveDecision] : [])],
        trigger_rule: 'none_failed_min_one_success',
        script: syncReadyScript(),
        runtime: 'bun',
        with: {
          target_tip: ref.required(syncHandle, 'target_tip'),
          status: ref.required(syncHandle, 'status'),
          generation: ref.required(syncHandle, 'generation'),
        },
        output_format: syncOutputFormat,
      },
    ];
    const resyncGroup = `resync-review-${m.id}`;
    const resyncFix = `fix-resync-${m.id}`;
    const resyncDiff = `diff-resync-${m.id}`;
    const resyncReview = `review-resync-${m.id}`;
    const resyncGate = `gate-resync-${m.id}`;
    const resyncDiffHandle = output<
      AcceptOutput & {
        artifact_path: string;
        round: number;
        context_file: string;
        prior_ledger: string;
      }
    >(resyncDiff);
    const resyncAcceptOutputFormat = {
      ...acceptOutputFormat,
      properties: {
        ...(acceptOutputFormat as { properties: Record<string, unknown> }).properties,
        round: { type: 'integer' },
        context_file: { type: 'string' },
        prior_ledger: { type: 'string' },
        review_eligible: { type: 'boolean' },
        artifact_round: { type: 'integer' },
        artifact_path: { type: 'string' },
      },
    };
    const resyncReviewHandle = conditionalOutput<ReviewerOutput>(resyncReview);
    const resyncHandoff = `handoff-resync-${m.id}`;
    const resyncFixing = `$LOOP_PREV.${resyncGate}.output.verdict == 'fix'`;
    const resyncNodes: Node[] = [
      ...(!fake
        ? [
            {
              id: resyncHandoff,
              when: resyncFixing,
              ...attemptInputs(attemptPath(gen, resyncReview), '', '', '', {
                context_node: resyncFix,
                context_packages: m.packages.map(p => p.id),
                handoff: '1',
                work_keys: delivery ? ['resolution'] : [],
                ...(delivery ? { work_resolution: ref.optionalValue(resolveHandle, null) } : {}),
                previous_fix: `$LOOP_PREV.${resyncFix}.output`,
              }),
            },
          ]
        : []),
      {
        id: resyncFix,
        ...(fake
          ? { bash: fakeEdit(m.packages[0], `fix resync ${m.id} loop`) }
          : {
              command: 'sa-fix',
              retry: { on_error: 'transient' },
              model: '@sa-coder',
              ...execution(resyncFix),
              depends_on: [resyncHandoff],
              with: {
                prior_work: `$${resyncHandoff}.output.handoff`,
                context_node: resyncHandoff,
                milestone: m.id,
                round: `$LOOP_PREV.${resyncGate}.output.next_round`,
                ledger: `$LOOP_PREV.${resyncGate}.output.ledger_file`,
                accept_log: `$LOOP_PREV.${resyncDiff}.output.log`,
                briefs: m.packages.map(brief).join(' '),
                hints: join(gen, 'hints'),
              },
            }),
        when: resyncFixing,
        output_format: coderOutputFormat,
      },
      check(
        resyncDiff,
        [resyncFix],
        {
          ...acceptInputs,
          kind: 'accept',
          base: ref.required(readyHandle, 'merge_base'),
          target_tip: ref.required(readyHandle, 'target_tip'),
          sync_generation: ref.required(readyHandle, 'generation'),
          explicit_review: explicitReview ? '1' : '0',
          acceptance_evidence: `$ARTIFACTS_DIR/accepted-${m.id}.json`,
          context_node: resyncReview,
          context_ledger: `$LOOP_PREV.${resyncGate}.output.ledger_file`,
          context_pointer: resyncReview,
          context_counter: attemptPath(gen, resyncReview),
          tag: resyncDiff,
          delta_remerge: '1',
          delta_base_file: resyncBaseFile,
          prev: `$LOOP_PREV.${resyncDiff}.output.diff_hash`,
          reviewed_diff_hash: `$LOOP_PREV.${resyncGate}.output.reviewed_diff_hash`,
          terminal: 'unless_resolved',
          sync_status: ref.required(readyHandle, 'status'),
          coder: ref.optionalValue(conditionalOutput<CoderOutput | ''>(resyncFix), ''),
          ...(delivery && !fake ? { resolution: ref.optionalValue(resolveHandle, '') } : {}),
        },
        {
          script: [
            "import { existsSync, readFileSync } from 'node:fs';",
            "const file = process.env.INPUTS_DELTA_BASE_FILE ?? '';",
            "const deltaBase = file && existsSync(file) ? readFileSync(file, 'utf8').trim() : '';",
            `const child = Bun.spawn([process.execPath, '--no-env-file', ${JSON.stringify(
              join(gen, '.archon/scripts/sa-check.ts')
            )}], {`,
            '  env: { ...process.env, INPUTS_DELTA_BASE: deltaBase },',
            "  stdout: 'inherit', stderr: 'inherit',",
            '});',
            'process.exit(await child.exited);',
          ].join('\n'),
          trigger_rule: 'all_done',
          output_format: resyncAcceptOutputFormat,
          ...acceptTimeout(m.packages, plan),
        }
      ),
      {
        id: resyncReview,
        when: `$${resyncDiff}.output.review_eligible == 'true'`,
        ...(fake
          ? { bash: fakeLoopReview(`gate-${m.id}-rresync1`) }
          : {
              command: 'sa-review-delta',
              ...reviewModel(m.risk),
              ...(!plan.gemini_review ? execution(resyncReview) : {}),
              idle_timeout: REVIEW_IDLE_MS,
              with: {
                milestone: m.id,
                risk: ref.optional(resyncDiffHandle, 'risk', ''),
                round: ref.required(resyncDiffHandle, 'round'),
                context: ref.required(resyncDiffHandle, 'context_file'),
                briefs: m.packages.map(brief).join(' '),
                accept_log: ref.optional(resyncDiffHandle, 'log', ''),
                diff: ref.optional(resyncDiffHandle, 'delta', ''),
                full_diff: ref.optional(resyncDiffHandle, 'patch', ''),
                ledger: ref.optional(resyncDiffHandle, 'prior_ledger', ''),
              },
            }),
        depends_on: [resyncDiff],
        output_format: reviewerOutputFormat,
      },
      check(
        resyncGate,
        [resyncDiff, resyncReview],
        {
          kind: 'gate',
          review: explicitReview ? '1' : ref.optional(resyncDiffHandle, 'review_required', false),
          round: ref.required(resyncDiffHandle, 'round'),
          review_node: resyncReview,
          R1: ref.optionalValue(resyncReviewHandle, null),
          C1: ref.required(resyncDiffHandle, 'artifact_path'),
          C1_HEAD: ref.optional(resyncDiffHandle, 'head', ''),
          C1_DIFF_HASH: ref.optional(resyncDiffHandle, 'diff_hash', ''),
          C1_SHA256: ref.optional(resyncDiffHandle, 'artifact_sha256', ''),
          risk: m.risk,
          milestone: m.id,
          pkgs: m.packages.map(p => p.id).join(','),
          plan: planPath,
          policy: policyPath,
          tag: resyncGate,
          ...ledger,
        },
        {
          trigger_rule: 'none_failed_min_one_success',
        }
      ),
    ];
    integrationNodes.push({
      id: resyncGroup,
      when: `$${syncReady}.output.status == 'resolved' || $${syncReady}.output.status == 'merged'`,
      depends_on: [syncReady],
      loop_group: {
        max_iterations: resyncMaxRounds,
        until_bash: `bun -e ${JSON.stringify("const v=await Bun.file(process.env.ARTIFACTS_DIR+'/gate-" + m.id + ".latest.json').json();process.exit(v.verdict==='pass'?0:1)")}`,
        nodes: resyncNodes,
      },
    });
    const approval = [
      "const status = process.env.INPUTS_STATUS ?? '';",
      "if (!['resolved', 'merged', 'noop'].includes(status)) throw new Error('integration candidate is not approved');",
    ];
    // prettier-ignore
    integrationNodes.push(
      {
        id: publishId,
        depends_on: [resyncGroup, syncReady],
        trigger_rule: 'none_failed_min_one_success',
        ...(delivery && !fake
          ? {
              script: [...approval, integrationScript(m.id, publishId)].join('\n'),
              runtime: 'bun',
              with: {
                status: ref.required(readyHandle, 'status'),
                ...gateHashes,
                resync_gate_sha256: ref.optional(
                  conditionalOutput<{ artifact_sha256: string }>(resyncGroup),
                  'artifact_sha256',
                  ''
                ),
                resync_round: ref.optional(
                  conditionalOutput<{ rounds: number }>(resyncGroup),
                  'rounds',
                  0
                ),
                target_tip: ref.required(readyHandle, 'target_tip'),
                review_explicit: explicitReview ? '1' : '0',
                review_outer: ref.optional(
                  conditionalOutput<{ review_required: boolean }>(
                    outerReviewNode ?? `gate-${m.id}-r1`
                  ),
                  'review_required',
                  false
                ),
                review_resync: ref.optional(
                  conditionalOutput<{ review_required: boolean }>(resyncGroup),
                  'review_required',
                  false
                ),
              },
            }
          : {
              script: [
                ...approval,
                "const tip = process.env.INPUTS_TARGET_TIP ?? '';",
                "const output = { status: 'published', receipt: { task: 'fake', source: tip, target: { checkout: 'fake', branch: 'fake' }, target_tip: tip, contract: 'fake', evidence: 'fake', integrated: tip, commits: [], status: 'published' } };",
                `await Bun.write(process.env.ARTIFACTS_DIR + '/${publishId}.json', JSON.stringify(output));`,
                'process.stdout.write(JSON.stringify(output));',
              ].join('\n'),
              runtime: 'bun',
              with: {
                status: ref.required(readyHandle, 'status'),
                target_tip: ref.required(readyHandle, 'target_tip'),
              },
            }),
        timeout: integrationNodeTimeout(),
        output_format: publishOutputFormat,
      }
    );
    return {
      id: `integrate-${m.id}`,
      ...approved,
      loop_group: {
        max_iterations: 3,
        until_bash: untilStatus(publishHandle, 'published'),
        nodes: integrationNodes,
      },
    };
  };
  for (const m of ms) {
    const covered = ms.slice(0, ms.indexOf(m) + 1).flatMap(k => k.packages);
    const scope_pkgs = covered.map(p => p.id).join(',');
    const syncReady = addSync(
      nodes,
      m,
      `sync-${m.id}`,
      after.depends_on as string[],
      false,
      carried?.recovery?.base ?? plan.base_ref
    );
    const syncReadyHandle = output<SyncOutput>(syncReady);
    scopeBaseNode ||= syncReady;
    runBase ||= ref.required(syncReadyHandle, 'merge_base');
    if (!resuming) scopeBase ||= ref.required(syncReadyHandle, 'head');
    let base = ref.required(syncReadyHandle, 'merge_base');
    // Milestone retries invalidate only cumulative acceptance and review/fix rounds.
    const attempt = `attempt-${m.id}`;
    nodes.push({
      id: attempt,
      ...attemptInputs(attemptPath(gen, m.id), '', '', '', { resume_counter: '1' }),
      depends_on: [syncReady],
      output_format: attemptOutputFormat,
    });
    if (carried?.recovery) {
      const e = carried.recovery,
        r = e.rounds.length,
        tag = `${m.id}-r${String(r)}`;
      const ids = m.packages.map(p => p.id).join(',');
      const rounds = Object.fromEntries(
        e.rounds.flatMap((_, i) => {
          const n = String(i + 1),
            diff = `diff-${m.id}-r${n}`;
          const diffHandle = conditionalOutput<AcceptOutput>(diff);
          return [
            [`R${n}`, 'null'],
            [`C${n}`, i + 1 === r ? `$ARTIFACTS_DIR/diff-${tag}.json` : 'null'],
            [`C${n}_HEAD`, i + 1 === r ? ref.optional(diffHandle, 'head', '') : ''],
            [`C${n}_DIFF_HASH`, i + 1 === r ? ref.optional(diffHandle, 'diff_hash', '') : ''],
            [`C${n}_SHA256`, i + 1 === r ? ref.optional(diffHandle, 'artifact_sha256', '') : ''],
          ];
        })
      );
      const common = {
        plan: planPath,
        policy: e.policy.path,
        pkgs: ids,
        scope_pkgs,
        scope_base: scopeBase,
        review_base: carried.baselines?.review ?? ref.required(syncReadyHandle, 'target_tip'),
        risk: m.risk,
        milestone: m.id,
        target_tip: ref.required(syncReadyHandle, 'target_tip'),
        sync_generation: ref.required(syncReadyHandle, 'generation'),
        ...ledger,
      };
      nodes.push(
        check(
          `diff-${tag}`,
          [syncReady, attempt],
          { ...common, kind: 'accept', base, tag: `diff-${tag}` },
          { output_format: acceptOutputFormat, ...acceptTimeout(m.packages, plan) }
        )
      );
      nodes.push(
        check(`gate-${tag}`, [`diff-${tag}`], {
          ...common,
          kind: 'gate',
          round: r,
          tag: `gate-${tag}`,
          ...rounds,
          recovery_evidence: join(gen, 'recovery-evidence.json'),
          recovery_sha256: new Bun.CryptoHasher('sha256').update(JSON.stringify(e)).digest('hex'),
          operator_id: run,
        })
      );
      nodes.push(
        integrationNode(m, signoff(m, { depends_on: [`gate-${tag}`] }), common, [
          { round: r, node: `gate-${tag}` },
        ])
      );
      after = { depends_on: [`integrate-${m.id}`] };
      continue;
    }
    let prev = syncReady;
    const rawCheckpoint = carried?.baselines?.checkpoints?.[m.id];
    // prettier-ignore
    const checkpoint = rawCheckpoint?.gate.decision && ['advance', 'debt'].includes(rawCheckpoint.gate.decision.kind) ? rawCheckpoint : undefined;
    const reviewBase =
      checkpoint?.gate.reviewed_head ??
      carried?.baselines?.review ??
      ref.required(syncReadyHandle, 'target_tip');
    const last = ms.at(-1) === m;
    for (const p of m.packages) {
      const rulerChecks = p.accept.filter(c => c.base_expect_fail?.length);
      const ruler = rulerChecks.length ? `baseline-ruler-${p.id}` : undefined;
      if (ruler)
        nodes.push(
          check(
            ruler,
            [prev],
            {
              kind: 'ruler',
              plan: planPath,
              pkgs: p.id,
              tag: ruler,
              skip: carried ? 'candidate_carried' : '',
            },
            commandTimeout(rulerChecks, 1)
          )
        );
      const packageStart = ruler ?? prev;
      const pkgAttempt = `package-attempt-${p.id}`;
      const pkgAttemptHandle = output<ContextOutput>(pkgAttempt);
      const changeInputs = {
        scope_base: scopeBase,
        target_tip: ref.required(syncReadyHandle, 'target_tip'),
      };
      const deltaBase = ref.required(output<DeliveryOutput>(prev), 'head');
      const budgetInputs =
        p.max_net_lines === undefined
          ? {}
          : {
              generated_paths: JSON.stringify(GENERATED_OUTPUT_PATHS),
            };
      nodes.push({
        id: pkgAttempt,
        ...attemptInputs(attemptPath(gen, `pkg/${p.id}`), p.id, '', '', {
          resume_counter: '1',
          ...(p.max_net_lines === undefined ? {} : { delta_base: deltaBase, ...budgetInputs }),
        }),
        depends_on: [...new Set([packageStart, scopeBaseNode])],
        output_format: contextOutputFormat,
      });
      // Carry only the initial package attempt; retries keep the native coder and hint binding.
      const resumed = carried?.packages.includes(p.id)
        ? 'carried'
        : carried?.coded?.includes(p.id)
          ? 'coded'
          : undefined;
      const carry: CoderOutput | undefined =
        resumed && carried
          ? {
              status: 'done',
              changed_files: [],
              quick_checks: [],
              notes: `${resumed} from ${carried.from}`,
              blockers: [],
              unverified: [],
              error_class: null,
              deviations: [],
              needs: [],
            }
          : undefined;
      const carriedEvidence = carried?.evidence?.[p.id]
        ? join(gen, 'carried-evidence', `${p.id}.json`)
        : undefined;
      const coder = fake
        ? { bash: fakeEdit(p, p.id) }
        : {
            command: 'sa-code',
            retry: { on_error: 'transient' },
            model: '@sa-coder',
            ...execution(`code-${p.id}`),
            // Defer pack expansion to the prompt's output-ref pass so source refs remain literal.
            with: {
              pkg: p.id,
              brief: brief(p),
              hint: join(gen, 'hints', `${p.id}.md`),
              context_node: pkgAttempt,
            },
          };
      const codeHandle = output<CoderOutput>(`code-${p.id}`);
      const conditionalCodeHandle = conditionalOutput<CoderOutput>(`code-${p.id}`);
      nodes.push({
        id: `code-${p.id}`,
        ...coder,
        depends_on: [packageStart, pkgAttempt],
        ...(carry ? { when: `$${pkgAttempt}.output.attempt != '0'` } : {}),
        output_format: coderOutputFormat,
      });
      const accept = {
        kind: 'accept',
        plan: planPath,
        policy: policyPath,
        pkgs: p.id,
        scope_pkgs,
        base,
        ...changeInputs,
        review_base: reviewBase,
        delta_base: deltaBase,
        ...(p.max_net_lines === undefined
          ? {}
          : {
              run_base: runBase,
            }),
        generated_paths: JSON.stringify(GENERATED_OUTPUT_PATHS),
        ...budgetInputs,
        sync_generation: ref.required(syncReadyHandle, 'generation'),
        risk: p.risk,
        milestone: m.id,
        ...ledger,
      };
      const verify = `verify-${p.id}`;
      const verifyHandle = conditionalOutput<AcceptOutput>(verify);
      nodes.push(
        check(
          verify,
          [`code-${p.id}`, pkgAttempt],
          {
            ...accept,
            tag: verify,
            coder: carry ? ref.optionalValue(conditionalCodeHandle, carry) : ref.value(codeHandle),
            ...(carriedEvidence
              ? {
                  carried_evidence: carriedEvidence,
                  attempt: ref.required(pkgAttemptHandle, 'attempt'),
                }
              : {}),
          },
          {
            ...(carry ? { trigger_rule: 'none_failed_min_one_success' } : {}),
            output_format: acceptOutputFormat,
            ...acceptTimeout([p], plan),
          }
        )
      );
      const repairWhen = `$${verify}.output.disposition == 'repair'`;
      const repairDeps = [verify, pkgAttempt];
      const repairContext = `repair-context-${p.id}`;
      const repairHandle = conditionalOutput<CoderOutput>(`repair-${p.id}`);
      if (!fake)
        nodes.push({
          id: repairContext,
          ...attemptInputs(attemptPath(gen, `pkg/${p.id}`)),
          with: {
            counter: attemptPath(gen, `pkg/${p.id}`),
            gen,
            context_node: `repair-${p.id}`,
            resume_context: '1',
            resume_source: `code-${p.id}`,
          },
          depends_on: repairDeps,
          when: repairWhen,
          output_format: contextOutputFormat,
        });
      nodes.push({
        id: `repair-${p.id}`,
        ...(fake
          ? { bash: fakeEdit(p, `repair ${p.id}`) }
          : {
              command: 'sa-repair',
              retry: { on_error: 'transient' },
              model: '@sa-coder',
              ...execution(`repair-${p.id}`),
              ...(tiers.routing.coder.escalate_on_repair === true &&
              executionRoute(
                tiers,
                plan.console ?? 'claude',
                plan.mode,
                executions[`repair-${p.id}`],
                [],
                state
              ).candidates.length > 1
                ? { context: 'fresh' }
                : hotResume(p)),
              with: {
                pkg: p.id,
                brief: brief(p),
                hint: join(gen, 'hints', `${p.id}.md`),
                context_node: repairContext,
                resume_context: '1',
                prior_work: carry
                  ? ref.optionalValue(conditionalCodeHandle, carry)
                  : ref.value(codeHandle),
                reason: ref.optional(verifyHandle, 'reason', null),
                accept_log: ref.optional(verifyHandle, 'log', ''),
                ...repairResourceWrappers,
              },
            }),
        depends_on: [...repairDeps, ...(!fake ? [repairContext] : [])],
        when: repairWhen,
        output_format: coderOutputFormat,
      });
      nodes.push(
        check(
          `settle-${p.id}`,
          [verify, `repair-${p.id}`, pkgAttempt],
          {
            ...accept,
            kind: 'settle',
            tag: `settle-${p.id}`,
            first: ref.optional(verifyHandle, 'disposition', 'fail'),
            repaired: ref.optionalValue(repairHandle, null),
          },
          {
            trigger_rule: 'none_failed_min_one_success',
            output_format: deliveryOutputFormat,
            ...acceptTimeout([p], plan),
          }
        )
      );
      prev = `settle-${p.id}`;
    }
    const acceptancePrev = prev;
    const reviewSyncReady = addSync(nodes, m, `sync-review-${m.id}`, [prev], true);
    const reviewSyncReadyHandle = output<SyncOutput>(reviewSyncReady);
    prev = reviewSyncReady;
    base = ref.required(reviewSyncReadyHandle, 'merge_base');
    const briefs = m.packages.map(brief).join(' ');
    const loopId = `review-loop-${m.id}`;
    const loopFix = `fix-${m.id}`;
    const loopDiff = `diff-${m.id}`;
    const loopReview = `review-${m.id}`;
    const loopGate = `gate-${m.id}`;
    const handoffOutputFormat = {
      type: 'object',
      properties: {
        attempt: { type: 'string' },
        handoff: { type: 'string' },
        replay: { type: 'boolean' },
        run_fix: { type: 'string' },
        round: { type: 'integer' },
        physical_round: { type: 'integer' },
        delta_base: { type: 'string' },
        context_ledger: { type: 'string' },
        accept_log: { type: 'string' },
        previous_diff_hash: { type: 'string' },
        persisted_fix: { type: 'string' },
        context_pack_path: { type: 'string' },
      },
      required: [
        'attempt',
        'handoff',
        'replay',
        'run_fix',
        'round',
        'physical_round',
        'delta_base',
        'context_ledger',
        'accept_log',
        'previous_diff_hash',
        'persisted_fix',
      ],
    };
    const dynamicAcceptOutputFormat = {
      ...acceptOutputFormat,
      properties: {
        ...(acceptOutputFormat as { properties: Record<string, unknown> }).properties,
        round: { type: 'integer' },
        context_file: { type: 'string' },
        active_diff: { type: 'string' },
        prior_ledger: { type: 'string' },
        carried_hit: { type: 'boolean' },
        review_eligible: { type: 'boolean' },
        artifact_round: { type: 'integer' },
        artifact_path: { type: 'string' },
      },
    };
    const loopDiffHandle = output<
      AcceptOutput & {
        round: number;
        context_file: string;
        active_diff: string;
        prior_ledger: string;
        artifact_round: number;
        artifact_path: string;
      }
    >(loopDiff);
    const loopNodes: Node[] = [];
    const handoff = `handoff-${m.id}`;
    const fixing = `$LOOP_PREV.${loopGate}.output.verdict == 'fix'`;
    if (!fake) {
      loopNodes.push({
        id: handoff,
        ...attemptInputs(attemptPath(gen, m.id), '', '', '', {
          ...ledger,
          context_node: loopFix,
          context_packages: m.packages.map(p => p.id),
          handoff: '1',
          ...(m.packages.length === 1
            ? { resume_context: '1', resume_source: `code-${m.packages[0].id}` }
            : {}),
          work_keys: m.packages.flatMap(p => [`code_${p.id}`, `repair_${p.id}`]),
          ...Object.fromEntries(
            m.packages.flatMap(p => [
              [
                `work_code_${p.id}`,
                ref.optionalValue(conditionalOutput<CoderOutput>(`code-${p.id}`), null),
              ],
              [
                `work_repair_${p.id}`,
                ref.optionalValue(conditionalOutput<CoderOutput>(`repair-${p.id}`), null),
              ],
            ])
          ),
          previous_verdict: `$LOOP_PREV.${loopGate}.output.verdict`,
          previous_ledger: `$LOOP_PREV.${loopGate}.output.ledger_file`,
          previous_head: `$LOOP_PREV.${loopGate}.output.reviewed_head`,
          previous_diff_hash: `$LOOP_PREV.${loopGate}.output.reviewed_diff_hash`,
          previous_accept_log: `$LOOP_PREV.${loopDiff}.output.log`,
          previous_fix: `$LOOP_PREV.${loopFix}.output`,
        }),
        output_format: handoffOutputFormat,
      });
    }
    loopNodes.push({
      id: loopFix,
      ...(fake
        ? { bash: fakeEdit(m.packages[0], `fix ${m.id} loop`) }
        : {
            command: 'sa-fix',
            retry: { on_error: 'transient' },
            model: '@sa-coder',
            ...execution(loopFix),
            ...(m.packages.length === 1 ? hotResume(m.packages[0]) : {}),
            depends_on: [handoff],
            with: {
              prior_work: `$${handoff}.output.handoff`,
              context_node: handoff,
              ...(m.packages.length === 1 ? { resume_context: '1' } : {}),
              milestone: m.id,
              round: `$${handoff}.output.round`,
              ledger: `$${handoff}.output.context_ledger`,
              accept_log: `$${handoff}.output.accept_log`,
              briefs,
              hints: join(gen, 'hints'),
            },
          }),
      when: fake ? fixing : `$${handoff}.output.run_fix == 'true'`,
      output_format: coderOutputFormat,
    });
    loopNodes.push(
      check(
        loopDiff,
        fake ? [loopFix] : [loopFix, handoff],
        {
          kind: 'accept',
          plan: planPath,
          policy: policyPath,
          pkgs: m.packages.map(p => p.id).join(','),
          scope_pkgs,
          base,
          scope_base: scopeBase,
          review_base: reviewBase,
          target_tip: ref.required(reviewSyncReadyHandle, 'target_tip'),
          sync_generation: ref.required(reviewSyncReadyHandle, 'generation'),
          risk: m.risk,
          milestone: m.id,
          tag: loopDiff,
          ...(checkpoint
            ? {
                checkpoint_head: checkpoint.gate.reviewed_head,
                checkpoint_diff: checkpoint.gate.reviewed_diff_hash,
                checkpoint_contract: checkpoint.check.contract_hash,
              }
            : {}),
          explicit_review: m.review ? '1' : '0',
          ...(!fake
            ? {
                round: `$${handoff}.output.round`,
                artifact_round: `$${handoff}.output.round`,
              }
            : {}),
          coder: ref.optionalValue(conditionalOutput<CoderOutput | ''>(loopFix), ''),
          ...(!fake
            ? {
                persisted_fix: `$${handoff}.output.persisted_fix`,
                replay: `$${handoff}.output.replay`,
              }
            : {}),
          delta_base: `$LOOP_PREV.${loopGate}.output.reviewed_head`,
          context_ledger: `$LOOP_PREV.${loopGate}.output.ledger_file`,
          prev: `$LOOP_PREV.${loopDiff}.output.diff_hash`,
          reviewed_diff_hash: `$LOOP_PREV.${loopGate}.output.reviewed_diff_hash`,
          ...(!fake
            ? {
                delta_base_fallback: `$${handoff}.output.delta_base`,
                context_ledger_fallback: `$${handoff}.output.context_ledger`,
                prev_fallback: `$${handoff}.output.previous_diff_hash`,
                reviewed_diff_hash_fallback: `$${handoff}.output.previous_diff_hash`,
              }
            : {}),
          acceptance_evidence: `$ARTIFACTS_DIR/${acceptancePrev}.json`,
          ...ledger,
        },
        {
          trigger_rule: fake ? 'all_done' : 'none_failed_min_one_success',
          output_format: dynamicAcceptOutputFormat,
          ...acceptTimeout(m.packages, plan),
        }
      )
    );
    const reviewWhen = `$${loopDiff}.output.review_eligible == 'true'`;
    const reviewContext = `review-context-${m.id}`;
    if (!fake)
      loopNodes.push({
        id: reviewContext,
        when: reviewWhen,
        depends_on: [loopDiff],
        ...attemptInputs(attemptPath(gen, m.id), '', loopReview, loopGate, {
          publish: `publish-${m.id}.json`,
          resume_review: '1',
          round: ref.required(loopDiffHandle, 'round'),
          artifact_round: ref.required(loopDiffHandle, 'artifact_round'),
        }),
        output_format: attemptOutputFormat,
      });
    loopNodes.push({
      id: loopReview,
      when: reviewWhen,
      ...(fake
        ? { bash: fakeLoopReview(`gate-${m.id}-r1`) }
        : {
            command: 'sa-review',
            ...reviewModel(m.risk),
            ...(!plan.gemini_review ? execution(loopReview) : {}),
            idle_timeout: REVIEW_IDLE_MS,
            with: {
              milestone: m.id,
              risk: ref.optional(loopDiffHandle, 'risk', ''),
              round: ref.required(loopDiffHandle, 'round'),
              context: ref.required(loopDiffHandle, 'context_file'),
              briefs,
              accept_log: ref.optional(loopDiffHandle, 'log', ''),
              diff: ref.optional(loopDiffHandle, 'active_diff', ''),
              full_diff: ref.optional(loopDiffHandle, 'patch', ''),
              ledger: ref.optional(loopDiffHandle, 'prior_ledger', ''),
            },
          }),
      depends_on: [fake ? loopDiff : reviewContext],
      output_format: reviewerOutputFormat,
    });
    loopNodes.push(
      check(
        loopGate,
        [loopDiff, loopReview],
        {
          kind: 'gate',
          review: m.review ? '1' : ref.optional(loopDiffHandle, 'review_required', false),
          ...(checkpoint
            ? { checkpoint_file: join(gen, 'review-checkpoints', `${m.id}.json`) }
            : {}),
          ...(!fake ? { replay: `$${handoff}.output.replay` } : {}),
          review_node: loopReview,
          round: ref.required(loopDiffHandle, 'round'),
          artifact_round: ref.required(loopDiffHandle, 'artifact_round'),
          R1: ref.optionalValue(conditionalOutput<ReviewerOutput>(loopReview), null),
          C1: ref.required(loopDiffHandle, 'artifact_path'),
          C1_HEAD: ref.optional(loopDiffHandle, 'head', ''),
          C1_DIFF_HASH: ref.optional(loopDiffHandle, 'diff_hash', ''),
          C1_SHA256: ref.optional(loopDiffHandle, 'artifact_sha256', ''),
          risk: m.risk,
          milestone: m.id,
          pkgs: m.packages.map(p => p.id).join(','),
          plan: planPath,
          policy: policyPath,
          tag: loopGate,
          ...ledger,
          next: last ? undefined : '1',
        },
        { trigger_rule: 'none_failed_min_one_success' }
      )
    );
    nodes.push({
      id: loopId,
      depends_on: [...new Set([reviewSyncReady, attempt])],
      loop_group: {
        max_iterations: maxRounds * 2,
        until_bash: `bun -e ${JSON.stringify("const v=await Bun.file(process.env.ARTIFACTS_DIR+'/gate-" + m.id + ".latest.json').json();process.exit(v.verdict==='pass'?0:1)")}`,
        nodes: loopNodes,
      },
    });
    const gates: Node = {
      depends_on: [loopId],
      trigger_rule: 'none_failed_min_one_success',
    };

    const approved = signoff(m, gates);
    const ids = m.packages.map(p => p.id).join(',');
    nodes.push(
      integrationNode(
        m,
        approved,
        {
          plan: planPath,
          policy: policyPath,
          pkgs: ids,
          scope_pkgs,
          scope_base: scopeBase,
          review_base: reviewBase,
          risk: m.risk,
          milestone: m.id,
          ...ledger,
        },
        [{ round: 1, node: loopId }]
      )
    );
    after = { depends_on: [`integrate-${m.id}`] };
  }
  declareAgentContexts(nodes);
  return {
    name: `sa-${run}`,
    description: `superagent run ${run}: ${String(plan.packages.length)} package(s), ${String(
      ms.length
    )} milestone(s)`,
    nodes,
  };
}

export function assertGeneratedWorkflow(definition: Node, background = true): void {
  const assertReferenceClosure = (nodes: Node[], enclosing = new Set<string>()): void => {
    const byId = new Map(nodes.map(node => [String(node.id), node]));
    for (const node of nodes) {
      const direct = new Set((node.depends_on as string[] | undefined) ?? []),
        upstream = new Set(enclosing),
        pending = [...direct];
      for (const id of pending) {
        if (upstream.has(id)) continue;
        upstream.add(id);
        pending.push(...((byId.get(id)?.depends_on as string[] | undefined) ?? []));
      }
      for (const value of [node.when, node.with]) {
        if (value === undefined) continue;
        const source = typeof value === 'string' ? value : JSON.stringify(value);
        for (const match of source.matchAll(/\$([A-Za-z0-9_-]+)\.output(?:\.|\b)/g)) {
          const id = match[1];
          if (id !== 'LOOP_PREV' && id !== 'INPUTS' && !upstream.has(id))
            throw new Error(`${String(node.id)}: non-upstream output reference ${id}`);
          const dependency = byId.get(id);
          if (
            value === node.when &&
            direct.has(id) &&
            dependency?.when !== undefined &&
            dependency.when !== node.when &&
            [...direct].some(dependencyId => byId.get(dependencyId)?.when === undefined) &&
            !['none_failed_min_one_success', 'all_done'].includes(String(node.trigger_rule))
          )
            throw new Error(`${String(node.id)}: skippable dependency ${id} needs trigger_rule`);
          if (
            value === node.when &&
            dependency?.when !== undefined &&
            ['none_failed_min_one_success', 'all_done'].includes(String(node.trigger_rule))
          )
            throw new Error(`${String(node.id)}: when references skippable dependency ${id}`);
        }
      }
      const group = node.loop_group as { nodes?: Node[] } | undefined;
      assertReferenceClosure(group?.nodes ?? [], upstream);
    }
  };
  const visit = (nodes: Node[]): void => {
    for (const node of nodes) {
      for (const field of ['bash', 'until_bash'] as const) {
        const source = node[field];
        if (typeof source === 'string' && /\$[A-Za-z0-9_-]+\.output(?:\.|\b)/.test(source))
          throw new Error(`generated ${field} contains an output reference: ${String(node.id)}`);
      }
      const group = node.loop_group as { nodes?: Node[] } | undefined;
      visit(group?.nodes ?? []);
    }
  };
  assertReferenceClosure(definition.nodes as Node[]);
  visit(definition.nodes as Node[]);
  const parsed = parseWorkflow(
    YAML.stringify(definition, { lineWidth: 0, aliasDuplicateObjects: true }),
    'generated.yaml',
    {
      get: () => undefined,
      list: () => [],
    }
  );
  if (parsed.workflow === null)
    throw new Error(`generated workflow invalid: ${parsed.error.error}`);
  if (background) {
    assertBackgroundDispatchable(parsed.workflow);
    assertComposedGateDriveable(parsed.workflow.nodes as never);
  }
}

export function validateGeneratedWorkflow(
  dir: string,
  workflow: string,
  runConfig: {
    aliases: Record<string, { provider: string; model: string; effort?: string }>;
    env?: Record<string, string>;
  },
  defaultProvider: string,
  background = true
): void {
  const filename = `${workflow}.yaml`;
  const parsed = parseWorkflow(
    readFileSync(join(dir, '.archon', 'workflows', workflow, filename), 'utf8'),
    filename,
    { get: () => undefined, list: () => [] },
    new Set(Object.keys(runConfig.env ?? {}))
  );
  if (parsed.workflow === null)
    throw new Error(`generated workflow invalid: ${parsed.error.error}`);
  try {
    if (background) {
      assertBackgroundDispatchable(parsed.workflow);
      assertComposedGateDriveable(parsed.workflow.nodes as never);
    }
    const profile = buildAiProfile(defaultProvider, {
      runAliases: runConfig.aliases as NonNullable<
        Parameters<typeof buildAiProfile>[1]
      >['runAliases'],
    });
    const checkNodes = (nodes: typeof parsed.workflow.nodes): void => {
      for (const node of nodes) {
        if (isIncludeDirective(node)) continue;
        if (isLoopGroupNode(node)) {
          checkNodes(node.loop_group.nodes);
          continue;
        }
        if (isAgentNode(node)) {
          if (
            node.source.kind === 'command' &&
            !existsSync(join(dir, '.archon', 'commands', `${node.source.name}.md`))
          )
            throw new Error(`Command '${node.source.name}' not found`);
          if (node.model !== undefined) resolveModelSpec(profile, node.model);
        } else if (isExecNode(node) && node.runtime !== 'sh' && !isInlineScript(node.script)) {
          const ext = node.runtime === 'uv' ? 'py' : 'ts';
          if (!existsSync(join(dir, '.archon', 'scripts', `${node.script}.${ext}`)))
            throw new Error(`Named script '${node.script}' not found`);
        }
      }
    };
    checkNodes(parsed.workflow.nodes);
  } catch (error) {
    throw new Error(
      `generated workflow invalid: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}

const CAP_TEXT: Record<Exclude<keyof Caps, 'read' | 'git' | 'mcp' | 'long_tests'>, string> = {
  network: '访问网络（curl/wget、包仓库）',
  web: '联网搜索与抓取网页（WebSearch/WebFetch）',
  install: '安装或新增依赖',
  services: '启动本地服务与容器（docker 等）',
};
const renderCaps = (c: Caps): string =>
  [
    ...Object.entries(CAP_TEXT).map(
      ([k, t]) => `- ${t}：${c[k as keyof typeof CAP_TEXT] ? '允许' : '禁止'}`
    ),
    `- 读取：${c.read === 'any' ? '整机任何非红线路径' : '只读本仓库内任务书列出的路径'}`,
    `- git：${
      c.git === 'branch' ? '本分支内任意提交、rebase、reset' : '只追加提交，不 rebase/reset/amend'
    }`,
    // Codex 把工作树根 AGENTS.md 当成更新的用户指令；项目给人工主仓的"不要提交"曾让将军提交后自报红线。
    '- 提交授权：在本 run 的 worktree 内提交是引擎要求的必需步骤；仓库 AGENTS.md/CLAUDE.md 中禁止 git commit 的条款面向人工主仓，此处不适用，不构成红线',
    '- skills/plugins/MCP：继承用户原生配置；guard 只拦凭据隐私与不可逆破坏',
  ].join('\n');

const safePath = (p: Pkg): string => p.scope.write[0].replace(/[^\w./-]/g, '_');
/** 桩编码：向包的首个写入路径追加一行并提交，输出 coder 结构。 */
// prettier-ignore
const fakeEdit = (p: Pkg, line: string): string => {
  const scenario = process.env.FAKE_CODER_SCENARIO ?? "";
  const classes: Record<string, string> = { done_with_error_class: "task", partial_green: "env", blocked_needs: "env", scope_request: "scope_violation" };
  if (scenario && ![...Object.keys(classes), "invalid_json"].includes(scenario)) throw new Error(`unknown FAKE_CODER_SCENARIO: ${scenario}`);
  const outside = "scope-request.test.ts", scope = scenario === "scope_request" && line === p.id;
  const output = { status: scenario === "partial_green" ? "partial" : scenario === "blocked_needs" || scope ? "blocked" : "done", changed_files: [safePath(p), ...(scope ? [outside] : [])], quick_checks: [], notes: "fake", blockers: [], unverified: [], error_class: scope ? "scope_violation" : scenario === "scope_request" ? null : classes[scenario] ?? null, deviations: [], needs: scope ? [{ cap: "scope_decision", why: "fixture", minimal_ask: outside }] : scenario === "blocked_needs" ? [{ cap: "network", why: "fixture", minimal_ask: "fixture" }] : [] };
  return [
    `mkdir -p "$(dirname '${safePath(p)}')" && echo '${line}' >> '${safePath(p)}'`,
    ...(scope ? [`echo '${line}' >> '${outside}'`] : []),
    `git add '${safePath(p)}'${scope ? ` '${outside}'` : ""} && git -c user.name=sa -c user.email=sa@localhost commit -qm 'fake ${line}'`,
    `echo '${scenario === "invalid_json" ? "{invalid" : JSON.stringify(output)}'`,
  ].join('\n');
};

const FAKE_BLOCKER = {
  id: 'R1-1',
  severity: 'blocker',
  file: 'fake',
  line: 1,
  failure_class: 'product',
  command: null,
};
/** 桩评审：第 1 轮 open 一条 blocker；之后按原 id 关闭并附证据（gate 只认这种关闭）。 */
const fakeLoopReview = (firstGate: string): string =>
  `if test -f "$ARTIFACTS_DIR/${firstGate}.json"; then ${fakeReview(2)}; else ${fakeReview(1)}; fi`;

const fakeReview = (r: number): string => {
  const findings =
    process.env.FAKE_CODER_SCENARIO === 'scope_request'
      ? []
      : [
          r === 1
            ? { ...FAKE_BLOCKER, status: 'open', evidence: 'fake', carry_over: false }
            : {
                ...FAKE_BLOCKER,
                status: 'closed',
                evidence: 'fake fix verified',
                carry_over: true,
              },
        ];
  const status = findings.length && r === 1 ? 'FAIL' : 'PASS';
  const out = { status, notes: 'fake', findings, fixture_confirmations: [], debt: [] };
  return `echo '${JSON.stringify(out)}'`;
};

const quote = (s: string): string => "'" + s.replaceAll("'", "'\\''") + "'";

const matchesRiskPath = (entry: string, riskPaths: readonly string[]): boolean => {
  const path = entry.replace(/(?::\d+-\d+|#[^#/\\]+)$/, '').replace(/^\.\//, '');
  return riskPaths.some(pattern => {
    const glob = new Bun.Glob(pattern.toLowerCase());
    const target = (pattern.includes('/') ? path : basename(path)).toLowerCase();
    return (
      glob.match(target) ||
      (pattern.endsWith('/**') && glob.match(`${target.replace(/\/+$/, '')}/`))
    );
  });
};

/** 单趟替换：计划文本里出现的 `{{x}}` 不会被再次展开。 */
export function renderBrief(
  p: Pkg,
  hint: string,
  caps: Caps,
  {
    test_budget,
    net_lines_budget,
    risk_paths = [],
  }: Pick<Tiers['policy'], 'test_budget' | 'net_lines_budget'> &
    Partial<Pick<Tiers['policy'], 'risk_paths'>> = loadTiers().policy
): string {
  const list = (xs: string[] | undefined): string =>
    xs?.length ? xs.map(x => `- \`${x}\``).join('\n') : '- （无）';
  const coderAccept = p.accept.filter(check => !check.resource);
  const engineAccept = p.accept.filter(check => check.resource);
  const thorough =
    p.risk === 'G2' ||
    p.review === true ||
    Boolean(p.review_reason?.trim()) ||
    p.scope.write.some(entry => matchesRiskPath(entry, risk_paths));
  const executionMode = thorough
    ? '执行模式：Thorough（高危深度核查——须核对真实调用方、生产者、持久化/恢复路径与重入/空值最小反例）'
    : '执行模式：Pragmatic（务实直达——只改点名逻辑、禁止过度防御、accept 绿灯即刻提交结束）';
  const gen = dirname(dirname(hint));
  const netLines =
    p.max_net_lines === undefined
      ? `规模参考目标（除非任务备注另有明确要求）：非测试代码净增 ≤ ${String(net_lines_budget[p.size])} 行。\n\n`
      : `净增行数上限：${String(p.max_net_lines)}。包开始后，在 worktree 根目录运行下列命令，先暂存需计入的新文件。\n\n` +
        `\`bun ${quote(join(gen, '.archon/scripts/sa-check.ts'))} net-lines ${quote(netLineInputsPath(attemptPath(gen, `pkg/${p.id}`)))}\`\n\n`;
  const vars: Partial<Record<string, string>> = {
    id: p.id,
    title: p.title,
    risk: p.risk,
    size: `${p.size}\n\n${executionMode}`,
    test_cases: String(test_budget[p.size].cases),
    test_lines: String(test_budget[p.size].lines),
    net_lines: netLines,
    goal:
      p.goal +
      (p.requirements
        ? '\n\n需求与验收映射（accept 零基索引）：\n' + JSON.stringify(p.requirements, null, 2)
        : ''),
    non_goals: p.non_goals?.length
      ? `## 明确不做（越界即违规）\n\n${p.non_goals.map(goal => `- ${goal}`).join('\n')}\n\n`
      : '',
    write: list(p.scope.write),
    read: list(p.scope.read_hint),
    accept: list(coderAccept.map(check => check.cmd)),
    engine_accept: list(engineAccept.map(check => check.cmd)),
    notes: p.notes ?? '（无）',
    caps: renderCaps(caps),
    hint,
  };
  const tpl = readFileSync(join(WETAMP, 'templates', 'brief.md'), 'utf8');
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');
}

const git = (cwd: string, ...args: string[]): void => {
  const id = ['-c', 'user.name=superagent', '-c', 'user.email=superagent@localhost'];
  const p = Bun.spawnSync(['git', ...id, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: QUERY_TIMEOUT_MS,
  });
  if (p.exitCode !== 0) throw new Error(`git ${args[0]} in ${cwd}: ${tail(p.stderr.toString())}`);
};

const COW_FALLBACK_CODES = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EINVAL', 'EPERM']);

export function copyOwnerWritable(source: string, destination: string, recursive = false): void {
  const copyFile = (src: string, dst: string): void => {
    try {
      fs.copyFileSync(src, dst, constants.COPYFILE_FICLONE);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code && !COW_FALLBACK_CODES.has(code)) throw error;
      fs.copyFileSync(src, dst);
    }
    const mode = statSync(dst).mode;
    if ((mode & 0o200) === 0) chmodSync(dst, mode | 0o200);
  };
  if (!recursive || !statSync(source).isDirectory()) {
    mkdirSync(dirname(destination), { recursive: true });
    copyFile(source, destination);
    return;
  }
  const walk = (srcDir: string, dstDir: string): void => {
    mkdirSync(dstDir, { recursive: true });
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      const src = join(srcDir, entry.name),
        dst = join(dstDir, entry.name);
      if (entry.isDirectory()) walk(src, dst);
      else copyFile(src, dst);
    }
  };
  walk(source, destination);
}

export interface Gen {
  dir: string;
  workflow: string;
  /** run-config 层（钉住的别名），经 `workflow run --config` 传入。 */
  config: string;
  engine_hash: string;
  /** Provenance only; execution still uses the installed runtime. */
  engine_commit: string;
  coder_routes?: Record<string, { vendor: Console; share_source: string }>;
}

export function deliveryControllers(
  run: string,
  repo: string
): {
  run: Controller;
  repo: Controller;
} {
  const c = coord(),
    who = caller(),
    repository = c.owner(repoScope(repo));
  if (!repository.owner) throw new Error('delivery authorization requires a repository contact');
  return {
    run: c.admit(runScope({ run_id: run, repo }), who),
    repo: { ...repository.owner, generation: repository.generation },
  };
}

/** 写 gen 目录、提交一次、`archon validate workflows`；校验失败抛错。 */
export function generate(
  plan: Plan,
  run: string,
  fake = false,
  previousHash?: string,
  carried?: Continuation,
  delivery?: import('./land').DeliveryTarget,
  engineSnapshot?: string,
  routingState?: RouteState,
  tiers = loadTiers(),
  priorExecutionPath?: string
): Gen {
  if (!carried) plan = coalescePlanPackages(plan, tiers.policy.net_lines_budget);
  const engineWetamp = engineSnapshot ? join(engineSnapshot, 'wetamp') : WETAMP;
  const engine_commit = cleanEngine();
  assertSQLite(plan.repo);
  const state = routingState ?? routeState(tiers, plan.mode);
  const policy = snapshotPolicy(tiers);
  const principlesPath = join(WETAMP, 'templates', '.archon', 'principles.md');
  let principles: string;
  try {
    principles = readFileSync(principlesPath, 'utf8');
  } catch (cause) {
    throw new Error(`cannot read required core principles: ${principlesPath}`, { cause });
  }
  const suffix =
    carried?.freshDirectory || carried?.recovery ? `continuations/${crypto.randomUUID()}` : '.';
  const dir = join(home().sa, 'gen', run, suffix);
  if (carried?.recovery) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'recovery-evidence.json'), JSON.stringify(carried.recovery));
  }
  const engine_hash = engineHash();
  if (previousHash !== undefined && existsSync(join(dir, '.archon'))) {
    let backup = join(dir, `.archon.${previousHash.slice(0, 8) || 'unknown'}`);
    if (existsSync(backup)) backup += `.${String(Date.now())}`;
    renameSync(join(dir, '.archon'), backup);
  }
  const workflow = `sa-${run}`;
  const ms = milestones(plan);
  const executions = executionTable(plan, tiers);

  const definition = buildWorkflow(
    plan,
    ms,
    run,
    dir,
    fake,
    Date.now(),
    tiers,
    carried,
    delivery,
    engineSnapshot,
    state,
    executions,
    priorExecutionPath &&
      !fake &&
      plan.packages.some(p => usesCoderWeights(tiers, p.kind, plan.mode))
      ? readExecutionTable(priorExecutionPath, plan, tiers)
      : undefined
  );
  assertGeneratedWorkflow(definition, !ms.some(m => m.human));
  const wfDir = join(dir, '.archon', 'workflows', workflow);
  for (const d of [wfDir, join(dir, 'briefs'), join(dir, 'hints')])
    mkdirSync(d, { recursive: true });
  if (carried?.baselines?.checkpoints) {
    const checkpointDir = join(dir, 'review-checkpoints');
    mkdirSync(checkpointDir, { recursive: true });
    for (const [milestone, checkpoint] of Object.entries(carried.baselines.checkpoints))
      if (checkpoint)
        writeFileSync(join(checkpointDir, `${milestone}.json`), JSON.stringify(checkpoint.gate));
  }
  if (carried?.evidence && Object.keys(carried.evidence).length) {
    const evidenceDir = join(dir, 'carried-evidence');
    mkdirSync(evidenceDir, { recursive: true });
    for (const [pkg, source] of Object.entries(carried.evidence))
      copyOwnerWritable(source, join(evidenceDir, `${pkg}.json`));
  }
  if (delivery && !fake)
    writeFileSync(
      join(dir, 'delivery-authorization.json'),
      JSON.stringify({
        ...deliveryControllers(run, plan.repo),
        sync_generation: 0,
        target_tip: delivery.head,
      })
    );
  const generatedNodes = (values: Node[]): Node[] =>
    values.flatMap(node => {
      const loop = node.loop_group as { nodes?: Node[] } | undefined;
      return [node, ...generatedNodes(loop?.nodes ?? [])];
    });
  writeFileSync(
    join(dir, 'accept-inputs.json'),
    JSON.stringify(
      generatedNodes(definition.nodes as Node[])
        .filter(n => (n.with as Node | undefined)?.kind === 'accept')
        .map(n => n.with)
    )
  );
  for (const sub of ['commands', 'scripts']) {
    copyOwnerWritable(
      join(engineWetamp, 'templates', '.archon', sub),
      join(dir, '.archon', sub),
      true
    );
  }
  for (const script of GENERATED_ENGINE_SCRIPTS)
    copyOwnerWritable(join(engineWetamp, 'scripts', script), join(dir, '.archon/scripts', script));
  // Freeze the engine-owned receipt reader into portable generated workflows.
  copyOwnerWritable(
    join(engineWetamp, 'src/spi/policy-attempts.ts'),
    join(dir, '.archon/scripts/policy-attempts.ts')
  );
  writeFileSync(join(dir, '.archon/scripts/reasons.json'), JSON.stringify(REASONS, null, 2) + '\n');
  copyOwnerWritable(join(engineWetamp, 'capabilities.json'), join(dir, 'capabilities.json'));
  writeFileSync(join(dir, '.archon', 'principles.md'), principles);
  if (!existsSync(join(dir, 'plan.json')))
    writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
  writeFileSync(join(dir, 'execution.json'), JSON.stringify(executions, null, 2) + '\n');
  writeFileSync(join(dir, 'policy.json'), JSON.stringify(policy, null, 2) + '\n');
  // sa-check 经它查本 run 的 spend/binding（F-14/F-16）；gen 目录可脱离 wetamp 安装位置被引用
  if (!fake && !existsSync(join(dir, 'archon')))
    symlinkSync(join(engineWetamp, 'bin', 'archon'), join(dir, 'archon'));
  for (const p of plan.packages) {
    writeFileSync(
      join(dir, 'briefs', `${p.id}.md`),
      selectPrinciples(principles, p.scope.write) +
        '\n' +
        renderBrief(p, join(dir, 'hints', `${p.id}.md`), capsOf(plan, p), tiers.policy)
    );
  }
  const lessons = injectMemory(plan, dir, run);
  writeFileSync(
    join(dir, 'engine.json'),
    JSON.stringify({
      engine_hash,
      engine_commit,
      workflow_hash: engine_hash,
      policy_hash: policy.hash,
      execution_contract: 1,
      fake,
      lessons,
    }) + '\n'
  );
  writeFileSync(
    join(wfDir, `${workflow}.yaml`),
    YAML.stringify(definition, {
      lineWidth: 0,
      aliasDuplicateObjects: true,
    })
  );
  writeFileSync(join(dir, '.gitignore'), 'hints/\nattempts/\n.archon.*\n');
  const config = join(dir, 'run-config.yaml');
  const aliases = runAliases(plan.console ?? 'claude', tiers, plan.mode, state);
  const lead = resolveRoute(tiers, plan.console ?? 'claude', plan.mode, 'code', 'G1', 1, [], state)
    .candidates[0];
  const neonCoder = lead.provider === 'agy' ? lead : undefined;
  const grokCoder =
    lead.provider === 'grok'
      ? lead
      : plan.mode === 'single:grok'
        ? resolveRoute(tiers, 'grok', 'single:grok', 'code', 'G1', 1, [], state).candidates[0]
        : undefined;
  const geminiOffline = state.offline?.includes('gemini');
  const gemini = plan.gemini_review && !geminiOffline ? tiers.routing.gemini?.review[0] : undefined;
  if (plan.gemini_review && !gemini)
    throw new Error(
      `Gemini review routing is unavailable${geminiOffline ? '（已下线：gemini）' : ''}`
    );
  const reviewer = (risk: Pkg['risk']) =>
    resolveRoute(
      tiers,
      plan.console ?? 'claude',
      plan.mode,
      'review',
      risk,
      1,
      [aliases['@sa-coder'].model],
      state
    ).candidates[0];
  for (const risk of ['G0', 'G1', 'G2'] as const) {
    if (tiers.routing.reviewer.by_risk?.[risk]) aliases[`@sa-reviewer-${risk}`] = reviewer(risk);
  }
  const worker = join(dir, 'codex-worker');
  writeFileSync(
    worker,
    `#!/usr/bin/env bash\nSA_POLICY_PATH=${quote(join(dir, 'policy.json'))} exec ${quote(
      join(engineWetamp, 'bin', 'codex-worker')
    )} "$@"\n`
  );
  chmodSync(worker, 0o755);
  const runConfig = {
    aliases: {
      ...aliases,
      ...Object.fromEntries(
        Object.values(executions).flatMap(({ coder }) =>
          coder
            ? [[coderAlias(coder.model, tiers), { provider: coder.provider, model: coder.model }]]
            : []
        )
      ),
      ...(neonCoder
        ? { '@sa-agy-coder': { provider: neonCoder.provider, model: neonCoder.model } }
        : {}),
      ...(grokCoder
        ? { '@sa-grok-coder': { provider: grokCoder.provider, model: grokCoder.model } }
        : {}),
      ...(gemini ? { '@sa-gemini-review': { provider: 'gemini', model: gemini } } : {}),
    },
    env: { SA_POLICY_PATH: join(dir, 'policy.json') },
    assistants: { codex: { codexBinaryPath: worker } },
  };
  const repoConfigPath = join(plan.repo, '.archon', 'config.yaml');
  const repoConfig = existsSync(repoConfigPath)
    ? (Bun.YAML.parse(readFileSync(repoConfigPath, 'utf8')) as {
        worktree?: { baseBranch?: string };
      } | null)
    : null;
  const localBase =
    !repoConfig?.worktree?.baseBranch?.trim() &&
    Bun.spawnSync(['git', 'show-ref', '--verify', '--quiet', `refs/heads/${plan.base_ref}`], {
      cwd: plan.repo,
      stderr: 'pipe',
      timeout: QUERY_TIMEOUT_MS,
    }).exitCode === 0;
  writeFileSync(config, YAML.stringify(runConfig, {}));
  // Worktree settings are permitted in repository config only.
  writeFileSync(
    join(dir, '.archon', 'config.yaml'),
    YAML.stringify(
      { ...runConfig, ...(localBase ? { worktree: { baseBranch: plan.base_ref } } : {}) },
      {}
    )
  );
  git(dir, 'init', '-q');
  const files = [
    '.archon',
    'engine.json',
    'plan.json',
    'policy.json',
    'execution.json',
    'learning.json',
    'accept-inputs.json',
    'capabilities.json',
    ...(carried?.evidence && Object.keys(carried.evidence).length ? ['carried-evidence'] : []),
    'briefs',
    '.gitignore',
    'run-config.yaml',
    'codex-worker',
  ];
  git(
    dir,
    'add',
    ...files,
    ...(fake ? [] : ['archon']),
    ...(delivery && !fake ? ['delivery-authorization.json'] : [])
  );
  const staged = Bun.spawnSync(['git', 'diff', '--cached', '--quiet'], {
    cwd: dir,
    timeout: QUERY_TIMEOUT_MS,
  });
  if (staged.exitCode === 1) git(dir, 'commit', '-qm', `superagent ${run}`);
  else if (staged.exitCode !== 0)
    throw new Error(`cannot inspect generated source index: ${String(staged.exitCode)}`);
  if (process.env.SA_ARCHON_BIN) {
    const v = archon(['validate', 'workflows', workflow, '--cwd', dir]);
    if (v.code !== 0) throw new Error(`generated workflow invalid: ${tail(v.out + v.err)}`);
  } else {
    validateGeneratedWorkflow(dir, workflow, runConfig, lead.provider, !ms.some(m => m.human));
  }
  if (cleanEngine() !== engine_commit)
    throw new Error('换版拒绝：引擎提交在生成期间变化，请重新 retry');
  const coder_routes = fake
    ? undefined
    : Object.fromEntries(
        plan.packages.map(p => {
          const descriptor = executions[`code-${p.id}`];
          const coder =
            descriptor.coder ??
            executionRoute(tiers, plan.console ?? 'claude', plan.mode, descriptor, [], state)
              .candidates[0];
          return [
            p.id,
            {
              vendor: vendorOf(coder.provider),
              share_source: descriptor.coder?.share_source ?? 'global',
            },
          ];
        })
      );
  return { dir, workflow, config, engine_hash, engine_commit, coder_routes };
}

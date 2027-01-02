import { describe, expect, spyOn, test } from 'bun:test';
import { stepRetryConfigSchema } from '@archon/workflows/schemas/retry';
import * as fs from 'node:fs';
import { existsSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertGeneratedWorkflow,
  buildWorkflow,
  copyOwnerWritable,
  engineHash,
  residentHash,
  generate,
  newRunId,
  renderBrief,
  validateGeneratedWorkflow,
} from '../src/generate';
import { selectPrinciples } from '../templates/.archon/scripts/principles';
import {
  CONSOLES,
  install,
  loadTiers,
  resolveRoute,
  runAliases,
  snapshotPolicy,
  WETAMP,
  type Console,
} from '../src/config';
import * as coord from '../src/coord';
import * as archon from '../src/archon';
import { lastJson } from '../src/archon';
import { capsOf, loadPlan, milestones, type Plan } from '../src/plan';
import {
  acceptanceNodeEnvironment,
  directAuxiliaryPreload,
  fixturePlan,
  fixtureTiers,
  gitRepo,
  fixtureEnv,
  sh,
  tmp,
} from './helpers';
import { RECOVERY_TIMEOUT_MS } from '../templates/.archon/scripts/env-precheck';
import {
  CHECK_AUX_BUDGET_MS,
  PROCESS_TREE_RECOVERY_MS,
  RESOURCE_SLOTS,
  RESOURCE_WAIT_BUDGET_S,
  acquireResource,
  checkpointMatches,
  reviewEligible,
  reviewRoundLimit,
} from '../templates/.archon/scripts/sa-check';
import {
  bindCoderRoutes,
  executionContract,
  executionForNode,
  executionTable,
} from '../src/execution';
import { attemptPath } from '../templates/.archon/scripts/sa-check';
import { evaluateCondition } from '@archon/workflows/condition-evaluator';
import {
  inputEnvVars,
  resolveNodeBindings,
  substituteNodeOutputRefs,
  type ShellInputContext,
} from '@archon/workflows/dag-executor';
import {
  collectLoopGroupSinkWarnings,
  parseWorkflow,
  validateDagStructure,
} from '@archon/workflows/loader';
import { dagNodeSchema, type DagNode } from '@archon/workflows/schemas/dag-node';
import { isInlineScript } from '@archon/workflows/executor-shared';
import type { CoderOutput } from '../src/contract';
import { REASONS } from '../src/reasons';
import reasonMirror from '../templates/.archon/scripts/reasons.json';
import { integrationLockTimeout, integrationNodeTimeout } from '../src/integration';
import { loadWorkflowRunConfigFile } from '@archon/core/config/run-config';
import { installSuperagentSpi } from '../src/spi';

const MAX_ROUNDS = reviewRoundLimit(snapshotPolicy(loadTiers()));
const RESYNC_MAX_ROUNDS = MAX_ROUNDS;
const ACCEPTANCE_FIXED_BUDGET_MS =
  CHECK_AUX_BUDGET_MS + 5_000 + RESOURCE_WAIT_BUDGET_S * 1000 + PROCESS_TREE_RECOVERY_MS;

test('single-package repair and review fixes use named session sources', () => {
  const workflow = buildWorkflow(fixture, milestones(fixture), 'resume', tmp(), false, NOW);
  const nodes = allNodesOf(workflow);
  expect(nodes.find(n => n.id === 'environment')?.with?.static_acceptance).toBe('1');
  const milestone = milestones(fixture).find(m => m.packages.length === 1)!;
  const pkg = milestone.packages[0].id;
  expect(nodes.find(n => n.id === `repair-${pkg}`)).toMatchObject({
    context: 'fresh',
  });
  expect(nodes.find(n => n.id === `fix-${milestone.id}`)).toMatchObject({
    context: { resume: `code-${pkg}` },
  });
});

test('principles keep the core for docs and both sections for open or mixed scopes', () => {
  const raw = readFileSync(join(WETAMP, 'templates/.archon/principles.md'), 'utf8');
  for (const scope of [undefined, [], ['**/*'], ['ui/view.ts', 'server/Main.java']])
    expect(selectPrinciples(raw, scope)).toBe(raw);
  expect(selectPrinciples(raw, ['docs/**/*', 'web/README.md'])).toBe(raw.split('### [FE]')[0]);
});

test('generated run aliases pass Archon strict validation across consoles and modes', async () => {
  installSuperagentSpi();
  const plan = { ...fixture, repo: gitRepo(tmp()) };
  const engine = spyOn(coord, 'cleanEngine').mockReturnValue('fixture');
  const validation = spyOn(archon, 'archon').mockReturnValue({ code: 0, out: '', err: '' });
  try {
    const modes = ['auto', 'strict', 'single:gemini', 'single:chatgpt', 'single:claude'] as const;
    const tiers = loadTiers();
    const fallback = resolveRoute(tiers, 'codex', 'single:chatgpt').candidates[0];
    for (const console of CONSOLES) {
      for (const mode of modes) {
        const run = `alias-${console}-${mode.replace(':', '-')}`;
        const { config } = generate({ ...plan, console, mode }, run);
        const { layer } = await loadWorkflowRunConfigFile(config);
        const aliases = layer.aliases ?? {};
        expect(aliases['@sa-reviewer']).toBeDefined();
        expect(aliases['@sa-reviewer-G0']).toBeDefined();
        if (mode === 'single:gemini') {
          expect(aliases['@sa-agy-coder']).toEqual({
            provider: 'agy',
            model: tiers.routing.gemini!.code![0],
          });
          expect(aliases['@sa-coder']).toMatchObject({ provider: 'codex', model: fallback.model });
          for (const [name, alias] of Object.entries(aliases))
            if (name.startsWith('@sa-reviewer')) expect(alias.model).not.toMatch(/^gemini-/);
        } else expect(aliases['@sa-agy-coder']).toBeUndefined();
      }
    }
  } finally {
    validation.mockRestore();
    engine.mockRestore();
  }
}, 60_000);

test('CONTEXT_PACK runtime code/repair/fix read fresh bounded source through stable attempt paths', () => {
  const gen = tmp(),
    repo = gitRepo(tmp());
  const p = structuredClone(fixture);
  p.packages[0].accept.push(
    { cmd: 'bun test tests/heavy.test.ts', timeout_s: 30, resource: 'heavy-test' },
    { cmd: 'bun test tests/browser.test.ts', timeout_s: 30, resource: 'browser' }
  );
  p.packages[0].scope = {
    write: ['range.ts:2-3', 'long.ts', 'new.ts'],
    read_hint: ['large.ts', 'overflow.ts', '.env.local', 'mykey.ts', '_private/file.ts'],
  };
  fs.cpSync(join(WETAMP, 'templates/.archon'), join(gen, '.archon'), { recursive: true });
  fs.copyFileSync(
    join(WETAMP, 'src/spi/policy-attempts.ts'),
    join(gen, '.archon/scripts/policy-attempts.ts')
  );
  fs.writeFileSync(join(gen, 'plan.json'), JSON.stringify(p));
  fs.writeFileSync(join(gen, 'execution.json'), JSON.stringify(executionTable(p, loadTiers())));
  fs.mkdirSync(join(gen, 'briefs'));
  fs.mkdirSync(join(gen, 'hints'));
  for (const pkg of p.packages)
    fs.writeFileSync(join(gen, 'briefs', `${pkg.id}.md`), renderBrief(pkg, '', capsOf(p, pkg, [])));
  fs.writeFileSync(join(gen, 'hints/core.md'), 'HINT_FULL_TEXT');
  const literal = '$missing.output.field `quoted` "double" $ARTIFACTS_DIR';
  fs.writeFileSync(join(repo, 'range.ts'), `excluded\n${literal}\nselected\nlast`);
  fs.writeFileSync(
    join(repo, 'long.ts'),
    Array.from({ length: 401 }, (_, i) => `line-${i + 1}`).join('\n')
  );
  fs.writeFileSync(join(repo, 'large.ts'), '中'.repeat(15000));
  fs.writeFileSync(join(repo, 'overflow.ts'), 'OVERFLOW_CONTENT'.repeat(1000));
  const nodes = allNodesOf(buildWorkflow(p, milestones(p), 'pack', gen, false, NOW));
  const prompt = (id: string, producerId: string) => {
    const producer = nodes.find(n => n.id === producerId)!;
    const run = runAttempt(producer, repo, gen);
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    expect(run.exitCode).toBe(0);
    const node = nodes.find(n => n.id === id)!;
    const template = readFileSync(
      join(WETAMP, 'templates/.archon/commands', `${node.command}.md`),
      'utf8'
    );
    expect(template).not.toContain('先读取职责证据指针');
    expect(template).not.toContain('先完整阅读任务书');
    expect(template).toContain('$$INPUTS.context_node.output.context_pack_path');
    const path = JSON.parse(run.stdout.toString()).context_pack_path;
    expect(existsSync(`${path}.no-skills.md`), 'generated provider context missing').toBe(true);
    if (producer.with?.resume_context === '1') {
      const delta = readFileSync(`${path}.resume.md`, 'utf8');
      expect(delta).toContain('## 当前差异');
      expect(delta).not.toContain('## 源码');
    }
    return readFileSync(path, 'utf8');
  };
  const attempts = nodes.filter(n => n.id.startsWith('package-attempt-'));
  const before = attempts.map(n => runAttempt(n, repo, gen).stdout.toString());
  sh('git add range.ts long.ts large.ts overflow.ts && git commit -qm candidate', repo);
  expect(attempts.map(n => runAttempt(n, repo, gen).stdout.toString())).toEqual(before);
  const calls = join(gen, 'calls'),
    starts = join(gen, 'starts'),
    input = join(gen, 'input');
  fs.writeFileSync(input, 'initial');
  const workflow = {
    name: 'stable-pack',
    description: 'Native resume invalidation',
    nodes: [
      { id: 'input', bash: `echo start >> '${starts}'; cat '${input}'`, always_run: true },
      ...attempts.flatMap((n, i) => [
        { ...n, depends_on: [i ? 'code-core' : 'input'] },
        {
          id: `code-${p.packages[i].id}`,
          depends_on: [i ? 'code-core' : 'input', n.id],
          bash: `echo ${p.packages[i].id} >> '${calls}'; cat '${input}'`,
        },
      ]),
      { id: 'gate', depends_on: ['code-api'], bash: 'exit 1' },
    ],
  };
  fs.mkdirSync(join(gen, '.archon/workflows'), { recursive: true });
  fs.writeFileSync(join(gen, '.archon/workflows/stable-pack.yaml'), Bun.YAML.stringify(workflow));
  const env = fixtureEnv({
    SUPERAGENT_HOME: join(gen, 'home'),
    ARCHON_HOME: join(gen, 'home/archon'),
  });
  const invoke = (...args: string[]) => workflowCli(repo, env, ...args);
  const ack = invoke(
    'run',
    'stable-pack',
    '--workflow-source',
    gen,
    '--cwd',
    repo,
    '--no-worktree',
    '--detach'
  );
  const runId = String(ack?.runId);
  const count = () => readFileSync(calls, 'utf8').trim().split('\n');
  const counter = attemptPath(gen, 'pkg/api');
  fs.mkdirSync(join(counter, '..'), { recursive: true });
  let resumed = false;
  for (const [index, [change, expected]] of (
    [
      [() => {}, ['core', 'api']],
      [() => sh('git commit --allow-empty -qm resume', repo), ['core', 'api']],
      [() => fs.writeFileSync(counter, '1'), ['core', 'api', 'api']],
      [
        () => fs.writeFileSync(input, 'changed upstream candidate'),
        ['core', 'api', 'api', 'core', 'api'],
      ],
    ] as const
  ).entries()) {
    change();
    if (resumed) {
      invoke('resume', runId, '--detach');
      const deadline = Date.now() + 20_000;
      while (
        (!existsSync(starts) ||
          readFileSync(starts, 'utf8').trim().split('\n').length < index + 1) &&
        Date.now() < deadline
      )
        Bun.sleepSync(10);
      expect(readFileSync(starts, 'utf8').trim().split('\n')).toHaveLength(index + 1);
    }
    resumed = true;
    expect(invoke('wait', runId, '--timeout', '20')).toMatchObject({
      attention: { kind: 'terminal', status: 'failed' },
    });
    expect(count()).toEqual([...expected]);
  }
  const code = prompt('code-core', 'package-attempt-core');
  for (const text of [
    p.packages[0].goal,
    'HINT_FULL_TEXT',
    literal,
    'selected',
    '已截断：仅前 200 行',
    '共 401 行',
    '未内联（当前 worktree 中不存在）',
    '48KB 上限',
    '不内联（仓库外或隐私路径）',
    '"cwd"',
    '"scope"',
    '"refs"',
  ])
    expect(code).toContain(text);
  expect(code).toContain('中'.repeat(15000));
  expect(code).not.toContain('OVERFLOW_CONTENT');
  expect(code).not.toContain('line-201');
  fs.writeFileSync(join(repo, 'range.ts'), 'excluded\nREPAIR_CURRENT_SOURCE\nselected\nlast');
  fs.writeFileSync(join(gen, 'hints/core.md'), 'REPAIR_CURRENT_HINT');
  const evidence: ShellInputContext['nodeOutputs'] = new Map([
    ['code-core', { state: 'completed', output: '{"changed_files":["range.ts"]}' }],
    [
      'verify-core',
      { state: 'completed', output: '{"reason":"product_failure","log":"/failure.log"}' },
    ],
  ]);
  for (const [field, expected] of Object.entries({
    prior_work: '{"changed_files":["range.ts"]}',
    reason: 'product_failure',
    accept_log: '/failure.log',
    heavy_test_wrapper: `sh -c '. "$1"; shift; heavy_exec "$@"' sh '${join(gen, '.archon/scripts/heavy-slot.sh')}'`,
    browser_wrapper: `sh '${join(gen, '.archon/scripts/browser-slot.sh')}'`,
  })) {
    const binding = nodes.find(n => n.id === 'repair-core')!.with![field] as
      | string
      | { from: string };
    expect(
      substituteNodeOutputRefs(typeof binding === 'string' ? binding : binding.from, evidence)
    ).toBe(expected);
  }
  const repair = prompt('repair-core', 'repair-context-core');
  expect(repair).toContain('REPAIR_CURRENT_SOURCE');
  expect(repair).toContain('REPAIR_CURRENT_HINT');
  expect(repair).not.toContain(literal);
  const repairTemplate = readFileSync(
    join(WETAMP, 'templates/.archon/commands/sa-repair.md'),
    'utf8'
  );
  expect(repairTemplate).toContain('只用测试工具原生选择器定向重跑失败用例');
  expect(repairTemplate).toContain('$INPUTS.heavy_test_wrapper');
  expect(repairTemplate).toContain('$INPUTS.browser_wrapper');
  const handoff = nodes.find(n => n.id === 'handoff-m1')!;
  handoff.with!.work_keys = [];
  handoff.with!.previous_fix = '';
  expect(prompt('fix-m1', handoff.id)).toContain('REPAIR_CURRENT_SOURCE');
  const fake = nodesOf(buildWorkflow(p, milestones(p), 'pack', gen, true, NOW));
  expect(fake.find(n => n.id === 'code-core')!.bash).toBeDefined();
  expect(fake.some(n => n.id === 'repair-context-core')).toBe(false);
}, 30_000);

const fixture = JSON.parse(
  readFileSync(join(import.meta.dir, 'fixtures', 'plan-two-pkgs.json'), 'utf8')
) as Plan;
const NOW = Date.parse('2026-10-09T00:00:00Z');
test('Gemini defaults to Codex coding and reviews independently', () => {
  const tiers = loadTiers();
  const neon = tiers.routing.gemini!.code!;
  const coders = ['gpt-6.2-sol', 'gpt-5.6-sol', 'gpt-6.1-sol'];
  const models = (...args: Parameters<typeof resolveRoute>) =>
    resolveRoute(...args).candidates.map(candidate => candidate.model);
  const degraded = {
    budget: { degraded: true, notice: '' },
    claude: { state: 'up' as const, probe_failures: 0 },
  };
  expect(models(tiers, 'gemini', 'strict', 'repair')).toEqual(coders);
  expect(models(tiers, 'gemini', 'single:gemini')).toEqual(neon);
  expect(models(tiers, 'gemini', 'auto', 'review', 'G0', 1, [...neon, coders[1]])).toEqual([
    'claude-opus-5-6',
    'gpt-6-astra',
    'claude-fable-5-2',
  ]);
  const unavailable = {
    budget: { degraded: false, notice: '' },
    claude: { state: 'down' as const, probe_failures: 0 },
  };
  for (const state of [degraded, unavailable]) {
    expect(models(tiers, 'gemini', 'auto', 'command', 'G1', 1, [], state)).toEqual(
      tiers.routing.commander.by_console.gemini!
    );
    expect(models(tiers, 'gemini', 'auto', 'code', 'G1', 1, [], state)).toEqual(coders);
    expect(models(tiers, 'gemini', 'auto', 'review', 'G0', 1, [...neon, coders[1]], state)).toEqual(
      ['gpt-6-astra']
    );
  }
  for (const [client, commanders, reviewers] of [
    [
      'claude',
      ['claude-fable-5-2', 'claude-opus-5-6'],
      ['claude-opus-5-6', 'gpt-5.6-sol', 'gpt-6-astra', 'claude-fable-5-2', 'claude-opus-5'],
    ],
    ['codex', ['gpt-6-astra', 'gpt-6.2-sol'], ['gpt-5.6-sol', 'gpt-6-astra']],
  ] as const) {
    expect(models(tiers, client, 'auto', 'command')).toEqual([...commanders]);
    expect(models(tiers, client)).toEqual(coders);
    expect(models(tiers, client, 'auto', 'review')).toEqual([...reviewers]);
  }
  const plan = { ...fixture, console: 'gemini' as const };
  const workflow = buildWorkflow(plan, milestones(plan), 'golden-0001', '/GEN', false, NOW, tiers);
  expect(workflow.nodes).toContainEqual(
    expect.objectContaining({
      id: 'code-core',
      model: '@sa-coder',
    })
  );
});

const legacyTiers = () => {
  const tiers = loadTiers();
  return tiers;
};
const build = (fake: boolean, plan = fixture): unknown =>
  JSON.parse(
    JSON.stringify(
      buildWorkflow(plan, milestones(plan), 'golden-0001', '/GEN', fake, NOW, legacyTiers())
    )
  );
type N = {
  id: string;
  loop_group?: { nodes: N[]; max_iterations: number; until_bash: string };
  always_run?: boolean;
  command?: string;
  script?: string;
  bash?: string;
  depends_on?: string[];
  trigger_rule?: string;
  when?: string;
  timeout?: number;
  idle_timeout?: number;
  model?: string;
  provider?: string;
  context?: 'fresh' | { resume: string };
  approval?: { message: string; decisions?: { id: string }[] };
  retry?: { max_attempts?: number; on_error: string };
  maxBudgetUsd?: number;
  with?: Record<string, unknown>;
};
const nodesOf = (w: unknown): N[] => (w as { nodes: N[] }).nodes;
const allNodesOf = (w: unknown): N[] => {
  const walk = (nodes: N[]): N[] =>
    nodes.flatMap(node => [
      node,
      ...walk((node as N & { loop_group?: { nodes: N[] } }).loop_group?.nodes ?? []),
    ]);
  return walk((w as { nodes: N[] }).nodes);
};
const validNodes = (nodes: N[]) =>
  nodes.map(n => (n.command ? dagNodeSchema.parse(n) : (n as DagNode)));
// prettier-ignore
test('generated resync decision gates resolver self-reports', () => {
  const art = tmp(), delivery = { checkout: '/target', branch: 'delivery-target', head: 'a'.repeat(40) };
  const workflow = buildWorkflow(fixture, milestones(fixture), 'de1e-0001', art, false, NOW, loadTiers(), undefined, delivery);
  const node = dagNodeSchema.parse(allNodesOf(workflow).find(n => n.id === 'resolve-resync-m1-decision'));
  if (!('script' in node)) throw new Error('expected a script node');
  const script = join(WETAMP, 'templates/.archon/scripts', `${node.script}.ts`);
  const needs = [{ cap: 'environment', why: 'missing tool', minimal_ask: 'install tool' }];
  for (const [coder, reason, ignored] of [
    [{ status: 'done', error_class: 'task', blockers: [], needs: [] }, null, true],
    [{ status: 'partial', error_class: null, blockers: ['unresolved'] }, 'coder_partial', undefined],
    [{ status: 'blocked', needs }, 'coder_needs', undefined],
    [{ status: 'done', needs }, 'coder_needs', undefined],
    [null, 'coder_partial', undefined],
  ] as const) {
    const env = inputEnvVars(node, {
      workflowRun: { id: 'resync', user_message: '', metadata: {} },
      artifactsDir: art, stateDir: art, baseBranch: '', docsDir: '',
      nodeOutputs: new Map(coder ? [['resolve-resync-m1', {
        state: 'completed', output: JSON.stringify(coder), structuredOutput: coder,
      }]] : [['resolve-resync-m1', { state: 'skipped', output: '', cause: { kind: 'condition', expr: '' } }]]),
    });
    const run = Bun.spawnSync([process.execPath, '--no-env-file', 'run', script], {
      env: { ...process.env, ...env, ARTIFACTS_DIR: art }, stdout: 'pipe', stderr: 'pipe',
    });
    const out = JSON.parse(run.stdout.toString());
    expect(out).toMatchObject({ reason, disposition: reason ? 'fail' : 'advance' });
    expect({ exit: run.exitCode, ignored: out.error_class_ignored }).toEqual({ exit: reason ? 1 : 0, ignored });
    expect(out.decision.needs).toEqual(coder && 'needs' in coder ? coder.needs : []);
    expect(JSON.parse(readFileSync(join(art, `${node.id}.json`), 'utf8'))).toEqual(out);
  }
});
test('every generated delivery agent node resolves to a frozen execution contract', () => {
  const tiers = fixtureTiers();
  const workflow = buildWorkflow(
    fixture,
    milestones(fixture),
    'c0ffee-0001',
    '/GEN',
    false,
    NOW,
    tiers,
    undefined,
    { checkout: '/target', branch: 'target', head: 'a'.repeat(40) }
  );
  const agents = allNodesOf(workflow).filter(node => node.command);
  expect(agents.map(node => node.id)).toEqual(
    expect.arrayContaining([
      'resolve-resync-m1',
      'fix-resync-m1',
      'review-resync-m1',
      'resolve-sync-review-m1',
    ])
  );
  const table = executionTable(fixture, tiers);
  for (const { id } of agents)
    expect(() => executionForNode(table, executionContract(id), tiers)).not.toThrow();
});
test('integration nodes reserve non-lock work beyond the lock wait budget', () => {
  const integration = allNodesOf(
    buildWorkflow(fixture, milestones(fixture), 'deadline', '/GEN', false, NOW)
  );
  for (const id of ['resync-m1', 'publish-m1'])
    expect(integration.find(node => node.id === id)?.timeout).toBe(integrationNodeTimeout());
  expect(integrationNodeTimeout()).toBeGreaterThan(integrationLockTimeout());
});
test('Claude coder nodes use the policy cost cap while Codex and review nodes stay uncapped', () => {
  for (const console of ['codex', 'claude'] as const) {
    const mode = console === 'claude' ? 'single:claude' : 'single:chatgpt';
    const plan = { ...fixture, console, mode } as Plan;
    const workflow = buildWorkflow(plan, milestones(plan), 'no-quota', '/GEN', false, NOW);
    const nodes = allNodesOf(workflow);
    const ai = nodes.filter(node => node.command && /^(code|repair|fix|review)-/.test(node.id));
    expect(ai.length).toBeGreaterThan(0);
    for (const prefix of ['code', 'repair', 'fix', 'review'])
      expect(ai.some(node => node.id.startsWith(`${prefix}-`))).toBe(true);
    for (const node of ai) {
      expect(node.retry).toEqual({ on_error: 'transient' });
      expect(stepRetryConfigSchema.parse(node.retry)).toEqual({
        max_attempts: 2,
        on_error: 'transient',
      });
    }
    for (const node of ai) {
      const isCoder = /^(code|repair|fix)-/.test(node.id);
      expect(node.maxBudgetUsd).toBe(
        console === 'claude' && isCoder ? loadTiers().policy.coder_budget_usd.claude : undefined
      );
    }
    const publish = allNodesOf(workflow).filter(node => node.id.startsWith('publish'));
    expect(publish.length).toBeGreaterThan(0);
    for (const node of publish) expect(node.retry).toBeUndefined();
    for (const node of nodes.filter(node => node.bash)) expect(node.retry).toBeUndefined();
  }
});
test('BASE_RULER is opt-in before coding and skips carried candidates', () => {
  const p = structuredClone(fixture);
  p.packages[0].accept[0] = {
    ...p.packages[0].accept[0],
    report: { junit: 'junit.xml' },
    base_expect_fail: ['suite::target'],
  };
  const fresh = nodesOf(buildWorkflow(p, milestones(p), 'ruler', '/GEN', false, NOW));
  expect(fresh.find(n => n.id === 'baseline-ruler-core')).toMatchObject({
    depends_on: ['sync-m1-ready'],
    with: { kind: 'ruler', pkgs: 'core', skip: '' },
  });
  expect(fresh.find(n => n.id === 'code-core')?.depends_on).toContain('baseline-ruler-core');
  expect(fresh.some(n => n.id === 'baseline-ruler-api')).toBe(false);
  const carried = nodesOf(
    buildWorkflow(p, milestones(p), 'ruler', '/GEN', false, NOW, fixtureTiers(), {
      from: 'old',
      packages: ['core'],
    })
  );
  expect(carried.find(n => n.id === 'baseline-ruler-core')?.with?.skip).toBe('candidate_carried');
});

test('BASE_RULER declaration requires a cached JUnit report', () => {
  for (const patch of [{ report: undefined }, { report: { junit: 'junit.xml' }, cache: false }]) {
    const root = tmp(),
      path = fixturePlan(root, gitRepo(root), value => {
        const pkg = (value as { packages: Plan['packages'] }).packages[0];
        Object.assign(pkg.accept[0], patch, { base_expect_fail: ['suite::target'] });
      });
    expect(() => loadPlan(path, [root])).toThrow('plan invalid');
  }
});

describe.serial('NO_QUOTA bash nodes ignore inherited BASH_ENV startup failures', () => {
  let repo = '',
    marker = '',
    runId = '';
  let env: NodeJS.ProcessEnv = {};
  const invoke = (...args: string[]) => workflowCli(repo, env, ...args);

  test('starts the isolated bash workflow', () => {
    const root = tmp();
    repo = gitRepo(join(root, 'repo'));
    const startup = join(root, 'startup.sh');
    marker = join(root, 'rc-loaded');
    fs.writeFileSync(startup, `touch '${marker}'\nexit 91\n`);
    const workflows = join(repo, '.archon', 'workflows');
    fs.mkdirSync(workflows, { recursive: true });
    fs.writeFileSync(
      join(workflows, 'no-quota.yaml'),
      Bun.YAML.stringify({
        name: 'no-quota',
        description: 'Bash startup isolation regression',
        nodes: [{ id: 'probe', bash: 'printf success' }],
      })
    );
    sh('git add .archon && git commit -qm fixture', repo);
    env = {
      ...fixtureEnv(),
      BASH_ENV: startup,
      SUPERAGENT_HOME: join(root, 'home'),
      ARCHON_HOME: join(root, 'home/archon'),
    };
    const ack = invoke(
      'run',
      'no-quota',
      '--workflow-source',
      repo,
      '--cwd',
      repo,
      '--no-worktree',
      '--detach'
    );
    runId = String(ack?.runId);
    expect(runId).not.toBe('undefined');
  });

  test('waits for completion without loading BASH_ENV', () => {
    const waited = invoke('wait', runId, '--timeout', '20');
    expect(waited).toMatchObject({ attention: { status: 'completed' } });
    const view = invoke('get', runId);
    expect(view).toMatchObject({ status: 'completed' });
    expect(existsSync(marker)).toBe(false);
  });
});

const workflowCli = (cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      '--no-env-file',
      join(WETAMP, 'src/coord/archon-entry.ts'),
      'workflow',
      ...args,
      '--json',
    ],
    { cwd, env, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 }
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return lastJson(result.stdout.toString());
};

const runAttempt = (node: N, cwd: string, artifacts: string) =>
  Bun.spawnSync(
    [process.execPath, '--no-env-file', 'run', join(artifacts, '.archon/scripts/sa-context.ts')],
    {
      cwd,
      env: {
        ...process.env,
        ARTIFACTS_DIR: artifacts,
        ...Object.fromEntries(
          Object.entries(node.with!).map(([k, v]) => [
            `INPUTS_${k.toUpperCase()}`,
            Array.isArray(v) ? JSON.stringify(v) : String(v),
          ])
        ),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );

test('completed review context replay keeps stale refs fail-closed only for unfinished rounds', () => {
  const gen = tmp(),
    repo = gitRepo(tmp()),
    artifacts = tmp(),
    counter = join(gen, 'attempt');
  fs.cpSync(join(WETAMP, 'templates/.archon'), join(artifacts, '.archon'), { recursive: true });
  fs.copyFileSync(
    join(WETAMP, 'src/spi/policy-attempts.ts'),
    join(artifacts, '.archon/scripts/policy-attempts.ts')
  );
  fs.writeFileSync(counter, '0');
  const reviewedHead = sh('git rev-parse HEAD', repo).trim();
  const frozen = join(artifacts, 'frozen.json');
  fs.writeFileSync(
    frozen,
    JSON.stringify({
      node: 'review-m1',
      refs: { head: reviewedHead },
      carry_over: 'unknown',
    })
  );
  fs.writeFileSync(
    join(artifacts, 'review-m1.context.json'),
    JSON.stringify({ path: frozen, attempt: 0 })
  );
  const node: N = {
    id: 'review-context-m1-r1',
    with: { counter, gen, review: 'review-m1', gate: 'gate-m1' },
  };
  expect(runAttempt(node, repo, artifacts).exitCode).toBe(1);
  fs.writeFileSync(
    join(artifacts, 'gate-m1.json'),
    JSON.stringify({ reviewed_head: reviewedHead, verdict: 'pass' })
  );
  expect(runAttempt(node, repo, artifacts).exitCode).toBe(0);
  fs.writeFileSync(counter, '1');
  expect(runAttempt(node, repo, artifacts).exitCode).toBe(1);
  fs.writeFileSync(counter, '0');
  sh('git -c user.name=t -c user.email=t@l commit --allow-empty -qm drift', repo);
  expect(runAttempt(node, repo, artifacts).exitCode).toBe(1);
});

test.each([false, true])(
  'approval resume preserves review attempts while failed reviews refresh context (retry=%s)',
  retry => {
    const root = tmp(),
      repo = gitRepo(join(root, 'repo')),
      source = join(root, 'source'),
      counter = join(root, 'attempt'),
      attemptCalls = join(root, 'attempt-calls'),
      setupCalls = join(root, 'setup-calls'),
      reviewCalls = join(root, 'review-calls'),
      allowReview = join(root, 'allow-review');
    fs.mkdirSync(join(source, '.archon', 'workflows'), { recursive: true });
    fs.writeFileSync(counter, '0');
    fs.writeFileSync(
      join(source, '.archon', 'workflows', 'review-resume.yaml'),
      Bun.YAML.stringify({
        name: 'review-resume',
        description: 'Review attempt resume contract',
        nodes: [
          { id: 'attempt-m1', bash: `cat '${counter}'`, always_run: true },
          { id: 'diff-m1-r1', bash: 'printf stable', depends_on: ['attempt-m1'] },
          {
            id: 'attempt-review-m1-r1',
            bash: `echo attempt >> '${attemptCalls}'; printf prepared`,
            depends_on: ['diff-m1-r1', 'attempt-m1'],
          },
          {
            id: 'review-context-m1-r1',
            bash: `echo setup >> '${setupCalls}'; printf prepared`,
            always_run: true,
            depends_on: ['attempt-review-m1-r1'],
          },
          {
            id: 'review-m1',
            bash: `echo review >> '${reviewCalls}'; test -f '${allowReview}'`,
            depends_on: ['review-context-m1-r1'],
          },
          ...(retry
            ? []
            : [
                {
                  id: 'human-m1',
                  approval: { message: 'Approve review' },
                  depends_on: ['review-m1'],
                },
              ]),
        ],
      })
    );
    if (!retry) fs.writeFileSync(allowReview, '1');
    const env = fixtureEnv({
      SUPERAGENT_HOME: join(root, 'home'),
      ARCHON_HOME: join(root, 'home/archon'),
    });
    const invoke = (...args: string[]) => workflowCli(repo, env, ...args);
    const ack = invoke(
      'run',
      'review-resume',
      '--workflow-source',
      source,
      '--cwd',
      repo,
      '--no-worktree',
      '--detach'
    );
    const id = String(ack?.runId);
    invoke('wait', id, '--timeout', '20');
    if (retry) {
      fs.writeFileSync(allowReview, '1');
      invoke('resume', id, '--detach');
    } else invoke('approve', id, '--detach');
    invoke('wait', id, '--timeout', '20');
    const count = (path: string) => readFileSync(path, 'utf8').trim().split('\n').length;
    expect(count(attemptCalls)).toBe(1);
    expect(count(setupCalls)).toBe(2);
    expect(count(reviewCalls)).toBe(retry ? 2 : 1);
  },
  30_000
);

test('RECOVERY_CONTINUATION generates acceptance and gate without AI nodes', () => {
  const p = structuredClone(fixture);
  p.packages = [p.packages[0]];
  p.packages[0].signoff = 'human';
  const recovery = {
    base: 'a'.repeat(40),
    policy: { path: '/ORIGINAL/policy.json' },
    rounds: Array.from({ length: 4 }, () => ({})),
  } as import('../templates/.archon/scripts/sa-check').RecoveryEvidence;
  const nodes = nodesOf(
    buildWorkflow(p, milestones(p), 'original-id', '/GEN', false, NOW, loadTiers(), {
      from: 'old-failed',
      packages: [],
      recovery: { ...recovery, admitted_by: 'owner', admitted_at: 'now' },
    })
  );
  expect(nodes.some(n => /^(code|repair|fix|review)-/.test(n.id))).toBe(false);
  expect(nodes.some(n => n.command)).toBe(false);
  const accept = nodes.find(n => n.with?.kind === 'accept')!;
  expect(accept.with?.policy).toBe('/ORIGINAL/policy.json');
  expect(nodes.find(n => n.id === 'sync-m1')?.bash).toContain(recovery.base);
  const gate = nodes.find(n => n.with?.kind === 'gate')!;
  expect(gate.with?.round).toBe(4);
  expect(gate.with?.C3).toBe('null');
  expect(gate.with?.C4).toBe(`$ARTIFACTS_DIR/${accept.id}.json`);
  expect(gate.with?.operator_id).toBe('original-id');
  expect(nodes.find(n => n.id.startsWith('human-'))?.depends_on).toEqual([gate.id, 'attempt-m1']);
  expect(nodes.at(-1)?.id).toBe('integrate-m1');
});

test('SCOPE_BASE is fixed across dependencies and restored from carried acceptance', () => {
  const p = structuredClone(fixture);
  p.packages[1].deps = [p.packages[0].id];
  const fresh = nodesOf(buildWorkflow(p, milestones(p), 'fresh', '/GEN', false, NOW));
  const verifies = fresh.filter(n => n.id.startsWith('verify-'));
  expect(verifies.map(n => n.with?.scope_base)).toEqual([
    '$sync-m1-ready.output.head',
    '$sync-m1-ready.output.head',
  ]);
  const root = tmp(),
    evidence = join(root, 'accepted.json'),
    start = 'b'.repeat(40);
  fs.writeFileSync(evidence, '{}');
  fs.writeFileSync(evidence.replace(/\.json$/, '.scope-base'), start);
  const adopted = nodesOf(
    buildWorkflow(p, milestones(p), 'adopted', '/GEN', false, NOW, loadTiers(), {
      from: 'old',
      packages: [p.packages[0].id],
      baselines: { review: 'a'.repeat(40) },
      evidence: { [p.packages[0].id]: evidence },
    })
  );
  expect(
    adopted.filter(n => n.with?.kind === 'accept').every(n => n.with?.scope_base === start)
  ).toBeTrue();
  expect(
    adopted
      .filter(n => n.with?.kind === 'accept')
      .every(n => n.with?.review_base === 'a'.repeat(40))
  ).toBeTrue();
  const chained = allNodesOf(
    buildWorkflow(
      p,
      milestones(p),
      'chained',
      '/GEN',
      false,
      NOW,
      loadTiers(),
      { from: 'previous', packages: [], baselines: { review: start } },
      undefined,
      undefined
    )
  );
  expect(chained.find(n => n.id === 'diff-resync-m1')?.with?.review_base).toBe(start);
  expect(
    chained.filter(n => n.with?.kind === 'accept').every(n => n.with?.review_base === start)
  ).toBeTrue();
  expect(chained.find(n => n.id === 'baseline-ruler-core')?.with?.skip).not.toBe(
    'candidate_carried'
  );
  const coded = nodesOf(
    buildWorkflow(p, milestones(p), 'coded', '/GEN', false, NOW, loadTiers(), {
      from: 'old',
      packages: [],
      coded: [p.packages[0].id],
      evidence: {},
    })
  );
  expect(
    coded.filter(n => n.with?.kind === 'accept').every(n => n.with?.scope_base === '')
  ).toBeTrue();
});

test('review guidance and generated reason registry use their typed owners', () => {
  expect(reasonMirror).toEqual(REASONS);
  expect(REASONS).toContainEqual(expect.objectContaining({ code: 'reclaim_pending' }));
  expect(REASONS).toContainEqual(expect.objectContaining({ code: 'false_handback' }));
  for (const name of ['sa-review.md', 'sa-review-delta.md']) {
    const guidance = readFileSync(
      join(import.meta.dir, '../templates/.archon/commands', name),
      'utf8'
    );
    expect(guidance).toContain('output schema');
    expect(guidance).not.toContain('product | test_env');
    expect(guidance).toContain('最后一条回复只输出');
    expect(guidance).toContain('会使冒烟/验收命令失败');
    expect(guidance).toMatch(/high\/medium\/low[ ）]一律写入 `debt`/);
    expect(guidance).not.toContain('G2 的遗留 high');
    expect(guidance.includes('`full_diff`')).toBe(name === 'sa-review-delta.md');
    expect(guidance.includes('`carry_over` 在增量轮')).toBe(name === 'sa-review-delta.md');
  }
  for (const name of ['sa-code.md', 'sa-repair.md', 'sa-fix.md']) {
    const guidance = readFileSync(
      join(import.meta.dir, '../templates/.archon/commands', name),
      'utf8'
    );
    expect(guidance).toContain('过程中正常调用工具');
    expect(guidance).toContain('验收（冒烟/行为测试）通过且核心目标达成即交付');
    expect(guidance).toContain('最后一条回复只输出');
    expect(guidance).not.toMatch(/^\u53ea输出符合 output_format/m);
  }
});

test('coder command templates share the same scope decision rules', () => {
  const heading = '\n## 何时需要范围裁决\n';
  const rules = ['sa-code', 'sa-repair', 'sa-fix'].map(command => {
    const prompt = readFileSync(join(WETAMP, `templates/.archon/commands/${command}.md`), 'utf8');
    expect(prompt).not.toContain('净增行数上限与目标冲突');
    expect(prompt).not.toContain('越界改动提交且验收全绿后');
    const sections = prompt.split(heading);
    expect(sections).toHaveLength(2);
    return sections[1];
  });
  expect(rules).toEqual([rules[0], rules[0], rules[0]]);
  for (const requirement of [
    '净增行数上限永远不构成停下或申报 `scope_decision` 的理由',
    '超限只记录 advisory',
    '验收所需的关联测试、锁文件或必要越界文件可直接做最小化修改',
    '勿报 `scope_decision`',
    '卡片或 hint 已授权的事项',
    '附录与代码细节不一致但能按最简解释完成的事项',
    '复用原语或上游代码的既有问题',
    '运行时不再因 `scope.write` 越界挂起或阻断验收',
    '仅当任务契约自身存在无法调和的硬约束矛盾且有实际反例时',
    '`error_class: plan_invalid`',
  ])
    expect(rules[0]).toContain(requirement);
});

test('repair templates classify fixture failures by ownership', () => {
  for (const command of ['sa-repair', 'sa-fix']) {
    const prompt = readFileSync(join(WETAMP, `templates/.archon/commands/${command}.md`), 'utf8');
    expect(prompt).toContain(
      '本包改动使授权写入范围内的测试数据、夹具或截图遮罩/基线失效时，就地更新这些测试资产'
    );
    expect(prompt).toContain('与本包改动无关的既有测试资产、环境或基线问题不修');
  }
});

test('SHIFT_LEFT_ACCEPT HF3 fingerprint is stable and changes with template bytes or generation logic', () => {
  const root = join(tmp(), 'wetamp');
  for (const path of ['templates', 'src', 'schemas', 'bin', 'scripts'])
    fs.cpSync(join(WETAMP, path), join(root, path), { recursive: true });
  fs.copyFileSync(join(WETAMP, 'tiers.json'), join(root, 'tiers.json'));
  const hash = engineHash(root);
  expect(engineHash(root)).toBe(hash);
  const script = join(root, 'templates/.archon/scripts/sa-check.ts');
  fs.appendFileSync(script, '\n// changed template\n');
  expect(engineHash(root)).not.toBe(hash);
  fs.copyFileSync(join(WETAMP, 'templates/.archon/scripts/sa-check.ts'), script);
  expect(engineHash(root)).toBe(hash);
  for (const command of ['sa-code', 'sa-fix', 'sa-repair']) {
    const file = join(root, `templates/.archon/commands/${command}.md`);
    const original = fs.readFileSync(file, 'utf8');
    expect(original).toContain('所有 shell 命令遵循你的 AGENTS.md 命令规则');
    expect(original).toContain('交付前运行 brief 中列给你的验收命令');
    fs.writeFileSync(file, original + '\nchanged command guidance\n');
    expect(engineHash(root)).not.toBe(hash);
    fs.writeFileSync(file, original);
    expect(engineHash(root)).toBe(hash);
  }
  const resident = residentHash(root);
  for (const path of ['src/board/App.tsx', 'src/web/server.ts']) {
    fs.appendFileSync(join(root, path), '\n// UI-only change\n');
    expect(engineHash(root)).toBe(hash);
    expect(residentHash(root)).not.toBe(resident);
  }
  for (const path of [
    'bin/codex-worker',
    'bin/policy-snapshot.cjs',
    'scripts/codex-trust.cjs',
    'src/archon.ts',
  ]) {
    fs.appendFileSync(join(root, path), '\n// execution-time change\n');
    expect(engineHash(root)).toBe(hash);
  }
  for (const path of [
    'src/generate.ts',
    'src/config.ts',
    'src/plan.ts',
    'src/reasons.ts',
    'src/memory.ts',
    'src/board/workflow.ts',
  ]) {
    fs.appendFileSync(join(root, path), '\n// frozen generation input\n');
    expect(engineHash(root)).not.toBe(hash);
    fs.copyFileSync(join(WETAMP, path), join(root, path));
    expect(engineHash(root)).toBe(hash);
  }
});

test('EV reflection and memory views are read live; lesson data is outside both identities', () => {
  const root = join(tmp(), 'wetamp');
  for (const path of ['templates', 'src', 'schemas', 'scripts'])
    fs.cpSync(join(WETAMP, path), join(root, path), { recursive: true });
  fs.copyFileSync(join(WETAMP, 'tiers.json'), join(root, 'tiers.json'));
  const workflow = engineHash(root),
    resident = residentHash(root);
  for (const path of ['src/memory-reflect.ts', 'src/web/memory.ts']) {
    fs.appendFileSync(join(root, path), '\n// execution-time change\n');
    expect(engineHash(root)).toBe(workflow);
    expect(residentHash(root)).not.toBe(resident);
    fs.copyFileSync(join(WETAMP, path), join(root, path));
    expect(residentHash(root)).toBe(resident);
  }
  fs.appendFileSync(join(root, 'templates/memory-reflect.md'), '\nLive reflection prompt\n');
  fs.mkdirSync(join(root, 'memory'));
  fs.writeFileSync(join(root, 'memory/lessons.jsonl'), '{"lessons":[]}\n');
  expect(engineHash(root)).toBe(workflow);
  expect(residentHash(root)).toBe(resident);
});

describe('buildWorkflow', () => {
  test('P2: two-package data dependencies exclude milestone and review retry counters', () => {
    for (const sameMilestone of [false, true]) {
      const plan = structuredClone(fixture);
      if (sameMilestone) plan.packages[1].milestone = 'm1';
      const nodes = nodesOf(build(false, plan));
      const cache = new Map<string, string[]>();
      const dependencies = (id: string): string[] => {
        if (!cache.has(id)) {
          const deps = nodes.find(n => n.id === id)!.depends_on ?? [];
          cache.set(id, [...new Set([...deps, ...deps.flatMap(dependencies)])]);
        }
        return cache.get(id)!;
      };
      for (const p of plan.packages)
        for (const kind of ['code', 'verify', 'repair', 'settle']) {
          const deps = dependencies(`${kind}-${p.id}`);
          // Cross-milestone gates are ordering predecessors of start, not data inputs:
          // start emits the same merge-base when control state changes.
          const local = nodes.filter(n => n.depends_on?.includes('attempt-m1')).map(n => n.id);
          expect(local.some(id => /^(code|verify|repair|settle)-/.test(id))).toBe(false);
          expect(deps).toContain(`package-attempt-${p.id}`);
          if (sameMilestone) expect(deps.some(id => id.startsWith('attempt-'))).toBe(false);
        }
      if (sameMilestone)
        expect(nodes.find(n => n.id === 'code-api')?.depends_on).toEqual([
          'settle-core',
          'package-attempt-api',
        ]);
    }
  });
  test('every real agent node declares its session mode', () => {
    const plan = structuredClone(fixture);
    plan.packages = [plan.packages[0]];
    const buildPlan = (p: Plan, delivery = false) =>
      buildWorkflow(
        p,
        milestones(p),
        'c0ffee-0001',
        '/GEN',
        false,
        NOW,
        fixtureTiers(),
        undefined,
        delivery ? { checkout: '/target', branch: 'target', head: 'a'.repeat(40) } : undefined
      );
    const multi = structuredClone(fixture);
    multi.packages[1].milestone = 'm1';
    const workflows = [
      buildPlan(plan),
      buildPlan(fixture),
      buildPlan(multi),
      buildPlan(plan, true),
    ];
    for (const workflow of workflows) {
      const agents = allNodesOf(workflow).filter(node => node.command);
      expect(agents.length).toBeGreaterThan(0);
      expect(agents.every(node => node.context !== undefined)).toBeTrue();
      expect(
        agents
          .filter(node => /^(code|review|fix-resync)-/.test(node.id))
          .every(node => node.context === 'fresh')
      ).toBeTrue();
      expect(validateDagStructure(validNodes(nodesOf(workflow)))).toBeNull();
    }
    const deliveryAgents = allNodesOf(workflows.at(-1)!).filter(node => node.command);
    expect(deliveryAgents.find(node => node.id === 'resolve-sync-review-m1')?.context).toEqual({
      resume: 'code-core',
    });
    expect(deliveryAgents.find(node => node.id === 'resolve-resync-m1')?.context).toBe('fresh');
    expect(deliveryAgents.find(node => node.id === 'repair-core')?.with).toMatchObject({
      context_node: 'repair-context-core',
      prior_work: '$code-core.output',
    });
    expect(deliveryAgents.find(node => node.id === 'fix-m1')?.with).toMatchObject({
      prior_work: '$handoff-m1.output.handoff',
      context_node: 'handoff-m1',
    });
  });
  test('first diff reads settlement evidence after review sync', () => {
    const single = { ...fixture, packages: fixture.packages.slice(0, 1) };
    const multi = structuredClone(fixture);
    multi.packages[1].milestone = 'm1';
    const carried = buildWorkflow(
      single,
      milestones(single),
      'carry',
      '/GEN',
      false,
      NOW,
      legacyTiers(),
      { from: 'old', packages: ['core'], evidence: { core: '/OLD/core.json' } }
    );
    for (const [workflow, last] of [
      [build(false, single), 'core'],
      [build(false, multi), 'api'],
      [carried, 'core'],
    ] as const) {
      const nodes = allNodesOf(workflow);
      const first = nodes.find(n => n.id === 'diff-m1');
      expect(nodes.find(n => n.id === 'review-loop-m1')?.depends_on).toEqual([
        'sync-review-m1-ready',
        'attempt-m1',
      ]);
      expect(first?.depends_on).toEqual(['fix-m1', 'handoff-m1']);
      expect(first?.with?.acceptance_evidence).toBe(`$ARTIFACTS_DIR/settle-${last}.json`);
      expect(first?.with?.prev).toBe('$LOOP_PREV.diff-m1.output.diff_hash');
    }
  });
  test('P2: carry changes code/verify and scope wiring; an empty carry preserves every byte', () => {
    const make = (packages: string[], coded?: string[]) =>
      buildWorkflow(
        fixture,
        milestones(fixture),
        'golden-0001',
        '/GEN',
        false,
        NOW,
        legacyTiers(),
        {
          from: "old'run",
          packages,
          evidence: Object.fromEntries(packages.map(id => [id, `/OLD/${id}.json`])),
          coded,
        }
      );
    const normal = build(false);
    expect(JSON.stringify(make([]))).toBe(JSON.stringify(normal));
    const nodes = nodesOf(make(['core']));
    const code = nodes.find(n => n.id === 'code-core');
    const verify = nodes.find(n => n.id === 'verify-core');
    expect(code?.command).toBe('sa-code');
    expect(code?.when).toBe("$package-attempt-core.output.attempt != '0'");
    expect(verify?.trigger_rule).toBe('none_failed_min_one_success');
    const binding = verify?.with?.coder as { from: string; if_skipped: CoderOutput };
    expect(binding.from).toBe('$code-core.output');
    expect(verify?.with?.carried_evidence).toBe('/GEN/carried-evidence/core.json');
    expect(verify?.with?.attempt).toBe('$package-attempt-core.output.attempt');
    expect(nodes.find(n => n.id === 'verify-api')?.with?.carried_evidence).toBeUndefined();
    expect(validateDagStructure(validNodes(nodes))).toBeNull();
    expect(binding.if_skipped).toEqual({
      status: 'done',
      changed_files: [],
      quick_checks: [],
      notes: "carried from old'run",
      blockers: [],
      unverified: [],
      error_class: null,
      deviations: [],
      needs: [],
    });
    const unchanged = (n: N): boolean =>
      !/^(code-core|verify-core|repair-core|review-loop-m1|integrate-)/.test(n.id);
    const stable = (n: N): N => ({
      ...n,
      ...(n.with?.scope_base === undefined ? {} : { with: { ...n.with, scope_base: '<carried>' } }),
      ...(n.loop_group
        ? { loop_group: { ...n.loop_group, nodes: n.loop_group.nodes.map(stable) } }
        : {}),
    });
    expect(nodes.filter(unchanged).map(stable)).toEqual(
      nodesOf(normal).filter(unchanged).map(stable)
    );
    expect(code?.depends_on).toEqual(nodesOf(normal).find(n => n.id === 'code-core')?.depends_on);
    expect(nodesOf(make([], ['core'])).find(n => n.id === 'code-core')?.when).toBe(code?.when);
    expect(
      (
        nodesOf(make([], ['core'])).find(n => n.id === 'verify-core')?.with?.coder as {
          if_skipped: CoderOutput;
        }
      ).if_skipped.notes
    ).toBe("coded from old'run");
  });
  test('engine-stale adoption carries terminal review checkpoint without restarting R1', () => {
    const checkpoint = {
      gate: {
        verdict: 'pass',
        decision: {
          kind: 'debt' as const,
          reason: null,
          evidence: [],
          debt: ["audit $code-core.output and 'quotes'"],
        },
        reviewed_head: 'a'.repeat(40),
        reviewed_diff_hash: 'd'.repeat(16),
        ledger_file: '/OLD/gate-m1-r4.ledger.json',
      },
      check: { contract_hash: 'c'.repeat(64) },
    };
    const nodes = nodesOf(
      buildWorkflow(fixture, milestones(fixture), 'continued', '/GEN', false, NOW, loadTiers(), {
        from: 'old-run',
        packages: [],
        baselines: { checkpoints: { m1: checkpoint } },
      })
    );
    const body = nodes.find(n => n.id === 'review-loop-m1')!.loop_group!.nodes;
    expect(body.find(n => n.id === 'diff-m1')?.with).toMatchObject({
      review_base: checkpoint.gate.reviewed_head,
      checkpoint_contract: checkpoint.check.contract_hash,
      checkpoint_diff: checkpoint.gate.reviewed_diff_hash,
      checkpoint_head: checkpoint.gate.reviewed_head,
    });
    expect(body.find(n => n.id === 'gate-m1')?.with?.checkpoint_file).toBe(
      '/GEN/review-checkpoints/m1.json'
    );
    expect(nodes.find(n => n.id === 'integrate-m1')?.depends_on).toEqual(['review-loop-m1']);
    expect(nodes.find(n => n.id === 'sync-m2')?.depends_on).toEqual(['integrate-m1']);
  });
  test('carried checkpoint workflow passes strict DAG validation for handoff-m1 and fix-m1', () => {
    const single = structuredClone(fixture);
    single.packages = [single.packages[0]!];
    const checkpoint = {
      gate: {
        decision: { kind: 'advance' as const, reason: null, evidence: [], debt: [] },
        reviewed_head: 'a'.repeat(40),
        reviewed_diff_hash: 'd'.repeat(16),
        ledger_file: '/OLD/gate-m1-r1.ledger.json',
      },
      check: { contract_hash: 'c'.repeat(64) },
    };
    const workflow = buildWorkflow(
      single,
      milestones(single),
      'land-apply-repro',
      '/GEN',
      false,
      NOW,
      loadTiers(),
      {
        from: 'old-run',
        packages: [single.packages[0]!.id],
        baselines: { checkpoints: { m1: checkpoint } },
      }
    );
    expect(() => assertGeneratedWorkflow(workflow as Record<string, unknown>, false)).not.toThrow();
    const nodes = allNodesOf(workflow);
    expect(nodes.find(n => n.id === 'handoff-m1')?.with?.previous_verdict).toBe(
      '$LOOP_PREV.gate-m1.output.verdict'
    );
    expect(nodes.find(n => n.id === 'fix-m1')).toMatchObject({
      depends_on: ['handoff-m1'],
      when: "$handoff-m1.output.run_fix == 'true'",
    });
  });
  test('engine-stale adoption rejects checkpoint when reviewed_head or contract hash drifts', () => {
    const checkpoint = {
      gate: {
        decision: { kind: 'advance' as const, reason: null, evidence: [], debt: [] },
        reviewed_head: 'head',
        reviewed_diff_hash: 'd'.repeat(16),
        ledger_file: '/ledger',
      },
      check: { contract_hash: 'c'.repeat(64) },
    };
    const nodes = nodesOf(
      buildWorkflow(fixture, milestones(fixture), 'continued', '/GEN', false, NOW, loadTiers(), {
        from: 'old',
        packages: [],
        baselines: { checkpoints: { m1: checkpoint } },
      })
    );
    const diff = nodes
      .find(n => n.id === 'review-loop-m1')!
      .loop_group!.nodes.find(n => n.id === 'diff-m1')!;
    const candidate = {
      head: 'head',
      diff_hash: checkpoint.gate.reviewed_diff_hash,
      contract_hash: checkpoint.check.contract_hash,
    };
    expect(
      checkpointMatches(
        candidate,
        diff.with!.checkpoint_head as string,
        diff.with!.checkpoint_diff as string,
        diff.with!.checkpoint_contract as string
      )
    ).toBeTrue();
    for (const drift of [{ head: 'other' }, { contract_hash: 'other' }, { diff_hash: 'other' }])
      expect(
        checkpointMatches(
          { ...candidate, ...drift },
          checkpoint.gate.reviewed_head,
          checkpoint.gate.reviewed_diff_hash,
          checkpoint.check.contract_hash
        )
      ).toBeFalse();
  });
  test('P2 R2: incrementing a carried package attempt enables sa-code with its hint', () => {
    const gen = tmp();
    fs.cpSync(join(WETAMP, 'templates/.archon'), join(gen, '.archon'), { recursive: true });
    fs.copyFileSync(
      join(WETAMP, 'src/spi/policy-attempts.ts'),
      join(gen, '.archon/scripts/policy-attempts.ts')
    );
    const repo = gitRepo(tmp());
    fs.mkdirSync(join(gen, 'briefs'));
    for (const p of fixture.packages)
      fs.writeFileSync(
        join(gen, 'briefs', `${p.id}.md`),
        renderBrief(p, '', capsOf(fixture, p, []))
      );
    fs.writeFileSync(join(gen, 'plan.json'), JSON.stringify(fixture));
    fs.writeFileSync(
      join(gen, 'execution.json'),
      JSON.stringify(executionTable(fixture, loadTiers()))
    );
    const nodes = nodesOf(
      buildWorkflow(fixture, milestones(fixture), 'retry', gen, false, NOW, loadTiers(), {
        from: 'old-run',
        packages: ['core'],
      })
    );
    const code = nodes.find(n => n.id === 'code-core')!;
    const attempt = nodes.find(n => n.id === 'package-attempt-core')!;
    const verify = nodes.find(n => n.id === 'verify-core')!;
    const binding = verify.with!.coder as { from: string; if_skipped: string };
    const ctx: ShellInputContext = {
      workflowRun: { id: 'retry', user_message: '', metadata: {} },
      artifactsDir: gen,
      stateDir: gen,
      baseBranch: 'dev',
      docsDir: gen,
      nodeOutputs: new Map(),
    };
    const enabled = (): boolean => {
      ctx.nodeOutputs.set(attempt.id, {
        state: 'completed',
        output: (() => {
          const result = runAttempt(attempt, repo, gen);
          expect(result.exitCode, result.stderr.toString()).toBe(0);
          return result.stdout.toString();
        })(),
      });
      const result = evaluateCondition(code.when!, ctx.nodeOutputs);
      expect(result.parsed).toBe(true);
      return result.result;
    };
    expect(enabled()).toBe(false);
    ctx.nodeOutputs.set(code.id, {
      state: 'skipped',
      output: '',
      cause: { kind: 'condition', expr: code.when! },
    });
    expect(resolveNodeBindings(verify.id, { coder: binding }, ctx, undefined).coder).toBe(
      binding.if_skipped
    );

    const path = attemptPath(gen, 'pkg/core');
    fs.mkdirSync(join(path, '..'), { recursive: true });
    fs.writeFileSync(path, '1');
    fs.mkdirSync(join(gen, 'hints'));
    fs.writeFileSync(join(gen, 'hints/core.md'), 'use the retry hint');
    expect(enabled()).toBe(true);
    expect(code.command).toBe('sa-code');
    expect(code.with).toEqual({
      pkg: 'core',
      brief: join(gen, 'briefs/core.md'),
      hint: join(gen, 'hints/core.md'),
      context_node: 'package-attempt-core',
    });
    const retryOutput = JSON.stringify({ status: 'done', notes: 'retried' });
    ctx.nodeOutputs.set(code.id, { state: 'completed', output: retryOutput });
    expect(resolveNodeBindings(verify.id, { coder: binding }, ctx, undefined).coder).toBe(
      retryOutput
    );
    ctx.nodeOutputs.set(code.id, { state: 'failed', output: '', error: 'coder failed' });
    expect(() => resolveNodeBindings(verify.id, { coder: binding }, ctx, undefined)).toThrow(
      'failed'
    );
  });
  test('NR: optional review runs only when the diff requires review, including fake mode', () => {
    const plan = {
      ...fixture,
      packages: [{ ...fixture.packages[0], review: undefined, review_reason: undefined }],
    };
    for (const fake of [false, true]) {
      const nodes = allNodesOf(build(fake, plan));
      expect(nodes.find(n => n.id === 'review-m1')?.when).toBe(
        "$diff-m1.output.review_eligible == 'true'"
      );
      expect(nodes.find(n => n.id === 'gate-m1')?.with?.review).toEqual({
        from: '$diff-m1.output.review_required',
        if_skipped: false,
      });
      const when = nodes.find(n => n.id === 'review-m1')!.when!;
      const ctx = {
        nodeOutputs: new Map([
          [
            'diff-m1',
            {
              state: 'completed' as const,
              output: JSON.stringify({
                disposition: 'advance',
                review_required: false,
                review_eligible: false,
                self_report_conflict: true,
                error_class_ignored: true,
              }),
            },
          ],
        ]),
      };
      expect(evaluateCondition(when, ctx.nodeOutputs)).toMatchObject({
        parsed: true,
        result: false,
      });
    }
  });
  test('ACCT: short acceptance keeps the Archon subprocess default floor', () => {
    const source = readFileSync(Bun.resolveSync('@archon/workflows/dag-executor', WETAMP), 'utf8');
    const ms = Number(
      source.match(/const SUBPROCESS_DEFAULT_TIMEOUT = ([\d_]+);/)?.[1]?.replaceAll('_', '')
    );
    expect(ms).toBe(120_000);
    const plan = structuredClone(fixture);
    for (const p of plan.packages) p.accept = [{ cmd: 'short-check', timeout_s: 10 }];
    for (const fake of [false, true]) {
      const nodes = nodesOf(build(fake, plan));
      for (const n of nodes.filter(n => n.with?.kind === 'accept' || n.with?.kind === 'settle'))
        expect(n.timeout).toBe(Math.max(ms, 20_000 + ACCEPTANCE_FIXED_BUDGET_MS));
      for (const n of nodes.filter(
        n => n.with?.kind !== 'accept' && n.with?.kind !== 'settle' && n.id !== 'environment'
      ))
        expect(n.timeout).toBeUndefined();
    }
  });
  test('ACCT: serial checks include a full failed-command baseline probe, even with cache enabled', () => {
    const plan = structuredClone(fixture);
    plan.packages[0].accept = [
      { cmd: 'check-a', timeout_s: 600, cache: true },
      { cmd: 'check-b', timeout_s: 900 },
    ];
    for (const fake of [false, true]) {
      const nodes = allNodesOf(build(fake, plan));
      for (const id of ['verify-core', 'settle-core', 'diff-m1'])
        expect(nodes.find(n => n.id === id)?.timeout).toBe(3_000_000 + ACCEPTANCE_FIXED_BUDGET_MS);
    }
  });
  test('ACCT: milestone totals cover only its own packages, not the cumulative scope', () => {
    const plan = structuredClone(fixture);
    plan.packages[0].accept = [{ cmd: 'first', timeout_s: 900 }];
    plan.packages[1].accept = [{ cmd: 'second', timeout_s: 300 }];
    plan.packages.push({
      ...plan.packages[1],
      id: 'web',
      accept: [{ cmd: 'third', timeout_s: 600 }],
    });
    const nodes = allNodesOf(build(false, plan));
    expect(nodes.find(n => n.id === 'verify-api')?.timeout).toBe(
      600_000 + ACCEPTANCE_FIXED_BUDGET_MS
    );
    expect(nodes.find(n => n.id === 'settle-web')?.timeout).toBe(
      1_200_000 + ACCEPTANCE_FIXED_BUDGET_MS
    );
    {
      const n = nodes.find(n => n.id === 'diff-m2');
      expect(n?.with).toMatchObject({ pkgs: 'api,web', scope_pkgs: 'core,api,web' });
      expect(n?.timeout).toBe(1_800_000 + ACCEPTANCE_FIXED_BUDGET_MS);
    }
  });
  test('RUN_PROVISION: environment budget includes install and prepare even without declared checks', () => {
    const plan = structuredClone(fixture);
    plan.environment = [{ cmd: 'plan-env', timeout_s: 200 }];
    plan.packages[0].environment = [{ cmd: 'pkg-env', timeout_s: 300 }];
    expect(nodesOf(build(false, plan)).find(n => n.id === 'environment')?.timeout).toBe(
      500_000 + ACCEPTANCE_FIXED_BUDGET_MS + 2 * RECOVERY_TIMEOUT_MS
    );
    expect(nodesOf(build(false)).find(n => n.id === 'environment')?.timeout).toBe(
      120_000 + 2 * RECOVERY_TIMEOUT_MS
    );
    expect(nodesOf(build(false)).find(n => n.id === 'environment')?.retry).toEqual({
      max_attempts: loadTiers().policy.auto_retry.environment,
      on_error: 'all',
    });
    for (const node of nodesOf(build(false, plan)).filter(
      n => n.with?.kind === 'accept' || n.with?.kind === 'settle'
    ))
      expect(node.timeout).toBe(500_000 + 60_000 + ACCEPTANCE_FIXED_BUDGET_MS);
  });
  test('ACCT: real Archon completes failed acceptance and baseline probe with the generated budget', () => {
    const root = tmp();
    const repo = gitRepo(root);
    const plan = structuredClone(fixture);
    plan.repo = repo;
    // Budget arithmetic is covered above. Keep real subprocess overhead unscaled here.
    plan.environment = [{ cmd: 'true', timeout_s: 1 }];
    plan.packages[0].accept = [
      {
        cmd: `printf '%s' '{"failure_class":"product","evidence":"ACCT product fixture"}'; exit 1`,
        timeout_s: 1,
      },
    ];
    const planPath = join(root, 'plan.json');
    fs.writeFileSync(planPath, JSON.stringify(plan));
    const source = join(root, 'source');
    const workflow = join(source, '.archon/workflows/acct');
    fs.mkdirSync(workflow, { recursive: true });
    fs.cpSync(join(WETAMP, 'templates/.archon/scripts'), join(source, '.archon/scripts'), {
      recursive: true,
    });
    fs.copyFileSync(
      join(WETAMP, 'src/spi/policy-attempts.ts'),
      join(source, '.archon/scripts/policy-attempts.ts')
    );
    const base = sh('git rev-parse HEAD', repo).trim();
    const policy = join(root, 'policy.json');
    fs.writeFileSync(
      policy,
      JSON.stringify({
        effort: snapshotPolicy(loadTiers()).effort,
        risk_paths: [],
        code_extensions: [],
        exempt_paths: [],
        budget_floor: { S: 1 },
      })
    );
    const ledger = join(root, 'archon-stub');
    fs.writeFileSync(ledger, '#!/bin/sh\necho \'{"events":[]}\'\n', { mode: 0o755 });
    const generated = nodesOf(build(true, plan)).find(n => n.id === 'verify-core')!;
    const node = {
      ...generated,
      depends_on: [],
      with: {
        ...generated.with,
        plan: planPath,
        base,
        scope_base: base,
        review_base: base,
        delta_base: base,
        target_tip: base,
        sync_generation: '1',
        policy,
        archon: ledger,
        coder: '',
      },
    };
    fs.writeFileSync(
      join(workflow, 'acct.yaml'),
      Bun.YAML.stringify({
        name: 'acct',
        description: 'ACCT generated subprocess timeout contract',
        nodes: [node],
      })
    );
    sh(
      'git init -q && git add .archon && git -c user.name=t -c user.email=t@l commit -qm fixture',
      source
    );
    const env = {
      ...fixtureEnv(),
      SUPERAGENT_HOME: join(root, 'home'),
      ARCHON_HOME: join(root, 'home/archon'),
    };
    const archon = (...args: string[]) => {
      const p = Bun.spawnSync([join(WETAMP, 'bin/archon'), ...args], {
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
      });
      if (p.exitCode !== 0) throw new Error(p.stderr.toString() + p.stdout.toString());
      return lastJson(p.stdout.toString());
    };
    const ack = archon(
      'workflow',
      'run',
      'acct',
      '--workflow-source',
      source,
      '--cwd',
      repo,
      '--no-worktree',
      '--detach',
      '--json'
    );
    const id = String(ack?.runId);
    const waited = archon('workflow', 'wait', id, '--timeout', '20', '--json');
    expect(waited).toMatchObject({
      attention: { status: 'completed' },
    });
    const view = archon('workflow', 'get', id, '--verbose', '--json');
    expect(view).toMatchObject({
      status: 'completed',
      nodes: [{ nodeId: 'verify-core', state: 'completed' }],
    });
    const verified = JSON.parse(
      readFileSync(
        join(String(view?.output_root), 'artifacts/runs', id, 'verify-core.json'),
        'utf8'
      )
    );
    expect(verified).toMatchObject({ ok: false, base_pass: false, disposition: 'repair' });
  }, 40_000);
  test('package delta starts at the previous delivery, not the milestone baseline', () => {
    const plan = structuredClone(fixture) as Plan;
    plan.packages[1].milestone = plan.packages[0].milestone;
    const workflow = buildWorkflow(plan, milestones(plan), 'golden-0001', '/GEN', false, NOW);
    const nodes = workflow.nodes as { id: string; with?: Record<string, unknown> }[];
    expect(nodes.find(n => n.id === 'verify-core')?.with?.delta_base).toBe(
      '$sync-m1-ready.output.head'
    );
    expect(nodes.find(n => n.id === 'verify-api')?.with?.delta_base).toBe(
      '$settle-core.output.head'
    );
    expect(nodes.find(n => n.id === 'settle-api')?.with?.delta_base).toBe(
      '$settle-core.output.head'
    );
  });
  test('resync remerge delta includes the merge resolution and later repair commits', () => {
    const root = tmp(),
      repo = gitRepo(root),
      art = join(root, 'art');
    const commit = (path: string, content: string, message: string): void => {
      fs.writeFileSync(join(repo, path), content);
      sh(`git add '${path}' && git commit -qm '${message}'`, repo);
    };
    const base = sh('git rev-parse HEAD', repo).trim();
    commit('conflict.txt', 'base\n', 'base');
    sh('git checkout -qb target', repo);
    commit('conflict.txt', 'target\n', 'target');
    sh('git checkout -q main', repo);
    commit('conflict.txt', 'worker\n', 'worker');
    const resyncBase = sh('git rev-parse HEAD', repo).trim();
    sh('git merge --no-edit target >/dev/null 2>&1 || true', repo);
    commit('conflict.txt', 'resolved\n', 'resolved');
    commit('followup.txt', 'followup\n', 'followup');
    fs.mkdirSync(art);
    const plan = join(root, 'plan.json'),
      policy = join(root, 'policy.json');
    fs.writeFileSync(
      plan,
      JSON.stringify({
        packages: [
          {
            id: 'a',
            scope: { write: ['conflict.txt', 'followup.txt'] },
            accept: [{ cmd: 'true', timeout_s: 5 }],
          },
        ],
      })
    );
    fs.writeFileSync(policy, JSON.stringify(snapshotPolicy(loadTiers())));
    const inputs = {
      kind: 'accept',
      plan,
      policy,
      pkgs: 'a',
      tag: 'diff-resync-m1',
      base,
      delta_base: resyncBase,
      delta_remerge: '1',
    };
    const result = Bun.spawnSync(
      [
        process.execPath,
        '--preload',
        directAuxiliaryPreload(),
        join(WETAMP, 'templates/.archon/scripts/sa-check.ts'),
      ],
      {
        cwd: repo,
        env: {
          ...process.env,
          ...acceptanceNodeEnvironment(art, inputs.tag),
          ARTIFACTS_DIR: art,
          ...Object.fromEntries(
            Object.entries(inputs).map(([key, value]) => [`INPUTS_${key.toUpperCase()}`, value])
          ),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const delta = readFileSync(JSON.parse(result.stdout.toString()).delta, 'utf8');
    expect(delta).toContain('resolved');
    expect(delta).toContain('followup.txt');
  });
  test('generated node ids follow package, milestone, and review-round structure', () => {
    const workflow = build(false);
    const ids = nodesOf(workflow).map(node => node.id);
    expect(ids.filter(id => /^(code|verify|repair|settle)-(?!context-)/.test(id))).toEqual(
      fixture.packages.flatMap(pkg =>
        ['code', 'verify', 'repair', 'settle'].map(kind => `${kind}-${pkg.id}`)
      )
    );
    expect(
      ids.filter(id => /^(sync|sync-review|integrate|human|signoff)-m\d+(?:-ready)?$/.test(id))
    ).toEqual(
      milestones(fixture).flatMap(m => [
        `sync-${m.id}`,
        `sync-${m.id}-ready`,
        `sync-review-${m.id}`,
        `sync-review-${m.id}-ready`,
        ...(m.packages.some(pkg => pkg.signoff === 'human')
          ? [`human-${m.id}`, `signoff-${m.id}`]
          : []),
        `integrate-${m.id}`,
      ])
    );
    for (const m of milestones(fixture)) {
      const loop = nodesOf(workflow).find(n => n.id === `review-loop-${m.id}`)!.loop_group!;
      expect(loop.max_iterations).toBe(MAX_ROUNDS * 2);
      expect(loop.nodes.map(n => n.id)).toEqual(
        ['handoff', 'fix', 'diff', 'review-context', 'review', 'gate'].map(k => `${k}-${m.id}`)
      );
    }
    expect(allNodesOf(workflow).some(node => 'interactive' in node)).toBeFalse();
  });
  test('multi-milestone delivery publishes each cumulative prefix before the next sync', () => {
    const resyncRounds = ['resync-review-m1'];
    const nodes = nodesOf(build(false));
    const integration = nodes.find(n => n.id === 'integrate-m1') as N & {
      loop_group: { nodes: N[] };
    };
    expect(integration.loop_group).toMatchObject({
      max_iterations: 3,
    });
    expect((build(false) as { interactive?: boolean }).interactive).toBeUndefined();
    expect(integration.loop_group.nodes.some(n => n.approval)).toBe(false);
    expect(integration.loop_group.nodes.some(n => n.id.startsWith('target-dirty-'))).toBe(false);
    expect(integration.loop_group.nodes.map(n => n.id)).toEqual([
      'resync-m1',
      'resync-m1-ready',
      ...resyncRounds,
      'publish-m1',
    ]);
    expect(integration.loop_group.nodes.find(n => n.id === 'publish-m1')?.depends_on).toEqual([
      ...resyncRounds,
      'resync-m1-ready',
    ]);
    const deliveryNodes = nodesOf(
      buildWorkflow(
        fixture,
        milestones(fixture),
        'de1e-0001',
        '/GEN',
        false,
        NOW,
        legacyTiers(),
        undefined,
        { checkout: '/target', branch: 'delivery-target', head: 'a'.repeat(40) }
      )
    );
    const deliveryIntegration = deliveryNodes.find(n => n.id === 'integrate-m1') as N & {
      loop_group: { nodes: N[] };
    };
    expect(deliveryIntegration.loop_group.nodes.map(n => n.id)).toEqual([
      'resync-m1',
      'resolve-context-resync-m1',
      'resolve-resync-m1',
      'resolve-resync-m1-decision',
      'resync-m1-ready',
      ...resyncRounds,
      'publish-m1',
    ]);
    const resyncBash = deliveryIntegration.loop_group.nodes.find(n => n.id === 'resync-m1')?.bash;
    expect(resyncBash).toContain('git rev-parse HEAD > "$ARTIFACTS_DIR/.resync-base-m1"');
    expect(resyncBash).not.toContain('INPUTS_FAIL_CONFLICT=1');
    const resync = deliveryIntegration.loop_group.nodes.find(n => n.id === 'resync-review-m1')!;
    expect(resync.loop_group?.max_iterations).toBe(RESYNC_MAX_ROUNDS);
    expect(resync.when).toBe(
      "$resync-m1-ready.output.status == 'resolved' || $resync-m1-ready.output.status == 'merged'"
    );
    expect(resync.loop_group?.nodes.map(n => n.id)).toEqual([
      'handoff-resync-m1',
      'fix-resync-m1',
      'diff-resync-m1',
      'review-resync-m1',
      'gate-resync-m1',
    ]);
    expect(resync.loop_group?.nodes.find(n => n.id === 'diff-resync-m1')?.with).toMatchObject({
      delta_remerge: '1',
      delta_base_file: '$ARTIFACTS_DIR/.resync-base-m1',
      context_node: 'review-resync-m1',
    });
    expect(
      deliveryIntegration.loop_group.nodes.find(n => n.id === 'publish-m1')?.with
    ).toMatchObject({
      gate_sha256: { from: '$review-loop-m1.output.artifact_sha256', if_skipped: '' },
      resync_gate_sha256: { from: '$resync-review-m1.output.artifact_sha256', if_skipped: '' },
    });
    expect(executionTable(fixture, loadTiers())['review-m1']).toMatchObject({
      role: 'review',
      risk: 'G1',
    });
    const warnings: string[] = [];
    collectLoopGroupSinkWarnings(nodes as never, warnings);
    expect(warnings.filter(w => w.includes("Node 'target-dirty-m1'"))).toEqual([]);
    expect(nodes.find(n => n.id === 'sync-m2')?.depends_on).toEqual(['integrate-m1']);
    expect(allNodesOf(build(false)).find(n => n.id === 'publish-m2')).toBeDefined();
  });
  test('generated workflow passes the upstream loader as non-interactive', () => {
    const plan = structuredClone(fixture);
    delete plan.packages[1]!.signoff;
    const parsed = parseWorkflow(Bun.YAML.stringify(build(false, plan)), 'generated.yaml', {
      get: () => undefined,
      list: () => [],
    });
    if (parsed.workflow === null) throw new Error(parsed.error.error);
    expect(parsed.workflow.interactive).not.toBe(true);
  });
  test('budgeted repairs depend only on verification and reject skippable when references', () => {
    const plan = structuredClone(fixture);
    plan.packages[0]!.max_net_lines = 200;
    const workflow = build(false, plan),
      nodes = nodesOf(workflow);
    expect(() => assertGeneratedWorkflow(workflow as Record<string, unknown>, false)).not.toThrow();
    for (const id of ['repair-context-core', 'repair-core']) {
      const node = nodes.find(value => value.id === id)!;
      expect(node.depends_on).not.toContain('human-budget-core');
      expect(node.trigger_rule).toBeUndefined();
      expect(node.when).toBe("$verify-core.output.disposition == 'repair'");
    }
    const invalid = structuredClone(workflow);
    const repair = nodesOf(invalid).find(node => node.id === 'repair-core')!;
    repair.depends_on!.push('human-budget-core');
    repair.trigger_rule = 'none_failed_min_one_success';
    repair.when += " || $human-budget-core.output.decision == 'reject'";
    expect(() => assertGeneratedWorkflow(invalid as Record<string, unknown>, false)).toThrow(
      "Node 'repair-core' depends_on unknown node 'human-budget-core'"
    );
  });
  test('fake mode replaces every agent node with a bash stub', () => {
    const realAgents = nodesOf(build(false)).filter(node => node.command?.startsWith('sa-'));
    const fake = nodesOf(build(true));
    expect(realAgents.every(real => fake.find(node => node.id === real.id)?.bash)).toBeTrue();
    expect(fake.some(node => node.command?.startsWith('sa-'))).toBeFalse();
    expect(allNodesOf(build(true)).some(node => 'interactive' in node)).toBeFalse();
  });
  test('review rounds are derived from the configured policy ladder', () => {
    const tiers = structuredClone(loadTiers());
    for (const ladder of [tiers.policy.effort.reviewer, tiers.policy.effort.G2_reviewer])
      for (const round of ['R3', 'R4', 'R5', 'R6']) delete ladder[round];
    const nodes = nodesOf(
      buildWorkflow(fixture, milestones(fixture), 'round-policy', '/GEN', false, NOW, tiers)
    );
    expect(nodes.find(n => n.id === 'review-loop-m1')?.loop_group?.max_iterations).toBe(4);
    expect(
      nodes.find(n => n.id === 'review-loop-m1')?.loop_group?.nodes.filter(n => n.id === 'gate-m1')
    ).toHaveLength(1);
  });
  const reviewAttempts = [false, true].flatMap(fake =>
    nodesOf(build(fake))
      .filter(n => n.id.startsWith('attempt-review-'))
      .map(n => ({ fake, id: n.id }))
  );
  const reviewAttemptCases = reviewAttempts.flatMap(node =>
    ['missing', '0', '7', 'NaN', '-1', 'directory'].map(counter => ({ ...node, counter }))
  );
  // Each counter executes a subprocess; keep independent executions in separate timeout budgets.
  test.each(reviewAttemptCases)(
    'HF10b review attempt node validates counters at execution (%j)',
    ({ fake, id, counter }) => {
      const gen = gitRepo(tmp());
      fs.cpSync(join(WETAMP, 'templates/.archon'), join(gen, '.archon'), { recursive: true });
      fs.copyFileSync(
        join(WETAMP, 'src/spi/policy-attempts.ts'),
        join(gen, '.archon/scripts/policy-attempts.ts')
      );
      fs.mkdirSync(join(gen, 'attempts'));
      const allNodes = nodesOf(
        buildWorkflow(fixture, milestones(fixture), 'hf10b', gen, fake, NOW)
      );
      const nodes = allNodes.filter(n => n.id.startsWith('attempt-review-'));
      expect(nodes).toHaveLength(milestones(fixture).length * MAX_ROUNDS);
      const node = nodes.find(n => n.id === id)!;
      expect(node.always_run).toBeUndefined();
      expect(node.depends_on).toContain(`attempt-${id.slice(15).replace(/-r\d+$/, '')}`);
      const reviewContextNode = allNodes.find(
        n => n.id === id.replace('attempt-review-', 'review-context-')
      )!;
      if (fake) expect(reviewContextNode).toBeUndefined();
      else {
        expect(reviewContextNode.always_run).toBeUndefined();
        expect(reviewContextNode.depends_on).toEqual([id]);
        expect(reviewContextNode.with?.gate).toBe(id.replace('attempt-review-', 'gate-'));
        expect(allNodes.find(n => n.id === id.slice('attempt-'.length))?.depends_on).toContain(
          reviewContextNode.id
        );
      }
      const path = join(gen, 'attempts', node.id.slice('attempt-'.length));
      if (counter === 'directory') {
        fs.mkdirSync(path);
      } else if (counter !== 'missing') {
        fs.writeFileSync(path, counter);
      }
      const context = join(gen, 'prepared.json');
      expect(node.script).toBe('sa-context');
      expect(node.bash).toBeUndefined();
      const fingerprint = Bun.spawnSync(
        [
          process.execPath,
          '--no-env-file',
          '-e',
          'import { environmentIdentity, projectEnvironment } from "./.archon/scripts/sa-check.ts"; console.log(environmentIdentity(projectEnvironment(process.env)));',
        ],
        { cwd: gen, env: { ...process.env, ARTIFACTS_DIR: gen }, stdout: 'pipe', stderr: 'pipe' }
      );
      expect(fingerprint.exitCode).toBe(0);
      const environment = fingerprint.stdout.toString().trim();
      fs.writeFileSync(
        context,
        JSON.stringify({
          node: id.slice('attempt-'.length),
          refs: { head: sh('git rev-parse HEAD', gen).trim() },
          carry_over: null,
          environment,
        })
      );
      fs.writeFileSync(
        join(gen, `${id.slice('attempt-'.length)}.context.json`),
        JSON.stringify({ path: context })
      );
      const result = runAttempt(node, gen, gen);
      if (counter === 'missing' || counter === '0' || counter === '7') {
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout.toString())).toEqual({
          attempt: counter === 'missing' ? '0' : counter,
        });
      } else {
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr.toString()).toContain(
          counter === 'directory' ? 'EISDIR' : 'invalid attempt counter'
        );
        expect(result.stdout.toString()).toBe('');
      }
    }
  );
  test('HF4: an adopted checkout still reviews pre-existing commits with zero coder delta', () => {
    const root = tmp();
    const repo = gitRepo(root);
    const original = sh('git rev-parse HEAD', repo).trim();
    sh('git switch -qc sa/adopted', repo);
    sh(
      'echo delivered > delivered.txt && git add delivered.txt && git -c user.name=t -c user.email=t@l commit -qm delivered',
      repo
    );
    const nodes = allNodesOf(build(false));
    const n = (id: string): N => nodes.find(x => x.id === id)!;
    const first = JSON.parse(sh(n('sync-m1').bash!, repo)) as { merge_base: string };
    expect(first.merge_base).toBe(original);
    expect(sh(`git diff --binary ${first.merge_base} HEAD`, repo)).toContain('+delivered');
    expect(n('sync-m2').depends_on).toEqual(['integrate-m1']);
    sh(`git branch "base'quoted" ${original}`, repo);
    const quoted = nodesOf(build(false, { ...fixture, base_ref: "base'quoted" }));
    const start = JSON.parse(sh(quoted.find(x => x.id === 'sync-m1')!.bash!, repo)) as {
      merge_base: string;
    };
    expect(start.merge_base).toBe(original);
    expect(n('diff-m1').with?.base).toBe('$sync-review-m1-ready.output.merge_base');
    expect(n('diff-m1').with?.target_tip).toBe('$sync-review-m1-ready.output.target_tip');
    expect(n('diff-m1').with?.sync_generation).toBe('$sync-review-m1-ready.output.generation');
    expect(n('review-m1').with?.diff).toEqual({
      from: '$diff-m1.output.active_diff',
      if_skipped: '',
    });
    expect(n('review-m1').when).not.toContain('same');
    expect(n('review-m2').with?.briefs).toBe('/GEN/briefs/api.md');
    expect(n('verify-api').with?.scope_pkgs).toBe('core,api');
    expect(n('diff-m2').with?.scope_pkgs).toBe('core,api');
    const reversed = nodesOf(
      build(false, { ...fixture, packages: [...fixture.packages].reverse() })
    );
    expect(reversed.find(x => x.id === 'verify-api')?.with?.scope_pkgs).toBe('core,api');
    expect(n('review-m1').with?.full_diff).toEqual({
      from: '$diff-m1.output.patch',
      if_skipped: '',
    });
    expect(n('review-m1').with?.diff).toEqual({
      from: '$diff-m1.output.active_diff',
      if_skipped: '',
    });
  });
  test('sync ready handles a completed merge and diagnoses missing or empty target tips', () => {
    const repo = gitRepo(tmp());
    const head = sh('git rev-parse HEAD', repo).trim();
    const script = nodesOf(build(false)).find(n => n.id === 'sync-review-m1-ready')!.script!;
    const env = fixtureEnv({ INPUTS_STATUS: 'conflict', INPUTS_GENERATION: '1' });
    const run = (tip?: string) =>
      Bun.spawnSync([process.execPath, '-e', script], {
        cwd: repo,
        env: { ...env, INPUTS_TARGET_TIP: tip },
      });
    const resolved = run(head);
    expect(resolved.exitCode).toBe(0);
    expect(resolved.stderr.toString()).toBe('');
    expect(JSON.parse(resolved.stdout.toString()).status).toBe('resolved');
    for (const tip of [undefined, '']) {
      const result = run(tip);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toMatch(
        /git merge-base --is-ancestor  HEAD exit=\d+\nstdout:.*\nstderr: .+/
      );
    }
    expect(sh('git rev-parse HEAD', repo).trim()).toBe(head);
  });
  test('every $INPUTS.<name> a command template reads is bound by its node', () => {
    const nodes = nodesOf(build(false)) as (N & { command?: string })[];
    for (const x of nodes.filter(k => k.command)) {
      const md = readFileSync(
        join(import.meta.dir, '..', 'templates', '.archon', 'commands', `${x.command ?? ''}.md`),
        'utf8'
      );
      // Archon 的变量名可含 '-'：`$INPUTS.round-1` 会被当成名为 round-1 的输入
      const used = [...md.matchAll(/\$INPUTS\.([A-Za-z0-9_-]+)/g)].map(m => m[1]);
      expect({ node: x.id, missing: used.filter(u => !(u in (x.with ?? {}))) }).toEqual({
        node: x.id,
        missing: [],
      });
    }
  });
  test('packages run serially; each milestone integrates after its gate and optional signoff', () => {
    const nodes = nodesOf(build(false));
    const n = (id: string): N | undefined => nodes.find(x => x.id === id);
    expect(n('sync-m1')?.depends_on).toEqual(['environment']);
    expect(n('code-core')?.depends_on).toEqual(['sync-m1-ready', 'package-attempt-core']);
    expect(n('integrate-m1')).toMatchObject({
      depends_on: ['review-loop-m1'],
      trigger_rule: 'none_failed_min_one_success',
    });
    expect(n('sync-m2')?.depends_on).toEqual(['integrate-m1']);
    expect(n('human-m2')).toMatchObject({
      approval: {
        message: 'Approve delivery milestone m2',
        decisions: [{ id: 'approve' }, { id: 'reject' }],
      },
      trigger_rule: 'none_failed_min_one_success',
    });
    expect(n('human-m2')?.depends_on).toContain('attempt-m2');
    expect(n('signoff-m2')?.depends_on).toEqual(['human-m2']);
    expect(n('signoff-m2')?.when).toBe("$human-m2.output.decision == 'approve'");
    expect(n('integrate-m2')?.depends_on).toEqual(['signoff-m2']);
    expect(nodes.at(-1)?.id).toBe('integrate-m2');
  });
  test('review rounds: fix only when the previous gate says fix; later gates see every earlier round', () => {
    const nodes = nodesOf(build(false));
    const n = (id: string): N | undefined => nodes.find(x => x.id === id);
    expect(n('review-loop-m1')?.loop_group?.max_iterations).toBe(MAX_ROUNDS * 2);
    const body = n('review-loop-m1')!.loop_group!.nodes;
    const find = (id: string) => body.find(node => node.id === id)!;
    expect(find('fix-m1').when).toBe("$handoff-m1.output.run_fix == 'true'");
    const forward = structuredClone(build(false));
    const first = allNodesOf(forward).find(node => node.id === 'diff-m1')!;
    first.with!.delta_base = '$gate-m1.output.reviewed_head';
    expect(() => assertGeneratedWorkflow(forward as Record<string, unknown>, false)).toThrow(
      'diff-m1: non-upstream output reference gate-m1'
    );
    expect(find('diff-m1').with?.persisted_fix).toBe('$handoff-m1.output.persisted_fix');
    expect(find('diff-m1').depends_on).toEqual(['fix-m1', 'handoff-m1']);
    expect(find('gate-m1')).toMatchObject({
      depends_on: ['diff-m1', 'review-m1'],
      trigger_rule: 'none_failed_min_one_success',
      with: {
        C1: '$diff-m1.output.artifact_path',
        C1_SHA256: { from: '$diff-m1.output.artifact_sha256', if_skipped: '' },
        R1: { from: '$review-m1.output', if_skipped: null },
      },
    });
    expect(find('review-m1').with).toMatchObject({
      round: '$diff-m1.output.round',
      ledger: { from: '$diff-m1.output.prior_ledger', if_skipped: '' },
    });
  });
  test('unchanged fix diff skips review only when an earlier review covered its hash', () => {
    const nodes = allNodesOf(build(false));
    const diff = nodes.find(n => n.id === 'diff-m1')!;
    expect(diff.with).toMatchObject({
      prev: '$LOOP_PREV.diff-m1.output.diff_hash',
      reviewed_diff_hash: '$LOOP_PREV.gate-m1.output.reviewed_diff_hash',
    });
    const when = nodes.find(n => n.id === 'review-m1')!.when!;
    for (const [same, reviewed, eligible] of [
      [false, false, true],
      [true, false, true],
      [true, true, false],
    ] as const) {
      const output = JSON.stringify({
        review_eligible: reviewEligible('advance', true, same, reviewed, false),
      });
      expect(
        evaluateCondition(when, new Map([['diff-m1', { state: 'completed' as const, output }]]))
      ).toMatchObject({ parsed: true, result: eligible });
    }
  });
  test('signoff checks the absolute plan deadline before integration', () => {
    const nodes = nodesOf(build(false, { ...fixture, deadline: '2026-10-10T00:00:00Z' }));
    const signoff = nodes.find(x => x.id === 'signoff-m2') as N & { bash: string };
    expect(signoff.bash).toContain(`-le ${String(Date.parse('2026-10-10T00:00:00Z') / 1000)} ]`);
    expect(nodes.find(x => x.id === 'integrate-m2')?.depends_on).toEqual(['signoff-m2']);
    expect(allNodesOf(build(false)).find(x => x.id === 'publish-m2')).toBeDefined();
  });
  test('without human signoff the next step joins the gates directly', () => {
    const plan = {
      ...fixture,
      packages: fixture.packages.map(p => ({ ...p, signoff: undefined })),
    };
    const nodes = nodesOf(build(false, plan));
    expect(nodes.find(x => x.id === 'human-m2')).toBeUndefined();
    expect(nodes.find(x => x.id === 'integrate-m2')?.depends_on).toEqual(['review-loop-m2']);
  });
  test('native approval owns signoff; passed plan deadlines fail generation', () => {
    const approval = (deadline: string) =>
      nodesOf(build(false, { ...fixture, deadline })).find(x => x.id === 'human-m2')?.approval;
    expect(approval('2026-10-10T00:00:00Z')).toEqual({
      message: 'Approve delivery milestone m2',
      decisions: [{ id: 'approve' }, { id: 'reject' }],
    });
    expect(() => approval('2026-10-09T00:00:00Z')).toThrow(/already passed/);
  });
  test('all generated nodes preserve native agent tools', () => {
    const denied = (console: 'claude' | 'codex', id: string): unknown =>
      (
        allNodesOf(build(false, { ...fixture, console })).find(x => x.id === id) as Record<
          string,
          unknown
        >
      ).denied_tools;
    // console=codex：@sa-reviewer 解析为 claude；@sa-coder 是 codex
    expect(denied('codex', 'review-m1')).toBeUndefined();
    expect(denied('codex', 'code-core')).toBeUndefined();
    expect(denied('claude', 'review-m1')).toBeUndefined();
  });
  test('reviewer integrity belongs to the deterministic gate in both consoles', () => {
    const node = (console: 'claude' | 'codex', id: string): Record<string, unknown> =>
      allNodesOf(build(false, { ...fixture, console })).find(x => x.id === id) as Record<
        string,
        unknown
      >;
    for (const id of ['review-m1', 'review-m2']) {
      for (const c of ['claude', 'codex'] as const) {
        expect(node(c, id).mcp).toBeUndefined();
        expect(node(c, id).sandbox).toBeUndefined();
        expect(node(c, id).mutates_checkout).toBeUndefined();
      }
    }
    for (const c of ['claude', 'codex'] as const) {
      expect(node(c, 'code-core').sandbox).toBeUndefined();
      expect(node(c, 'code-core').mcp).toBeUndefined();
    }
  });
  test('plan prose never enters the workflow text (no $ substitution hazard)', () => {
    expect(JSON.stringify(build(false))).not.toContain('$HOME');
  });
});

describe('renderBrief', () => {
  test('renders the shared net-line counter only for a declared budget, including zero', () => {
    const p = { ...fixture.packages[0], max_net_lines: 0 };
    const caps = capsOf(fixture, p, []);
    const brief = renderBrief(p, '/GEN/hints/core.md', caps);
    expect(brief).toContain('净增行数上限：0');
    expect(brief).toContain(
      'CONTEXT_PACK 无重跑提示即表示该可选文件不存在，切勿直接用原生工具读取'
    );
    expect(brief).toContain('先用终端 `test -f` 确认存在后再读');
    expect(brief).not.toContain('规模参考目标');
    expect(brief).toContain(
      "bun '/GEN/.archon/scripts/sa-check.ts' net-lines '/GEN/attempts/.packages/core.net-lines.json'"
    );

    for (const [size, lines] of [
      ['S', 80],
      ['M', 200],
      ['L', 450],
    ] as const) {
      const advisory = renderBrief(
        { ...p, size, max_net_lines: undefined },
        '/GEN/hints/core.md',
        caps
      );
      expect(advisory).toContain(
        `规模参考目标（除非任务备注另有明确要求）：非测试代码净增 ≤ ${lines} 行。\n\n`
      );
      expect(advisory).not.toContain('净增行数上限');
      expect(advisory).not.toContain(' net-lines ');
    }
    const tiersPath = join(tmp(), 'tiers.json');
    const tiers = fixtureTiers();
    const { net_lines_budget, ...legacyPolicy } = tiers.policy;
    fs.writeFileSync(tiersPath, JSON.stringify({ ...tiers, policy: legacyPolicy }));
    expect(loadTiers(tiersPath).policy.net_lines_budget).toEqual(net_lines_budget);
    net_lines_budget.S = 42;
    fs.writeFileSync(tiersPath, JSON.stringify(tiers));
    expect(
      renderBrief(
        { ...p, size: 'S', max_net_lines: undefined },
        '/GEN/hints/core.md',
        caps,
        loadTiers(tiersPath).policy
      )
    ).toContain('净增 ≤ 42 行');
  });
  test('counts staged source against the verifier baseline and exclusions', () => {
    const gen = tmp(),
      repo = gitRepo(tmp());
    const plan = structuredClone(fixture);
    const p = plan.packages[1];
    delete p.milestone;
    p.max_net_lines = 2;
    sh('echo prior > core.txt && git add core.txt && git commit -qm prior', repo);
    const packageBase = sh('git rev-parse HEAD', repo).trim();
    const nodes = nodesOf(buildWorkflow(plan, milestones(plan), 'budget', gen, false, NOW));
    const producer = nodes.find(n => n.id === 'package-attempt-api')!;
    const verify = nodes.find(n => n.id === 'verify-api')!;
    expect(producer.with!.delta_base).toBe('$settle-core.output.head');
    expect(verify.with).toMatchObject({
      delta_base: producer.with!.delta_base,
      generated_paths: producer.with!.generated_paths,
    });
    fs.cpSync(join(WETAMP, 'templates/.archon'), join(gen, '.archon'), { recursive: true });
    fs.copyFileSync(
      join(WETAMP, 'src/spi/policy-attempts.ts'),
      join(gen, '.archon/scripts/policy-attempts.ts')
    );
    fs.writeFileSync(join(gen, 'plan.json'), JSON.stringify(plan));
    fs.writeFileSync(
      join(gen, 'execution.json'),
      JSON.stringify(executionTable(plan, loadTiers()))
    );
    fs.mkdirSync(join(gen, 'briefs'));
    fs.writeFileSync(
      join(gen, 'briefs/api.md'),
      renderBrief(p, join(gen, 'hints/api.md'), capsOf(plan, p, []))
    );
    const bound = { ...producer, with: { ...producer.with, delta_base: packageBase } };
    const result = runAttempt(bound, repo, gen);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    const pack = readFileSync(JSON.parse(result.stdout.toString()).context_pack_path, 'utf8');
    const cmd = /^\`(bun .* net-lines .*)\`$/m.exec(pack)![1];
    sh(
      "mkdir -p tests wetamp/src && printf 'one\\ntwo\\n' > api.txt && echo test > tests/api.ts && echo generated > wetamp/src/plan-types.generated.ts && git add api.txt tests/api.ts wetamp/src/plan-types.generated.ts",
      repo
    );
    expect(sh(cmd, repo).trim()).toBe('2');
    sh('git commit -qm candidate', repo);
    expect(runAttempt(bound, repo, gen).exitCode).toBe(0);
    expect(sh(cmd, repo).trim()).toBe('2');
  });

  test('takes the S package test limit from tiers policy', () => {
    const p = fixture.packages[0];
    const limit = loadTiers().policy.test_budget.S;
    const brief = renderBrief(p, '/H/core.md', capsOf(fixture, p, []));
    expect(brief).toContain(
      `新增测试上限（除非任务备注另有明确要求）：${String(limit.cases)} 个用例、${String(limit.lines)} 行测试代码。`
    );
  });
  test('splits coder smoke checks from complete engine acceptance', () => {
    const p = structuredClone(fixture.packages[0]);
    p.accept.push(
      { cmd: 'python -m pytest tests/test_core.py', timeout_s: 30 },
      { cmd: 'cd wetamp && bun test tests/other.test.ts', timeout_s: 30 },
      { cmd: 'cd wetamp && bun test tests/core.test.ts', timeout_s: 900, resource: 'heavy-test' }
    );
    const b = renderBrief(p, '/H/core.md', capsOf(fixture, p, []));
    for (const s of [
      '$HOME and $ARTIFACTS_DIR literal',
      '`core.txt`',
      '`test -f core.txt`',
      '`README.md`',
      '/H/core.md',
    ])
      expect(b).toContain(s);
    const own = b.split('### 你要运行的验收命令')[1]?.split('### 引擎验收会运行')[0];
    const engine = b.split('### 引擎验收会运行（你不要运行）')[1]?.split('## 你的权限')[0];
    expect(own).toContain('`python -m pytest tests/test_core.py`');
    expect(own).toContain('`cd wetamp && bun test tests/other.test.ts`');
    expect(own).toContain('`test -f core.txt`');
    expect(own).not.toContain('`cd wetamp && bun test tests/core.test.ts`');
    expect(engine).toContain('`cd wetamp && bun test tests/core.test.ts`');
    expect(engine).not.toContain('`python -m pytest tests/test_core.py`');
    expect(engine).not.toContain('`cd wetamp && bun test tests/other.test.ts`');
    expect(b).toContain('命令通过不代替逐项核对需求的实现位置与对应测试');
    expect(b).not.toContain('跑长时测试（全量、E2E）');
  });
  test('lists the package permissions and the execution-layer red lines', () => {
    const p = { ...fixture.packages[0], caps: { network: false, git: 'commit' as const } };
    const b = renderBrief(p, '/H/core.md', capsOf(fixture, p, ['searxng']));
    for (const s of [
      '## 你的权限',
      '包仓库）：禁止',
      '只追加提交',
      '禁止 git commit 的条款面向人工主仓，此处不适用',
      'skills/plugins/MCP：继承用户原生配置',
      '## 红线（执行层强制）',
      '过程规范的偏差不是红线',
      '按建议改写重试一次不算绕过',
      '不延续到本轮',
      'deviations',
    ])
      expect(b).toContain(s);
  });
  test('placeholders inside plan text are not expanded', () => {
    const p = { ...fixture.packages[0], goal: 'keep {{hint}} and $1 literal' };
    const render = (non_goals?: string[]) =>
      renderBrief({ ...p, non_goals }, '/H/core.md', capsOf(fixture, p, []));
    const heading = '## 明确不做（越界即违规）';
    expect(render()).toContain(p.goal);
    expect(render()).not.toContain(heading);
    expect(render([])).not.toContain(heading);
    expect(render(['keep $1 and {{hint}} literal', 'Keep API'])).toContain(
      `${p.goal}\n\n${heading}\n\n- keep $1 and {{hint}} literal\n- Keep API\n\n## 预期改动范围`
    );
  });
  test('marks Pragmatic by default and Thorough for G2, explicit review, or risk_paths', () => {
    const routine = {
      ...fixture.packages[0],
      risk: 'G1' as const,
      review: false,
      review_reason: undefined,
    };
    const caps = capsOf(fixture, routine, []);
    const pragmatic =
      '执行模式：Pragmatic（务实直达——只改点名逻辑、禁止过度防御、accept 绿灯即刻提交结束）';
    const thorough =
      '执行模式：Thorough（高危深度核查——须核对真实调用方、生产者、持久化/恢复路径与重入/空值最小反例）';
    const base = renderBrief(routine, '/H/core.md', caps);
    expect(base).toContain(pragmatic);
    expect(base).not.toContain('Thorough');
    expect(base.indexOf(pragmatic)).toBeLessThan(base.indexOf('## 目标'));
    expect(renderBrief({ ...routine, risk: 'G2' }, '/H/core.md', caps)).toContain(thorough);
    expect(renderBrief({ ...routine, review: true }, '/H/core.md', caps)).toContain(thorough);
    expect(renderBrief({ ...routine, review_reason: '安全审计' }, '/H/core.md', caps)).toContain(
      thorough
    );
    expect(renderBrief({ ...routine, review_reason: '   ' }, '/H/core.md', caps)).toContain(
      pragmatic
    );
    for (const write of [['src/auth/login.ts'], ['db/migrations'], ['app/Dockerfile']]) {
      expect(
        renderBrief({ ...routine, scope: { ...routine.scope, write } }, '/H/core.md', caps)
      ).toContain(thorough);
    }
  });
});

test('coder command templates route Pragmatic and Thorough behavior cleanly', () => {
  const code = readFileSync(join(WETAMP, 'templates/.archon/commands/sa-code.md'), 'utf8');
  expect(code).not.toContain('交付前逐项列出需求的实现位置与对应测试');
  for (const needle of [
    'Pragmatic（默认）',
    '早停探索',
    '反过度防御',
    '绿灯即停',
    'Thorough（仅任务书显式标注 Thorough 时）',
  ])
    expect(code).toContain(needle);
  for (const name of ['sa-fix.md', 'sa-repair.md']) {
    const prompt = readFileSync(join(WETAMP, 'templates/.archon/commands', name), 'utf8');
    expect(prompt).toContain('Pragmatic（默认）');
    expect(prompt).toContain('仅任务书显式标注 Thorough 时');
    expect(prompt).not.toContain('调用方、影响范围及「不存在」类结论必须在本 worktree 用 rg 核实');
  }
});

test('prompt templates enforce antipatch, dead-logic cleanup, and Fail-Fast rules', () => {
  const brief = readFileSync(join(WETAMP, 'templates/brief.md'), 'utf8');
  expect(brief).toContain(
    '修改/修复优先改唯一真源并顺手删掉被替代的旧逻辑，禁止在外层叠特判补丁；未点名的低频/异常场景默认 Fail-Fast 显式报错'
  );
  const code = readFileSync(join(WETAMP, 'templates/.archon/commands/sa-code.md'), 'utf8');
  expect(code).toContain(
    '优先改根因并删旧失效逻辑，禁外层叠特判补丁；未点名异常直接显式报错，禁静默降级或兼容分支'
  );
  for (const name of ['sa-repair.md', 'sa-fix.md']) {
    const prompt = readFileSync(join(WETAMP, 'templates/.archon/commands', name), 'utf8');
    expect(prompt).toContain('优先修根因并删旧失效分支，禁叠外层补丁或防御性包装');
  }
  for (const name of ['sa-review.md', 'sa-review-delta.md']) {
    const prompt = readFileSync(join(WETAMP, 'templates/.archon/commands', name), 'utf8');
    expect(prompt).toContain('外层叠补丁、');
  }
});

test('newRunId uses engine time and retains the existing identifier format', () => {
  expect(newRunId(new Date('2026-11-24T06:37:02Z'))).toMatch(/^20261124-143702-[0-9a-f]{4}$/);
});

test.each(['stable', 'dirty-before', 'dirty-during', 'commit-during', 'invalid'] as const)(
  'P4a generation provenance uses a verified git checkout: %s',
  sample => {
    const root = tmp(),
      engine = gitRepo(tmp()),
      savedBin = process.env.SA_ARCHON_BIN;
    Object.assign(process.env, {
      SUPERAGENT_HOME: root,
      ARCHON_HOME: join(root, 'archon'),
      SA_ARCHON_BIN: join(root, 'stub-archon'),
    });
    const plan = loadPlan(fixturePlan(root, gitRepo(root)), [root]);
    const commit = sh('git rev-parse HEAD', engine).trim();
    const clean = coord.cleanEngine;
    const boundary = spyOn(coord, 'cleanEngine').mockImplementation(() => clean(engine));
    const validation = spyOn(archon, 'archon').mockImplementation(() => {
      if (sample === 'dirty-during') fs.writeFileSync(join(engine, 'dirty'), 'changed');
      if (sample === 'commit-during')
        sh('git -c user.name=t -c user.email=t@l commit --allow-empty -qm changed', engine);
      return { code: sample === 'invalid' ? 1 : 0, out: '', err: 'fixture invalid' };
    });
    try {
      if (sample === 'dirty-before') fs.writeFileSync(join(engine, 'dirty'), 'changed');
      if (sample === 'stable') {
        const gen = generate(plan, 'provenance');
        expect(gen.engine_commit).toBe(commit);
        expect(JSON.parse(readFileSync(join(gen.dir, 'engine.json'), 'utf8')).engine_commit).toBe(
          commit
        );
        expect(boundary).toHaveBeenCalledTimes(2);
      } else {
        expect(() => generate(plan, 'provenance')).toThrow(
          sample.startsWith('dirty')
            ? '工作树不干净'
            : sample === 'invalid'
              ? 'generated workflow invalid'
              : '引擎提交在生成期间变化'
        );
        if (sample === 'dirty-before') expect(existsSync(join(root, 'gen'))).toBe(false);
      }
    } finally {
      if (savedBin === undefined) delete process.env.SA_ARCHON_BIN;
      else process.env.SA_ARCHON_BIN = savedBin;
      validation.mockRestore();
      boundary.mockRestore();
    }
  }
);

test(
  'read-only engine snapshot copies become owner-writable',
  withCleanEngine(() => {
    const root = tmp(),
      snapshot = join(root, 'snapshot'),
      source = join(snapshot, 'wetamp'),
      savedBin = process.env.SA_ARCHON_BIN;
    const sources = [
      [join(source, 'templates/.archon/commands/fixture.md'), 'command'],
      [join(source, 'templates/.archon/scripts/fixture.ts'), 'script'],
      [join(source, 'scripts/browser-slot.sh'), '#!/bin/sh'],
      [join(source, 'scripts/heavy-slot.sh'), '#!/bin/sh'],
      [join(source, 'src/spi/policy-attempts.ts'), 'export {};'],
      [join(source, 'capabilities.json'), '[]'],
    ] as const;
    for (const [path, content] of sources) {
      fs.mkdirSync(join(path, '..'), { recursive: true });
      fs.writeFileSync(path, content);
      fs.chmodSync(path, 0o444);
    }
    for (const path of ['templates/.archon/commands', 'templates/.archon/scripts'])
      fs.chmodSync(join(source, path), 0o555);
    const validation = spyOn(archon, 'archon').mockReturnValue({ code: 0, out: '', err: '' });
    Object.assign(process.env, {
      SUPERAGENT_HOME: root,
      ARCHON_HOME: join(root, 'archon'),
      SA_ARCHON_BIN: join(root, 'stub-archon'),
    });
    try {
      const plan = loadPlan(fixturePlan(root, gitRepo(root)), [root]);
      const absent = undefined;
      const gen = generate(plan, 'readonly-snapshot', false, absent, absent, absent, snapshot);
      for (const path of [
        '.archon/commands/fixture.md',
        '.archon/scripts/policy-attempts.ts',
        '.archon/scripts/browser-slot.sh',
        'capabilities.json',
      ])
        expect(fs.statSync(join(gen.dir, path)).mode & 0o200).not.toBe(0);
    } finally {
      if (savedBin === undefined) delete process.env.SA_ARCHON_BIN;
      else process.env.SA_ARCHON_BIN = savedBin;
      for (const [path] of sources) fs.chmodSync(path, 0o644);
      for (const path of ['templates/.archon/commands', 'templates/.archon/scripts'])
        fs.chmodSync(join(source, path), 0o755);
      validation.mockRestore();
    }
  })
);

test('ENV_PRECHECK generated helper runs independently with no source checkout imports', () => {
  const root = tmp();
  const keys = ['SUPERAGENT_HOME', 'ARCHON_HOME'] as const,
    saved = keys.map(k => process.env[k]);
  try {
    Object.assign(process.env, {
      SUPERAGENT_HOME: join(root, 'home'),
      ARCHON_HOME: join(root, 'home/archon'),
    });
    install();
    const repo = gitRepo(root),
      plan = loadPlan(fixturePlan(root, repo), [root]);
    const engine = gitRepo(tmp()),
      clean = coord.cleanEngine;
    const boundary = spyOn(coord, 'cleanEngine').mockImplementation(() => clean(engine));
    const validation = spyOn(archon, 'archon').mockReturnValue({ code: 0, out: '', err: '' });
    let gen: ReturnType<typeof generate>;
    try {
      gen = generate(plan, 'env-precheck');
    } finally {
      validation.mockRestore();
      boundary.mockRestore();
    }
    const source = readFileSync(join(gen.dir, '.archon/scripts/env-precheck.ts'), 'utf8');
    expect(source).not.toContain('../../../src');
    const p = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        '-e',
        `import { envPrecheck } from './.archon/scripts/env-precheck.ts'; console.log(JSON.stringify(envPrecheck(${JSON.stringify(repo)})));`,
      ],
      { cwd: gen.dir, stdout: 'pipe', stderr: 'pipe' }
    );
    expect(p.exitCode, p.stderr.toString()).toBe(0);
    expect(JSON.parse(p.stdout.toString())).toMatchObject({
      ok: true,
      dependencies: 'not_required',
    });
  } finally {
    keys.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    });
  }
});

test('SHIFT_LEFT_ACCEPT generated code/repair/fix require acceptance before delivery', () => {
  const root = tmp();
  Object.assign(process.env, {
    SUPERAGENT_HOME: join(root, 'home'),
    ARCHON_HOME: join(root, 'archon'),
  });
  const engine = gitRepo(tmp());
  const clean = coord.cleanEngine;
  const boundary = spyOn(coord, 'cleanEngine').mockImplementation(() => clean(engine));
  try {
    const plan = loadPlan(fixturePlan(root, gitRepo(root)), [root]);
    const gen = generate(plan, 'shift-left');
    const workflow = Bun.YAML.parse(
      readFileSync(join(gen.dir, '.archon/workflows', gen.workflow, `${gen.workflow}.yaml`), 'utf8')
    );
    const commands = new Set(allNodesOf(workflow).map(n => n.command));
    for (const command of ['sa-code', 'sa-repair', 'sa-fix']) {
      expect(commands.has(command)).toBe(true);
      const prompt = readFileSync(join(gen.dir, '.archon/commands', `${command}.md`), 'utf8');
      for (const requirement of [
        '$$INPUTS.context_node.output.context_pack',
        '交付前运行 brief 中列给你的验收命令',
        '在当前 worktree',
        '提交干净后',
        'warmAccept',
        '绿灯即停',
        '保持相同 cwd 与环境前缀',
        '失败就在本会话继续修，直到全部通过',
        '把实际命令与退出码写进 `quick_checks`',
        'coder 自报永远不作为验收证据',
        '基线上就失败且与本次工作无关',
        '"cap":"environment"',
        '改用等价路径完成任务，并在 `deviations` 记录',
        '只有任务目标本身必须执行被拒绝的高危操作时',
        '`blocked`、`error_class: redline` 和非空 `needs`',
      ])
        expect(prompt).toContain(requirement);
      for (const stale of [
        '正式验收由引擎独占执行',
        '不要求交付前',
        '省事验证或跳过',
        '命中红线',
        '复验仍不通过即挂起',
        '不重跑前序里程碑验收',
      ])
        expect(prompt).not.toContain(stale);
      expect(prompt).toContain(
        command === 'sa-code'
          ? '按原样各运行一次'
          : command === 'sa-repair'
            ? '原生选择器定向重跑失败用例'
            : '失败的命令及受影响的其余命令'
      );
      expect(prompt).toContain(
        command === 'sa-repair'
          ? '资源检查仍使用上节包装前缀'
          : command === 'sa-code'
            ? '资源检查不要运行'
            : '标为引擎运行的检查不要运行'
      );
      expect(prompt).toContain(
        command === 'sa-fix'
          ? '引擎的 verify 照常独立复跑，是唯一的放行依据'
          : '引擎的 verify 独立运行全部 accept，是唯一的放行依据'
      );
    }
  } finally {
    boundary.mockRestore();
  }
}, 30_000);

test('browser wrapper shares engine slots, propagates exit and terminates its command', async () => {
  const root = tmp(),
    source = readFileSync(join(WETAMP, 'scripts/browser-slot.sh'), 'utf8');
  const locks = [join(root, 'browser-0.lock'), join(root, 'browser-1.lock')] as const;
  expect([...source.matchAll(/\/tmp\/superagent-browser-\d+\.lock/g)].map(m => m[0])).toEqual([
    ...RESOURCE_SLOTS.browser,
  ]);
  const script = join(root, 'browser-slot.sh'),
    trace = join(root, 'trace');
  fs.writeFileSync(script, source.replace(RESOURCE_SLOTS.browser.join(' '), locks.join(' ')));
  fs.chmodSync(script, 0o755);
  const lease = () => acquireResource('browser', 1000, locks);
  const leases = [await lease(), await lease()];
  const waiting = Bun.spawn([script, 'sh', '-c', `echo run > '${trace}'`], { stderr: 'pipe' });
  await Bun.sleep(100);
  expect(existsSync(trace)).toBe(false);
  await leases[0]!.release();
  expect(await waiting.exited).toBe(0);
  await leases[1]!.release();
  expect(Bun.spawnSync([script, 'sh', '-c', 'exit 7']).exitCode).toBe(7);
  const pidFile = join(root, 'pid');
  const running = Bun.spawn([script, 'sh', '-c', 'echo $$ > "$1"; sleep 30', 'sh', pidFile]);
  while (!existsSync(pidFile)) await Bun.sleep(10);
  running.kill('SIGTERM');
  expect(await running.exited).toBe(143);
  expect(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0)).toThrow();
  fs.writeFileSync(
    join(root, 'broken.sh'),
    source.replace(RESOURCE_SLOTS.browser.join(' '), `${root}/missing/0 ${root}/missing/1`)
  );
  const broken = Bun.spawnSync(['sh', join(root, 'broken.sh'), 'true'], { timeout: 1000 });
  expect(broken.exitCode).toBe(73);
  expect(broken.stderr.toString()).toContain('lock failed');
});

function withCleanEngine(check: () => void): () => void {
  return () => {
    const engine = gitRepo(tmp()),
      clean = coord.cleanEngine;
    const boundary = spyOn(coord, 'cleanEngine').mockImplementation(() => clean(engine));
    try {
      check();
    } finally {
      boundary.mockRestore();
    }
  };
}

function checkGeneratedRepo(): void {
  const root = tmp();
  const env = { SUPERAGENT_HOME: join(root, 'home'), ARCHON_HOME: join(root, 'home', 'archon') };
  Object.assign(process.env, env);
  install();
  const plan = loadPlan(fixturePlan(root, gitRepo(root)), [root]);
  sh('git remote remove origin', plan.repo);
  plan.packages[0].requirements = [{ id: 'r', text: 'core exists', verified_by: [0] }];
  plan.packages[0].scope.write = ['src/view.tsx:2-4'];
  plan.packages[1].scope.write = ['src/service.go', 'README.md'];
  const g = generate(plan, 'gen-0001');
  expect(
    JSON.parse(readFileSync(join(g.dir, 'plan.json'), 'utf8')).packages[0].requirements
  ).toEqual(plan.packages[0].requirements);
  expect(readFileSync(join(g.dir, 'briefs/core.md'), 'utf8')).toContain('"verified_by"');
  for (const script of ['browser-slot.sh', 'heavy-slot.sh'])
    expect(readFileSync(join(g.dir, '.archon/scripts', script), 'utf8')).toBe(
      readFileSync(join(WETAMP, 'scripts', script), 'utf8')
    );
  expect(fs.statSync(join(g.dir, '.archon/scripts/browser-slot.sh')).mode & 0o111).not.toBe(0);

  const principles = readFileSync(join(WETAMP, 'templates', '.archon', 'principles.md'), 'utf8');
  const frontendBrief = readFileSync(join(g.dir, 'briefs/core.md'), 'utf8');
  const backendBrief = readFileSync(join(g.dir, 'briefs/api.md'), 'utf8');
  expect(frontendBrief, 'generated frontend brief').toContain('### [FE]');
  expect(frontendBrief, 'generated frontend brief').not.toContain('### [BE]');
  expect(backendBrief).toContain('### [BE]');
  expect(backendBrief).not.toContain('### [FE]');
  const generated = Bun.YAML.parse(
    readFileSync(join(g.dir, '.archon', 'workflows', g.workflow, `${g.workflow}.yaml`), 'utf8')
  );
  const ai = allNodesOf(generated).filter(n => n.command);
  expect(JSON.parse(readFileSync(join(g.dir, 'accept-inputs.json'), 'utf8'))).toEqual(
    allNodesOf(generated)
      .filter(n => n.with?.kind === 'accept')
      .map(n => n.with)
  );
  expect(nodesOf(generated).find(n => n.id === 'sync-m1')).toBeDefined();
  expect(allNodesOf(generated).find(n => n.id === 'publish-m1')).toBeDefined();
  expect([...new Set(ai.map(n => n.command))].sort()).toEqual([
    'sa-code',
    'sa-fix',
    'sa-repair',
    'sa-review',
    'sa-review-delta',
  ]);
  for (const n of ai) {
    const prompt = readFileSync(join(g.dir, '.archon', 'commands', `${n.command}.md`), 'utf8');
    expect(prompt).not.toContain(principles);
    if (n.command === 'sa-review' || n.command === 'sa-review-delta')
      expect(prompt).toContain('判删减而非增补');
    expect(readFileSync(join(g.dir, '.archon/principles.md'), 'utf8')).toBe(principles);
    if (n.command === 'sa-code') {
      expect(prompt).toContain('拒绝须附工具调用证据');
      expect(prompt).toContain('在 `needs[].why` 引用该工具调用及原始返回');
      expect(prompt).toContain('status=done、error_class=null');
    }
  }
  for (const n of nodesOf(generated).filter(n => n.script || n.bash)) {
    expect(n.bash ?? '').not.toContain(principles);
    if (n.script && !isInlineScript(n.script)) {
      const path = join('.archon', 'scripts', `${n.script}.ts`);
      expect(readFileSync(join(g.dir, path), 'utf8')).toBe(
        readFileSync(join(WETAMP, 'templates', path), 'utf8')
      );
    }
  }
  expect(g.workflow).toBe('sa-gen-0001');
  for (const f of [
    '.archon/workflows/sa-gen-0001/sa-gen-0001.yaml',
    '.archon/commands/sa-code.md',
    '.archon/scripts/sa-check.ts',
    'briefs/core.md',
    'plan.json',
  ])
    expect(existsSync(join(g.dir, f))).toBe(true);
  expect(sh('git status --porcelain', g.dir)).toBe('');
  expect(existsSync(join(g.dir, 'reviewer-readonly.mcp.json'))).toBe(false);
  // console=codex 的评审节点允许测试写入，Archon 校验同样通过
  const codex = loadPlan(
    fixturePlan(root, plan.repo, p => (p.console = 'codex')),
    [root]
  );
  expect(generate(codex, 'gen-0002').workflow).toBe('sa-gen-0002');
  expect(readlinkSync(join(g.dir, 'archon'))).toEndWith('/bin/archon');
  expect(JSON.parse(readFileSync(join(g.dir, 'policy.json'), 'utf8')).budget_floor).toMatchObject({
    S: 200000,
  });
  const frozen = snapshotPolicy(loadTiers());
  expect(JSON.parse(readFileSync(join(g.dir, 'policy.json'), 'utf8'))).toEqual(frozen);
  expect(JSON.parse(readFileSync(join(g.dir, 'engine.json'), 'utf8')).policy_hash).toBe(
    frozen.hash
  );
  const config = Bun.YAML.parse(readFileSync(g.config, 'utf8')) as {
    assistants: { codex: { codexBinaryPath: string } };
  };
  expect(Bun.YAML.parse(readFileSync(join(g.dir, '.archon/config.yaml'), 'utf8'))).toEqual({
    ...config,
    worktree: { baseBranch: plan.base_ref },
  });
  expect(config).not.toHaveProperty('worktree');
  expect(config.assistants.codex.codexBinaryPath).toBe(join(g.dir, 'codex-worker'));
  expect(readFileSync(config.assistants.codex.codexBinaryPath, 'utf8')).toContain(
    join(g.dir, 'policy.json')
  );
  fs.mkdirSync(join(plan.repo, '.archon'), { recursive: true });
  fs.writeFileSync(join(plan.repo, '.archon/config.yaml'), 'worktree:\n  baseBranch: custom\n');
  const single = generate(
    { ...plan, mode: 'single:claude', packages: plan.packages.map(p => ({ ...p, risk: 'G0' })) },
    'gen-single'
  );
  const singleConfig = Bun.YAML.parse(readFileSync(single.config, 'utf8')) as {
    aliases: Record<string, { provider: string }>;
  };
  expect(Bun.YAML.parse(readFileSync(join(single.dir, '.archon/config.yaml'), 'utf8'))).toEqual(
    singleConfig
  );
  expect(singleConfig.aliases['@sa-coder'].provider).toBe('claude');
  expect(singleConfig.aliases['@sa-reviewer-G0'].provider).toBe('codex');
  const singleWorkflow = Bun.YAML.parse(
    readFileSync(
      join(single.dir, '.archon/workflows', single.workflow, `${single.workflow}.yaml`),
      'utf8'
    )
  );
  for (const n of nodesOf(singleWorkflow).filter(n => n.command)) {
    const model = (n as N & { model: string }).model;
    expect(singleConfig.aliases[model].provider).toBe(
      n.command!.startsWith('sa-review') ? 'codex' : 'claude'
    );
  }
  const thin = loadPlan(
    fixturePlan(root, plan.repo, p => (p.budget = { weighted_tokens: 700000 })),
    [root]
  );
  expect(() => generate(thin, 'gen-observe')).not.toThrow();
  expect(() => generate(thin, 'gen-0003')).not.toThrow();
  const fake = generate(plan, 'gen-fake', true);
  for (const command of new Set(ai.map(n => n.command))) {
    const path = join('.archon', 'commands', `${command}.md`);
    expect(readFileSync(join(fake.dir, path), 'utf8')).toBe(
      readFileSync(join(WETAMP, 'templates', path), 'utf8')
    );
  }
}

test(
  'generate writes a committed gen repo that archon validates',
  withCleanEngine(checkGeneratedRepo),
  60000
);

function checkMissingPrinciples(): void {
  const root = tmp();
  Object.assign(process.env, { SUPERAGENT_HOME: root, ARCHON_HOME: join(root, 'archon') });
  const read = fs.readFileSync;
  const principlesPath = join(WETAMP, 'templates', '.archon', 'principles.md');
  const spy = spyOn(fs, 'readFileSync').mockImplementation(
    new Proxy(read, {
      apply(target, thisArg, args) {
        if (args[0] === principlesPath) args[0] = join(root, 'missing-principles.md');
        return Reflect.apply(target, thisArg, args);
      },
    })
  );
  try {
    expect(() => generate(fixture, 'missing-principles')).toThrow(
      `cannot read required core principles: ${principlesPath}`
    );
    expect(existsSync(join(root, 'gen'))).toBe(false);
  } finally {
    spy.mockRestore();
  }
}

test(
  'generate fails clearly before writing gen when core principles are missing',
  withCleanEngine(checkMissingPrinciples)
);

test('delivery defaults: no deadline survives >24h and preserves explicit human signoff', () => {
  const { deadline: _deadline, ...plan } = fixture;
  const nodes = nodesOf(
    buildWorkflow(plan, milestones(plan), 'defaults', '/GEN', false, NOW + 48 * 3600_000)
  );
  expect(nodes.find(n => n.id === 'human-m2')?.approval).toEqual({
    message: 'Approve delivery milestone m2',
    decisions: [{ id: 'approve' }, { id: 'reject' }],
  });
  expect(nodes.find(n => n.id === 'signoff-m2')?.bash).toBe('true');
  expect(nodes.find(n => n.id === 'integrate-m2')).toBeDefined();
  expect(() =>
    buildWorkflow(
      fixture,
      milestones(fixture),
      'defaults',
      '/GEN',
      false,
      Date.parse(fixture.deadline!)
    )
  ).toThrow(/already passed/);
});

test('role efficiency handoff resolves prior work without model calls or skipped-branch guesses', () => {
  const gen = tmp(),
    repo = gitRepo(tmp());
  fs.mkdirSync(join(gen, 'briefs'));
  for (const p of fixture.packages)
    fs.writeFileSync(join(gen, 'briefs', `${p.id}.md`), renderBrief(p, '', capsOf(fixture, p, [])));
  fs.writeFileSync(join(gen, 'plan.json'), JSON.stringify(fixture));
  fs.writeFileSync(
    join(gen, 'execution.json'),
    JSON.stringify(executionTable(fixture, loadTiers()))
  );
  const nodes = allNodesOf(buildWorkflow(fixture, milestones(fixture), 'handoff', gen, false, NOW));
  const handoff = nodes.find(n => n.id === 'handoff-m1')!;
  const work = {
    status: 'done',
    changed_files: ['core.txt'],
    quick_checks: [{ cmd: 'test -f core.txt', exit: 0 }],
    notes: '$HOME `literal`',
    deviations: [],
    needs: [],
  };
  const ctx: ShellInputContext = {
    workflowRun: { id: 'handoff', user_message: '', metadata: {} },
    artifactsDir: gen,
    stateDir: '',
    baseBranch: '',
    docsDir: '',
    nodeOutputs: new Map<
      string,
      ShellInputContext['nodeOutputs'] extends Map<string, infer V> ? V : never
    >([
      [
        'code-core',
        { state: 'completed' as const, output: JSON.stringify(work), structuredOutput: work },
      ],
      [
        'repair-core',
        { state: 'skipped' as const, output: '', cause: { kind: 'condition', expr: 'false' } },
      ],
    ]),
  };
  const bound = resolveNodeBindings(
    handoff.id,
    handoff.with as Parameters<typeof resolveNodeBindings>[1],
    ctx,
    undefined
  );
  expect(bound.previous_fix).toBe('$LOOP_PREV.fix-m1.output');
  // The loop executor expands LOOP_PREV after binding, empty on the first repair.
  bound.previous_fix = '';
  expect(bound.work_code_core).toEqual(work);
  expect(bound.work_repair_core).toBeNull();
  const result = Bun.spawnSync(
    [
      process.execPath,
      '--no-env-file',
      'run',
      join(WETAMP, 'templates/.archon/scripts/sa-context.ts'),
    ],
    {
      cwd: repo,
      env: {
        ...process.env,
        ARTIFACTS_DIR: gen,
        ...Object.fromEntries(
          Object.entries(bound).map(([k, v]) => [
            `INPUTS_${k.toUpperCase()}`,
            typeof v === 'object' ? JSON.stringify(v) : String(v),
          ])
        ),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );
  const diagnostics = result.stderr.toString().trim().split('\n').filter(Boolean);
  expect(diagnostics).toEqual([]);
  expect(result.exitCode).toBe(0);
  const path = JSON.parse(result.stdout.toString()).handoff;
  expect(JSON.parse(readFileSync(path, 'utf8')).work).toEqual({
    CODE_CORE: work,
    REPAIR_CORE: null,
  });
  expect(handoff.command).toBeUndefined();
  expect(nodes.find(n => n.id === 'fix-m1')?.with?.prior_work).toBe('$handoff-m1.output.handoff');
  expect(nodes.find(n => n.id === 'repair-core')?.with?.prior_work).toBe('$code-core.output');
  expect(handoff.with?.previous_fix).toBe('$LOOP_PREV.fix-m1.output');
  ctx.nodeOutputs.set('repair-core', { state: 'failed', output: '', error: 'fixture failure' });
  expect(() =>
    resolveNodeBindings(
      handoff.id,
      handoff.with as Parameters<typeof resolveNodeBindings>[1],
      ctx,
      undefined
    )
  ).toThrow('failed');
});

test('role efficiency ignores declarations unless review_reason or the diff requires review', () => {
  const tiers = fixtureTiers();
  for (const [risk, mode, review, reason, diffRequired, needed] of [
    ['G1', undefined, false, undefined, false, false],
    ['G1', undefined, true, undefined, false, false],
    ['G2', undefined, false, undefined, false, false],
    ['G1', 'strict', false, undefined, false, false],
    ['G1', undefined, false, 'user requested review', false, true],
    ['G1', undefined, false, undefined, true, true],
  ] as const) {
    const p = structuredClone(fixture);
    p.packages = [{ ...p.packages[0], risk, review, review_reason: reason }];
    if (mode) p.mode = mode;
    const ms = milestones(p);
    const nodes = allNodesOf(buildWorkflow(p, ms, 'roles', '/GEN', false, NOW, tiers));
    const condition = nodes.find(n => n.id === 'review-m1')!.when!;
    expect(
      evaluateCondition(
        condition,
        new Map([
          [
            'diff-m1',
            {
              state: 'completed',
              output: JSON.stringify({
                disposition: 'advance',
                review_required: diffRequired,
                review_eligible: reviewEligible(
                  'advance',
                  Boolean(reason) || diffRequired,
                  false,
                  false,
                  false
                ),
              }),
            },
          ],
        ])
      ).result
    ).toBe(needed);
    expect(nodes.filter(n => n.command).map(n => n.command)).toEqual([
      'sa-code',
      'sa-repair',
      'sa-fix',
      'sa-review',
      'sa-fix',
      'sa-review-delta',
    ]);
    expect(nodes.find(n => n.id === 'fix-m1')?.when).toBe("$handoff-m1.output.run_fix == 'true'");
    expect(nodes.find(n => n.id === 'verify-core')?.with?.kind).toBe('accept');
    expect(nodes.find(n => n.id === 'settle-core')?.with?.kind).toBe('settle');
    expect(nodes.find(n => n.id === 'settle-core')?.with?.first).toEqual({
      from: '$verify-core.output.disposition',
      if_skipped: 'fail',
    });
  }
});

test('NO_HOLD generated acceptance uses bounded repairs and no durable human wait', () => {
  const p = structuredClone(fixture);
  for (const pkg of p.packages) pkg.signoff = 'auto';
  const workflow = buildWorkflow(p, milestones(p), 'no-hold', '/tmp/no-hold', true, 0);
  const nodes = workflow.nodes as Record<string, unknown>[];
  const acceptance = nodes.filter(n => /^(verify|settle|diff|gate)-/.test(String(n.id)));
  expect(acceptance.length).toBeGreaterThan(0);
  for (const node of acceptance) {
    expect(node.wait).toBeUndefined();
    expect(node.approval).toBeUndefined();
    expect(node.retry).toBeUndefined();
  }
  expect(nodes.find(n => n.id === 'repair-core')?.when).toBe(
    "$verify-core.output.disposition == 'repair'"
  );
});

test('DURABLE_DELIVERY generated sync receives run id through real Archon execution', () => {
  const root = tmp(),
    repo = gitRepo(join(root, 'repo')),
    run = newRunId(new Date(NOW));
  const delivery = { checkout: '/repo', branch: 'feature', head: 'a'.repeat(40) };
  const single = structuredClone(fixture);
  single.packages[1].milestone = 'm1';
  const workflow = buildWorkflow(
    single,
    milestones(single),
    run,
    '/GEN',
    false,
    NOW,
    loadTiers(),
    undefined,
    delivery
  );
  const sync = nodesOf(workflow).find(n => n.id === 'sync-m1')!;
  expect(sync).toMatchObject({ depends_on: ['environment'] });
  expect(nodesOf(workflow).find(n => n.id === 'sync-review-m1')?.bash).toContain(
    'INPUTS_OUTPUT=sync-review-m1'
  );
  expect(allNodesOf(workflow).find(n => n.id === 'diff-resync-m1')?.with).toMatchObject({
    acceptance_evidence: '$ARTIFACTS_DIR/accepted-m1.json',
    delta_remerge: '1',
    terminal: 'unless_resolved',
    sync_status: '$resync-m1-ready.output.status',
  });
  const observed = join(root, 'received-run.json');
  const preload = join(root, 'delivery-probe.ts');
  // Observe the stable integration entry before authorization can run.
  fs.writeFileSync(
    preload,
    `if (process.argv[1] === ${JSON.stringify(join(WETAMP, 'src/land.ts'))}) {
      await Bun.write(${JSON.stringify(observed)}, JSON.stringify({ run: process.env.INPUTS_RUN }));
      console.log(JSON.stringify({ status: 'noop', target_tip: 'a'.repeat(40), merge_base: 'a'.repeat(40), head: 'a'.repeat(40), generation: 1 }));
      process.exit(0);
    }`
  );
  const workflows = join(repo, '.archon/workflows');
  fs.mkdirSync(workflows, { recursive: true });
  fs.writeFileSync(
    join(workflows, 'delivery-input.yaml'),
    Bun.YAML.stringify({
      name: 'delivery-input',
      description: 'Generated delivery process input contract',
      nodes: [{ id: 'environment', bash: 'true' }, sync],
    })
  );
  const env = fixtureEnv({
    SUPERAGENT_HOME: join(root, 'home'),
    ARCHON_HOME: join(root, 'home/archon'),
    INPUTS_RUN: 'wrong-inherited-run',
    BUN_OPTIONS: `${process.env.BUN_OPTIONS ?? ''} --preload=${preload}`,
  });
  const ack = workflowCli(
    repo,
    env,
    'run',
    'delivery-input',
    '--workflow-source',
    repo,
    '--cwd',
    repo,
    '--no-worktree',
    '--detach'
  );
  const waited = workflowCli(repo, env, 'wait', String(ack?.runId), '--timeout', '20');
  expect(waited).toMatchObject({ attention: { status: 'completed' } });
  expect(JSON.parse(readFileSync(observed, 'utf8'))).toEqual({ run });
}, 30_000);

test.each(['', 'bad-id', "ab'cd", 'ab\n', '$(echo bad)', 'ab cd'])(
  'DURABLE_DELIVERY rejects unsafe run id %j before building a shell command',
  run => {
    expect(() =>
      buildWorkflow(fixture, milestones(fixture), run, '/GEN', false, NOW, loadTiers(), undefined, {
        checkout: '/repo',
        branch: 'feature',
        head: 'a'.repeat(40),
      })
    ).toThrow('delivery: invalid run id');
  }
);

// The gate's C bindings carry complete acceptance outputs, including checkout fingerprints.
// prettier-ignore
test('gate rejects oversized resolved env before spawn without interpreting review', () => {
  const ctx: ShellInputContext = {
    workflowRun: { id: 'big', user_message: '', metadata: {} },
    artifactsDir: '/art', stateDir: '/state', baseBranch: 'dev', docsDir: '/docs',
    nodeOutputs: new Map([['diff', { state: 'completed', output: JSON.stringify({ log: '中'.repeat(180000) }) }]]),
  };
  const node = { id: 'gate', kind: 'exec' as const, script: 'sa-check', runtime: 'bun' as const, with: { C1: '$diff.output' } };
  expect(() => inputEnvVars(node, ctx)).toThrow('engine_execution_boundary');
  expect(() => inputEnvVars(node, ctx)).toThrow('INPUTS_C1=540021 bytes');
  ctx.nodeOutputs.set('diff', { state: 'completed', output: JSON.stringify({ path: '/art/result.json' }) });
  expect(inputEnvVars(node, ctx).INPUTS_C1).toBe('{"path":"/art/result.json"}');
  node.with.C1 = 'x'.repeat(70000);
  Object.assign(node.with, { C2: 'y'.repeat(70000) });
  expect(() => inputEnvVars(node, ctx)).toThrow('env budget');
});

test('offline Codex lets the ordered coder chain lead on Neon or Claude; offline Gemini rejects gemini_review', async () => {
  const tiers = structuredClone(loadTiers());
  tiers.routing.coder = { models: ['gpt-6.2-sol', 'gemini-4-neon-high', 'claude-opus-5-5'] };
  const state = (...offline: Console[]) => ({
    budget: { degraded: false, notice: '' },
    claude: { state: 'up' as const, probe_failures: 0 },
    offline,
  });
  const plan: Plan = { ...structuredClone(fixture), repo: gitRepo(tmp()), mode: 'auto' };
  const code = (s: ReturnType<typeof state>) =>
    nodesOf(
      buildWorkflow(
        plan,
        milestones(plan),
        'off',
        '/GEN',
        false,
        NOW,
        tiers,
        undefined,
        undefined,
        undefined,
        s
      )
    ).find(n => n.id === 'code-core')!;
  expect(code(state('codex'))).toMatchObject({ model: '@sa-agy-coder', context: 'fresh' });
  expect(code(state('codex', 'gemini'))).toMatchObject({
    model: '@sa-coder',
    maxBudgetUsd: tiers.policy.coder_budget_usd.claude,
  });
  expect(runAliases('claude', tiers, 'auto', state('codex', 'gemini'))['@sa-coder'].model).toBe(
    'claude-opus-5-5'
  );
  installSuperagentSpi();
  const engine = spyOn(coord, 'cleanEngine').mockReturnValue('fixture');
  const validation = spyOn(archon, 'archon').mockReturnValue({ code: 0, out: '', err: '' });
  try {
    const gen = (p: Plan, run: string, s: ReturnType<typeof state>) =>
      generate(p, run, false, undefined, undefined, undefined, undefined, s, tiers);
    const { layer } = await loadWorkflowRunConfigFile(gen(plan, 'off-neon', state('codex')).config);
    expect(layer.aliases?.['@sa-agy-coder']).toEqual({
      provider: 'agy',
      model: 'gemini-4-neon-high',
    });
    expect(layer.aliases?.['@sa-coder']).toMatchObject({ model: 'claude-opus-5-5' });
    expect(() => gen({ ...plan, gemini_review: true }, 'off-gemini', state('gemini'))).toThrow(
      '已下线：gemini'
    );
  } finally {
    validation.mockRestore();
    engine.mockRestore();
  }
}, 60_000);

// prettier-ignore
test('run and quick plans bind the weighted model to code and repair nodes', () => {
  const tiers = loadTiers();
  delete tiers.routing.coder_auto_fallback;
  tiers.routing.coder = {
    models: ['gpt-shared', 'claude-shared'],
    by_kind: { frontend: { share: { claude: 100 } } },
  };
  const state = { budget: { degraded: false, notice: '' },
    claude: { state: 'up' as const, probe_failures: 0 }, executable: () => true };
  for (const id of ['p1', 'quick']) {
    const plan = { ...structuredClone(fixture), repo: gitRepo(tmp()), mode: 'auto' as const };
    plan.packages = [{ ...plan.packages[0], id, kind: 'frontend' }];
    const workflow = buildWorkflow(plan, milestones(plan), 'seed', tmp(), false, 0, tiers,
      undefined, undefined, undefined, state);
    for (const node of [`code-${id}`, `repair-${id}`])
      expect(nodesOf(workflow).find(n => n.id === node)).toMatchObject({ model: '@sa-coder-1' });
    const prior = executionTable(plan, tiers);
    bindCoderRoutes(prior, plan, tiers, 'seed', state);
    const changed = structuredClone(tiers);
    changed.routing.coder.by_kind = { frontend: { share: { codex: 100 } } };
    const resumed = executionTable(plan, changed);
    bindCoderRoutes(resumed, plan, changed, 'seed', state, prior);
    expect(resumed[`code-${id}`].coder?.provider).toBe('claude');
    expect(resumed[`repair-${id}`].coder).toEqual(resumed[`code-${id}`].coder);
  }
});

test('generate coalesces <=L same-milestone packages only when not carried; buildWorkflow stays pure and agy resolve resumes', () => {
  const root = tmp(),
    repo = gitRepo(root);
  const plan: Plan = {
    ...structuredClone(fixture),
    repo,
    mode: 'single:gemini',
    packages: [
      {
        ...structuredClone(fixture.packages[0]),
        id: 'p1',
        milestone: 'm1',
        size: 'S',
        scope: { write: ['a.ts'] },
        accept: [{ cmd: 'true', timeout_s: 5 }],
      },
      {
        ...structuredClone(fixture.packages[0]),
        id: 'p2',
        milestone: 'm1',
        size: 'S',
        scope: { write: ['b.ts'] },
        accept: [{ cmd: 'true', timeout_s: 5 }],
      },
    ],
  };
  const pureNodes = nodesOf(buildWorkflow(plan, milestones(plan), 'pure', root));
  expect(pureNodes.filter(n => n.id.startsWith('code-')).map(n => n.id)).toEqual([
    'code-p1',
    'code-p2',
  ]);
  const engine = spyOn(coord, 'cleanEngine').mockReturnValue('fixture');
  const validation = spyOn(archon, 'archon').mockReturnValue({ code: 0, out: '', err: '' });
  const delivery = { branch: 'main', head: 'a'.repeat(40), checkout: repo };
  try {
    const savedHome = process.env.SUPERAGENT_HOME;
    process.env.SUPERAGENT_HOME = root;
    try {
      const who = coord.caller();
      coord.coord().claim(coord.repoScope(repo), who);
      coord.coord().claim(coord.runScope({ run_id: '20261226-0001', repo }), who);
      const coalesced = generate(plan, '20261226-0001', false, undefined, undefined, delivery);
      const coalescedPlan = JSON.parse(
        readFileSync(join(coalesced.dir, 'plan.json'), 'utf8')
      ) as Plan;
      expect(coalescedPlan.packages.map(p => p.id)).toEqual(['p1']);
      const wf = Bun.YAML.parse(
        readFileSync(
          join(
            coalesced.dir,
            '.archon/workflows',
            coalesced.workflow,
            `${coalesced.workflow}.yaml`
          ),
          'utf8'
        )
      ) as Record<string, unknown>;
      const wfNodes = nodesOf(wf);
      expect(wfNodes.filter(n => n.id.startsWith('code-')).map(n => n.id)).toEqual(['code-p1']);
      expect(wfNodes.find(n => n.id === 'resolve-sync-review-m1')).toMatchObject({
        model: '@sa-agy-coder',
        context: { resume: 'code-p1' },
      });
      const carried = generate(plan, '20261226-0002', false, undefined, {
        from: 'prior',
        packages: ['p1'],
      });
      const carriedPlan = JSON.parse(readFileSync(join(carried.dir, 'plan.json'), 'utf8')) as Plan;
      expect(carriedPlan.packages.map(p => p.id)).toEqual(['p1', 'p2']);
    } finally {
      if (savedHome === undefined) delete process.env.SUPERAGENT_HOME;
      else process.env.SUPERAGENT_HOME = savedHome;
    }
  } finally {
    validation.mockRestore();
    engine.mockRestore();
  }
});

test('in-process workflow validation skips archon CLI without SA_ARCHON_BIN and delegates when set', () => {
  const root = tmp(),
    keys = ['SUPERAGENT_HOME', 'ARCHON_HOME', 'SA_ARCHON_BIN'] as const,
    saved = keys.map(k => process.env[k]);
  const engine = spyOn(coord, 'cleanEngine').mockReturnValue('fixture');
  const cli = spyOn(archon, 'archon').mockReturnValue({ code: 0, out: '', err: '' });
  try {
    Object.assign(process.env, { SUPERAGENT_HOME: root, ARCHON_HOME: join(root, 'archon') });
    delete process.env.SA_ARCHON_BIN;
    const plan = loadPlan(fixturePlan(root, gitRepo(root)), [root]);
    const gen = generate(plan, 'inproc-0001');
    expect(cli).not.toHaveBeenCalled();
    const runConfig = Bun.YAML.parse(readFileSync(gen.config, 'utf8')) as {
      aliases: Record<string, { provider: string; model: string; effort?: string }>;
      env?: Record<string, string>;
    };
    fs.unlinkSync(join(gen.dir, '.archon/commands/sa-code.md'));
    expect(() => validateGeneratedWorkflow(gen.dir, gen.workflow, runConfig, 'claude')).toThrow(
      'generated workflow invalid'
    );
    process.env.SA_ARCHON_BIN = join(root, 'stub-archon');
    generate(plan, 'inproc-0002');
    expect(cli).toHaveBeenCalledWith([
      'validate',
      'workflows',
      'sa-inproc-0002',
      '--cwd',
      join(root, 'gen/inproc-0002'),
    ]);
  } finally {
    keys.forEach((k, i) =>
      saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])
    );
    cli.mockRestore();
    engine.mockRestore();
  }
});

test('copyOwnerWritable uses COPYFILE_FICLONE with fallback and keeps owner-writable permissions', () => {
  const root = tmp(),
    src = join(root, 'src'),
    dst = join(root, 'dst');
  fs.mkdirSync(join(src, 'sub'), { recursive: true });
  fs.writeFileSync(join(src, 'sub/a.txt'), 'alpha');
  fs.writeFileSync(join(src, 'run.sh'), '#!/bin/sh\necho ok\n');
  fs.chmodSync(join(src, 'sub/a.txt'), 0o444);
  fs.chmodSync(join(src, 'run.sh'), 0o555);
  fs.chmodSync(join(src, 'sub'), 0o555);
  const realCopy = fs.copyFileSync,
    modes: (number | undefined)[] = [];
  let tripped = false;
  const spy = spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
    modes.push(mode);
    if (!tripped && mode === fs.constants.COPYFILE_FICLONE) {
      tripped = true;
      throw Object.assign(new Error('clone unsupported'), { code: 'ENOTSUP' });
    }
    return realCopy(from, to, mode);
  });
  try {
    copyOwnerWritable(src, dst, true);
    expect(modes).toContain(fs.constants.COPYFILE_FICLONE);
    expect(modes).toContain(undefined);
    expect(readFileSync(join(dst, 'sub/a.txt'), 'utf8')).toBe('alpha');
    expect(fs.statSync(join(dst, 'sub/a.txt')).mode & 0o200).not.toBe(0);
    expect(fs.statSync(join(dst, 'run.sh')).mode & 0o300).toBe(0o300);
    expect(fs.statSync(join(dst, 'sub')).mode & 0o200).not.toBe(0);
  } finally {
    spy.mockRestore();
    fs.chmodSync(join(src, 'sub'), 0o755);
    fs.chmodSync(join(src, 'sub/a.txt'), 0o644);
    fs.chmodSync(join(src, 'run.sh'), 0o755);
  }
});

test('generated resync records pre-merge HEAD and diff-resync passes it as INPUTS_DELTA_BASE', () => {
  const root = tmp(),
    repo = gitRepo(root),
    art = join(root, 'art'),
    keys = ['SUPERAGENT_HOME', 'ARCHON_HOME', 'SA_ARCHON_BIN'] as const,
    saved = keys.map(k => process.env[k]);
  const engine = spyOn(coord, 'cleanEngine').mockReturnValue('fixture');
  try {
    Object.assign(process.env, { SUPERAGENT_HOME: root, ARCHON_HOME: join(root, 'archon') });
    delete process.env.SA_ARCHON_BIN;
    fs.mkdirSync(art, { recursive: true });
    const gen = generate(loadPlan(fixturePlan(root, repo), [root]), 'resync-file');
    const wf = Bun.YAML.parse(
      readFileSync(join(gen.dir, '.archon/workflows', gen.workflow, `${gen.workflow}.yaml`), 'utf8')
    );
    const resyncNode = allNodesOf(wf).find(n => n.id === 'resync-m1')!,
      diffNode = allNodesOf(wf).find(n => n.id === 'diff-resync-m1')!;
    const beforeHead = sh('git rev-parse HEAD', repo).trim();
    const rec = Bun.spawnSync(['bash', '-c', resyncNode.bash!], {
      cwd: repo,
      env: { ...process.env, ARTIFACTS_DIR: art },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(rec.exitCode, rec.stderr.toString()).toBe(0);
    expect(readFileSync(join(art, '.resync-base-m1'), 'utf8').trim()).toBe(beforeHead);
    expect(JSON.parse(rec.stdout.toString())).toMatchObject({ status: 'noop', head: beforeHead });
    fs.writeFileSync(join(repo, 'core.txt'), 'post-resync\n');
    sh('git add core.txt && git commit -qm after', repo);
    fs.writeFileSync(
      join(gen.dir, '.archon/scripts/sa-check.ts'),
      'process.stdout.write(process.env.INPUTS_DELTA_BASE ?? "");'
    );
    const run = Bun.spawnSync([process.execPath, '--no-env-file', '-e', diffNode.script!], {
      cwd: repo,
      env: { ...process.env, INPUTS_DELTA_BASE_FILE: join(art, '.resync-base-m1') },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(run.stdout.toString()).toBe(beforeHead);
  } finally {
    keys.forEach((k, i) =>
      saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])
    );
    engine.mockRestore();
  }
});

test('single:grok and offline grok-lead emit @sa-grok-coder while default auto allocates zero grok', async () => {
  installSuperagentSpi();
  const plan = { ...structuredClone(fixture), repo: gitRepo(tmp()) },
    tiers = loadTiers();
  const engine = spyOn(coord, 'cleanEngine').mockReturnValue('fixture');
  try {
    const autoGen = generate({ ...plan, mode: 'auto' }, 'grok-auto');
    expect(
      (await loadWorkflowRunConfigFile(autoGen.config)).layer.aliases?.['@sa-grok-coder']
    ).toBeUndefined();
    expect(Object.values(autoGen.coder_routes ?? {}).every(r => r.vendor !== 'grok')).toBe(true);
    const singleGen = generate({ ...plan, mode: 'single:grok' }, 'grok-single');
    const singleCfg = (await loadWorkflowRunConfigFile(singleGen.config)).layer.aliases ?? {};
    expect(singleCfg['@sa-grok-coder']).toEqual({
      provider: 'grok',
      model: tiers.routing.grok!.code![0],
    });
    expect(singleCfg['@sa-coder'].provider).toBe('codex');
    const wf = Bun.YAML.parse(
      readFileSync(
        join(singleGen.dir, '.archon/workflows', singleGen.workflow, `${singleGen.workflow}.yaml`),
        'utf8'
      )
    );
    expect(nodesOf(wf).find(n => n.id === 'code-core')).toMatchObject({
      model: '@sa-grok-coder',
      effort: expect.any(String),
    });
    const custom = structuredClone(tiers);
    custom.routing.coder = { models: ['gpt-6.2-sol', 'grok-4.7', 'claude-opus-5-5'] };
    const offState = {
      budget: { degraded: false, notice: '' },
      claude: { state: 'up' as const, probe_failures: 0 },
      offline: ['codex' as const],
    };
    const offGen = generate(
      { ...plan, mode: 'auto' },
      'grok-offline',
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      offState,
      custom
    );
    expect(
      (await loadWorkflowRunConfigFile(offGen.config)).layer.aliases?.['@sa-grok-coder']
    ).toEqual({ provider: 'grok', model: 'grok-4.7' });
  } finally {
    engine.mockRestore();
  }
}, 60_000);

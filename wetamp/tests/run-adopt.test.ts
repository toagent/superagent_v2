import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { getAgentProvider, providerRegistry } from '@archon/providers';
import {
  loadWorkflowRunConfigFile,
  sealWorkflowRunConfig,
  unsealWorkflowRunConfig,
} from '@archon/core/config/run-config';
import { prepareRunAiConfiguration } from '@archon/workflows/run-preflight';
import { resolveWorkflow } from '@archon/workflows/graph-plan';
import { parseWorkflow } from '@archon/workflows/loader';
import { makeTestResolvedWorkflow } from '@archon/workflows/test-utils';
import { workflowRunSchema } from '@archon/workflows/schemas/workflow-run';
import * as archonModule from '../src/archon';
import * as coordination from '../src/coord';
import { ledgerPath, loadLedger, main, type Ledger } from '../src/cli';
import { inspectProcess } from '../src/launcher';
import { fixtureArchon } from './fixtures/archon-stub';
import { fixturePlan, gitRepo, sh, tmp } from './helpers';
import { loadTiers, snapshotPolicy } from '../src/config';
import { generate } from '../src/generate';
import { installPolicyExecutor } from '../src/policy-executor';
import type { RunView } from '../src/archon';
import type { Plan } from '../src/plan';

const savedEnv = { ...process.env };
const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0).reverse()) spy.mockRestore();
  process.env = { ...savedEnv };
});

function setup(
  change: (next: Plan, state: { status: RunView['status']; repo: string }) => void = () => {},
  beforeValidate?: (dir: string) => void
) {
  const root = tmp(),
    repo = gitRepo(root),
    home = join(root, 'home'),
    stub = join(root, 'stub');
  sh('git switch -qc feature/adopt', repo);
  for (const dir of [join(home, 'runs'), join(home, 'archon'), join(stub, 'used')])
    mkdirSync(dir, { recursive: true });
  Object.assign(process.env, {
    SUPERAGENT_HOME: home,
    ARCHON_HOME: join(home, 'archon'),
    SA_ARCHON_BIN: join(stub, 'archon'),
    SUPERAGENT_WRITE_ROOTS: root,
    SUPERAGENT_MEMORY: 'off',
    SUPERAGENT_RELAY_QUOTA: 'off',
    GIT_CONFIG_GLOBAL: '/dev/null',
  });
  const oldPath = fixturePlan(root, repo),
    old = JSON.parse(readFileSync(oldPath, 'utf8')) as Plan;
  old.console = 'claude';
  old.packages = [old.packages[0]];
  const next = structuredClone(old),
    state: { status: RunView['status']; repo: string } = { status: 'failed', repo };
  change(next, state);
  const nextPath = join(root, 'next.json'),
    gen = join(home, 'gen', 'old-sa');
  writeFileSync(oldPath, JSON.stringify(old));
  writeFileSync(nextPath, JSON.stringify(next));
  mkdirSync(join(gen, 'hints'), { recursive: true });
  writeFileSync(join(gen, 'plan.json'), JSON.stringify(old));
  const ledger: Ledger = {
    run_id: 'old-sa',
    archon_run_id: 'old-engine',
    plan: oldPath,
    gen_dir: gen,
    repo: state.repo,
    branch: 'sa/old-sa',
    workflow: 'sa-old-sa',
    console: 'claude',
    started_at: '',
    transcript: '',
    log: '',
    // prettier-ignore
    adoptions: [{ at: '', from: 'r1', to: 'old-engine', engine_from: null, engine_to: '', reason: 'plan_replacement', packages: { core: { elapsed_ms: 20_000, failed_rounds: 1, first_failure: { node: 'code-core', reason: 'first', at: '', evidence: 'first.json' } } } }],
  };
  const pid = process.pid;
  const who = { client: 'agy', host: hostname(), pid, pid_start: inspectProcess(pid).start };
  spies.push(spyOn(coordination, 'caller').mockReturnValue(who));
  ledger.controller = coordination
    .coord()
    .claim(coordination.runScope(ledger), coordination.caller()).controller;
  writeFileSync(ledgerPath(ledger.run_id), JSON.stringify(ledger));
  const art = join(root, 'artifacts/runs/old-engine');
  mkdirSync(art, { recursive: true });
  const coder = {
    status: 'partial',
    needs: [{ cap: 'scope' }],
    blockers: ['old'],
    changed_files: ['core.txt'],
  };
  writeFileSync(join(art, 'verify-core.coder.json'), JSON.stringify(coder));
  // prettier-ignore
  const run = { id: 'old-engine', status: state.status, working_path: repo, output_root: root,
    started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:00:10Z',
    nodes: [{ nodeId: 'verify-core', state: 'failed', error: 'second' }] };
  writeFileSync(join(stub, 'get-000.json'), JSON.stringify(run));
  const calls: string[] = [];
  spies.push(
    spyOn(coordination, 'cleanEngine').mockReturnValue('a'.repeat(40)),
    spyOn(archonModule, 'archon').mockImplementation(args => {
      calls.push(args.join(' '));
      if (args[0] === 'validate') beforeValidate?.(args[args.indexOf('--cwd') + 1]);
      return fixtureArchon(stub, args);
    })
  );
  return { home, nextPath, calls };
}

test('run --adopt rejects incompatible plans and missing weighted bindings', () => {
  const cases = ['live', 'package', 'milestone', 'repo', 'kind', 'fake', 'real', 'binding'];
  for (const sample of cases) {
    const s = setup((next, state) => {
      if (sample === 'live') state.status = 'running';
      if (sample === 'package') next.packages[0].id = 'other';
      if (sample === 'milestone') next.packages[0].milestone = 'm2';
      if (sample === 'repo') state.repo = gitRepo(tmp());
      if (sample === 'kind') next.packages[0].kind = 'frontend';
    });
    const dir = join(s.home, 'gen', 'old-sa');
    if (sample === 'fake') writeFileSync(join(dir, 'engine.json'), JSON.stringify({ fake: true }));
    if (sample === 'binding') {
      const tiers = loadTiers();
      tiers.routing.coder_auto_fallback = true;
      writeFileSync(join(dir, 'policy.json'), JSON.stringify(snapshotPolicy(tiers)));
    }
    const args = ['run', s.nextPath, '--adopt', 'old-sa', '--allow-overlap', 'fixture'];
    expect(main([...args, ...(sample === 'real' ? ['--fake'] : [])])).toBe(1);
    expect(s.calls.some(call => call.startsWith('workflow run'))).toBe(false);
    expect(s.calls.some(call => /^workflow (cancel|abandon)/.test(call))).toBe(false);
    for (const spy of spies.splice(0).reverse()) spy.mockRestore();
  }
});

// prettier-ignore
test.each([undefined, 'codex', 'gemini'] as const)('run --adopt inherits the AI profile and frozen coder %s', async vendor => {
  const s = setup();
  const oldDir = join(s.home, 'gen', 'old-sa');
  const tiers = loadTiers();
  const [codex, neon, claude] = [tiers.routing.coder.models[0], tiers.routing.gemini!.code![0], 'claude-opus-5-5'];
  tiers.routing.coder = { models: [codex, neon, claude], share: vendor ? { [vendor]: 100 } : undefined };
  tiers.routing.coder_auto_fallback = true;
  const original = vendor && generate(
    JSON.parse(readFileSync(join(oldDir, 'plan.json'), 'utf8')), 'old-sa', false,
    undefined, undefined, undefined, undefined,
    { budget: { degraded: false, notice: '' }, claude: { state: 'up', probe_failures: 0 }, executable: () => true }, tiers
  );
  if (vendor) writeFileSync(join(s.home, 'model-routing.json'), JSON.stringify({
    coder: { models: [claude, codex, neon], share: { claude: 100 } }, offline: [vendor],
  }));
  expect(main(['run', s.nextPath, '--adopt', 'old-sa', '--allow-overlap', 'fixture'])).toBe(0);
  const call = s.calls.find(value => value.startsWith('workflow run')) ?? '';
  expect(call).toContain(' --adopt old-engine ');
  expect(call).not.toMatch(/ --(?:branch|from) /);
  const id = readdirSync(join(s.home, 'runs'))
    .map(file => file.slice(0, -5))
    .find(value => value !== 'old-sa');
  expect(id).toBeDefined();
  const ledger = loadLedger(id!);
  expect(ledger).toMatchObject({ branch: 'sa/old-sa', launch_branch: 'sa/old-sa' });
  // prettier-ignore
  expect(ledger.adoptions?.at(-1)).toMatchObject({
    from: 'old-engine',
    to: 'r2',
    carried: [],
    coded: [],
    packages: { core: { elapsed_ms: 30_000, failed_rounds: 2,
      first_failure: { node: 'code-core', reason: 'first' } } },
  });
  expect(readFileSync(join(ledger.gen_dir, 'hints/core.md'), 'utf8')).toContain('"changed_files"');
  const configPath = join(ledger.gen_dir, '.archon.adopt-config.yaml');
  expect(call).toContain(` --config ${configPath} `);
  const env = { SA_POLICY_PATH: join(ledger.gen_dir, 'policy.json') };
  expect(Bun.YAML.parse(readFileSync(configPath, 'utf8'))).toEqual({ env });
  expect(sh('git check-ignore .archon.adopt-config.yaml', ledger.gen_dir).trim()).toBe(
    '.archon.adopt-config.yaml'
  );
  installPolicyExecutor();
  process.env.TOKEN_ENCRYPTION_KEY = crypto.randomUUID().replaceAll('-', '').repeat(2);
  const workflowOf = (dir: string, name: string) => resolveWorkflow(parseWorkflow(
    readFileSync(join(dir, '.archon/workflows', name, `${name}.yaml`), 'utf8'), name, providerRegistry
  ).workflow!);
  const workflow = vendor ? workflowOf(ledger.gen_dir, ledger.workflow) : makeTestResolvedWorkflow({ name: 'adopt' });
  if (vendor) for (const id of ['code-core', 'repair-core']) {
    expect(workflow.nodes.find(node => node.id === id)).toMatchObject({
      model: vendor === 'codex' ? '@sa-coder-0' : '@sa-coder-1',
      ...(vendor === 'gemini' ? { context: id === 'repair-core' ? { resume: 'code-core' } : 'fresh' } : {}),
    });
  }
  let assistant: 'claude' | 'codex' = 'claude';
  const deps = {
    providers: providerRegistry,
    getAgentProvider,
    loadConfig: async () => ({
      assistant,
      assistants: { claude: { model: 'sonnet' }, codex: { model: 'gpt-5' } },
      commands: {},
      envVars: { SA_POLICY_PATH: '' },
    }),
    store: { getCodebaseEnvVars: async () => ({}) },
    sealRunConfig: sealWorkflowRunConfig,
    unsealRunConfig: unsealWorkflowRunConfig,
  };
  const prior = await prepareRunAiConfiguration(deps, original ? workflowOf(original.dir, original.workflow) : workflow, ledger.repo,
    original ? { runConfig: await loadWorkflowRunConfigFile(original.config) } : {});
  assistant = 'codex';
  const run = (metadata: Record<string, unknown>) =>
    workflowRunSchema.parse({
      id: 'fixture',
      workflow_name: workflow.name,
      status: 'failed',
      started_at: new Date(),
      user_message: '',
      metadata,
      origin: null,
      conversation_id: null,
      parent_conversation_id: null,
      codebase_id: null,
      outcome: null,
      completed_at: null,
      last_activity_at: null,
      working_path: null,
      user_id: null,
      parent_run_id: null,
      adopted_from_run_id: null,
      output_root: null,
      checkout_baseline: null,
    });
  const adopted = await prepareRunAiConfiguration(deps, workflow, ledger.repo, {
    aiConfigurationRun: run({ ai_configuration: prior.aiConfigurationSnapshot }),
    runConfig: await loadWorkflowRunConfigFile(configPath),
  });
  expect(adopted.aiConfigurationSnapshot).toEqual(prior.aiConfigurationSnapshot);
  expect(adopted.config.envVars).toEqual(env);
  const resumed = await prepareRunAiConfiguration(deps, workflow, ledger.repo, {
    continuationRun: run({
      ai_configuration: adopted.aiConfigurationSnapshot,
      run_config: adopted.runConfigMetadata,
    }),
  });
  expect(resumed.config.envVars).toEqual(env);
});

test('run --adopt stops before dispatch if the generated policy is missing', () => {
  const s = setup(undefined, dir => unlinkSync(join(dir, 'policy.json')));
  expect(main(['run', s.nextPath, '--adopt', 'old-sa', '--allow-overlap', 'fixture'])).toBe(1);
  const failures = join(s.home, 'launch-failures');
  const [failure] = readdirSync(failures);
  const { reason } = JSON.parse(readFileSync(join(failures, failure), 'utf8'));
  expect(reason).toMatch(/^承接启动缺少策略文件：.*\/policy\.json$/);
  expect(s.calls.some(call => call.startsWith('workflow run'))).toBe(false);
});

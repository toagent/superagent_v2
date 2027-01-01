import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import type {
  IAgentProvider,
  MessageChunk,
  ResultChunk,
  SendQueryOptions,
} from '@archon/provider-contract';
import { codexDescriptor } from '@archon/providers';
import { executePolicy, wrapPolicyProvider } from '../src/policy-executor';
import { loadTiers, snapshotPolicy, type Alias } from '../src/config';
import { readGrokHealth, recordAgyOutcome } from '../src/claude-health';
import { loadModelRouting } from '../src/model-routing';
import { describeExecution, executionNode, executionTable } from '../src/execution';
import type { Plan } from '../src/plan';
import {
  executePolicy as dispatchPolicy,
  MODEL_FAILURE_COOLDOWN_MS,
} from '@archon/workflows/policy-dispatch';
import { attemptIdentity, budgetUsage } from '../templates/.archon/scripts/sa-check';
import {
  readPolicyAttempts,
  writePolicyAttempts,
} from '../templates/.archon/scripts/policy-attempts';
import { agyGuardCommand, grokGuardCommand, grokHooksFile } from '../src/install-hooks';
import { fixtureTiers, gitRepo, tmp } from './helpers';

const pool: Alias[] = [
  { provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
  { provider: 'codex', model: 'gpt-6-sol', effort: 'high' },
  { provider: 'claude', model: 'claude-opus-5', effort: 'high' },
];
const success: ResultChunk = { type: 'result', text: 'done', tokens: { input: 5, output: 5 } };
function fake(
  run: (options: SendQueryOptions, resume?: string) => ResultChunk | Promise<ResultChunk>
): IAgentProvider {
  return {
    getType: () => 'codex',
    getCapabilities: () => codexDescriptor.capabilities,
    checkCredential: async () => ({ state: 'usable', source: 'native' }),
    async *sendQuery(_prompt, _cwd, resume, options) {
      yield await run(options ?? {}, resume);
      yield { type: 'settled' };
    },
  };
}
async function collect(stream: AsyncGenerator<MessageChunk>): Promise<MessageChunk[]> {
  const chunks: MessageChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}
function setup(
  first: ResultChunk,
  budget: Plan['budget'] = { launches: 10, weighted_tokens: 1000 }
) {
  const artifacts = tmp(),
    calls: string[] = [],
    sessions: (string | undefined)[] = [];
  const execution = {
    node: 'code-core',
    candidates: pool,
    artifacts,
    budget,
    floor: 20,
    events: () => [],
    requestedModel: pool[0].model,
    options: (a: Alias) => ({ model: a.model }),
    provider: 'codex' as const,
    sendQuery: fake((options, resume) => {
      calls.push(options.model!);
      sessions.push(resume);
      return options.model === pool[0].model ? first : success;
    }).sendQuery,
  };
  return { execution, calls, sessions, artifacts };
}
for (const [name, failure] of [
  ['model unavailable', 'misconfigured'],
  ['vendor overloaded', 'overloaded'],
  ['quota exhausted', 'quota_exhausted'],
] as const)
  test(`${name}: typed failure falls back in snapshot order and accounts for both attempts`, async () => {
    const s = setup({
      type: 'result',
      isError: true,
      failure: { class: failure, evidence: 'opaque diagnostic' },
      tokens: { input: 8, output: 2 },
    });
    const out = await collect(executePolicy(s.execution, 'prompt', '/scratch', 'original-session'));
    expect(s.calls).toEqual(pool.slice(0, 2).map(a => a.model));
    expect(s.sessions).toEqual(['original-session', undefined]);
    expect(out.filter(c => c.type === 'result')).toEqual([
      { ...success, tokens: { input: 13, output: 7 } },
    ]);
    const attempts = readPolicyAttempts(s.artifacts);
    expect(attempts[0]).toMatchObject({ status: 'failed', failure });
    expect(attempts[0].cooldown_until).toBeGreaterThan(
      Date.now() + MODEL_FAILURE_COOLDOWN_MS[failure] - 1000
    );
    expect(
      budgetUsage(
        [
          { event_type: 'node_started', step_name: 'code-core' },
          {
            event_type: 'node_completed',
            step_name: 'code-core',
            data: { spend: { tokens: { source: 'provider', value: { input: 10, output: 10 } } } },
          },
        ],
        20,
        attempts
      )
    ).toMatchObject({ launches: 2, weighted_tokens: 20 });
    expect(attemptIdentity(attempts, 'code-core')).toEqual({
      model: pool[1].model,
      strength: 'pinned',
    });
  });

test('all provider results and fallback attempts contribute to the emitted usage and budget', async () => {
  const s = setup(success);
  const provider: IAgentProvider = {
    ...fake(() => success),
    async *sendQuery(_prompt, _cwd, _resume, options) {
      yield { type: 'result', tokens: { input: 5, output: 2 } };
      yield options?.model === pool[0].model
        ? {
            type: 'result',
            isError: true,
            failure: { class: 'overloaded', evidence: 'typed' },
            tokens: { input: 7, output: 3 },
          }
        : success;
      yield { type: 'settled' };
    },
  };
  const chunks = await collect(
    executePolicy({ ...s.execution, sendQuery: provider.sendQuery }, 'p', '/scratch')
  );
  expect(chunks.at(-2)).toMatchObject({ tokens: { input: 22, output: 12 } });
  const attempts = readPolicyAttempts(s.artifacts);
  expect(attempts.map(a => a.tokens)).toEqual([
    { input: 12, output: 5 },
    { input: 10, output: 7 },
  ]);
  expect(budgetUsage([], 20, attempts)).toMatchObject({ launches: 2, weighted_tokens: 34 });
});

test('malformed persisted attempts fail closed instead of weakening budget or model identity', () => {
  const artifacts = tmp();
  for (const value of [
    null,
    [{}],
    [
      {
        id: 'x',
        node: 'code-core',
        provider: 'codex',
        model: 'gpt-6.1-sol',
        status: 'completed',
        tokens: { input: -1, output: 5 },
      },
    ],
    [
      {
        id: 'x',
        node: 'code-core',
        provider: 'codex',
        model: 'gpt-6.1-sol',
        status: 'completed',
        tokens: { input: 1, output: 1, cacheRead: 10 },
      },
    ],
  ]) {
    writeFileSync(join(artifacts, 'policy-attempts.json'), JSON.stringify(value));
    expect(() => readPolicyAttempts(artifacts)).toThrow('policy-attempts:');
  }
});

test('cooldown sorts the failed model after warm candidates and expires without resetting usage', async () => {
  const s = setup({
    type: 'result',
    failure: { class: 'overloaded', evidence: 'typed' },
    isError: true,
  });
  let now = 100;
  await collect(executePolicy({ ...s.execution, now: () => now }, 'p', '/scratch'));
  s.calls.length = 0;
  await collect(
    executePolicy({ ...s.execution, node: 'repair-core', now: () => now }, 'p', '/scratch')
  );
  expect(s.calls).toEqual([pool[1].model]);
  now += MODEL_FAILURE_COOLDOWN_MS.overloaded;
  s.calls.length = 0;
  await collect(
    executePolicy({ ...s.execution, node: 'fix-m1-r2', now: () => now }, 'p', '/scratch')
  );
  expect(s.calls).toEqual(pool.slice(0, 2).map(a => a.model));
  expect(readPolicyAttempts(s.artifacts)).toHaveLength(5);
});

test('untyped failure, unknown/auth classes and throws never trigger fallback', async () => {
  for (const result of [
    { type: 'result', isError: true, errors: ['model not found: quota exhausted'] },
    ...(['unknown', 'auth'] as const).map(failure => ({
      type: 'result' as const,
      isError: true,
      failure: { class: failure, evidence: 'model_not_found quota overloaded' },
    })),
  ] as ResultChunk[]) {
    const s = setup(result);
    expect((await collect(executePolicy(s.execution, 'p', '/scratch'))).at(-2)).toEqual(result);
    expect(s.calls).toHaveLength(1);
  }
  const s = setup(success);
  await expect(
    collect(
      executePolicy(
        {
          ...s.execution,
          sendQuery: fake(() => {
            throw new Error('quota exhausted');
          }).sendQuery,
        },
        'p',
        '/scratch'
      )
    )
  ).rejects.toThrow('quota exhausted');
  expect(readPolicyAttempts(s.artifacts)[0].status).toBe('failed');
});

function runtimeFixture() {
  const root = tmp(),
    artifacts = join(root, 'artifacts/runs/run');
  mkdirSync(artifacts, { recursive: true });
  const tiers = fixtureTiers(),
    policyPath = join(root, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(snapshotPolicy(tiers)));
  const plan = JSON.parse(
    readFileSync(join(import.meta.dir, 'fixtures/plan-two-pkgs.json'), 'utf8')
  ) as Plan;
  plan.console = 'claude';
  plan.budget = { launches: 20, weighted_tokens: 2_000_000 };
  writeFileSync(join(root, 'plan.json'), JSON.stringify(plan));
  const db = new Database(join(root, 'archon.db'));
  db.run(
    'CREATE TABLE remote_agent_workflow_runs (id TEXT, working_path TEXT, status TEXT, output_root TEXT, metadata TEXT, codebase_id TEXT, adopted_from_run_id TEXT)'
  );
  db.run(
    'CREATE TABLE remote_agent_workflow_events (workflow_run_id TEXT, event_type TEXT, step_name TEXT, data TEXT, event_order INTEGER)'
  );
  db.run('INSERT INTO remote_agent_workflow_runs VALUES (?, ?, ?, ?, ?, ?, ?)', [
    'run',
    root,
    'running',
    root,
    JSON.stringify({ execution_owner: { pid: process.pid } }),
    'repo',
    null,
  ]);
  db.close();
  return { root, artifacts, tiers, policyPath, plan };
}
/** 让 agyLaunch 的启动前提齐全：PATH 上有 agy、受管 hook 与网关变量，不依赖本机安装。 */
function agyReady(root: string): Record<string, string> {
  const bin = join(root, 'bin'),
    hooks = join(root, '.gemini/config');
  mkdirSync(bin, { recursive: true });
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(bin, 'agy'), '#!/bin/sh\n', { mode: 0o700 });
  const hook = { type: 'command', command: agyGuardCommand() };
  writeFileSync(
    join(hooks, 'hooks.json'),
    JSON.stringify({ superagent: { PreToolUse: [{ matcher: '*', hooks: [hook] }] } })
  );
  return {
    HOME: root,
    XDG_STATE_HOME: root,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    AGY_LLM_GATEWAY_URL: 'https://example.invalid',
    AGY_LLM_GATEWAY_API_KEY: 'fixture-gateway-key',
  };
}
async function inRuntime<T>(root: string, run: () => Promise<T>): Promise<T> {
  const before = [process.env.ARCHON_HOME, process.env.SUPERAGENT_HOME];
  process.env.ARCHON_HOME = root;
  process.env.SUPERAGENT_HOME = root;
  try {
    return await run();
  } finally {
    for (const [key, value] of [
      ['ARCHON_HOME', before[0]],
      ['SUPERAGENT_HOME', before[1]],
    ] as const)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
}

test('Codex resync uses frozen contracts, integration risk evidence and fix author exclusions', async () => {
  const s = runtimeFixture();
  s.plan.packages[0].risk = 'G0';
  writeFileSync(join(s.root, 'plan.json'), JSON.stringify(s.plan));
  writeFileSync(join(s.root, 'execution.json'), JSON.stringify(executionTable(s.plan, s.tiers)));
  const models: (string | undefined)[] = [];
  const provider = wrapPolicyProvider(
    fake(options => {
      models.push(options.model);
      return success;
    }),
    'codex'
  );
  const dispatch = (nodeId: string) =>
    inRuntime(s.root, () =>
      collect(
        provider.sendQuery('p', s.root, undefined, {
          env: { SA_POLICY_PATH: s.policyPath },
          nodeConfig: { nodeId },
        })
      )
    );
  await dispatch('resolve-resync-m1');
  await expect(dispatch('fix-resync-m1-r2')).rejects.toThrow('final-accept-m1.json');
  writeFileSync(join(s.artifacts, 'final-accept-m1.json'), JSON.stringify({ risk: 'G0' }));
  await dispatch('fix-resync-m1-r2');
  writeFileSync(join(s.artifacts, 'diff-resync-m1-r2.json'), JSON.stringify({ risk: 'G0' }));
  writePolicyAttempts(s.artifacts, [
    ...readPolicyAttempts(s.artifacts),
    ...['code-core', 'fix-resync-m1-r2'].map((node, i) => ({
      id: `historical-${i}`,
      node,
      provider: 'codex' as const,
      model: ['gpt-6.1-sol', 'gpt-6-sol'][i],
      status: 'completed' as const,
    })),
  ]);
  await dispatch('review-resync-m1-r2');
  expect(models).toHaveLength(3);
  expect(models.at(-1)).toBe('gpt-6-astra');
});

test('qualified starts distinguish resync from a normal milestone with the same local id', async () => {
  const s = runtimeFixture(),
    nodeId = 'review-resync-m1-r1';
  s.plan.packages[0].risk = 'G0';
  s.plan.packages[1].milestone = 'resync-m1';
  writeFileSync(join(s.root, 'plan.json'), JSON.stringify(s.plan));
  writeFileSync(join(s.artifacts, 'final-accept-m1.json'), JSON.stringify({ risk: 'G0' }));
  writeFileSync(join(s.artifacts, 'diff-resync-m1-r1.json'), JSON.stringify({ risk: 'G2' }));
  writePolicyAttempts(
    s.artifacts,
    ['code-core', 'code-api'].map(node => ({
      id: node,
      node,
      provider: 'codex',
      model: 'gpt-6.1-sol',
      status: 'completed',
    }))
  );
  const models: (string | undefined)[] = [];
  const provider = wrapPolicyProvider(
    fake(options => {
      models.push(options.model);
      return success;
    }),
    'codex'
  );
  for (const [i, step] of [`integrate-m1.${nodeId}`, nodeId].entries()) {
    const db = new Database(join(s.root, 'archon.db'));
    db.run('INSERT INTO remote_agent_workflow_events VALUES (?, ?, ?, ?, ?)', [
      'run',
      'node_started',
      step,
      '{}',
      i,
    ]);
    db.close();
    await inRuntime(s.root, () =>
      collect(
        provider.sendQuery('p', s.root, undefined, {
          env: { SA_POLICY_PATH: s.policyPath },
          nodeConfig: { nodeId },
        })
      )
    );
  }
  expect(models).toEqual(['gpt-6-sol', 'gpt-6-astra']);
});

test('POLICY-R1-01/02: same-vendor fallback preserves protected child env and the admitted slot', async () => {
  const s = runtimeFixture(),
    calls: SendQueryOptions[] = [];
  const env = {
    SA_POLICY_PATH: s.policyPath,
    GH_TOKEN: '',
    CODEX_CREDENTIAL: 'scratch-only',
    KEEP: 'yes',
  };
  const protectedEnvKeys = ['GH_TOKEN', 'CODEX_CREDENTIAL'];
  let held = false,
    admissions = 0;
  const native = fake(options => {
    expect(held).toBe(true);
    calls.push(options);
    const child = Bun.spawnSync(
      [
        'bun',
        '-e',
        'process.stdout.write(JSON.stringify([process.env.GH_TOKEN, process.env.CODEX_CREDENTIAL, process.env.KEEP]))',
      ],
      {
        env: { ...process.env, GH_TOKEN: 'ambient-scratch', ...options.env },
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual(['', 'scratch-only', 'yes']);
    expect(options.env).toMatchObject(env);
    expect(options.protectedEnvKeys).toBe(protectedEnvKeys);
    return options.model === s.tiers.routing.coder.models[0]
      ? { type: 'result', isError: true, failure: { class: 'overloaded', evidence: 'typed' } }
      : success;
  });
  const provider = wrapPolicyProvider(native, 'codex');
  const admitted: IAgentProvider = {
    ...provider,
    async *sendQuery(...args) {
      admissions++;
      held = true;
      try {
        yield* provider.sendQuery(...args);
      } finally {
        held = false;
      }
    },
  };
  await inRuntime(s.root, () =>
    collect(
      admitted.sendQuery('p', s.root, undefined, {
        model: s.tiers.routing.coder.models[0],
        env,
        protectedEnvKeys,
        nodeConfig: { nodeId: 'code-core' },
      })
    )
  );
  expect(calls.map(o => o.model)).toEqual(
    s.tiers.routing.coder.models.filter(m => m.startsWith('gpt')).slice(0, 2)
  );
  expect(admissions).toBe(1);
  expect(held).toBe(false);
});

test('POLICY-R1-02/04: exhausted same-vendor pool returns typed failure without cross-vendor calls', async () => {
  const s = setup({
    type: 'result',
    isError: true,
    failure: { class: 'quota_exhausted', evidence: 'typed' },
  });
  const failure: ResultChunk = {
    type: 'result',
    isError: true,
    failure: { class: 'quota_exhausted', evidence: 'typed' },
  };
  const chunks = await collect(
    executePolicy(
      {
        ...s.execution,
        sendQuery: fake(options => {
          s.calls.push(options.model!);
          if (options.model!.startsWith('claude'))
            throw new Error('cross-vendor call must never execute');
          return failure;
        }).sendQuery,
      },
      'p',
      '/scratch'
    )
  );
  expect(s.calls).toEqual(pool.slice(0, 2).map(a => a.model));
  expect(chunks.at(-2)).toMatchObject(failure);
});

test('POLICY-R1-04: fallback session is withheld and the next node starts a fresh session', async () => {
  const s = setup(success);
  const failure: ResultChunk = {
    type: 'result',
    isError: true,
    sessionId: 'failed-session',
    failure: { class: 'overloaded', evidence: 'typed' },
  };
  let now = 100,
    fail = true;
  const execution = {
    ...s.execution,
    now: () => now,
    sendQuery: fake((options, resume) => {
      s.sessions.push(resume);
      return fail && options.model === pool[0].model
        ? failure
        : { ...success, sessionId: `session-${options.model}` };
    }).sendQuery,
  };
  const first = await collect(executePolicy(execution, 'p', '/scratch', 'original-session'));
  const result = first.at(-2) as ResultChunk;
  expect(result.sessionId).toBeUndefined();
  expect(s.sessions).toEqual(['original-session', undefined]);
  now += MODEL_FAILURE_COOLDOWN_MS.overloaded;
  fail = false;
  await collect(
    executePolicy({ ...execution, node: 'repair-core' }, 'p', '/scratch', result.sessionId)
  );
  expect(s.sessions.at(-1)).toBeUndefined();
});

test('BYPASS_CAPACITY final successful call retains success, receipts and budget warnings', async () => {
  const s = setup(
    { ...success, tokens: { input: 25, output: 20 } },
    { launches: 0, weighted_tokens: 0 }
  );
  const chunks = await collect(executePolicy(s.execution, 'p', '/scratch'));
  expect(chunks.at(-2)).toMatchObject({ type: 'result', tokens: { input: 25, output: 20 } });
  expect(chunks.at(-2)).not.toHaveProperty('failure');
  expect(chunks).toContainEqual(
    expect.objectContaining({ type: 'warning', code: 'superagent.budget_observed' })
  );
  expect(readPolicyAttempts(s.artifacts)[0]).toMatchObject({
    status: 'completed',
    tokens: { input: 25, output: 20 },
  });
});

test('POLICY-R1-05: declared G0 risk-path acceptance selects the G2 review pool and effort', async () => {
  const s = runtimeFixture(),
    calls: SendQueryOptions[] = [];
  s.plan.packages[0].risk = 'G0';
  writeFileSync(join(s.root, 'plan.json'), JSON.stringify(s.plan));
  // Structured acceptance is the owner of inferred risk; the runtime does not parse paths again.
  const { scopeRisk } = await import('../templates/.archon/scripts/sa-check');
  const acceptance = scopeRisk(
    [{ modes: ['100644', '100644'], paths: ['src/auth/token.ts'] }],
    ['src'],
    s.tiers.policy,
    'G0'
  );
  expect(acceptance.risk).toBe('G2');
  writeFileSync(join(s.artifacts, 'diff-m1-r1.json'), JSON.stringify(acceptance));
  writePolicyAttempts(s.artifacts, [
    {
      id: 'author',
      node: 'code-core',
      provider: 'codex',
      model: 'gpt-6.1-sol',
      status: 'completed',
      tokens: { input: 10, output: 0 },
    },
  ]);
  const native = fake(options => {
    calls.push(options);
    return success;
  });
  const provider = wrapPolicyProvider(native, 'codex');
  await inRuntime(s.root, () =>
    collect(
      provider.sendQuery('p', s.root, undefined, {
        model: 'gpt-6-sol',
        env: { SA_POLICY_PATH: s.policyPath },
        nodeConfig: { nodeId: 'review-m1-r1' },
      })
    )
  );
  expect(calls.map(o => o.model)).toEqual(['gpt-6-astra']);
  expect(String(calls[0].nodeConfig?.effort)).toBe(s.tiers.policy.effort.G2_reviewer.R1);
  // A later acceptance cannot lower cumulative risk relative to the gate's evidence.
  writeFileSync(join(s.artifacts, 'diff-m1-r2.json'), JSON.stringify({ risk: 'G0' }));
  await inRuntime(s.root, () =>
    collect(
      provider.sendQuery('p', s.root, undefined, {
        model: 'gpt-6-sol',
        env: { SA_POLICY_PATH: s.policyPath },
        nodeConfig: { nodeId: 'review-m1-r2' },
      })
    )
  );
  expect(calls.at(-1)?.model).toBe('gpt-6-astra');
  expect(String(calls.at(-1)?.nodeConfig?.effort)).toBe(s.tiers.policy.effort.G2_reviewer.R2);
});

test('reviewer-alt carry excludes actual authors and reassigns to an available cross-vendor candidate', async () => {
  const s = runtimeFixture(),
    calls: SendQueryOptions[] = [];
  s.plan.console = 'codex';
  s.plan.packages[0].risk = 'G0';
  writeFileSync(join(s.root, 'plan.json'), JSON.stringify(s.plan));
  writeFileSync(join(s.artifacts, 'diff-m1-r1.json'), JSON.stringify({ risk: 'G0' }));
  writePolicyAttempts(s.artifacts, [
    {
      id: 'author',
      node: 'code-core',
      provider: 'codex',
      model: 'gpt-6-sol',
      status: 'completed',
      tokens: { input: 10, output: 0 },
    },
  ]);
  const priorRoot = tmp(),
    priorArtifacts = join(priorRoot, 'artifacts/runs/prior');
  mkdirSync(priorArtifacts, { recursive: true });
  writePolicyAttempts(priorArtifacts, readPolicyAttempts(s.artifacts));
  writePolicyAttempts(s.artifacts, []);
  const db = new Database(join(s.root, 'archon.db'));
  db.run('UPDATE remote_agent_workflow_runs SET adopted_from_run_id=? WHERE id=?', [
    'prior',
    'run',
  ]);
  db.run('INSERT INTO remote_agent_workflow_runs VALUES (?, ?, ?, ?, ?, ?, ?)', [
    'prior',
    priorRoot,
    'completed',
    priorRoot,
    '{}',
    'repo',
    null,
  ]);
  db.close();
  const native = fake(options => {
    calls.push(options);
    return success;
  });
  const provider = wrapPolicyProvider(native, 'codex');
  const options = {
    model: 'gpt-6-sol',
    env: { SA_POLICY_PATH: s.policyPath },
    nodeConfig: { nodeId: 'review-m1-r1' },
  };
  await inRuntime(s.root, () => collect(provider.sendQuery('p', s.root, undefined, options)));
  expect(calls.map(o => o.model)).toEqual(['gpt-6-astra']);
  calls.length = 0;
  writePolicyAttempts(s.artifacts, [
    ...readPolicyAttempts(s.artifacts),
    ...s.tiers.routing.reviewer.by_console.claude
      .filter(m => m.startsWith('claude'))
      .map(model => ({
        id: model,
        node: 'repair-core',
        provider: 'claude' as const,
        model,
        resolved: model,
        status: 'completed' as const,
        tokens: { input: 10, output: 0 },
      })),
  ]);
  const claude = wrapPolicyProvider(
    fake(() => {
      throw new Error('ineligible vendor must not call');
    }),
    'claude',
    () =>
      fake(options => {
        calls.push(options);
        return success;
      }).sendQuery
  );
  writeFileSync(join(s.artifacts, 'diff-m1-r1.json'), JSON.stringify({ risk: 'G2' }));
  s.plan.console = 'claude';
  writeFileSync(join(s.root, 'plan.json'), JSON.stringify(s.plan));
  const out = await inRuntime(s.root, () =>
    collect(claude.sendQuery('p', s.root, undefined, { ...options, model: 'claude-opus-5' }))
  );
  expect(out.at(-2)).toMatchObject({ type: 'result', text: 'done' });
  expect(calls.map(o => o.model)).toEqual(['gpt-6-astra']);
});

test('context policy drives advisory and rollover state transitions', () => {
  const { roleLimit, advise } = createRequire(import.meta.url)('../hooks/context-advisory.cjs') as {
    roleLimit(role: string, policy: unknown): number;
    advise(...args: unknown[]): { state: Record<string, number>; messages: string[] };
  };
  expect(roleLimit('general', { context: { advisory_tokens: { general: 123 } } })).toBe(123);
  const first = advise({}, 400001, { warned_at: 390000 }, false, 123, 400000, {});
  expect(first.messages[0]).toBe(
    '上下文约 400001 token，已过换会话线 400000：在任务栈写好断点并把状态改为「被中断」（没有任务栈先 tasks.sh new <slug>），然后新开会话执行 tasks.sh list，再 tasks.sh adopt <列表中的会话目录名> 接手。'
  );
  expect(
    advise({}, 400001, {}, false, 123, 400000, { ORCA_AGENT_SESSION_ID: 'o' }).messages[0]
  ).toContain('superagent rollover start');
  expect(advise({}, 500000, first.state, false, 123, 400000).messages).toEqual([]);
  const again = advise({}, 500001, first.state, false, 123, 400000);
  expect(again.messages).toHaveLength(1);
  const reset = advise({}, 100000, again.state, false, 123, 400000);
  expect(reset.state).toEqual({ warned_at: 100000 });
  expect(advise({}, 400001, reset.state, false, 123, 400000).messages).toHaveLength(1);
  expect(advise({}, 124, {}, false, 123, null).messages[0]).toContain('advisory');
  expect(loadTiers().policy.context.advisory_tokens.general).toBe(240000);
  expect(loadTiers().policy.context.rollover_tokens?.commander).toBe(400000);
});

test('BYPASS_CAPACITY exhausted observation thresholds allow fallback and preserve receipts', async () => {
  const s = setup(
    {
      type: 'result',
      isError: true,
      failure: { class: 'quota_exhausted', evidence: 'typed' },
      tokens: { input: 8, output: 2 },
    },
    { launches: 0, weighted_tokens: 0 }
  );
  const out = await collect(executePolicy(s.execution, 'p', '/scratch'));
  expect(s.calls).toHaveLength(2);
  expect(out.at(-2)).toEqual({ ...success, tokens: { input: 13, output: 7 } });
  expect(out).toContainEqual(
    expect.objectContaining({ type: 'warning', code: 'superagent.budget_observed' })
  );
  const attempts = readPolicyAttempts(s.artifacts);
  expect(attempts[1].status).toBe('completed');
  expect(budgetUsage([], 20, attempts)).toMatchObject({ launches: 2, weighted_tokens: 20 });
});
test('BYPASS_CAPACITY generic Archon dispatch observes exhausted budgets', async () => {
  const s = setup(success, { launches: 0, weighted_tokens: 0 });
  const out = await collect(
    dispatchPolicy(
      { ...s.execution, usage: attempts => budgetUsage([], 20, attempts) },
      'p',
      '/scratch'
    )
  );
  expect(s.calls).toHaveLength(1);
  expect(out.at(-2)).toEqual(success);
  expect(out).toContainEqual(
    expect.objectContaining({ type: 'warning', code: 'superagent.budget_observed' })
  );
});

test('runtime coder failover stays on Codex and retains native role config', async () => {
  const s = runtimeFixture();
  s.tiers.routing.coder.models = [
    'claude-opus-5',
    pool[0].model,
    'gemini-4-neon-high',
    pool[1].model,
  ];
  writeFileSync(s.policyPath, JSON.stringify(snapshotPolicy(s.tiers)));
  const calls: SendQueryOptions[] = [];
  const native = fake(options => {
    calls.push(options);
    return calls.length === 1
      ? { type: 'result', isError: true, failure: { class: 'overloaded', evidence: 'typed' } }
      : success;
  });
  const provider = wrapPolicyProvider(native, 'codex');
  const chunks = await inRuntime(s.root, () =>
    collect(
      provider.sendQuery('p', s.root, 'original', {
        model: pool[0].model,
        env: { SA_POLICY_PATH: s.policyPath },
        nodeConfig: { nodeId: 'code-core' },
      })
    )
  );
  expect(calls.map(call => call.model)).toEqual(['gpt-6.1-sol', 'gpt-6-sol']);
  expect(readPolicyAttempts(s.artifacts).map(({ provider, status }) => [provider, status])).toEqual(
    [
      ['codex', 'failed'],
      ['codex', 'completed'],
    ]
  );
  expect(calls.every(call => call.nodeConfig?.denied_tools === undefined)).toBe(true);
  expect(chunks.some(c => c.type === 'warning' && c.code === 'superagent.vendor_failover')).toBe(
    false
  );
});

test('frozen auto coder chain dispatches once per eligible model and excludes the actual author', async () => {
  const neon = 'gemini-4-neon-high',
    claude = pool[2].model,
    actual = 'claude-opus-5-5';
  const unavailable = (kind: 'transient' | 'quota_exhausted'): ResultChunk => ({
    type: 'result',
    isError: true,
    failure: { class: kind, evidence: 'fixture' },
  });
  for (const mode of ['first-ok', 'neon-ok', 'neon-fails', 'neon-down', 'claude-budget'] as const) {
    const s = runtimeFixture();
    const fallback = mode === 'claude-budget' ? [claude, neon] : [neon, claude];
    s.tiers.routing.coder.models = [pool[0].model, ...fallback, pool[1].model];
    s.tiers.routing.reviewer.by_risk = { G1: [actual, 'claude-sonnet-5'] };
    const calls: (string | undefined)[] = [];
    await inRuntime(s.root, async () => {
      const override = join(s.root, 'model-routing.json');
      writeFileSync(override, JSON.stringify({ coder: s.tiers.routing.coder }));
      const { tiers } = loadModelRouting('auto', s.tiers);
      writeFileSync(s.policyPath, JSON.stringify(snapshotPolicy(tiers)));
      writeFileSync(override, '{}');
      if (mode === 'claude-budget')
        writeFileSync(
          join(s.root, 'relay-quota.json'),
          JSON.stringify({
            at: Date.now(),
            claude_daily_usd: tiers.routing.budget.claude_daily_usd,
          })
        );
      if (mode === 'neon-down')
        recordAgyOutcome({
          provider: 'agy',
          source: 'dispatch',
          ok: false,
          class: 'quota_exhausted',
        });
      const coder = wrapPolicyProvider(
        fake(({ model }) => {
          calls.push(model);
          return mode === 'first-ok' ? success : unavailable('transient');
        }),
        'codex',
        candidate =>
          fake((options, resume) => {
            calls.push(options.model);
            expect(resume).toBeUndefined();
            if (candidate.provider === 'agy')
              return mode === 'neon-ok' || mode === 'claude-budget'
                ? success
                : unavailable('quota_exhausted');
            expect(options.nodeConfig?.maxBudgetUsd).toBe(s.tiers.policy.coder_budget_usd.claude);
            return { ...success, resolvedModel: { id: actual } };
          }).sendQuery
      );
      const dispatch = (provider: IAgentProvider, nodeId: string, model: string, resume?: string) =>
        collect(
          provider.sendQuery('p', s.root, resume, {
            model,
            env: { ...agyReady(s.root), SA_POLICY_PATH: s.policyPath },
            nodeConfig: { nodeId },
          })
        );
      const node = mode === 'claude-budget' ? 'repair-core' : 'code-core';
      const result = await dispatch(coder, node, pool[0].model, 'original');
      expect(result.at(-2)).toMatchObject({ type: 'result', text: 'done' });
      expect(calls).toEqual([
        pool[0].model,
        ...(mode === 'neon-ok' || mode === 'neon-fails' || mode === 'claude-budget' ? [neon] : []),
        ...(mode === 'neon-fails' || mode === 'neon-down' ? [claude] : []),
      ]);
      if (mode === 'neon-fails') {
        writeFileSync(join(s.artifacts, 'diff-m1-r1.json'), JSON.stringify({ risk: 'G1' }));
        const reviewer = wrapPolicyProvider(
          fake(options => {
            calls.push(options.model);
            return success;
          }),
          'claude'
        );
        await dispatch(reviewer, 'review-m1-r1', actual);
        expect(calls.at(-1)).toBe('claude-sonnet-5');
      }
    });
  }
});

test('wrapped hot dispatch stops before native failover, then sends full context without the old session', async () => {
  const s = runtimeFixture();
  s.tiers.routing.coder.models = [pool[0].model, pool[2].model];
  writeFileSync(
    join(s.root, 'model-routing.json'),
    JSON.stringify({ coder: s.tiers.routing.coder })
  );
  const fallback: { prompt: string; resume?: string; fork?: boolean }[] = [];
  const provider = wrapPolicyProvider(
    fake((_options, resume) => ({
      type: 'result',
      isError: true,
      failure: { class: 'transient', evidence: resume ?? 'cold' },
    })),
    'codex',
    () =>
      async function* (prompt, _cwd, resume, options) {
        fallback.push({ prompt, resume, fork: options?.forkSession });
        yield { ...success, sessionId: 'claude-session' };
        yield { type: 'settled' };
      }
  );
  {
    const options = { model: pool[0].model, env: { SA_POLICY_PATH: s.policyPath } };
    await inRuntime(s.root, async () => {
      writeFileSync(
        s.policyPath,
        JSON.stringify(snapshotPolicy(loadModelRouting('auto', s.tiers).tiers))
      );
      const hot = await collect(
        provider.sendQuery('delta', s.root, 'old-session', {
          ...options,
          forkSession: true,
          nodeConfig: { nodeId: 'repair-core', requiresExactSession: true },
        })
      );
      expect(hot.at(-2)).toMatchObject({ resumed: false, failure: { evidence: 'old-session' } });
      expect(fallback).toEqual([]);
      const cold = await collect(
        provider.sendQuery('full context', s.root, undefined, {
          ...options,
          nodeConfig: { nodeId: 'repair-core' },
        })
      );
      expect(cold.at(-2)).toMatchObject({ type: 'result', text: 'done' });
      expect(fallback).toEqual([{ prompt: 'full context', resume: undefined, fork: undefined }]);
      expect(cold.at(-2)).not.toHaveProperty('sessionId');
    });
  }
});

test('in-flight offline and missing agy launch prerequisites skip to the next candidate without cooldown', async () => {
  const s = runtimeFixture(),
    neon = 'gemini-4-neon-high',
    claude = pool[2].model;
  s.tiers.routing.coder.models = [pool[0].model, neon, claude];
  const calls: (string | undefined)[] = [];
  await inRuntime(s.root, async () => {
    const override = join(s.root, 'model-routing.json');
    writeFileSync(override, JSON.stringify({ coder: s.tiers.routing.coder }));
    writeFileSync(
      s.policyPath,
      JSON.stringify(snapshotPolicy(loadModelRouting('auto', s.tiers).tiers))
    );
    writeFileSync(override, JSON.stringify({ offline: ['codex'] }));
    const send = () =>
      fake(({ model }) => {
        calls.push(model);
        return success;
      });
    const chunks = await collect(
      wrapPolicyProvider(send(), 'codex', () => send().sendQuery).sendQuery(
        'p',
        s.root,
        undefined,
        {
          model: pool[0].model,
          env: {
            ...agyReady(s.root),
            SA_POLICY_PATH: s.policyPath,
            HOME: join(s.root, 'no-hooks'),
          },
          nodeConfig: { nodeId: 'code-core' },
        }
      )
    );
    expect(calls).toEqual([claude]);
    const skipped = chunks.flatMap(c =>
      c.type === 'warning' && c.code === 'superagent.vendor_skipped'
        ? [(JSON.parse(c.message) as { model: string }).model]
        : []
    );
    expect(skipped).toEqual([pool[0].model, neon]);
    expect(readPolicyAttempts(s.artifacts).map(a => [a.model, a.cooldown_until])).toEqual([
      [claude, undefined],
    ]);
  });
});

test('ordered dispatch stops after a tool call even if the vendor returns a retryable result', async () => {
  const s = setup({
    type: 'result',
    isError: true,
    failure: { class: 'transient', evidence: 'typed' },
  });
  const chunks = await collect(
    executePolicy(
      {
        ...s.execution,
        preserveCandidateOrder: true,
        async *sendQuery(...args) {
          yield { type: 'tool_call', toolCallId: 'one', name: 'run' };
          yield* s.execution.sendQuery(...args);
        },
      },
      'p',
      '/scratch'
    )
  );
  expect(s.calls).toEqual([pool[0].model]);
  expect(chunks.at(-2)).toMatchObject({ type: 'result', failure: { class: 'transient' } });
});

test('dispatch follows an eligible cross-vendor pool after a typed 503', async () => {
  const s = setup({
    type: 'result',
    isError: true,
    failure: { class: 'transient', evidence: '503 Service Unavailable' },
  });
  const agy: Alias = { provider: 'agy', model: 'gemini-4-neon-high', effort: 'high' };
  const calls: string[] = [];
  const agyProvider = fake(options => {
    calls.push(options.model!);
    return success;
  });
  const chunks = await collect(
    executePolicy(
      {
        ...s.execution,
        candidates: [pool[0], agy],
        sendQueryFor: candidate =>
          candidate.provider === 'agy' ? agyProvider.sendQuery : s.execution.sendQuery,
      },
      'p',
      '/scratch'
    )
  );
  expect(calls).toEqual([agy.model]);
  expect(chunks).toContainEqual(
    expect.objectContaining({ type: 'warning', code: 'superagent.vendor_failover' })
  );
  expect(chunks).toContainEqual(expect.objectContaining({ type: 'result', text: 'done' }));
});

test('runtime scales coding effort and injects env for all three providers', async () => {
  const s = runtimeFixture();
  const b: Plan['packages'][number] = {
    ...s.plan.packages[0],
    size: 'S',
    risk: 'G1',
    review: false,
  };
  s.tiers.routing.coder.models.push('gemini-4-neon-high');
  s.tiers.policy.effort.coder = loadTiers().policy.effort.coder;
  s.tiers.policy.effort.G0 = loadTiers().policy.effort.G0;
  writeFileSync(s.policyPath, JSON.stringify(snapshotPolicy(s.tiers)));
  const mk = (id: string, milestone: string, o: Partial<typeof b> = {}) => ({
    ...b,
    id,
    milestone,
    review_reason: undefined,
    scope: { write: [`src/${id}.ts`] },
    ...o,
  });
  s.plan.packages = [
    mk('s', 'm1'),
    mk('m', 'm2', { size: 'M' }),
    mk('l', 'm3', { size: 'L' }),
    mk('w', 'm4', { scope: { write: ['src/auth/k.ts'] } }),
    mk('g', 'm5', { risk: 'G2' }),
    mk('g0', 'm6', { risk: 'G0' }),
  ];
  for (const r of ['r1', 'r2'])
    writeFileSync(join(s.artifacts, `diff-m1-${r}.json`), '{"risk":"G1"}');
  writeFileSync(join(s.artifacts, 'diff-m6-r1.json'), '{"risk":"G0"}');
  const probe = async (p: 'codex' | 'claude' | 'agy', nodeId: string, mode?: string) => {
    s.plan.mode = mode;
    writeFileSync(join(s.root, 'plan.json'), JSON.stringify(s.plan));
    let seen: SendQueryOptions | undefined;
    const f = fake(opts => ((seen = opts), success));
    const env = { ...(p === 'agy' ? agyReady(s.root) : {}), SA_POLICY_PATH: s.policyPath };
    const w = wrapPolicyProvider(f, p, () => f.sendQuery);
    await inRuntime(s.root, () =>
      collect(w.sendQuery('p', s.root, undefined, { env, nodeConfig: { nodeId } }))
    );
    const e = seen!.env!;
    return `${e.SA_PKG_SIZE}/${e.SA_PKG_THOROUGH}/${e.SA_CODEX_EFFORT}/${seen!.nodeConfig?.effort ?? '-'}/${e.SUPERAGENT_ROLE ?? '-'}`;
  };
  for (const [p, mode, hi, role] of [
    ['codex', 'single:chatgpt', 'high', '-'],
    ['claude', 'single:claude', 'medium', '-'],
    ['agy', 'single:gemini', '-', 'general'],
  ] as const) {
    expect(await probe(p, 'code-g0', mode)).toBe(`S/0/low/${hi === '-' ? '-' : 'low'}/${role}`);
    expect(await probe(p, 'code-s', mode)).toBe(
      `S/0/medium/${hi === '-' ? '-' : 'medium'}/${role}`
    );
    expect(await probe(p, 'code-w', mode)).toBe(`S/1/high/${hi}/${role}`);
  }
  for (const [n, w] of [
    ['repair-s', 'S/0/high/high/-'],
    ['repair-g0', 'S/0/high/high/-'],
    ['code-m', 'M/0/medium/medium/-'],
    ['repair-m', 'M/0/high/high/-'],
    ['code-l', 'L/0/high/high/-'],
    ['code-g', 'S/1/high/high/-'],
    ['fix-m1-r2', 'S/0/high/high/-'],
    ['fix-m6-r2', 'S/0/high/high/-'],
  ] as const)
    expect(await probe('codex', n, 'single:chatgpt')).toBe(w);
  writePolicyAttempts(s.artifacts, [
    { id: 'a1', node: 'code-s', provider: 'codex', model: pool[0].model, status: 'completed' },
  ]);
  const rev = s.tiers.policy.effort.reviewer;
  expect(await probe('codex', 'review-m1-r1')).toBe(`S/0/${rev.R1}/${rev.R1}/-`);
  expect(await probe('codex', 'review-m1-r2')).toBe(`S/0/${rev.R2}/${rev.R2}/-`);
});

const codingSchema: NonNullable<SendQueryOptions['outputFormat']> = {
  type: 'json_schema',
  schema: {
    type: 'object',
    required: ['status'],
    properties: { status: { enum: ['done', 'blocked'] } },
    additionalProperties: false,
  },
};

function streamProvider(
  run: (options: SendQueryOptions, resume?: string) => AsyncGenerator<MessageChunk>
): IAgentProvider {
  return {
    ...fake(() => success),
    sendQuery(_prompt, _cwd, resume, options) {
      return run(options ?? {}, resume);
    },
  };
}

test('coding output repair extracts single wrapped JSON and prevents cross-turn contamination', async () => {
  const s = runtimeFixture();
  const runCase = async (
    provider: 'codex' | 'claude',
    mode: string,
    chunks: MessageChunk[]
  ): Promise<{ result: ResultChunk | undefined; calls: number }> => {
    s.plan.mode = mode;
    writeFileSync(join(s.root, 'plan.json'), JSON.stringify(s.plan));
    let calls = 0;
    const wrapped = wrapPolicyProvider(
      streamProvider(async function* () {
        calls++;
        for (const c of chunks) yield c;
      }),
      provider
    );
    const out = await inRuntime(s.root, () =>
      collect(
        wrapped.sendQuery('p', s.root, undefined, {
          env: { SA_POLICY_PATH: s.policyPath },
          nodeConfig: { nodeId: 'code-core' },
          outputFormat: codingSchema,
        })
      )
    );
    return { result: out.find(c => c.type === 'result'), calls };
  };

  // 编码节点前后包裹文字的唯一合法 JSON 零额外调用提取成功
  const wrappedJson = await runCase('codex', 'single:chatgpt', [
    { type: 'result', text: '修复完成如下：\n{"status":"done"}\n请查收。' },
    { type: 'settled' },
  ]);
  expect(wrappedJson.calls).toBe(1);
  expect(wrappedJson.result?.structuredOutput).toEqual({ status: 'done' });

  // codex 在 codex.stall_interrupt 恢复回合无新有效消息时不误回填旧回合合法 JSON
  const stalled = await runCase('codex', 'single:chatgpt', [
    { type: 'agent_message_chunk', text: '{"status":"done"}' },
    { type: 'warning', code: 'codex.stall_interrupt', message: 'stalled' },
    { type: 'warning', code: 'codex.structured_output_not_json', message: 'not json' },
    { type: 'result', text: undefined },
    { type: 'settled' },
  ]);
  expect(stalled.calls).toBe(1);
  expect(stalled.result?.structuredOutput).toBeUndefined();

  // claude 仅有中间 agent_message_chunk 而 result.text === undefined 时放弃提取且不触发第 2 层
  const claudeChunkOnly = await runCase('claude', 'single:claude', [
    { type: 'agent_message_chunk', text: '{"status":"done"}' },
    { type: 'result', text: undefined },
    { type: 'settled' },
  ]);
  expect(claudeChunkOnly.calls).toBe(1);
  expect(claudeChunkOnly.result?.structuredOutput).toBeUndefined();
});

test('coding output repair rejects conflicting JSON, broken schemas, and non-eligible roles or providers', async () => {
  const s = runtimeFixture();
  s.tiers.routing.coder.models.push('gemini-4-neon-high');
  writeFileSync(s.policyPath, JSON.stringify(snapshotPolicy(s.tiers)));
  writeFileSync(join(s.artifacts, 'diff-m1-r1.json'), '{"risk":"G1"}');
  const runCase = async (
    provider: 'codex' | 'claude' | 'agy',
    nodeId: string,
    text: string,
    mode?: string,
    outputFormat: SendQueryOptions['outputFormat'] = codingSchema
  ) => {
    s.plan.mode = mode;
    writeFileSync(join(s.root, 'plan.json'), JSON.stringify(s.plan));
    let calls = 0;
    const raw = fake(() => {
      calls++;
      return { type: 'result', text };
    });
    const rawSend = raw.sendQuery.bind(raw);
    const wrapped = wrapPolicyProvider(raw, provider, () => rawSend);
    const out = await inRuntime(s.root, () =>
      collect(
        wrapped.sendQuery('p', s.root, undefined, {
          env: { ...(provider === 'agy' ? agyReady(s.root) : {}), SA_POLICY_PATH: s.policyPath },
          nodeConfig: { nodeId },
          outputFormat,
        })
      )
    );
    return { result: out.find(c => c.type === 'result'), calls };
  };

  // 冲突合法 JSON 短路拒绝且不触发 claude 第 2 层
  const conflict = await runCase(
    'claude',
    'code-core',
    '先前 {"status":"blocked"} 后来 {"status":"done"}',
    'single:claude'
  );
  expect(conflict.calls).toBe(1);
  expect(conflict.result?.structuredOutput).toBeUndefined();

  // 损坏 schema 编译失败判无效且不触发第 2 层
  const badSchema = await runCase('claude', 'code-core', '{"status":"done"}', 'single:claude', {
    type: 'json_schema',
    schema: { type: 'object', properties: { status: { type: 123 } } },
  });
  expect(badSchema.calls).toBe(1);
  expect(badSchema.result?.structuredOutput).toBeUndefined();

  // codex 与 agy 纯文本绝不触发第 2 层
  for (const [provider, mode] of [
    ['codex', 'single:chatgpt'],
    ['agy', 'single:gemini'],
  ] as const) {
    const plain = await runCase(provider, 'code-core', '已完成全部改动，验收通过。', mode);
    expect(plain.calls).toBe(1);
    expect(plain.result?.structuredOutput).toBeUndefined();
  }

  // review-* 与 resolve-sync-* 完全不触发补救
  writePolicyAttempts(s.artifacts, [
    { id: 'a1', node: 'code-core', provider: 'codex', model: pool[0].model, status: 'completed' },
  ]);
  for (const nodeId of ['review-m1-r1', 'resolve-sync-m1'] as const) {
    const isolated = await runCase('claude', nodeId, '结论：{"status":"done"}');
    expect(isolated.calls).toBe(1);
    expect(isolated.result?.structuredOutput).toBeUndefined();
  }
});

test('claude second-layer repair enforces toolless execContext, token accounting, failover, and abort passthrough', async () => {
  const execContext = { kind: 'container' as const, containerId: 'ctr-repair', execUser: 'dev' };

  // 1) 首发路径：structuredOutput 成功、text 唯一候选回退、校验失败与 isError 均累加 tokens
  for (const [label, second, expectedOut] of [
    [
      'structured',
      { type: 'result', structuredOutput: { status: 'done' }, tokens: { input: 3, output: 2 } },
      { status: 'done' },
    ],
    [
      'text-fallback',
      { type: 'result', text: '结果：{"status":"blocked"}', tokens: { input: 4, output: 1 } },
      { status: 'blocked' },
    ],
    [
      'invalid',
      { type: 'result', structuredOutput: {}, text: '{}', tokens: { input: 5, output: 2 } },
      undefined,
    ],
    [
      'is-error',
      {
        type: 'result',
        isError: true,
        structuredOutput: { status: 'done' },
        tokens: { input: 6, output: 1 },
      },
      undefined,
    ],
  ] as [string, ResultChunk, unknown][]) {
    const s = runtimeFixture();
    s.plan.mode = 'single:claude';
    writeFileSync(join(s.root, 'plan.json'), JSON.stringify(s.plan));
    const seen: { options: SendQueryOptions; resume?: string }[] = [];
    const wrapped = wrapPolicyProvider(
      fake((options, resume) => {
        seen.push({ options, resume });
        return seen.length === 1
          ? {
              type: 'result',
              text: `全部修改已完成（${label}）。`,
              tokens: { input: 10, output: 4 },
            }
          : second;
      }),
      'claude'
    );
    const out = await inRuntime(s.root, () =>
      collect(
        wrapped.sendQuery('p', s.root, 'orig-session', {
          env: { SA_POLICY_PATH: s.policyPath },
          execContext,
          nodeConfig: { nodeId: 'code-core' },
          outputFormat: codingSchema,
        })
      )
    );
    const res = out.find(c => c.type === 'result');
    expect(seen).toHaveLength(2);
    expect(seen[1].resume).toBeUndefined();
    expect(seen[1].options).toMatchObject({
      purpose: 'title-generation',
      execContext,
      nativeTools: undefined,
      nodeConfig: { allowed_tools: [], effort: 'low' },
    });
    expect(res?.structuredOutput).toEqual(expectedOut);
    expect(res?.tokens).toEqual({
      input: 10 + (second.tokens?.input ?? 0),
      output: 4 + (second.tokens?.output ?? 0),
    });
  }

  // 2) sendQueryFor failover 切换路径同样触发第 2 层并准确累加 tokens
  {
    const s = runtimeFixture();
    s.tiers.routing.coder.models = [pool[0].model, pool[2].model];
    writeFileSync(
      join(s.root, 'model-routing.json'),
      JSON.stringify({ coder: s.tiers.routing.coder })
    );
    const claudeCalls: { options: SendQueryOptions; resume?: string }[] = [];
    const wrapped = wrapPolicyProvider(
      fake(() => ({
        type: 'result',
        isError: true,
        failure: { class: 'transient', evidence: '503' },
        tokens: { input: 7, output: 1 },
      })),
      'codex',
      () =>
        fake((options, resume) => {
          claudeCalls.push({ options, resume });
          return claudeCalls.length === 1
            ? {
                type: 'result',
                text: '切到 claude 后全部修改已完成。',
                tokens: { input: 10, output: 3 },
              }
            : {
                type: 'result',
                structuredOutput: { status: 'done' },
                tokens: { input: 2, output: 1 },
              };
        }).sendQuery
    );
    const out = await inRuntime(s.root, () => {
      writeFileSync(
        s.policyPath,
        JSON.stringify(snapshotPolicy(loadModelRouting('auto', s.tiers).tiers))
      );
      return collect(
        wrapped.sendQuery('p', s.root, undefined, {
          model: pool[0].model,
          env: { SA_POLICY_PATH: s.policyPath },
          execContext,
          nodeConfig: { nodeId: 'code-core' },
          outputFormat: codingSchema,
        })
      );
    });
    const res = out.find(c => c.type === 'result');
    expect(claudeCalls).toHaveLength(2);
    expect(claudeCalls[1].resume).toBeUndefined();
    expect(claudeCalls[1].options).toMatchObject({
      purpose: 'title-generation',
      execContext,
      nativeTools: undefined,
      nodeConfig: { allowed_tools: [], effort: 'low' },
    });
    expect(res?.structuredOutput).toEqual({ status: 'done' });
    expect(res?.tokens).toEqual({ input: 19, output: 5 });
  }

  // 3) 外部 abortSignal 取消时正常透传取消，不被 catch 吞掉
  {
    const s = runtimeFixture();
    s.plan.mode = 'single:claude';
    writeFileSync(join(s.root, 'plan.json'), JSON.stringify(s.plan));
    const ac = new AbortController();
    let calls = 0;
    const wrapped = wrapPolicyProvider(
      fake(() => {
        if (++calls === 1) return { type: 'result', text: '纯文本结论待补救。' };
        ac.abort(new Error('external-abort'));
        throw new Error('aborted-in-repair');
      }),
      'claude'
    );
    await expect(
      inRuntime(s.root, () =>
        collect(
          wrapped.sendQuery('p', s.root, undefined, {
            env: { SA_POLICY_PATH: s.policyPath },
            abortSignal: ac.signal,
            nodeConfig: { nodeId: 'code-core' },
            outputFormat: codingSchema,
          })
        )
      )
    ).rejects.toThrow('external-abort');
  }
});

test('claude requests inject thinking caps, effort ceiling, and role denied_tools', async () => {
  const s = runtimeFixture();
  s.plan.console = 'codex';
  s.tiers.routing.coder.models.push('gemini-4-neon-high');
  s.tiers.routing.reviewer.by_risk = {};
  s.tiers.policy.effort.G0 = 'low';
  writeFileSync(s.policyPath, JSON.stringify(snapshotPolicy(s.tiers)));
  writeFileSync(join(s.artifacts, 'diff-m1-r1.json'), '{"risk":"G2"}');
  const cap = async (
    p: 'claude' | 'codex' | 'agy',
    nodeId: string,
    mode?: string,
    extra?: Record<string, string>
  ) => {
    s.plan.mode = mode;
    writeFileSync(join(s.root, 'plan.json'), JSON.stringify(s.plan));
    let seen: SendQueryOptions | undefined;
    const f = fake(opts => ((seen = opts), success));
    const env = {
      ...(p === 'agy' ? agyReady(s.root) : {}),
      SA_POLICY_PATH: s.policyPath,
      ...extra,
    };
    await inRuntime(s.root, () =>
      collect(
        wrapPolicyProvider(f, p, () => f.sendQuery).sendQuery('p', s.root, undefined, {
          env,
          nodeConfig: { nodeId },
        })
      )
    );
    return seen!;
  };
  const baseDenied = ['Agent', 'Task', 'WebSearch', 'WebFetch'];
  expect(await cap('claude', 'code-core', 'single:claude')).toMatchObject({
    env: { MAX_THINKING_TOKENS: '8192' },
    nodeConfig: { denied_tools: baseDenied },
  });
  expect(await cap('claude', 'fix-m1-r2', 'single:claude')).toMatchObject({
    env: { MAX_THINKING_TOKENS: '8192' },
    nodeConfig: { effort: 'medium', denied_tools: baseDenied },
  });
  expect(
    (await cap('claude', 'code-core', 'single:claude', { MAX_THINKING_TOKENS: '2048' })).env
      ?.MAX_THINKING_TOKENS
  ).toBe('2048');
  writePolicyAttempts(s.artifacts, [
    { id: 'a1', node: 'code-core', provider: 'codex', model: pool[0].model, status: 'completed' },
  ]);
  expect(await cap('claude', 'review-m1-r1')).toMatchObject({
    env: { MAX_THINKING_TOKENS: '4096' },
    nodeConfig: {
      effort: 'medium',
      denied_tools: [...baseDenied, 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'],
    },
  });
  s.plan.packages[0].risk = 'G0';
  writeFileSync(join(s.artifacts, 'diff-m1-r1.json'), '{"risk":"G0"}');
  expect((await cap('claude', 'review-m1-r1')).nodeConfig?.effort).toBe('low');
  for (const [p, mode] of [
    ['codex', 'single:chatgpt'],
    ['agy', 'single:gemini'],
  ] as const) {
    const o = await cap(p, 'code-core', mode);
    expect([o.env?.MAX_THINKING_TOKENS, o.nodeConfig?.denied_tools]).toEqual([
      undefined,
      undefined,
    ]);
  }
});

test('tiers reviewer R1 is medium and sa-review aligns readonly/blocker contract', () => {
  expect(loadTiers().policy.effort.reviewer.R1).toBe('medium');
  const doc = readFileSync(
    join(import.meta.dir, '../templates/.archon/commands/sa-review.md'),
    'utf8'
  );
  expect(doc).toContain('严禁在评审会话中复跑测试或构建');
  expect(doc).toContain('第 1 轮存在 open 的 blocker → `FAIL`');
  expect(doc).not.toContain('G2 时存在 open 的 high');
});

test('repair and fix cascade past priorCoderModels, keep tail fallback, and respect escalate_on_repair and offline', async () => {
  const runRepair = async (
    escalate: boolean,
    models: string[],
    opts: { weighted?: boolean; offline?: string[]; failFirst?: boolean; nodeId?: string } = {}
  ) => {
    const s = runtimeFixture();
    s.tiers.routing.coder = {
      models,
      escalate_on_repair: escalate,
      ...(opts.weighted ? { share: { codex: 100 } } : {}),
    };
    if (opts.weighted) s.tiers.routing.coder_auto_fallback = true;
    const table = executionTable(s.plan, s.tiers);
    if (opts.weighted)
      table['repair-core'].coder = { seed: 's1', provider: 'codex', model: models[0] };
    writeFileSync(join(s.root, 'execution.json'), JSON.stringify(table));
    writeFileSync(s.policyPath, JSON.stringify(snapshotPolicy(s.tiers)));
    if (opts.offline)
      writeFileSync(join(s.root, 'model-routing.json'), JSON.stringify({ offline: opts.offline }));
    if (opts.nodeId?.startsWith('fix-'))
      writeFileSync(join(s.artifacts, 'diff-m1-r1.json'), '{"risk":"G1"}');
    writePolicyAttempts(s.artifacts, [
      { id: 'prev', node: 'code-core', provider: 'codex', model: models[0], status: 'completed' },
    ]);
    const calls: string[] = [];
    const make = () =>
      fake(({ model }) => {
        calls.push(model!);
        return opts.failFirst && calls.length === 1
          ? { type: 'result', isError: true, failure: { class: 'overloaded', evidence: 'busy' } }
          : success;
      }).sendQuery;
    const wrapped = wrapPolicyProvider(
      fake(({ model }) => {
        calls.push(model!);
        return opts.failFirst && calls.length === 1
          ? { type: 'result', isError: true, failure: { class: 'overloaded', evidence: 'busy' } }
          : success;
      }),
      'codex',
      () => make()
    );
    await inRuntime(s.root, () =>
      collect(
        wrapped.sendQuery('p', s.root, undefined, {
          model: models[0],
          env: { SA_POLICY_PATH: s.policyPath },
          nodeConfig: { nodeId: opts.nodeId ?? 'repair-core' },
        })
      )
    );
    return calls;
  };
  expect(await runRepair(true, [pool[0].model, pool[1].model])).toEqual([pool[1].model]);
  expect(await runRepair(true, [pool[0].model, pool[1].model], { failFirst: true })).toEqual([
    pool[1].model,
    pool[0].model,
  ]);
  expect(await runRepair(true, [pool[0].model, pool[2].model], { weighted: true })).toEqual([
    pool[2].model,
  ]);
  expect(
    await runRepair(true, [pool[0].model, pool[2].model], { weighted: true, offline: ['claude'] })
  ).toEqual([pool[0].model]);
  expect(await runRepair(true, [pool[0].model, pool[1].model], { nodeId: 'fix-m1-r2' })).toEqual([
    pool[1].model,
  ]);
  expect(await runRepair(false, [pool[0].model, pool[1].model])).toEqual([pool[0].model]);
  expect(await runRepair(false, [pool[0].model, pool[1].model], { nodeId: 'fix-m1-r2' })).toEqual([
    pool[0].model,
  ]);
});

function grokReady(root: string): Record<string, string> {
  const bin = join(root, 'bin'),
    hooks = grokHooksFile(root, { GROK_HOME: '' });
  mkdirSync(bin, { recursive: true });
  mkdirSync(dirname(hooks), { recursive: true });
  writeFileSync(join(bin, 'grok'), '#!/bin/sh\n', { mode: 0o700 });
  writeFileSync(
    hooks,
    JSON.stringify({
      superagent: {
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: grokGuardCommand() }] }],
      },
    })
  );
  return {
    HOME: root,
    XDG_STATE_HOME: root,
    GROK_HOME: '',
    PATH: `${bin}:${process.env.PATH ?? ''}`,
  };
}

test('grok skips missing launch prerequisites without cooldown, injects role/effort, and isolates executionNode', async () => {
  const s = runtimeFixture(),
    grok = 'grok-4.7',
    claude = pool[2].model,
    desc = describeExecution(s.tiers, 'code', 'G1');
  expect(executionNode(desc, { provider: 'grok', model: grok, effort: 'high' })).toEqual({
    effort: 'high',
  });
  expect(() => executionNode(desc, { provider: 'grok', model: grok, effort: 'bogus' })).toThrow(
    'effort'
  );
  s.tiers.routing.coder.models = [pool[0].model, grok, claude];
  s.tiers.routing.grok = { command: [grok], review: [grok], code: [grok] };
  const calls: (string | undefined)[] = [];
  await inRuntime(s.root, async () => {
    const override = join(s.root, 'model-routing.json');
    writeFileSync(override, JSON.stringify({ coder: s.tiers.routing.coder }));
    writeFileSync(
      s.policyPath,
      JSON.stringify(snapshotPolicy(loadModelRouting('auto', s.tiers).tiers))
    );
    writeFileSync(override, JSON.stringify({ offline: ['codex'] }));
    const send = () => fake(({ model }) => (calls.push(model), success));
    const chunks = await collect(
      wrapPolicyProvider(send(), 'codex', () => send().sendQuery).sendQuery(
        'p',
        s.root,
        undefined,
        {
          model: pool[0].model,
          env: {
            ...grokReady(s.root),
            SA_POLICY_PATH: s.policyPath,
            HOME: join(s.root, 'no-hooks'),
          },
          nodeConfig: { nodeId: 'code-core' },
        }
      )
    );
    expect([calls, readGrokHealth().state]).toEqual([[claude], 'up']);
    expect(
      chunks.flatMap(c =>
        c.type === 'warning' && c.code === 'superagent.vendor_skipped'
          ? [(JSON.parse(c.message) as { model: string }).model]
          : []
      )
    ).toEqual([pool[0].model, grok]);
    s.plan.mode = 'single:grok';
    writeFileSync(join(s.root, 'plan.json'), JSON.stringify(s.plan));
    let seen: SendQueryOptions | undefined;
    const f = fake(opts => ((seen = opts), success));
    await collect(
      wrapPolicyProvider(f, 'grok', () => f.sendQuery).sendQuery('p', s.root, undefined, {
        env: { ...grokReady(s.root), SA_POLICY_PATH: s.policyPath },
        nodeConfig: { nodeId: 'code-core' },
      })
    );
    expect([
      seen?.env?.SUPERAGENT_ROLE,
      seen?.env?.MAX_THINKING_TOKENS,
      seen?.nodeConfig?.denied_tools,
    ]).toEqual(['general', undefined, undefined]);
    expect(seen?.nodeConfig?.effort).toBeDefined();
    expect(seen?.env?.SA_CODEX_EFFORT).toBe(seen?.nodeConfig?.effort);
  });
});

test('grok dirty worktree downgrades to unknown without replay while clean quota failure trips and fails over', async () => {
  const s = runtimeFixture(),
    repo = gitRepo(s.root),
    grok = 'grok-4.7',
    claude = pool[2].model;
  s.tiers.routing.coder.models = [grok, claude];
  const db = new Database(join(s.root, 'archon.db'));
  db.run('UPDATE remote_agent_workflow_runs SET working_path=?', [repo]);
  db.close();
  await inRuntime(s.root, async () => {
    writeFileSync(
      join(s.root, 'model-routing.json'),
      JSON.stringify({ coder: s.tiers.routing.coder })
    );
    writeFileSync(
      s.policyPath,
      JSON.stringify(snapshotPolicy(loadModelRouting('auto', s.tiers).tiers))
    );
    let fallbackCalls = 0;
    const dispatch = (dirty: boolean) =>
      collect(
        wrapPolicyProvider(
          {
            ...fake(() => success),
            async *sendQuery(_p, dir) {
              if (dirty) writeFileSync(join(dir, 'dirty.txt'), 'wip');
              yield {
                type: 'result',
                isError: true,
                failure: { class: 'quota_exhausted', evidence: 'insufficient credits' },
              };
              yield { type: 'settled' };
            },
          },
          'grok',
          () => fake(() => (fallbackCalls++, success)).sendQuery
        ).sendQuery('p', repo, undefined, {
          model: grok,
          env: { ...grokReady(s.root), SA_POLICY_PATH: s.policyPath },
          nodeConfig: { nodeId: 'code-core' },
        })
      );
    expect((await dispatch(true)).at(-2)).toMatchObject({
      failure: { class: 'unknown', evidence: expect.stringContaining('工作树已变更') },
    });
    expect([fallbackCalls, readGrokHealth().state]).toEqual([0, 'down']);
    writeFileSync(
      join(s.root, 'grok-health.json'),
      JSON.stringify({ state: 'up', probe_failures: 0 })
    );
    expect((await dispatch(false)).at(-2)).toMatchObject({ type: 'result', text: 'done' });
    expect([fallbackCalls, readGrokHealth().state]).toEqual([1, 'down']);
  });
});

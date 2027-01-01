import { describe, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import * as providerRegistry from '@archon/providers/registry';
import { configurePolicyDispatchDefaults, executePolicy } from '@archon/workflows/policy-dispatch';
import * as spi from '../src/spi';
import { grokCapabilities } from '../src/grok-provider';
import {
  assertSQLite,
  loadTiers,
  providerOf,
  renderAliases,
  resolveRoute,
  routeState,
  runAliases,
  snapshotPolicy,
  WETAMP,
} from '../src/config';
import { buildWorkflow, engineHash, GENERATED_ENGINE_SCRIPTS } from '../src/generate';
import { milestones, type Plan } from '../src/plan';
import { decide as rawDecide, reviewRoundLimit } from '../templates/.archon/scripts/sa-check';
import { fixturePlan, fixtureTiers, fixtureTiersEnv, gitRepo, tmp } from './helpers';
const { loadPolicy } = createRequire(import.meta.url)('../bin/policy-snapshot.cjs') as {
  loadPolicy(path: string): Record<string, unknown>;
};
const plan = JSON.parse(
  readFileSync(join(import.meta.dir, 'fixtures/plan-two-pkgs.json'), 'utf8')
) as Plan;
const POLICY_ROUNDS = reviewRoundLimit(snapshotPolicy(loadTiers()));

test('configured commander and coder routes follow their role pools', () => {
  const tiers = loadTiers();
  for (const [console, models] of [
    ['codex', ['gpt-6-astra', 'gpt-6.2-sol']],
    ['gemini', ['gemini-4-carbon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-high']],
    ['claude', ['claude-fable-5-2', 'claude-opus-5-6']],
  ] as const) {
    expect(resolveRoute(tiers, console, 'auto', 'command').candidates.map(a => a.model)).toEqual([
      ...models,
    ]);
    if (console === 'codex') expect(tiers.tiers.commander.pools.chatgpt).toEqual([...models]);
    if (console === 'gemini') {
      expect(tiers.tiers.commander.pools.gemini).toEqual([...models]);
      expect(tiers.routing.gemini?.command).toEqual([...models]);
    }
    for (const [mode, models] of [
      ['auto', tiers.routing.coder.models.filter(model => providerOf(model) === 'codex')],
      ['single:claude', ['claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8']],
      ['single:gemini', ['gemini-4-neon-high', 'gemini-4-neon-xhigh']],
    ] as const)
      expect(resolveRoute(tiers, console, mode).candidates.map(a => a.model)).toEqual([...models]);
  }
});

test('single:gemini lists only the ordered agy candidates and leaves review independent', () => {
  const tiers = loadTiers(),
    dir = tmp();
  const models = ['gemini-4-neon-high', 'gemini-4-neon-xhigh'];
  for (const role of ['code', 'repair'] as const)
    expect(resolveRoute(tiers, 'claude', 'single:gemini', role).candidates).toEqual(
      models.map(model => ({ model, provider: 'agy', effort: expect.any(String) }))
    );
  expect(
    resolveRoute(tiers, 'claude', 'single:gemini', 'review', 'G2', 1, models).candidates
  ).toEqual(resolveRoute(tiers, 'claude', 'auto', 'review', 'G2').candidates);
  const cli = Bun.spawnSync(
    [process.execPath, join(WETAMP, 'src/cli.ts'), 'models', '--mode', 'single:gemini', '--json'],
    {
      env: {
        ...process.env,
        HOME: dir,
        SUPERAGENT_HOME: dir,
        ARCHON_HOME: dir,
        SUPERAGENT_RELAY_QUOTA: 'off',
      },
    }
  );
  expect(cli.exitCode).toBe(0);
  expect(JSON.parse(cli.stdout.toString()).codex.general).toEqual(models);
  expect(runAliases('gemini', tiers, 'auto')['@sa-coder']).toMatchObject({
    provider: 'codex',
    model: resolveRoute(tiers, 'codex', 'single:chatgpt').candidates[0].model,
  });
  expect(resolveRoute(tiers, 'gemini', 'auto').candidates[0]).toMatchObject({
    provider: 'codex',
    model: tiers.routing.coder.models[0],
  });
  tiers.routing.gemini!.code = [models[1]];
  expect(resolveRoute(tiers, 'codex', 'single:gemini').candidates.map(a => a.model)).toEqual([
    models[1],
  ]);
  tiers.routing.gemini!.code = [];
  expect(() => resolveRoute(tiers, 'codex', 'single:gemini')).toThrow('no eligible code model');
  delete tiers.routing.gemini;
  expect(resolveRoute(tiers, 'codex', 'single:gemini').candidates.map(a => a.model)).toEqual(
    models
  );
  tiers.routing.coder.models = tiers.routing.coder.models.filter(model => !models.includes(model));
  expect(() => resolveRoute(tiers, 'codex', 'single:gemini', 'repair')).toThrow(
    'no eligible repair model'
  );
});
const decide = (input: Omit<Parameters<typeof rawDecide>[0], 'reviewRounds'>) =>
  rawDecide({ ...input, reviewRounds: POLICY_ROUNDS });

describe('B1-POLICY frozen routing', () => {
  // prettier-ignore
  test('budget cache only downgrades auto: all roles, unknown observations and explicit modes', () => {
    const previous = process.env.SUPERAGENT_HOME, quota = process.env.SUPERAGENT_RELAY_QUOTA, dir = tmp(), tiers = fixtureTiers(), now = Date.now();
    const unavailable = routeState(tiers, 'strict', now, { state: 'down', observed_at: new Date(now).toISOString(), changed_at: new Date(now).toISOString(), cause: { source: 'dispatch', class: 'overloaded', retries: 10 }, next_probe_at: new Date(now + 300_000).toISOString(), probe_failures: 0 });
    for (const mode of ['auto', 'strict'])
      for (const role of ['command', 'code', 'review'] as const) {
        const candidates = resolveRoute(tiers, 'claude', mode, role, 'G1', 1, [], unavailable).candidates;
        expect(candidates.every(a => a.provider === 'codex')).toBeTrue();
      }
    process.env.SUPERAGENT_HOME = dir;
    process.env.SUPERAGENT_RELAY_QUOTA = 'off';
    const cache = (value: unknown) => writeFileSync(join(dir, 'relay-quota.json'), typeof value === 'string' ? value : JSON.stringify(value));
    const models = () => { const p = Bun.spawnSync([process.execPath, join(WETAMP, 'src/cli.ts'), 'models', '--json'], { env: { ...process.env, ...fixtureTiersEnv() } }); expect(p.exitCode).toBe(0); return JSON.parse(p.stdout.toString()); };
    try {
      expect(models().budget.notice).toBe('预算状态未知');
      for (const value of ['{', { at: now - 3600e3 - 1, claude_daily_usd: 300 }, { at: now, claude_daily_usd: '300' }]) {
        cache(value); expect(routeState(tiers, 'auto', now).budget.notice).toBe('预算状态未知');
        expect(resolveRoute(tiers, 'claude', 'auto', 'command').candidates.map(a => a.model)).toEqual(tiers.routing.commander.by_console.claude);
      }
      cache({ at: now, claude_daily_usd: 299 }); expect(routeState(tiers).budget.notice).toBe('');
      expect(resolveRoute(tiers, 'claude', 'auto', 'command').candidates.map(a => a.model)).toEqual(tiers.routing.commander.by_console.claude);
      cache({ at: now, claude_daily_usd: 300 }); expect(models().budget.notice).toBe('已降级到 Codex');
      for (const c of ['claude', 'codex'] as const) for (const role of ['command', 'code', 'repair', 'review'] as const) {
        const authors = role === 'review' ? [tiers.routing.coder.models[0]] : [];
        const candidates = resolveRoute(tiers, c, 'auto', role, 'G1', 1, authors, routeState(tiers, 'auto', now)).candidates;
        expect(candidates.every(a => a.provider === 'codex' && !authors.includes(a.model))).toBe(true);
        if (role === 'command') expect(candidates.map(a => a.model)).toEqual(tiers.routing.commander.by_console.codex);
      }
      for (const mode of ['strict', 'single:claude', 'single:chatgpt']) expect(routeState(tiers, mode).budget.degraded).toBe(false);
      expect(resolveRoute(tiers, 'claude', 'single:claude', 'code').candidates.every(a => a.provider === 'claude')).toBe(true);
      tiers.routing.budget.claude_daily_usd = 301; expect(routeState(tiers).budget.degraded).toBe(false);
    } finally { if (quota === undefined) delete process.env.SUPERAGENT_RELAY_QUOTA; else process.env.SUPERAGENT_RELAY_QUOTA = quota; if (previous === undefined) delete process.env.SUPERAGENT_HOME; else process.env.SUPERAGENT_HOME = previous; }
  });
  // prettier-ignore
  test('commander routing follows console and validates its configured pools', () => {
    const t = fixtureTiers(), path = join(tmp(), 'tiers.json');
    for (const c of ['claude', 'codex'] as const)
      for (const mode of ['auto', 'strict', 'single:claude', 'single:chatgpt'])
        expect(resolveRoute(t, c, mode, 'command').candidates.map(a => a.model)).toEqual(t.routing.commander.by_console[mode === 'single:chatgpt' ? 'codex' : c]);
    t.routing.commander.by_console.codex = t.routing.commander.by_console.claude;
    writeFileSync(path, JSON.stringify(t));
    expect(() => loadTiers(path)).toThrow('commander.by_console.codex');
  });
  test('auto and strict coder routes use only Codex and fail without Codex candidates', () => {
    const tiers = fixtureTiers();
    const [first, second, claude] = tiers.routing.coder.models;
    const gemini = 'gemini-4-neon-high';
    tiers.routing.coder.models = [claude, second, gemini, first, second];
    for (const console of ['claude', 'codex', 'gemini'] as const)
      for (const mode of ['auto', 'strict'])
        for (const role of ['code', 'repair'] as const)
          expect(resolveRoute(tiers, console, mode, role).candidates.map(a => a.model)).toEqual([
            second,
            first,
          ]);
    expect(renderAliases(tiers)['@sa-coder']).toEqual(runAliases('codex', tiers)['@sa-coder']);
    expect(resolveRoute(tiers, 'codex', 'single:claude', 'repair').candidates[0].model).toBe(
      claude
    );
    for (const models of [[claude, gemini], []]) {
      tiers.routing.coder.models = models;
      for (const mode of ['auto', 'strict'])
        for (const role of ['code', 'repair'] as const)
          expect(() => resolveRoute(tiers, 'codex', mode, role)).toThrow(`no eligible ${role}`);
    }
  });
  test('single modes keep coder ownership while review follows the permitted pool', () => {
    const configured = loadTiers();
    expect(
      resolveRoute(configured, 'claude', 'auto', 'review', 'G2', 1, ['gpt-5.6-sol']).candidates[0]
        .model
    ).toBe('claude-opus-5-6');
    expect(
      resolveRoute(configured, 'claude', 'single:chatgpt', 'review', 'G2', 1, ['gpt-5.6-sol'])
        .candidates[0].model
    ).toBe('gpt-6-astra');
    const tiers = fixtureTiers();
    tiers.routing.reviewer.by_console.claude = ['gpt-6-astra', 'claude-opus-5', 'claude-opus-5-5'];
    const claudeReview = resolveRoute(tiers, 'claude', 'single:claude', 'review', 'G1', 1, [
      'claude-opus-5',
    ]);
    expect(claudeReview.candidates.map(a => a.model)).toEqual(['gpt-6-astra', 'claude-opus-5-5']);
    const chatgptReview = resolveRoute(tiers, 'claude', 'single:chatgpt', 'review');
    expect(chatgptReview.candidates.every(a => a.provider === 'codex')).toBe(true);
    for (const [mode, provider] of [
      ['single:claude', 'claude'],
      ['single:chatgpt', 'codex'],
    ] as const) {
      const aliases = runAliases('claude', tiers, mode);
      expect(aliases['@sa-coder'].provider).toBe(provider);
      expect(aliases['@sa-reviewer'].model).not.toBe(aliases['@sa-coder'].model);
      for (const risk of ['G0', 'G1', 'G2'] as const) {
        const route = resolveRoute(tiers, 'claude', mode, 'review', risk, 2, [
          aliases['@sa-coder'].model,
        ]);
        expect(
          route.candidates.every(
            a =>
              (mode === 'single:claude' || a.provider === provider) &&
              a.model !== aliases['@sa-coder'].model
          )
        ).toBe(true);
        expect(route.effort).toBe(risk === 'G0' ? 'medium' : risk === 'G2' ? 'high' : 'medium');
      }
      const p = { ...plan, mode };
      const workflow = buildWorkflow(
        p,
        milestones(p),
        'single',
        '/GEN',
        false,
        Date.parse('2026-10-09'),
        tiers
      ) as {
        nodes: { command?: string; model?: string; sandbox?: unknown; mcp?: string }[];
      };
      for (const node of workflow.nodes.filter(n => n.command)) {
        if (!node.command!.startsWith('sa-review'))
          expect(aliases[node.model!].provider).toBe(provider);
        if (node.command!.startsWith('sa-review')) {
          expect(node.sandbox).toBeUndefined();
          expect(node.mcp).toBeUndefined();
        }
      }
    }
    expect(() => resolveRoute(tiers, 'claude', 'single:other')).toThrow('unsupported routing mode');
    tiers.routing.reviewer.by_console.claude = [tiers.routing.coder.models[0]];
    expect(() => runAliases('claude', tiers)).toThrow('no eligible review');
  });
  test('policy is complete, detached from live tiers, validated, and part of workflow identity', () => {
    const tiers = fixtureTiers(),
      frozen = snapshotPolicy(tiers),
      root = join(tmp(), 'wetamp');
    mkdirSync(root, { recursive: true });
    const path = join(root, 'policy.json');
    writeFileSync(path, JSON.stringify(frozen));
    expect(loadPolicy(path).exec_profiles).toEqual(tiers.policy.exec_profiles);
    const reordered = Object.fromEntries(Object.entries(tiers).reverse());
    expect(snapshotPolicy(reordered as typeof tiers).hash).toBe(frozen.hash);
    tiers.policy.sandbox.network = !tiers.policy.sandbox.network;
    expect(frozen.sandbox.network).not.toBe(tiers.policy.sandbox.network);
    expect(snapshotPolicy(tiers).hash).not.toBe(frozen.hash);
    writeFileSync(path, JSON.stringify({ ...frozen, sandbox: tiers.policy.sandbox }));
    expect(() => loadPolicy(path)).toThrow('hash mismatch');
    for (const dir of ['src', 'templates', 'schemas'])
      cpSync(join(WETAMP, dir), join(root, dir), { recursive: true });
    mkdirSync(join(root, 'scripts'));
    for (const script of GENERATED_ENGINE_SCRIPTS)
      copyFileSync(join(WETAMP, 'scripts', script), join(root, 'scripts', script));
    writeFileSync(join(root, 'tiers.json'), JSON.stringify(fixtureTiers()));
    const before = engineHash(root);
    writeFileSync(join(root, 'tiers.json'), JSON.stringify(tiers));
    expect(engineHash(root)).not.toBe(before);
  });
  test('worker pins explicit snapshots, falls back only without a path, and refuses invalid paths', () => {
    const root = tmp(),
      path = join(root, 'policy.json'),
      real = join(root, 'codex');
    const tiers = fixtureTiers();
    tiers.policy.exec_profiles.coder.codex = { 'features.multi_agent': false, snapshot_test: true };
    tiers.policy.exec_profiles.reviewer.codex = tiers.policy.exec_profiles.coder.codex;
    writeFileSync(path, JSON.stringify(snapshotPolicy(tiers)));
    writeFileSync(
      real,
      '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n'
    );
    chmodSync(real, 0o755);
    const invoke = (policyPath: string) =>
      Bun.spawnSync([join(WETAMP, 'bin/codex-worker'), 'exec', 'x'], {
        env: {
          ...process.env,
          HOME: root,
          CODEX_HOME: '',
          SA_CODEX_REAL: real,
          SA_POLICY_PATH: policyPath,
          SA_CODEX_HOOK_TRUST: 'unchecked',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
    const good = invoke(path);
    expect(good.exitCode).toBe(0);
    expect(JSON.parse(good.stdout.toString())).toContain('snapshot_test=true');
    const fallback = invoke('');
    expect(fallback.exitCode).toBe(0);
    expect(JSON.parse(fallback.stdout.toString())).not.toContain('snapshot_test=true');
    expect(fallback.stderr.toString()).toContain('using current tiers.json policy (not frozen)');
    const { hash: _hash, ...current } = snapshotPolicy(loadTiers());
    expect(loadPolicy('')).toEqual(current);
    const missing = invoke(join(root, 'missing-policy.json'));
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stdout.toString()).toBe('');
    expect(missing.stderr.toString()).not.toContain('using current tiers.json');
    writeFileSync(path, '{"hash":"broken"}');
    const bad = invoke(path);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stdout.toString()).toBe('');
    expect(bad.stderr.toString()).not.toContain('using current tiers.json');
    writeFileSync(path, '{');
    expect(invoke(path).exitCode).not.toBe(0);
  });
});

test('SQLite-only rejects shell and Archon-owned env DSNs without disclosing values', () => {
  const root = tmp(),
    archon = join(root, 'archon'),
    repo = join(root, 'repo');
  mkdirSync(archon);
  mkdirSync(join(repo, '.archon'), { recursive: true });
  const before = process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL = 'postgresql://dummy-only';
    expect(() => assertSQLite(repo, archon)).toThrow('SQLite-only');
    writeFileSync(join(archon, '.env'), 'DATABASE_URL=""\n');
    expect(() => assertSQLite(repo, archon)).not.toThrow();
    writeFileSync(join(repo, '.archon/.env'), 'DATABASE_URL=postgresql://scratch-only\n');
    expect(() => assertSQLite(repo, archon)).toThrow('DATABASE_URL/PostgreSQL');
  } finally {
    if (before === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = before;
  }
});

test('same-diff reuse requires exact candidate and contract, qualified review, no open findings or debt', () => {
  const prior = {
    ok: false,
    same: false,
    diff_hash: 'diff',
    head: 'candidate',
    contract_hash: 'contract',
    risk: 'G1',
  };
  const current = {
    ...prior,
    ok: true,
    same: true,
    decision: { kind: 'advance' as const, reason: null, evidence: [], debt: [] },
  };
  const pass = { status: 'PASS' as const, findings: [], debt: [] };
  const input = {
    reviews: [pass, null],
    rechecks: [prior, current],
    risk: 'G1',
    qualifiedReview: true,
  };
  expect(decide(input)).toMatchObject({ verdict: 'pass', reason: null });
  for (const patch of [
    { head: 'different' },
    { head: undefined },
    { contract_hash: 'different' },
    { contract_hash: undefined },
    { diff_hash: 'different' },
    { risk: 'G2' },
    { ok: false },
  ])
    expect(decide({ ...input, rechecks: [prior, { ...current, ...patch }] })).toMatchObject({
      verdict: 'escalate',
      reason: 'no_change',
    });
  expect(decide({ ...input, qualifiedReview: false }).verdict).toBe('escalate');
  expect(decide({ ...input, risk: 'G2' }).verdict).toBe('escalate');
  expect(decide({ ...input, expired: true }).reason).toBe('deadline');
  expect(decide({ ...input, reviews: [{ ...pass, debt: ['open debt'] }, null] }).verdict).toBe(
    'escalate'
  );
  const finding = {
    id: 'R1-1',
    severity: 'low' as const,
    file: 'x',
    line: 1,
    status: 'open' as const,
    carry_over: false,
    evidence: 'evidence',
  };
  expect(decide({ ...input, reviews: [{ ...pass, findings: [finding] }, null] }).verdict).toBe(
    'escalate'
  );
});

test('delivery defaults: generated acceptance land check has no implicit expiry, explicit expiry still blocks', () => {
  const root = tmp(),
    repo = gitRepo(root),
    now = Date.now();
  const clock = join(root, 'clock.ts');
  writeFileSync(clock, `Date.now = () => ${String(now + 48 * 3600_000)};`);
  for (const deadline of [undefined, new Date(now + 3600_000).toISOString()]) {
    const path = fixturePlan(root, repo, p => {
      if (deadline) p.deadline = deadline;
      else delete p.deadline;
    });
    const result = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        '--preload',
        clock,
        join(WETAMP, 'templates/.archon/scripts/sa-check.ts'),
      ],
      {
        cwd: repo,
        env: {
          ...process.env,
          ARTIFACTS_DIR: root,
          INPUTS_KIND: 'land',
          INPUTS_PLAN: path,
          INPUTS_BASE_REF: 'main',
          INPUTS_TARGET_CHECKOUT: repo,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    expect(result.exitCode).toBe(deadline ? 1 : 0);
    if (deadline) expect(result.stderr.toString()).toContain('deadline');
    else expect(JSON.parse(readFileSync(join(root, 'land.json'), 'utf8')).target).toBe('main');
  }
});

test('installSuperagentSpi is idempotent, recovers after reset, and wires workflow deps', async () => {
  providerRegistry.clearRegistry();
  try {
    const first = spi.installSuperagentSpi();
    const factory = providerRegistry.getRegistration('codex').factory;
    expect(spi.installSuperagentSpi()).toBe(first);
    expect(providerRegistry.getDispatchMiddlewares()).toHaveLength(1);
    expect(['agy', 'gemini'].every(id => providerRegistry.isRegisteredProvider(id))).toBe(true);
    expect(providerRegistry.getRegistration('codex').factory).toBe(factory);
    expect(() => providerRegistry.getAgentProvider('gemini').sendQuery('p', tmp())).toThrow(
      'opted-in'
    );
    providerRegistry.clearRegistry();
    spi.installSuperagentSpi();
    expect(providerRegistry.getDispatchMiddlewares()).toHaveLength(1);
    const deps = spi.applySuperagentWorkflowDeps(
      {} as Parameters<typeof spi.applySuperagentWorkflowDeps>[0],
      first
    );
    expect(deps.subprocessRunner).toBe(first.subprocessRunner);
    expect(deps.dynamicLoopController?.appliesTo({ id: 'review-loop-m1' } as never)).toBe(true);
    expect(deps.dynamicLoopController?.appliesTo({ id: 'code-pkg' } as never)).toBe(false);
    const dir = tmp();
    const exec = {
      node: 'n',
      artifacts: dir,
      provider: 'codex',
      candidates: [{ provider: 'codex', model: 'm' }],
      budget: { weighted_tokens: 1 },
      usage: () => ({ launches: 0, weighted_tokens: 0, reserve: 0 }),
      options: () => ({}),
      sendQuery: async function* () {},
    };
    for (const bad of [
      '[{"id":"1","node":"n","provider":"x","model":"m","status":"completed"}]',
      '[{"id":"1","node":"n","provider":"gemini","model":"m","status":"failed","reassignment":{"node":"n","from":"gemini","to":"codex","reason":"vendor_unavailable"}}]',
    ]) {
      writeFileSync(join(dir, 'policy-attempts.json'), bad);
      expect(() => spi.readPolicyAttempts(dir)).toThrow('invalid attempt record');
      await expect(executePolicy(exec, 'p', dir).next()).rejects.toThrow('invalid attempt record');
    }
    const portable = tmp();
    copyFileSync(join(WETAMP, 'src/spi/policy-attempts.ts'), join(portable, 'policy-attempts.ts'));
    const runPortable = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `import { existsSync } from 'node:fs'; import { budgetReason, readPolicyAttempts, writePolicyAttempts } from './policy-attempts.ts'; writePolicyAttempts('.', [{ id: '1', node: 'n', provider: 'codex', model: 'm', status: 'completed' }]); if (!existsSync('state.db') || readPolicyAttempts('.').length !== 1 || budgetReason({ weighted_tokens: 1 }, { launches: 1, weighted_tokens: 2, reserve: 0 }, false) !== 'budget_tokens_exceeded') process.exit(2);`,
      ],
      {
        cwd: portable,
        env: { ...process.env, SUPERAGENT_HOME: portable },
        stdout: 'pipe',
        stderr: 'pipe',
      }
    );
    expect(runPortable.exitCode).toBe(0);
  } finally {
    providerRegistry.clearRegistry();
    configurePolicyDispatchDefaults({ attemptOptions: undefined });
  }
});

test('superagent workspace hook and entry files enforce fences and clean imports', async () => {
  const work = tmp();
  const seen: string[] = [];
  const hook = spi.createSuperagentWorkspaceHook({
    onAfterCreate: d => void seen.push(`c:${d}`),
    onBeforeRemove: d => void seen.push(`r:${d}`),
  });
  await expect(hook.afterCreate?.(join(work, 'missing'))).rejects.toThrow('working path missing');
  await expect(hook.beforeRemove?.('')).rejects.toThrow('working path missing');
  await hook.afterCreate?.(work);
  await hook.beforeRemove?.(work);
  expect(seen).toEqual([`c:${work}`, `r:${work}`]);
  const targets = [
    'src/archon-entry.ts',
    'src/coord/archon-entry.ts',
    'src/config.ts',
    'src/plan.ts',
    'templates/.archon/scripts/policy-attempts.ts',
  ];
  const forbidden = ['..', '..', 'packages', ''].join('/');
  for (const f of targets) expect(readFileSync(join(WETAMP, f), 'utf8')).not.toContain(forbidden);
});

test('worker_turn_budget policy defaults are snapshotted and hashed', () => {
  const tiers = loadTiers();
  const frozen = snapshotPolicy(tiers) as Record<string, unknown>;
  const expected = {
    warn: 85,
    max: 120,
    by_size: { S: { warn: 45, max: 65 }, M: { warn: 65, max: 95 }, L: { warn: 85, max: 120 } },
  };
  expect(frozen.worker_turn_budget).toEqual(expected);
  expect(loadPolicy('').worker_turn_budget).toEqual(expected);
  const altered = structuredClone(tiers) as typeof tiers & { policy: Record<string, unknown> };
  altered.policy.worker_turn_budget = {
    ...expected,
    by_size: { ...expected.by_size, S: { warn: 20, max: 35 } },
  };
  expect(snapshotPolicy(altered).hash).not.toBe(frozen.hash);
});

test('grok SPI registration validates models and wires managed dispatch middleware', () => {
  providerRegistry.clearRegistry();
  try {
    spi.registerSuperagentProviders();
    spi.registerSuperagentProviders();
    const reg = providerRegistry.getRegistration('grok');
    expect(reg).toMatchObject({
      displayName: 'Grok CLI',
      builtIn: true,
      capabilities: grokCapabilities,
    });
    expect(reg.credentials.kind === 'static' ? reg.credentials.specs[0].kinds : []).toEqual([
      'ambient',
    ]);
    expect([reg.parseConfig({}, 'run'), reg.parseConfig({ model: 'grok-4.7' }, 'run')]).toEqual([
      {},
      { model: 'grok-4.7' },
    ]);
    expect(() => reg.parseConfig({ model: 'gpt-6.2-sol' }, 'run')).toThrow('Grok');
    expect(() => reg.parseConfig({ model: 'grok-4.7', extra: true }, 'run')).toThrow();
    const next = async function* () {};
    expect(spi.createSuperagentDispatchMiddleware()('grok', next)).not.toBe(next);
  } finally {
    providerRegistry.clearRegistry();
  }
});

import { expect, test } from 'bun:test';
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readClaudeHealth, recordClaudeOutcome } from '../src/claude-health';
import {
  coderDistribution,
  CONSOLES,
  loadTiers,
  readOffline,
  resolveRoute,
  routeState,
  type RouteState,
  WETAMP,
} from '../src/config';
import { loadModelRouting } from '../src/model-routing';
import { tmp } from './helpers';

const cli = (home: string, ...args: string[]) =>
  Bun.spawnSync([process.execPath, join(WETAMP, 'src/cli.ts'), ...args], {
    cwd: home,
    env: {
      ...process.env,
      SUPERAGENT_HOME: home,
      ARCHON_HOME: home,
      SUPERAGENT_RELAY_QUOTA: 'off',
    },
    stderr: 'pipe',
  });

test('models reports sources and reads the current file on each invocation', () => {
  const home = tmp(),
    path = join(home, 'model-routing.json');
  const models = () => {
    const result = cli(home, 'models', '--mode', 'single:chatgpt', '--json');
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString());
  };
  expect(models()).toMatchObject({
    codex: {
      general: resolveRoute(loadTiers(), 'codex', 'single:chatgpt').candidates.map(a => a.model),
    },
    sources: { codex: { commander: 'engine', general: 'engine', strategist: 'engine' } },
  });
  const custom = ['gpt-local-second', 'gpt-local-first'];
  for (const order of [custom, [...custom].reverse()]) {
    writeFileSync(path, JSON.stringify({ coder: { models: order } }));
    expect(models()).toMatchObject({
      codex: { general: order },
      sources: { codex: { commander: 'engine', general: 'user', strategist: 'engine' } },
    });
  }
});

test('models init writes valid defaults once at 0600', () => {
  const home = tmp(),
    path = join(home, 'model-routing.json');
  const init = cli(home, 'models', 'init');
  expect(init.exitCode, init.stderr.toString()).toBe(0);
  const before = readFileSync(path, 'utf8');
  const { commander, coder, reviewer, gemini, grok } = loadTiers().routing;
  expect(JSON.parse(before)).toEqual({
    commander,
    coder,
    reviewer: { by_console: reviewer.by_console, by_risk: reviewer.by_risk },
    gemini,
    grok,
  });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(cli(home, 'models', '--json').exitCode).toBe(0);
  const again = cli(home, 'models', 'init');
  expect(again.exitCode).not.toBe(0);
  expect(again.stderr.toString()).toContain(path);
  expect(readFileSync(path, 'utf8')).toBe(before);
});

// prettier-ignore
test('models share writes only the proportion and reports it on the next invocation', () => {
  const home = tmp(), path = join(home, 'model-routing.json');
  const models = ['claude-local', 'gpt-local', 'gemini-local'];
  const initial = { coder: { models }, offline: ['gemini'] };
  writeFileSync(path, JSON.stringify(initial), { mode: 0o600 });
  const share = (...args: string[]) => cli(home, 'models', 'share', ...args).exitCode;
  for (const args of [['codex=101'], ['openai=50'], ['codex=-1'], ['codex=50', 'codex=30'],
    ['codex=50', 'gemini=30', 'claude=19']])
    expect(share(...args)).toBe(64);
  expect(share('codex=50')).toBe(0);
  const before = readFileSync(path, 'utf8');
  const weights = { grok: 0, codex: 50, gemini: 25, claude: 25 };
  expect(share('codex=50')).toBe(0);
  expect(readFileSync(path, 'utf8')).toBe(before);
  expect(JSON.parse(before)).toEqual({ ...initial, coder: { models, share: weights } });
  const report = cli(home, 'models', '--json');
  expect(JSON.parse(report.stdout.toString()).coder_share).toMatchObject({
    source: 'user', share: weights, unavailable: { grok: "未配置模型", gemini: '已下线' },
  });
  expect(share('codex=50', 'gemini=30')).toBe(0);
  expect(JSON.parse(readFileSync(path, 'utf8')).coder.share.claude).toBe(20);
  expect(share('equal')).toBe(0);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(initial);
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

const coderFixture = () => {
  const tiers = loadTiers();
  tiers.routing.coder = { models: ['gpt-first', 'claude-local', 'gpt-next', 'gemini-local'] };
  tiers.routing.coder_auto_fallback = true;
  const healthy = { state: 'up' as const, probe_failures: 0 };
  const state = {
    budget: { degraded: false, notice: '' },
    claude: healthy,
    agy: healthy,
    executable: () => true,
  };
  return { tiers, state };
};

test('models share can set, display and clear only the frontend table', () => {
  const home = tmp(),
    path = join(home, 'model-routing.json');
  const initial = { offline: ['gemini'] };
  writeFileSync(path, JSON.stringify(initial));
  const share = (...args: string[]) => cli(home, 'models', 'share', '--kind', ...args);
  expect(share('backend', 'gemini=100').exitCode).toBe(64);
  expect(share('frontend', 'gemini=80', 'codex=30').exitCode).toBe(64);
  const set = () => share('frontend', 'gemini=70', 'claude=30').exitCode;
  expect(set()).toBe(0);
  const before = readFileSync(path, 'utf8');
  expect(set()).toBe(0);
  expect(readFileSync(path, 'utf8')).toBe(before);
  expect(JSON.parse(before)).toEqual({
    ...initial,
    coder: { by_kind: { frontend: { share: { gemini: 70, claude: 30, grok: 0, codex: 0 } } } },
  });
  expect(cli(home, 'models').stdout.toString()).toContain('将军分流·frontend [user]');
  expect(share('frontend', 'equal').exitCode).toBe(0);
  expect(share('frontend', 'equal').exitCode).toBe(0);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(initial);
  expect(cli(home, 'models').stdout.toString()).not.toContain('将军分流·frontend');
  for (const by_kind of [{ backend: { share: { codex: 100 } } }, { frontend: { share: {} } }]) {
    writeFileSync(path, JSON.stringify({ coder: { by_kind } }));
    expect(cli(home, 'models').stderr.toString()).toContain('/coder/by_kind');
  }
});

test('frontend weights override global weights and renormalize around offline vendors', () => {
  const { tiers, state } = coderFixture();
  const coder = tiers.routing.coder;
  coder.share = { codex: 100 };
  const route = (kind?: 'frontend', live: RouteState = state) =>
    resolveRoute(tiers, 'codex', 'auto', 'code', 'G1', 1, [], live, false, 'p', undefined, kind);
  expect(route('frontend').candidates[0].provider).toBe('codex');
  coder.by_kind = { frontend: { share: { gemini: 100 } } };
  expect(route('frontend').candidates[0].provider).toBe('agy');
  expect(route().candidates[0].provider).toBe('codex');
  coder.by_kind = { frontend: { share: { gemini: 99, claude: 1 } } };
  const offline = route('frontend', { ...state, offline: ['gemini'] });
  expect(offline.candidates[0].provider).toBe('claude');
  expect(offline.distribution?.effective.claude).toBe(100);
});

// prettier-ignore
test('weighted routes distribute, retain order and stay stable across rounds', () => {
  const { tiers, state } = coderFixture();
  for (const share of [undefined, { codex: 50, claude: 25, gemini: 25 }]) {
    tiers.routing.coder.share = share;
    const counts = { codex: 0, claude: 0, agy: 0 };
    for (let i = 0; i < 3000; i++) {
      const seed = JSON.stringify([i % 100, i]);
      const code = resolveRoute(tiers, 'codex', 'auto', 'code', 'G1', 1, [], state, false, seed);
      const repair = resolveRoute(tiers, 'codex', 'auto', 'repair', 'G2', 2, [], state, false, seed);
      const provider = code.candidates[0].provider;
      expect(provider).not.toBe('grok');
      if (provider !== 'grok') counts[provider]++;
      const models = code.candidates.map(a => a.model);
      expect(repair.candidates.map(a => a.model)).toEqual(models);
      if (provider === 'codex') expect(models).toEqual(['gpt-first', 'gpt-next', 'claude-local', 'gemini-local']);
    }
    for (const [provider, count] of Object.entries(counts)) {
      const expected = share ? (provider === 'codex' ? 0.5 : 0.25) : 1 / 3;
      expect(Math.abs(count / 3000 - expected)).toBeLessThan(0.03);
    }
  }
});

// prettier-ignore
test('share excludes unready vendors, retains zero-weight backups and preserves fixed routes', () => {
  const { tiers, state } = coderFixture();
  const route = (s: typeof state, mode = 'auto') =>
    resolveRoute(tiers, 'codex', mode, 'code', 'G1', 1, [], s, false, 'package');
  const cooling = { ...state.agy, state: 'down' as const, next_probe_at: '2999-01-01' };
  for (const [signal, vendor] of [
    [{ claude: { ...state.claude, state: 'unknown' as const } }, 'claude'],
    [{ budget: { degraded: true, notice: '' } }, 'claude'],
    [{ offline: ['codex'] }, 'codex'], [{ agy: cooling }, 'gemini'],
    [{ executable: () => false }, 'codex'],
  ] as const) expect(coderDistribution(tiers, { ...state, ...signal }).unavailable).toHaveProperty(vendor);
  expect(() => route({ ...state, executable: () => false })).toThrow(/claude.*codex.*gemini/);
  tiers.routing.coder.share = { codex: 0, claude: 100, gemini: 0 };
  expect(route(state).candidates.map(a => a.model)).toEqual(['claude-local', 'gpt-first', 'gpt-next', 'gemini-local']);
  for (const mode of ['strict', 'single:claude', 'single:gemini', 'single:chatgpt']) {
    const actual = route(state, mode);
    delete tiers.routing.coder_auto_fallback;
    expect(route(state, mode)).toEqual(actual);
    tiers.routing.coder_auto_fallback = true;
  }
  delete tiers.routing.coder_auto_fallback;
  expect(route(state).candidates.map(a => a.model)).toEqual(['gpt-first', 'gpt-next']);
});

test('auto routes to zero-weight backups in pool order when all weighted vendors are unavailable', () => {
  const { tiers, state } = coderFixture();
  tiers.routing.coder.share = { codex: 100, claude: 0, gemini: 0 };
  const route = (live: RouteState, preferred: 'codex' | 'agy' = 'codex') =>
    resolveRoute(tiers, 'codex', 'auto', 'repair', 'G1', 2, [], live, false, 'package', preferred);

  expect(route({ ...state, offline: ['codex'] }).candidates.map(a => a.model)).toEqual([
    'claude-local',
    'gemini-local',
  ]);
  expect(route({ ...state, executable: vendor => vendor === 'gemini' }).candidates[0].model).toBe(
    'gemini-local'
  );
  expect(route(state, 'agy').candidates[0].model).toBe('gemini-local');
});

test('bad routing rejects plan draft before a provider is invoked', () => {
  const home = tmp(),
    path = join(home, 'model-routing.json'),
    brief = join(home, 'brief.md');
  writeFileSync(brief, 'test brief');
  for (const [content, field] of [
    ['{', 'JSON'],
    ['{"policy":{}}', 'policy'],
    ['{"coder":{"models":[]}}', '/coder/models'],
    ['{"coder":{"models":[""]}}', '/coder/models/0'],
    ['{"coder":{"models":["unknown-model"]}}', 'coder.models'],
  ]) {
    writeFileSync(path, content);
    const rejected = cli(home, 'plan', 'draft', brief, join(home, 'plan.json'));
    expect(rejected.exitCode).not.toBe(0);
    expect(rejected.stderr.toString()).toContain(path);
    expect(rejected.stderr.toString()).toContain(field);
  }
});

test('models offline/online is idempotent, keeps other keys and mode, and rejects bad values', () => {
  const home = tmp(),
    path = join(home, 'model-routing.json');
  const schema = JSON.parse(
    readFileSync(join(WETAMP, 'schemas/model-routing.schema.json'), 'utf8')
  );
  expect(schema.properties.offline.items.enum).toEqual([...CONSOLES].sort());
  const coder = { models: ['gpt-6.2-sol'] };
  writeFileSync(path, JSON.stringify({ coder }));
  chmodSync(path, 0o640);
  for (const _ of [1, 2]) expect(cli(home, 'models', 'offline', 'codex').exitCode).toBe(0);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ coder, offline: ['codex'] });
  expect(statSync(path).mode & 0o777).toBe(0o640);
  const json = JSON.parse(cli(home, 'models', '--json').stdout.toString());
  expect(json.route_state.offline).toEqual(['codex']);
  expect(json.codex.commander).toEqual([]);
  for (const _ of [1, 2]) expect(cli(home, 'models', 'online', 'codex').exitCode).toBe(0);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ coder });
  writeFileSync(path, JSON.stringify({ offline: ['openai'] }));
  const rejected = cli(home, 'models', '--json');
  expect(rejected.exitCode).not.toBe(0);
  expect(rejected.stderr.toString()).toContain('/offline/0');
});

test('models offline/online take several vendors independently and models shows agy launch problems', () => {
  const home = tmp(),
    path = join(home, 'model-routing.json');
  const offline = () => JSON.parse(readFileSync(path, 'utf8')).offline;
  expect(cli(home, 'models', 'offline', 'codex', 'openai').exitCode).not.toBe(0);
  expect(() => readFileSync(path)).toThrow();
  expect(cli(home, 'models', 'offline', 'codex', 'gemini').exitCode).toBe(0);
  expect(offline()).toEqual(['codex', 'gemini']);
  expect(cli(home, 'models', 'online', 'gemini').exitCode).toBe(0);
  expect(offline()).toEqual(['codex']);
  const json = JSON.parse(cli(home, 'models', '--json').stdout.toString());
  for (const c of CONSOLES)
    for (const r of ['general', 'strategist'])
      expect(json[c]?.[r] ?? []).toEqual(
        resolveRoute(
          loadTiers(),
          c,
          'auto',
          r === 'general' ? 'code' : 'review',
          'G1',
          1,
          [],
          {
            budget: json.budget,
            claude: json.route_state.claude,
            offline: ['codex'],
          },
          true
        ).candidates.map(a => a.model)
      );
  expect(cli(home, 'models', 'online', 'codex').exitCode).toBe(0);
  expect(offline()).toBeUndefined();
  const text = Bun.spawnSync([process.execPath, join(WETAMP, 'src/cli.ts'), 'models'], {
    cwd: home,
    env: {
      ...process.env,
      SUPERAGENT_HOME: home,
      ARCHON_HOME: home,
      SUPERAGENT_RELAY_QUOTA: 'off',
      HOME: home,
    },
  });
  expect(text.stdout.toString()).toMatch(
    /Neon 不可派发：(找不到 agy 可执行文件|agy hooks\.json 缺少)/
  );
});

test('offline vendors are removed from every console without changing unset routing', () => {
  const t = loadTiers(),
    healthy = {
      budget: { degraded: false, notice: '' },
      claude: { state: 'up' as const, probe_failures: 0 },
    };
  for (const c of CONSOLES)
    for (const role of ['code', 'review', 'command'] as const) {
      const route = (offline?: ('codex' | 'claude')[]) =>
        resolveRoute(t, c, 'auto', role, 'G1', 1, [], { ...healthy, offline }, true).candidates;
      expect(route([])).toEqual(route());
      expect(route(['codex']).filter(a => a.provider === 'codex')).toEqual([]);
    }
  const state = { ...healthy, offline: ['codex', 'claude'] as const };
  expect(() =>
    resolveRoute(t, 'codex', 'auto', 'command', 'G1', 1, [], { ...healthy, offline: ['codex'] })
  ).toThrow('已下线：codex');
  expect(() => resolveRoute(t, 'claude', 'auto', 'review', 'G1', 1, [], state)).toThrow(
    '已下线：codex、claude'
  );
});

test('default coder pool falls back in pool order only when Codex is offline', () => {
  const t = loadTiers(),
    healthy = {
      budget: { degraded: false, notice: '' },
      claude: { state: 'up' as const, probe_failures: 0 },
    };
  const code = (offline: 'codex'[]) =>
    resolveRoute(t, 'codex', 'auto', 'code', 'G1', 1, [], { ...healthy, offline }).candidates.map(
      a => a.model
    );
  expect(code([])).toEqual([...new Set(t.routing.coder.models)].filter(m => m.startsWith('gpt-')));
  expect(code(['codex'])).toEqual(
    [...new Set(t.routing.coder.models)].filter(m => !m.startsWith('gpt-'))
  );
});

test('offline claude routes like a breaker without touching or being cleared by health', () => {
  const previous = process.env.SUPERAGENT_HOME;
  process.env.SUPERAGENT_HOME = tmp();
  try {
    expect(cli(process.env.SUPERAGENT_HOME, 'models', 'offline', 'claude').exitCode).toBe(0);
    recordClaudeOutcome({ provider: 'claude', ok: true, source: 'probe' });
    expect(readClaudeHealth(Date.now()).state).toBe('up');
    expect(readOffline()).toEqual(['claude']);
    const state = routeState(loadTiers());
    for (const role of ['code', 'review', 'command'] as const)
      expect(
        resolveRoute(loadTiers(), 'claude', 'auto', role, 'G1', 1, [], state).candidates.map(
          a => a.provider
        )
      ).not.toContain('claude');
  } finally {
    if (previous === undefined) delete process.env.SUPERAGENT_HOME;
    else process.env.SUPERAGENT_HOME = previous;
  }
});

test('coder by_size overrides models/share with by_kind > by_size > global priority and validates schema', () => {
  const { tiers, state } = coderFixture();
  delete tiers.routing.coder_auto_fallback;
  tiers.routing.coder.by_size = {
    S: { models: ['gemini-local', 'gpt-first'] },
    M: { share: { claude: 100 } },
  };
  const route = (kind?: 'frontend', size?: 'S' | 'M' | 'L') =>
    resolveRoute(
      tiers,
      'codex',
      'auto',
      'code',
      'G1',
      1,
      [],
      state,
      false,
      'seed',
      undefined,
      kind,
      size
    );
  expect(route(undefined, 'S').candidates.map(a => a.model)).toEqual(['gemini-local', 'gpt-first']);
  expect(route(undefined, 'M')).toMatchObject({
    candidates: [
      expect.objectContaining({ provider: 'claude' }),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    ],
    distribution: { share_source: 'size:M' },
  });
  expect(route(undefined, 'L').candidates.every(a => a.provider === 'codex')).toBe(true);
  tiers.routing.coder.by_kind = { frontend: { share: { gemini: 100 } } };
  expect(route('frontend', 'S')).toMatchObject({
    candidates: [
      expect.objectContaining({ provider: 'agy' }),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    ],
    distribution: { share_source: 'kind:frontend' },
  });
  const home = tmp(),
    path = join(home, 'model-routing.json');
  writeFileSync(
    path,
    JSON.stringify({
      coder: {
        by_size: { S: { models: ['gpt-6.1-sol'], share: { codex: 100 } } },
        escalate_on_repair: false,
      },
    })
  );
  expect(cli(home, 'models', '--json').exitCode).toBe(0);
  for (const bad of [
    { coder: { by_size: { S: { share: { codex: 60 } } } } },
    { coder: { by_size: { XL: { models: ['gpt-6.1-sol'] } } } },
  ]) {
    writeFileSync(path, JSON.stringify(bad));
    expect(cli(home, 'models').stderr.toString()).toContain('/coder/by_size');
  }
});

test('Grok requires explicit selection until a model joins the coder pool', () => {
  const tiers = loadTiers();
  const { state } = coderFixture();
  expect(resolveRoute(tiers, 'codex', 'single:grok').candidates.map(a => a.model)).toEqual([
    'grok-4.7',
  ]);
  expect(resolveRoute(tiers, 'grok', 'auto', 'review', 'G0').candidates.map(a => a.model)).toEqual(
    tiers.routing.reviewer.by_console.grok!
  );
  expect(coderDistribution(tiers, state).share.grok).toBe(0);
  tiers.routing.coder.models.push('grok-5');
  expect(coderDistribution(tiers, { ...state, grok: state.claude }).share.grok).toBe(25);
});

const loadUserRouting = (data: object) => {
  const prev = process.env.SUPERAGENT_HOME;
  process.env.SUPERAGENT_HOME = tmp();
  try {
    writeFileSync(join(process.env.SUPERAGENT_HOME, 'model-routing.json'), JSON.stringify(data));
    return loadModelRouting().tiers.routing;
  } finally {
    if (prev === undefined) delete process.env.SUPERAGENT_HOME;
    else process.env.SUPERAGENT_HOME = prev;
  }
};

test('partial 3-console reviewer override keeps base grok pool without pulling by_risk', () => {
  const base = loadTiers().routing;
  const rev = { claude: ['claude-opus-5-5'], codex: ['gpt-5.6-sol'], gemini: ['claude-opus-5-5'] };
  const routing = loadUserRouting({ reviewer: { by_console: rev } });
  expect(routing.reviewer.by_console).toEqual({ ...rev, grok: base.reviewer.by_console.grok });
  expect(routing.reviewer.by_risk).toBeUndefined();
});

test('legacy 3-console full routing file preserves default grok routing pools', () => {
  const base = loadTiers().routing;
  const cmd = { claude: ['claude-local'], codex: ['gpt-local'], gemini: ['gemini-local'] };
  const rev = { claude: ['claude-opus-5-6'], codex: ['gpt-5.6-sol'], gemini: ['claude-opus-5-6'] };
  const routing = loadUserRouting({
    commander: { by_console: cmd },
    coder: { models: ['gpt-6.2-sol', 'claude-opus-5-6', 'gemini-4-neon-high'] },
    reviewer: { by_console: rev, by_risk: { G0: ['gpt-5.6-sol'] } },
    gemini: base.gemini,
  });
  expect(routing.commander.by_console).toEqual({ ...cmd, grok: base.commander.by_console.grok });
  expect(routing.reviewer.by_console).toEqual({ ...rev, grok: base.reviewer.by_console.grok });
  expect(routing.reviewer.by_risk).toEqual({ G0: ['gpt-5.6-sol'] });
  expect(routing.grok).toEqual(base.grok);
});

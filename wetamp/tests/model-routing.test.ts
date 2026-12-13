import { expect, test } from 'bun:test';
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readClaudeHealth, recordClaudeOutcome } from '../src/claude-health';
import { CONSOLES, loadTiers, readOffline, resolveRoute, routeState, WETAMP } from '../src/config';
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
  const { commander, coder, reviewer, gemini } = loadTiers().routing;
  expect(JSON.parse(before)).toEqual({
    commander,
    coder,
    reviewer: { by_console: reviewer.by_console, by_risk: reviewer.by_risk },
    gemini,
  });
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(cli(home, 'models', '--json').exitCode).toBe(0);
  const again = cli(home, 'models', 'init');
  expect(again.exitCode).not.toBe(0);
  expect(again.stderr.toString()).toContain(path);
  expect(readFileSync(path, 'utf8')).toBe(before);
});

test('default models lists the user chain in order and rejects a non-Codex first model', () => {
  const home = tmp(),
    path = join(home, 'model-routing.json');
  const models = () => JSON.parse(cli(home, 'models', '--json').stdout.toString());
  expect(models().codex.general).toEqual(
    resolveRoute(loadTiers(), 'codex').candidates.map(a => a.model)
  );
  const chain = ['gpt-6.2-sol', 'gemini-4-neon-high', 'claude-opus-5-5'];
  writeFileSync(path, JSON.stringify({ coder: { models: chain } }));
  expect(models().codex.general).toEqual(chain);
  writeFileSync(path, JSON.stringify({ coder: { models: [...chain].reverse() } }));
  const rejected = cli(home, 'models', '--json');
  expect(rejected.exitCode).not.toBe(0);
  expect(rejected.stderr.toString()).toContain('single:gemini');
  expect(rejected.stderr.toString()).toContain('single:claude');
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

import { expect, test } from 'bun:test';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadTiers, resolveRoute, WETAMP } from '../src/config';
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

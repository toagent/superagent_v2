import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { WETAMP } from '../src/config';
import {
  agyChatHooksFile,
  configuredGuard,
  grokGuardCommand,
  grokGuardPath,
  grokHooksFile,
  grokTerminalAvailable,
  mergeHooks,
} from '../src/install-hooks';
import { hookFixtureEnv, tmp } from './helpers';

const track = trackTempRoots();
const installer = join(WETAMP, 'src/install-hooks.ts');
const accountHome = Bun.spawnSync(['node', '-p', 'require("node:os").userInfo().homedir'])
  .stdout.toString()
  .trimEnd();

test('临时 HOME 的 Orca 安装忽略继承的外部目录', () => {
  const env = hookFixtureEnv(tmp());
  const external = hookFixtureEnv(tmp()).ORCA_USER_DATA_PATH;
  const chatFile = (data: string) => join(data, 'antigravity-chat/config/hooks.json');
  for (const data of [env.ORCA_USER_DATA_PATH, external])
    mkdirSync(dirname(chatFile(data)), { recursive: true });
  const overrides = { ...env, ORCA_USER_DATA_PATH: external };
  const p = Bun.spawnSync([process.execPath, installer, '--only', 'agy'], {
    env: { ...process.env, ...overrides },
    stderr: 'pipe',
  });
  expect(p.exitCode, p.stderr.toString()).toBe(0);
  expect(existsSync(chatFile(external))).toBe(false);
  expect(existsSync(chatFile(env.ORCA_USER_DATA_PATH))).toBe(true);
  expect(agyChatHooksFile(env.HOME, { ORCA_USER_DATA_PATH: '' })).toBe(
    chatFile(env.ORCA_USER_DATA_PATH)
  );
  expect(agyChatHooksFile(accountHome, overrides)).toBe(chatFile(external));
});

test('临时来源在真实用户主目录内创建配置和锁之前拒绝写入', () => {
  const root = track(mkdtempSync(join(accountHome, 'sa-test-hooks-')));
  for (const [client, key] of [
    ['codex', 'CODEX_HOME'],
    ['grok', 'GROK_HOME'],
  ] as const) {
    const dir = join(root, client);
    const p = Bun.spawnSync([process.execPath, installer, '--only', client], {
      env: { ...process.env, ...hookFixtureEnv(tmp()), [key]: dir, TMPDIR: WETAMP },
      stderr: 'pipe',
    });
    expect(p.stderr.toString()).toContain('拒绝将临时护栏');
    expect(p.exitCode).not.toBe(0);
    expect(existsSync(dir)).toBe(false);
  }
});

test('Codex and Grok hooks exports, availability, configuredGuard and mergeHooks are idempotent', () => {
  const once = mergeHooks({}, 'codex'),
    command = `node '${WETAMP}/hooks/context-advisory.cjs' codex`;
  for (const event of ['UserPromptSubmit', 'PreToolUse'])
    expect(
      once[event].flatMap(group => group.hooks ?? []).filter(hook => hook.command === command)
    ).toHaveLength(1);
  expect(mergeHooks(once, 'codex')).toEqual(once);
  const home = tmp(),
    custom = join(home, 'custom-grok'),
    bin = join(home, 'bin');
  expect(grokGuardPath()).toBe(join(WETAMP, 'hooks/guard.cjs'));
  expect(grokGuardCommand()).toBe(`node '${join(WETAMP, 'hooks/guard.cjs')}' grok`);
  expect(grokHooksFile(home, { GROK_HOME: '' })).toBe(join(home, '.grok/hooks/superagent.json'));
  expect(grokHooksFile(home, { GROK_HOME: custom })).toBe(join(custom, 'hooks/superagent.json'));
  expect(grokTerminalAvailable(home, { GROK_HOME: '', PATH: '/usr/bin:/bin' })).toBe(false);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'grok'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  expect(grokTerminalAvailable(home, { GROK_HOME: '', PATH: bin })).toBe(true);
  const grokOnce = mergeHooks({}, 'grok');
  for (const script of ['guard.cjs', 'intake.cjs', 'resume-card.cjs', 'context-advisory.cjs'])
    expect(
      Object.values(grokOnce)
        .flat()
        .flatMap(g => g.hooks ?? [])
        .some(h => h.command === `node '${WETAMP}/hooks/${script}' grok`)
    ).toBe(true);
  expect(mergeHooks(grokOnce, 'grok')).toEqual(grokOnce);
  const file = grokHooksFile(home, { GROK_HOME: custom });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ hooks: grokOnce }));
  expect(configuredGuard('grok', { HOME: home, GROK_HOME: custom })).toBe(grokGuardPath());
});

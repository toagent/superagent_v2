import { expect, test } from 'bun:test';
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createGrokProvider, grokArgs, grokInput, grokLaunch } from '../src/grok-provider';
import { grokGuardCommand, grokHooksFile, mergeHooks } from '../src/install-hooks';
import { hookFixtureEnv, tmp } from './helpers';

const fixture = (name: string, exit = '0') => {
  const home = tmp(),
    cwd = join(home, 'work'),
    bin = join(home, 'bin'),
    executable = join(bin, 'grok');
  mkdirSync(cwd);
  mkdirSync(bin);
  copyFileSync(join(import.meta.dir, 'fixtures/agy/worker.sh'), executable);
  chmodSync(executable, 0o700);
  const hooks = grokHooksFile(home, { GROK_HOME: '' });
  mkdirSync(dirname(hooks), { recursive: true });
  writeFileSync(
    hooks,
    JSON.stringify({
      superagent: {
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: grokGuardCommand() }] }],
      },
    })
  );
  const stream = join(home, `${name}.ndjson`);
  copyFileSync(join(import.meta.dir, `fixtures/grok/${name}.ndjson`), stream);
  return {
    home,
    cwd,
    executable,
    env: {
      ...hookFixtureEnv(home),
      PATH: `${bin}:${process.env.PATH}`,
      GROK_HOME: '',
      FIXTURE_STREAM: stream,
      FIXTURE_RUN: 'grok',
      FIXTURE_EXIT: exit,
    },
  };
};

test('grok 参数与 stdin 契约', () => {
  expect(grokArgs('grok-4', [], { effort: 'high', jsonSchema: { type: 'object' } })).toEqual([
    '-p',
    '--output-format',
    'stream-json',
    '--model',
    'grok-4',
    '--permission-mode',
    'bypassPermissions',
    '--no-subagents',
    '--no-memory',
    '--reasoning-effort',
    'high',
    '--json-schema',
    '{"type":"object"}',
  ]);
  expect(grokInput('检查')).toBe('检查\n');
});

test('解析正常结果并归一化 Gross tokens', async () => {
  const f = fixture('success');
  const chunks = await Array.fromAsync(
    createGrokProvider({ executable: f.executable }).sendQuery('检查', f.cwd, undefined, {
      model: 'grok-4',
      env: f.env,
    })
  );
  expect(chunks).toContainEqual(
    expect.objectContaining({ type: 'agent_message_chunk', text: 'hello' })
  );
  expect(chunks).toContainEqual(
    expect.objectContaining({
      type: 'result',
      text: 'hello',
      tokens: { input: 7, output: 3, cacheRead: 4, cacheWrite: 1 },
    })
  );
});

test('retry 与 structured retries 都是失败结果', async () => {
  for (const name of ['retry-fail', 'structured']) {
    const f = fixture(name);
    const chunks = await Array.fromAsync(
      createGrokProvider({ executable: f.executable }).sendQuery('检查', f.cwd, undefined, {
        model: 'grok-4',
        env: f.env,
      })
    );
    expect(chunks.at(-2)).toMatchObject({ type: 'result', isError: true });
  }
});

test('grokLaunch 兼容 install-hooks 真实无 matcher 格式并拒绝窄 matcher、非法类型和禁用项', () => {
  const f = fixture('success');
  const hooksFile = grokHooksFile(f.home, { GROK_HOME: '' });
  const guard = { type: 'command', command: grokGuardCommand() };
  const problem = 'grok hooks.json 缺少匹配且启用的 superagent PreToolUse 命令';
  const check = (doc: unknown) => {
    writeFileSync(hooksFile, JSON.stringify(doc));
    return grokLaunch(f.cwd, f.env, { executable: f.executable });
  };
  expect(check({ hooks: mergeHooks({}, 'grok') })).toEqual({
    executable: f.executable,
    env: f.env,
  });
  for (const matcher of ['', '*', '.*'])
    expect(check({ hooks: { PreToolUse: [{ matcher, hooks: [guard] }] } })).toEqual({
      executable: f.executable,
      env: f.env,
    });
  for (const matcher of ['Bash', 'read', null, 1, true, false])
    expect(check({ hooks: { PreToolUse: [{ matcher, hooks: [guard] }] } })).toEqual({ problem });
  for (const doc of [
    { hooks: { enabled: false, PreToolUse: [{ hooks: [guard] }] } },
    { hooks: { PreToolUse: [{ enabled: false, hooks: [guard] }] } },
    { hooks: { PreToolUse: [{ hooks: [{ ...guard, enabled: false }] }] } },
  ])
    expect(check(doc)).toEqual({ problem });
});

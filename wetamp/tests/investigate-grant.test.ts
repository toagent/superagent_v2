import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmp } from './helpers';

const requireHook = createRequire(import.meta.url);
const { sessionStateFile, recordSuccessfulDispatch } = requireHook('../hooks/hook-state.cjs');
const { decide } = requireHook('../hooks/guard.cjs');
await requireHook('../hooks/redline.cjs').init();
const { policy } = requireHook('../tiers.json');
const grantHint = "用户明确授权更高上限时：superagent grant <次数> --reason '<用户原话>'。";

function fixture() {
  const home = tmp();
  const file = sessionStateFile(home, 'dispatcher');
  mkdirSync(join(home, 'hooks'));
  const seed = (state: object) => writeFileSync(file, JSON.stringify(state));
  const state = () => JSON.parse(readFileSync(file, 'utf8'));
  const call = (command = 'git status') =>
    decide(
      {
        cwd: home,
        session_id: 'dispatcher',
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command },
      },
      'claude',
      { HOME: home, SUPERAGENT_HOME: home }
    );
  return { home, file, seed, state, call };
}

test('会话授权放行纯排查，并按新上限提醒和拒绝', () => {
  const { seed, state, call } = fixture();
  const defaultLimit = policy.commander_gate.investigate_calls;
  const grantedLimit = defaultLimit + 10;
  const investigate_grant = {
    calls: grantedLimit,
    reason: `授权 ${grantedLimit} 次`,
    at: '2026-12-12T00:00:00Z',
  };
  seed({ investigate_calls: 12, investigate_grant });
  expect(call()).toBeNull();
  expect(state().investigate_calls).toBe(13);
  seed({ investigate_calls: defaultLimit });
  expect(call()?.hookSpecificOutput?.permissionDecisionReason).toContain(`${defaultLimit} 次`);
  seed({ investigate_calls: defaultLimit, investigate_grant });
  expect(call()).toBeNull();
  seed({ investigate_calls: grantedLimit - 3, investigate_grant });
  expect(call()?.systemMessage).toContain(`排查预算剩 2 次（上限 ${grantedLimit} 次）`);
  seed({ investigate_calls: grantedLimit, investigate_grant });
  const denial = call()?.hookSpecificOutput?.permissionDecisionReason;
  expect(denial).toContain(`${grantedLimit} 次`);
  expect(denial?.endsWith(grantHint)).toBe(true);
  expect(
    call(`superagent grant ${grantedLimit + 1} --reason '授权 ${grantedLimit + 1} 次'`)
  ).toBeNull();
  expect(state().investigate_calls).toBe(grantedLimit);
});

test('派单只重置计数，非法会话上限沿用损坏状态提示', () => {
  const { home, seed, state, call } = fixture();
  const investigate_grant = { calls: 30, reason: '授权 30 次', at: '2026-12-12T00:00:00Z' };
  seed({ investigate_calls: 12, investigate_grant, investigate_warned: true });
  recordSuccessfulDispatch(home, { session_id: 'dispatcher' });
  expect(state()).toEqual({ investigate_calls: 0, investigate_grant });
  for (const invalid of [null, {}, { calls: null }, { calls: 0 }, { calls: '30' }]) {
    seed({ investigate_grant: invalid });
    expect(call()?.systemMessage).toContain('排查计量状态损坏');
    expect(state()).toEqual({ investigate_grant: invalid });
  }
});

test('CLI 写入 launcher 会话并拒绝无效参数和缺失会话', () => {
  const { home, file, seed, state } = fixture();
  const preload = join(home, 'launcher.cjs');
  writeFileSync(
    preload,
    `require(${JSON.stringify(join(import.meta.dir, '../hooks/live.cjs'))}).launcher = () =>
      ({ client: 'codex', pid: process.pid, tty: null, cwd: process.cwd(),
        session_id: process.env.TEST_GRANT_SESSION });`
  );
  const run = (args: string[], session = 'dispatcher', role = 'commander') =>
    Bun.spawnSync(['bun', join(import.meta.dir, '../src/cli.ts'), 'grant', ...args], {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        SUPERAGENT_HOME: home,
        SUPERAGENT_ROLE: role,
        ARCHON_HOME: join(home, 'archon'),
        BUN_OPTIONS: `--preload=${preload}`,
        TEST_GRANT_SESSION: session,
      },
    });
  for (const args of [
    ...['0', '-1', 'abc', '1.5', '9007199254740992'].map(calls => [calls, '--reason', '授权']),
    ['30'],
    ['30', '--reason', '  '],
    ['30', '--reason', '授权', '--session', 'other'],
  ]) {
    expect(run(args).exitCode, args.join(' ')).toBe(64);
    expect(existsSync(file)).toBe(false);
  }
  const unknown = run(['30', '--reason', '授权'], '');
  expect(unknown.stderr.toString()).toContain('无法确定');
  expect(unknown.exitCode).toBe(64);
  expect(run(['30', '--reason', '授权'], 'dispatcher', 'general').exitCode).toBe(64);
  expect(readdirSync(join(home, 'hooks'))).toEqual([]);

  seed({ investigate_calls: 12, investigate_warned: true });
  const reason = '  用户授权 30 次  ';
  const result = run(['30', '--reason', reason]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().trim().split('\n')).toHaveLength(1);
  const receipt = JSON.parse(result.stdout.toString());
  expect(receipt).toEqual({ session: 'dispatcher', calls: 30, used: 12, remaining: 18 });
  expect(state()).toEqual({
    investigate_calls: 12,
    investigate_grant: { calls: 30, reason, at: expect.any(String) },
  });
  expect(run([String(Number.MAX_SAFE_INTEGER), '--reason', reason]).exitCode).toBe(0);
});

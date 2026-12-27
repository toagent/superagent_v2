import { expect, test } from 'bun:test';
import {
  cpSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  utimesSync,
  existsSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { WETAMP } from '../src/config';
import { installMode } from '../src/install-mode';
import { testTimeout } from '@archon/paths/test-utils';
import { agyGuardCommand, mergeHooks } from '../src/install-hooks';
import { hookFixtureEnv, tmp } from './helpers';
const state = createRequire(import.meta.url)('../hooks/hook-state.cjs') as {
  withLock: <T>(file: string, fn: () => T) => T;
  withState: <T>(file: string, fn: (s: Record<string, unknown>) => T) => T;
};

test('native Git hooks and the standalone checker share classification without executing the proposed command', async () => {
  const require = createRequire(import.meta.url);
  await require('../hooks/redline.cjs').init();
  const guard = require('../hooks/guard.cjs');
  const root = tmp();
  for (const command of ['git push --force', 'git reset --hard', 'git status']) {
    const decisions = ['claude', 'codex'].map(client =>
      Boolean(
        guard.decide(
          {
            hook_event_name: 'PreToolUse',
            cwd: root,
            tool_name: client === 'claude' ? 'Bash' : 'exec_command',
            tool_input: { command },
          },
          client,
          { ...process.env, HOME: root, SUPERAGENT_HOME: root, SUPERAGENT_ROLE: 'general' }
        )?.hookSpecificOutput?.permissionDecision === 'deny'
      )
    );
    const p = Bun.spawnSync(['node', join(WETAMP, 'hooks/git-guardrail.cjs')], {
      stdin: Buffer.from(JSON.stringify({ cwd: root, tool_input: { command } })),
      env: { ...process.env, HOME: root, SUPERAGENT_HOME: root },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(p.exitCode).toBe(command === 'git status' ? 0 : 2);
    expect(decisions).toEqual([p.exitCode === 2, p.exitCode === 2]);
  }
  for (const command of [
    'git push',
    'git -C /tmp add -A',
    'git add --al .',
    'git add --no-ignore-removal .',
    'git add --no-ignore-rem .',
    'git commit --no-verify',
    'git commit --no-verif -m x',
  ]) {
    const p = Bun.spawnSync(['node', join(WETAMP, 'hooks/git-guardrail.cjs')], {
      stdin: Buffer.from(JSON.stringify({ cwd: root, tool_input: { command } })),
      env: { ...process.env, HOME: root, SUPERAGENT_HOME: root },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(p.exitCode).toBe(0);
  }
});

test('installer leaves existing OpenCode files alone and manages agy idempotently', () => {
  const root = tmp(),
    plugin = join(root, '.config/opencode/plugins/git-guardrail.js');
  const wrapper = join(root, '.wetamp/bin/git-guardrail.sh');
  mkdirSync(join(plugin, '..'), { recursive: true });
  mkdirSync(join(wrapper, '..'), { recursive: true });
  writeFileSync(plugin, '// git-guardrail.sh\nexport const GitGuardrailPlugin = 1;\n');
  writeFileSync(wrapper, '# git-guardrail.sh\nexec python3 legacy.py\n');
  const settings = join(root, '.claude/settings.json');
  mkdirSync(join(settings, '..'), { recursive: true });
  writeFileSync(settings, JSON.stringify({ userSetting: 'native', hooks: {} }));
  const snapshot = (...files: string[]) =>
    files.map(file => [readFileSync(file, 'utf8'), statSync(file).mtimeMs]);
  const before = snapshot(plugin, wrapper);
  const bin = join(root, '.local/bin');
  mkdirSync(bin, { recursive: true });
  symlinkSync(process.execPath, join(bin, 'bun'));
  const install = (args: string[]) =>
    Bun.spawnSync([process.execPath, join(WETAMP, 'src/install-hooks.ts'), ...args], {
      env: {
        ...process.env,
        ...hookFixtureEnv(root),
        PATH: `${bin}:/usr/bin:/bin`,
        SUPERAGENT_HOME: join(root, 'sa'),
        CLAUDE_CONFIG_DIR: join(root, '.claude'),
        CODEX_HOME: join(root, '.codex'),
        XDG_CONFIG_HOME: join(root, '.config'),
        XDG_STATE_HOME: join(root, '.local/state'),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
  expect(install(['--dry-run']).exitCode).toBe(0);
  expect(snapshot(plugin, wrapper)).toEqual(before);
  expect(existsSync(join(root, 'sa/backups'))).toBe(false);
  const skipped = install([]);
  expect(skipped.exitCode).toBe(0);
  expect(skipped.stdout.toString()).toContain('agy: 未找到 agy 或 ~/.gemini，跳过');
  expect(existsSync(join(root, '.gemini'))).toBe(false);
  const orca = hookFixtureEnv(root).ORCA_USER_DATA_PATH;
  expect(existsSync(orca)).toBe(false);
  writeFileSync(join(bin, 'agy'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const codex = join(root, '.codex/hooks.json');
  const agy = join(root, '.gemini/config/hooks.json');
  const chat = join(orca, 'antigravity-chat/config/hooks.json');
  const otherGroup = { 'orca-status': { enabled: true } };
  mkdirSync(join(chat, '..'), { recursive: true });
  mkdirSync(join(codex, '..'), { recursive: true });
  writeFileSync(codex, '{}\n');
  const otherClients = snapshot(settings, codex, plugin, wrapper);
  for (const value of [[], [''], ['invalid'], ['opencode']]) {
    const rejected = install(['--only', ...value]);
    expect(rejected.exitCode).not.toBe(0);
    expect(rejected.stderr.toString()).toContain('--only');
  }
  expect(install(['--only', 'agy', '--dry-run']).stdout.toString()).toContain(agy);
  expect(existsSync(agy)).toBe(false);
  expect(existsSync(chat)).toBe(false);
  expect(install(['--only', 'agy']).exitCode).toBe(0);
  const handler = { type: 'command', command: agyGuardCommand(), timeout: 30 };
  const managed = {
    superagent: {
      PreToolUse: [{ matcher: '*', hooks: [handler] }],
      PreInvocation: [handler],
      Stop: [handler],
    },
  };
  expect(JSON.parse(readFileSync(agy, 'utf8'))).toEqual(managed);
  expect(JSON.parse(readFileSync(chat, 'utf8'))).toEqual(managed);
  const installedChat = JSON.stringify({ ...otherGroup, ...managed });
  writeFileSync(chat, installedChat);
  expect(install(['--only', 'agy']).exitCode).toBe(0);
  expect(readFileSync(chat, 'utf8')).toBe(installedChat);
  expect(install(['--only', 'agy', '--purge-v1']).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(agy, 'utf8'))).toEqual({});
  expect(JSON.parse(readFileSync(chat, 'utf8'))).toEqual(otherGroup);
  expect(snapshot(settings, codex, plugin, wrapper)).toEqual(otherClients);
  const installed = install([]);
  expect(installed.stderr.toString()).toBe('');
  expect(installed.exitCode).toBe(0);
  expect(existsSync(join(root, '.gemini/config/hooks.json'))).toBe(true);
  expect(snapshot(plugin, wrapper)).toEqual(before);
  expect(JSON.parse(readFileSync(settings, 'utf8')).userSetting).toBe('native');
  expect(install([]).stdout.toString()).toBe('hooks: no changes\n');
  expect(install(['--dry-run']).stdout.toString()).toBe('hooks: no changes\n');
});

test('INTAKE_NATIVE installer registers both native events idempotently and preserves user hooks', () => {
  for (const client of ['claude', 'codex'] as const) {
    const user = { hooks: [{ command: 'user-prompt-hook', timeout: 77 }], userField: true };
    const merged = mergeHooks({ UserPromptSubmit: [user] }, client);
    expect(merged.UserPromptSubmit).toContainEqual(user);
    for (const event of ['UserPromptSubmit', 'SessionStart'])
      expect(
        merged[event]
          .flatMap(g => g.hooks ?? [])
          .filter(h => h.command === `node '${WETAMP}/hooks/intake.cjs' ${client}`)
      ).toHaveLength(1);
    expect(mergeHooks(merged, client)).toEqual(merged);
  }
});

test('WP-1: preflight reports matching controller/worker ledger and refuses ambiguous mode', () => {
  const old = process.env.XDG_STATE_HOME,
    root = tmp();
  process.env.XDG_STATE_HOME = root;
  const file = join(root, 'superagent/install.json');
  try {
    expect(installMode()).toBe('controller');
    mkdirSync(join(root, 'superagent'));
    for (const role of ['controller', 'worker'] as const) {
      writeFileSync(file, JSON.stringify({ wetamp: WETAMP, role }));
      expect(installMode()).toBe(role);
    }
    writeFileSync(file, JSON.stringify({ wetamp: '/another/checkout', role: 'worker' }));
    expect(installMode()).toBe('controller');
    for (const raw of ['{invalid', JSON.stringify({ wetamp: WETAMP, role: 'ambiguous' })]) {
      writeFileSync(file, raw);
      expect(() => installMode()).toThrow('mode unknown');
    }
  } finally {
    if (old === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = old;
  }
});

test('A-11: merged hook groups retain user handlers, unrelated fields and all-handler settings', () => {
  const command = `node '${WETAMP}/hooks/guard.cjs' claude`;
  const hooks = {
    PreToolUse: [
      {
        matcher: 'Edit',
        userField: true,
        hooks: [{ command }, { command: 'user-edit-hook', onFailure: 'block' }],
      },
      { hooks: [{ command, timeout: 42, userSetting: true, onFailure: 'block' }] },
    ],
  };
  const merged = mergeHooks(hooks, 'claude');
  expect(merged.PreToolUse[0]).toEqual({
    matcher: 'Edit',
    userField: true,
    hooks: [{ command: 'user-edit-hook', onFailure: 'block' }],
  });
  const own = merged.PreToolUse.flatMap(g => g.hooks ?? []).filter(h => h.command === command);
  expect(own).toEqual([{ command, timeout: 42, userSetting: true }]);
  for (const event of ['PreToolUse', 'UserPromptSubmit'])
    for (const group of mergeHooks({}, 'claude')[event])
      for (const hook of group.hooks ?? []) expect(hook).not.toHaveProperty('onFailure');
  expect(mergeHooks(merged, 'claude')).toEqual(merged);
});

test('obsolete scratch SessionEnd is removed while user hooks are preserved', () => {
  const user = { hooks: [{ command: 'user-session-end', custom: true }] };
  const hooks = {
    SessionEnd: [user, { hooks: [{ command: `node '${WETAMP}/hooks/scratch.cjs' claude` }] }],
  };
  const merged = mergeHooks(hooks, 'claude');
  expect(merged.SessionEnd[0]).toEqual(user);
  const commands = merged.SessionEnd.flatMap(g => g.hooks ?? []).map(h => h.command);
  expect(commands).toEqual(['user-session-end']);
  expect(mergeHooks({}, 'claude').SessionEnd).toBeUndefined();
  expect(mergeHooks(merged, 'claude')).toEqual(merged);
  expect(mergeHooks({}, 'codex').SessionEnd).toBeUndefined();
});

test('F-12: concurrent hook installation serializes RMW, preserves other config and publishes no fixed .sa-tmp', async () => {
  const root = tmp(),
    settings = join(root, 'claude/settings.json');
  mkdirSync(join(root, 'claude'));
  writeFileSync(
    settings,
    JSON.stringify({
      userSetting: true,
      hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ command: 'user-hook' }] }] },
    })
  );
  const env = {
    ...process.env,
    ...hookFixtureEnv(root),
    XDG_CONFIG_HOME: join(root, '.config'),
    XDG_STATE_HOME: join(root, '.local/state'),
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    CODEX_HOME: join(root, 'codex'),
    SUPERAGENT_HOME: join(root, 'sa'),
  };
  const children = Array.from({ length: 4 }, () =>
    Bun.spawn([process.execPath, join(WETAMP, 'src/install-hooks.ts')], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
  );
  for (const child of children) {
    const [, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(await child.exited).toBe(0);
    expect(err).toBe('');
  }
  const config = JSON.parse(readFileSync(settings, 'utf8')) as {
    userSetting: boolean;
    hooks: { PreToolUse: { hooks: { command: string }[] }[] };
  };
  expect(config.userSetting).toBe(true);
  const commands = config.hooks.PreToolUse.flatMap(g => g.hooks.map(h => h.command));
  expect(commands.filter(c => c.includes('/guard.cjs'))).toHaveLength(1);
  expect(commands).toContain('user-hook');
  expect(readdirSync(join(root, 'claude')).sort()).toEqual(['settings.json', 'settings.json.lock']);
});

test('F-12/A-09: a corrupt state is never reset; lock release survives callback failure', () => {
  const file = join(tmp(), 'state.json');
  writeFileSync(file, '{invalid');
  expect(() => state.withState(file, () => null)).toThrow('状态文件损坏');
  expect(readFileSync(file, 'utf8')).toBe('{invalid');
  expect(() =>
    state.withLock(file, () => {
      throw new Error('write failed');
    })
  ).toThrow('write failed');
  expect(state.withLock(file, () => 'released')).toBe('released');
});

test('WP-1: direct CLI worker run reports preflight mode and never starts the engine', () => {
  const root = tmp(),
    file = join(root, 'state/superagent/install.json');
  mkdirSync(join(root, 'state/superagent'), { recursive: true });
  writeFileSync(file, JSON.stringify({ wetamp: WETAMP, role: 'worker' }));
  const p = Bun.spawnSync(
    [process.execPath, join(WETAMP, 'src/cli.ts'), 'run', join(root, 'missing-plan.json')],
    {
      env: {
        ...process.env,
        XDG_STATE_HOME: join(root, 'state'),
        SUPERAGENT_HOME: join(root, 'sa'),
        ARCHON_HOME: join(root, 'sa/archon'),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );
  expect(p.exitCode).toBe(1);
  const out = JSON.parse(p.stdout.toString()) as { phase: string; mode: string; reason: string };
  expect(out).toMatchObject({ phase: 'preflight', mode: 'worker' });
  expect(out.reason).toContain('run requires the controller');
  expect(readdirSync(join(root, 'sa'))).toEqual(['launch-failures']);
});

test('WP-1: plan parsing failures retain JSON launch-failure evidence', () => {
  const root = tmp(),
    sa = join(root, 'sa');
  mkdirSync(sa);
  const badJson = join(root, 'bad-json.json'),
    badSchema = join(root, 'bad-schema.json');
  writeFileSync(badJson, '{invalid');
  writeFileSync(badSchema, '{}');
  for (const [plan, reason] of [
    [join(root, 'missing-plan.json'), 'ENOENT'],
    [badJson, 'JSON'],
    [badSchema, 'plan invalid'],
  ] as const) {
    const p = Bun.spawnSync([process.execPath, join(WETAMP, 'src/cli.ts'), 'run', plan, '--json'], {
      env: {
        ...process.env,
        HOME: root,
        XDG_STATE_HOME: join(root, 'state'),
        SUPERAGENT_HOME: sa,
        ARCHON_HOME: join(sa, 'archon'),
        SUPERAGENT_WRITE_ROOTS: root,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(p.exitCode).toBe(1);
    const out = JSON.parse(p.stdout.toString()) as {
      run_id: string;
      ok: boolean;
      phase: string;
      mode: string;
      reason: string;
    };
    expect(out).toMatchObject({ ok: false, phase: 'preflight', mode: 'controller' });
    expect(out.reason).toContain(reason);
    expect(
      JSON.parse(readFileSync(join(sa, 'launch-failures', `${out.run_id}.json`), 'utf8'))
    ).toEqual(out);
  }
  expect(existsSync(join(sa, 'runs'))).toBe(false);
  expect(existsSync(join(sa, 'intents'))).toBe(false);
});

test(
  'F-12: even an old live-owner lock is never stolen or released by a contender',
  async () => {
    const root = tmp(),
      file = join(root, 'state.json'),
      lock = `${file}.lock`,
      ready = join(root, 'ready');
    const hook = join(WETAMP, 'hooks/hook-state.cjs');
    const owner = Bun.spawn(
      [
        'node',
        '-e',
        `const fs=require('node:fs');
    require(${JSON.stringify(hook)}).withLock(${JSON.stringify(file)}, () => {
      fs.writeFileSync(${JSON.stringify(lock)}, String(process.pid));
      fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60000);
    });`,
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(20);
      expect(existsSync(ready)).toBe(true);
      const inode = statSync(lock).ino,
        contents = readFileSync(lock, 'utf8');
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lock, oldTime, oldTime);
      expect(() =>
        state.withLock(file, () => {
          throw new Error('stolen');
        })
      ).toThrow('状态锁忙');
      expect(readFileSync(lock, 'utf8')).toBe(contents);
      expect(statSync(lock).ino).toBe(inode);
    } finally {
      owner.kill('SIGKILL');
      await owner.exited;
    }
    expect(state.withLock(file, () => 'released')).toBe('released');
  },
  testTimeout(15000)
);

// prettier-ignore
function budgetFixture(budget: Record<string, unknown>) {
  const root = tmp(), guard = join(root, 'hooks/guard.cjs'), scan = join(root, 'scan.cjs');
  cpSync(join(WETAMP, 'hooks'), join(root, 'hooks'), { recursive: true });
  symlinkSync(join(WETAMP, 'node_modules'), join(root, 'node_modules'));
  const tiers = JSON.parse(readFileSync(join(WETAMP, 'tiers.json'), 'utf8')) as { policy: Record<string, unknown> };
  writeFileSync(join(root, 'tiers.json'), JSON.stringify({ ...tiers, policy: { ...tiers.policy, worker_turn_budget: budget } }));
  writeFileSync(scan, 'exports.scanText = s => s;\n');
  const pre = (client: string, sid: string) =>
    client === 'agy'
      ? { hookEventName: 'PreToolUse', conversationId: sid, cwd: root, toolCall: { name: 'run_command', args: { CommandLine: 'echo ok' } } }
      : { hook_event_name: 'PreToolUse', session_id: sid, cwd: root, tool_name: client === 'claude' ? 'Bash' : 'exec_command', tool_input: { command: 'echo ok' } };
  const call = (client: string, payload: object, env: Record<string, string> = {}, unset = false) => {
    const argv = unset ? ['env', '-u', 'SUPERAGENT_HOME', '-u', 'ARCHON_HOME', 'node', guard, client] : ['node', guard, client];
    const p = Bun.spawnSync(argv, {
      stdin: Buffer.from(JSON.stringify(payload)),
      env: { ...process.env, HOME: root, SUPERAGENT_HOME: join(root, 'sa'), SA_SECRET_SCAN_MODULE: '', SA_PKG_SIZE: '', SA_PKG_THOROUGH: '', ...env },
      stdout: 'pipe', stderr: 'pipe',
    });
    expect(p.exitCode, p.stderr.toString()).toBe(0);
    const out = p.stdout.toString().trim();
    return out ? (JSON.parse(out) as Record<string, any>) : null;
  };
  return { root, scan, pre, call };
}

// prettier-ignore
test('worker turn budget: claude/codex soft warn keeps redact rewrite, hard stop denies, and hooks reset', () => {
  const { root, scan, pre, call } = budgetFixture({ warn: 2, max: 3 }), prefix = '. ~/.wetamp/jail/sa-redact.sh;';
  for (const [client, resetEvent] of [['claude', 'SessionStart'], ['codex', 'UserPromptSubmit']] as const) {
    const env = { SUPERAGENT_ROLE: 'general', SA_JOB_ID: `job-${client}`, SA_SECRET_SCAN_MODULE: scan };
    const p = pre(client, `s-${client}`), c1 = call(client, p, env), c2 = call(client, p, env);
    expect(c1?.hookSpecificOutput?.updatedInput?.command).toStartWith(prefix);
    expect(c1?.systemMessage).toBeUndefined();
    expect(c2?.hookSpecificOutput?.updatedInput?.command).toStartWith(prefix);
    expect(c2?.systemMessage).toContain('SUPERAGENT 轮次收敛提醒（2/3）');
    if (client === 'codex') expect(c2?.hookSpecificOutput?.permissionDecision).toBe('allow');
    expect(call(client, p, env)?.systemMessage).toContain('SUPERAGENT 轮次收敛提醒（3/3）');
    const c4 = call(client, p, env);
    expect(c4?.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(c4?.hookSpecificOutput?.permissionDecisionReason).toMatch(/G-W[\s\S]*budget_exhausted/);
    expect(client === 'claude' ? c4?.superagentPermissionCategory : c4?.systemMessage).toBe(client === 'claude' ? 'budget' : 'superagent.permission.budget');
    expect(call(client, p, { ...env, ARCHON_PROVIDER_OUTCOME: join(root, `out-${client}.json`) })?.systemMessage).toBeUndefined();
    expect(call(client, { hook_event_name: resetEvent, session_id: `s-${client}`, cwd: root, prompt: 'resume' }, env)).toBeNull();
    expect(call(client, p, env)?.systemMessage).toBeUndefined();
  }
});

// prettier-ignore
test('worker turn budget: agy warns once, retry keeps overwrite, finish exempts, and PreInvocation resets', () => {
  const { root, scan, pre, call } = budgetFixture({ warn: 2, max: 3 });
  const env = { SUPERAGENT_ROLE: 'general', SA_JOB_ID: 'job-agy', SA_SECRET_SCAN_MODULE: scan };
  const cmd = pre('agy', 'conv-agy'), allow = { decision: 'allow', overwrite: { CommandLine: '. ~/.wetamp/jail/sa-redact.sh; echo ok' } };
  expect(call('agy', cmd, env)).toEqual(allow);
  expect(call('agy', cmd, env)).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/SUPERAGENT 通知（非错误）[\s\S]*轮次收敛提醒（2\/3）/) });
  expect(call('agy', cmd, env)).toEqual(allow);
  expect(call('agy', cmd, env)).toEqual(allow);
  expect(call('agy', cmd, env)).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/G-W[\s\S]*budget_exhausted/) });
  expect(call('agy', { ...cmd, toolCall: { name: 'finish', args: {} } }, env)).toEqual({ decision: 'allow' });
  expect(call('agy', { hookEventName: 'PreInvocation', conversationId: 'conv-agy', cwd: root }, env)).toEqual({});
  expect(call('agy', cmd, env)).toEqual(allow);
  expect(call('agy', cmd, env)?.reason).toContain('SUPERAGENT 轮次收敛提醒（2/3）');
});

// prettier-ignore
test('worker turn budget: non-general roles unaffected and unset/empty/unwritable env fails open', () => {
  const { root, pre, call } = budgetFixture({ warn: 1, max: 1 }), notDir = join(root, 'not-a-dir');
  writeFileSync(notDir, 'x');
  for (const role of ['', 'reviewer', 'strategist']) {
    const env = { SUPERAGENT_ROLE: role, SA_JOB_ID: `r-${role || 'cmd'}` };
    for (let i = 0; i < 3; i++)
      for (const client of ['claude', 'codex', 'agy'])
        expect(call(client, pre(client, `s-${role}`), env)).toEqual(client === 'agy' ? { decision: 'allow' } : null);
  }
  const gen = { SUPERAGENT_ROLE: 'general', SA_JOB_ID: '' };
  for (const [label, extra, unset, failOpen] of [
    ['unset-ok', { HOME: join(root, 'h1') }, true, false],
    ['unset-unwritable', { HOME: notDir }, true, true],
    ['empty-no-id', { SUPERAGENT_HOME: '', ARCHON_HOME: '', HOME: notDir }, false, true],
  ] as const) {
    for (let i = 0; i < (failOpen ? 2 : 1); i++)
      for (const client of ['claude', 'codex', 'agy']) {
        const res = call(client, pre(client, label === 'empty-no-id' ? '' : `${label}-${client}`), { ...gen, ...extra }, unset);
        if (failOpen) expect(res).toEqual(client === 'agy' ? { decision: 'allow' } : null);
        else expect(client === 'agy' ? res?.reason : res?.systemMessage).toContain('SUPERAGENT 轮次收敛提醒（1/1）');
      }
  }
  const off = budgetFixture({ warn: 0, max: 0 });
  for (let i = 0; i < 3; i++)
    expect(off.call('claude', off.pre('claude', 'off'), { SUPERAGENT_ROLE: 'general', SA_JOB_ID: 'off' })).toBeNull();
});

// prettier-ignore
const deniedReason = (client: string, res: Record<string, any> | null) =>
  client === 'agy' ? (res?.decision === 'deny' ? res.reason : undefined) : res?.hookSpecificOutput?.permissionDecision === 'deny' ? res.hookSpecificOutput.permissionDecisionReason : undefined;
// prettier-ignore
const shellCall = (root: string, client: string, sid: string, command: string, codexTool = 'exec_command') =>
  client === 'agy'
    ? { hookEventName: 'PreToolUse', conversationId: sid, cwd: root, toolCall: { name: 'run_command', args: { CommandLine: command } } }
    : { hook_event_name: 'PreToolUse', session_id: sid, cwd: root, tool_name: client === 'claude' ? 'Bash' : codexTool, tool_input: { command } };

test('worker turn budget: only wrap-up shells get twelve extra calls, delivery stays open', () => {
  const { root, call } = budgetFixture({ warn: 1, max: 1 });
  const env = { SUPERAGENT_ROLE: 'general', SA_JOB_ID: 'landing' };
  const shell = (command: string) => call('codex', shellCall(root, 'codex', 'land', command), env);
  const deliver = (tool_name: string) =>
    call(
      'codex',
      { hook_event_name: 'PreToolUse', session_id: 'land', cwd: root, tool_name, tool_input: {} },
      env
    );
  expect(shell('echo ok')?.systemMessage).toContain('1/1');
  expect(deliver('StructuredOutput')).toBeNull();
  for (const cmd of [
    'bun test',
    'git status; echo no',
    'git diff | cat',
    'git status &',
    'git add $(pwd)',
  ])
    expect(deniedReason('codex', shell(cmd))).toContain('budget_exhausted');
  expect(shell('cd wetamp; git add guard.cjs; git commit -m "wrap"')?.systemMessage).toContain(
    '2/13'
  );
  expect(shell("INPUTS_KIND=warmAccept bun '/tmp/sa-check.ts'")?.systemMessage).toContain('3/13');
  for (let i = 4; i <= 13; i++) expect(shell('git status')?.systemMessage).toContain(`${i}/13`);
  expect(deniedReason('codex', shell('git status'))).toContain('budget_exhausted');
  expect(deliver('structured_output')).toBeNull();
});

// prettier-ignore
test('worker turn budget: by_size S/M/L tiers, SA_PKG_THOROUGH=1 fallback, and unset SUPERAGENT_HOME', () => {
  const { root, call } = budgetFixture({
    warn: 3, max: 4,
    by_size: { S: { warn: 1, max: 2 }, M: { warn: 2, max: 3 }, L: { warn: 3, max: 4 } },
  });
  for (const [client, sid, extra, unset, warn, max] of [
    ['claude', 'sz-s', { SA_PKG_SIZE: 'S' }, false, 1, 2],
    ['codex', 'sz-m', { SA_PKG_SIZE: 'M' }, false, 2, 3],
    ['claude', 'sz-l', { SA_PKG_SIZE: 'L' }, false, 3, 4],
    ['claude', 'sz-thorough', { SA_PKG_SIZE: 'S', SA_PKG_THOROUGH: '1' }, false, 3, 4],
    ['codex', 'sz-unset', { HOME: join(root, 'h-unset') }, true, 3, 4],
  ] as const) {
    const env = { SUPERAGENT_ROLE: 'general', SA_JOB_ID: sid, ...extra };
    for (let i = 1; i <= max; i++) {
      const res = call(client, shellCall(root, client, sid, `echo step-${i}`), env, unset);
      if (i < warn) expect(res).toBeNull();
      else expect(res?.systemMessage).toContain(`轮次收敛提醒（${i}/${max}）`);
    }
    expect(deniedReason(client, call(client, shellCall(root, client, sid, `echo step-${max + 1}`), env, unset))).toContain(`已达上限（${max} 次）`);
  }
  const agyEnv = { SUPERAGENT_ROLE: 'general', SA_JOB_ID: 'sz-agy', SA_PKG_SIZE: 'S', HOME: join(root, 'h-agy') };
  expect(call('agy', shellCall(root, 'agy', 'sz-agy', 'echo 1'), agyEnv, true)?.reason).toContain('轮次收敛提醒（1/2）');
  expect(call('agy', shellCall(root, 'agy', 'sz-agy', 'echo 1'), agyEnv, true)).toEqual({ decision: 'allow' });
  expect(call('agy', shellCall(root, 'agy', 'sz-agy', 'echo 2'), agyEnv, true)).toEqual({ decision: 'allow' });
  expect(deniedReason('agy', call('agy', shellCall(root, 'agy', 'sz-agy', 'echo 3'), agyEnv, true))).toContain('已达上限（2 次）');
  expect(call('agy', { hookEventName: 'PreToolUse', conversationId: 'sz-agy', cwd: root, toolCall: { name: 'finish', args: {} } }, agyEnv, true)).toEqual({ decision: 'allow' });
});

// prettier-ignore
test('stuck detector: 4x repeat and 6-step A-B oscillation deny once across clients and reset on hooks', () => {
  const { root, call } = budgetFixture({ warn: 30, max: 40 }), prefix = '. ~/.wetamp/jail/sa-redact.sh;';
  for (const [client, resetPayload] of [
    ['claude', { hook_event_name: 'SessionStart', session_id: 'stk-claude', cwd: root }],
    ['codex', { hook_event_name: 'UserPromptSubmit', session_id: 'stk-codex', cwd: root, prompt: 'go' }],
    ['agy', { hookEventName: 'PreInvocation', conversationId: 'stk-agy', cwd: root }],
  ] as const) {
    const sid = `stk-${client}`, env = { SUPERAGENT_ROLE: 'general', SA_JOB_ID: sid };
    const run = (c: string) => call(client, shellCall(root, client, sid, c, 'shell_command'), env);
    for (const c of ['bun test', `${prefix}  bun   test`, ' bun  test ']) expect(deniedReason(client, run(c))).toBeUndefined();
    const hit = run(`${prefix} bun test`);
    expect(deniedReason(client, hit)).toContain('G-S 检测到连续重复执行相同命令打转无新进展');
    if (client !== 'agy')
      expect(client === 'claude' ? hit?.superagentPermissionCategory : hit?.systemMessage).toBe(client === 'claude' ? 'stuck' : 'superagent.permission.stuck');
    expect(deniedReason(client, run('bun test'))).toBeUndefined();
    for (const c of ['cmd-a', 'cmd-b', 'cmd-a', 'cmd-b', 'cmd-a']) expect(deniedReason(client, run(c))).toBeUndefined();
    expect(deniedReason(client, run('cmd-b'))).toContain('G-S 检测到连续重复执行相同命令打转无新进展');
    expect(deniedReason(client, run('cmd-b'))).toBeUndefined();
    expect(deniedReason(client, run('cmd-a'))).toBeUndefined();
    call(client, resetPayload, env);
    for (let i = 0; i < 3; i++) expect(deniedReason(client, run('bun test'))).toBeUndefined();
    expect(deniedReason(client, run('bun test'))).toContain('G-S 检测到连续重复执行相同命令打转无新进展');
  }
  for (const role of ['', 'reviewer'])
    for (let i = 0; i < 5; i++)
      expect(deniedReason('claude', call('claude', shellCall(root, 'claude', `r-${role}`, 'bun test'), { SUPERAGENT_ROLE: role, SA_JOB_ID: `stk-${role || 'cmd'}` }))).toBeUndefined();
});

// prettier-ignore
test('stuck detector: 5 consecutive blind edits deny once, shell resets counter, and agy finish stays exempt', () => {
  const { root, call } = budgetFixture({ warn: 30, max: 40 }), target = join(root, 'target.ts');
  writeFileSync(target, 'v0\n');
  const patch = '*** Begin Patch\n*** Update File: target.ts\n@@\n-v0\n+v1\n*** End Patch';
  const edit = (client: string, sid: string) =>
    client === 'agy'
      ? { hookEventName: 'PreToolUse', conversationId: sid, cwd: root, toolCall: { name: 'edit_file', args: { Path: target, Target: 'v0', Replacement: 'v1' } } }
      : client === 'claude'
        ? { hook_event_name: 'PreToolUse', session_id: sid, cwd: root, tool_name: 'Edit', tool_input: { file_path: target, old_string: 'v0', new_string: 'v1' } }
        : { hook_event_name: 'PreToolUse', session_id: sid, cwd: root, tool_name: 'apply_patch', tool_input: { input: patch } };
  for (const client of ['claude', 'codex', 'agy'] as const) {
    const sid = `edit-${client}`, env = { SUPERAGENT_ROLE: 'general', SA_JOB_ID: sid };
    for (let i = 0; i < 4; i++) expect(deniedReason(client, call(client, edit(client, sid), env))).toBeUndefined();
    const read = client === 'agy'
      ? { hookEventName: 'PreToolUse', conversationId: sid, cwd: root, toolCall: { name: 'read_file', args: { Path: target } } }
      : { hook_event_name: 'PreToolUse', session_id: sid, cwd: root, tool_name: 'Read', tool_input: { file_path: target } };
    expect(deniedReason(client, call(client, read, env))).toBeUndefined();
    expect(deniedReason(client, call(client, edit(client, sid), env))).toContain('G-S 已连续修改同一文件 5 次未运行任何验证命令');
    expect(deniedReason(client, call(client, edit(client, sid), env))).toBeUndefined();
    if (client === 'agy')
      expect(call('agy', { hookEventName: 'PreToolUse', conversationId: sid, cwd: root, toolCall: { name: 'finish', args: {} } }, env)).toEqual({ decision: 'allow' });
    const sid2 = `edit-reset-${client}`, env2 = { SUPERAGENT_ROLE: 'general', SA_JOB_ID: sid2 };
    for (let i = 0; i < 4; i++) expect(deniedReason(client, call(client, edit(client, sid2), env2))).toBeUndefined();
    expect(deniedReason(client, call(client, shellCall(root, client, sid2, 'bun test'), env2))).toBeUndefined();
    for (let i = 0; i < 4; i++) expect(deniedReason(client, call(client, edit(client, sid2), env2))).toBeUndefined();
  }
});

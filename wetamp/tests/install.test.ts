import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { fixtureTiers, fixtureTiersEnv, hookFixtureEnv, stableInstall } from './helpers';
import {
  assertAuthorNotReviewer,
  loadTiers,
  mergeConfig,
  providerOf,
  renderAliases,
  snapshotPolicy,
} from '../src/config';

const trackTempRoot = trackTempRoots();
const tmp = (): string => trackTempRoot(mkdtempSync(join(tmpdir(), 'sa-test-')));
const secretSyncArguments = `<key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>exec "$HOME/.local/bin/superagent" secret sync --prune</string>
  </array>`;

function runInstall(
  home: string,
  launchd = join(home, 'LaunchAgents'),
  archonHome = join(home, 'archon'),
  path = process.env.PATH,
  env: Record<string, string> = {},
  expectedExit = 0
): string {
  const p = Bun.spawnSync([join(import.meta.dir, '..', 'scripts', 'install.sh')], {
    env: {
      ...process.env,
      ...fixtureTiersEnv(),
      ...hookFixtureEnv(home),
      SUPERAGENT_HOME: home,
      ARCHON_HOME: archonHome,
      SA_LAUNCHD_DIR: launchd,
      SA_SKIP_LAUNCHD_RELOAD: '1',
      SA_SKIP_DOCTOR: '1',
      XDG_STATE_HOME: join(home, 'state'),
      PATH: path,
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(p.exitCode, p.stderr.toString()).toBe(expectedExit);
  return p.stdout.toString() + p.stderr.toString();
}

describe('install.sh', () => {
  test('refuses to install from an engine snapshot', () => {
    const home = tmp(),
      snapshot = join(home, 'engine', 'a'.repeat(40), 'wetamp'),
      launchd = join(home, 'LaunchAgents');
    mkdirSync(join(snapshot, 'scripts'), { recursive: true });
    cpSync(
      join(import.meta.dir, '..', 'scripts', 'install.sh'),
      join(snapshot, 'scripts', 'install.sh')
    );
    const p = Bun.spawnSync([join(snapshot, 'scripts', 'install.sh')], {
      env: {
        ...process.env,
        SUPERAGENT_HOME: home,
        SA_LAUNCHD_DIR: launchd,
        SA_SKIP_LAUNCHD_RELOAD: '1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(p.exitCode).toBe(64);
    expect(p.stderr.toString()).toContain('请从主检出运行 wetamp/scripts/install.sh');
    expect(existsSync(launchd)).toBe(false);
  });

  test('idempotent: second run changes nothing and keeps unrelated keys', () => {
    const home = tmp();
    mkdirSync(join(home, 'archon'), { recursive: true });
    writeFileSync(join(home, 'archon', '.env'), 'FOO=bar');
    writeFileSync(
      join(home, 'archon', 'config.yaml'),
      'defaultAssistant: claude\naliases:\n  "@mine": { provider: claude, model: opus }\nconcurrency:\n  maxConversations: 4\n'
    );
    expect(runInstall(home)).toContain('config.yaml');
    const env1 = readFileSync(join(home, 'archon', '.env'), 'utf8');
    const cfg1 = readFileSync(join(home, 'archon', 'config.yaml'), 'utf8');
    expect(env1).toBe('FOO=bar\nARCHON_TELEMETRY_DISABLED=1\nDO_NOT_TRACK=1\n');
    const cfg = Bun.YAML.parse(cfg1) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(cfg.defaultAssistant).toBe('claude');
    expect(cfg.aliases['@mine'].model).toBe('opus');
    expect(cfg.aliases['@sa-coder'].provider).toBe('codex');
    expect(cfg.concurrency).toEqual({ maxConversations: 4 });
    expect(cfg.workflows.autoResumeOnQuotaReset).toBe(true);
    expect(cfg.assistants.codex.codexBinaryPath).toBe(
      join(import.meta.dir, '..', 'bin', 'codex-worker')
    );
    const backups = readdirSync(join(home, 'archon')).filter(f => f.startsWith('config.yaml.bak-'));
    expect(backups.length).toBe(1);

    expect(runInstall(home)).toContain('install: mode=controller');
    expect(readFileSync(join(home, 'archon', '.env'), 'utf8')).toBe(env1);
    expect(readFileSync(join(home, 'archon', 'config.yaml'), 'utf8')).toBe(cfg1);
    expect(
      readdirSync(join(home, 'archon')).filter(f => f.startsWith('config.yaml.bak-')).length
    ).toBe(1);
    for (const d of ['gen', 'runs']) expect(readdirSync(home)).toContain(d);
  });

  test('Codex worker follows the current engine after its first snapshot is retired', () => {
    const home = tmp(),
      engine = join(home, 'engine'),
      current = join(engine, 'current');
    for (const version of ['first', 'second']) {
      const worker = join(engine, version, 'wetamp/bin/codex-worker');
      mkdirSync(dirname(worker), { recursive: true });
      writeFileSync(worker, version, { mode: 0o755 });
    }
    symlinkSync('first', current);
    runInstall(home);
    const config = Bun.YAML.parse(readFileSync(join(home, 'archon/config.yaml'), 'utf8')) as {
      assistants: { codex: { codexBinaryPath: string } };
    };
    const path = config.assistants.codex.codexBinaryPath;
    expect(path).toBe(join(current, 'wetamp/bin/codex-worker'));
    expect(readFileSync(path, 'utf8')).toBe('first');
    rmSync(current);
    symlinkSync('second', current);
    rmSync(join(engine, 'first'), { recursive: true });
    expect(readFileSync(path, 'utf8')).toBe('second');
  });

  test('jail policy renders QuickLook and trust rules, and skips unavailable cache', () => {
    const home = tmp(),
      bin = join(home, 'bin'),
      cache = join(home, 'cache'),
      getconf = join(bin, 'getconf');
    for (const dir of [bin, cache]) mkdirSync(dir);
    writeFileSync(getconf, '#!/bin/sh\nprintf \'%s\\n\' "$SA_TEST_CACHE"\n', { mode: 0o755 });
    runInstall(home, undefined, undefined, `${bin}:${process.env.PATH}`, { SA_TEST_CACHE: cache });
    const policy = readFileSync(join(home, '.wetamp/jail/ai-deny.sb'), 'utf8'),
      root = realpathSync(home);
    expect(policy).toContain(`(subpath "${root}/cache/com.apple.quicklook.ThumbnailsAgent")`);
    expect(policy).toContain(`(deny file-write* (subpath "${root}/.vault-bridge/trust"))`);

    const missing = tmp();
    writeFileSync(getconf, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const output = runInstall(missing, undefined, undefined, `${bin}:${process.env.PATH}`);
    expect(output).toContain('跳过 QuickLook 缓存 jail 规则');
    expect(readFileSync(join(missing, '.wetamp/jail/ai-deny.sb'), 'utf8')).not.toContain(
      'ThumbnailsAgent'
    );
  });

  test('launchd plist: rendered with escaped paths, left alone when identical, backed up when different', () => {
    const home = join(tmp(), 'a&b');
    const la = join(home, 'Library', 'LaunchAgents');
    const plist = join(la, 'com.wetamp.superagent.supervise-tick.plist');
    const bunDir = dirname(Bun.which('bun') ?? ''),
      nodeDir = dirname(Bun.which('node') ?? ''),
      gitleaksDir = dirname(Bun.which('gitleaks') ?? ''),
      callerPath = `${bunDir}:${nodeDir}:${gitleaksDir}:${home}/.nvm/versions/node/v24.22.1/bin:${home}/.codex/tmp/session:/usr/bin:/bin`;
    mkdirSync(join(home, '.nvm/current/bin'), { recursive: true });
    runInstall(home, la, undefined, callerPath);
    const xml = readFileSync(plist, 'utf8');
    const secretPlist = join(la, 'com.wetamp.superagent.secret-sync.plist');
    const secretXml = readFileSync(secretPlist, 'utf8'),
      secretMtime = statSync(secretPlist).mtimeMs;
    expect(secretXml).toContain('<key>RunAtLoad</key><true/>');
    expect(secretXml).toContain('<integer>1800</integer>');
    expect(secretXml).toContain(secretSyncArguments);
    for (const s of [
      '<integer>60</integer>',
      '<string>Interactive</string>',
      `<string>${home.replace('&', '&amp;')}</string>`,
      `<string>${home.replace('&', '&amp;')}/supervise-tick.log</string>`,
      `<string>${dirname(Bun.which('bun') ?? '')}:`,
      '/wetamp/bin/superagent-shim</string>',
    ])
      expect(xml).toContain(s);
    expect(xml).not.toContain('__');
    expect(xml).toContain(`${home.replace('&', '&amp;')}/.nvm/current/bin`);
    expect(xml).not.toContain('.nvm/versions/');
    expect(xml).not.toContain('.codex/tmp/');
    expect(runInstall(home, la, undefined, callerPath)).toContain('install: mode=controller');
    expect(statSync(secretPlist).mtimeMs).toBe(secretMtime);
    writeFileSync(plist, 'stale');
    const staleSecretXml = secretXml.replace(
      secretSyncArguments,
      `<key>ProgramArguments</key>
  <array>
    <string>${join(import.meta.dir, '../bin/superagent')}</string>
    <string>secret</string>
    <string>sync</string>
    <string>--prune</string>
  </array>`
    );
    writeFileSync(secretPlist, staleSecretXml);
    runInstall(home, la, undefined, callerPath);
    expect(readFileSync(plist, 'utf8')).toBe(xml);
    expect(readFileSync(secretPlist, 'utf8')).toBe(secretXml);
    const baks = readdirSync(la).filter(f => f.includes('.plist.bak-'));
    expect(baks.sort().map(f => readFileSync(join(la, f), 'utf8'))).toEqual([
      staleSecretXml,
      'stale',
    ]);
  });

  test('launchd reload refuses a plist outside the system user directory', () => {
    const home = tmp(),
      bin = join(home, 'bin'),
      log = join(home, 'launchctl.log');
    mkdirSync(bin);
    writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\necho called >> "$SA_LAUNCHCTL_LOG"\n', {
      mode: 0o755,
    });
    const out = runInstall(
      home,
      undefined,
      undefined,
      `${bin}:${process.env.PATH}`,
      { SA_SKIP_LAUNCHD_RELOAD: '', SA_LAUNCHCTL_LOG: log },
      1
    );
    expect(out).toContain('launchd mutation refused');
    expect(existsSync(log)).toBe(false);
  });

  test('launchd plist: ARCHON_HOME is rendered only when set explicitly at install', () => {
    const home = tmp();
    const plist = (la: string): string =>
      readFileSync(join(la, 'com.wetamp.superagent.supervise-tick.plist'), 'utf8');
    runInstall(home, join(home, 'LA1'), join(home, 'custom-archon'));
    expect(plist(join(home, 'LA1'))).toContain(
      `<key>ARCHON_HOME</key>\n    <string>${join(home, 'custom-archon')}</string>`
    );
    runInstall(home, join(home, 'LA2'), ''); // 空值 = 未设置（子进程里删键会被 .env 补回）
    expect(plist(join(home, 'LA2'))).not.toContain('ARCHON_HOME');
    expect(plist(join(home, 'LA2'))).not.toContain('__');
  });
});

describe('aliases', () => {
  test('rendered from tiers.json with cross-vendor alt and per-console reviewer', () => {
    const a = renderAliases(fixtureTiers());
    expect(a['@sa-coder']).toEqual({ provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
    expect(a['@sa-reviewer']).toEqual({ provider: 'codex', model: 'gpt-6-astra', effort: 'high' });
    expect(a['@sa-reviewer-alt'].provider).toBe('claude');
    expect(a['@sa-reviewer-codex'].provider).toBe('claude');
    expect(a['@sa-reviewer-alt-codex'].provider).toBe('codex');
  });

  test('same-vendor reviewer pool falls back to another model', () => {
    const t = fixtureTiers();
    t.routing.reviewer.by_console.claude = ['claude-opus-5', 'claude-opus-5-5'];
    const a = renderAliases(t);
    expect(a['@sa-reviewer'].model).toBe('claude-opus-5');
    expect(a['@sa-reviewer-alt'].model).toBe('claude-opus-5-5');
  });

  test('author == reviewer is rejected', () => {
    const a = renderAliases(fixtureTiers());
    expect(() => assertAuthorNotReviewer({ ...a, '@sa-reviewer': a['@sa-coder'] })).toThrow(
      'equals @sa-coder'
    );
    const t = fixtureTiers();
    t.routing.reviewer.by_console.claude = [t.routing.coder.models[0]];
    expect(() => mergeConfig(null, t)).toThrow('no reviewer differs');
  });

  test('unknown vendor fails instead of guessing', () => {
    expect(providerOf('claude-opus-5')).toBe('claude');
    expect(() => providerOf('llama-4')).toThrow('unknown vendor');
  });
});

describe('install.sh --hooks / --purge-v1 / --remote-hooks', () => {
  const WETAMP = join(import.meta.dir, '..');
  const V1 = (h: string, f: string): string =>
    `node '${join(h, 'work/github/superagent/hooks', f)}'`;
  const V2 = (f: string): string => `node '${join(WETAMP, 'hooks', f)}'`;
  function sandbox(
    home = tmp(),
    scratch = tmpdir()
  ): { home: string; sh: (...args: string[]) => { code: number; out: string } } {
    mkdirSync(join(home, '.gemini'), { recursive: true });
    mkdirSync(join(home, '.grok'), { recursive: true });
    const sh = (...args: string[]): { code: number; out: string } => {
      const p = Bun.spawnSync(['bash', join(WETAMP, 'scripts', 'install.sh'), ...args], {
        env: {
          ...process.env,
          ...hookFixtureEnv(home),
          TMPDIR: scratch,
          SUPERAGENT_HOME: join(home, '.superagent'),
          CLAUDE_CONFIG_DIR: '',
          CODEX_HOME: '',
          GROK_HOME: '',
          XDG_CONFIG_HOME: '',
          XDG_STATE_HOME: '',
          SA_LAUNCHD_DIR: join(home, 'LaunchAgents'),
          SA_SKIP_LAUNCHD_RELOAD: '1',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
    };
    return { home, sh };
  }

  test('--hooks installs into a fixture HOME under the account TMPDIR', () => {
    const account = Bun.spawnSync(['node', '-p', 'require("node:os").userInfo().homedir']);
    expect(account.exitCode).toBe(0);
    const scratch = trackTempRoot(
      mkdtempSync(join(account.stdout.toString().trimEnd(), 'sa-test-install-'))
    );
    const { home, sh } = sandbox(join(scratch, 'home'), scratch);
    const chat = join(
      hookFixtureEnv(home).ORCA_USER_DATA_PATH,
      'antigravity-chat/config/hooks.json'
    );
    mkdirSync(dirname(chat), { recursive: true });
    const result = sh('--hooks');
    expect(result.code, result.out).toBe(0);
    expect(existsSync(join(home, '.config/opencode/plugins/git-guardrail.js'))).toBe(false);
    expect(existsSync(join(home, '.wetamp/bin/git-guardrail.sh'))).toBe(false);
    expect(existsSync(chat)).toBe(true);
    expect(sh('--hooks').out).toContain('already trusted');
  });
  const cmds = (file: string): string[][] =>
    Object.entries(
      (
        JSON.parse(readFileSync(file, 'utf8')) as {
          hooks: Record<string, { hooks: { command: string }[] }[]>;
        }
      ).hooks
    ).map(([e, gs]) => [e, ...gs.flatMap(g => g.hooks.map(h => h.command))]);

  test('agy 合并空文件和旧配置，备份原文，重装及清除可重入', () => {
    const handler = { type: 'command', command: `${V2('guard.cjs')} agy`, timeout: 30 };
    const superagent = {
      PreToolUse: [{ matcher: '*', hooks: [handler] }],
      PreInvocation: [handler],
      Stop: [handler],
    };
    const user = { custom: { enabled: false, Stop: [{ command: 'mine' }] }, extra: null };
    for (const initial of [
      '',
      JSON.stringify(user),
      JSON.stringify({ ...user, superagent: { enabled: false, PreInvocation: [] } }),
    ]) {
      const { home, sh } = sandbox();
      const file = join(home, '.gemini/config/hooks.json');
      const backups = join(home, '.superagent/backups');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, initial);
      expect(sh('--hooks', '--dry-run').out).toContain(`+++ ${file}`);
      expect(readFileSync(file, 'utf8')).toBe(initial);
      expect(existsSync(join(dirname(file), 'hooks.json.lock'))).toBe(false);
      expect(existsSync(backups)).toBe(false);
      expect(sh('--hooks').code).toBe(0);
      const once = readFileSync(file, 'utf8');
      expect(JSON.parse(once)).toEqual({ ...(initial ? user : {}), superagent });
      const [stamp] = readdirSync(backups);
      expect(readFileSync(join(backups, stamp, 'agy/hooks.json'), 'utf8')).toBe(initial);
      expect(sh('--hooks').code).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe(once);
      expect(sh('--purge-v1', '--dry-run').out).toContain(`+++ ${file}`);
      expect(readFileSync(file, 'utf8')).toBe(once);
      expect(sh('--purge-v1').code).toBe(0);
      const purged = readFileSync(file, 'utf8');
      expect(JSON.parse(purged)).toEqual(initial ? user : {});
      expect(sh('--purge-v1').code).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe(purged);
    }
  });

  test('Claude iCloud deny merges idempotently and preserves existing permissions', () => {
    const { home, sh } = sandbox();
    const file = join(home, '.claude/settings.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({ permissions: { deny: ['Read(./secret)'], allow: ['Bash(echo *)'] } })
    );
    const installed = sh('--hooks');
    expect(installed.code, installed.out).toBe(0);
    const first = readFileSync(file, 'utf8');
    const { permissions } = JSON.parse(first);
    expect(permissions.allow).toEqual(['Bash(echo *)']);
    expect(permissions.deny).toContain('Read(./secret)');
    for (const tool of ['Read', 'Edit'])
      for (const path of [
        '~/Library/Mobile Documents',
        '~/Library/CloudStorage/[iI][cC][lL][oO][uU][dD]*',
        '~/**/_private',
      ])
        for (const suffix of ['', '/**'])
          expect(permissions.deny).toContain(`${tool}(${path}${suffix})`);
    expect(permissions.deny).toHaveLength(13);
    expect(sh('--hooks').code).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(first);
  });
  test('G1: --hooks publishes controller ledger after trust; dry-run preserves bytes and repeat is idempotent', () => {
    const { home, sh } = sandbox();
    const ledger = join(home, '.local/state/superagent/install.json');
    mkdirSync(dirname(ledger), { recursive: true });
    const original = JSON.stringify({ installer: 'superagent_v2', role: 'worker', custom: true });
    writeFileSync(ledger, original);
    expect(sh('--hooks', '--dry-run').code).toBe(0);
    expect(readFileSync(ledger, 'utf8')).toBe(original);
    expect(sh('--hooks').code).toBe(0);
    expect(JSON.parse(readFileSync(ledger, 'utf8'))).toMatchObject({
      role: 'controller',
      mode: 'controller',
      wetamp: WETAMP,
      custom: true,
    });
    const installed = readFileSync(ledger, 'utf8');
    expect(sh('--hooks').code).toBe(0);
    expect(readFileSync(ledger, 'utf8')).toBe(installed);
    expect(sh('--hooks', '--dry-run').code).toBe(0);
    expect(readFileSync(ledger, 'utf8')).toBe(installed);
  });

  test('--hooks rewrites V1 paths, fills missing events, dedupes, keeps other hooks; --dry-run writes nothing', () => {
    const { home, sh } = sandbox();
    const settings = join(home, '.claude', 'settings.json');
    mkdirSync(dirname(settings), { recursive: true });
    const g = (c: string, onFailure?: 'block'): unknown => ({
      hooks: [{ type: 'command', command: c, timeout: 30, onFailure }],
    });
    const before =
      JSON.stringify(
        {
          model: 'x',
          hooks: {
            PreToolUse: [
              g('rtk hook claude'),
              g(`${V1(home, 'guard.cjs')} claude`, 'block'),
              g(`${V2('guard.cjs')} claude`, 'block'),
            ],
            Stop: [g(`${V1(home, 'guard.cjs')} claude`)],
          },
        },
        null,
        2
      ) + '\n';
    writeFileSync(settings, before);
    const dry = sh('--hooks', '--dry-run');
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(`+++ ${settings}`);
    expect(readFileSync(settings, 'utf8')).toBe(before);
    expect(sh('--hooks').code).toBe(0);
    expect(readFileSync(settings, 'utf8')).not.toContain('"onFailure"');
    const after = cmds(settings);
    expect(after.find(([e]) => e === 'PreToolUse')).toEqual([
      'PreToolUse',
      'rtk hook claude',
      `${V2('guard.cjs')} claude`,
      V2('context-advisory.cjs'),
    ]);
    expect(after.map(([e]) => e)).toEqual([
      'PreToolUse',
      'Stop',
      'SessionStart',
      'UserPromptSubmit',
      'PostToolUse',
      'SubagentStop',
    ]);
    expect(JSON.stringify(after)).not.toContain('/work/github/superagent/');
    expect(readdirSync(join(home, '.superagent', 'backups'))[0]).toMatch(/^hooks-\d{8}T\d{6}Z$/);
    expect(sh('--hooks').out.trim()).toMatch(
      /^hooks: no changes\ncodex trust: \d+ entries already trusted\ninstall: mode=controller$/
    );
  });

  test('A-11: --hooks collapses overlapping managed matcher/all handlers and prunes legacy git-guardrail.sh', () => {
    const { home, sh } = sandbox();
    const settings = join(home, '.claude', 'settings.json');
    const codexHooks = join(home, '.codex', 'hooks.json');
    mkdirSync(dirname(settings), { recursive: true });
    mkdirSync(dirname(codexHooks), { recursive: true });
    const g = (c: string, matcher?: string): unknown => ({
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: 'command', command: c, timeout: 30 }],
    });
    const guard = `${V1(home, 'guard.cjs')} claude`;
    const userHook = 'echo user-hook';
    writeFileSync(
      settings,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            g(guard, 'Edit'),
            g(guard, 'Bash'),
            g('bash /Users/yong/.wetamp/bin/git-guardrail.sh', 'Bash'),
            {
              matcher: 'Bash',
              hooks: [
                {
                  type: 'command',
                  command: `bash '${join(WETAMP, 'hooks/git-guardrail.sh')}'`,
                  timeout: 10,
                },
                { type: 'command', command: userHook, timeout: 10 },
              ],
            },
            g(`${V1(home, 'context-advisory.cjs')} claude`),
            g(V1(home, 'context-advisory.cjs')),
          ],
          UserPromptSubmit: [g(`${V1(home, 'context-advisory.cjs')} claude`)],
        },
      })
    );
    writeFileSync(
      codexHooks,
      JSON.stringify({
        hooks: {
          PreToolUse: [g('bash /Users/yong/.wetamp/bin/git-guardrail.sh', 'Bash')],
        },
      })
    );
    expect(sh('--hooks').code).toBe(0);
    const pre = (
      JSON.parse(readFileSync(settings, 'utf8')) as {
        hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
      }
    ).hooks;
    const at = (e: string): [string | undefined, string][] =>
      pre[e].flatMap(x => x.hooks.map((h): [string | undefined, string] => [x.matcher, h.command]));
    expect(at('PreToolUse')).toEqual([
      ['Bash', userHook],
      [undefined, V2('context-advisory.cjs')],
      [undefined, `${V2('guard.cjs')} claude`],
    ]);
    expect(at('UserPromptSubmit')).toEqual([
      [undefined, V2('context-advisory.cjs')],
      [undefined, `${V2('guard.cjs')} claude`],
      [undefined, `${V2('intake.cjs')} claude`],
    ]);
    expect(readFileSync(codexHooks, 'utf8')).not.toContain('git-guardrail.sh');
    expect(existsSync(join(WETAMP, 'hooks/git-guardrail.sh'))).toBe(true);
    expect(existsSync(join(WETAMP, 'hooks/git-guardrail.cjs'))).toBe(true);
    expect(sh('--hooks').out.trim()).toMatch(
      /^hooks: no changes\ncodex trust: \d+ entries already trusted\ninstall: mode=controller$/
    );
  });

  test('--hooks creates a missing settings.json/hooks.json with every event; --dry-run diffs against empty and writes nothing', () => {
    const { home, sh } = sandbox();
    const settings = join(home, '.claude', 'settings.json');
    const codex = join(home, '.codex', 'hooks.json');
    const grok = join(home, '.grok', 'hooks', 'superagent.json');
    const dry = sh('--hooks', '--dry-run');
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(`+++ ${settings}`);
    expect(dry.out).toContain(`+++ ${codex}`);
    expect(dry.out).toContain(`+++ ${grok}`);
    expect(dry.out).toContain('@@ -0,0 +1,');
    expect(existsSync(join(home, '.claude'))).toBe(false);
    expect(existsSync(codex)).toBe(false);
    expect(existsSync(grok)).toBe(false);
    expect(sh('--hooks').code).toBe(0);
    expect(cmds(settings).map(([e, ...c]) => [e, c.length])).toEqual([
      ['SessionStart', 3],
      ['UserPromptSubmit', 3],
      ['PreToolUse', 2],
      ['PostToolUse', 1],
      ['SubagentStop', 1],
      ['Stop', 1],
    ]);
    expect(cmds(codex).flat()).toContain(`${V2('guard.cjs')} codex`);
    expect(cmds(grok).flat()).toEqual(
      expect.arrayContaining([`${V2('guard.cjs')} grok`, `${V2('context-advisory.cjs')} grok`])
    );
    expect(existsSync(join(home, '.superagent', 'backups'))).toBe(false);
    expect(sh('--hooks').out.trim()).toMatch(
      /^hooks: no changes\ncodex trust: \d+ entries already trusted\ninstall: mode=controller$/
    );
  });

  test('--purge-v1 --dry-run lists managed agents and V1 dirs only; moves nothing', () => {
    const { home, sh } = sandbox();
    mkdirSync(join(home, '.claude', 'agents'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'agents', 'coder-1.md'),
      '<!-- superagent:managed:agent x -->'
    );
    writeFileSync(join(home, '.claude', 'agents', 'coder-2.md'), 'mine');
    mkdirSync(join(home, 'work', 'github', 'superagent'), { recursive: true });
    const out = sh('--purge-v1', '--dry-run').out;
    expect(out).toContain(`would move ${join(home, '.claude', 'agents', 'coder-1.md')}`);
    expect(out).not.toContain('coder-2.md');
    expect(out).toContain(`would move ${join(home, 'work', 'github', 'superagent')}`);
    expect(readdirSync(join(home, 'work', 'github'))).toEqual(['superagent']);
  });

  test('--hooks trusts its own Codex entries: idempotent, other keys and comments kept, backup first, codex-worker passes', () => {
    const { home, sh } = sandbox();
    const codex = join(home, '.codex');
    mkdirSync(codex, { recursive: true });
    const hooks = join(codex, 'hooks.json');
    writeFileSync(
      hooks,
      JSON.stringify({
        hooks: {
          PreToolUse: [{ hooks: [{ type: 'command', command: 'rtk hook codex', timeout: 10 }] }],
        },
      })
    );
    const config = join(codex, 'config.toml');
    const user = `# my comment\nmodel = "x"\n\n[hooks.state."${hooks}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:user"\n`;
    writeFileSync(config, user, { mode: 0o600 });
    expect(sh('--hooks').code).toBe(0);
    const once = readFileSync(config, 'utf8');
    expect(once.startsWith(user)).toBe(true); // 用户的键、注释原样；自己的表追加在后
    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(
      readdirSync(join(home, '.superagent', 'backups')).filter(d => d.startsWith('codex-trust-'))
    ).toHaveLength(1);
    const state = (
      Bun.TOML.parse(once) as { hooks: { state: Record<string, { trusted_hash: string }> } }
    ).hooks.state;
    // managed hooks 各一组，追加在用户 PreToolUse 组之后
    expect(Object.keys(state).sort()).toEqual(
      [
        ...['post_tool_use', 'session_start', 'stop', 'subagent_stop'].map(
          e => `${hooks}:${e}:0:0`
        ),
        `${hooks}:pre_tool_use:0:0`,
        `${hooks}:pre_tool_use:1:0`,
        `${hooks}:pre_tool_use:2:0`,
        `${hooks}:session_start:1:0`,
        `${hooks}:session_start:2:0`,
        `${hooks}:user_prompt_submit:0:0`,
        `${hooks}:user_prompt_submit:1:0`,
        `${hooks}:user_prompt_submit:2:0`,
      ].sort()
    );
    expect(state[`${hooks}:pre_tool_use:0:0`].trusted_hash).toBe('sha256:user');
    expect(sh('--hooks').out).toContain('already trusted');
    expect(readFileSync(config, 'utf8')).toBe(once);
    // codex-worker 的信任闸认这些值（--version 带参数也要过闸）
    const policy = join(home, 'policy.json');
    writeFileSync(policy, JSON.stringify(snapshotPolicy(loadTiers())));
    const w = Bun.spawnSync([join(WETAMP, 'bin', 'codex-worker'), '--version', 'exec'], {
      env: {
        ...process.env,
        SA_POLICY_PATH: policy,
        HOME: home,
        CODEX_HOME: '',
        SA_CODEX_HOOK_TRUST: '',
        SA_CODEX_EFFORT: 'medium',
        SA_CODEX_REAL: '/bin/echo',
      },
    });
    expect(w.exitCode).toBe(0);
    expect(w.stdout.toString().trim()).toBe('-c model_reasoning_effort="medium" --version exec');
    // 定义改了（timeout）→ 重写自己的 trusted_hash，不碰用户的
    writeFileSync(hooks, readFileSync(hooks, 'utf8').replace(/"timeout": ?30/, '"timeout": 31'));
    expect(sh('--hooks').code).toBe(0);
    const again = readFileSync(config, 'utf8');
    expect(again).not.toBe(once);
    expect(again.startsWith(user)).toBe(true);
  });

  test('codex trust refuses a key written in a form it does not edit; --remote-hooks trusts with node only', () => {
    const { home, sh } = sandbox();
    const codex = join(home, '.codex');
    mkdirSync(codex, { recursive: true });
    const hooks = join(codex, 'hooks.json');
    const guard = (gi: number) => `${hooks}:pre_tool_use:${gi}:0`;
    writeFileSync(
      hooks,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { hooks: [{ type: 'command', command: `${V2('guard.cjs')} codex`, timeout: 30 }] },
          ],
        },
      })
    );
    const inline = `[hooks.state]\n"${guard(0)}" = { trusted_hash = "sha256:old" }\n`;
    writeFileSync(join(codex, 'config.toml'), inline);
    const r = sh('--remote-hooks');
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('/hooks');
    expect(readFileSync(join(codex, 'config.toml'), 'utf8')).toBe(inline);
    rmSync(join(codex, 'config.toml'));
    expect(sh('--remote-hooks').code).toBe(0);
    expect(readFileSync(join(codex, 'config.toml'), 'utf8')).toMatch(
      /^\[hooks\.state\."[^"]+:pre_tool_use:0:0"\]\ntrusted_hash = "sha256:[0-9a-f]{64}"\n$/
    );
  });

  test('worker stub: allows local secret and notify while refusing control-plane verbs', () => {
    const { home, sh } = sandbox();
    const entry = join(home, '.local', 'bin', 'superagent');
    const fakeBin = join(home, 'fake-bin');
    mkdirSync(dirname(entry), { recursive: true });
    mkdirSync(fakeBin);
    symlinkSync('/bin/echo', join(fakeBin, 'bun'));
    writeFileSync(entry, 'old v1 entry');
    const sa = (...args: string[]): { code: number; out: string } => {
      const p = Bun.spawnSync([entry, ...args], {
        env: { HOME: home, PATH: `${fakeBin}:/usr/bin:/bin`, XDG_STATE_HOME: '' },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
    };
    expect(sh('--remote-hooks').code).toBe(0);
    expect(readdirSync(dirname(entry)).filter(f => f.startsWith('superagent.bak-'))).toHaveLength(
      1
    );
    expect(sh('--remote-hooks').out).not.toContain('linked');
    for (const verb of [
      'run',
      'wait',
      'supervise-tick',
      'decide',
      'land',
      'recover',
      'brief',
      'status',
      'ask',
      'ntfy',
    ]) {
      const r = sa(verb, 'x');
      expect(r.code).toBe(69);
      expect(r.out).toContain('仅本机运行（本机为控制面）');
    }
    expect(sa('secret', '--help')).toEqual({
      code: 0,
      out: `${join(WETAMP, 'src', 'cli.ts')} secret --help\n`,
    });
    expect(sa('--version')).toMatchObject({ code: 0, out: expect.stringContaining('(worker,') });
    expect(sa('--help')).toMatchObject({
      code: 0,
      out: expect.stringContaining('--help | secret | notify'),
    });
    // install.json 指向别的 checkout：本入口不是那台 worker 的桩，照常走控制面
    const state = join(home, '.local', 'state', 'superagent', 'install.json');
    writeFileSync(
      state,
      readFileSync(state, 'utf8').replace(`"wetamp": "${WETAMP}"`, '"wetamp": "/elsewhere"')
    );
    expect(sa('--version').out).toContain('(controller,');
  });

  test('worker notify persists a failed alert, retries it and deduplicates after delivery', async () => {
    const home = tmp(),
      state = join(home, '.local/state/superagent');
    mkdirSync(state, { recursive: true });
    const ledger = { role: 'worker', wetamp: realpathSync(WETAMP) };
    writeFileSync(join(state, 'install.json'), JSON.stringify(ledger, null, 2));
    let attempts = 0,
      delivered = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        expect(request.method).toBe('POST');
        expect(request.headers.get('Authorization')).toBe('Bearer fixture-publisher');
        expect(await request.json()).toMatchObject({
          topic: 'sa-alerts',
          message: expect.stringContaining('Probe failed'),
        });
        if (++attempts === 1) return new Response(null, { status: 503 });
        delivered++;
        return new Response('{}');
      },
    });
    const notify = async (id = 'probe') => {
      const args = ['notify', '--id', id, '--title', 'Probe', '--body', 'Probe failed'];
      const p = Bun.spawn([join(WETAMP, 'bin/superagent'), ...args], {
        cwd: home,
        env: {
          HOME: home,
          TMPDIR: home,
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
          SA_NTFY_URL: server.url.origin,
          SA_NTFY_PUBLISHER_TOKEN: ' fixture-publisher ',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [code, stdout, stderr] = await Promise.all([
        p.exited,
        p.stdout.text(),
        p.stderr.text(),
      ]);
      return { code, stdout, stderr };
    };
    try {
      const failed = await notify();
      expect(failed).toEqual({
        code: 1,
        stdout: '',
        stderr: expect.stringContaining('ntfy publish failed (503)'),
      });
      expect(delivered).toBe(0);
      for (let call = 0; call < 2; call++) {
        const result = await notify();
        expect(result).toMatchObject({ code: 0, stderr: '' });
        expect(JSON.parse(result.stdout)).toEqual({ id: 'probe', delivery: 'sent' });
        expect(delivered).toBe(1);
      }
      expect(attempts).toBe(2);
      const statePath = join(home, '.superagent/ntfy/state.json');
      const queued = JSON.parse(readFileSync(statePath, 'utf8')) as {
        sent: Record<string, number>;
      };
      queued.sent['alert:probe'] = Date.now() - 8 * 86_400_000;
      writeFileSync(statePath, JSON.stringify(queued));
      expect((await notify('another-probe')).code).toBe(0);
      expect((await notify()).code).toBe(0);
      expect(attempts).toBe(3);
    } finally {
      await server.stop(true);
    }
  });

  test('--remote-hooks checks hooks with node and writes the install.json ledger; flags are exclusive', () => {
    const { home, sh } = sandbox();
    const r = sh('--remote-hooks');
    expect(r.code).toBe(0);
    const ledger = JSON.parse(
      readFileSync(join(home, '.local', 'state', 'superagent', 'install.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(ledger).toMatchObject({
      installer: 'superagent_v2',
      mode: 'remote-hooks',
      wetamp: WETAMP,
    });
    expect(ledger.hooks).toContain('guard.cjs');
    expect(ledger.role).toBe('worker');
    expect(
      readFileSync(join(home, 'LaunchAgents/com.wetamp.superagent.secret-sync.plist'), 'utf8')
    ).toContain(secretSyncArguments);
    const file = join(home, '.local', 'state', 'superagent', 'install.json');
    writeFileSync(file, JSON.stringify({ ...ledger, userField: 'retained' }));
    expect(sh('--remote-hooks').code).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ...ledger, userField: 'retained' });
    expect(sh('--hooks', '--remote-hooks').code).toBe(64);
    expect(sh('--dry-run').code).toBe(64);
  });

  test('GUARD-R1-02: advisory installs twice without rejecting Stop systemMessage', () => {
    const root = tmp(),
      toolkit = join(root, 'wetamp');
    mkdirSync(toolkit);
    for (const dir of ['hooks', 'scripts', 'bin', 'jail', 'secrets', 'launchd'])
      cpSync(join(WETAMP, dir), join(toolkit, dir), { recursive: true });
    cpSync(join(WETAMP, 'src/secrets'), join(toolkit, 'src/secrets'), { recursive: true });
    cpSync(join(WETAMP, 'src/launchd-path.ts'), join(toolkit, 'src/launchd-path.ts'));
    writeFileSync(join(toolkit, 'tiers.json'), readFileSync(join(WETAMP, 'tiers.json')));
    mkdirSync(join(root, '.git'));
    const commands = join(root, 'commands');
    mkdirSync(commands);
    symlinkSync(Bun.which('node')!, join(commands, 'node'));
    symlinkSync(Bun.which('gitleaks')!, join(commands, 'gitleaks'));
    writeFileSync(
      join(commands, 'bun'),
      `#!/bin/sh\n[ "$1" = install ] && exit 0\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
      { mode: 0o755 }
    );
    const bunInstall = join(root, 'bun-install');
    mkdirSync(join(bunInstall, 'bin'), { recursive: true });
    symlinkSync(process.execPath, join(bunInstall, 'bin/bun'));
    symlinkSync(join(WETAMP, 'node_modules'), join(toolkit, 'node_modules'));

    const tiers = JSON.parse(readFileSync(join(toolkit, 'tiers.json'), 'utf8'));
    const callerState = join(root, 'caller-state/superagent/install.json');
    mkdirSync(dirname(callerState), { recursive: true });
    const callerBytes = '{ "role": "worker", "userField": "untouched" }\n';
    writeFileSync(callerState, callerBytes);
    for (const mode of ['advisory']) {
      tiers.policy.stop_gate = mode;
      writeFileSync(join(toolkit, 'tiers.json'), JSON.stringify(tiers));
      const home = join(root, mode),
        state = join(home, 'state');
      stableInstall(home);
      const env = {
        ...process.env,
        HOME: home,
        PATH: `${commands}:/usr/bin:/bin`,
        BUN_INSTALL: bunInstall,
        SUPERAGENT_HOME: join(home, 'sa'),
        XDG_STATE_HOME: state,
        CLAUDE_CONFIG_DIR: '',
        CODEX_HOME: '',
        SA_LAUNCHD_DIR: join(home, 'LaunchAgents'),
        SA_SKIP_LAUNCHD_RELOAD: '1',
      };
      const probe = Bun.spawnSync(['node', join(toolkit, 'hooks/guard.cjs'), 'claude'], {
        env,
        stdin: new Blob(['{"hook_event_name":"Stop"}']),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(probe.exitCode).toBe(0);
      expect(JSON.parse(probe.stdout.toString()).systemMessage).toContain('advisory');
      const install = () =>
        Bun.spawnSync(['bash', join(toolkit, 'scripts/install.sh'), '--remote-hooks'], {
          env,
          stdout: 'pipe',
          stderr: 'pipe',
        });
      const first = install();
      expect({ code: first.exitCode, error: first.stderr.toString() }).toMatchObject({ code: 0 });
      const ledger = join(state, 'superagent/install.json'),
        bytes = readFileSync(ledger);
      expect(install().exitCode).toBe(0);
      expect(readFileSync(ledger)).toEqual(bytes);
      expect(readFileSync(callerState, 'utf8')).toBe(callerBytes);
    }
    const home = join(root, 'advisory'),
      state = join(home, 'state');
    const installed = readFileSync(join(state, 'superagent/install.json'));
    for (const [output, exit] of [
      ['{"systemMessage":"advisory"}', 2],
      ['not-json', 0],
      ['{"ok":false}', 0],
      ['{"decision":"block"}', 0],
      ['{"hookSpecificOutput":{"permissionDecision":"deny"}}', 0],
    ] as const) {
      writeFileSync(
        join(toolkit, 'hooks/guard.cjs'),
        `process.stdout.write(${JSON.stringify(output)}); process.exitCode=${exit};\n`
      );
      const p = Bun.spawnSync(['bash', join(toolkit, 'scripts/install.sh'), '--remote-hooks'], {
        env: {
          ...process.env,
          HOME: home,
          SUPERAGENT_HOME: join(home, 'sa'),
          XDG_STATE_HOME: state,
          CODEX_HOME: '',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(p.exitCode).not.toBe(0);
      expect(readFileSync(join(state, 'superagent/install.json'))).toEqual(installed);
    }
  }, 60000);
});

test('BYPASS_CAPACITY mergeConfig removes managed provider limits idempotently and preserves operator keys', () => {
  const current = {
    concurrency: { maxConversations: 4, providers: { codex: 5, claude: 1, custom: 2 } },
    custom: { enabled: true },
  };
  const merged = mergeConfig(current, loadTiers());
  expect(merged.concurrency).toEqual({ maxConversations: 4, providers: { custom: 2 } });
  expect(merged.custom).toEqual(current.custom);
  expect(mergeConfig(merged, loadTiers())).toEqual(merged);
  expect(current.concurrency.providers.codex).toBe(5);
  expect(
    mergeConfig({ concurrency: { providers: { codex: 5, claude: 1 } } }, loadTiers())
  ).not.toHaveProperty('concurrency');
});

import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isMonitoredProcess } from '../scripts/jail-check';
import { alreadySandboxed, clashPaths, privatePathCases, tmp } from './helpers';

const WETAMP = join(import.meta.dir, '..');
const INSTALL = join(WETAMP, 'scripts/install.sh');
const saved = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

function install(home: string, ...args: string[]) {
  const result = Bun.spawnSync(['bash', INSTALL, ...args], {
    env: {
      ...process.env,
      HOME: home,
      SUPERAGENT_HOME: home,
      ARCHON_HOME: join(home, 'archon'),
      SA_LAUNCHD_DIR: join(home, 'LaunchAgents'),
      SA_SKIP_LAUNCHD_RELOAD: '1',
      SA_SKIP_DOCTOR: '1',
      XDG_STATE_HOME: join(home, 'state'),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result;
}

const seatbeltTest = test.skipIf(alreadySandboxed());
const seatbeltTitle = alreadySandboxed()
  ? 'real seatbelt skipped: 已在沙箱内，需在普通终端运行'
  : 'real seatbelt denies iCloud and deep _private while allowing ordinary files and nested entry';

describe('ai-jail', () => {
  test('渲染后的 profile 可由 sandbox-exec 编译', () => {
    if (process.platform !== 'darwin') return;
    const home = tmp();
    install(home);
    const profile = join(home, '.wetamp/jail/ai-deny.sb');
    const result = Bun.spawnSync(['/usr/bin/sandbox-exec', '-f', profile, '/usr/bin/true']);
    expect(result.exitCode, result.stderr.toString()).toBe(alreadySandboxed() ? 71 : 0);
    const policy = readFileSync(profile, 'utf8');
    for (const path of clashPaths) expect(policy).toContain(`(subpath "${home}/${path}")`);
    expect(policy).toContain('(deny network-outbound (remote ip "localhost:9090"))');
  });

  seatbeltTest(seatbeltTitle, () => {
    if (process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec')) return;
    const home = tmp(),
      jail = join(home, '.wetamp/jail'),
      cache = join(home, 'cache'),
      blocked = [
        join(home, 'Library/Mobile Documents/a'),
        join(home, 'Library/CloudStorage/iCloudDrive/a'),
        ...privatePathCases.filter(([, kind]) => kind !== null).map(([file]) => join(home, file)),
        join(cache, 'com.apple.quicklook.ThumbnailsAgent/a'),
      ],
      canaryDir = join(home, 'work/canary/_private'),
      safe = join(home, 'work/public/a');
    for (const file of [...blocked, safe]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'before');
    }
    const getconf = join(home, 'getconf');
    writeFileSync(getconf, '#!/bin/sh\nprintf \'%s\\n\' "$SA_TEST_CACHE"\n', { mode: 0o755 });
    process.env.PATH = `${dirname(getconf)}:${process.env.PATH}`;
    process.env.SA_TEST_CACHE = cache;
    install(home);
    mkdirSync(canaryDir, { recursive: true });
    writeFileSync(join(canaryDir, 'canary'), 'blocked');
    const run = (...command: string[]) =>
      Bun.spawnSync([join(jail, 'ai-jail'), ...command], {
        env: { ...process.env, HOME: home },
        stdout: 'pipe',
        stderr: 'pipe',
      });
    for (const file of blocked) {
      const read = run('/bin/cat', file);
      expect(read.exitCode, file).not.toBe(0);
      expect(read.stderr.toString(), file).toMatch(/Operation not permitted/);
      const write = run('/bin/sh', '-c', 'printf changed > "$1"', 'sh', file);
      expect(write.exitCode, file).not.toBe(0);
      expect(write.stderr.toString(), file).toMatch(/Operation not permitted/);
      expect(readFileSync(file, 'utf8'), file).toBe('before');
    }
    const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    try {
      expect(run('/usr/bin/nc', '-z', '-G', '2', '127.0.0.1', String(listener.port)).exitCode).toBe(
        0
      );
      for (const host of ['127.0.0.1', '::1']) {
        const control = run('/usr/bin/nc', '-z', '-G', '2', host, '9090');
        expect(control.exitCode, host).not.toBe(0);
        expect(control.stderr.toString(), host).toContain('Operation not permitted');
      }
    } finally {
      listener.stop(true);
    }
    for (const [file] of privatePathCases.filter(([, kind]) => kind === null)) {
      const target = join(home, file.endsWith('/_private') ? file + '/a' : file);
      expect(run('/bin/mkdir', '-p', dirname(target)).exitCode, file).toBe(0);
      expect(run('/bin/sh', '-c', 'printf ok > "$1"', 'sh', target).exitCode, file).toBe(0);
      expect(run('/bin/cat', target).stdout.toString(), file).toBe('ok');
    }
    const trust = join(home, '.vault-bridge/trust/key'),
      request = join(home, '.vault-bridge/requests/request.json');
    mkdirSync(dirname(trust), { recursive: true });
    mkdirSync(dirname(request), { recursive: true });
    writeFileSync(trust, 'before');
    expect(run('/bin/cat', trust).stdout.toString()).toBe('before');
    const trustWrite = run('/bin/sh', '-c', 'printf changed > "$1"', 'sh', trust);
    expect(trustWrite.exitCode).not.toBe(0);
    expect(trustWrite.stderr.toString()).toMatch(/Operation not permitted/);
    expect(readFileSync(trust, 'utf8')).toBe('before');
    expect(run('/bin/sh', '-c', 'printf ok > "$1"', 'sh', request).exitCode).toBe(0);
    expect(readFileSync(request, 'utf8')).toBe('ok');
    const ps = run('/bin/sh', '-c', 'exec /bin/ps -o lstart= -p $$');
    expect(ps.exitCode, ps.stderr.toString()).toBe(0);
    expect(ps.stdout.toString().trim()).not.toBe('');
    const launchctl = run('/bin/launchctl', 'print', `gui/${String(process.getuid?.())}`);
    expect(launchctl.exitCode, launchctl.stderr.toString()).toBe(0);
    const identity = run(
      process.execPath,
      '-e',
      `console.log(JSON.stringify(require(${JSON.stringify(join(WETAMP, 'hooks/identity.cjs'))}).inspect(process.ppid)))`
    );
    expect(identity.exitCode, identity.stderr.toString()).toBe(0);
    expect(JSON.parse(identity.stdout.toString())).toEqual({
      state: 'online',
      start: expect.any(String),
    });
    const probe = run('/bin/cat', join(jail, '.probe'));
    expect(probe.exitCode).not.toBe(0);
    expect(probe.stderr.toString()).toMatch(/Operation not permitted/);
    const sudo = run('/usr/bin/sudo', '-n', 'true');
    expect(sudo.exitCode).not.toBe(0);
    expect(sudo.stderr.toString()).toMatch(/Operation not permitted/);
    expect(run('/bin/cat', safe).stdout.toString()).toBe('before');
    const nested = run(join(jail, 'ai-jail'), '/bin/echo', 'nested');
    expect(nested.exitCode).toBe(0);
    expect(nested.stdout.toString().trim()).toBe('nested');
    const canary = run(
      process.execPath,
      join(WETAMP, 'scripts/jail-check.ts'),
      '--canary',
      canaryDir
    );
    expect(canary.exitCode, canary.stderr.toString()).toBe(0);
    expect(canary.stdout.toString()).toContain('node: canary EPERM');
    expect(
      run('/bin/sh', '-c', 'printf x > "$1"', 'sh', join(jail, 'ai-deny.sb')).exitCode
    ).not.toBe(0);
    const disable = run('/bin/bash', INSTALL, '--jail-off');
    expect(disable.exitCode).toBe(126);
    expect(disable.stderr.toString()).toContain('当前在 ai-jail 内');
    expect(existsSync(join(jail, 'installed'))).toBe(true);
  });

  test('installed wrapper fails closed when assets are missing', () => {
    const home = tmp(),
      jail = join(home, '.wetamp/jail'),
      wrapper = join(WETAMP, 'bin/ai-jail');
    mkdirSync(jail, { recursive: true });
    writeFileSync(join(jail, 'installed'), '');
    writeFileSync(join(jail, '.probe'), '');
    const result = Bun.spawnSync([wrapper, '/bin/echo', 'unsafe'], {
      env: { ...process.env, HOME: home },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(result.exitCode).toBe(126);
    expect(result.stdout.toString()).toBe('');
    expect(result.stderr.toString()).toContain('沙箱配置缺失');
  });

  test('安装的 agy 入口跳过自身并经 ai-jail 传递受管环境', () => {
    const home = tmp(),
      jail = join(home, '.wetamp/jail'),
      bin = join(home, '.local/bin');
    install(home);
    const shim = join(jail, 'bin/agy');
    expect(readlinkSync(shim)).toBe('../ai-jail-shim');
    const policy = readFileSync(join(jail, 'ai-deny.sb'), 'utf8');
    expect(policy).not.toContain('/.gemini');
    expect(policy).not.toContain('/antigravity-chat');
    mkdirSync(bin, { recursive: true });
    const security = join(bin, 'security');
    const env = { HOME: home, PATH: `${jail}/bin:${bin}:/usr/bin:/bin`, SECURITY_BIN: security };
    const existing = 'http://existing.example.invalid';
    const run = (client: string) =>
      Bun.spawnSync([client], { env: { ...env, HTTPS_PROXY: existing } }).exitCode;
    expect(run(shim)).toBe(127);
    const executable = (path: string, body: string) =>
      writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    writeFileSync(join(home, '.wetamp/secrets.list'), 'AGY_TEST_MANAGED\n');
    executable(security, '[ "$3" = AGY_TEST_MANAGED ] && printf fixture');
    executable(join(jail, 'ai-jail'), 'export AGY_TEST_JAILED=1; exec "$@"');
    executable(join(bin, 'agy'), '[ "$AGY_TEST_MANAGED:$AGY_TEST_JAILED" = fixture:1 ]');
    executable(join(bin, 'anti'), 'exec agy "$@"');
    expect(run(shim)).toBe(0);
    expect(run(join(bin, 'anti'))).toBe(0);

    writeFileSync(join(home, '.wetamp/secrets.list'), 'ANTIGRAVITY_API_KEY\n');
    executable(security, '[ "$3" = ANTIGRAVITY_API_KEY ] && printf fixture');
    const probe = [
      '[ "$AGY_TEST_JAILED" = 1 ] || exit 1',
      'if [ -n "$AGY_LLM_GATEWAY_API_KEY" ]; then printf set; else printf empty; fi',
      '[ "$AGY_LLM_GATEWAY_API_KEY" = "$EXPECTED_GATEWAY_KEY" ]',
    ].join('\n');
    for (const client of ['agy', 'claude', 'codex']) executable(join(bin, client), probe);
    const url = 'https://gateway.example.invalid';
    const cases = [
      ['agy', url, undefined, 'fixture'],
      ['agy', url, '', 'fixture'],
      ['agy', url, 'existing', 'existing'],
      ['agy', '', undefined, ''],
      ['claude', url, undefined, ''],
      ['codex', url, undefined, ''],
      ['agy', url, undefined, '', true],
    ] as const;
    for (const [client, gatewayUrl, key, expected, missingSource] of cases) {
      if (missingSource) executable(security, 'exit 1');
      const result = Bun.spawnSync([join(jail, 'bin', client)], {
        env: {
          ...env,
          HTTPS_PROXY: existing,
          AGY_LLM_GATEWAY_URL: gatewayUrl,
          ...(key === undefined ? {} : { AGY_LLM_GATEWAY_API_KEY: key }),
          EXPECTED_GATEWAY_KEY: expected,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(result.stdout.toString(), client).toBe(expected ? 'set' : 'empty');
      expect(result.exitCode, client).toBe(0);
    }

    // Only the fixture copy resolves nc via PATH, keeping the test independent of host Clash.
    const installedShim = join(jail, 'ai-jail-shim');
    writeFileSync(installedShim, readFileSync(installedShim, 'utf8').replace('/usr/bin/nc', 'nc'));
    const marker = join(home, 'nc-args');
    executable(join(bin, 'nc'), 'printf "%s" "$*" > "$PROBE"; exit "$NC_STATUS"');
    executable(
      join(bin, 'agy'),
      'printf "%s|" "$HTTP_PROXY" "$HTTPS_PROXY" "$ALL_PROXY" "$http_proxy" "$https_proxy" "$all_proxy" "$NO_PROXY"'
    );
    const bypass = 'example.invalid';
    const http = 'http://127.0.0.1:7890',
      socks = 'socks5://127.0.0.1:7890';
    const localProxy = [http, http, socks, http, http, socks, bypass, ''].join('|');
    const emptyProxy = `||||||${bypass}|`;
    const proxyEnv = { ...env, NO_PROXY: bypass, PROBE: marker };
    const proxyCases = [
      [{}, '1', ''],
      [{ HTTPS_PROXY: '', https_proxy: '', AGY_LLM_GATEWAY_URL: '' }, '0', localProxy],
      [{ HTTPS_PROXY: existing }, undefined, `|${existing}|||||${bypass}|`],
      [{ https_proxy: existing }, undefined, `||||${existing}||${bypass}|`],
      [{ HTTP_PROXY: existing }, undefined, `${existing}||||||${bypass}|`],
      [{ http_proxy: existing }, undefined, `|||${existing}|||${bypass}|`],
      [{ ALL_PROXY: socks }, undefined, `||${socks}||||${bypass}|`],
      [{ all_proxy: socks }, undefined, `|||||${socks}|${bypass}|`],
      [{ AGY_LLM_GATEWAY_URL: url }, undefined, emptyProxy],
    ] as const;
    for (const [overrides, status, expected] of proxyCases) {
      writeFileSync(marker, '');
      const result = Bun.spawnSync([shim], {
        env: { ...proxyEnv, NC_STATUS: status ?? '1', ...overrides },
      });
      expect(result.exitCode).toBe(status === '1' ? 1 : 0);
      expect(result.stdout.toString()).toBe(expected);
      expect(readFileSync(marker, 'utf8')).toBe(
        status === undefined ? '' : '-z -G 1 127.0.0.1 7890'
      );
      if (status === '1') expect(result.stderr.toString()).toMatch(/官方登录.*7890.*FlClash.*重试/);
    }
  });

  test('client shims preserve empty argument lists under macOS bash', () => {
    const root = tmp(),
      home = join(root, 'home'),
      jail = join(home, '.wetamp/jail'),
      realBin = join(root, 'real'),
      output = join(root, 'args.txt'),
      target = join(WETAMP, 'bin/ai-jail-shim');
    mkdirSync(jail, { recursive: true });
    mkdirSync(realBin);
    writeFileSync(join(jail, 'ai-jail'), '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$OUTPUT"\n', {
      mode: 0o755,
    });
    for (const client of ['claude', 'codex']) {
      writeFileSync(join(realBin, client), '#!/bin/sh\n', { mode: 0o755 });
      Bun.spawnSync(['ln', '-s', target, join(root, client)]);
    }
    const cases: [string, string[], string[]][] = [
      ['claude', [], []],
      ['claude', ['x', '', 'y'], ['x', '', 'y']],
      ['codex', [], ['-c', 'sandbox_mode="danger-full-access"']],
      [
        'codex',
        ['--full-auto', '-s', 'read-only', 'x'],
        ['-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="on-request"', 'x'],
      ],
    ];
    for (const [client, args, expected] of cases) {
      const result = Bun.spawnSync(['/bin/bash', join(root, client), ...args], {
        env: { ...process.env, HOME: home, PATH: `${realBin}:/usr/bin:/bin`, OUTPUT: output },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(readFileSync(output, 'utf8').split('\n').slice(0, -1)).toEqual([
        join(realBin, client),
        ...expected,
      ]);
    }
  });

  test('Codex shim removes nested sandbox flags and preserves command shape', () => {
    const root = tmp(),
      home = join(root, 'home'),
      jail = join(home, '.wetamp/jail'),
      realBin = join(root, 'real'),
      output = join(root, 'args.json');
    mkdirSync(jail, { recursive: true });
    mkdirSync(realBin);
    for (const file of ['installed', '.probe', 'ai-deny.sb']) writeFileSync(join(jail, file), '');
    writeFileSync(join(jail, 'ai-jail'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    writeFileSync(
      join(realBin, 'codex'),
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(output)}\n`,
      { mode: 0o755 }
    );
    const shim = join(root, 'codex');
    const target = join(WETAMP, 'bin/ai-jail-shim');
    Bun.spawnSync(['ln', '-s', target, shim]);
    const variants = [
      ['exec', 'prompt'],
      ['exec', '-s', 'read-only', 'prompt'],
      ['exec', '--full-auto', 'prompt'],
      ['-c', 'sandbox_mode="danger-full-access"', 'exec', 'prompt'],
    ];
    for (const args of variants) {
      const result = Bun.spawnSync([shim, ...args], {
        env: { ...process.env, HOME: home, PATH: `${realBin}:/usr/bin:/bin` },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const actual = readFileSync(output, 'utf8').trim().split('\n');
      expect(actual).toContain('sandbox_mode="danger-full-access"');
      expect(actual).not.toContain('read-only');
      expect(actual).not.toContain('--full-auto');
      expect(actual).toContain('exec');
      expect(actual.at(-1)).toBe('prompt');
    }
  });

  test('install manages rc blocks idempotently and jail-off removes only managed state', () => {
    const home = tmp(),
      zshrc = join(home, '.zshrc'),
      realBin = join(home, '.opencode/bin'),
      op = join(home, 'Caskroom/1password-cli/2.42.0/op'),
      original = 'export KEEP=1\nexport PATH="$HOME/.opencode/bin:$PATH"\n';
    mkdirSync(realBin, { recursive: true });
    mkdirSync(dirname(op), { recursive: true });
    writeFileSync(op, '#!/bin/sh\n', { mode: 0o755 });
    process.env.PATH = `${dirname(op)}:${process.env.PATH}`;
    writeFileSync(join(realBin, 'opencode'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(zshrc, original);
    install(home);
    expect(readFileSync(join(home, '.wetamp/jail/ai-deny.sb'), 'utf8')).toContain(
      '(allow process-exec (literal "/bin/launchctl") (with no-sandbox))'
    );
    expect(readFileSync(join(home, '.wetamp/jail/ai-deny.sb'), 'utf8')).toContain(
      `/Caskroom/1password-cli/[^/]+/op$")`
    );
    expect(readFileSync(join(home, '.wetamp/jail/ai-deny.sb'), 'utf8')).toContain(
      '(deny user-preference-write (preference-domain "com.apple.security"))'
    );
    expect(readFileSync(join(home, '.wetamp/jail/ai-deny-cli.sb'), 'utf8')).not.toContain(
      '(allow process-exec (literal "/bin/launchctl") (with no-sandbox))'
    );
    for (const path of ['Library/LaunchAgents', '.ssh', '.zshrc', '.zshenv'])
      expect(readFileSync(join(home, '.wetamp/jail/ai-deny-cli.sb'), 'utf8')).toContain(
        `(deny file-write* ${path === '.ssh' || path === 'Library/LaunchAgents' ? `(subpath "${home}/${path}")` : `(literal "${home}/${path}")`})`
      );
    expect(readFileSync(join(home, '.wetamp/jail/ai-deny.sb'), 'utf8')).not.toContain(
      'user-preference-read'
    );
    expect(readdirSync(join(home, '.wetamp/jail/bin')).sort()).toEqual([
      'agy',
      'claude',
      'codex',
      'grok',
    ]);
    expect(readlinkSync(join(home, '.wetamp/jail/bin/grok'))).toBe('../ai-jail-shim');
    for (const cmd of [
      'grok --prompt hi',
      '/opt/homebrew/bin/grok',
      '/Users/x/.grok/agent-host-darwin-arm64 --port 9',
      'agent-host-1.exe',
    ])
      expect(isMonitoredProcess(cmd), cmd).toBe(true);
    for (const cmd of ['agent-host', 'agent-host-', 'my-agent-host-1', '/bin/bash'])
      expect(isMonitoredProcess(cmd), cmd).toBe(false);
    const first = readFileSync(zshrc, 'utf8');
    expect(first.match(/# >>> superagent ai-jail >>>/g)).toHaveLength(1);
    expect(first.startsWith(original)).toBe(true);
    const shell = Bun.spawnSync(['/bin/zsh', '-ic', 'print -r -- $path[1]; whence -p opencode'], {
      env: { HOME: home, ZDOTDIR: home, PATH: '/usr/bin:/bin' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(shell.exitCode, shell.stderr.toString()).toBe(0);
    expect(shell.stdout.toString().trim().split('\n')).toEqual([
      join(home, '.wetamp/jail/bin'),
      join(realBin, 'opencode'),
    ]);
    install(home);
    expect(readFileSync(zshrc, 'utf8')).toBe(first);
    install(home, '--jail-off');
    expect(existsSync(join(home, '.wetamp/jail'))).toBe(false);
    expect(readFileSync(zshrc, 'utf8')).toBe(original);
  });
});

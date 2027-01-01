import { expect, test } from 'bun:test';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { buildSecrets } from '../src/secrets/build';
import { tmp } from './helpers';

test('zsh flushes output from a final external command before exiting', async () => {
  const dir = tmp();
  await buildSecrets(dir);
  const script = join(import.meta.dir, '../secrets/sa-redact.sh');
  const command = `. "$1"; /bin/sh -c 'echo STDOUT; echo STDERR >&2; exit 7'`;
  const output = join(dir, 'output');
  const stdout = openSync(output, 'w');
  try {
    const result = Bun.spawnSync(['zsh', '-f', '-c', command, 'zsh', script], {
      env: {
        HOME: dir,
        PATH: process.env.PATH,
        SA_REDACT_CJS: join(dir, 'sa-redact.cjs'),
        SA_GITLEAKS_CONFIG: join(import.meta.dir, '../secrets/gitleaks.toml'),
      },
      stdout,
      stderr: 'inherit',
    });
    expect(readFileSync(output, 'utf8')).toBe('STDOUT\nSTDERR\n');
    expect(result.exitCode).toBe(7);
  } finally {
    closeSync(stdout);
  }
});

// The shell is the subject: clients read output the moment the shell exits, so the sourced helper
// must have flushed the redactor by then (an unwaited process substitution loses the output).
test('sourced redactor flushes before shell exit and keeps cd and exit status', async () => {
  const dir = tmp();
  await buildSecrets(dir);
  copyFileSync(join(import.meta.dir, '../secrets/gitleaks.toml'), join(dir, 'gitleaks.toml'));
  const probe = `sfprobe${crypto.randomUUID().replaceAll('-', '')}`;
  const encoded = Buffer.from(`${probe}\n`).toString('base64');
  const second = `sfsecond${crypto.randomUUID().replaceAll('-', '')}`;
  for (const shell of ['zsh', 'bash']) {
    const result = Bun.spawnSync(
      [
        shell,
        '-c',
        `. ${join(import.meta.dir, '../secrets/sa-redact.sh')}; echo MARK $SA_PROBE_TOKEN $SA_SECOND_SECRET; printf '%s\\n' "$SA_PROBE_TOKEN" | base64; cd /tmp/..; pwd; (exit 3)`,
      ],
      {
        env: {
          ...process.env,
          SA_PROBE_TOKEN: probe,
          SA_SECOND_SECRET: second,
          SA_REDACT_CJS: join(dir, 'sa-redact.cjs'),
          SA_GITLEAKS_CONFIG: join(dir, 'gitleaks.toml'),
        },
      }
    );
    const out = result.stdout.toString();
    expect(result.exitCode).toBe(3);
    expect(out).toContain('MARK [REDACTED:');
    expect(out).toContain('\n/\n');
    expect(out).not.toContain(probe);
    expect(out).not.toContain(second);
    expect(out).not.toContain(encoded.trim());
    const started = performance.now();
    // prettier-ignore
    const background = Bun.spawn([shell, '-c', `. ${join(import.meta.dir, '../secrets/sa-redact.sh')}; (sleep 5 &); echo BACKGROUND`], { env: { ...process.env, SA_REDACT_CJS: join(dir, 'sa-redact.cjs'), SA_GITLEAKS_CONFIG: join(dir, 'gitleaks.toml') }, stdout: 'pipe' });
    expect(await background.exited).toBe(0);
    expect(performance.now() - started).toBeLessThan(1000);
    // prettier-ignore
    expect(Buffer.from((await background.stdout.getReader().read()).value ?? []).toString()).toContain('BACKGROUND');
  }
});

test('shell exit observes scanner timeout and the failed stream acknowledges split markers', async () => {
  const dir = tmp();
  await buildSecrets(dir);
  const cjs = join(dir, 'sa-redact.cjs');
  const scanner = join(dir, 'gitleaks');
  const env = { HOME: dir, PATH: `${dir}:${process.env.PATH}`, SA_REDACT_CJS: cjs };
  const marker = '[REDACTED:scan_failed]';
  writeFileSync(
    scanner,
    `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.FIXTURE_PID, String(process.pid));
process.on('SIGTERM', () => {});
setTimeout(() => process.exit(0), 4200);
`,
    { mode: 0o755 }
  );
  const source = join(import.meta.dir, '../secrets/sa-redact.sh');
  await Promise.all(
    ['zsh', 'bash'].map(async shell => {
      const output = join(dir, shell);
      const stdout = openSync(output, 'w');
      try {
        const started = performance.now();
        const child = Bun.spawn(
          [shell, '-c', '. "$1"; echo fixture; sleep 0.2; exit 7', shell, source],
          { env: { ...env, FIXTURE_PID: output + '.pid' }, stdout }
        );
        expect(await child.exited).toBe(7);
        expect(readFileSync(output, 'utf8')).toBe(marker);
        expect(performance.now() - started).toBeLessThan(5000);
        expect(() => process.kill(Number(readFileSync(output + '.pid', 'utf8')), 0)).toThrow(
          'ESRCH'
        );
      } finally {
        closeSync(stdout);
      }
    })
  );

  writeFileSync(scanner, "#!/usr/bin/env node\nprocess.stdout.write('x'.repeat(2 ** 21));\n");
  for (const trigger of ['newline', 'timer', 'sentinel', 'error'] as const) {
    const ack = join(tmp(), 'ack');
    const argv =
      trigger === 'error'
        ? [
            'node',
            '-e',
            `require(process.argv[1]);
        for (let i = 0; i < 2; i++) process.stdin.emit('error', new Error('fixture')); `,
            cjs,
          ]
        : ['node', cjs];
    const child = Bun.spawn(argv, {
      env: { ...env, SA_REDACT_SENTINEL: 'fixture-sentinel', SA_REDACT_ACK: ack },
      stdin: 'pipe',
      stdout: 'pipe',
    });
    const reader = child.stdout.getReader();
    try {
      const first = {
        newline: 'discard\nfixture-',
        timer: 'discardfixture-',
        sentinel: 'discardfixture-sentinel\ndiscard again\n',
        error: 'fixture-',
      }[trigger];
      child.stdin.write(first);
      expect(Buffer.from((await reader.read()).value ?? []).toString()).toBe(marker);
      if (trigger !== 'sentinel') {
        expect(existsSync(ack)).toBeFalse();
        child.stdin.write('sentinel\ndiscard again\n');
      }
      const deadline = performance.now() + 1_000;
      while (!existsSync(ack) && performance.now() < deadline) await Bun.sleep(10);
      expect(existsSync(ack)).toBeTrue();
    } finally {
      child.stdin.end();
      expect(await child.exited).toBe(0);
    }
    expect((await reader.read()).done).toBeTrue();
  }
}, 10_000);

// Codex runs non-login shells with a core env: node and gitleaks may be missing from PATH.
test('install-rendered helper works with a minimal PATH and says so when the redactor cannot start', async () => {
  const dir = tmp();
  await buildSecrets(dir);
  copyFileSync(join(import.meta.dir, '../secrets/gitleaks.toml'), join(dir, 'gitleaks.toml'));
  const which = (bin: string): string => Bun.which(bin) ?? bin;
  const source = await Bun.file(join(import.meta.dir, '../secrets/sa-redact.sh')).text();
  const rendered = join(dir, 'sa-redact.sh');
  await Bun.write(
    rendered,
    source
      .replace('__SA_NODE__', which('node'))
      .replace('__SA_TOOL_DIRS__', join(which('gitleaks'), '..'))
  );
  const probe = `sfprobe${crypto.randomUUID().replaceAll('-', '')}`;
  const base = {
    HOME: process.env.HOME ?? '',
    PATH: '/usr/bin:/bin',
    SA_PROBE_TOKEN: probe,
    SA_REDACT_CJS: join(dir, 'sa-redact.cjs'),
    SA_GITLEAKS_CONFIG: join(dir, 'gitleaks.toml'),
  };
  const run = (env: Record<string, string>, helper: string) =>
    Bun.spawnSync(['/bin/bash', '--norc', '-c', `. ${helper}; echo MARK $SA_PROBE_TOKEN`], {
      env,
    }).stdout.toString();
  const ok = run(base, rendered);
  expect(ok).toContain('MARK [REDACTED:');
  expect(ok).not.toContain(probe);
  const broken = run(
    { ...base, SA_NODE: '/nonexistent/node' },
    join(import.meta.dir, '../secrets/sa-redact.sh')
  );
  expect(broken).toContain('redactor_unavailable');
  expect(broken).not.toContain(probe);
  // prettier-ignore
  const home = tmp(), bin = join(home, 'bin'), real = join(home, 'real'), jail = join(home, '.wetamp/jail');
  for (const path of [bin, real, jail]) mkdirSync(path, { recursive: true });
  writeFileSync(join(home, '.wetamp/secrets.list'), 'SYNTH_TOKEN\n');
  // prettier-ignore
  for (const file of [join(real, 'claude'), join(jail, 'ai-jail')]) writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  symlinkSync(join(import.meta.dir, '../bin/ai-jail-shim'), join(bin, 'claude'));
  // prettier-ignore
  const nested = Bun.spawnSync([join(bin, 'claude')], { env: { HOME: home, PATH: `${bin}:${real}:/usr/bin:/bin`, SYNTH_TOKEN: probe }, stderr: 'pipe' });
  expect(nested.exitCode).toBe(0);
  expect(nested.stderr.toString()).toBe('');
});

test('zsh and bash keep caller fd 3/4 isolated from stdout redaction', async () => {
  const dir = tmp();
  await buildSecrets(dir);
  const [sh, cjs] = [join(import.meta.dir, '../secrets/sa-redact.sh'), join(dir, 'sa-redact.cjs')];
  const cfg = join(import.meta.dir, '../secrets/gitleaks.toml');
  const tok = `sfprobe${crypto.randomUUID().replaceAll('-', '')}`;
  const env = { ...process.env, SA_PROBE_TOKEN: tok, SA_REDACT_CJS: cjs, SA_GITLEAKS_CONFIG: cfg };
  const cmd = 'exec 3<"$2" 4>"$3"; . "$1"; echo "$(cat <&3):$SA_PROBE_TOKEN"; echo D4 >&4; exit 6';
  for (const bin of ['zsh', '/bin/bash']) {
    const [k, fl] = bin === 'zsh' ? ['z', '-f'] : ['b', '--norc'];
    const [fIn, fOut] = [join(dir, `${k}.in`), join(dir, `${k}.out`)];
    writeFileSync(fIn, 'S3\n');
    const r = Bun.spawnSync([bin, fl, '-c', cmd, k, sh, fIn, fOut], { env });
    const out = r.stdout.toString();
    expect([r.exitCode, readFileSync(fOut, 'utf8')]).toEqual([6, 'D4\n']);
    expect(out).toContain('S3:[REDACTED:');
    expect(out.includes(tok) || out.includes('D4')).toBeFalse();
  }
});

test('zsh PID guard and zshexit_functions dedup survive dumped shell state', async () => {
  const dir = tmp();
  await buildSecrets(dir);
  const [sh, cjs] = [join(import.meta.dir, '../secrets/sa-redact.sh'), join(dir, 'sa-redact.cjs')];
  const [cfg, snap] = [join(import.meta.dir, '../secrets/gitleaks.toml'), join(dir, 'snap.zsh')];
  const env = { ...process.env, SA_REDACT_CJS: cjs, SA_GITLEAKS_CONFIG: cfg };
  const z = (c: string, ...a: string[]) => Bun.spawnSync(['zsh', '-fc', c, 'z', ...a], { env });
  const v = '__sa_pid __sa_done __sa_sentinel __sa_out __sa_err __sa_pipe zshexit_functions';
  const d = `exec 4>"$2"; . "$1"; echo A; { typeset -p ${v}; typeset -f __sa_finish; } >&4`;
  const r1 = z(d, sh, snap);
  expect([r1.exitCode, r1.stdout.toString()]).toEqual([0, 'A\n']);
  const t0 = performance.now();
  const r2 = z('. "$1"; echo B; exit 5', snap);
  expect(performance.now() - t0).toBeLessThan(1000);
  expect([r2.exitCode, r2.stdout.toString(), r2.stderr.toString()]).toEqual([5, 'B\n', '']);
  const c3 = 'set -u; . "$1"; . "$2"; . "$2"; echo ${(M)#zshexit_functions:#__sa_finish}';
  const r3 = z(c3, snap, sh);
  expect([r3.exitCode, r3.stdout.toString(), r3.stderr.toString()]).toEqual([0, '1\n', '']);
});

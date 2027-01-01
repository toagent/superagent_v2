import { expect, test } from 'bun:test';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './helpers';

test('models 显示 Neon 冷却原因，models 与 health 输出同一份 JSON 状态', () => {
  const home = tmp();
  const at = new Date().toISOString();
  const neon = {
    state: 'down',
    observed_at: at,
    changed_at: at,
    probe_failures: 0,
    next_probe_at: new Date(Date.now() + 300_000).toISOString(),
    cause: { source: 'dispatch', class: 'transient', retries: 0 },
  };
  writeFileSync(join(home, 'agy-health.json'), JSON.stringify(neon));
  writeFileSync(join(home, 'grok-health.json'), JSON.stringify(neon));
  const run = (...args: string[]) =>
    Bun.spawnSync(
      [process.execPath, '--no-env-file', join(import.meta.dir, '../src/cli.ts'), ...args],
      {
        cwd: home,
        env: {
          HOME: home,
          TMPDIR: home,
          ARCHON_HOME: home,
          SUPERAGENT_HOME: home,
          PATH: '/usr/bin:/bin',
          SA_ARCHON_BIN: '/usr/bin/true',
          GIT_CONFIG_NOSYSTEM: '1',
          SUPERAGENT_RELAY_QUOTA: 'off',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      }
    ).stdout.toString();
  const modelsText = run('models');
  expect(modelsText).toMatch(/Neon 冷却至 .*，跳过 Neon 候选/);
  expect(modelsText).toContain('Neon 不可派发：找不到 agy 可执行文件');
  expect(modelsText).toMatch(/Grok 冷却至 .*，跳过 Grok 候选/);
  expect(modelsText).toContain('Grok 不可派发：找不到 grok 可执行文件');
  const modelsJson = JSON.parse(run('models', '--json'));
  expect(modelsJson.route_state.agy).toEqual(neon);
  expect(modelsJson.route_state.grok).toEqual(neon);
  expect(modelsJson.grok_launch_problem).toContain('找不到 grok 可执行文件');
  for (const flags of [[], ['--json']]) {
    const healthJson = JSON.parse(run('health', ...flags));
    expect(healthJson.neon_health).toEqual(neon);
    expect(healthJson.grok_health).toEqual(neon);
  }
});

test('health 保留 doctor 全部 ✗ 诊断行，且有 GITHUB_TOKEN 时隔离 GH_CONFIG_DIR', () => {
  const home = tmp(),
    doctorStub = join(home, 'archon-stub'),
    envLog = join(home, 'doctor-gh-dir');
  writeFileSync(
    doctorStub,
    `#!/bin/sh
printf '%s' "$GH_CONFIG_DIR" > ${JSON.stringify(envLog)}
cat <<'EOF'
✗ Database: unreachable (sqlite)
✗ Workspace: not writable
${Array.from({ length: 15 }, (_, i) => `✓ Check ${i + 1}: ok`).join('\n')}
2 check(s) failed. Run \`archon setup\` to reconfigure.
{"level":40,"msg":"doctor.run_failed"}
EOF
exit 1
`
  );
  chmodSync(doctorStub, 0o755);
  const res = Bun.spawnSync(
    [process.execPath, '--no-env-file', join(import.meta.dir, '../src/cli.ts'), 'health', '--json'],
    {
      cwd: home,
      env: {
        HOME: home,
        TMPDIR: home,
        ARCHON_HOME: home,
        SUPERAGENT_HOME: home,
        PATH: '/usr/bin:/bin',
        SA_ARCHON_BIN: doctorStub,
        GITHUB_TOKEN: 'test-token',
        GIT_CONFIG_NOSYSTEM: '1',
        SUPERAGENT_RELAY_QUOTA: 'off',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );
  expect(res.exitCode).not.toBe(0);
  const payload = JSON.parse(res.stdout.toString());
  expect(payload.ok).toBe(false);
  expect(payload.doctor).toContain('✗ Database: unreachable (sqlite)');
  expect(payload.doctor).toContain('✗ Workspace: not writable');
  expect(payload.doctor).toContain('2 check(s) failed.');
  expect(Bun.file(envLog).size).toBeGreaterThan(0);
});

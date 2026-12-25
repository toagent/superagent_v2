import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  acceptanceExecutable,
  invalidScopePath,
  provisionEnvironment,
} from '../templates/.archon/scripts/env-precheck';
import { prepareEnvironment } from '../templates/.archon/scripts/sa-check';
import type { Plan } from '../src/plan';
import { fixturePlan, tmp } from './helpers';

test('unowned checkout ignores a missing dependency record without installing', async () => {
  const root = tmp(),
    log = join(root, 'environment.log'),
    record = join(root, 'node_modules', '.sa-deps.sha256');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ packageManager: 'bun@1', dependencies: { example: '1' } })
  );
  writeFileSync(join(root, 'bun.lock'), 'one');
  expect(
    await prepareEnvironment(root, { environment: [], packages: [] }, log, false)
  ).toMatchObject({ ok: false, failed: ['env-precheck'] });
  mkdirSync(join(root, 'node_modules'));
  const result = await prepareEnvironment(root, { environment: [], packages: [] }, log, false);
  expect(result).toMatchObject({
    ok: true,
    failed: [],
    failures: [],
    precheck: { ok: true, failures: [] },
    provisioned: [],
  });
  expect(result.notes).toEqual([
    'Dependency record is missing or stale, but this run does not own the checkout; automatic install skipped.',
  ]);
  expect(existsSync(record)).toBe(false);
});

test('dependency lock change reinstalls once and refreshes the record', async () => {
  const root = tmp(),
    bin = join(root, 'bin'),
    calls = join(root, 'calls');
  mkdirSync(bin);
  mkdirSync(join(root, 'node_modules'));
  mkdirSync(join(root, 'packages/a'), { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ packageManager: 'bun@1', workspaces: ['packages/*'] })
  );
  writeFileSync(join(root, 'packages/a/package.json'), '{"dependencies":{"a":"1"}}');
  writeFileSync(join(root, 'bun.lock'), 'one');
  writeFileSync(join(bin, 'bun'), `#!/bin/sh\necho "$*" >> '${calls}'\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    expect((await provisionEnvironment(root)).environment.ok).toBe(true);
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(['install --frozen-lockfile']);
    expect((await provisionEnvironment(root)).provisioned).toEqual([]);
    writeFileSync(join(root, 'bun.lock'), 'two');
    const changed = await provisionEnvironment(root);
    expect(changed.environment.ok).toBe(true);
    expect(changed.provisioned.map(entry => entry.cmd)).toEqual(['bun install --frozen-lockfile']);
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(2);
  } finally {
    process.env.PATH = path;
  }
});

test('static acceptance checks the executable without running it and rejects escaping scopes', async () => {
  const root = tmp();
  const executable = join(root, 'check');
  writeFileSync(executable, '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  expect(acceptanceExecutable(root, 'cd . && FOO=bar ./check')).toBeUndefined();
  expect(acceptanceExecutable(root, '   ')).toBeDefined();
  expect(acceptanceExecutable(root, 'env ./missing')).toBe('./missing');
  expect(acceptanceExecutable(root, 'command -v bun')).toBeUndefined();
  expect(acceptanceExecutable(root, 'FOO=$(git rev-parse HEAD) ./check')).toBeUndefined();
  for (const path of ['/tmp/out', 'src/../out', '.git/config', 'src/_private/x'])
    expect(invalidScopePath(path)).toBeTrue();
  expect(invalidScopePath('src/**/*.ts')).toBeFalse();
  const plan = JSON.parse(readFileSync(fixturePlan(root, root), 'utf8')) as Plan;
  plan.packages[0].accept[0].cmd = './missing';
  plan.packages[0].scope.write = ['../outside'];
  plan.environment = [{ cmd: 'touch ran', timeout_s: 1 }];
  const prepared = await prepareEnvironment(root, plan, join(root, 'environment.log'), true, true);
  expect(prepared).toMatchObject({
    ok: false,
    failed: ['env-precheck'],
    precheck: {
      failures: [
        { evidence: '[core] accept[0]: missing executable ./missing' },
        { evidence: '[core] invalid scope path: ../outside' },
      ],
    },
    provisioned: [],
  });
  expect(existsSync(join(root, 'ran'))).toBeFalse();
});

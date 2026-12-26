import { expect, test } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  acceptanceExecutable,
  envPrecheck,
  invalidScopePath,
  provisionEnvironment,
  worktreeBinPath,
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

test('symlinked node_modules trusts matching source digest and unlinks before local reinstall', async () => {
  const root = tmp(),
    main = join(root, 'main'),
    wt = join(root, 'wt'),
    bin = join(root, 'bin');
  mkdirSync(bin);
  for (const dir of [main, wt]) {
    mkdirSync(join(dir, 'packages/a'), { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ packageManager: 'bun@1', workspaces: ['packages/*'] })
    );
    writeFileSync(join(dir, 'packages/a/package.json'), '{"dependencies":{"a":"1"}}');
    writeFileSync(join(dir, 'bun.lock'), 'one');
  }
  mkdirSync(join(main, 'node_modules'));
  mkdirSync(join(main, 'packages/a/node_modules'));
  writeFileSync(join(main, 'node_modules/origin'), 'main');
  symlinkSync(join(main, 'node_modules'), join(wt, 'node_modules'), 'dir');
  symlinkSync(join(main, 'packages/a/node_modules'), join(wt, 'packages/a/node_modules'), 'dir');
  expect(envPrecheck(wt).ok).toBe(true);
  expect(existsSync(join(main, 'node_modules/.sa-deps.sha256'))).toBe(false);
  writeFileSync(join(wt, 'bun.lock'), 'two');
  expect(envPrecheck(wt)).toMatchObject({
    ok: false,
    failures: [{ reason: 'dependency_record_stale' }],
  });
  writeFileSync(
    join(bin, 'bun'),
    '#!/bin/sh\nmkdir -p node_modules && echo local > node_modules/wt-local\n',
    { mode: 0o755 }
  );
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}:${prevPath}`;
  try {
    expect((await provisionEnvironment(wt)).environment.ok).toBe(true);
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(false);
    expect(
      lstatSync(join(wt, 'packages/a/node_modules'), { throwIfNoEntry: false })
    ).toBeUndefined();
    expect([
      existsSync(join(wt, 'node_modules/.sa-deps.sha256')),
      existsSync(join(main, 'node_modules/.sa-deps.sha256')),
      existsSync(join(main, 'node_modules/wt-local')),
    ]).toEqual([true, false, false]);
    expect(readFileSync(join(main, 'node_modules/origin'), 'utf8')).toBe('main');
  } finally {
    process.env.PATH = prevPath;
  }
});

test('worktreeBinPath and acceptanceExecutable resolve root and cd subdir virtual-env bins', () => {
  const root = tmp(),
    sub = join(root, 'backend'),
    prevPath = process.env.PATH;
  for (const p of ['.venv/bin', 'node_modules/.bin', 'backend/venv/bin'])
    mkdirSync(join(root, p), { recursive: true });
  for (const [rel, name] of [
    ['.venv/bin', 'sa-fake-pytest'],
    ['node_modules/.bin', 'sa-fake-tsc'],
    ['backend/venv/bin', 'sa-fake-ruff'],
  ])
    writeFileSync(join(root, rel, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  expect(worktreeBinPath(sub, '/usr/bin', root).split(':').slice(0, 3)).toEqual([
    join(sub, 'venv/bin'),
    join(root, '.venv/bin'),
    join(root, 'node_modules/.bin'),
  ]);
  process.env.PATH = '/usr/bin:/bin';
  try {
    for (const cmd of [
      'sa-fake-pytest tests/',
      'cd backend && sa-fake-ruff check .',
      'cd backend && sa-fake-pytest tests/',
      'cd backend && sa-fake-tsc --noEmit',
    ])
      expect(acceptanceExecutable(root, cmd)).toBeUndefined();
    expect(acceptanceExecutable(root, 'cd backend && sa-fake-missing')).toBe('sa-fake-missing');
  } finally {
    process.env.PATH = prevPath;
  }
});

import { expect, test } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  excludeCodegraph,
  excludeWorktreeSharedPaths,
  publish,
  refreshCodegraphIndex,
} from '../src/integration';
import { createSuperagentWorkspaceHook } from '../src/spi/workspace-lifecycle';
import { gitRepo, sh, tmp } from './helpers';

const hook = createSuperagentWorkspaceHook();
test('shares the index without dirtying the worktree and unlinks it safely', async () => {
  const repo = gitRepo(tmp());
  const index = join(repo, '.codegraph');
  const worktree = join(repo, '../linked tree');
  const link = join(worktree, '.codegraph');
  mkdirSync(index);
  writeFileSync(join(index, 'graph.db'), 'index');
  sh('git worktree add --detach "../linked tree"', repo);
  await hook.afterCreate?.(worktree);
  await hook.afterCreate?.(worktree);
  expect(readlinkSync(link)).toBe(index);
  expect(readFileSync(join(link, 'graph.db'), 'utf8')).toBe('index');
  expect(sh('git status --porcelain=v1 -z --untracked-files=all', worktree)).toBe('');
  await hook.beforeRemove?.(worktree);
  await hook.beforeRemove?.(worktree);
  expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
  expect(readFileSync(join(index, 'graph.db'), 'utf8')).toBe('index');
});

test('skips a missing index, the primary checkout and an occupied destination', async () => {
  const repo = gitRepo(tmp());
  const worktree = join(repo, '../linked');
  const index = join(repo, '.codegraph');
  const link = join(worktree, '.codegraph');
  sh('git worktree add --detach ../linked', repo);
  await hook.afterCreate?.(worktree);
  expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
  mkdirSync(index);
  await hook.afterCreate?.(repo);
  await hook.beforeRemove?.(repo);
  symlinkSync('missing-target', link, 'dir');
  await hook.afterCreate?.(worktree);
  expect(readlinkSync(link)).toBe('missing-target');
  expect(lstatSync(index).isDirectory()).toBe(true);
});

const withBin = async (bin: string, fn: () => unknown) => {
  const prev = process.env.SA_CODEGRAPH_BIN;
  process.env.SA_CODEGRAPH_BIN = bin;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env.SA_CODEGRAPH_BIN;
    else process.env.SA_CODEGRAPH_BIN = prev;
  }
};

// prettier-ignore
test('publish triggers non-blocking codegraph sync for a primary repo with .codegraph', async () => {
  const root = tmp(), repo = gitRepo(root), worktree = join(root, 'run');
  const log = join(root, 'cg.log'), bin = join(root, 'fake-cg.sh');
  mkdirSync(join(repo, '.codegraph')); writeFileSync(join(repo, '.codegraph/graph.db'), 'index');
  excludeCodegraph(repo); sh(`git worktree add -qb sa/cg '${worktree}'`, repo);
  writeFileSync(join(worktree, 'f.txt'), 'ok\n'); sh('git add f.txt && git commit -qm feat', worktree);
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" > '${log}.tmp' && mv '${log}.tmp' '${log}'\n`, { mode: 0o755 });
  await withBin(bin, async () => {
    const tip = sh('git rev-parse main', repo).trim();
    expect(publish({ worktree, target: { checkout: repo, branch: 'main' }, task: 't1', contract: 'c', evidence: root, receipt: join(root, 'r.json'), review: { required: false }, fence: () => undefined }, { target_tip: tip }).status).toBe('published');
    for (let i = 0; i < 100 && !existsSync(log); i++) await Bun.sleep(20);
    expect(readFileSync(log, 'utf8').trim()).toBe(`sync ${repo}`);
  });
});

// prettier-ignore
test('refreshCodegraphIndex skips missing dir, symlink, off mode and missing binary', async () => {
  const root = tmp(), repo = gitRepo(root), linked = join(root, 'linked'), nonExec = join(root, 'noexec');
  mkdirSync(linked); writeFileSync(nonExec, '#!/bin/sh\n');
  expect([refreshCodegraphIndex(''), refreshCodegraphIndex(repo)]).toEqual([false, false]);
  mkdirSync(join(repo, '.codegraph')); symlinkSync(join(repo, '.codegraph'), join(linked, '.codegraph'), 'dir');
  for (const bin of ['off', join(root, 'missing-bin'), nonExec])
    await withBin(bin, () => expect(refreshCodegraphIndex(repo)).toBe(false));
  await withBin('/bin/sh', () => expect(refreshCodegraphIndex(linked)).toBe(false));
});

test('links root and subdir deps without dirtying, skips tracked/.env, and unlinks safely', async () => {
  const repo = gitRepo(tmp()),
    worktree = join(repo, '../linked-deps'),
    ext = join(tmp(), 'ext');
  mkdirSync(join(repo, 'web'), { recursive: true });
  mkdirSync(join(repo, 'tracked-pkg/node_modules'), { recursive: true });
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(repo, 'web/index.ts'), 'export {};\n');
  writeFileSync(join(repo, 'tracked-pkg/node_modules/keep.js'), 'tracked\n');
  sh('git add web/index.ts tracked-pkg/node_modules/keep.js && git commit -qm subdirs', repo);
  for (const dir of ['node_modules', '.venv', 'web/node_modules', 'web/venv']) {
    mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, dir, 'marker'), dir);
  }
  symlinkSync(ext, join(repo, 'venv'), 'dir');
  writeFileSync(join(repo, '.env'), 'SECRET=1\n');
  sh(`git worktree add --detach '${worktree}'`, repo);
  rmSync(join(worktree, 'tracked-pkg/node_modules'), { recursive: true, force: true });
  excludeWorktreeSharedPaths(repo);
  const exclude = readFileSync(
    sh('git rev-parse --path-format=absolute --git-path info/exclude', repo).trim(),
    'utf8'
  ).split(/\r?\n/);
  for (const p of [
    '.codegraph',
    '.codegraph/',
    'node_modules',
    'node_modules/',
    '.venv',
    '.venv/',
    'venv',
    'venv/',
  ])
    expect(exclude).toContain(p);
  await hook.afterCreate?.(worktree);
  for (const dir of ['node_modules', '.venv', 'web/node_modules', 'web/venv'])
    expect(readlinkSync(join(worktree, dir))).toBe(join(repo, dir));
  for (const skip of ['.env', 'venv', 'tracked-pkg/node_modules'])
    expect(lstatSync(join(worktree, skip), { throwIfNoEntry: false })).toBeUndefined();
  expect(sh('git status --porcelain=v1 -z --untracked-files=all', worktree)).toBe(
    ' D tracked-pkg/node_modules/keep.js\0'
  );
  rmSync(join(worktree, 'web/venv'));
  mkdirSync(join(worktree, 'web/venv'));
  writeFileSync(join(worktree, 'web/venv/local'), 'keep');
  await hook.beforeRemove?.(worktree);
  for (const dir of ['node_modules', '.venv', 'web/node_modules']) {
    expect(lstatSync(join(worktree, dir), { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(join(repo, dir, 'marker'), 'utf8')).toBe(dir);
  }
  expect(readFileSync(join(worktree, 'web/venv/local'), 'utf8')).toBe('keep');
});

// prettier-ignore
test('links and unlinks workspace level-2 package deps from main package.json', async () => {
  const repo = gitRepo(tmp()), worktree = join(repo, '../linked-ws-deps');
  const linked = ['packages/server/node_modules', 'packages/server/.venv', 'apps/web/venv'];
  const skipped = ['packages/skip/node_modules', 'other/pkg/node_modules'];
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ workspaces: ['packages/*', 'apps/*', '!packages/skip'] }));
  for (const f of ['packages/server/a.ts', 'apps/web/a.ts', 'packages/skip/a.ts', 'packages/tracked/node_modules/keep.js', 'other/pkg/a.ts']) {
    mkdirSync(join(repo, f, '..'), { recursive: true });
    writeFileSync(join(repo, f), 'ok\n');
  }
  sh('git add package.json packages apps other && git commit -qm workspaces', repo);
  for (const d of [...linked, ...skipped]) {
    mkdirSync(join(repo, d), { recursive: true });
    writeFileSync(join(repo, d, 'marker'), d);
  }
  sh(`git worktree add --detach '${worktree}'`, repo);
  rmSync(join(worktree, 'packages/tracked/node_modules'), { recursive: true, force: true });
  await hook.afterCreate?.(worktree);
  await hook.afterCreate?.(worktree);
  for (const d of linked) expect(readlinkSync(join(worktree, d))).toBe(join(repo, d));
  for (const s of [...skipped, 'packages/tracked/node_modules'])
    expect(lstatSync(join(worktree, s), { throwIfNoEntry: false })).toBeUndefined();
  expect(sh('git status --porcelain=v1 -z --untracked-files=all', worktree)).toBe(' D packages/tracked/node_modules/keep.js\0');
  rmSync(join(worktree, 'packages/server/.venv'));
  mkdirSync(join(worktree, 'packages/server/.venv'));
  writeFileSync(join(worktree, 'packages/server/.venv/local'), 'keep');
  await hook.beforeRemove?.(worktree);
  await hook.beforeRemove?.(worktree);
  for (const d of ['packages/server/node_modules', 'apps/web/venv']) {
    expect(lstatSync(join(worktree, d), { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(join(repo, d, 'marker'), 'utf8')).toBe(d);
  }
  expect(readFileSync(join(worktree, 'packages/server/.venv/local'), 'utf8')).toBe('keep');
  writeFileSync(join(repo, 'package.json'), '{bad');
  await hook.afterCreate?.(worktree);
  expect(lstatSync(join(worktree, 'packages/server/node_modules'), { throwIfNoEntry: false })).toBeUndefined();
});

import { expect, test } from 'bun:test';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { excludeWorktreeSharedPaths } from '../src/integration';
import { createSuperagentWorkspaceHook } from '../src/spi/workspace-lifecycle';
import { gitRepo, sh, tmp } from './helpers';

const hook = createSuperagentWorkspaceHook();
test('does not link a local codegraph index and keeps dependency links', async () => {
  const repo = gitRepo(tmp());
  const index = join(repo, '.codegraph');
  const worktree = join(repo, '../linked tree');
  mkdirSync(index);
  writeFileSync(join(index, 'graph.db'), 'index');
  sh('git worktree add --detach "../linked tree"', repo);
  await hook.afterCreate?.(worktree);
  expect(lstatSync(join(worktree, '.codegraph'), { throwIfNoEntry: false })).toBeUndefined();
  await hook.beforeRemove?.(worktree);
  expect(readFileSync(join(index, 'graph.db'), 'utf8')).toBe('index');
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
  for (const p of ['node_modules', 'node_modules/', '.venv', '.venv/', 'venv', 'venv/'])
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

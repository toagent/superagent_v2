import { expect, test } from 'bun:test';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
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

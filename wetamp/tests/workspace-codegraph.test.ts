import { expect, test } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { excludeCodegraph, publish, refreshCodegraphIndex } from '../src/integration';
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

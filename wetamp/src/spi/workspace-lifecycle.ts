import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceLifecycleHook } from '@archon/isolation/spi';
import { excludeWorktreeSharedPaths } from '../integration';

const SHARED_DEPENDENCY_DIRS = ['node_modules', '.venv', 'venv'] as const;
const ROOT_SHARED_DIRS = ['.codegraph', ...SHARED_DEPENDENCY_DIRS] as const;
const SKIP_SUBDIRS = new Set<string>(['.git', ...ROOT_SHARED_DIRS]);

function isUntracked(workingPath: string, rel: string): boolean {
  const tracked = Bun.spawnSync(['git', '-C', workingPath, 'ls-files', '--', rel], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 5_000,
  });
  return tracked.exitCode === 0 && tracked.stdout.toString().trim() === '';
}

function linkSharedPaths(workingPath: string): void {
  try {
    const result = Bun.spawnSync(
      ['git', '-C', workingPath, 'worktree', 'list', '--porcelain', '-z'],
      { stdout: 'pipe', stderr: 'pipe', timeout: 5_000 }
    );
    const first = result.stdout.toString().split('\0', 1)[0];
    if (result.exitCode !== 0 || !first.startsWith('worktree ')) return;
    const mainRepo = first.slice('worktree '.length);
    if (realpathSync(mainRepo) === realpathSync(workingPath)) return;

    const candidates: string[] = [...ROOT_SHARED_DIRS];
    for (const entry of readdirSync(workingPath, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_SUBDIRS.has(entry.name)) continue;
      if (!lstatSync(join(mainRepo, entry.name), { throwIfNoEntry: false })?.isDirectory())
        continue;
      for (const name of SHARED_DEPENDENCY_DIRS) candidates.push(`${entry.name}/${name}`);
    }

    let excluded = false;
    for (const rel of candidates) {
      const source = join(mainRepo, rel);
      const target = join(workingPath, rel);
      if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (lstatSync(target, { throwIfNoEntry: false })) continue;
      if (rel !== '.codegraph' && !isUntracked(workingPath, rel)) continue;
      if (!excluded) {
        excludeWorktreeSharedPaths(workingPath);
        excluded = true;
      }
      symlinkSync(source, target, 'dir');
    }
  } catch (error) {
    console.warn('workspace hook: cannot share worktree paths', error);
  }
}

function unlinkSharedPaths(workingPath: string): void {
  const unlinkIfSymlink = (path: string) => {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(path);
  };
  for (const name of ROOT_SHARED_DIRS) unlinkIfSymlink(join(workingPath, name));
  if (!statSync(workingPath, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of readdirSync(workingPath, { withFileTypes: true })) {
    if (!entry.isDirectory() || SKIP_SUBDIRS.has(entry.name)) continue;
    for (const name of SHARED_DEPENDENCY_DIRS) unlinkIfSymlink(join(workingPath, entry.name, name));
  }
}

export interface SuperagentWorkspaceHookOptions {
  onAfterCreate?: (workingPath: string) => Promise<void> | void;
  onBeforeRemove?: (workingPath: string) => Promise<void> | void;
}
export const createSuperagentWorkspaceHook = (
  options: SuperagentWorkspaceHookOptions = {}
): WorkspaceLifecycleHook => ({
  async afterCreate(workingPath) {
    if (!workingPath || !existsSync(workingPath))
      throw new Error(`workspace hook: working path missing (${workingPath})`);
    linkSharedPaths(workingPath);
    await options.onAfterCreate?.(workingPath);
  },
  async beforeRemove(workingPath) {
    if (!workingPath) throw new Error('workspace hook: working path missing');
    unlinkSharedPaths(workingPath);
    await options.onBeforeRemove?.(workingPath);
  },
});

import { existsSync, lstatSync, realpathSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceLifecycleHook } from '@archon/isolation/spi';
import { excludeCodegraph } from '../integration';

function linkCodegraph(workingPath: string): void {
  const link = join(workingPath, '.codegraph');
  try {
    if (lstatSync(link, { throwIfNoEntry: false })) return;
    const result = Bun.spawnSync(
      ['git', '-C', workingPath, 'worktree', 'list', '--porcelain', '-z'],
      { stdout: 'pipe', stderr: 'pipe', timeout: 5_000 }
    );
    const first = result.stdout.toString().split('\0', 1)[0];
    if (result.exitCode !== 0 || !first.startsWith('worktree ')) return;
    const mainRepo = first.slice('worktree '.length);
    if (mainRepo === realpathSync(workingPath)) return;
    const index = join(mainRepo, '.codegraph');
    if (!statSync(index, { throwIfNoEntry: false })?.isDirectory()) return;
    excludeCodegraph(workingPath);
    symlinkSync(index, link, 'dir');
  } catch (error) {
    console.warn('workspace hook: cannot share .codegraph', error);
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
    linkCodegraph(workingPath);
    await options.onAfterCreate?.(workingPath);
  },
  async beforeRemove(workingPath) {
    if (!workingPath) throw new Error('workspace hook: working path missing');
    const link = join(workingPath, '.codegraph');
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link);
    await options.onBeforeRemove?.(workingPath);
  },
});

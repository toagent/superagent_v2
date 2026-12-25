import { existsSync } from 'node:fs';
import type { WorkspaceLifecycleHook } from '@archon/isolation/spi';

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
    await options.onAfterCreate?.(workingPath);
  },
  async beforeRemove(workingPath) {
    if (!workingPath) throw new Error('workspace hook: working path missing');
    await options.onBeforeRemove?.(workingPath);
  },
});

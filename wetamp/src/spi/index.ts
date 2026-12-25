import { configureWorktreeIsolation } from '@archon/core/workflows/worktree-setup';
import * as registry from '@archon/providers/registry';
import type { WorkflowDeps } from '@archon/workflows/deps';
import { configurePolicyDispatchDefaults } from '@archon/workflows/policy-dispatch';
import { configureAttemptIndexPath } from '@archon/workflows/provider-attempts';
import { createSuperagentDynamicLoopController } from './dynamic-loop';
import { createSuperagentLeaseStore } from './execution-lease-store';
import * as nodeExec from './node-execution';
import {
  SUPERAGENT_ATTEMPT_PROVIDERS,
  SUPERAGENT_DISPATCH_PROVIDERS,
  superagentAttemptIndexPath,
} from './policy-attempts';
import * as dispatch from './provider-dispatch';
import { createSuperagentWorkspaceHook } from './workspace-lifecycle';

let activeBundle: ReturnType<typeof buildBundle> | undefined;
let isolationConfigured = false;
const buildBundle = () => ({
  dispatchMiddleware: dispatch.createSuperagentDispatchMiddleware(),
  leaseStore: createSuperagentLeaseStore(),
  subprocessRunner: nodeExec.createSuperagentSubprocessRunner(),
  nodeExecutionInterceptor: nodeExec.createSuperagentNodeInterceptor(),
  dynamicLoopController: createSuperagentDynamicLoopController(),
  workspaceLifecycleHook: createSuperagentWorkspaceHook(),
});
export type SuperagentSpiBundle = Readonly<ReturnType<typeof buildBundle>>;

/** 幂等单点装配全部 5 组 superagent SPI；registry 被清空时可安全重装。 */
export function installSuperagentSpi(): SuperagentSpiBundle {
  dispatch.registerSuperagentProviders();
  configureAttemptIndexPath(superagentAttemptIndexPath);
  configurePolicyDispatchDefaults({
    warningPrefix: 'superagent',
    tracksReroutes: p => p === 'codex',
    attemptOptions: {
      allowedProviders: SUPERAGENT_ATTEMPT_PROVIDERS,
      dispatchProviders: SUPERAGENT_DISPATCH_PROVIDERS,
    },
  });
  const spi = (activeBundle ??= buildBundle());
  if (!registry.getDispatchMiddlewares().includes(spi.dispatchMiddleware))
    registry.registerDispatchMiddleware(spi.dispatchMiddleware);
  if (!isolationConfigured) {
    configureWorktreeIsolation(spi.workspaceLifecycleHook);
    isolationConfigured = true;
  }
  return spi;
}

/** 将非全局 SPI 挂入 WorkflowDeps；dispatch 已走全局注册表避免双包。 */
export const applySuperagentWorkflowDeps = <T extends WorkflowDeps>(
  deps: T,
  spi = installSuperagentSpi()
): T => ({
  ...deps,
  subprocessRunner: deps.subprocessRunner ?? spi.subprocessRunner,
  nodeExecutionInterceptor: deps.nodeExecutionInterceptor ?? spi.nodeExecutionInterceptor,
  dynamicLoopController: deps.dynamicLoopController ?? spi.dynamicLoopController,
});

export * from './policy-attempts';
export * from './launch-policy';
export * from './provider-dispatch';
export * from './execution-lease-store';
export * from './node-execution';
export * from './dynamic-loop';
export * from './workspace-lifecycle';

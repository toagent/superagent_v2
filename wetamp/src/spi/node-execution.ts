import { runStreamingSubprocess } from '@archon/workflows/subprocess-output';
import type { NodeExecutionInterceptor, SubprocessRunner } from '@archon/workflows/spi';

export const createSuperagentSubprocessRunner = (): SubprocessRunner => runStreamingSubprocess;
export const createSuperagentNodeInterceptor = (
  hooks: NodeExecutionInterceptor = {}
): NodeExecutionInterceptor => ({ ...hooks });

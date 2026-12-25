import type { StreamingSubprocessOptions, StreamedOutput } from '../subprocess-output';
import type { ProviderEvent } from '@archon/provider-contract';
import type { DagNode } from '../schemas';

export type SubprocessRunner = (options: StreamingSubprocessOptions) => Promise<{
  stdout: StreamedOutput;
  stderr: StreamedOutput;
}>;
export interface NodeExecutionInterceptor {
  beforeNode?(runId: string, node: DagNode): Promise<void>;
  onProviderEvent?(runId: string, nodeId: string, event: ProviderEvent): Promise<void>;
}

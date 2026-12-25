import type { LoopNode, LoopGroupNode } from '../schemas';
import type { NodeExecutionResult } from '../node-record-serialization';

export interface DynamicLoopController {
  appliesTo(node: LoopNode | LoopGroupNode): boolean;
  execute(
    context: {
      runId: string;
      cwd: string;
      node: LoopNode | LoopGroupNode;
    },
    next: () => Promise<NodeExecutionResult>
  ): Promise<NodeExecutionResult>;
}

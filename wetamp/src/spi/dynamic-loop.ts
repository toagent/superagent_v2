import type { DynamicLoopController } from '@archon/workflows/spi';

export interface SuperagentLoopOptions {
  matchNodeId?: (id: string) => boolean;
  onExecute?: DynamicLoopController['execute'];
}
export const createSuperagentDynamicLoopController = (
  options: SuperagentLoopOptions = {}
): DynamicLoopController => {
  const match = options.matchNodeId ?? (id => id.startsWith('review-loop-'));
  return {
    appliesTo: node => match(node.id),
    execute: (context, next) => (options.onExecute ? options.onExecute(context, next) : next()),
  };
};

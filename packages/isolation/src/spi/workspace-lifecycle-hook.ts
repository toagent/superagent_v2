export interface WorkspaceLifecycleHook {
  afterCreate?(workingPath: string): Promise<void>;
  beforeRemove?(workingPath: string): Promise<void>;
}

import * as kernel from '@archon/providers/launch-policy';
export { CLAUDE_EFFORTS, codexCliConfig, roleCommandArgs } from '@archon/providers/launch-policy';
export type { LaunchPolicy } from '@archon/providers/launch-policy';

export const SUPERAGENT_CLAUDE_LAUNCH = {
  permissionMode: 'bypassPermissions',
  allowDangerouslySkipPermissions: true,
} as const;
export const SUPERAGENT_CODEX_DEFAULTS = {
  sandbox_mode: 'danger-full-access',
  approval_policy: 'never',
} as const;

export const withSuperagentLaunchPolicy = (p: kernel.LaunchPolicy): kernel.LaunchPolicy => ({
  ...p,
  claude: { ...SUPERAGENT_CLAUDE_LAUNCH, ...p.claude },
  codexDefaults: { ...SUPERAGENT_CODEX_DEFAULTS, ...p.codexDefaults },
});
export const claudeLaunchPolicy = (p: kernel.LaunchPolicy) =>
  kernel.claudeLaunchPolicy(withSuperagentLaunchPolicy(p));
export const workflowLaunchPolicy = (p: kernel.LaunchPolicy, provider: 'claude' | 'codex') =>
  kernel.workflowLaunchPolicy(withSuperagentLaunchPolicy(p), provider);
export const prepareRoleCommand = (
  cmd: string[],
  provider: 'claude' | 'codex',
  model: string,
  p: kernel.LaunchPolicy,
  cwd: string
): Promise<string[]> =>
  kernel.prepareRoleCommand(cmd, provider, model, withSuperagentLaunchPolicy(p), cwd);

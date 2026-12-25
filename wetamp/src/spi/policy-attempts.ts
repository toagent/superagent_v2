import { join } from 'node:path';
import * as kernel from '@archon/workflows/provider-attempts';
export { budgetReason, validAttemptTokens } from '@archon/workflows/provider-attempts';
export type { PolicyBudget } from '@archon/workflows/provider-attempts';

export const SUPERAGENT_DISPATCH_PROVIDERS = ['codex', 'claude', 'agy'] as const;
export type DispatchProvider = (typeof SUPERAGENT_DISPATCH_PROVIDERS)[number];
export const SUPERAGENT_ATTEMPT_PROVIDERS = [...SUPERAGENT_DISPATCH_PROVIDERS, 'gemini'] as const;
export type AttemptProvider = (typeof SUPERAGENT_ATTEMPT_PROVIDERS)[number];
export type PolicyAttempt = kernel.PolicyAttempt<AttemptProvider, DispatchProvider>;

const OPTS = {
  allowedProviders: SUPERAGENT_ATTEMPT_PROVIDERS,
  dispatchProviders: SUPERAGENT_DISPATCH_PROVIDERS,
};
export const superagentAttemptIndexPath = (): string | undefined =>
  process.env.SUPERAGENT_HOME ? join(process.env.SUPERAGENT_HOME, 'state.db') : undefined;
export const readPolicyAttempts = (dir: string): PolicyAttempt[] =>
  kernel.readPolicyAttempts(dir, OPTS) as PolicyAttempt[];
export function indexPolicyAttempts(
  dir: string,
  list: PolicyAttempt[],
  mirror?: () => void,
  path = superagentAttemptIndexPath()
): void {
  kernel.indexPolicyAttempts(dir, list, mirror, path);
}
export function writePolicyAttempts(dir: string, list: PolicyAttempt[]): void {
  kernel.writePolicyAttempts(dir, list, { indexPath: superagentAttemptIndexPath() });
}

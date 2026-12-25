// Self-contained provider attempt ledger; only node: built-ins and type imports are allowed.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createRequire } from 'node:module';
import type { ProviderFailureClass, TokenUsage } from '@archon/provider-contract';

export type DispatchProvider = string;

export interface PolicyAttemptOptions {
  allowedProviders?: readonly string[];
  dispatchProviders?: readonly string[];
  indexPath?: string | null;
}

/** One run has one engine owner; its provider wrapper writes before dispatch and after settlement. */
export interface PolicyAttempt<
  AttemptProvider extends string = string,
  Dispatch extends string = DispatchProvider,
> {
  id: string;
  node: string;
  provider: AttemptProvider;
  model: string;
  resolved?: string;
  rerouted_models?: string[]; // Optional provider reroute tracking reservation; absent on untracked legacy attempts.
  status: 'started' | 'completed' | 'failed';
  tokens?: TokenUsage;
  failure?: ProviderFailureClass;
  failed_before_tools?: true; // Ordered dispatch saw a retryable failure before any tool event.
  cooldown_until?: number;
  reassignment?: {
    node: string;
    from: Dispatch;
    to: Dispatch;
  } & (
    | { reason: 'vendor_failure'; failure: ProviderFailureClass }
    | { reason: 'vendor_unavailable' }
  );
}
const attemptFile = (artifacts: string): string => join(artifacts, 'policy-attempts.json');
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const amount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const matchesProvider = (value: unknown, allowed?: readonly string[]): boolean =>
  typeof value === 'string' && value.length > 0 && (!allowed || allowed.includes(value));
export function validAttemptTokens(tokens: unknown): boolean {
  return (
    tokens === undefined ||
    (record(tokens) &&
      amount(tokens.input) &&
      amount(tokens.output) &&
      (tokens.cacheRead === undefined ||
        (amount(tokens.cacheRead) && tokens.cacheRead <= tokens.input)) &&
      (tokens.cacheWrite === undefined ||
        (amount(tokens.cacheWrite) && tokens.cacheWrite <= tokens.input)))
  );
}
function validAttempt(value: unknown, options?: PolicyAttemptOptions): boolean {
  if (
    !record(value) ||
    typeof value.id !== 'string' ||
    !value.id ||
    typeof value.node !== 'string' ||
    !value.node ||
    typeof value.model !== 'string' ||
    !value.model ||
    !matchesProvider(value.provider, options?.allowedProviders) ||
    !['started', 'completed', 'failed'].includes(String(value.status)) ||
    (value.resolved !== undefined && (typeof value.resolved !== 'string' || !value.resolved)) ||
    (value.rerouted_models !== undefined &&
      (!Array.isArray(value.rerouted_models) ||
        !value.rerouted_models.every(m => typeof m === 'string' && m.length > 0))) ||
    (value.cooldown_until !== undefined && !amount(value.cooldown_until)) ||
    (value.failed_before_tools !== undefined &&
      (value.failed_before_tools !== true || value.status !== 'failed'))
  )
    return false;
  const reassignment = value.reassignment;
  return (
    validAttemptTokens(value.tokens) &&
    (reassignment === undefined ||
      (record(reassignment) &&
        typeof reassignment.node === 'string' &&
        matchesProvider(reassignment.from, options?.dispatchProviders) &&
        matchesProvider(reassignment.to, options?.dispatchProviders) &&
        (reassignment.reason === 'vendor_unavailable' ||
          ((reassignment.reason === undefined || reassignment.reason === 'vendor_failure') &&
            typeof reassignment.failure === 'string' &&
            reassignment.failure.length > 0))))
  );
}
export function readPolicyAttempts(
  artifacts: string,
  options?: PolicyAttemptOptions
): PolicyAttempt[] {
  const file = attemptFile(artifacts);
  if (!existsSync(file)) return [];
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(value)) throw new Error('policy-attempts: expected an array');
  if (!value.every(item => validAttempt(item, options)))
    throw new Error('policy-attempts: invalid attempt record');
  return value.map(attempt => {
    const typed = attempt as PolicyAttempt;
    if (record(attempt) && record(attempt.reassignment) && !attempt.reassignment.reason) {
      const legacy = attempt.reassignment;
      typed.reassignment = {
        node: legacy.node as string,
        from: legacy.from as DispatchProvider,
        to: legacy.to as DispatchProvider,
        reason: 'vendor_failure',
        failure: legacy.failure as ProviderFailureClass,
      };
    }
    return typed;
  });
}
let attemptIndexResolver: (() => string | undefined) | undefined;
export const configureAttemptIndexPath = (resolver?: () => string | undefined): void => {
  attemptIndexResolver = resolver;
};
const resolveAttemptIndexPath = (explicit?: string | null): string | undefined =>
  explicit !== undefined
    ? (explicit ?? undefined)
    : attemptIndexResolver
      ? attemptIndexResolver()
      : (process.env.ARCHON_ATTEMPT_INDEX_DB ??
        (process.env.SUPERAGENT_HOME ? join(process.env.SUPERAGENT_HOME, 'state.db') : undefined));
// The generated wrapper runs in Bun, outside the workspace module tree.
export function indexPolicyAttempts(
  artifacts: string,
  attempts: PolicyAttempt[],
  mirror?: () => void,
  path?: string | null
): void {
  const indexPath = resolveAttemptIndexPath(path);
  if (!indexPath) return mirror?.();
  const { DatabaseSync: databaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
  const db = new databaseSync(indexPath);
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS policy_attempts (
        run_id TEXT NOT NULL, node TEXT NOT NULL, attempt_id TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL,
        tokens_json TEXT, failure TEXT, reassignment_json TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id,node,attempt_id));
      BEGIN IMMEDIATE`);
    const insert = db.prepare(
      "INSERT INTO policy_attempts(run_id,node,attempt_id,provider,model,status,tokens_json,failure,reassignment_json,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,node,attempt_id) DO UPDATE SET provider=excluded.provider,model=excluded.model,status=excluded.status,tokens_json=excluded.tokens_json,failure=excluded.failure,reassignment_json=excluded.reassignment_json,updated_at=excluded.updated_at WHERE policy_attempts.status='started' OR excluded.status!='started'"
    );
    for (const a of attempts)
      insert.run(
        basename(artifacts),
        a.node,
        a.id,
        a.provider,
        a.model,
        a.status,
        JSON.stringify(a.tokens) ?? null,
        a.failure ?? null,
        JSON.stringify(a.reassignment) ?? null,
        new Date().toISOString()
      );
    mirror?.();
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}
export function writePolicyAttempts(
  artifacts: string,
  attempts: PolicyAttempt[],
  options?: Pick<PolicyAttemptOptions, 'indexPath'>
): void {
  const file = attemptFile(artifacts),
    tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(attempts) + '\n', { flag: 'wx' });
  indexPolicyAttempts(
    artifacts,
    attempts,
    () => {
      renameSync(tmp, file);
    },
    options?.indexPath
  );
}

/** Shared observation thresholds for dispatch and the portable delivery gate. */
export interface PolicyBudget {
  launches?: number;
  weighted_tokens: number;
  unlimited_tokens?: true;
}
export function budgetReason(
  limits: PolicyBudget,
  used: { launches: number; weighted_tokens: number; reserve: number },
  beforeLaunch: boolean
): 'budget_launches_exceeded' | 'budget_tokens_exceeded' | null {
  if (
    limits.launches !== undefined &&
    (beforeLaunch ? used.launches >= limits.launches : used.launches > limits.launches)
  )
    return 'budget_launches_exceeded';
  return !limits.unlimited_tokens &&
    used.weighted_tokens + (beforeLaunch ? used.reserve : 0) > limits.weighted_tokens
    ? 'budget_tokens_exceeded'
    : null;
}

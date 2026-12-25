// generate.ts copies this file verbatim into run directories; only node: built-ins and type imports are allowed.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createRequire } from 'node:module';
import type { ProviderFailureClass, TokenUsage } from '@archon/provider-contract';

const dispatchProviders = ['codex', 'claude', 'agy'] as const;
export type DispatchProvider = (typeof dispatchProviders)[number];
const attemptProviders = [...dispatchProviders, 'gemini'] as const;

/** One run has one engine owner; its provider wrapper writes before dispatch and after settlement. */
export interface PolicyAttempt {
  id: string;
  node: string;
  provider: (typeof attemptProviders)[number];
  model: string;
  resolved?: string;
  rerouted_models?: string[]; // Codex tracking reservation; absent on untracked legacy attempts.
  status: 'started' | 'completed' | 'failed';
  tokens?: TokenUsage;
  failure?: ProviderFailureClass;
  failed_before_tools?: true; // Ordered dispatch saw a retryable failure before any tool event.
  cooldown_until?: number;
  reassignment?: {
    node: string;
    from: DispatchProvider;
    to: DispatchProvider;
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
function validAttempt(value: unknown): boolean {
  if (
    !record(value) ||
    typeof value.id !== 'string' ||
    !value.id ||
    typeof value.node !== 'string' ||
    !value.node ||
    typeof value.model !== 'string' ||
    !value.model ||
    !attemptProviders.some(provider => value.provider === provider) ||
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
        dispatchProviders.some(provider => reassignment.from === provider) &&
        dispatchProviders.some(provider => reassignment.to === provider) &&
        (reassignment.reason === 'vendor_unavailable' ||
          ((reassignment.reason === undefined || reassignment.reason === 'vendor_failure') &&
            typeof reassignment.failure === 'string' &&
            reassignment.failure.length > 0))))
  );
}
export function readPolicyAttempts(artifacts: string): PolicyAttempt[] {
  const file = attemptFile(artifacts);
  if (!existsSync(file)) return [];
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(value)) throw new Error('policy-attempts: expected an array');
  if (!value.every(validAttempt)) throw new Error('policy-attempts: invalid attempt record');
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
// The generated wrapper runs in Bun, outside the workspace module tree.
export function indexPolicyAttempts(
  artifacts: string,
  attempts: PolicyAttempt[],
  mirror?: () => void,
  path?: string
): void {
  const home = process.env.SUPERAGENT_HOME;
  if (!home && !path) return mirror?.();
  const { DatabaseSync: databaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
  const db = new databaseSync(path ?? join(home ?? '', 'state.db'));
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
export function writePolicyAttempts(artifacts: string, attempts: PolicyAttempt[]): void {
  const file = attemptFile(artifacts),
    tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(attempts) + '\n', { flag: 'wx' });
  indexPolicyAttempts(artifacts, attempts, () => {
    renameSync(tmp, file);
  });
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

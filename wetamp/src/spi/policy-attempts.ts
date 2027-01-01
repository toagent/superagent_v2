// generate.ts 冻结拷贝至独立运行目录；仅允许 node: 内置模块与 import type，严禁运行时依赖工作区包。
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import type { ProviderFailureClass, TokenUsage } from '@archon/provider-contract';

export const SUPERAGENT_DISPATCH_PROVIDERS = ['codex', 'claude', 'agy', 'grok'] as const;
export type DispatchProvider = (typeof SUPERAGENT_DISPATCH_PROVIDERS)[number];
export const SUPERAGENT_ATTEMPT_PROVIDERS = [...SUPERAGENT_DISPATCH_PROVIDERS, 'gemini'] as const;
export type AttemptProvider = (typeof SUPERAGENT_ATTEMPT_PROVIDERS)[number];

/** 单次运行由单一引擎属主持有，派发前占位、结算后回写。 */
export interface PolicyAttempt {
  id: string;
  node: string;
  provider: AttemptProvider;
  model: string;
  resolved?: string;
  rerouted_models?: string[]; // codex 改路由追踪占位；未追踪的历史记录缺省。
  status: 'started' | 'completed' | 'failed';
  tokens?: TokenUsage;
  failure?: ProviderFailureClass;
  failed_before_tools?: true; // 有序派发在工具事件前遇到可重试失败。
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
const inList = (value: unknown, list: readonly string[]): boolean =>
  typeof value === 'string' && list.includes(value);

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
    !inList(value.provider, SUPERAGENT_ATTEMPT_PROVIDERS) ||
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
        inList(reassignment.from, SUPERAGENT_DISPATCH_PROVIDERS) &&
        inList(reassignment.to, SUPERAGENT_DISPATCH_PROVIDERS) &&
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

export const superagentAttemptIndexPath = (): string | undefined =>
  process.env.SUPERAGENT_HOME ? join(process.env.SUPERAGENT_HOME, 'state.db') : undefined;

// 生成态脚本在工作区模块树之外由 Bun 加载，经 createRequire 动态读取 node:sqlite。
export function indexPolicyAttempts(
  artifacts: string,
  attempts: PolicyAttempt[],
  mirror?: () => void,
  path?: string | null
): void {
  const indexPath = path !== undefined ? (path ?? undefined) : superagentAttemptIndexPath();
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
        a.tokens ? JSON.stringify(a.tokens) : null,
        a.failure ?? null,
        a.reassignment ? JSON.stringify(a.reassignment) : null,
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

/** 派发与便携交付门禁共用的观测阈值。 */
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

// tiers.json → Archon 别名；install 只改自己的键并先备份（Bun.YAML 与 Archon updateGlobalConfig 同法，注释不保留，备份兜底）。
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  copyFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { isEffortRung } from '@archon/provider-contract';
import type { Pkg } from './plan';
import { QUERY_TIMEOUT_MS } from './archon';
import {
  claudeHealthNotice,
  isAgyAvailable,
  readAgyHealth,
  readClaudeHealth,
  type ClaudeHealth,
} from './claude-health';
import type { DispatchProvider } from './spi/policy-attempts';

export const CONSOLES = ['claude', 'codex', 'gemini'] as const;
export type Console = (typeof CONSOLES)[number];
export type CoderShare = Partial<Record<Console, number>>;
type ConsolePools = Record<Exclude<Console, 'gemini'>, string[]> & { gemini?: string[] };

export const consoleForClient = (client: string): Console =>
  client === 'agy' ? 'gemini' : 'claude';

export const usesNeonCoder = (mode?: string): mode is 'single:gemini' => mode === 'single:gemini';

export interface Alias {
  provider: DispatchProvider;
  model: string;
  effort: string;
}
export const WETAMP = join(import.meta.dir, '..');

export const engineTimeZone = (): string => process.env.SUPERAGENT_TIMEZONE ?? 'Asia/Taipei';

let engineClock:
  | { zone: string; clock: Intl.DateTimeFormat; offset: Intl.DateTimeFormat }
  | undefined;
function engineFormatters() {
  const timeZone = engineTimeZone();
  if (engineClock?.zone !== timeZone)
    engineClock = {
      zone: timeZone,
      clock: new Intl.DateTimeFormat('sv-SE', {
        timeZone,
        dateStyle: 'short',
        timeStyle: 'medium',
      }),
      offset: new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' }),
    };
  return engineClock;
}

export const engineDateTime = (at: Date | number): string =>
  Number.isFinite(Number(at)) ? engineFormatters().clock.format(at) : '';

export const engineDay = (at: Date | number): string => engineDateTime(at).slice(0, 10);

export const engineUtcOffset = (at: Date | number): string =>
  engineFormatters()
    .offset.formatToParts(at)
    .find(part => part.type === 'timeZoneName')
    ?.value.match(/[+-].+$/)?.[0] ?? '+00:00';

export function formatEngineTime(at: Date | number): string {
  if (!Number.isFinite(Number(at))) return '未知';
  return `${engineDateTime(at).slice(5, 16)}(${engineUtcOffset(at)})`;
}
/** Archon worker 的 Codex 二进制：前置 exec_profiles 的 -c 保留原生 MCP。 */
function codexWorkerPath(sa = process.env.SUPERAGENT_HOME): string {
  const current = sa && join(sa, 'engine', 'current');
  return current && lstatSync(current, { throwIfNoEntry: false })
    ? join(current, 'wetamp', 'bin', 'codex-worker')
    : join(WETAMP, 'bin', 'codex-worker');
}

export function home(): { sa: string; archon: string } {
  const sa = process.env.SUPERAGENT_HOME;
  const archon = process.env.ARCHON_HOME;
  if (!sa || !archon)
    throw new Error('SUPERAGENT_HOME/ARCHON_HOME unset: run through wetamp/bin/*');
  assertSQLite(process.cwd(), archon);
  return { sa, archon };
}

/** Match Archon's env precedence without printing or applying credential values. */
export function assertSQLite(repo: string, archonHome = process.env.ARCHON_HOME): void {
  let database = process.env.DATABASE_URL;
  let parseDotenv: ((text: string) => Record<string, string>) | undefined;
  for (const path of [archonHome && join(archonHome, '.env'), join(repo, '.archon', '.env')]) {
    if (!path || !existsSync(path)) continue;
    // Lazy-load dotenv so importing config before observerEnv() does not pre-cache dotenv/lib/main.js.
    parseDotenv ??= (
      createRequire(Bun.resolveSync('@archon/paths/env-loader', import.meta.dir))('dotenv') as {
        parse: (text: string) => Record<string, string>;
      }
    ).parse;
    const vars = parseDotenv(readFileSync(path, 'utf8'));
    if ('DATABASE_URL' in vars) database = vars.DATABASE_URL;
  }
  if (database)
    throw new Error(
      'superagent is SQLite-only: DATABASE_URL/PostgreSQL is unsupported; use a separate SQLite ARCHON_HOME'
    );
}

/**
 * 原子写：同目录唯一临时文件（pid + 随机后缀，并发写者互不覆盖临时文件）再 rename。读者只会看到旧内容或新内容，
 * 进程中途死掉也不会留下截断的 JSON；失败时删掉临时文件并抛错。
 */
export function writeAtomic(path: string, text: string, mode?: number): void {
  const tmp = join(
    dirname(path),
    `.${basename(path)}.${String(process.pid)}.${crypto.randomUUID()}.tmp`
  );
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * selftest 回执（$SUPERAGENT_HOME/selftest.json）：只由非 fake 的 selftest 写，绑定运行边界、配置哈希与有效期；
 * fake 只证明引擎契约，写 selftest-fake.json，不覆盖正式回执。
 */
export const SELFTEST_TTL_MS = 7 * 24 * 3600e3;
/** wetamp 所在检出的 HEAD；不是 git 检出时为空串（回执无法绑定，selftest 视为漂移）。 */
export function gitHead(repo = WETAMP): string {
  const p = Bun.spawnSync(['git', '-C', repo, 'rev-parse', 'HEAD'], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: QUERY_TIMEOUT_MS,
  });
  return p.exitCode === 0 ? p.stdout.toString().trim() : '';
}
/** Default to inclusion: template Markdown is executable guidance, not documentation. */
const runtimePath = (path: string): boolean =>
  !/^(?:wetamp\/src\/board\/|wetamp\/src\/report\.ts$)/.test(path) &&
  !/^(?:wetamp\/(?:tests|docs)\/|packages\/docs-web\/|\.github\/)/.test(path) &&
  !/(?:^|\/)(?:tests|__tests__)\//.test(path) &&
  !path.endsWith('.test.ts') &&
  (!path.endsWith('.md') || path.startsWith('wetamp/templates/'));

export function runtimeFingerprint(repo = join(WETAMP, '..')): string {
  const git = (...args: string[]): string => {
    const p = Bun.spawnSync(['git', '-C', repo, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: QUERY_TIMEOUT_MS,
    });
    if (p.exitCode !== 0) throw new Error('runtime fingerprint unavailable (git query failed)');
    return p.stdout.toString();
  };
  // Disable rename folding so both old and new paths pass through the same boundary filter.
  const raw = git('status', '--no-renames', '--porcelain', '-z', '-u', '--ignore-submodules=none');
  if (raw.split('\0').some(entry => entry && runtimePath(entry.slice(3))))
    throw new Error('runtime worktree drift (uncommitted runtime files)');
  const tree = git('ls-tree', '--full-tree', '-r', '-z', 'HEAD')
    .split('\0')
    .filter(entry => entry && runtimePath(entry.slice(entry.indexOf('\t') + 1)));
  return new Bun.CryptoHasher('sha256').update(tree.join('\0')).digest('hex');
}
/** 回执绑定的配置：tiers.json 与调用方 $ARCHON_HOME/config.yaml 的内容（任一改动都要重跑 selftest）。 */
export function configHash(): string {
  const h = new Bun.CryptoHasher('sha256');
  for (const p of [join(WETAMP, 'tiers.json'), join(home().archon, 'config.yaml')])
    h.update(`${existsSync(p) ? readFileSync(p, 'utf8') : ''}\0`);
  return h.digest('hex').slice(0, 16);
}
const GEMINI_MODEL = /^gemini-[a-z0-9%-]+$/;
export function providerOf(model: string): Alias['provider'] {
  if (model.startsWith('gpt-')) return 'codex';
  if (model.startsWith('claude-')) return 'claude';
  if (GEMINI_MODEL.test(model)) return 'agy';
  throw new Error(`unknown vendor for model ${model}`);
}

export interface CoderSizeRule {
  models?: string[];
  share?: CoderShare;
}
export interface CoderEffortPolicy {
  first: string;
  repair: string;
  by_size?: Partial<Record<Pkg['size'], string>>;
  thorough?: string;
}

export interface Tiers {
  tiers: Record<string, { pools: Record<string, string[]> }>;
  routing: {
    gemini?: { command: string[]; review: string[]; code?: string[] };
    budget: { claude_daily_usd: number; claude_medium_usd: number; codex_warning_usd: number };
    commander: { by_console: ConsolePools };
    coder: {
      models: string[];
      share?: CoderShare;
      by_kind?: Partial<Record<NonNullable<Pkg['kind']>, { share: CoderShare }>>;
      by_size?: Partial<Record<Pkg['size'], CoderSizeRule>>;
      escalate_on_repair?: boolean;
    };
    /** 启用全局加权。仅配置 by_kind 时按对应包启用。 */
    coder_auto_fallback?: true;
    reviewer: {
      by_console: ConsolePools;
      by_risk?: Partial<Record<Pkg['risk'], string[]>>;
    };
  };
  policy: {
    coder_budget_usd: Partial<Record<Alias['provider'], number>> & { claude: number };
    /** Context advisory thresholds consumed by context-advisory.cjs. */
    context: {
      advisory_ratio?: Record<'commander' | 'general' | 'strategist', number>;
      rollover_ratio?: Partial<Record<'commander' | 'general' | 'strategist', number>>;
      advisory_tokens: Record<'commander' | 'general' | 'strategist', number>;
      rollover_tokens?: Partial<Record<'commander' | 'general' | 'strategist', number>>;
    };
    sandbox: { network: boolean };
    /** Environment preparation retries; AI nodes use the engine defaults. */
    auto_retry: { environment: number };
    exec_profiles: {
      coder: { codex?: Record<string, unknown>; claude: Record<string, unknown> };
      reviewer: {
        codex?: Record<string, unknown>;
        claude: Record<string, unknown>;
      };
    };
    /** 按角色、风险与轮次的推理深度；generate 写到每个 AI 节点的 effort:，覆盖别名的 high（F-17）。 */
    effort: {
      G0: string;
      coder: CoderEffortPolicy;
      reviewer: Record<string, string>;
      G2_reviewer: Record<string, string>;
    };
    /** 以下四项写入 <gen>/policy.json，供 sa-check 推断交付风险（F-13）与预留未知用量（F-16）。 */
    risk_paths: string[];
    commander_gate: {
      mode: 'block' | 'advisory';
      investigate_calls: number;
      rules?: { prefix: string[]; class: 'read' | 'exec' | 'neutral' }[];
      read_tools?: string[];
    };
    code_extensions: string[];
    exempt_paths: string[];
    budget_floor: { S: number };
    test_budget: Record<Pkg['size'], { cases: number; lines: number }>;
    net_lines_budget: Record<Pkg['size'], number>;
  };
}

/**
 * 节点 effort：G0 一律 policy.effort.G0；将军首轮 coder.first、包内修复与里程碑修复 coder.repair；
 * 评审 R<n> 按 G2_reviewer / reviewer。按生成时的声明风险取值（运行时推断升级不改 effort）。
 */
export function effortFor(
  t: Tiers,
  role: 'code' | 'repair' | 'review',
  risk: string,
  round = 1
): string {
  const e = t.policy.effort;
  if (risk === 'G0') return e.G0;
  if (role === 'code') return e.coder.first;
  if (role === 'repair') return e.coder.repair;
  const v = (risk === 'G2' ? e.G2_reviewer : e.reviewer)[`R${String(round)}`];
  if (!v) throw new Error(`tiers.policy.effort: no reviewer effort for ${risk} R${String(round)}`);
  return v;
}

export const isGeminiModel = (model: unknown): model is string =>
  typeof model === 'string' && GEMINI_MODEL.test(model);

export function loadTiers(path = join(WETAMP, 'tiers.json')): Tiers {
  return validateTiers(JSON.parse(readFileSync(path, 'utf8')) as Tiers);
}

function modelList(
  value: unknown,
  field: string,
  accepts: (provider: Alias['provider']) => boolean = () => true
): void {
  if (!Array.isArray(value) || !value.length)
    throw new Error(`tiers.routing.${field}: expected a nonempty model list`);
  for (const [index, model] of value.entries()) {
    try {
      if (typeof model === 'string' && accepts(providerOf(model))) continue;
    } catch {
      // Identify the invalid element without echoing its value.
    }
    throw new Error(`tiers.routing.${field}[${String(index)}]: invalid model or provider`);
  }
}

// prettier-ignore
export function validateTiers(t: Tiers): Tiers {
  const { validateCommanderGate } = createRequire(import.meta.url)('../hooks/micro-edit.cjs') as {
    validateCommanderGate: (gate: unknown) => void;
  };
  validateCommanderGate(t.policy.commander_gate);
  const budget = obj(t.routing.budget);
  if ([budget.claude_daily_usd, budget.claude_medium_usd, budget.codex_warning_usd].some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0))
    throw new Error('tiers.routing.budget: expected nonnegative finite thresholds');
  const coderBudget = obj(t.policy.coder_budget_usd);
  if (typeof coderBudget.claude !== 'number' || !Number.isFinite(coderBudget.claude) || coderBudget.claude <= 0 || Object.entries(coderBudget).some(([provider, n]) => !['claude', 'codex'].includes(provider) || typeof n !== 'number' || !Number.isFinite(n) || n <= 0))
    throw new Error('tiers.policy.coder_budget_usd: expected positive finite provider budgets');
  const testBudget = obj(t.policy.test_budget);
  const { net_lines_budget = { S: 80, M: 200, L: 450 } } = obj(t.policy);
  const netLinesBudget = obj(net_lines_budget);
  for (const size of ['S', 'M', 'L']) {
    const value = obj(testBudget[size]);
    if (![value.cases, value.lines].every(n => typeof n === 'number' && Number.isInteger(n) && n > 0))
      throw new Error(`tiers.policy.test_budget.${size}: expected positive integer cases and lines`);
    const lines = netLinesBudget[size];
    if (typeof lines !== 'number' || !Number.isInteger(lines) || lines < 0)
      throw new Error(`tiers.policy.net_lines_budget.${size}: expected a nonnegative integer`);
  }
  t.policy.net_lines_budget = netLinesBudget as Tiers['policy']['net_lines_budget'];
  for (const c of CONSOLES) {
    const models = obj(obj(obj(t.routing).commander).by_console)[c];
    const reviewers = obj(obj(t.routing.reviewer).by_console)[c];
    if (c === 'gemini' && models === undefined && reviewers === undefined) continue;
    const provider = c === 'gemini' ? 'agy' : c;
    modelList(models, `commander.by_console.${c}`, actual => actual === provider);
    modelList(reviewers, `reviewer.by_console.${c}`, actual => c !== 'gemini' || actual !== 'agy');
  }
  const coderEffort = obj(obj(t.policy.effort).coder);
  if (!isEffortRung(coderEffort.first) || !isEffortRung(coderEffort.repair)) throw new Error('tiers.policy.effort.coder: expected valid first and repair effort');
  if (coderEffort.thorough !== undefined && !isEffortRung(coderEffort.thorough)) throw new Error('tiers.policy.effort.coder.thorough: expected valid effort');
  if (coderEffort.by_size !== undefined) {
    if (!coderEffort.by_size || typeof coderEffort.by_size !== 'object' || Array.isArray(coderEffort.by_size)) throw new Error('tiers.policy.effort.coder.by_size: expected size-to-effort map');
    for (const [size, rung] of Object.entries(coderEffort.by_size as Record<string, unknown>))
      if (!['S', 'M', 'L'].includes(size) || !isEffortRung(rung)) throw new Error(`tiers.policy.effort.coder.by_size.${size}: expected valid effort`);
  }
  modelList(t.routing.coder.models, 'coder.models');
  if (t.routing.coder.escalate_on_repair !== undefined && typeof t.routing.coder.escalate_on_repair !== 'boolean') throw new Error('tiers.routing.coder.escalate_on_repair: expected a boolean');
  if (t.routing.coder.by_size !== undefined) {
    const bySize: unknown = t.routing.coder.by_size;
    if (!bySize || typeof bySize !== 'object' || Array.isArray(bySize) || !Object.keys(bySize).length) throw new Error('tiers.routing.coder.by_size: expected a nonempty S/M/L map');
    for (const [size, raw] of Object.entries(bySize)) {
      if (!['S', 'M', 'L'].includes(size) || !raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`tiers.routing.coder.by_size.${size}: expected a size routing object`);
      const entry = raw as { models?: unknown; share?: unknown };
      if (entry.models === undefined && entry.share === undefined) throw new Error(`tiers.routing.coder.by_size.${size}: expected models or share`);
      if (entry.models !== undefined) modelList(entry.models, `coder.by_size.${size}.models`);
      if (entry.share !== undefined) {
        const entries = entry.share && typeof entry.share === 'object' && !Array.isArray(entry.share) ? Object.entries(entry.share as Record<string, unknown>) : [];
        if (!entries.length || entries.some(([v, n]) => !CONSOLES.includes(v as Console) || typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 100) || Math.abs(entries.reduce((s, [, n]) => s + (n as number), 0) - 100) > 0.01 + 1e-12)
          throw new Error(`tiers.routing.coder.by_size.${size}.share: expected valid vendor shares totaling 100`);
      }
    }
  }
  for (const [risk, models] of Object.entries(t.routing.reviewer.by_risk ?? {}))
    modelList(models, `reviewer.by_risk.${risk}`);
  if (t.routing.gemini !== undefined)
    for (const role of ['command', 'review', 'code'] as const) {
      const models = obj(t.routing.gemini)[role];
      if (role === 'code' && models === undefined) continue;
      if (!Array.isArray(models) || !models.length || !models.every(isGeminiModel))
        throw new Error(`tiers.routing.gemini.${role}: expected Gemini models`);
    }
  return t;
}

export interface Route {
  candidates: Alias[];
  effort: string;
  preserveCandidateOrder?: true;
  distribution?: ReturnType<typeof coderDistribution>;
}
export interface RouteState {
  budget: ReturnType<typeof readBudgetState>;
  claude: ClaudeHealth;
  offline?: readonly Console[];
  agy?: ClaudeHealth;
  executable?: (vendor: Console) => boolean;
}
export const modelRoutingPath = (): string =>
  join(process.env.SUPERAGENT_HOME ?? join(homedir(), '.superagent'), 'model-routing.json');
export const vendorOf = (provider: DispatchProvider): Console =>
  provider === 'agy' ? 'gemini' : provider;
/** offline 只活在用户路由文件、不并入 Tiers.routing，故不进 policy 快照与哈希；每次派发实时读取。 */
export function readOffline(path = modelRoutingPath()): Console[] {
  let offline: unknown;
  try {
    offline = obj(JSON.parse(readFileSync(path, 'utf8'))).offline ?? [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`${path}: /: 无法读取路由文件 (${(error as Error).message})`);
  }
  if (!Array.isArray(offline) || !offline.every(v => CONSOLES.includes(v as Console)))
    throw new Error(`${path}: /offline 须为 ${CONSOLES.join('、')} 组成的数组`);
  return offline as Console[];
}
/** Only fresh, same-day local observations affect auto routing; never fetch during resolution. */
// prettier-ignore
function readBudgetState(t: Tiers, mode = 'auto', now = Date.now()): { degraded: boolean; notice: string; unknown?: true } {
  if (mode !== 'auto') return { degraded: false, notice: '' };
  try {
    if (!process.env.SUPERAGENT_HOME) throw new Error('no cache home');
    const c = JSON.parse(readFileSync(join(process.env.SUPERAGENT_HOME, 'relay-quota.json'), 'utf8')) as { at: number; claude_daily_usd: number };
    if (!Number.isFinite(c.at) || c.at > now || now - c.at > 3600e3 || engineDay(c.at) !== engineDay(now) || !Number.isFinite(c.claude_daily_usd) || c.claude_daily_usd < 0) throw new Error('invalid cache');
    const degraded = c.claude_daily_usd >= t.routing.budget.claude_daily_usd;
    return { degraded, notice: degraded ? '已降级到 Codex' : '' };
  } catch { return { degraded: false, notice: '预算状态未知', unknown: true }; }
}
export const routeState = (
  t: Tiers,
  mode = 'auto',
  now = Date.now(),
  claude = readClaudeHealth(now),
  offline = readOffline()
): RouteState => ({ budget: readBudgetState(t, mode, now), claude, offline });
export const routeNotice = (s: RouteState, includeUnknownBudget = true): string =>
  [includeUnknownBudget || s.budget.degraded ? s.budget.notice : '', claudeHealthNotice(s.claude)]
    .filter(Boolean)
    .join(' · ');
function effectiveCoderRule(tiers: Tiers, kind?: Pkg['kind'], size?: Pkg['size']) {
  const { models, share: global, by_kind, by_size } = tiers.routing.coder;
  const kindRule = kind ? by_kind?.[kind] : undefined;
  if (kind && kindRule)
    return {
      models,
      configured: kindRule.share,
      share_source: `kind:${kind}`,
      hasSizeModels: false,
    };
  const sizeRule = size ? by_size?.[size] : undefined;
  return {
    models: sizeRule?.models ?? models,
    configured: sizeRule?.share ?? global,
    share_source: size && sizeRule?.share ? `size:${size}` : 'global',
    hasSizeModels: Boolean(sizeRule?.models),
  };
}

export function coderDistribution(
  tiers: Tiers,
  state: RouteState,
  executable = state.executable ??
    (vendor => Boolean(Bun.which(vendor === 'gemini' ? 'agy' : vendor))),
  kind?: Pkg['kind'],
  size?: Pkg['size']
) {
  const { models, configured, share_source } = effectiveCoderRule(tiers, kind, size);
  const vendors = new Set(models.map(model => vendorOf(providerOf(model))));
  const share = Object.fromEntries(
    CONSOLES.map(vendor => [
      vendor,
      configured ? (configured[vendor] ?? 0) : vendors.has(vendor) ? 100 / vendors.size : 0,
    ])
  ) as Record<Console, number>;
  const unavailable: Partial<Record<Console, string>> = {};
  const agy = state.agy ?? readAgyHealth();
  for (const vendor of CONSOLES) {
    if (state.offline?.includes(vendor)) unavailable[vendor] = '已下线';
    else if (!vendors.has(vendor)) unavailable[vendor] = '未配置模型';
    else if (vendor === 'claude' && state.claude.state !== 'up')
      unavailable[vendor] = 'Claude 健康状态非 up';
    else if (vendor === 'claude' && state.budget.degraded) unavailable[vendor] = 'Claude 预算降级';
    else if (vendor === 'gemini' && !isAgyAvailable(agy)) unavailable[vendor] = 'Neon 冷却中';
    else if (!executable(vendor)) unavailable[vendor] = '找不到可执行文件';
  }
  const total = CONSOLES.reduce(
    (sum, vendor) => sum + (unavailable[vendor] ? 0 : share[vendor]),
    0
  );
  const effective = Object.fromEntries(
    CONSOLES.map(vendor => [
      vendor,
      unavailable[vendor] || !total ? 0 : (share[vendor] / total) * 100,
    ])
  ) as Record<Console, number>;
  return {
    share,
    effective,
    unavailable,
    source: configured ? 'user' : 'equal',
    share_source,
  };
}

export const usesCoderWeights = (
  tiers: Tiers,
  kind?: Pkg['kind'],
  mode = 'auto',
  size?: Pkg['size']
): boolean =>
  mode === 'auto' &&
  Boolean(
    tiers.routing.coder_auto_fallback ??
    (kind && tiers.routing.coder.by_kind?.[kind]) ??
    (size && tiers.routing.coder.by_size?.[size]?.share)
  );

const HEALTHY_ROUTE: RouteState = {
  budget: { degraded: false, notice: '' },
  claude: { state: 'up', probe_failures: 0 },
};
/** One resolver owns role/risk/round and mode filtering; no vendor inference at execution time. */
// prettier-ignore
export function resolveRoute(
  t: Tiers,
  console: Console,
  mode = 'auto',
  role: 'code' | 'repair' | 'review' | 'command' = 'code',
  risk: Pkg['risk'] = 'G1',
  round = 1,
  authors: string[] = [],
  state: RouteState = HEALTHY_ROUTE,
  allowEmpty = false,
  seed?: string,
  preferred?: Alias['provider'],
  kind?: Pkg['kind'],
  size?: Pkg['size']
): Route {
  if (!['auto', 'strict', 'single:claude', 'single:chatgpt', 'single:gemini'].includes(mode))
    throw new Error(`unsupported routing mode: ${mode}`);
  const coding = role === 'code' || role === 'repair';
  const offline = state.offline ?? [];
  // 下线 Claude 在路由上等同熔断，但不写健康文件，故不触发接手问询、也不被探测清除。
  const claudeDegraded = (mode === 'auto' && state.budget.degraded) ||
    (['auto', 'strict'].includes(mode) && (state.claude.state !== 'up' || offline.includes('claude')));
  // Codex 下线时内置默认池也按池内顺序跨厂商，与用户手改 coder 的语义一致。
  const coderRule = coding ? effectiveCoderRule(t, kind, size) : undefined;
  const weighted = coding && usesCoderWeights(t, kind, mode, size);
  const orderedCoderFallback = weighted || (coding && mode === 'auto' && (offline.includes('codex') || Boolean(coderRule?.hasSizeModels)));
  if (console !== 'gemini' && claudeDegraded && !orderedCoderFallback) mode = 'single:chatgpt';
  const neonCoder = usesNeonCoder(mode);
  if (mode === 'single:chatgpt') console = 'codex';
  const vendor = mode === 'single:claude' ? 'claude'
    : mode === 'single:chatgpt' || (role === 'review' && claudeDegraded) ? 'codex' : null;
  const coderProvider = neonCoder ? 'agy' : mode === 'single:claude' ? 'claude' : 'codex';
  // single:chatgpt keeps reviews on Codex; only single:claude opens the configured review pool.
  const reviewIgnoresVendor = role === 'review' && mode === 'single:claude';
  const models =
    role === 'command' ? t.routing.commander.by_console[console] : role === 'review'
      ? ((console === 'gemini' ? undefined : t.routing.reviewer.by_risk?.[risk]) ?? t.routing.reviewer.by_console[console])
      : (neonCoder ? t.routing.gemini?.code : undefined) ?? coderRule?.models ?? t.routing.coder.models;
  const effort = effortFor(t, role === 'command' ? 'code' : role, risk, round);
  const candidates = [...new Set(models)]
    .map(model => ({ model, provider: providerOf(model), effort }))
    .filter(a => !coding || orderedCoderFallback || a.provider === coderProvider)
    .filter(
      a => (role === 'command' || !vendor || reviewIgnoresVendor || a.provider === vendor) && (role !== 'review' || !authors.includes(a.model))
    )
    .filter(a => !offline.includes(vendorOf(a.provider)));
  if (weighted && seed !== undefined) {
    const distribution = coderDistribution(t, state, undefined, kind, size);
    const { effective, unavailable } = distribution;
    const eligible = CONSOLES.filter(v => effective[v] > 0);
    const boundVendor = preferred && vendorOf(preferred);
    let lead = boundVendor && !unavailable[boundVendor] ? boundVendor : undefined;
    if (!lead && eligible.length) {
      let point = createHash('sha256').update(seed).digest().readUInt32BE() / 2 ** 32 * 100;
      lead = eligible.find(v => (point -= effective[v]) < 0) ?? eligible.at(-1);
    }
    // If the lottery has no available vendors, use the existing fallback order.
    lead ??= candidates.map(a => vendorOf(a.provider)).find(v => !unavailable[v]);
    if (!lead) {
      if (allowEmpty) return { candidates: [], effort, distribution };
      const reasons = Object.entries(unavailable).map(([v, reason]) => `${v}=${reason}`).join('、');
      throw new Error(`mode auto: no eligible ${role} model（${reasons}）`);
    }
    const ordered = candidates.filter(a => vendorOf(a.provider) === lead);
    ordered.push(...candidates.filter(a => vendorOf(a.provider) !== lead));
    return { candidates: ordered, effort, preserveCandidateOrder: true, distribution };
  }
  if (!candidates.length && !allowEmpty)
    throw new Error(`mode ${mode}: no eligible ${role} model for ${risk} R${String(round)}${offline.length ? `（已下线：${offline.join('、')}）` : ''}`);
  return orderedCoderFallback ? { candidates, effort, preserveCandidateOrder: true } : { candidates, effort };
}

/** JSON key order never changes the policy's content identity. */
const { snapshotPolicy: buildPolicySnapshot } = createRequire(import.meta.url)(
  '../bin/policy-snapshot.cjs'
) as {
  snapshotPolicy: (tiers: Tiers) => ReturnType<typeof snapshotPolicy>;
};
export function snapshotPolicy(
  t: Tiers
): Tiers['policy'] & { hash: string; routing: Tiers['routing'] } {
  return buildPolicySnapshot(t);
}

const mk = (model: string): Alias => ({ provider: providerOf(model), model, effort: 'high' });
const reviewerAlt = (pool: Alias[], reviewer: Alias): Alias =>
  pool.find(a => a.provider !== reviewer.provider) ??
  pool.find(a => a.model !== reviewer.model) ??
  reviewer;

/** 渲染全部别名；console=codex 的评审池用 -codex 后缀别名，run 时由 runAliases 钉成 @sa-reviewer。 */
export function renderAliases(t: Tiers): Record<string, Alias> {
  const coder = { ...resolveRoute(t, 'codex').candidates[0], effort: 'high' };
  const out: Record<string, Alias> = { '@sa-coder': coder };
  for (const c of ['claude', 'codex'] as const) {
    const pool = t.routing.reviewer.by_console[c].map(mk);
    const reviewer = pool.find(a => a.model !== coder.model);
    if (!reviewer) throw new Error(`console ${c}: no reviewer differs from coder ${coder.model}`);
    const alt = reviewerAlt(pool, reviewer);
    const sfx = c === 'claude' ? '' : '-codex';
    out[`@sa-reviewer${sfx}`] = reviewer;
    out[`@sa-reviewer-alt${sfx}`] = alt;
  }
  return out;
}

export function assertAuthorNotReviewer(a: Record<string, Alias>): void {
  const c = a['@sa-coder'];
  for (const k of ['@sa-reviewer', '@sa-reviewer-codex']) {
    if (a[k].provider === c.provider && a[k].model === c.model)
      throw new Error(`${k} equals @sa-coder`);
  }
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};

/**
 * 钉进 run 的别名（Archon run-config 层，优先级高于全局/repo/用户层，resume 继承快照）：
 * 运行中改 config.yaml 或 tiers.json 不影响已启动的 run。不用 `--model`：字面 spec 不带 effort。
 */
export function runAliases(c: Console, t = loadTiers(), mode = 'auto', state = HEALTHY_ROUTE) {
  const route = (role: Parameters<typeof resolveRoute>[3], authors: string[] = []) =>
    resolveRoute(t, c, mode, role, 'G1', 1, authors, state).candidates;
  // Neon 首发节点用 @sa-agy-coder；@sa-coder 钉非 agy 模型（链上后继，single:gemini 仍为 Codex）。
  const lead = route('code');
  const coder =
    lead[0].provider !== 'agy'
      ? lead[0]
      : usesNeonCoder(mode)
        ? resolveRoute(t, c, 'single:chatgpt').candidates[0]
        : (lead.find(a => a.provider !== 'agy') ?? lead[0]);
  const reviewers = route('review', [coder.model]);
  const reviewer = reviewers[0];
  return {
    '@sa-coder': { ...coder, effort: 'high' },
    '@sa-reviewer': { ...reviewer, effort: 'high' },
    '@sa-reviewer-alt': {
      ...reviewerAlt(reviewers, reviewer),
      effort: 'high',
    },
  } as Record<string, Alias>;
}

/** 全局与目标 repo 的 config.yaml 里定义的 @sa-* 别名须等于 tiers 渲染值；返回不一致项（run/health 拒绝）。 */
export function aliasDrift(repo?: string, t = loadTiers()): string[] {
  const want = renderAliases(t);
  const files = [join(home().archon, 'config.yaml')];
  if (repo) files.push(join(repo, '.archon', 'config.yaml'));
  const drift: string[] = [];
  for (const f of files.filter(x => existsSync(x))) {
    const have = obj(obj(Bun.YAML.parse(readFileSync(f, 'utf8'))).aliases);
    for (const [k, v] of Object.entries(have)) {
      if (!k.startsWith('@sa-')) continue;
      const got = obj(v);
      const exp = want[k] as Alias | undefined;
      if (!exp || (['provider', 'model', 'effort'] as const).some(x => got[x] !== exp[x]))
        drift.push(`${f}: ${k}`);
    }
  }
  return drift;
}

export function mergeConfig(current: unknown, t: Tiers, sa?: string): Obj {
  const aliases = renderAliases(t);
  assertAuthorNotReviewer(aliases);
  const cfg = { ...obj(current) };
  cfg.aliases = { ...obj(cfg.aliases), ...aliases };
  cfg.workflows = { ...obj(cfg.workflows), autoResumeOnQuotaReset: true, quotaMaxAttempts: 3 };
  const conc = { ...obj(cfg.concurrency) };
  const providers = { ...obj(conc.providers) };
  // These provider keys were managed by superagent; preserve unrelated operator settings.
  delete providers.codex;
  delete providers.claude;
  if (Object.keys(providers).length) conc.providers = providers;
  else delete conc.providers;
  if (Object.keys(conc).length) cfg.concurrency = conc;
  else delete cfg.concurrency;
  const assistants = obj(cfg.assistants);
  cfg.assistants = {
    ...assistants,
    codex: { ...obj(assistants.codex), codexBinaryPath: codexWorkerPath(sa) },
  };
  return cfg;
}

/** 全局 config.yaml 的 codexBinaryPath 须指向可执行的 codex-worker；返回问题描述（health 拒绝）。 */
export function codexWorkerProblem(): string | null {
  const { sa, archon } = home();
  const worker = codexWorkerPath(sa);
  const f = join(archon, 'config.yaml');
  const raw = existsSync(f) ? readFileSync(f, 'utf8') : '';
  const got = obj(obj(obj(raw ? Bun.YAML.parse(raw) : null).assistants).codex).codexBinaryPath;
  if (got !== worker)
    return `${f}: assistants.codex.codexBinaryPath is ${String(got)}, want ${worker}`;
  try {
    accessSync(worker, constants.X_OK);
  } catch {
    return `${worker} is not executable`;
  }
  return null;
}

const ENV_LINES = ['ARCHON_TELEMETRY_DISABLED=1', 'DO_NOT_TRACK=1'];

/** 幂等：内容不变则不写、不备份。返回改动的文件列表。 */
export function install(t = loadTiers()): string[] {
  const { sa, archon } = home();
  for (const d of [archon, join(sa, 'gen'), join(sa, 'runs')]) mkdirSync(d, { recursive: true });
  const changed: string[] = [];
  const envPath = join(archon, '.env');
  const env = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const have = new Set(env.split('\n').map(l => l.trim()));
  const add = ENV_LINES.filter(l => !have.has(l));
  if (add.length) {
    writeFileSync(envPath, env + (env && !env.endsWith('\n') ? '\n' : '') + add.join('\n') + '\n');
    changed.push(envPath);
  }
  const cfgPath = join(archon, 'config.yaml');
  const raw = existsSync(cfgPath) ? readFileSync(cfgPath, 'utf8') : '';
  const before = raw ? Bun.YAML.parse(raw) : null;
  const next = mergeConfig(before, t, sa);
  if (JSON.stringify(before) !== JSON.stringify(next)) {
    if (raw)
      copyFileSync(cfgPath, `${cfgPath}.bak-${new Date().toISOString().replace(/[:.]/g, '')}`);
    writeAtomic(cfgPath, Bun.YAML.stringify(next, null, 2) + '\n');
    changed.push(cfgPath);
  }
  return changed;
}

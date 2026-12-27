// plan.json（schema v2 + milestone/console）：校验、repo 白名单、依赖拓扑与里程碑排序。
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import { assertSQLite, usesNeonCoder, type Console } from './config';
import type { PolicyBudget } from './spi/policy-attempts';
import { GENERATED_OUTPUT_PATHS, type Plan as PlanInput } from './plan-types.generated';
import planSchema from '../schemas/plan.schema.json';
export { GENERATED_OUTPUT_PATHS };
/** Runtime plans resolve the optional wire budget once at ingestion. */
export type Plan = Omit<PlanInput, 'budget'> & { budget: NonNullable<PlanInput['budget']> };
export type Pkg = Plan['packages'][number];
export type Requirement = NonNullable<Pkg['requirements']>[number];
export type Check = Pkg['accept'][number];
export type VersionBump = NonNullable<PlanInput['version_bump']>;
const VERSION_BUMPS = planSchema.properties.version_bump.enum;
export const isVersionBump = (value: unknown): value is VersionBump =>
  VERSION_BUMPS.some(bump => bump === value);

export function assertReviewRouting(plan: Pick<Plan, 'mode' | 'gemini_review'>): void {
  if (plan.gemini_review && usesNeonCoder(plan.mode))
    throw new Error(`plan invalid: /gemini_review cannot be enabled with ${plan.mode}`);
}
/** Resolved capability defaults; the wire schema keeps every override optional. */
export type Caps = Required<NonNullable<Plan['caps']>>;

type Equal<A, B> =
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- Generic quantification detects optional-key drift that assignability misses.
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
/** External owners stay authoritative; drift requires an explicit schema decision. */
export type PlanOwnerContracts = [
  Assert<Equal<Omit<Plan['budget'], 'cost'>, PolicyBudget>>,
  Assert<Equal<NonNullable<Plan['console']>, Console>>,
  Assert<Equal<NonNullable<Pkg['caps']>, NonNullable<Plan['caps']>>>,
];
export const capsOf = (plan: Plan, p: Pkg, mcp: string[] = []): Caps => ({
  network: true,
  web: true,
  install: true,
  services: true,
  long_tests: true,
  read: 'any',
  git: 'branch',
  mcp,
  ...plan.caps,
  ...p.caps,
});
export interface Milestone {
  id: string;
  packages: Pkg[];
  risk: Pkg['risk'];
  human: boolean;
  review: boolean;
}

let validator: ValidateFunction | undefined;

export const scratch = createRequire(import.meta.url)('../hooks/scratch.cjs') as {
  scratchRoots: () => string[];
  isScratchPath: (path: string | undefined) => boolean;
  engineProbeRoot: () => string;
};

/** 允许的目标 repo 根；SUPERAGENT_WRITE_ROOTS（冒号分隔）可覆盖，测试据此指向临时目录。 */
export const writeRoots = (): string[] => [
  ...(process.env.SUPERAGENT_WRITE_ROOTS ?? join(homedir(), 'work')).split(':'),
  ...scratch.scratchRoots(),
];
export const isWithinWriteRoots = (path: string, roots = writeRoots()): boolean => {
  const candidate = realpathSync(path);
  return roots.some(root => existsSync(root) && candidate.startsWith(realpathSync(root) + sep));
};

export function loadPlan(path: string, roots = writeRoots()): Plan {
  return validatePlan(JSON.parse(readFileSync(path, 'utf8')) as unknown, roots);
}

export function validatePlan(data: unknown, roots = writeRoots()): Plan {
  // Ignore the retired wire field before validation, including legacy hard budgets.
  if (
    data &&
    typeof data === 'object' &&
    'budget' in data &&
    data.budget &&
    typeof data.budget === 'object'
  )
    Reflect.deleteProperty(data.budget, 'enforcement');
  const validate = (validator ??= new Ajv2020({ allErrors: true, validateFormats: false }).compile(
    planSchema
  ));
  if (!validate(data)) {
    const errs = (validate.errors ?? []).map(e => `${e.instancePath || '/'} ${e.message ?? ''}`);
    throw new Error(`plan invalid: ${errs.join('; ')}`);
  }
  const input = data as PlanInput;
  assertReviewRouting(input);
  if (
    input.caps?.long_tests !== undefined ||
    input.packages.some(p => p.caps?.long_tests !== undefined)
  )
    console.warn(
      "plan: 'long_tests' is deprecated and retained for compatibility; it no longer grants agents permission to run acceptance commands"
    );
  const plan: Plan = {
    ...input,
    budget: input.budget ?? { weighted_tokens: 0, unlimited_tokens: true },
  };
  for (const p of plan.packages) {
    const ids = new Set<string>();
    for (const r of p.requirements ?? []) {
      if (ids.has(r.id)) throw new Error(`plan invalid: duplicate requirement id ${p.id}/${r.id}`);
      ids.add(r.id);
      if (r.verified_by.some(i => i >= p.accept.length))
        throw new Error(`plan invalid: ${p.id}/${r.id} verified_by outside accept`);
    }
    for (const check of p.accept) {
      const known = check.known_failures?.map(f => f.id) ?? [];
      if (new Set(known).size !== known.length)
        throw new Error(`plan invalid: duplicate known failure id ${p.id}/${check.cmd}`);
    }
  }
  if (plan.deadline !== undefined && Number.isNaN(Date.parse(plan.deadline)))
    throw new Error('plan invalid: /deadline not date-time');
  if (!existsSync(plan.repo)) throw new Error(`plan invalid: repo ${plan.repo} does not exist`);
  const repo = realpathSync(plan.repo);
  if (!isWithinWriteRoots(repo, roots)) {
    throw new Error(`plan invalid: repo ${repo} outside allowed roots`);
  }
  if (!existsSync(join(repo, '.git')))
    throw new Error(`plan invalid: repo ${repo} is not a git checkout`);
  const gap = unsupported(data as Record<string, unknown> & Plan);
  if (gap) throw new Error(`plan unsupported: ${gap}`);
  assertSQLite(repo);
  milestones({ ...plan, repo });
  return { ...plan, repo };
}

/**
 * schema 接受但执行层兑现不了的字段：明确拒绝并说明能力，不静默忽略（F-17、A-05）。
 * 字段保留在 schema 里，是为了让旧 plan 得到这条说明而不是笼统的 additionalProperties 报错。
 */
function unsupported(plan: Record<string, unknown> & Plan): string | null {
  if ((plan.concurrency ?? 1) > 1)
    return '/concurrency > 1: packages share one worktree and run serially in one DAG';
  for (const p of plan.packages as (Pkg & Record<string, unknown>)[]) {
    const field = ['accept_quick', 'fixture_exemptions'].find(k => k in p);
    if (field) return `/packages/${p.id}/${field}: not consumed by the engine; remove it`;
    if ('artifact_paths' in p.scope)
      return `/packages/${p.id}/scope/artifact_paths: not consumed by the engine; remove it`;
  }
  return null;
}

/** 稳定 Kahn 排序：同层按 plan 中出现顺序。 */
function topo<T>(items: T[], key: (t: T) => string, deps: (t: T) => string[], what: string): T[] {
  const byKey = new Map(items.map(t => [key(t), t]));
  const indeg = new Map(items.map(t => [key(t), 0]));
  for (const t of items) {
    for (const d of new Set(deps(t))) {
      if (!byKey.has(d)) throw new Error(`plan invalid: ${what} ${key(t)} depends on unknown ${d}`);
      indeg.set(key(t), (indeg.get(key(t)) ?? 0) + 1);
    }
  }
  const out: T[] = [];
  const done = new Set<string>();
  while (out.length < items.length) {
    const next = items.find(t => !done.has(key(t)) && indeg.get(key(t)) === 0);
    if (!next) {
      const rest = items.filter(t => !done.has(key(t))).map(key);
      throw new Error(`plan invalid: ${what} dependency cycle among ${rest.join(', ')}`);
    }
    out.push(next);
    done.add(key(next));
    for (const t of items)
      if (new Set(deps(t)).has(key(next))) indeg.set(key(t), (indeg.get(key(t)) ?? 0) - 1);
  }
  return out;
}

const RISK_ORDER = ['G0', 'G1', 'G2'] as const;
const SIZE_ORDER = ['S', 'M', 'L'] as const;

const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

const dedupChecks = (groups: Check[][]): { checks: Check[]; indexMaps: number[][] } => {
  const checks: Check[] = [];
  const seen = new Map<string, number>();
  const indexMaps = groups.map(list =>
    list.map(check => {
      const key = canonicalJson(check);
      const existing = seen.get(key);
      if (existing !== undefined) return existing;
      const idx = checks.length;
      seen.set(key, idx);
      checks.push(check);
      return idx;
    })
  );
  return { checks, indexMaps };
};

const relatedRepos = (plan: Plan, packages: readonly Pkg[] = plan.packages): string[] =>
  [
    ...new Set([...(plan.related_repos ?? []), ...packages.flatMap(p => p.related_repos ?? [])]),
  ].slice(0, 12);

/** 同里程碑内满足条件的 <=M 小包内联合并为 1 包；不满足条件或单包里程碑保持原样。 */
export function coalescePlanPackages(
  plan: Plan,
  netLinesBudget: Record<Pkg['size'], number> = { S: 80, M: 200, L: 450 }
): Plan {
  const groups = milestones(plan);
  const idMap = new Map<string, string>();
  const decisions = groups.map(m => {
    const group = m.packages;
    const totalBudget = group.reduce(
      (sum, p) => sum + (p.max_net_lines ?? netLinesBudget[p.size]),
      0
    );
    const merge =
      group.length > 1 &&
      group.every(p => p.kind === group[0].kind) &&
      group.every(p => p.signoff !== 'human') &&
      group.every(p => p.accept.every(c => !c.base_expect_fail?.length)) &&
      totalBudget <= netLinesBudget.M &&
      new Set(group.flatMap(p => p.scope.write)).size <= 12;
    for (const p of group) idMap.set(p.id, merge ? group[0].id : p.id);
    return { group, merge, totalBudget };
  });
  const allRelatedRepos = relatedRepos(plan);
  if (decisions.every(d => !d.merge))
    return allRelatedRepos.length ? { ...plan, related_repos: allRelatedRepos } : plan;
  const packages: Pkg[] = [];
  for (const { group, merge, totalBudget } of decisions) {
    if (!merge) {
      for (const p of group) {
        if (!p.deps?.length) {
          packages.push(p);
          continue;
        }
        const deps = [...new Set(p.deps.map(d => idMap.get(d) ?? d))];
        packages.push({ ...p, deps });
      }
      continue;
    }
    const first = group[0];
    const { checks: accept, indexMaps } = dedupChecks(group.map(p => p.accept));
    const reqCounts = new Map<string, number>();
    for (const p of group)
      for (const r of p.requirements ?? []) reqCounts.set(r.id, (reqCounts.get(r.id) ?? 0) + 1);
    const usedReqIds = new Set<string>();
    const requirements: Requirement[] = [];
    group.forEach((p, pi) => {
      for (const r of p.requirements ?? []) {
        const baseId = ((reqCounts.get(r.id) ?? 0) > 1 ? `${p.id}_${r.id}` : r.id).slice(0, 64);
        let id = baseId;
        for (let n = 2; usedReqIds.has(id); n++) {
          const suffix = `-${String(n)}`;
          id = `${baseId.slice(0, 64 - suffix.length)}${suffix}`;
        }
        usedReqIds.add(id);
        requirements.push({
          id,
          text: r.text,
          verified_by: [...new Set(r.verified_by.map(i => indexMaps[pi][i]))],
        });
      }
    });
    const write = [...new Set(group.flatMap(p => p.scope.write))];
    const readHint = [...new Set(group.flatMap(p => p.scope.read_hint ?? []))];
    const nonGoals = [...new Set(group.flatMap(p => p.non_goals ?? []))].slice(0, 5);
    const closesDebt = [...new Set(group.flatMap(p => p.closes_debt ?? []))];
    const envChecks = dedupChecks(group.map(p => p.environment ?? [])).checks;
    const reviewReasons = [
      ...new Set(group.map(p => p.review_reason?.trim()).filter((v): v is string => Boolean(v))),
    ];
    const notes = group
      .map(p => p.notes?.trim())
      .filter((v): v is string => Boolean(v))
      .join('\n');
    const deps = [
      ...new Set(
        group.flatMap(p => (p.deps ?? []).map(d => idMap.get(d) ?? d)).filter(d => d !== first.id)
      ),
    ];
    const budgetSizeIdx =
      totalBudget <= netLinesBudget.S ? 0 : totalBudget <= netLinesBudget.M ? 1 : 2;
    const size = SIZE_ORDER[Math.max(budgetSizeIdx, ...group.map(p => SIZE_ORDER.indexOf(p.size)))];
    const risk = RISK_ORDER[Math.max(...group.map(p => RISK_ORDER.indexOf(p.risk)))];
    const hasMaxNetLines = group.some(p => p.max_net_lines !== undefined);
    const hasBudgetMin = group.some(p => p.budget_min !== undefined);
    const capsList = group
      .map(p => p.caps)
      .filter((c): c is NonNullable<Pkg['caps']> => Boolean(c));
    const mergedCaps: NonNullable<Pkg['caps']> | undefined = capsList.length
      ? {
          ...capsList.reduce<NonNullable<Pkg['caps']>>((acc, c) => ({ ...acc, ...c }), {}),
          ...(capsList.some(c => c.mcp)
            ? { mcp: [...new Set(capsList.flatMap(c => c.mcp ?? []))] }
            : {}),
        }
      : undefined;
    const milestone = group.find(p => p.milestone !== undefined)?.milestone;
    const packageRelatedRepos = relatedRepos(plan, group);
    packages.push({
      id: first.id,
      title: group.map(p => p.title).join(' + '),
      goal: group
        .map(p => `[${p.id}] ${p.goal}`)
        .join('\n')
        .slice(0, 2000),
      scope: { write, ...(readHint.length ? { read_hint: readHint } : {}) },
      accept,
      risk,
      size,
      ...(milestone !== undefined ? { milestone } : {}),
      ...(first.kind !== undefined ? { kind: first.kind } : {}),
      ...(deps.length ? { deps } : {}),
      ...(requirements.length ? { requirements } : {}),
      ...(nonGoals.length ? { non_goals: nonGoals } : {}),
      ...(closesDebt.length ? { closes_debt: closesDebt } : {}),
      ...(envChecks.length ? { environment: envChecks } : {}),
      ...(hasMaxNetLines ? { max_net_lines: totalBudget } : {}),
      ...(hasBudgetMin
        ? { budget_min: group.reduce((sum, p) => sum + (p.budget_min ?? 0), 0) }
        : {}),
      ...(group.some(p => p.signoff === 'auto') ? { signoff: 'auto' as const } : {}),
      ...(group.some(p => p.review === true) ? { review: true } : {}),
      ...(reviewReasons.length ? { review_reason: reviewReasons.join('；') } : {}),
      ...(notes ? { notes } : {}),
      ...(mergedCaps ? { caps: mergedCaps } : {}),
      ...(packageRelatedRepos.length ? { related_repos: packageRelatedRepos } : {}),
    });
  }
  return {
    ...plan,
    packages,
    ...(allRelatedRepos.length ? { related_repos: allRelatedRepos } : {}),
  };
}

const globPrefix = (glob: string): string => glob.split(/[*?{[]/, 1)[0];

/** 双向 glob 与静态前缀重叠判定；与 scope-overlap 共用单一事实源。 */
export function overlappingScopePaths(
  paths: readonly string[],
  others: readonly string[]
): string[] {
  return [
    ...new Set(
      paths.filter(path =>
        others.some(
          other =>
            path === other ||
            new Bun.Glob(other).match(path) ||
            new Bun.Glob(path).match(other) ||
            (globPrefix(path) !== path &&
              globPrefix(other) !== other &&
              (globPrefix(path).startsWith(globPrefix(other)) ||
                globPrefix(other).startsWith(globPrefix(path))))
        )
      )
    ),
  ];
}

/** 合包后若仍存在 >=2 个无依赖且 scope.write 不重叠的连通分量，按原拓扑顺序拆为独立子 Plan。 */
export function shardPlanComponents(
  plan: Plan,
  netLinesBudget?: Record<Pkg['size'], number>
): Plan[] {
  const coalesced = coalescePlanPackages(plan, netLinesBudget);
  if (coalesced.packages.length <= 1) return [plan];
  const ordered = milestones(coalesced).flatMap(m => m.packages);
  const ms = (p: Pkg): string => p.milestone ?? 'm1';
  const idxOf = new Map(ordered.map((p, i) => [p.id, i]));
  const msOf = new Map(ordered.map(p => [p.id, ms(p)]));
  const msEdges = new Set<string>();
  const edgeKey = (a: string, b: string): string => (a < b ? `${a}\0${b}` : `${b}\0${a}`);
  const parent = ordered.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a: number, b: number): void => {
    const ra = find(a),
      rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  for (let i = 0; i < ordered.length; i++) {
    const p = ordered[i];
    for (const dep of p.deps ?? []) {
      const j = idxOf.get(dep);
      if (j !== undefined) union(i, j);
      const depMs = msOf.get(dep);
      if (depMs && depMs !== ms(p)) msEdges.add(edgeKey(ms(p), depMs));
    }
  }
  for (let i = 0; i < ordered.length; i++) {
    for (let j = i + 1; j < ordered.length; j++) {
      if (find(i) === find(j)) continue;
      const a = ordered[i],
        b = ordered[j];
      if (
        (ms(a) !== ms(b) && msEdges.has(edgeKey(ms(a), ms(b)))) ||
        overlappingScopePaths(a.scope.write, b.scope.write).length > 0
      )
        union(i, j);
    }
  }
  const components = new Map<number, Pkg[]>();
  for (let i = 0; i < ordered.length; i++) {
    const root = find(i);
    const list = components.get(root);
    if (list) list.push(ordered[i]);
    else components.set(root, [ordered[i]]);
  }
  if (components.size <= 1) {
    const allRelatedRepos = relatedRepos(plan);
    return [allRelatedRepos.length ? { ...coalesced, related_repos: allRelatedRepos } : coalesced];
  }
  return [...components.values()].map(packages => {
    const shardRelatedRepos = relatedRepos(
      { ...coalesced, related_repos: plan.related_repos },
      packages
    );
    return {
      ...coalesced,
      packages,
      ...(shardRelatedRepos.length ? { related_repos: shardRelatedRepos } : {}),
    };
  });
}

/** 里程碑按依赖排序；里程碑内包按拓扑排序，同一 run 内串行执行。 */
export function milestones(plan: Plan): Milestone[] {
  const ids = plan.packages.map(p => p.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw new Error(`plan invalid: duplicate package id ${dup}`);
  const pkgs = topo(
    plan.packages,
    p => p.id,
    p => p.deps ?? [],
    'package'
  );
  const ms = (p: Pkg): string => p.milestone ?? 'm1';
  const msOf = new Map(pkgs.map(p => [p.id, ms(p)]));
  const names = [...new Set(plan.packages.map(ms))];
  const order = topo(
    names,
    n => n,
    n =>
      plan.packages
        .filter(p => ms(p) === n)
        .flatMap(p => (p.deps ?? []).map(d => msOf.get(d) ?? d))
        .filter(m => m !== n),
    'milestone'
  );
  return order.map(id => {
    const group = pkgs.filter(p => ms(p) === id);
    const risk = RISK_ORDER[Math.max(...group.map(p => RISK_ORDER.indexOf(p.risk)))];
    return {
      id,
      packages: group,
      risk,
      human: group.some(p => p.signoff === 'human'),
      review: plan.gemini_review === true || group.some(p => Boolean(p.review_reason?.trim())),
    };
  });
}

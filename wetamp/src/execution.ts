import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  resolveRoute,
  usesCoderWeights,
  type Alias,
  type Console,
  type RouteState,
  type Tiers,
} from './config';
import { capsOf, milestones, type Caps, type Plan, type Pkg } from './plan';
import { isEffortRung } from '@archon/provider-contract';
import { workflowLaunchPolicy, type LaunchPolicy } from '@archon/providers/launch-policy';
import { reviewRoundLimit } from '../templates/.archon/scripts/sa-check';

export type ExecutionRole = Parameters<typeof resolveRoute>[3];
/** Wrapper observations only; missing fields are unknown, never inferred from terminal state. */
export interface ExecutionReceipt {
  enqueued_at: string;
  admitted_at?: string;
  spawned_at?: string;
  settled_at?: string;
}
const PKG_SIZE_ORDER: readonly Pkg['size'][] = ['S', 'M', 'L'];
const maxPkgSize = (pkgs: readonly Pkg[]): Pkg['size'] | undefined =>
  pkgs.length
    ? PKG_SIZE_ORDER[Math.max(0, ...pkgs.map(p => PKG_SIZE_ORDER.indexOf(p.size)))]
    : undefined;

export interface ExecutionDescriptor {
  role: NonNullable<ExecutionRole>;
  risk: Pkg['risk'];
  round: number;
  milestone: string;
  packages: string[];
  scope: string[];
  caps: Caps[];
  kind?: Pkg['kind'];
  size?: Pkg['size'];
  coder?: { seed: string; provider: Alias['provider']; model: string; share_source?: string };
  profiles: Tiers['policy']['exec_profiles'];
}

/** One owner for generated coding-node identities and their package write scopes. */
export function nodePackages(plan: Plan, maxRounds = 6): Map<string, string[]> {
  const nodes = new Map<string, string[]>();
  for (const m of milestones(plan)) {
    const scope = m.packages.flatMap(x => x.scope.write);
    for (const p of m.packages)
      for (const role of ['code', 'repair'] as const) nodes.set(`${role}-${p.id}`, p.scope.write);
    nodes.set(`fix-${m.id}`, scope);
    nodes.set(`fix-resync-${m.id}`, scope);
    for (let round = 2; round <= maxRounds; round++) {
      nodes.set(`fix-${m.id}-r${String(round)}`, scope);
      nodes.set(`fix-resync-${m.id}-r${String(round)}`, scope);
    }
  }
  return nodes;
}

export function describeExecution(
  tiers: Tiers,
  role: ExecutionDescriptor['role'],
  risk: Pkg['risk'] = 'G1',
  round = 1,
  milestone = '',
  pkgs: Pkg[] = [],
  plan?: Plan
): ExecutionDescriptor {
  if (!Number.isInteger(round) || round < 1 || round > reviewRoundLimit(tiers.policy))
    throw new Error('execution: invalid round');
  const size = role !== 'review' ? maxPkgSize(pkgs) : undefined;
  return structuredClone({
    role,
    risk,
    round,
    milestone,
    packages: pkgs.map(p => p.id),
    scope: pkgs.flatMap(p => p.scope.write),
    caps: plan ? pkgs.map(p => capsOf(plan, p)) : [],
    ...(role !== 'review' && pkgs[0]?.kind ? { kind: pkgs[0].kind } : {}),
    ...(size ? { size } : {}),
    profiles: tiers.policy.exec_profiles,
  });
}

export function executionContract(node: string, round?: number): string {
  const local = node.split('.').at(-1) ?? node;
  const base = local
    .replace(/^resolve-resync-/, 'resolve-sync-')
    .replace(/^(review|fix)-resync-(?=.+-r\d+$)/, '$1-');
  if (
    typeof round === 'number' &&
    Number.isInteger(round) &&
    round >= 1 &&
    !/-r\d+$/.test(base) &&
    !base.startsWith('review-loop-')
  ) {
    const m = /^(review|fix)-(?:resync-)?(.+)$/.exec(base);
    if (m) return `${m[1]}-${m[2]}-r${String(round)}`;
  }
  return base;
}

/** Frozen node identities, not names interpreted again at every dispatch. */
export function executionTable(plan: Plan, tiers: Tiers): Record<string, ExecutionDescriptor> {
  const table: Record<string, ExecutionDescriptor> = {};
  const scopes = nodePackages(plan, reviewRoundLimit(tiers.policy));
  for (const m of milestones(plan)) {
    for (const p of m.packages) {
      for (const role of ['code', 'repair'] as const)
        table[`${role}-${p.id}`] = describeExecution(tiers, role, p.risk, 1, m.id, [p], plan);
    }
    for (let round = 1; round <= reviewRoundLimit(tiers.policy); round++) {
      const review = describeExecution(
        tiers,
        'review',
        m.risk,
        round,
        m.id,
        // 评审基线是前序里程碑的 land head，只覆盖本里程碑增量；作者排除与 gate 的 PKGS 一致。
        m.packages,
        plan
      );
      table[`review-${m.id}-r${String(round)}`] = review;
      if (round === 1) table[`review-${m.id}`] = review;
      if (round >= 1)
        table[`fix-${m.id}-r${String(round)}`] = describeExecution(
          tiers,
          'repair',
          m.risk,
          round,
          m.id,
          m.packages,
          plan
        );
      if (round === 2) table[`fix-${m.id}`] = table[`fix-${m.id}-r${String(round)}`];
    }
    const resolver = describeExecution(tiers, 'repair', m.risk, 1, m.id, [m.packages[0]], plan);
    table[`resolve-sync-${m.id}`] = resolver;
    table[`resolve-sync-review-${m.id}`] = resolver;
    table[`review-resync-${m.id}`] = table[`review-${m.id}-r1`];
    table[`fix-resync-${m.id}`] = table[`fix-${m.id}`] ?? structuredClone(resolver);
  }
  for (const [node, descriptor] of Object.entries(table))
    descriptor.scope = [...(scopes.get(node) ?? descriptor.scope)];
  return table;
}

export function bindCoderRoutes(
  table: Record<string, ExecutionDescriptor>,
  plan: Plan,
  tiers: Tiers,
  run: string,
  state: RouteState,
  prior?: Record<string, ExecutionDescriptor>
): void {
  for (const descriptor of Object.values(table)) {
    if (descriptor.role !== 'code' && descriptor.role !== 'repair') continue;
    if (!usesCoderWeights(tiers, descriptor.kind, plan.mode, descriptor.size)) continue;
    const pkg = descriptor.packages[0];
    const key = `code-${pkg}`;
    const frozen = table[key].coder ?? prior?.[key]?.coder;
    const poolModels =
      (descriptor.kind && tiers.routing.coder.by_kind?.[descriptor.kind]
        ? undefined
        : descriptor.size && tiers.routing.coder.by_size?.[descriptor.size]?.models) ??
      tiers.routing.coder.models;
    if (frozen && poolModels.includes(frozen.model)) {
      descriptor.coder = frozen;
      continue;
    }
    const seed = JSON.stringify([run, pkg]);
    const { candidates, distribution } = executionRoute(
      tiers,
      plan.console ?? 'claude',
      plan.mode,
      descriptor,
      [],
      state,
      false,
      seed
    );
    const { provider, model } = candidates[0];
    descriptor.coder = { seed, provider, model, share_source: distribution?.share_source };
  }
}

export function readExecutionTable(
  path: string,
  plan: Plan,
  tiers: Tiers
): Record<string, ExecutionDescriptor> {
  let table: Record<string, ExecutionDescriptor>;
  try {
    table = JSON.parse(readFileSync(path, 'utf8')) as Record<string, ExecutionDescriptor>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const metadata = join(dirname(path), 'engine.json');
    if (existsSync(metadata)) {
      const recorded: unknown = JSON.parse(readFileSync(metadata, 'utf8'));
      if (typeof recorded !== 'object' || recorded === null || Array.isArray(recorded))
        throw new Error('policy: invalid engine metadata');
      if ('execution_contract' in recorded && recorded.execution_contract !== undefined)
        throw new Error('policy: execution table missing from a contract run');
    }
    // The sole pre-contract adapter; all newly generated sources persist the table.
    table = executionTable(plan, tiers);
  }
  return table;
}

export function executionForNode(
  table: Record<string, ExecutionDescriptor>,
  node: string,
  tiers: Tiers
): ExecutionDescriptor {
  const descriptor = Object.hasOwn(table, node) ? table[node] : undefined;
  if (!descriptor) throw new Error(`policy: unknown node ${node}`);
  if (
    !['code', 'repair', 'review', 'command'].includes(descriptor.role) ||
    !['G0', 'G1', 'G2'].includes(descriptor.risk) ||
    !Number.isInteger(descriptor.round) ||
    descriptor.round < 1 ||
    descriptor.round > reviewRoundLimit(tiers.policy)
  )
    throw new Error(`policy: invalid execution descriptor ${node}`);
  return structuredClone(descriptor);
}

export function executionRoute(
  tiers: Tiers,
  console: Console,
  mode: string | undefined,
  descriptor: ExecutionDescriptor,
  authors: string[] = [],
  state?: RouteState,
  allowEmpty = false,
  seed = descriptor.coder?.seed,
  preferred?: Alias['provider'] | null
) {
  return resolveRoute(
    tiers,
    console,
    mode,
    descriptor.role,
    descriptor.risk,
    descriptor.round,
    authors,
    state,
    allowEmpty,
    seed,
    preferred === null ? undefined : (preferred ?? descriptor.coder?.provider),
    descriptor.kind,
    descriptor.size
  );
}

export function executionLaunch(descriptor: ExecutionDescriptor, candidate: Alias): LaunchPolicy {
  const profile = descriptor.profiles[descriptor.role === 'review' ? 'reviewer' : 'coder'];
  return {
    effort: candidate.effort,
    codex: profile.codex ?? {},
  };
}

export function executionNode(descriptor: ExecutionDescriptor, candidate: Alias) {
  if (candidate.provider === 'agy') return {};
  if (candidate.provider === 'grok') {
    if (!isEffortRung(candidate.effort)) throw new Error('execution: unsupported effort');
    return { effort: candidate.effort };
  }
  return {
    ...workflowLaunchPolicy(executionLaunch(descriptor, candidate), candidate.provider),
  };
}

function matchesRiskPath(pattern: string, path: string): boolean {
  const norm = path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
  if (!pattern || !norm) return false;
  const target = (pattern.includes('/') ? norm : basename(norm)).toLowerCase();
  const glob = new Bun.Glob(pattern.toLowerCase());
  return glob.match(target) || (!target.endsWith('/') && glob.match(`${target}/`));
}

export interface PackageScaling {
  pkgSize: Pkg['size'];
  thorough: boolean;
  allG0?: boolean;
}

/** 按关联包解析规模（多包取最大）及是否命中 G2、显式 review 或 risk_paths 白名单。 */
export function resolvePackageScaling(
  plan: Plan,
  packageIds: readonly string[],
  riskPaths: readonly string[] = []
): PackageScaling {
  let sizeIdx = 0;
  let thorough = false;
  const packages = plan.packages.filter(p => packageIds.includes(p.id));
  for (const pkg of packages) {
    const idx = PKG_SIZE_ORDER.indexOf(pkg.size);
    if (idx > sizeIdx) sizeIdx = idx;
    if (
      pkg.risk === 'G2' ||
      pkg.review === true ||
      Boolean(pkg.review_reason?.trim()) ||
      pkg.scope.write.some(p => riskPaths.some(g => matchesRiskPath(g, p)))
    )
      thorough = true;
  }
  return {
    pkgSize: PKG_SIZE_ORDER[sizeIdx],
    thorough,
    allG0: packages.length > 0 && !thorough && packages.every(pkg => pkg.risk === 'G0'),
  };
}

const DEFAULT_CODER_BY_SIZE: Record<Pkg['size'], string> = { S: 'medium', M: 'medium', L: 'high' };

/** 仅对编码角色（code/repair）按配置表与规模/高危标记分级推理档位，军师（review）保持原档位。 */
export function codingEffortFor(
  role: ExecutionDescriptor['role'],
  scaling: PackageScaling,
  isFix = false,
  coderPolicy?: Tiers['policy']['effort']['coder'],
  g0Effort?: string
): string | undefined {
  if (role !== 'code' && role !== 'repair') return undefined;
  if (isFix || role === 'repair') return coderPolicy?.repair ?? 'high';
  if (scaling.allG0 && scaling.pkgSize === 'S') return g0Effort ?? 'low';
  if (scaling.thorough) return coderPolicy?.thorough ?? 'high';
  return coderPolicy?.by_size?.[scaling.pkgSize] ?? DEFAULT_CODER_BY_SIZE[scaling.pkgSize];
}

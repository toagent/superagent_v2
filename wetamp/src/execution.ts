import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  resolveRoute,
  usesCoderWeights,
  type Alias,
  type Console,
  type RouteState,
  type Tiers,
} from './config';
import { capsOf, milestones, type Caps, type Plan, type Pkg } from './plan';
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
export interface ExecutionDescriptor {
  role: NonNullable<ExecutionRole>;
  risk: Pkg['risk'];
  round: number;
  milestone: string;
  packages: string[];
  scope: string[];
  caps: Caps[];
  kind?: Pkg['kind'];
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
  return structuredClone({
    role,
    risk,
    round,
    milestone,
    packages: pkgs.map(p => p.id),
    scope: pkgs.flatMap(p => p.scope.write),
    caps: plan ? pkgs.map(p => capsOf(plan, p)) : [],
    ...(role !== 'review' && pkgs[0]?.kind ? { kind: pkgs[0].kind } : {}),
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
    if (!usesCoderWeights(tiers, descriptor.kind, plan.mode)) continue;
    const pkg = descriptor.packages[0];
    const key = `code-${pkg}`;
    const frozen = table[key].coder ?? prior?.[key]?.coder;
    if (frozen && tiers.routing.coder.models.includes(frozen.model)) {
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

export const readExecution = (
  path: string,
  plan: Plan,
  tiers: Tiers,
  node: string
): ExecutionDescriptor => executionForNode(readExecutionTable(path, plan, tiers), node, tiers);

export function executionRoute(
  tiers: Tiers,
  console: Console,
  mode: string | undefined,
  descriptor: ExecutionDescriptor,
  authors: string[] = [],
  state?: RouteState,
  allowEmpty = false,
  seed = descriptor.coder?.seed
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
    descriptor.coder?.provider,
    descriptor.kind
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
  return {
    ...workflowLaunchPolicy(executionLaunch(descriptor, candidate), candidate.provider),
  };
}

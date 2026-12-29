import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  codingEffortFor,
  describeExecution,
  executionContract,
  executionForNode,
  executionLaunch,
  executionNode,
  executionRoute,
  executionTable,
  nodePackages,
  readExecutionTable,
  resolvePackageScaling,
} from '../src/execution';
import { effortFor, loadTiers } from '../src/config';
import type { Plan } from '../src/plan';
import { reviewRoundLimit } from '../templates/.archon/scripts/sa-check';
import { tmp } from './helpers';
import { executePolicy } from '../src/policy-executor';

const tiers = loadTiers();
const MAX_ROUNDS = reviewRoundLimit(tiers.policy);
const plan = JSON.parse(
  readFileSync(join(import.meta.dir, 'fixtures/plan-two-pkgs.json'), 'utf8')
) as Plan;

test('resync aliases map to frozen contracts and ordinary node ids stay literal', () => {
  expect(
    ['resolve-resync-m1', 'fix-resync-m1-r2', 'review-resync-m1-r1'].map(executionContract)
  ).toEqual(['resolve-sync-m1', 'fix-m1-r2', 'review-m1-r1']);
  for (const node of [
    '',
    'code-resync-m1',
    'resolve-sync-review-m1',
    'review-m1-r1',
    'review-resync-m1',
  ])
    expect(executionContract(node)).toBe(node);
});

test('frozen descriptors and both entry points share risk/round effort and native profiles', () => {
  for (const risk of ['G0', 'G1', 'G2'] as const)
    for (const role of ['code', 'repair', 'review'] as const)
      for (let round = 1; round <= MAX_ROUNDS; round++) {
        const descriptor = describeExecution(tiers, role, risk, round);
        const route = executionRoute(tiers, 'codex', 'strict', descriptor, [
          tiers.routing.coder.models[0],
        ]);
        for (const candidate of route.candidates) {
          expect(candidate.effort).toBe(effortFor(tiers, role, risk, round));
          expect(executionLaunch(descriptor, candidate)).not.toHaveProperty('readonly');
          expect(String(executionNode(descriptor, candidate).effort)).toBe(candidate.effort);
        }
      }
  const descriptor = describeExecution(tiers, 'review', 'G2');
  const authors = tiers.routing.reviewer.by_console.codex;
  expect(() => executionRoute(tiers, 'codex', 'strict', descriptor, authors)).toThrow(
    'no eligible review'
  );
});

test('new runs read persisted identities; only missing tables use the historical adapter', () => {
  const path = join(tmp(), 'execution.json');
  const table = executionTable(plan, tiers);
  const [node, descriptor] = Object.entries(table)[0];
  expect(executionForNode(readExecutionTable(path, plan, tiers), node, tiers)).toEqual(descriptor);
  table['resolve-resync-m1'] = { ...table['resolve-sync-m1'], scope: ['old-scope'] };
  // Deliberately change the input plan: a new run must not reconstruct it at dispatch.
  writeFileSync(path, JSON.stringify(table));
  expect(
    executionForNode(readExecutionTable(path, { ...plan, packages: [] }, tiers), node, tiers)
  ).toEqual(descriptor);
  expect(
    executionForNode(readExecutionTable(path, plan, tiers), 'resolve-resync-m1', tiers).scope
  ).toEqual(['old-scope']);
  expect(() => executionForNode(readExecutionTable(path, plan, tiers), 'unknown', tiers)).toThrow(
    'unknown node'
  );
  writeFileSync(path, '{');
  expect(() => executionForNode(readExecutionTable(path, plan, tiers), node, tiers)).toThrow();
  const missing = join(tmp(), 'execution.json');
  writeFileSync(join(missing, '..', 'engine.json'), JSON.stringify({ execution_contract: 1 }));
  expect(() => executionForNode(readExecutionTable(missing, plan, tiers), node, tiers)).toThrow(
    'execution table missing'
  );
});

test('explicit unlimited tokens ignores reserves and spend while preserving launch admission', async () => {
  const candidate = { provider: 'codex' as const, model: 'fixture', effort: 'medium' };
  let calls = 0;
  const execution = {
    node: 'code-fixture',
    candidates: [candidate],
    artifacts: tmp(),
    provider: 'codex' as const,
    budget: { weighted_tokens: 0, unlimited_tokens: true as const, launches: 2 },
    floor: 100,
    events: () => [],
    options: () => ({}),
    async *sendQuery() {
      calls++;
      yield { type: 'result' as const, tokens: { input: 1e16, output: 0 } };
      yield { type: 'settled' as const };
    },
  };
  const collect = async () => {
    const chunks = [];
    for await (const c of executePolicy(execution, '', '/scratch')) chunks.push(c);
    return chunks;
  };
  expect((await collect()).at(-2)).not.toHaveProperty('failure');
  expect((await collect()).at(-2)).not.toHaveProperty('failure');
  expect((await collect()).at(-2)).not.toHaveProperty('failure');
  expect(calls).toBe(3);
});

test('reviewer failover pool excludes authors and preserves write-capable profiles', async () => {
  const author = 'claude-opus-5';
  const t = structuredClone(tiers);
  t.routing.reviewer.by_risk = { G1: ['gpt-6.1-sol', author, 'claude-sonnet-5'] };
  const descriptor = describeExecution(t, 'review', 'G1');
  const candidates = executionRoute(t, 'codex', 'auto', descriptor, [author]).candidates;
  const called: string[] = [];
  const chunks = [];
  const sendQuery = async function* () {
    yield {
      type: 'result' as const,
      isError: true,
      failure: { class: 'overloaded' as const, evidence: 'typed' },
    };
    yield { type: 'settled' as const };
  };
  for await (const chunk of executePolicy(
    {
      node: 'review-m1-r1',
      candidates,
      artifacts: tmp(),
      provider: 'codex',
      requestedModel: candidates[0].model,
      budget: { weighted_tokens: 100000 },
      floor: 0,
      events: () => [],
      options: candidate => {
        called.push(candidate.model);
        return {
          model: candidate.model,
          nodeConfig: executionNode(descriptor, candidate),
        };
      },
      sendQuery,
      sendQueryFor: candidate =>
        async function* (_p, _cwd, session, options) {
          expect(candidate.model).not.toBe(author);
          expect(session).toBeUndefined();
          expect(options?.nodeConfig?.sandbox).toBeUndefined();
          expect(options?.nodeConfig?.denied_tools).toBeUndefined();
          yield { type: 'result', text: 'reviewed' };
          yield { type: 'settled' };
        },
    },
    'p',
    '/scratch',
    'author-session'
  ))
    chunks.push(chunk);
  expect(called).toEqual(['gpt-6.1-sol', 'claude-sonnet-5']);
  expect(chunks.at(-2)).toMatchObject({ text: 'reviewed' });
});

test('dynamic loop node ids map with round to execution contracts and package scopes', () => {
  expect(executionContract('review-m1', 1)).toBe('review-m1-r1');
  expect(executionContract('fix-m1', 2)).toBe('fix-m1-r2');
  expect(executionContract('review-resync-m1', 1)).toBe('review-m1-r1');
  expect(executionContract('fix-resync-m1', 3)).toBe('fix-m1-r3');
  expect(executionContract('review-loop-m1.review-m1', 2)).toBe('review-m1-r2');
  expect(executionContract('integrate-m1.resync-review-m1.fix-resync-m1', 2)).toBe('fix-m1-r2');
  expect(executionContract('review-m1-r1', 3)).toBe('review-m1-r1');
  expect(executionContract('review-m1', 0)).toBe('review-m1');
  expect(executionContract('review-loop-m1', 1)).toBe('review-loop-m1');
  expect(executionContract('code-resync-m1', 2)).toBe('code-resync-m1');
  const scopes = nodePackages(plan);
  expect(scopes.get('fix-m1')).toEqual(scopes.get('fix-m1-r2'));
  expect(scopes.get('fix-resync-m1')).toEqual(scopes.get('fix-m1-r2'));
  const table = executionTable(plan, tiers);
  expect(table['review-m1']).toEqual(table['review-m1-r1']);
  expect(table['review-resync-m1']).toEqual(table['review-m1-r1']);
  expect(table['fix-m1']).toEqual(table['fix-m1-r2']);
  expect(table['fix-resync-m1']).toEqual(table['fix-m1-r2']);
});

test('package scaling resolves max size, thoroughness, and coding effort', () => {
  const b: Plan['packages'][number] = { ...plan.packages[0], size: 'S', risk: 'G1', review: false };
  const mk = (id: string, o: Partial<typeof b> = {}) => ({
    ...b,
    id,
    review_reason: undefined,
    scope: { write: [`src/${id}.ts`] },
    ...o,
  });
  const pkgs = [
    mk('s', { scope: { write: ['src/author.ts'] } }),
    mk('l', { size: 'L' }),
    mk('g2', { risk: 'G2' }),
    mk('rev', { review: true }),
    mk('rr', { review_reason: 'audit' }),
    mk('wl', { scope: { write: ['src/auth'] } }),
    mk('df', { scope: { write: ['ops/Dockerfile.prod'] } }),
  ];
  const sc = (ids: string[], rp = tiers.policy.risk_paths) => {
    const r = resolvePackageScaling({ ...plan, packages: pkgs }, ids, rp);
    return `${r.pkgSize}:${Number(r.thorough)}`;
  };
  const qs = [[], ['missing'], ['s'], ['s', 'l'], ['s', 'g2'], ['rev'], ['rr'], ['wl'], ['df']];
  expect(qs.map(x => sc(x)).join(',')).toBe('S:0,S:0,S:0,L:0,S:1,S:1,S:1,S:1,S:1');
  expect(sc(['wl'], [])).toBe('S:0');
  const e = (r: 'code' | 'repair' | 'review', sz: 'S' | 'M' | 'L', th = false, fx = false) =>
    codingEffortFor(r, { pkgSize: sz, thorough: th }, fx) ?? '-';
  expect([e('code', 'S'), e('repair', 'S'), e('code', 'M'), e('repair', 'M')]).toEqual([
    'medium',
    'high',
    'medium',
    'high',
  ]);
  expect([
    e('code', 'L'),
    e('code', 'S', true),
    e('repair', 'S', false, true),
    e('review', 'L', true),
  ]).toEqual(['high', 'high', 'high', '-']);
  expect(codingEffortFor('code', { pkgSize: 'S', thorough: false, allG0: true })).toBe('low');
  const custom = { first: 'medium', repair: 'xhigh', by_size: { S: 'minimal' }, thorough: 'xhigh' };
  expect([
    codingEffortFor('code', { pkgSize: 'S', thorough: false }, false, custom),
    codingEffortFor('code', { pkgSize: 'S', thorough: true }, false, custom),
    codingEffortFor('repair', { pkgSize: 'S', thorough: false }, false, custom),
    codingEffortFor('repair', { pkgSize: 'S', thorough: false }, false, {
      first: 'medium',
      repair: 'medium',
    }),
  ]).toEqual(['minimal', 'xhigh', 'xhigh', 'medium']);
  const prod = {
    first: 'medium',
    repair: 'high',
    by_size: { S: 'medium', M: 'medium', L: 'high' },
    thorough: 'high',
  };
  const g0S = { pkgSize: 'S' as const, thorough: false, allG0: true };
  expect([
    codingEffortFor('code', g0S, false, prod, 'low'),
    codingEffortFor('code', g0S, false, prod),
    codingEffortFor('code', { pkgSize: 'S', thorough: false }, false, prod, 'low'),
    codingEffortFor('repair', g0S, false, prod, 'low'),
    codingEffortFor('code', g0S, true, prod, 'low'),
  ]).toEqual(['low', 'low', 'medium', 'high', 'high']);
  expect(describeExecution(tiers, 'code', 'G1', 1, 'm1', [pkgs[0], pkgs[1]]).size).toBe('L');
});

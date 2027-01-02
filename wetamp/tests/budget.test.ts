import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertGeneratedWorkflow, buildWorkflow } from '../src/generate';
import { milestones, type Plan } from '../src/plan';
import {
  budgetExceeded,
  diffShapeFromCounts,
  netLineBudgetFromNumstat,
} from '../templates/.archon/scripts/sa-check';

const fixture = JSON.parse(
  readFileSync(join(import.meta.dir, 'fixtures/plan-two-pkgs.json'), 'utf8')
) as Plan;

test('an absent or unexceeded max_net_lines does not trigger the gate', () => {
  expect(budgetExceeded(undefined, 100)).toBeFalse();
  expect(budgetExceeded(5, 5)).toBeFalse();
});

test('an exceeded budget has no native approval gate', () => {
  const plan = structuredClone(fixture);
  plan.packages = [plan.packages[0]];
  const observed = buildWorkflow(plan, milestones(plan), 'budget-observed', '/GEN');
  const observedVerify = (observed.nodes as { id: string; with?: Record<string, unknown> }[]).find(
    node => node.id === 'verify-core'
  )!;
  expect(typeof observedVerify.with?.generated_paths).toBe('string');
  expect(observedVerify.with).not.toHaveProperty('run_base');
  plan.packages[0].max_net_lines = 1;
  const workflow = buildWorkflow(plan, milestones(plan), 'budget', '/GEN');
  const nodes = workflow.nodes as {
    id: string;
    when?: string;
    with?: Record<string, unknown>;
  }[];
  const verify = nodes.find(node => node.id === 'verify-core')!;
  expect(budgetExceeded(1, 2)).toBeTrue();
  expect(verify.with).toMatchObject({ run_base: '$sync-m1-ready.output.merge_base' });
  expect(nodes.some(node => node.id === 'human-budget-core')).toBeFalse();
  expect(() => assertGeneratedWorkflow(workflow, true)).not.toThrow();
});

test('net lines exclude tests, golden paths and generator-declared outputs', () => {
  const raw = [
    '8\t1\tsrc/main.ts',
    '20\t0\ttests/main.ts',
    '3\t0\tsrc/main.test.ts',
    '9\t0\ttests/golden/result.yaml',
    '7\t0\tgenerated/types.ts',
    '-\t-\tsrc/web/icon.png',
  ].join('\0');
  expect(netLineBudgetFromNumstat(raw, ['generated/types.ts'])).toMatchObject({
    added: 8,
    deleted: 1,
    net: 7,
    used: 7,
  });
  expect(diffShapeFromCounts({ added: 79, deleted: 0, net: 79 }).pure_addition).toBeFalse();
  expect(diffShapeFromCounts({ added: 80, deleted: 8, net: 80 }).pure_addition).toBeTrue();
  expect(diffShapeFromCounts({ added: 89, deleted: 9, net: 80 }).pure_addition).toBeFalse();
  expect(diffShapeFromCounts({ added: 80, deleted: 10, net: 70 }).pure_addition).toBeFalse();
});

test('net lines exclude conventional test paths and count nearby source names', () => {
  const testPaths = [
    'tests/unit.go',
    'pkg/test/helpers.py',
    'pkg/__tests__/helpers.js',
    'pkg/golden/output.yaml',
    'pkg/server_test.go',
    'pkg/test_routes.py',
    'pkg/routes_test.py',
    'conftest.py',
    'pkg/server_spec.rb',
    ...['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'].flatMap(ext => [
      `pkg/view.test.${ext}`,
      `pkg/view.spec.${ext}`,
    ]),
  ];
  const sourcePaths = [
    'spec/openapi.yaml',
    ...['testing.go', 'contest.py', 'latest.ts', 'attest_utils.py'].map(name => `src/${name}`),
    ...['test', 'tests', '__tests__'].map(name => `src/${name}`),
    'src/conftest.py.bak',
    'src/server_spec.rbs',
    'src/test_routes.py/schema.yaml',
    'src/view.spec.ts/impl.ts',
    'src/view.spec.ts.bak',
  ];
  const rows = testPaths.map(path => `5\t0\t${path}`);
  rows.push(...sourcePaths.map(path => `2\t1\t${path}`));
  expect(netLineBudgetFromNumstat(rows.join('\0'), []).used).toBe(sourcePaths.length);
});

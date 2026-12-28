import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { applyPlanRules, freezePlanRules } from '../src/plan-rules';
import { loadPlan, type Plan } from '../src/plan';
import { fixturePlan, gitRepo, sh, tmp } from './helpers';

const setup = () => {
  const root = tmp(),
    repo = gitRepo(root);
  const source = join(repo, 'tools/qa/gate.py');
  mkdirSync(dirname(source), { recursive: true });
  writeFileSync(source, 'export {}\n');
  sh('git add . && git -c user.name=t -c user.email=t@l commit -qm source', repo);
  const path = fixturePlan(root, repo, value => {
    const pkg = (value.packages as Record<string, unknown>[])[0];
    value.packages = [pkg];
    value.base_ref = 'HEAD';
    pkg.scope = { write: ['tools/qa/gate.py'] };
  });
  const rules = (value: unknown) => {
    mkdirSync(join(repo, '.superagent'), { recursive: true });
    writeFileSync(join(repo, '.superagent/rules.json'), JSON.stringify(value));
  };
  return { root, repo, path, plan: () => loadPlan(path, [root]), rules };
};

test('missing and invalid rules preserve context in their results', () => {
  const s = setup(),
    plan = s.plan();
  expect(applyPlanRules(plan)).toEqual({ plan, warnings: [], rejected: false, added: 0 });
  s.rules({ required_checks: [{ when: ['**'], check: { cmd: 'true' } }] });
  expect(() => applyPlanRules(s.plan())).toThrow(/required_checks\/0\/check.*timeout_s/);
  const rulesPath = join(s.repo, '.superagent/rules.json');
  writeFileSync(rulesPath, '{');
  expect(() => applyPlanRules(s.plan())).toThrow(rulesPath);
  expect(() => applyPlanRules(s.plan())).toThrow(/JSON/);
});

test('frozen exact, directory and glob scopes plus size limits reject unless overridden', () => {
  const s = setup();
  s.rules({ frozen: ['tools/qa'], limits: { max_size: 'M' } });
  for (const write of ['tools/qa/gate.py', 'tools/qa/', 'tools/**/*.py']) {
    const plan = s.plan();
    plan.packages[0].scope.write = [write];
    expect(applyPlanRules(plan).rejected).toBe(true);
  }
  const unrelated = s.plan();
  unrelated.packages[0].scope.write = ['docs/**'];
  expect(applyPlanRules(unrelated).rejected).toBe(false);
  const large = s.plan();
  large.packages[0].size = 'L';
  expect(applyPlanRules(large).warnings.join('\n')).toContain('limits.max_size M');
  expect(applyPlanRules(large, 'approved exception').rejected).toBe(false);
});

test('required checks append once without changing requirement indexes or obeying override', () => {
  const s = setup(),
    check = { cmd: 'required-check', timeout_s: 9 };
  s.rules({ required_checks: [{ when: ['tools/qa'], check }] });
  const plan = s.plan();
  plan.packages[0].requirements = [{ id: 'r', text: 'kept', verified_by: [0] }];
  const applied = applyPlanRules(plan, 'does not skip checks');
  expect(applied.plan.packages[0].accept.at(-1)).toEqual(check);
  expect(applied.plan.packages[0].requirements?.[0].verified_by).toEqual([0]);
  expect(applyPlanRules(applied.plan).added).toBe(0);
  const unmatched = s.plan();
  unmatched.packages[0].scope.write = ['docs/**'];
  expect(applyPlanRules(unmatched).plan.packages[0].accept).toEqual(unmatched.packages[0].accept);

  const repo = join(import.meta.dir, '../..'),
    self = s.plan() as Plan;
  self.repo = repo;
  self.base_ref = sh('git rev-parse HEAD', repo).trim();
  self.packages[0].scope.write = ['wetamp/src/plan-rules.ts'];
  // Packages ship on their focused smoke checks; the full suite is not injected per package.
  const wetampChecks = applyPlanRules(self).plan.packages[0].accept;
  expect(wetampChecks.some(check => check.cmd === 'cd wetamp && bun run type-check')).toBe(true);
  expect(wetampChecks.at(-1)?.cmd).toContain('tests/plan-rules.test.ts');
  expect(wetampChecks.some(check => check.cmd === 'cd wetamp && bun run test')).toBe(false);
  expect(wetampChecks.some(check => check.cmd.includes('mutations.test.ts'))).toBe(false);

  self.packages[0].scope.write = ['README.md'];
  expect(applyPlanRules(self).plan.packages[0].accept).toEqual(self.packages[0].accept);
});

test('required scope rejects missing companion files even with an override', () => {
  const s = setup();
  s.rules({
    required_scope: [
      {
        when: ['tools/qa'],
        include: ['tools/qa/contract.ts', 'tools/qa/scenario.test.ts'],
      },
    ],
  });
  expect(() => applyPlanRules(s.plan())).toThrow(
    /scope\.write missing tools\/qa\/contract\.ts, tools\/qa\/scenario\.test\.ts/
  );
  expect(() => applyPlanRules(s.plan(), 'approved exception')).toThrow(/required_scope/);

  const complete = s.plan();
  complete.packages[0].scope.write.push('tools/qa/contract.ts', 'tools/qa/scenario.test.ts');
  expect(applyPlanRules(complete).rejected).toBe(false);
  const unrelated = s.plan();
  unrelated.packages[0].scope.write = ['docs/**'];
  expect(applyPlanRules(unrelated).rejected).toBe(false);
});

test('root package infers tests only with project rules', () => {
  const s = setup();
  writeFileSync(join(s.repo, 'package.json'), '{}');
  mkdirSync(join(s.repo, 'src'));
  mkdirSync(join(s.repo, 'tests'));
  writeFileSync(join(s.repo, 'src/core.ts'), 'export const x = 1');
  writeFileSync(join(s.repo, 'tests/core.test.ts'), "import { x } from '../src/core'");
  const plan = s.plan();
  plan.packages[0].scope.write = ['src/core.ts'];
  expect(applyPlanRules(plan).added).toBe(0);
  s.rules({});
  expect(applyPlanRules(plan).plan.packages[0].accept.at(-1)?.cmd).toBe(
    'bun test --timeout 300000 tests/core.test.ts'
  );
});

test('graph TIA appends affected wetamp tests, excludes scenarios, freezes snapshot, and skips docs', () => {
  const s = setup(),
    repo = join(import.meta.dir, '../..'),
    plan = s.plan() as Plan;
  plan.repo = repo;
  plan.base_ref = sh('git rev-parse HEAD', repo).trim();
  plan.packages[0].scope.write = ['wetamp/src/engine/index.ts'];
  const applied = applyPlanRules(plan);
  const tiaCheck = applied.plan.packages[0].accept.at(-1);
  expect(tiaCheck?.timeout_s).toBe(1200);
  expect(tiaCheck?.cmd).toStartWith('cd wetamp && bun test --timeout 300000 ');
  const tiaTests = tiaCheck!.cmd.replace('cd wetamp && bun test --timeout 300000 ', '').split(' ');
  expect(tiaTests).toContain('tests/cli-supervise.test.ts');
  expect(tiaTests).toContain('tests/engine-promote.test.ts');
  expect(tiaTests.length).toBeLessThanOrEqual(16);
  expect(tiaTests.some(t => t.startsWith('tests/scenarios/'))).toBe(false);
  expect(applied.added).toBeGreaterThanOrEqual(2);
  expect(applyPlanRules(applied.plan).added).toBe(0);
  const freezeDir = tmp();
  freezePlanRules(applied.plan, freezeDir);
  const frozen = JSON.parse(readFileSync(join(freezeDir, 'project-rules.json'), 'utf8')) as {
    tia?: { pkg: string; tests: string[]; capped: boolean }[];
  };
  expect(frozen.tia?.[0].pkg).toBe(plan.packages[0].id);
  expect(frozen.tia?.[0].tests).toContain('tests/cli-supervise.test.ts');
  expect(frozen.tia?.[0].capped).toBe(true);
  const docs = s.plan() as Plan;
  docs.repo = repo;
  docs.base_ref = plan.base_ref;
  docs.packages[0].scope.write = ['README.md'];
  expect(applyPlanRules(docs).added).toBe(0);
});

test('graph TIA deduplicates accept, caps high fan-out by priority, excludes scenarios, and respects override', () => {
  const s = setup();
  s.rules({});
  const w = (rel: string, body: string) => {
    const abs = join(s.repo, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  };
  w('wetamp/package.json', '{}');
  w('wetamp/src/core.ts', 'export const x = 1;\n');
  w('wetamp/src/mid.ts', "export { x } from './core';\n");
  w('wetamp/tests/core.test.ts', "import { x } from '../src/core'; void x;\n");
  w('wetamp/tests/direct.test.ts', "import { x } from '../src/core'; void x;\n");
  w('wetamp/tests/scenarios/heavy.test.ts', "import { x } from '../src/core'; void x;\n");
  for (let i = 1; i <= 18; i++)
    w(
      `wetamp/tests/z-${String(i).padStart(2, '0')}.test.ts`,
      "import { x } from '../src/mid'; void x;\n"
    );
  sh('git add . && git -c user.name=t -c user.email=t@l commit -qm graph', s.repo);
  const plan = s.plan();
  plan.packages[0].scope.write = ['wetamp/src/core.ts'];
  plan.packages[0].accept.push({
    cmd: 'cd wetamp && bun test tests/direct.test.ts',
    timeout_s: 60,
  });
  const tiaTests = applyPlanRules(plan)
    .plan.packages[0].accept.at(-1)!
    .cmd.replace('cd wetamp && bun test --timeout 300000 ', '')
    .split(' ');
  expect(tiaTests).toContain('tests/core.test.ts');
  expect(tiaTests).not.toContain('tests/direct.test.ts');
  expect(tiaTests.some(t => t.startsWith('tests/scenarios/'))).toBe(false);
  expect(tiaTests.length).toBe(15);
  expect(applyPlanRules(plan, 'manual override').added).toBe(0);
});

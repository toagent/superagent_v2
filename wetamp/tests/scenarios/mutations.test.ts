import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_MUTATIONS, MUTATION_SHARDS, runMutations } from './mutations-runner';

test('project rules type-check and require the scenario companion for every mutation target', () => {
  const repo = join(import.meta.dir, '../../..');
  const rules = JSON.parse(readFileSync(join(repo, '.superagent/rules.json'), 'utf8')) as {
    required_checks?: {
      when: string[];
      check: { cmd: string; timeout_s?: number };
    }[];
    required_scope?: { when: string[]; include: string[] }[];
  };
  const required = rules.required_checks?.find(
      rule => rule.check.cmd === 'cd wetamp && bun run type-check'
    ),
    companion = rules.required_scope?.find(rule =>
      rule.include.includes('wetamp/tests/scenarios/mutations.test.ts')
    );
  expect(required?.check).toMatchObject({ timeout_s: 900 });
  for (const file of new Set(ALL_MUTATIONS.map(mutation => `wetamp/${mutation.file}`))) {
    expect(required?.when.some(pattern => new Bun.Glob(pattern).match(file))).toBe(true);
    expect(companion?.when.some(pattern => new Bun.Glob(pattern).match(file))).toBe(true);
  }
});

test('mutation shards cover all 31 mutations without duplicates and every anchor exists in source', () => {
  const repo = join(import.meta.dir, '../../..');
  expect(Object.keys(MUTATION_SHARDS)).toEqual([
    'generate-1',
    'generate-2',
    'land-context',
    'sa-check-1',
    'sa-check-2',
    'sa-check-3',
  ]);
  const flattened = Object.values(MUTATION_SHARDS).flat();
  expect(flattened).toHaveLength(31);
  expect(flattened).toEqual(ALL_MUTATIONS);
  expect(new Set(flattened).size).toBe(31);
  const fingerprints = new Set(
    flattened.map(m =>
      JSON.stringify([m.file, m.from, m.to, m.test, m.name, m.expectedError, m.also ?? null])
    )
  );
  expect(fingerprints.size).toBe(31);
  // 校验所有变异锚点 from 与 also[0] 在当前仓库源码中真实存在
  const sources = new Map<string, string>();
  for (const mutation of flattened) {
    let source = sources.get(mutation.file);
    if (source === undefined) {
      source = readFileSync(join(repo, 'wetamp', mutation.file), 'utf8');
      sources.set(mutation.file, source);
    }
    expect(source, `${mutation.file}: mutation target drifted`).toContain(mutation.from);
    if (mutation.also) {
      expect(source, `${mutation.file}: mutation also target drifted`).toContain(mutation.also[0]);
    }
  }
});

if (Boolean(process.env.SCENARIO_MUTATION_ONLY)) {
  test('known accident mutations each fail a real generated scenario', async () => {
    await runMutations(ALL_MUTATIONS);
  }, 720_000);
}

import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveCapabilities } from '../src/capabilities';
import { loadTiers, WETAMP } from '../src/config';
import { executionTable } from '../src/execution';
import type { Plan } from '../src/plan';
import { contextPack, roleContext } from '../templates/.archon/scripts/sa-context';
import { gitRepo, tmp } from './helpers';

type CapEntry = {
  id: string;
  when: Record<string, unknown>;
  use: Record<string, string>;
  purpose: string;
};
const mapPath = join(WETAMP, 'capabilities.json');
// prettier-ignore
const mapping = JSON.parse(readFileSync(mapPath, 'utf8')) as CapEntry[];
const fixtureCaps = () => {
  const visual = mapping.find(cap => cap.id === 'qa.visual')!;
  const caps: CapEntry[] = [
    visual,
    {
      id: 'review.audit',
      when: { role: ['review'], risk: 'G2', failure_class: 'product' },
      use: { claude: 'audit-fixture', codex: 'gstack-audit-fixture' },
      purpose: '审计高风险变更',
    },
  ];
  const path = join(tmp(), 'capabilities.json');
  writeFileSync(path, JSON.stringify(caps, null, 2));
  return { path, caps };
};
const skillHome = (caps: Pick<CapEntry, 'use'>[] = mapping) => {
  const home = tmp();
  for (const cap of caps)
    for (const [provider, skill] of Object.entries(cap.use)) {
      const dir = join(home, `.${provider}`, 'skills', skill);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), 'fixture');
    }
  return home;
};
// prettier-ignore
const resolved = (path: string, home: string, role: string, failure_classes: string[], risk: string, scope: string[]) => resolveCapabilities(path, home, { role, failure_classes, risk, scope }).evidence.injected;

// prettier-ignore
test('structured triggers cover code, repair and review', () => {
  expect(mapping.map(cap => cap.id)).toEqual(['qa.visual']);
  expect(mapping[0].use).toEqual({ claude: 'browse', codex: 'gstack-browse' });
  const home = skillHome();
  expect(resolved(mapPath, home, 'code', [], 'G1', ['packages/web/page.ts'])).toEqual(['qa.visual']);
  expect(resolved(mapPath, home, 'code', [], 'G1', ['packages/server/page.ts'])).toEqual([]);
  expect(resolved(mapPath, home, 'repair', ['product'], 'G1', ['src/view.tsx'])).toEqual(['qa.visual']);
  expect(resolved(mapPath, home, 'repair', ['product'], 'G1', [])).toEqual([]);
  expect(resolved(mapPath, home, 'review', [], 'G2', [])).toEqual([]);
  const fixture = fixtureCaps(), fixtureHome = skillHome(fixture.caps);
  expect(resolved(fixture.path, fixtureHome, 'review', [], 'G2', [])).toEqual(['review.audit']);
  expect(resolved(fixture.path, fixtureHome, 'review', [], 'G1', [])).toEqual([]);
});

// prettier-ignore
test('context uses scope and effective risk to emit mapped guidance', () => {
  const gen = tmp(), artifacts = join(gen, 'artifacts'), repo = gitRepo(tmp()), fixture = fixtureCaps(), home = skillHome(fixture.caps);
  const plan = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/plan-two-pkgs.json'), 'utf8')) as Plan;
  plan.packages[0].scope.write = ['packages/web/view.tsx']; const table = executionTable(plan, loadTiers());
  mkdirSync(join(gen, 'briefs')); mkdirSync(artifacts); mkdirSync(join(gen, '.archon'));
  for (const [path, text] of [['plan.json', JSON.stringify(plan)], ['execution.json', JSON.stringify(table)], ['capabilities.json', readFileSync(fixture.path, 'utf8')], [`briefs/${plan.packages[0].id}.md`, 'TASK'], ['.archon/principles.md', 'PRINCIPLES']]) writeFileSync(join(gen, path), text);
  const old = process.env.HOME; process.env.HOME = home;
  try {
    const base = { gen, artifacts, cwd: repo, base: 'base', head: 'head', environment: 'env' };
    const code = roleContext({ ...base, node: `code-${plan.packages[0].id}` });
    expect(code.capabilities.injected).toEqual(['qa.visual']); expect(contextPack(gen, code).split('\n').filter(line => line.startsWith('可用技能'))).toHaveLength(1);
    const neon = contextPack(gen, code, undefined, undefined, false);
    expect(neon).toContain('"unavailable": [\n      "qa.visual"');
    expect(neon).not.toContain('可用技能');
    const fix = Object.keys(table).find(key => key.startsWith('fix-'))!, d = table[fix];
    writeFileSync(join(artifacts, `gate-${d.milestone}-r${d.round - 1}.ledger.json`), JSON.stringify({ blocking: [{ failure_class: 'product' }], debt: [], closed: [] }));
    expect(roleContext({ ...base, node: fix }).capabilities.injected).toEqual(['qa.visual']);
    const review = Object.keys(table).find(key => key.startsWith('review-') && key.endsWith('-r1'))!;
    const reviewContext = roleContext({ ...base, node: review, acceptance: { ok: true, diff_hash: '', same: true, risk: 'G2' } });
    expect(reviewContext.capabilities.injected).toEqual(['review.audit']); expect(reviewContext.capability_guidance).toContain(fixture.caps.find(cap => cap.id === 'review.audit')!.use.claude);
  } finally { if (old === undefined) delete process.env.HOME; else process.env.HOME = old; }
});

// prettier-ignore
test('missing skills are unavailable, health-visible, and map-owned', () => {
  const visual = mapping.find(cap => cap.id === 'qa.visual')!, home = skillHome([visual]);
  const state = tmp(), archon = join(state, 'archon'); mkdirSync(archon);
  const health = () => JSON.parse(Bun.spawnSync([process.execPath, 'src/cli.ts', 'health'], { cwd: WETAMP, env: { ...process.env, HOME: home, SUPERAGENT_HOME: state, ARCHON_HOME: archon } }).stdout.toString().trim());
  expect(health().capability_drift).toEqual([]);
  const [provider, skill] = Object.entries(visual.use)[0];
  rmSync(join(home, `.${provider}`, 'skills', skill), { recursive: true });
  expect(resolveCapabilities(mapPath, home, { role: 'repair', failure_classes: ['product'], risk: 'G1', scope: ['src/view.tsx'] })).toMatchObject({ evidence: { injected: [], unavailable: [visual.id] }, guidance: [] });
  expect(health().capability_drift).toEqual([{ id: visual.id, provider, skill }]);
  const names = mapping.flatMap(cap => Object.values(cap.use));
  const files = Bun.spawnSync(['rg', '--files', '--hidden', 'src', 'templates', 'README.md'], { cwd: WETAMP }).stdout.toString().trim().split('\n');
  const source = files.map(file => readFileSync(join(WETAMP, file), 'utf8')).join('\n');
  expect(names.filter(name => new RegExp(`(^|[^\\w-])${name}($|[^\\w-])`, 'm').test(source))).toEqual([]);
});

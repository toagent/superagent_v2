import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plan } from '../src/plan';
import { executionTable } from '../src/execution';
import { loadTiers, WETAMP } from '../src/config';
import {
  contextPack,
  roleContext,
  type RoleContext,
} from '../templates/.archon/scripts/sa-context';
import { gitRepo, sh, tmp } from './helpers';

test('read_hint maps primary checkout paths and reports missing worktree files', () => {
  const gen = tmp(),
    primary = tmp(),
    worktree = tmp();
  const plan = JSON.parse(
    readFileSync(join(import.meta.dir, 'fixtures/plan-two-pkgs.json'), 'utf8')
  ) as Plan;
  const mapped = join(primary, 'src/mapped.ts');
  const missing = join(primary, 'src/missing.ts');
  plan.packages[0].scope = { write: [], read_hint: [mapped, missing] };
  mkdirSync(join(gen, 'briefs'));
  mkdirSync(join(worktree, 'src'));
  writeFileSync(join(gen, 'plan.json'), JSON.stringify(plan));
  writeFileSync(join(gen, 'briefs/core.md'), 'TASK');
  writeFileSync(join(worktree, 'src/mapped.ts'), 'WORKTREE_SOURCE');
  const context = {
    node: 'code-core',
    cwd: worktree,
    codegraph: { projectPath: primary },
    refs: {},
    execution: { packages: ['core'], scope: [] },
    environment: 'unknown',
    environment_check: 'unknown',
    capabilities: { injected: [], unavailable: [] },
    learning: { packages: {} },
  } as unknown as RoleContext;
  const pack = contextPack(gen, context);
  expect(pack).toContain('WORKTREE_SOURCE');
  expect(pack).toContain(`## 源码 ${missing}`);
  expect(pack).toContain('未内联（当前 worktree 中不存在），需自行读取或请主控补全');
});

test('context pack drops repeated scoped headers and preserves distinct slices and task text', () => {
  const gen = tmp();
  const repo = gitRepo(tmp());
  const plan = JSON.parse(
    readFileSync(join(import.meta.dir, 'fixtures/plan-two-pkgs.json'), 'utf8')
  ) as Plan;
  plan.packages[0].scope.write = ['web/a.tsx'];
  plan.packages[1].scope.write = ['web/b.ts'];
  plan.packages.push({ ...plan.packages[1], id: 'backend', scope: { write: ['main.go'] } });
  const raw = readFileSync(join(WETAMP, 'templates/.archon/principles.md'), 'utf8');
  const [core, frontend, backend] = raw.split(/^(?=### \[(?:FE|BE)\] )/m);
  mkdirSync(join(gen, '.archon'));
  mkdirSync(join(gen, 'briefs'));
  writeFileSync(join(gen, '.archon/principles.md'), raw);
  writeFileSync(join(gen, 'plan.json'), JSON.stringify(plan));
  writeFileSync(join(gen, 'execution.json'), JSON.stringify(executionTable(plan, loadTiers())));
  writeFileSync(join(gen, 'briefs/core.md'), `${core}${frontend}\nFIRST`);
  writeFileSync(join(gen, 'briefs/api.md'), `${core}${frontend}\nSECOND`);
  writeFileSync(join(gen, 'briefs/backend.md'), `${core}${backend}\nTHIRD`);
  const context = roleContext({
    gen,
    artifacts: gen,
    node: 'code-core',
    cwd: repo,
    base: 'base',
    head: 'head',
    environment: 'unknown',
  });
  const pack = contextPack(gen, context, ['core', 'api', 'backend']);
  expect(pack.match(/### \[FE\]/g)).toHaveLength(1);
  expect(pack.match(/### \[BE\]/g)).toHaveLength(1);
  for (const body of ['FIRST', 'SECOND', 'THIRD']) expect(pack).toContain(body);
  expect(pack).toContain('## 任务书 api\nSECOND');
});

test('settled package keeps the original context when its attempt is unchanged', () => {
  const gen = tmp(),
    repo = gitRepo(tmp()),
    artifacts = tmp();
  const counter = join(gen, 'counter');
  const pointer = join(artifacts, 'code-core.context.json');
  const pack = join(artifacts, 'contexts/code-core.md');
  mkdirSync(join(artifacts, 'contexts'));
  writeFileSync(counter, '1');
  writeFileSync(pointer, '{"attempt":"1","path":"original-context.json"}');
  writeFileSync(pack, 'original pack');
  writeFileSync(join(artifacts, 'settle-core.json'), '{"ok":true}');
  sh('git commit --allow-empty -qm advance', repo);
  const result = Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, '../templates/.archon/scripts/sa-context.ts'),
      counter,
      gen,
      'core',
    ],
    { cwd: repo, env: { ...process.env, ARTIFACTS_DIR: artifacts } }
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ context_pack_path: pack });
  expect(readFileSync(pointer, 'utf8')).toBe('{"attempt":"1","path":"original-context.json"}');
  expect(readFileSync(pack, 'utf8')).toBe('original pack');
});

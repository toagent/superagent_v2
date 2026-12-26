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

const packWith = (patch: Record<string, unknown>, files: Record<string, string>): string => {
  const gen = tmp(),
    worktree = tmp(),
    fixture = join(import.meta.dir, 'fixtures/plan-two-pkgs.json');
  const plan = JSON.parse(readFileSync(fixture, 'utf8')) as Plan;
  Object.assign(plan.packages[0], patch);
  mkdirSync(join(gen, 'briefs'));
  mkdirSync(join(worktree, 'src'));
  writeFileSync(join(gen, 'plan.json'), JSON.stringify(plan));
  writeFileSync(join(gen, 'briefs/core.md'), 'TASK');
  for (const [rel, body] of Object.entries(files)) writeFileSync(join(worktree, rel), body);
  return contextPack(gen, {
    node: 'code-core',
    cwd: worktree,
    codegraph: { projectPath: worktree },
    refs: {},
    execution: { packages: ['core'], scope: [] },
    environment: 'unknown',
    environment_check: 'unknown',
    capabilities: { injected: [], unavailable: [] },
    learning: { packages: {} },
  } as unknown as RoleContext);
};

test('anchors inline ahead of scope entries and survive 48KB cap', () => {
  const pack = packWith(
    {
      anchors: ['src/anchor.ts#targetFn'],
      scope: { write: ['src/huge.ts'], read_hint: ['src/anchor.ts'] },
    },
    {
      'src/huge.ts': 'x'.repeat(49 * 1024),
      'src/anchor.ts': 'export function targetFn() {\n  return 42;\n}\n',
    }
  );
  expect(pack.indexOf('## 源码 src/anchor.ts#targetFn')).toBeLessThan(
    pack.indexOf('## 源码 src/huge.ts')
  );
  expect(pack).toContain('return 42;');
  expect(pack).toContain('## 源码 src/huge.ts\n共 1 行；不内联（48KB 上限）');
});

test('path#symbol extracts [-5, +55] around TS/Python definitions and safely falls back', () => {
  const ts = Array.from({ length: 420 }, (_, i) =>
    i === 249 ? 'export async function targetAction(x: number) {' : `// ts ${i + 1}`
  );
  const py = Array.from({ length: 100 }, (_, i) =>
    i === 19 ? 'def run_job(arg):' : `# py ${i + 1}`
  );
  const read_hint = [
    'src/mod.ts#targetAction',
    'src/worker.py#run_job',
    'src/mod.ts#missing',
    'src/empty.ts#x',
    '.env#SECRET',
  ];
  const pack = packWith(
    { scope: { write: [], read_hint } },
    {
      'src/mod.ts': ts.join('\n') + '\n',
      'src/worker.py': py.join('\n') + '\n',
      'src/empty.ts': '',
      '.env': 'SECRET=1\n',
    }
  );
  for (const needle of [
    '## 源码 src/mod.ts#targetAction\n共 420 行；行 245-305；符号 targetAction',
    '// ts 245',
    'export async function targetAction(x: number) {',
    '// ts 305',
    '## 源码 src/worker.py#run_job\n共 100 行；行 15-75；符号 run_job',
    '## 源码 src/mod.ts#missing\n共 420 行；行 1-200；已截断：仅前 200 行；未匹配符号 missing，回退头部预览',
    '## 源码 src/empty.ts#x\n共 0 行；行 1-0；未匹配符号 x，回退头部预览',
    '## 源码 .env#SECRET\n不内联（仓库外或隐私路径）',
  ])
    expect(pack).toContain(needle);
  expect(pack).not.toContain('// ts 306');
});

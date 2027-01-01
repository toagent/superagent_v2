import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkSyntaxErrors, planPrecheck } from '../src/plan-precheck';
import type { Plan } from '../src/plan';
import { gitRepo, sh, tmp } from './helpers';

const fixture = (): string => {
  const root = gitRepo(tmp());
  for (const dir of ['wetamp/tests/scenarios', 'wetamp/scripts', 'wetamp/schemas', 'wetamp/src'])
    mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(
    join(root, 'wetamp/scripts/generate-plan-schema.ts'),
    "export const GENERATED_OUTPUT_PATHS = ['wetamp/src/plan-types.generated.ts'];\nconst input = '../schemas/plan.schema.json';\nconst output = '../src/plan-types.generated.ts';\n"
  );
  writeFileSync(join(root, 'wetamp/schemas/plan.schema.json'), '{}');
  writeFileSync(join(root, 'wetamp/src/foo.ts'), 'export const foo = 1;\n');
  writeFileSync(
    join(root, 'wetamp/tests/foo.test.ts'),
    "import { foo } from '../src/foo';\nvoid foo;\n"
  );
  writeFileSync(join(root, 'wetamp/src/bar.ts'), 'export const bar = 1;\n');
  writeFileSync(join(root, 'wetamp/tests/bar.test.ts'), 'export const barTest = true;\n');
  writeFileSync(join(root, 'wetamp/src/cli.ts'), 'export const cli = 1;\n');
  for (let i = 0; i < 16; i++)
    writeFileSync(join(root, `wetamp/tests/hub-${String(i)}.test.ts`), "import '../src/cli';\n");
  sh('git add . && git -c user.name=t -c user.email=t@l commit -qm fixture', root);
  return root;
};
const plan = (root: string, write: string[], accept: string[]): Plan =>
  ({
    repo: root,
    base_ref: 'HEAD',
    budget: { weighted_tokens: 1 },
    packages: [
      {
        id: 'core',
        title: 'core',
        goal: 'core',
        scope: { write },
        accept: (accept.length ? accept : ['true']).map(cmd => ({ cmd, timeout_s: 1 })),
        risk: 'G0',
        size: 'S',
      },
    ],
  }) as Plan;

test('Maven project selection warns only for recursive multi-module checks without also-make', () => {
  const root = fixture();
  const warnings = (cmd: string) =>
    planPrecheck(plan(root, ['src/a'], [cmd]), root).info.filter(x => x.includes('Maven'));
  const pom = join(root, 'pom.xml');
  writeFileSync(pom, '<project/>');
  expect(warnings('mvn -pl api test')).toEqual([]);
  writeFileSync(pom, '<project><modules><module>api</module></modules></project>');
  expect(warnings('mvn -pl api test')).toHaveLength(1);
  expect(warnings('./mvnw --projects=api test')).toHaveLength(1);
  for (const flag of ['-am', '--also-make', '-N', '--non-recursive'])
    expect(warnings(`mvn -pl api ${flag} test`)).toEqual([]);
});

test('empty acceptance and unsafe scope paths block plan precheck', () => {
  const root = fixture();
  const subject = plan(root, ['src/../outside'], [' ']);
  expect(planPrecheck(subject, root).blocking).toEqual([
    '[core] accept[0] 缺少命令',
    '[core] scope 路径不合法：src/../outside',
  ]);
});

test('missing acceptance executable blocks plan precheck before provider work', () => {
  const root = fixture();
  const result = planPrecheck(
    plan(root, ['wetamp/src/foo.ts'], ['bun-not-installed run check']),
    root
  );
  expect(result.blocking).toContain('[core] accept[0] 缺少可执行文件：bun-not-installed');
});

test('generator inputs require registered outputs; non-engine repos are skipped', () => {
  const root = fixture(),
    subject = plan(root, ['wetamp/schemas/plan.schema.json'], ['bun run type-check']);
  expect(planPrecheck(subject, root).blocking).toEqual([]);
  expect(subject.packages[0].scope.write).toContain('wetamp/src/plan-types.generated.ts');
  expect(planPrecheck(subject, root).blocking).toEqual([]);
  const foreign = tmp();
  expect(
    planPrecheck(plan(foreign, ['wetamp/src/foo.ts'], ['bun test']), foreign).blocking
  ).toEqual([]);
});

test('missing acceptance test paths block unless the new test is in scope', () => {
  const root = fixture(),
    subject = plan(
      root,
      ['packages/paths/src/plugin-process.ts'],
      ['cd packages/paths && bun run test src/plugin-process.test.ts']
    );
  expect(planPrecheck(subject, root).blocking.join('\n')).toContain(
    'base_ref 不存在 packages/paths/src/plugin-process.test.ts'
  );
  subject.packages[0].scope.write.push('packages/paths/src/plugin-process.test.ts');
  expect(planPrecheck(subject, root).blocking).toEqual([]);
});

test('direct unit test consumers report info instead of blocking until covered or hinted', () => {
  const root = fixture(),
    subject = plan(root, ['wetamp/src/foo.ts'], []);
  const unhinted = planPrecheck(subject, root);
  expect(unhinted.blocking).toEqual([]);
  expect(unhinted.info.join('\n')).toContain('wetamp/tests/foo.test.ts');
  expect(subject.packages[0].scope.read_hint).toEqual(['wetamp/tests/foo.test.ts']);
  subject.packages[0].scope.read_hint = ['wetamp/tests/foo.test.ts'];
  const hinted = planPrecheck(subject, root);
  expect(hinted.blocking).toEqual([]);
  expect(hinted.info.join('\n')).not.toContain('wetamp/tests/foo.test.ts');
});

test('same-name tests missing from scope.write emit an informational warning', () => {
  const root = fixture();
  const result = planPrecheck(plan(root, ['wetamp/src/bar.ts'], []), root);
  expect(result.blocking).toEqual([]);
  expect(result.info.join('\n')).toContain('wetamp/tests/bar.test.ts');
});

test('same-name tests covered by scope.write do not emit a duplicate warning', () => {
  const root = fixture();
  const result = planPrecheck(
    plan(root, ['wetamp/src/bar.ts', 'wetamp/tests/bar.test.ts'], []),
    root
  );
  expect(result.info.filter(line => line.includes('wetamp/tests/bar.test.ts'))).toHaveLength(0);
});

test('size:L packages emit an informational split hint without blocking', () => {
  const root = fixture(),
    subject = plan(root, [], []);
  expect(planPrecheck(subject, root).info.join('\n')).not.toContain('size:L');
  subject.packages[0].size = 'L';
  const result = planPrecheck(subject, root);
  expect(result.blocking).toEqual([]);
  expect(result.info.join('\n')).toMatch(/\[core\] size:L.*S\/M/);
});

test('oversized write or accept counts emit an informational split hint without blocking', () => {
  const root = fixture();
  const atLimit = plan(
    root,
    Array.from({ length: 12 }, (_, i) => `src/f${i}.ts`),
    Array.from({ length: 6 }, () => 'true')
  );
  expect(planPrecheck(atLimit, root).info.join('\n')).not.toContain('无重叠并行 S/M');

  const wideWrite = plan(
    root,
    Array.from({ length: 13 }, (_, i) => `src/f${i}.ts`),
    ['true']
  );
  wideWrite.packages[0].anchors = ['src/f0.ts'];
  const wideWriteRes = planPrecheck(wideWrite, root);
  expect(wideWriteRes.blocking).toEqual([]);
  expect(wideWriteRes.info.join('\n')).toMatch(/\[core\].*scope\.write=13.*无重叠并行 S\/M/);

  const wideAccept = plan(
    root,
    ['src/a.ts'],
    Array.from({ length: 7 }, () => 'true')
  );
  const wideAcceptRes = planPrecheck(wideAccept, root);
  expect(wideAcceptRes.blocking).toEqual([]);
  expect(wideAcceptRes.info.join('\n')).toMatch(/\[core\].*accept=7.*无重叠并行 S\/M/);
});

test('missing scope anchors are summarized and a repository-wide glob is flagged without blocking', () => {
  const root = fixture();
  const subject = plan(root, ['**/*'], ['bun test']);
  const [core] = subject.packages;
  subject.packages.push(
    { ...core, id: 'empty', non_goals: [], max_net_lines: 0, scope: { write: ['src/**/*'] } },
    { ...core, id: 'unbudgeted', non_goals: ['Keep API'], scope: { write: ['src/**/*'] } },
    {
      ...core,
      id: 'complete',
      non_goals: ['Keep API'],
      max_net_lines: 0,
      scope: { write: ['src/**/*'] },
    }
  );
  const result = planPrecheck(subject, root);
  expect(result.blocking).toEqual([]);
  expect(result.info.filter(line => line.includes('non_goals'))).toEqual([
    expect.stringMatching(/non_goals.*core, empty/),
  ]);
  expect(result.info.filter(line => line.includes('max_net_lines'))).toEqual([
    expect.stringMatching(/max_net_lines.*core, unbudgeted/),
  ]);
  expect(result.info.filter(line => line.includes('收窄'))).toEqual([
    expect.stringMatching(/\[core\].*scope\.write.*\*\*\/\*/),
  ]);
});

test('hub modules with more than fifteen unit test consumers only add info', () => {
  const root = fixture(),
    result = planPrecheck(plan(root, ['wetamp/src/cli.ts'], []), root);
  expect(result.blocking).toEqual([]);
  expect(result.info.join('\n')).toMatch(/wetamp\/src\/cli\.ts.*16.*仅提示/);
});

test('G1 requires behavior acceptance and reports ignored legacy review requests', () => {
  const root = fixture(),
    subject = plan(root, [], ['cd wetamp && bun run type-check']);
  subject.packages[0].risk = 'G1';
  subject.packages[0].review = true;
  const rejected = planPrecheck(subject, root);
  expect(rejected.blocking.join('\n')).toContain('冒烟/行为测试');
  expect(rejected.info.join('\n')).toContain('review:true 已忽略');
  expect(planPrecheck(subject, root, 'approved exception').blocking).toEqual([]);
  subject.packages[0].accept.push({ cmd: 'bun test wetamp/tests/foo.test.ts', timeout_s: 10 });
  expect(planPrecheck(subject, root).blocking).toEqual([]);
});

test('shell syntax errors are reported with their package and command number in any repo', () => {
  const subject = plan(tmp(), ['src/foo.ts'], [`test -s 'unfinished`]);
  subject.packages[0].accept[0].report = { junit: 'report.xml', collect: 'for x in' };
  subject.environment = [{ cmd: 'echo ok', timeout_s: 1 }];
  subject.packages[0].environment = [{ cmd: 'case x in', timeout_s: 1 }];
  expect(checkSyntaxErrors(subject)).toEqual([
    expect.stringMatching(/^core#1: bash:/),
    expect.stringMatching(/^core#1\.collect: bash:/),
    expect.stringMatching(/^core\.environment#1: bash:/),
  ]);
});

test('valid shell quoting, heredocs, and nested zsh source remain parse-only', () => {
  const commands = [
    `printf '%s\\n' 'quoted text'`,
    "cat <<'EOF' >/dev/null\ntext with 'quotes'\nEOF",
    `zsh -c 'print "unterminated for zsh'`,
  ];
  expect(checkSyntaxErrors(plan(tmp(), ['src/foo.ts'], commands))).toEqual([]);
});

// prettier-ignore
test('an unresolved repeated mechanism signature blocks until a promoted PV1 passes', () => {
  const root = fixture(), home = tmp(), dir = join(home, 'memory/episodes'), promotions = join(home, 'engine/promotions'), subject = plan(root, [], []);
  mkdirSync(dir, { recursive: true });
  const saved = [process.env.SUPERAGENT_HOME, process.env.SUPERAGENT_MEMORY];
  process.env.SUPERAGENT_HOME = home;
  const episode = (id: string, days: number, signature = 'verify:accept', reasons = ['acceptance_failed']) => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, project: root,
    reasons, signature, status: 'failed', at: new Date(Date.now() - days * 86400_000).toISOString() }));
  try {
    for (const [index, reason] of ['scope_violation', 'repair_exhausted:scope_violation'].entries()) {
      for (let i = 1; i <= 3; i++) episode(`scope-${index}-${i}`, i, `verify:scope-${index}`, [reason]);
    }
    expect(planPrecheck(subject, root).blocking).toEqual([]);
    episode('one', 3); episode('two', 2); episode('other', 1, 'integrate:accept');
    expect(planPrecheck(subject, root).blocking).toEqual([]);
    episode('three', 1);
    expect(planPrecheck(subject, root).blocking.join('\n')).toMatch(/verify:accept 3 次.*three/);
    const overridden = planPrecheck(subject, root, 'implemented acceptance guard');
    expect(overridden.blocking).toEqual([]);
    expect(overridden.info.join('\n')).toContain('verify:accept 3 次');
    mkdirSync(promotions, { recursive: true });
    const sha = 'a'.repeat(40), at = new Date(Date.now() + 1_000).toISOString();
    writeFileSync(join(promotions, `${sha}.json`), JSON.stringify({ sha, status: 'promoted', at }));
    writeFileSync(join(promotions, `${sha}.verify.json`), JSON.stringify({ sha, status: 'passed', at }));
    const cleared = planPrecheck(subject, root);
    expect(cleared.blocking).toEqual([]);
    expect(cleared.info.join('\n')).toMatch(/verify:accept.*PV1.*已解除/);
    process.env.SUPERAGENT_MEMORY = 'off';
    expect(planPrecheck(subject, root).info).toContain('重复失败检查已跳过：memory 关闭');
  } finally {
    if (saved[0] === undefined) delete process.env.SUPERAGENT_HOME; else process.env.SUPERAGENT_HOME = saved[0];
    if (saved[1] === undefined) delete process.env.SUPERAGENT_MEMORY; else process.env.SUPERAGENT_MEMORY = saved[1];
  }
});

// prettier-ignore
test('duration overruns only block for failed runs; completed runs stay informational', () => {
  const root = fixture(), home = tmp(), dir = join(home, 'memory/episodes'), subject = plan(root, [], []), saved = process.env.SUPERAGENT_HOME;
  mkdirSync(dir, { recursive: true }); process.env.SUPERAGENT_HOME = home;
  const episode = (id: string, status: string) => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, project: root, status,
    reasons: [], signature: 'duration_overrun', at: new Date(Date.now() - 86400_000).toISOString() }));
  try {
    for (const id of ['done-1', 'done-2', 'done-3']) episode(id, 'completed');
    episode('stale-running', 'running');
    const completed = planPrecheck(subject, root);
    expect(completed.blocking).toEqual([]); expect(completed.info.join('\n')).toContain('3 个已完成 run 超时长');
    for (const id of ['failed-1', 'failed-2', 'failed-3']) episode(id, 'failed');
    expect(planPrecheck(subject, root).blocking.join('\n')).toMatch(/duration_overrun 3 次.*failed-/);
  } finally { if (saved === undefined) delete process.env.SUPERAGENT_HOME; else process.env.SUPERAGENT_HOME = saved; }
});

test('anchors allow safe file, range, and symbol paths while blocking unsafe paths', () => {
  const root = fixture();
  const valid = plan(root, ['wetamp/src/foo.ts'], ['bun test']);
  valid.packages[0].anchors = ['wetamp/src/foo.ts', 'file.ts:10-25', 'file.ts#myFn'];
  expect(planPrecheck(valid, root).blocking).toEqual([]);

  const unsafe = [
    '/etc/passwd:1-10',
    '../outside.ts#fn',
    '_private/keys.ts#secret',
    '.git/config:1-2',
    'Library/CloudStorage/iCloudDrive/doc.ts#h1',
    ':10-25',
    '#myFn',
    '   ',
  ];
  const blocked = plan(root, ['wetamp/src/foo.ts'], ['bun test']);
  blocked.packages[0].anchors = unsafe;
  expect(planPrecheck(blocked, root).blocking).toEqual(
    unsafe.map(anchor => `[core] invalid anchor path: ${anchor}`)
  );
});

test('double-runaway S/M packages block with override hint; G2/review_reason/L and legacy phrases do not block', () => {
  const root = fixture();
  const wideNoAnchors = plan(
    root,
    Array.from({ length: 13 }, (_, i) => `src/f${i}.ts`),
    ['bun test']
  );
  expect(planPrecheck(wideNoAnchors, root).blocking.join('\n')).toMatch(/anchors.*--lint-override/);
  expect(planPrecheck(wideNoAnchors, root, 'approved wide batch').blocking).toEqual([]);

  const overBudget = plan(root, ['wetamp/src/foo.ts'], ['bun test']);
  overBudget.packages[0].size = 'M';
  overBudget.packages[0].max_net_lines = 401;
  overBudget.packages[0].goal = '全面排查所有调用方并顺手重构';
  expect(planPrecheck(overBudget, root).blocking.join('\n')).toMatch(/non_goals.*--lint-override/);
  expect(planPrecheck(overBudget, root, 'approved budget').blocking).toEqual([]);
  overBudget.packages[0].non_goals = ['keep API'];
  const clearedBudget = planPrecheck(overBudget, root);
  expect(clearedBudget.blocking).toEqual([]);
  expect(clearedBudget.info.join('\n')).not.toContain('检测到发散诱导措辞');

  for (const patch of [
    (pkg: Plan['packages'][number]) => {
      pkg.risk = 'G2';
    },
    (pkg: Plan['packages'][number]) => {
      pkg.review_reason = '用户明确要求';
    },
    (pkg: Plan['packages'][number]) => {
      pkg.size = 'L';
    },
  ]) {
    const exempt = plan(
      root,
      Array.from({ length: 13 }, (_, i) => `src/f${i}.ts`),
      ['bun test']
    );
    exempt.packages[0].max_net_lines = 1000;
    exempt.packages[0].goal = '彻底检查全仓并顺手重构';
    patch(exempt.packages[0]);
    const res = planPrecheck(exempt, root);
    expect(res.blocking).toEqual([]);
    expect(res.info.join('\n')).not.toContain('检测到发散诱导措辞');
  }
});

test('bunfig.toml [test].root blocks root bun test paths outside root and allows cd, --cwd, and in-root paths', () => {
  const root = fixture();
  const write = ['wetamp/src/foo.ts', 'tests/foo.test.ts', 'packages/a/b.test.ts'];
  expect(
    planPrecheck(plan(root, write, ['bun test wetamp/tests/foo.test.ts']), root).blocking
  ).toEqual([]);
  writeFileSync(join(root, 'bunfig.toml'), '# comment\n[install]\nroot = "./ignored"\n');
  expect(
    planPrecheck(plan(root, write, ['bun test wetamp/tests/foo.test.ts']), root).blocking
  ).toEqual([]);
  writeFileSync(
    join(root, 'bunfig.toml'),
    '# top comment\n[install]\nroot = "./ignored"\n[test]\n# root = "./other"\nroot = \'./packages\'\n'
  );
  for (const bad of [
    'bun test wetamp/tests/foo.test.ts',
    'bun test --timeout 1000 wetamp/tests',
    'cd wetamp && bun run type-check && cd .. && bun test wetamp/tests/foo.test.ts',
  ]) {
    expect(planPrecheck(plan(root, write, [bad]), root).blocking.join('\n')).toContain(
      'cd wetamp && bun test'
    );
  }
  for (const ok of [
    'cd wetamp && bun run type-check && bun test tests/foo.test.ts',
    'bun test packages/a/b.test.ts',
    'bun --cwd wetamp test tests/foo.test.ts',
    'bun test --cwd=wetamp tests/foo.test.ts',
    'bun test',
  ]) {
    expect(planPrecheck(plan(root, write, [ok]), root).blocking).toEqual([]);
  }
});

test('planPrecheck directly blocks bash -n syntax errors without lint-override bypass', () => {
  const root = fixture();
  const subject = plan(root, ['wetamp/src/foo.ts'], ["echo 'unterminated"]);
  expect(planPrecheck(subject, root).blocking).toEqual([
    expect.stringMatching(/^check syntax: core#1: bash:/),
  ]);
  expect(planPrecheck(subject, root, 'override').blocking).toHaveLength(1);
});

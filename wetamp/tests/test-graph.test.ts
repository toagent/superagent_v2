import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as tg from '../src/test-graph';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

// prettier-ignore
function createFixtureRepo(root: string): void {
  const files: Record<string, string> = {
    'package.json': '{"name":"fixture","private":true}\n',
    'tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
    'bun.lock': 'lock-v1\n',
    '.superagent/rules.json': '{"required_checks":[]}\n',
    'packages/foo/package.json': '{"name":"@archon/foo","exports":{"./bar":"./src/bar.ts"}}\n',
    'packages/foo/src/bar.ts': 'export const BAR = 1;\n',
    'packages/foo/tests/foo.test.ts': 'export const fooTest = 1;\n',
    'wetamp/package.json': '{"name":"@wetamp/fixture"}\n',
    'wetamp/tsconfig.json': '{"extends":"../tsconfig.json"}\n',
    'wetamp/tiers.json': '{"tiers":[]}\n',
    'wetamp/hooks/guard.cjs': 'module.exports = require("./helper.cjs");\n',
    'wetamp/hooks/helper.cjs': '#!/usr/bin/env node\nmodule.exports = { ok: true };\n',
    'wetamp/schemas/plan.schema.json': '{"type":"object"}\n',
    'wetamp/secrets/gitleaks.toml': 'title = "test"\n',
    'wetamp/scripts/engine-acceptance.sh': '#!/usr/bin/env bash\necho ok\n',
    'wetamp/templates/.archon/scripts/tool.ts': '#!/usr/bin/env bun\nexport const TOOL = 2;\n',
    'wetamp/src/leaf.ts': 'import { BAR } from "@archon/foo/bar";\nexport const leaf = BAR;\n',
    'wetamp/src/mid.ts': '#!/usr/bin/env bun\nimport { leaf } from "./leaf.js";\nexport const refs = [leaf, "templates/.archon/scripts/tool.ts", require("hooks/guard.cjs"), "schemas/plan.schema.json", "secrets/gitleaks.toml", "tiers.json", ".superagent/rules.json"];\n',
    'wetamp/tests/a.test.ts': 'import { refs } from "../src/mid";\nconsole.log(refs);\n',
    'wetamp/tests/b.test.ts': 'export const b = "scripts/engine-acceptance.sh";\n',
    'wetamp/tests/c.test.ts': 'export const c = 3;\n',
    'wetamp/tests/scenarios/mutations.test.ts': 'import { refs } from "../../src/mid";\nvoid refs;\n',
    'wetamp/tests/scenarios/mutations-heavy.test.ts': 'import { refs } from "../../src/mid";\nvoid refs;\n',
    'wetamp/tests/scenarios/scenario-core.test.ts': 'import { leaf } from "../../src/leaf";\nvoid leaf;\n',
    'docs/readme.md': '# unrelated doc\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// prettier-ignore
test('R1: 依赖图解析 shebang/ESM/CJS/@archon/字面量路径与 TIA 受影响推导', () => {
  const repo = makeTempDir('sa-tg-r1-');
  createFixtureRepo(repo);
  const g1 = tg.buildTestDependencyGraph(repo);

  expect(g1.normalizeRelPath(join(repo, 'wetamp/tests/a.test.ts'))).toBe('wetamp/tests/a.test.ts');
  expect(g1.normalizeRelPath('tests/a.test.ts')).toBe('wetamp/tests/a.test.ts');
  expect(g1.testInputs('tests/a.test.ts')).toEqual(['.superagent/rules.json', 'packages/foo/src/bar.ts', 'wetamp/hooks/guard.cjs', 'wetamp/hooks/helper.cjs', 'wetamp/schemas/plan.schema.json', 'wetamp/secrets/gitleaks.toml', 'wetamp/src/leaf.ts', 'wetamp/src/mid.ts', 'wetamp/templates/.archon/scripts/tool.ts', 'wetamp/tests/a.test.ts', 'wetamp/tiers.json']);
  expect(g1.affectedTests(['packages/foo/src/bar.ts'])).toEqual(['wetamp/tests/a.test.ts', 'wetamp/tests/scenarios/mutations-heavy.test.ts', 'wetamp/tests/scenarios/mutations.test.ts', 'wetamp/tests/scenarios/scenario-core.test.ts']);
  expect(g1.affectedTests(['packages/foo/src/bar.ts'], { excludeHeavyMutations: true })).toEqual(['wetamp/tests/a.test.ts', 'wetamp/tests/scenarios/mutations.test.ts', 'wetamp/tests/scenarios/scenario-core.test.ts']);
  expect(g1.affectedTests(['wetamp/hooks/helper.cjs'], { excludeHeavyMutations: true })).toEqual(['wetamp/tests/a.test.ts', 'wetamp/tests/scenarios/mutations.test.ts']);
  expect(g1.affectedTests(['docs/readme.md'])).toEqual([]);
  expect(g1.affectedTests(['bun.lock'])).toEqual(g1.testFiles);
  expect(g1.affectedTests(['wetamp/tsconfig.json'], { excludeHeavyMutations: true })).not.toContain('wetamp/tests/scenarios/mutations-heavy.test.ts');
  const wetampPkgAffected = g1.affectedTests(['wetamp/package.json']);
  expect(wetampPkgAffected).toContain('wetamp/tests/a.test.ts');
  expect(wetampPkgAffected).not.toContain('packages/foo/tests/foo.test.ts');
  expect(g1.affectedTests(['packages/foo/package.json'])).toEqual(['packages/foo/tests/foo.test.ts']);

  const merkleBefore = g1.testMerkleRoot('wetamp/tests/a.test.ts'), tcBefore = g1.typecheckMerkleRoot();
  writeFileSync(join(repo, 'docs/readme.md'), '# doc updated\n');
  const gDoc = tg.buildTestDependencyGraph(repo);
  expect(gDoc.testMerkleRoot('wetamp/tests/a.test.ts')).toBe(merkleBefore);
  expect(gDoc.typecheckMerkleRoot()).toBe(tcBefore);

  writeFileSync(join(repo, 'packages/foo/src/bar.ts'), 'export const BAR = 2;\n');
  const g2 = tg.buildTestDependencyGraph(repo);
  expect(g2.testMerkleRoot('wetamp/tests/a.test.ts')).not.toBe(merkleBefore);
  expect(g2.typecheckMerkleRoot()).not.toBe(tcBefore);
});

// prettier-ignore
test('R1: 真实仓库 <250ms 构建依赖图、engine/index 推导正确且模板隔离无反向引用', () => {
  const tplSrc = readFileSync(join(REPO_ROOT, 'wetamp/templates/.archon/scripts/test-graph.ts'), 'utf8');
  expect(tplSrc).not.toContain(`${'..'}/${'..'}/${'..'}/src`);
  const t0 = performance.now(), g = tg.buildTestDependencyGraph(REPO_ROOT);
  expect(performance.now() - t0).toBeLessThan(250);
  const impacted = g.affectedTests(['wetamp/src/engine/index.ts'], { excludeHeavyMutations: true });
  expect(impacted).toContain('wetamp/tests/cli-supervise.test.ts');
  expect(impacted).toContain('wetamp/tests/engine-promote.test.ts');
  expect(impacted.some(f => /mutations-[^/]+\.test\.ts$/.test(f))).toBe(false);
  const wetampPkg = g.affectedTests(['wetamp/package.json']);
  expect(wetampPkg).toContain('wetamp/tests/test-graph.test.ts');
  expect(wetampPkg.some(f => f.startsWith('packages/'))).toBe(false);
  expect(g.affectedTests(['README.md'])).toEqual([]);
  const installAffected = g.affectedTests(['wetamp/scripts/install.sh']);
  expect(installAffected.length).toBeLessThanOrEqual(5);
  expect(installAffected).toContain('wetamp/tests/hf6-r2.test.ts');
  expect(installAffected).toContain('wetamp/tests/secrets-core.test.ts');
});

// prettier-ignore
test('R2: CAS 目录解析、环境指纹清洗与安全命令解析', () => {
  const repo = makeTempDir('sa-tg-cmd-');
  createFixtureRepo(repo);
  expect(tg.resolveGlobalTestCasDir({ SUPERAGENT_TEST_CAS_DIR: '/tmp/cas-a', SUPERAGENT_HOME: '/tmp/home' })).toBe('/tmp/cas-a');
  expect(tg.resolveGlobalTestCasDir({ SUPERAGENT_HOME: '/tmp/home' })).toBe('/tmp/home/cache/test-cas');
  expect(tg.resolveGlobalTestCasDir({})).toBeNull();

  const fpA = tg.sanitizeCasEnvFingerprint({ PWD: '/wt/a', TMPDIR: '/tmp/a', HOME: '/Users/a', PATH: '/a:/b', SHLVL: '1', TERM: 'xterm', _FOO: '1', GIT_DIR: '/wt/a/.git', ORCA_ID: '1', CLAUDE_ID: '1', CODEX_ID: '1', AGY_ID: '1', ARTIFACTS_DIR: '/art/a', CHECKPOINT_HEAD: '111', TARGET_TIP: '222', BASE_REF: 'main', RUN_START: '100', PACKAGE_ID: 'pkg-1', NODE_ID: 'code-1', ATTEMPT_NUM: '1', SUPERAGENT_HOME: '/sa/a', SUPERAGENT_WORKTREE: '/wt/a', NODE_ENV: 'test' });
  const fpB = tg.sanitizeCasEnvFingerprint({ PWD: '/wt/b', TMPDIR: '/tmp/b', HOME: '/Users/b', PATH: '/c', SHLVL: '3', TERM: 'dumb', _BAR: '2', GIT_WORK_TREE: '/wt/b', ORCA_ID: '9', CLAUDE_ID: '9', CODEX_ID: '9', AGY_ID: '9', ARTIFACTS_DIR: '/art/b', CHECKPOINT_HEAD: '999', TARGET_TIP: '888', BASE_REF: 'dev', RUN_START: '200', PACKAGE_ID: 'pkg-2', NODE_ID: 'verify-2', ATTEMPT_NUM: '3', SUPERAGENT_HOME: '/sa/b', SUPERAGENT_WORKTREE: '/wt/b', NODE_ENV: 'test' });
  expect(fpA).toBe(fpB);
  expect(tg.sanitizeCasEnvFingerprint({ NODE_ENV: 'production' })).not.toBe(fpA);
  const launchdEnv = { NODE_ENV: 'test', TZ: 'UTC', SA_ACCEPT_MODE: 'strict', HOMEBREW_PREFIX: '/opt/homebrew', LANG: 'C', ZDOTDIR: '/tmp/zsh' };
  const interactiveZshEnv = { ...launchdEnv, HOMEBREW_PREFIX: '/opt/local', LANG: 'zh_CN.UTF-8', ZDOTDIR: '/Users/test' };
  expect(tg.sanitizeCasEnvFingerprint(launchdEnv)).toBe(tg.sanitizeCasEnvFingerprint(interactiveZshEnv));
  expect(tg.sanitizeCasEnvFingerprint({ ...launchdEnv, SA_ACCEPT_MODE: 'relaxed' })).not.toBe(tg.sanitizeCasEnvFingerprint(launchdEnv));

  expect(tg.parseCacheableCheckCommand('cd wetamp && bun run type-check', repo)).toEqual({ kind: 'type-check', testRelPaths: [], extraArgs: [] });
  expect(tg.parseCacheableCheckCommand('cd wetamp && bun test --timeout 120000 -t smoke --bail tests/a.test.ts tests/b.test.ts', repo)).toEqual({ kind: 'bun-test', testRelPaths: ['wetamp/tests/a.test.ts', 'wetamp/tests/b.test.ts'], extraArgs: ['-t', 'smoke', '--bail'] });
  for (const bad of ['cd wetamp && bun test --shard=1/3 tests/a.test.ts', 'cd wetamp && bun test --changed tests/a.test.ts', 'cd wetamp && bun test tests/a.test.ts | cat', 'cd wetamp && bun test tests/a.test.ts; echo hi', 'cd wetamp && bun test --unknown tests/a.test.ts', 'cd wetamp && bun test tests/missing.test.ts'])
    expect(tg.parseCacheableCheckCommand(bad, repo)).toBeNull();
});

// prettier-ignore
test('R2: Global Test CAS 跨工作树穿透命中、0o600 密钥与篡改失配', () => {
  const wtA = makeTempDir('sa-tg-wta-'), wtB = makeTempDir('sa-tg-wtb-'), casDir = join(makeTempDir('sa-tg-cas-'), 'store');
  createFixtureRepo(wtA); createFixtureRepo(wtB);
  const gA = tg.buildTestDependencyGraph(wtA), gB = tg.buildTestDependencyGraph(wtB);
  const envA = { PWD: wtA, ARTIFACTS_DIR: '/art/a', PACKAGE_ID: 'p1', NODE_ENV: 'test' };
  const envB = { PWD: wtB, ARTIFACTS_DIR: '/art/b', PACKAGE_ID: 'p2', NODE_ENV: 'test' };
  const multiCmd = 'cd wetamp && bun test --timeout 300000 tests/a.test.ts tests/b.test.ts';

  expect(tg.lookupCommandCas(gA, multiCmd, { casDir, env: envA })?.hit).toBe(false);
  expect(tg.recordCommandCas(gA, multiCmd, 420, { casDir, env: envA })).toBe(true);
  expect(tg.recordCommandCas(gA, 'cd wetamp && bun run type-check', 900, { casDir, env: envA })).toBe(true);
  expect(statSync(join(casDir, '.key')).mode & 0o777).toBe(0o600);

  const singleHit = tg.lookupTestFileCas(gB, 'wetamp/tests/a.test.ts', { casDir, env: envB });
  expect(singleHit.hit).toBe(true);
  expect(tg.lookupCommandCas(gB, 'cd wetamp && bun test --timeout 60000 tests/a.test.ts', { casDir, env: envB })?.hit).toBe(true);
  expect(tg.lookupCommandCas(gB, 'cd wetamp && bun run type-check', { casDir, env: envB })?.hit).toBe(true);
  expect(tg.filterUncachedTests(gB, ['wetamp/tests/a.test.ts', 'wetamp/tests/b.test.ts', 'wetamp/tests/c.test.ts'], { casDir, env: envB })).toEqual({ hitFiles: ['wetamp/tests/a.test.ts', 'wetamp/tests/b.test.ts'], missFiles: ['wetamp/tests/c.test.ts'] });

  const entryPath = join(casDir, `${singleHit.key}.json`);
  writeFileSync(entryPath, readFileSync(entryPath, 'utf8').replace(String(singleHit.duration_ms), '999999'));
  expect(tg.lookupTestFileCas(gB, 'wetamp/tests/a.test.ts', { casDir, env: envB }).hit).toBe(false);
  expect(tg.recordTestFileCas(gB, 'wetamp/tests/a.test.ts', 120, { casDir, env: envB })).toBe(true);
  writeFileSync(join(wtB, 'wetamp/hooks/helper.cjs'), '#!/usr/bin/env node\nmodule.exports = { ok: false };\n');
  expect(tg.lookupTestFileCas(tg.buildTestDependencyGraph(wtB), 'wetamp/tests/a.test.ts', { casDir, env: envB }).hit).toBe(false);
});

// prettier-ignore
test('R2: 晋升验收收据 CAS 绑定脚本哈希/typecheck/scenario-core 且单字节篡改即失配', () => {
  const repo = makeTempDir('sa-tg-acc-'), casDir = join(makeTempDir('sa-tg-acc-cas-'), 'store');
  createFixtureRepo(repo);
  const env = { NODE_ENV: 'test' }, g1 = tg.buildTestDependencyGraph(repo);
  expect(tg.lookupAcceptanceReceiptCas(g1, { casDir, env }).hit).toBe(false);
  expect(tg.recordAcceptanceReceiptCas(g1, 3500, { casDir, env })).toBe(true);
  const hit1 = tg.lookupAcceptanceReceiptCas(g1, { casDir, env });
  expect(hit1).toMatchObject({ hit: true, duration_ms: 3500 });

  const scriptPath = join(repo, 'wetamp/scripts/engine-acceptance.sh'), origScript = readFileSync(scriptPath, 'utf8');
  writeFileSync(scriptPath, `${origScript} `);
  expect(tg.lookupAcceptanceReceiptCas(g1, { casDir, env }).hit).toBe(false);
  writeFileSync(scriptPath, origScript);
  expect(tg.lookupAcceptanceReceiptCas(g1, { casDir, env }).hit).toBe(true);

  writeFileSync(join(repo, 'wetamp/src/leaf.ts'), 'import { BAR } from "@archon/foo/bar";\nexport const leaf = BAR + 1;\n');
  expect(tg.lookupAcceptanceReceiptCas(tg.buildTestDependencyGraph(repo), { casDir, env }).hit).toBe(false);

  const receiptPath = join(casDir, `${hit1.key}.json`);
  writeFileSync(receiptPath, readFileSync(receiptPath, 'utf8').replace('3500', '1'));
  expect(tg.lookupAcceptanceReceiptCas(g1, { casDir, env }).hit).toBe(false);
});

// prettier-ignore
test('R3: JUnit XML 耗时解析（含嵌套套件去重）与持久化账本更新', () => {
  const repo = makeTempDir('sa-tg-junit-');
  createFixtureRepo(repo);
  const timingsPath = join(repo, 'cache/test-timings.json'), junitPath = join(repo, 'report.junit.xml');
  expect(tg.resolveTestTimingsPath({ SUPERAGENT_TEST_TIMINGS_PATH: '/tmp/t.json', SUPERAGENT_HOME: '/tmp/h' })).toBe('/tmp/t.json');
  expect(tg.resolveTestTimingsPath({ SUPERAGENT_HOME: '/tmp/h' })).toBe('/tmp/h/cache/test-timings.json');
  expect(tg.resolveTestTimingsPath({})).toBeNull();
  expect(tg.loadTestTimings(timingsPath)).toEqual({});

  const xml = `<?xml version="1.0" encoding="UTF-8"?><testsuites name="bun test"><testsuite name="tests/a.test.ts" file="tests/a.test.ts" tests="2" time="1.234"><testsuite name="nested" file="tests/a.test.ts" tests="2" time="1.200"><testcase name="t1" file="tests/a.test.ts" time="0.500" /><testcase name="t2" file="tests/a.test.ts" time="0.700" /></testsuite></testsuite><testsuite name="tests/b.test.ts" file="tests/b.test.ts" tests="2"><testcase name="b1" file="tests/b.test.ts" time="0.300" /><testcase name="b2" file="tests/b.test.ts" time="0.450" /></testsuite></testsuites>`;
  expect(tg.parseJunitTimingsXml(xml, repo)).toEqual({ 'wetamp/tests/a.test.ts': 1234, 'wetamp/tests/b.test.ts': 750 });
  writeFileSync(junitPath, xml);
  const updated = tg.updateTestTimingsFromJunit(junitPath, timingsPath, repo);
  expect(updated).toEqual({ 'wetamp/tests/a.test.ts': 1234, 'wetamp/tests/b.test.ts': 750 });
  expect(tg.loadTestTimings(timingsPath)).toEqual(updated);
});

// prettier-ignore
test('R3: planLptTestBatches 小集单批合并、大集 LPT 均衡装箱（最多 3 批）', () => {
  expect(tg.planLptTestBatches([])).toEqual([]);
  expect(tg.planLptTestBatches(['a.test.ts', 'b.test.ts', 'c.test.ts'], { 'a.test.ts': 2000, 'b.test.ts': 4000 })).toEqual([{ files: ['a.test.ts', 'b.test.ts', 'c.test.ts'], estimatedMs: 9000 }]);
  const largeFiles = ['f1.ts', 'f2.ts', 'f3.ts', 'f4.ts', 'f5.ts', 'f6.ts'];
  const batches = tg.planLptTestBatches(largeFiles, { 'f1.ts': 10000, 'f2.ts': 9000, 'f3.ts': 8000, 'f4.ts': 7000, 'f5.ts': 6000, 'f6.ts': 5000 });
  expect(batches.length).toBe(3);
  expect(batches.map(b => b.estimatedMs)).toEqual([15000, 15000, 15000]);
  expect(batches.flatMap(b => b.files).sort()).toEqual(largeFiles);
  const twoSlow = tg.planLptTestBatches(['x.ts', 'y.ts'], { 'x.ts': 10000, 'y.ts': 10000 });
  expect(twoSlow.length).toBe(2);
  expect(twoSlow.map(b => b.estimatedMs)).toEqual([10000, 10000]);
});

// prettier-ignore
test('R2: 追踪字面量引用的非代码数据夹具并在单字节修改后使 Merkle 与 CAS 失配', () => {
  const repo = makeTempDir('sa-tg-fix-'), casDir = join(makeTempDir('sa-tg-fix-cas-'), 'store'), env = { NODE_ENV: 'test' };
  createFixtureRepo(repo);
  for (const [rel, c] of Object.entries({ 'wetamp/tests/fixtures/sample.sql': 'SELECT 1;\n', 'testdata/case1.yaml': 'k: v1\n', 'wetamp/src/data.csv': 'a,b\n1,2\n', 'wetamp/src/reader.ts': 'export const R = ["./data.csv", "testdata/case1.yaml"];\n', 'wetamp/tests/fix.test.ts': 'import { R } from "../src/reader";\nexport const F = [R, "./fixtures/sample.sql"];\n' })) { mkdirSync(dirname(join(repo, rel)), { recursive: true }); writeFileSync(join(repo, rel), c); }
  const g1 = tg.buildTestDependencyGraph(repo), m1 = g1.testMerkleRoot('wetamp/tests/fix.test.ts');
  expect(g1.testInputs('wetamp/tests/fix.test.ts')).toEqual(['testdata/case1.yaml', 'wetamp/src/data.csv', 'wetamp/src/reader.ts', 'wetamp/tests/fix.test.ts', 'wetamp/tests/fixtures/sample.sql']);
  expect(g1.affectedTests(['wetamp/tests/fixtures/sample.sql'])).toEqual(['wetamp/tests/fix.test.ts']);
  expect(tg.recordTestFileCas(g1, 'wetamp/tests/fix.test.ts', 50, { casDir, env })).toBe(true);
  expect(tg.lookupTestFileCas(g1, 'wetamp/tests/fix.test.ts', { casDir, env }).hit).toBe(true);
  writeFileSync(join(repo, 'wetamp/tests/fixtures/sample.sql'), 'SELECT 2;\n');
  const g2 = tg.buildTestDependencyGraph(repo), m2 = g2.testMerkleRoot('wetamp/tests/fix.test.ts');
  expect(m2).not.toBe(m1);
  expect(tg.lookupTestFileCas(g2, 'wetamp/tests/fix.test.ts', { casDir, env }).hit).toBe(false);
  writeFileSync(join(repo, 'testdata/case1.yaml'), 'k: v2\n');
  expect(tg.buildTestDependencyGraph(repo).testMerkleRoot('wetamp/tests/fix.test.ts')).not.toBe(m2);
});

// prettier-ignore
test('R1: lookupCommandCas 部分命中裁剪构造 uncachedCmd 并保留前缀与参数', () => {
  const repo = makeTempDir('sa-tg-partial-'), casDir = join(makeTempDir('sa-tg-partial-cas-'), 'store'), env = { NODE_ENV: 'test' };
  createFixtureRepo(repo);
  const g = tg.buildTestDependencyGraph(repo);
  const multi = 'cd wetamp && bun test --timeout 120000 -t "smoke test" --bail tests/a.test.ts tests/b.test.ts tests/c.test.ts';
  expect(tg.lookupCommandCas(g, multi, { casDir, env })).toMatchObject({ hit: false, cachedCount: 0, totalCount: 3, uncachedTestRelPaths: ['wetamp/tests/a.test.ts', 'wetamp/tests/b.test.ts', 'wetamp/tests/c.test.ts'], uncachedCmd: null });
  expect(tg.lookupCommandCas(g, 'cd wetamp && bun run type-check', { casDir, env })).toMatchObject({ hit: false, cachedCount: 0, totalCount: 1, uncachedTestRelPaths: [], uncachedCmd: null });

  expect(tg.recordCommandCas(g, 'cd wetamp && bun test -t "smoke test" --bail tests/a.test.ts tests/c.test.ts', 200, { casDir, env })).toBe(true);
  const partial = tg.lookupCommandCas(g, multi, { casDir, env });
  expect(partial).toMatchObject({ hit: false, cachedCount: 2, totalCount: 3, uncachedTestRelPaths: ['wetamp/tests/b.test.ts'], uncachedCmd: "cd wetamp && bun test --timeout 120000 -t 'smoke test' --bail tests/b.test.ts" });
  expect(tg.recordCommandCas(g, partial!.uncachedCmd!, 90, { casDir, env })).toBe(true);
  expect(tg.lookupCommandCas(g, multi, { casDir, env })).toMatchObject({ hit: true, cachedCount: 3, totalCount: 3, uncachedTestRelPaths: [], uncachedCmd: null });

  expect(tg.recordCommandCas(g, 'bun test wetamp/tests/a.test.ts', 50, { casDir, env })).toBe(true);
  expect(tg.lookupCommandCas(g, 'bun test --timeout=60000 wetamp/tests/a.test.ts wetamp/tests/b.test.ts', { casDir, env })).toMatchObject({ hit: false, cachedCount: 1, totalCount: 2, uncachedTestRelPaths: ['wetamp/tests/b.test.ts'], uncachedCmd: 'bun test --timeout=60000 wetamp/tests/b.test.ts' });
});

test('hook literals distinguish configuration from module loads', () => {
  const root = makeTempDir('hook-edge-');
  createFixtureRepo(root);
  for (const [name, expr] of Object.entries({
    config: '"hooks/guard.cjs"',
    loader: 'createRequire(import.meta.url)("hooks/guard.cjs")',
  })) {
    writeFileSync(join(root, 'wetamp/src', name + '.ts'), expr);
    writeFileSync(join(root, 'wetamp/tests', name + '.test.ts'), `import "../src/${name}";`);
  }
  const graph = tg.buildTestDependencyGraph(root);
  const affected = graph.affectedTests(['wetamp/hooks/guard.cjs']);
  expect(affected).not.toContain('wetamp/tests/config.test.ts');
  expect(affected).toContain('wetamp/tests/loader.test.ts');
  const cmd =
    'cd wetamp && bun test --timeout 100 tests/a.test.ts tests/b.test.ts tests/config.test.ts';
  const options = { casDir: null };
  expect(tg.planUncachedCommandBatches(graph, cmd, options)).toHaveLength(3);
  expect(tg.planUncachedCommandBatches(graph, cmd + ' --bail', options)).toBeNull();
});

test('src script path literals do not amplify hook tests while preserving real script edges', () => {
  const root = makeTempDir('src-script-edge-');
  createFixtureRepo(root);
  for (const [rel, content] of Object.entries({
    'wetamp/hooks/stop-gate.cjs': 'module.exports = { ok: true };\n',
    'wetamp/hooks/guard.cjs': 'module.exports = require("./stop-gate.cjs");\n',
    'wetamp/scripts/install.sh': '#!/usr/bin/env bash\necho hooks/guard.cjs\n',
    'wetamp/src/cli.ts': 'export const fix = "wetamp/scripts/install.sh";\n',
    'wetamp/src/script-loader.ts': 'export const load = () => require("scripts/install.sh");\n',
    'wetamp/tests/cli.test.ts': 'import "../src/cli";\n',
    'wetamp/tests/script-loader.test.ts': 'import "../src/script-loader";\n',
    'wetamp/tests/install.test.ts': 'export const s = "scripts/install.sh";\n',
  }))
    writeFileSync(join(root, rel), content);
  const graph = tg.buildTestDependencyGraph(root),
    byInstall = graph.affectedTests(['wetamp/scripts/install.sh']);
  expect(byInstall).toContain('wetamp/tests/install.test.ts');
  expect(byInstall).toContain('wetamp/tests/script-loader.test.ts');
  expect(byInstall).not.toContain('wetamp/tests/cli.test.ts');
  for (const hook of ['wetamp/hooks/stop-gate.cjs', 'wetamp/hooks/guard.cjs']) {
    expect(graph.affectedTests([hook])).toContain('wetamp/tests/install.test.ts');
    expect(graph.affectedTests([hook])).not.toContain('wetamp/tests/cli.test.ts');
  }
});

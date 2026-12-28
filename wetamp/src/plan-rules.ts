import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join } from 'node:path';
import { WETAMP } from './config';
import { type Check, type Plan } from './plan';
import { covered } from './plan-precheck';
import {
  buildTestDependencyGraph,
  parseCacheableCheckCommand,
  type TestDependencyGraph,
} from './test-graph';
interface ProjectRules {
  frozen?: string[];
  required_checks?: { when: string[]; check: Check }[];
  required_scope?: { when: string[]; include: string[] }[];
  limits?: { max_size?: 'S' | 'M' | 'L' };
}
interface TiaEntry {
  pkg: string;
  tests: string[];
  cmd: string;
  total_affected: number;
  capped: boolean;
}
interface RulesSnapshot {
  raw?: string;
  tia?: TiaEntry[];
}
interface Validator {
  (data: unknown): boolean;
  errors?: { instancePath: string; message?: string }[] | null;
}
type AjvCtor = new (opts: Record<string, unknown>) => {
  addSchema(schema: unknown, key: string): void;
  compile(schema: unknown): Validator;
};
const snapshots = new WeakMap<Plan, RulesSnapshot>();
const MAX_TIA_TESTS = 16,
  SCENARIO_TEST_RE = /(?:^|\/)tests\/scenarios\//,
  TEST_CMD_PATH_RE = /(?:^|\s|['"])([\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?)(?=$|\s|['"])/g;
let validate: Validator | undefined;
const sizeRank = { S: 0, M: 1, L: 2 } as const;
const schema = (name: string): unknown =>
  JSON.parse(readFileSync(join(WETAMP, `schemas/${name}.schema.json`), 'utf8'));
function rulesValidator(): Validator {
  if (validate) return validate;
  const Ajv = createRequire(join(WETAMP, '..', 'packages', 'workflows', 'package.json'))(
    'ajv/dist/2020'
  ) as { default: AjvCtor };
  const ajv = new Ajv.default({ allErrors: true, validateFormats: false });
  ajv.addSchema(schema('plan'), 'plan.schema.json');
  return (validate = ajv.compile(schema('rules')));
}
function loadRules(repo: string): { rules: ProjectRules; raw: string } | undefined {
  const path = join(repo, '.superagent', 'rules.json');
  if (!existsSync(path)) return undefined;
  const raw = readFileSync(path, 'utf8');
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`project rules invalid: ${path}: ${detail}`);
  }
  const validator = rulesValidator();
  if (!validator(data)) {
    const detail = (validator.errors ?? [])
      .map(error => `${error.instancePath || '/'} ${error.message ?? ''}`)
      .join('; ');
    throw new Error(`project rules invalid: ${path}: ${detail}`);
  }
  return { rules: data as ProjectRules, raw };
}
function coveredTestsInAccept(
  accept: Check[],
  repo: string,
  graph: TestDependencyGraph
): Set<string> {
  const seen = new Set<string>();
  for (const check of accept) {
    const parsed = parseCacheableCheckCommand(check.cmd, repo);
    if (parsed?.kind === 'bun-test' && parsed.extraArgs.length === 0) {
      for (const rel of parsed.testRelPaths) seen.add(rel);
    } else if (
      /\bbun\s+test\b/.test(check.cmd) &&
      !/(?:^|\s)(?:-t|--test-name-pattern)(?:\s|=)/.test(check.cmd)
    ) {
      for (const m of check.cmd.matchAll(TEST_CMD_PATH_RE)) seen.add(graph.normalizeRelPath(m[1]));
    }
  }
  return seen;
}
function selectTiaTests(
  write: string[],
  accept: Check[],
  repo: string,
  graph: TestDependencyGraph
) {
  const changed = new Set<string>(),
    globs: string[] = [];
  for (const entry of write) {
    const norm = graph.normalizeRelPath(entry);
    if (norm) changed.add(norm);
    if (!norm || !graph.nodes.has(norm)) globs.push(entry);
  }
  if (globs.length) for (const p of graph.nodes.keys()) if (covered(p, globs)) changed.add(p);
  const changedList = [...changed];
  const affected = graph
    .affectedTests(changedList, { excludeHeavyMutations: true })
    .filter(t => !SCENARIO_TEST_RE.test(t));
  if (!affected.length) return { tests: [] as string[], totalAffected: 0, capped: false };
  const capped = affected.length > MAX_TIA_TESTS;
  let top = affected;
  if (capped) {
    const stems = new Set<string>(),
      direct = new Set<string>();
    for (const p of changedList) {
      for (const parent of graph.nodes.get(p)?.importedBy ?? []) direct.add(parent);
      if (p.endsWith('.test.ts')) continue;
      const base = basename(p, extname(p)),
        stem = base === 'index' ? basename(dirname(p)) : base;
      if (stem && stem !== '.' && stem !== 'src' && stem !== 'tests') stems.add(stem);
    }
    const buckets: [string[], string[], string[], string[]] = [[], [], [], []];
    for (const t of affected) {
      const ts = basename(t).replace(/\.test\.ts$/, '');
      const isStem = [...stems].some(
        s => ts === s || ts.startsWith(`${s}-`) || ts.startsWith(`${s}.`)
      );
      buckets[covered(t, write) ? 0 : isStem ? 1 : direct.has(t) ? 2 : 3].push(t);
    }
    top = buckets.flat().slice(0, MAX_TIA_TESTS).sort();
  }
  const already = coveredTestsInAccept(accept, repo, graph);
  return { tests: top.filter(t => !already.has(t)), totalAffected: affected.length, capped };
}
export function applyPlanRules(plan: Plan, override?: string) {
  const loaded = loadRules(plan.repo);
  const tiaEnabled = !override?.trim() && Boolean(loaded);
  if (!loaded) return { plan, warnings: [], rejected: false, added: 0 };
  let tracked: string[] = [];
  {
    const listed = Bun.spawnSync(
      ['git', '-C', plan.repo, 'ls-tree', '-r', '--name-only', plan.base_ref],
      { timeout: 10_000 }
    );
    if (listed.exitCode !== 0)
      throw new Error(
        `project rules: git ls-tree ${plan.base_ref}: ${listed.stderr.toString().trim()}`
      );
    tracked = listed.stdout.toString().split(/\r?\n/).filter(Boolean);
  }
  const intersects = (write: string[], patterns: string[]): boolean =>
    write.some(path => covered(path, patterns)) ||
    tracked.some(path => covered(path, write) && covered(path, patterns));
  const warnings: string[] = [],
    tiaEntries: TiaEntry[] = [];
  let added = 0,
    graph: TestDependencyGraph | undefined;
  const packages = plan.packages.map(pkg => {
    const accept = [...pkg.accept];
    {
      const frozen = loaded.rules.frozen ?? [];
      if (intersects(pkg.scope.write, frozen))
        warnings.push(`[${pkg.id}] scope.write intersects frozen path`);
      const maximum = loaded.rules.limits?.max_size;
      if (maximum && sizeRank[pkg.size] > sizeRank[maximum])
        warnings.push(`[${pkg.id}] size ${pkg.size} exceeds limits.max_size ${maximum}`);
      for (const required of loaded.rules.required_scope ?? []) {
        if (!intersects(pkg.scope.write, required.when)) continue;
        const missing = required.include.filter(path => !covered(path, pkg.scope.write));
        if (missing.length)
          throw new Error(
            `project rules required_scope: [${pkg.id}] scope.write missing ${missing.join(', ')}`
          );
      }
      for (const required of loaded.rules.required_checks ?? [])
        if (
          intersects(pkg.scope.write, required.when) &&
          !accept.some(check => check.cmd === required.check.cmd)
        ) {
          accept.push(required.check);
          added++;
        }
    }
    if (tiaEnabled && (graph ??= buildTestDependencyGraph(plan.repo)).testFiles.length) {
      const tia = selectTiaTests(pkg.scope.write, accept, plan.repo, graph);
      const groups = new Map<string, string[]>();
      for (const test of tia.tests) {
        let dir = dirname(test);
        while (dir !== '.' && !graph.nodes.has(join(dir, 'package.json'))) dir = dirname(dir);
        const tests = groups.get(dir) ?? [];
        tests.push(dir === '.' ? test : test.slice(dir.length + 1));
        groups.set(dir, tests);
      }
      for (const [dir, relTests] of groups) {
        const quote = (path: string) =>
          /^[\w./-]+$/.test(path) ? path : "'" + path.replaceAll("'", "'\\''") + "'";
        const prefix = dir === '.' ? '' : 'cd ' + quote(dir) + ' && ';
        const cmd = prefix + 'bun test --timeout 300000 ' + relTests.map(quote).join(' ');
        if (!accept.some(check => check.cmd === cmd)) {
          accept.push({ cmd, timeout_s: 1200 });
          added++;
          tiaEntries.push({
            pkg: pkg.id,
            tests: relTests,
            cmd,
            total_affected: tia.totalAffected,
            capped: tia.capped,
          });
        }
      }
    }
    return accept.length === pkg.accept.length ? pkg : { ...pkg, accept };
  });
  const applied = packages.every((pkg, index) => pkg === plan.packages[index])
    ? plan
    : { ...plan, packages };
  const tia = tiaEntries.length ? tiaEntries : snapshots.get(plan)?.tia;
  snapshots.set(applied, { raw: loaded.raw, tia: tia?.length ? tia : undefined });
  return { plan: applied, warnings, rejected: warnings.length > 0 && !override?.trim(), added };
}
export function freezePlanRules(plan: Plan, dir: string, frozenRoot = dir): void {
  const entry = snapshots.get(plan),
    source = join(frozenRoot, 'project-rules.json');
  const base: Record<string, unknown> | undefined = entry
    ? {
        ...(entry.raw
          ? {
              sha256: createHash('sha256').update(entry.raw).digest('hex'),
              rules: JSON.parse(entry.raw) as unknown,
            }
          : {}),
        ...(entry.tia?.length ? { tia: entry.tia } : {}),
      }
    : undefined;
  const snapshot: unknown =
    base && Object.keys(base).length
      ? base
      : existsSync(source)
        ? (JSON.parse(readFileSync(source, 'utf8')) as unknown)
        : undefined;
  if (snapshot)
    writeFileSync(join(dir, 'project-rules.json'), JSON.stringify(snapshot, null, 2) + '\n');
}

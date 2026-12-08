import { expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tmp, trackTestChild } from '../helpers';

type Mutation = {
  file: string;
  from: string;
  to: string;
  test: string;
  name: string;
  expectedError: string;
  also?: [string, string];
};
const mutations: Mutation[] = [
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: "coder?.status === 'done'\n      ? null",
    to: "coder?.status === 'done' && !coder.error_class\n      ? null",
    test: 'tests/generate.test.ts',
    name: 'generated resync decision gates resolver self-reports',
    expectedError: '"reason": "coder_partial"',
  },
  {
    file: 'src/generate.ts',
    from: '`$ARTIFACTS_DIR/${acceptancePrev}.json`',
    to: '`$ARTIFACTS_DIR/${prev}.json`',
    test: 'tests/generate.test.ts',
    name: 'first diff reads settlement evidence after review sync',
    expectedError: 'Received: "$ARTIFACTS_DIR/sync-review-m1-ready.json"',
  },
  {
    file: 'src/generate.ts',
    from: "const merge = ['merge', '--no-edit', tip];",
    to: 'const merge = ancestor;',
    test: 'tests/scenarios/scenario-rest.test.ts',
    name: 'S5 sync ready after resolver done \\(ordinary-commit\\)',
    expectedError: 'expect(received).toEqual(expected)',
  },
  {
    file: 'src/generate.ts',
    from: 'loop_group: {\n        max_iterations: 3,',
    to: 'loop_group: {\n        interactive: true,\n        max_iterations: 3,',
    test: 'tests/scenarios/scenario-core.test.ts',
    name: 'S2/S11',
    expectedError: 'interactive',
  },
  {
    file: 'src/generate.ts',
    from: "const repairWhen = `$${verify}.output.disposition == 'repair'`;",
    to: "const repairWhen = `$${verify}.output.disposition == 'repair'` + (budgetGate ? ` || $${budgetGate}.output.decision == 'reject'` : '');",
    test: 'tests/generate.test.ts',
    name: 'budgeted repairs depend only on verification',
    expectedError: 'expect(received).toBe(expected)',
  },
  {
    file: 'src/generate.ts',
    from: 'const engineAccept = p.accept.filter(check => check.resource);',
    to: 'const engineAccept = p.accept;',
    test: 'tests/generate.test.ts',
    name: 'splits coder smoke checks from complete engine acceptance',
    expectedError: 'expect(received).not.toContain(expected)',
  },
  {
    file: 'src/land.ts',
    from: 'const who = authorization.run;',
    to: 'const who = caller();',
    test: 'tests/delivery-e2e.test.ts',
    name: 'entry rejects',
    expectedError: 'integration: authorization/run mismatch',
    also: [
      "import { control, coord, same } from './coord';",
      "import { caller, control, coord, same } from './coord';",
    ],
  },
  {
    file: 'src/land.ts',
    from: 'const result = reclaimAdmission(run, action, d), deadline = d.now() + INTEGRATION_RECLAIM_TIMEOUT_MS;',
    to: 'const result = action(), deadline = d.now() + INTEGRATION_RECLAIM_TIMEOUT_MS;',
    test: 'tests/land.test.ts',
    name: 'post-publish reclaim',
    expectedError: 'expected',
  },
  {
    file: 'src/land.ts',
    from: 'report.some(finding => !HEURISTIC_RULES.has(ruleId(finding)))',
    to: 'report.length > 0',
    test: 'tests/secret-gates.test.ts',
    name: 'publication range ignores heuristic findings',
    expectedError: 'Expected: false',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: 'artifact_sha256: sha(serialized)',
    to: "artifact_sha256: ''",
    test: 'tests/scenarios/scenario-core.test.ts',
    name: 'S2',
    expectedError: '"nodeId":"verify-p"',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: 'duration >= 120_000',
    to: 'duration > 120_000',
    test: 'tests/sa-check.test.ts',
    name: 'FALSE_HANDBACK',
    expectedError: 'Received: "events:code-a:0"',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: 'start_new_session=True',
    to: 'start_new_session=False',
    test: 'tests/sa-check.test.ts',
    name: 'non-resource check timeout reaps process tree',
    expectedError: 'Expected: true',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: "return !!needs?.length && needs.every(need => need.cap === 'scope_decision');",
    to: 'return false;',
    test: 'tests/sa-check.test.ts',
    name: 'pure scope decision scope_violation follows the scope mechanism',
    expectedError: 'Received: 1',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: 'LOCKFILES.has(basename(path))',
    to: 'false',
    test: 'tests/sa-check.test.ts',
    name: 'line budget excludes lock',
    expectedError: '"used": 520',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: "name.endsWith('_test.go') ||",
    to: '',
    test: 'tests/budget.test.ts',
    name: 'net lines exclude conventional test paths',
    expectedError: 'expect(received).toBe(expected)',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: "lineBudget(pkgs, tag, env('DELTA_BASE') || changeBase)",
    to: 'lineBudget(pkgs, tag, changeBase)',
    test: 'tests/sa-check.test.ts',
    name: 'line budget counts only the current package',
    expectedError: '"used": 47',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: "return scopeBase(runStart, env('TARGET_TIP') || base);",
    to: "return env('TARGET_TIP') || scopeBase(runStart, base);",
    test: 'tests/sa-check.test.ts',
    name: 'synced mainline edits are not scope violations',
    expectedError: 'out_of_scope',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: 'authors.push(attemptIdentity([], node, e.data?.binding));',
    to: 'authors.push(unknown);',
    test: 'tests/sa-check.test.ts',
    name: 'author evidence binds failed',
    expectedError: 'Received: "author_unknown"',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: 'if (!prior) return pkgs.every(p => covered.has(p)) ? authors : [...authors, unknown];',
    to: 'if (!prior && seen.size > 1 && !receipts.length && !nodes.size) authors.push(unknown);\n    if (!prior) return pkgs.every(p => covered.has(p)) ? authors : [...authors, unknown];',
    test: 'tests/sa-check.test.ts',
    name: 'adoption chain empty ancestor',
    expectedError: '"model": null',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: 'rerun <= (pytest ? 1 : 2) && merged.failures.length',
    to: 'rerun < (pytest ? 1 : 2) && merged.failures.length',
    test: 'tests/sa-check.test.ts',
    name: 'typed Bun rerun adapter',
    expectedError: 'Expected length: 3',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: '!check.resource && candidates.some(result => result.check.cmd === check.cmd && result.pass === true)',
    to: 'false',
    test: 'tests/sa-check.test.ts',
    name: 'probe: runs preceding non-resource checks before the failed check',
    expectedError: 'Expected: true',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: '`${artifactTag}.attempt-${String(attempts.length + 1)}.junit.xml`',
    to: "`${env('TAG')}.attempt-${String(attempts.length + 1)}.junit.xml`",
    test: 'tests/sa-check.test.ts',
    name: 'probe: keeps JUnit and archived attempts separate from primary acceptance',
    expectedError: 'ENOENT',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: 'saved.pass === true && saved.exit === 0 && typeof saved.duration_ms',
    to: 'saved.pass === true && (saved.exit === undefined || saved.exit === 0) && typeof saved.duration_ms',
    test: 'tests/sa-check.test.ts',
    name: 'delivery-truth: cache binds',
    expectedError: 'Expected  - 1',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: 'hit && !rerun.includes(c.cmd) && existsSync(hit)',
    to: 'hit && existsSync(hit)',
    test: 'tests/sa-check.test.ts',
    name: 'F-21: recovery reruns',
    expectedError: 'toBeGreaterThan',
  },
  {
    file: 'templates/.archon/scripts/sa-check.ts',
    from: 'return { owned: prior.id === adoption && ownsCheckout(prior, cwd) };',
    to: 'return { owned: false };',
    test: 'tests/sa-check.test.ts',
    name: 'RUN_PROVISION',
    expectedError: 'Expected: 0',
  },
  {
    file: 'templates/.archon/scripts/env-precheck.ts',
    from: "readFileSync(record.path, 'utf8').trim() !== record.digest",
    to: 'false',
    test: 'tests/env-precheck.test.ts',
    name: 'dependency lock change',
    expectedError: 'dependency lock change',
  },
  {
    file: 'src/generate.ts',
    from: "ref.optional(\n          conditionalOutput<{ artifact_sha256: string }>(binding.node),\n          'artifact_sha256',\n          ''\n        ),",
    to: "ref.required(\n          output<{ artifact_sha256: string }>(binding.node),\n          'artifact_sha256'\n        ),",
    test: 'tests/scenarios/scenario-rest.test.ts',
    name: 'S3',
    expectedError: '"reason":"producer-not-run"',
  },
  {
    file: 'src/generate.ts',
    from: "until_bash: untilStatus(publishHandle, 'published'),",
    to: 'until_bash: `test $${publishId}.output.status = published`,',
    test: 'tests/scenarios/scenario-core.test.ts',
    name: 'S2/S11',
    expectedError: 'bun -e',
  },
  {
    file: 'src/generate.ts',
    from: 'selectPrinciples(principles, p.scope.write) +',
    to: 'principles +',
    test: 'tests/generate.test.ts',
    name: 'generate writes a committed gen repo',
    expectedError: 'generated frontend brief',
  },
  {
    file: 'templates/.archon/scripts/sa-context.ts',
    from: '`${packPath}.no-skills.md`,',
    to: '`${packPath}.wrong-variant.md`,',
    test: 'tests/generate.test.ts',
    name: 'CONTEXT_PACK runtime code/repair/fix',
    expectedError: 'generated provider context missing',
  },
  {
    file: 'templates/.archon/scripts/sa-context.ts',
    from: "(context.refs.head === head || completedGate.verdict === 'fix');",
    to: 'context.refs.head === head;',
    test: 'tests/scenarios/scenario-rest.test.ts',
    name: 'S14a',
    expectedError: 'context: stale review refs',
  },
];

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
  for (const file of new Set(mutations.map(mutation => `wetamp/${mutation.file}`))) {
    expect(required?.when.some(pattern => new Bun.Glob(pattern).match(file))).toBe(true);
    expect(companion?.when.some(pattern => new Bun.Glob(pattern).match(file))).toBe(true);
  }
});

test('known accident mutations each fail a real generated scenario', async () => {
  const repo = join(import.meta.dir, '../../..');
  const critical = (text: string) =>
    text
      .split('\n')
      .filter(line => {
        try {
          const event = JSON.parse(line) as { level?: number; msg?: string };
          return (event.level ?? 0) >= 40 || event.msg === 'dag_node_failed';
        } catch {
          return /^(?:\(fail\)|error:|\s+at )/.test(line);
        }
      })
      .slice(-100)
      .join('\n');
  const diagnostic = (label: string, { stdout, stderr }: { stdout: string; stderr: string }) => {
    const artifacts = mkdtempSync(join(tmpdir(), 'sa-mutation-evidence-'));
    writeFileSync(join(artifacts, 'output.log'), `stdout:\n${stdout}\nstderr:\n${stderr}`);
    return `${label}; artifacts=${artifacts}\nstdout critical:\n${critical(stdout).slice(-4000)}\nstderr critical:\n${critical(stderr).slice(-4000)}`;
  };
  const selected = process.env.SCENARIO_MUTATION_ONLY
    ? mutations.filter(value => value.file === process.env.SCENARIO_MUTATION_ONLY)
    : mutations;
  for (const mutation of selected) {
    const root = tmp(),
      wetamp = join(root, 'wetamp');
    cpSync(join(repo, 'wetamp'), wetamp, {
      recursive: true,
      filter: path => !path.includes('/node_modules') && !path.includes('/.git/'),
    });
    symlinkSync(join(repo, 'packages'), join(root, 'packages'));
    symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
    symlinkSync(join(repo, 'wetamp/node_modules'), join(wetamp, 'node_modules'));
    const path = join(wetamp, mutation.file);
    const before = readFileSync(path, 'utf8');
    expect(before, `${mutation.file}: mutation target drifted`).toContain(mutation.from);
    const changed = before.replaceAll(mutation.from, mutation.to);
    if (mutation.also) expect(changed).toContain(mutation.also[0]);
    writeFileSync(
      path,
      mutation.also ? changed.replace(mutation.also[0], mutation.also[1]) : changed
    );
    for (const args of [
      ['init', '-q'],
      ['add', 'wetamp', 'packages', 'node_modules'],
      [
        '-c',
        'user.name=scenario',
        '-c',
        'user.email=scenario@local',
        'commit',
        '-qm',
        `mutation ${mutation.file}`,
      ],
    ]) {
      const git = Bun.spawnSync(['git', ...args], {
        cwd: root,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(git.exitCode, git.stderr.toString()).toBe(0);
    }
    const runTest = async (cwd: string, env = process.env) => {
      const child = trackTestChild(
        Bun.spawn(
          [process.execPath, 'test', '--timeout', '180000', mutation.test, '-t', mutation.name],
          { cwd, env, stdout: 'pipe', stderr: 'pipe', timeout: 240_000 }
        )
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    };
    const [baseline, run] = await Promise.all([
      runTest(join(repo, 'wetamp')),
      runTest(wetamp, { ...process.env, SCENARIO_MUTATION: mutation.file }),
    ]);
    if (baseline.exitCode !== 0)
      expect(baseline.exitCode, diagnostic('baseline failed', baseline)).toBe(0);
    const failure = `${run.stdout}\n${run.stderr}`;
    if (run.exitCode === 0 || !failure.includes(mutation.expectedError)) {
      const evidence = diagnostic(`${mutation.file} did not break ${mutation.name}`, run);
      expect(run.exitCode, evidence).not.toBe(0);
      expect(failure, evidence).toContain(mutation.expectedError);
    }
  }
}, 720_000);

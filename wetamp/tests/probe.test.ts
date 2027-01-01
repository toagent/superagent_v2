import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runSnapshotProbe } from '../src/engine';
import {
  judgeProbe,
  runProbe,
  runScenarioProbe,
  runProbeMatrix,
  scenarioFor,
  type ProbeJudgement,
} from '../src/probe';
import { tmp } from './helpers';

// prettier-ignore
const valid = JSON.parse('{"launch_exit":0,"launch_run_id":"run-1","wait_exit":0,"wait_run_id":"run-1","state":"completed","delivery_state":"published","ledger_run_id":"run-1","engine_commit":"abc","engine_snapshot":"/engine/abc","expected_commit":"abc","expected_snapshot":"/engine/abc"}') as ProbeJudgement;

// prettier-ignore
test('judgeProbe accepts exact real-run evidence and rejects every missing identity boundary', () => {
  expect(judgeProbe(valid)).toEqual({ ok: true });
  for (const [patch, reason] of [[{ launch_exit: 1 }, 'launch_failed'], [{ launch_run_id: undefined }, 'launch_run_id_missing'], [{ wait_run_id: 'other' }, 'wait_run_id_mismatch'], [{ delivery_state: 'integrated' }, 'not_published'], [{ engine_commit: 'old' }, 'engine_commit_mismatch'], [{ engine_snapshot: '/engine/old' }, 'engine_snapshot_mismatch'], [{ timed_out: true }, 'timeout']] as const)
    expect(judgeProbe({ ...valid, ...patch })).toEqual({ ok: false, reason });
  const held = { ...valid, wait_exit: 3, state: 'held:scope', delivery_state: 'not_reached' };
  expect(judgeProbe(held, true)).toEqual({ ok: true });
  expect(judgeProbe(held).ok).toBe(false);
  expect(judgeProbe({ ...held, delivery_state: 'published' }, true).ok).toBe(false);
  expect(judgeProbe({ ...held, delivery_state: undefined }, true).ok).toBe(false);
  expect(judgeProbe({ ...held, state: 'held:gate' }, true).ok).toBe(false);
});

const fakeProbe = (missingRunId = false): ReturnType<typeof runProbe> => {
  const root = tmp(),
    shim = join(root, 'shim'),
    permission = join(root, 'permission.ts'),
    snapshot = resolve(import.meta.dir, '../..');
  writeFileSync(
    permission,
    `import { isWithinWriteRoots } from ${JSON.stringify(join(import.meta.dir, '../src/plan.ts'))};
const { agyConversationId } = require(${JSON.stringify(join(import.meta.dir, '../hooks/identity.cjs'))});
for (const key of ['ANTIGRAVITY_CONVERSATION_ID', 'ORCA_STRUCTURED_SESSION', 'ORCA_AGENT_SESSION_ID', 'GROK_SESSION_ID', 'GROK_HOOK_EVENT', 'GROK_HOOK_NAME', 'GROK_WORKSPACE_ROOT']) {
  if (process.env[key] !== '') throw new Error('expected empty probe environment variable: ' + key);
}
if (agyConversationId(process.env) !== undefined) throw new Error('unexpected agy conversation');
require(${JSON.stringify(join(import.meta.dir, '../hooks/scratch.cjs'))}).LEGACY_ROOT = ${JSON.stringify(join(root, 'legacy-scratch'))};
if (!isWithinWriteRoots(process.cwd()) || isWithinWriteRoots(process.env.SUPERAGENT_HOME!))
  process.exit(93);`
  );
  mkdirSync(join(root, 'sa', 'archon'), { recursive: true });
  writeFileSync(
    shim,
    `#!/bin/sh
"${process.execPath}" "${permission}" || exit $?
if [ "$1" = quick ]; then
  printf '%s\n' '{"event":"started"}' '${missingRunId ? '{"ok":true}' : '{"run_id":"run-1"}'}'
  printf '%s\n' '{"code":"superagent.disk_observed","token":"raw-secret"}' >&2
  ${missingRunId ? ':' : `mkdir -p "$SUPERAGENT_HOME/runs"; printf '%s\n' '${JSON.stringify({ run_id: 'run-1', engine_commit: Bun.spawnSync(['git', '-C', snapshot, 'rev-parse', 'HEAD']).stdout.toString().trim(), engine_snapshot: snapshot })}' > "$SUPERAGENT_HOME/runs/run-1.json"`}
else printf '%s\n' '{"run_id":"run-1","state":"completed","delivery_state":"published"}'; printf '%s\n' '{"code":"superagent.disk_observed"}' >&2; fi
`
  );
  chmodSync(shim, 0o755);
  process.env.SUPERAGENT_HOME = join(root, 'sa');
  process.env.ARCHON_HOME = join(root, 'sa', 'archon');
  return runProbe('G1', shim);
};

test('probe clears inherited agy and Orca session variables for quick and wait', () => {
  const session = {
    ANTIGRAVITY_CONVERSATION_ID: 'host-conversation',
    ORCA_STRUCTURED_SESSION: '1',
    ORCA_AGENT_SESSION_ID: 'host-orca-session',
    GROK_SESSION_ID: 'host-grok-session',
    GROK_HOOK_EVENT: 'PreToolUse',
    GROK_HOOK_NAME: 'guard',
    GROK_WORKSPACE_ROOT: '/tmp/host-grok',
  };
  const keys = [...Object.keys(session), 'SUPERAGENT_HOME', 'ARCHON_HOME'];
  const previous = keys.map(key => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, session);
    expect(fakeProbe()).toMatchObject({ ok: true, run_id: 'run-1' });
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('probe parses quick and wait JSON only from stdout', () => {
  const evidence = fakeProbe();
  expect(evidence).toMatchObject({ ok: true, run_id: 'run-1' });
  expect(evidence).not.toHaveProperty('console');
  expect(JSON.parse(readFileSync(evidence.evidence_path, 'utf8'))).not.toHaveProperty('attempts');
});

test('snapshot probe suppresses agy and Orca session variables from dotenv', () => {
  const root = tmp();
  const snapshot = join(root, 'snapshot');
  const wetamp = join(snapshot, 'wetamp');
  const scratch = join(root, 'scratch');
  const session = [
    'ANTIGRAVITY_CONVERSATION_ID=fixture-conversation',
    'ORCA_STRUCTURED_SESSION=1',
    'ORCA_AGENT_SESSION_ID=fixture-orca-session',
  ];
  mkdirSync(join(wetamp, 'src'), { recursive: true });
  writeFileSync(join(wetamp, '.env'), session.join('\n') + '\n');
  writeFileSync(
    join(wetamp, 'src', 'cli.ts'),
    `for (const key of ${JSON.stringify(session.map(entry => entry.split('=')[0]))}) {
  if (process.env[key] !== '') throw new Error('expected empty probe environment variable: ' + key);
}
console.log(JSON.stringify({ ok: true, level: 'G1', duration_ms: 0, evidence_path: 'fixture' }));`
  );
  expect(runSnapshotProbe(snapshot, scratch)).toMatchObject({ ok: true });
  expect(readdirSync(scratch)).toEqual([]);
});

test('probe failure preserves redacted stdout and stderr tails', () => {
  const evidence = fakeProbe(true),
    saved = JSON.parse(readFileSync(evidence.evidence_path, 'utf8')) as {
      judgement: ProbeJudgement;
    };
  expect(saved.judgement.diagnostic).toContain(
    'stdout:\n{"event":"started"}\n{"ok":true}\nstderr:\n'
  );
  expect(saved.judgement.diagnostic).toContain('"token":***');
  expect(saved.judgement.diagnostic).not.toContain('raw-secret');
});

test('repair acceptance rejects the first candidate even with both markers and accepts the repair', () => {
  const root = tmp();
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      ['git', '-c', 'user.name=probe', '-c', 'user.email=probe@local', ...args],
      { cwd: root }
    );
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  git('init', '-q');
  writeFileSync(join(root, 'README.md'), '# probe\n');
  git('add', 'README.md');
  git('commit', '-qm', 'base');
  const accept = scenarioFor('G1', 'repair', join(root, 'first-head')).accept;
  const check = (engine: boolean) =>
    Bun.spawnSync(['sh', '-c', accept], {
      cwd: root,
      env: { ...process.env, SA_ACCEPTANCE: engine ? '1' : '' },
    });
  expect(check(true).exitCode).toBe(0);
  writeFileSync(join(root, 'README.md'), '# probe\nprobe-first\nprobe-repaired\n');
  git('commit', '-qam', 'first candidate');
  expect(check(false).exitCode).toBe(0);
  for (let i = 0; i < 2; i++) {
    const first = check(true);
    expect(first.exitCode).toBe(1);
    expect(first.stderr.toString()).toContain('probe-repaired');
  }
  git('commit', '--allow-empty', '-qm', 'repair');
  expect(check(true).exitCode).toBe(0);
  expect(scenarioFor('G2', 'simple').accept).toBe('grep -q probe-g1 README.md');
  expect(scenarioFor('G1', 'review').accept).toContain('src/auth/probe.ts');
  expect(scenarioFor('G1', 'scope').scope).toBe('README.md');
});

// prettier-ignore
test('scope probe abandons after reading held run evidence and records cleanup failure', async () => {
  const snapshot = resolve(import.meta.dir, '../..');
  const commit = Bun.spawnSync(['git', '-C', snapshot, 'rev-parse', 'HEAD']).stdout.toString().trim();
  for (const [scenario, state, runId, exit] of [
    ['scope', 'held:scope', 'run-1', 0],
    ['scope', 'held:scope', 'run-1', 7],
    ['scope', 'held:gate', 'run-1', 0],
    ['scope', 'held:scope', '', 0],
    ['simple', 'held:scope', 'run-1', 0],
  ] as const) {
    const root = tmp(), shim = join(root, 'shim'), trace = join(root, 'commands');
    const sa = join(root, 'sa'), art = join(sa, 'archon/artifacts/runs/archon-1');
    const ledger = join(sa, 'runs/run-1.json'), attempts = join(art, 'policy-attempts.json');
    mkdirSync(art, { recursive: true });
    mkdirSync(join(sa, 'runs'));
    writeFileSync(ledger, JSON.stringify({ run_id: runId, engine_commit: commit, engine_snapshot: snapshot, console: 'claude', archon_run_id: 'archon-1' }));
    writeFileSync(attempts, JSON.stringify([{ id: '1', node: 'code-quick', provider: 'codex', model: 'test', status: 'completed' }]));
    writeFileSync(shim, `#!/bin/sh
printf '%s\\n' "$1" >> '${trace}'
[ "\${ANTIGRAVITY_CONVERSATION_ID-unset}\${ORCA_STRUCTURED_SESSION-unset}\${ORCA_AGENT_SESSION_ID-unset}" = "" ] || exit 94
case "$1" in
quick) echo '${JSON.stringify({ run_id: runId })}' ;;
wait) echo '${JSON.stringify({ run_id: runId, state, delivery_state: 'not_reached', evidence: art })}'; exit 3 ;;
abandon) [ "$#" = 4 ] && [ "$2" = run-1 ] && [ "$3" = --reason ] && [ "$4" = 'engine probe scope scenario evidence collected' ] || exit 9
  : > '${ledger}'; : > '${attempts}'; echo 'fixture cleanup' >&2; exit ${exit} ;;
esac
`, { mode: 0o755 });
    Object.assign(process.env, { SUPERAGENT_HOME: sa, ARCHON_HOME: join(sa, 'archon') });
    const evidence = await runScenarioProbe('G1', 'claude', scenario, shim);
    const shouldAbandon = scenario === 'scope' && state === 'held:scope' && !!runId;
    const commands = ['quick', ...(runId ? ['wait'] : []), ...(shouldAbandon ? ['abandon'] : [])];
    expect(readFileSync(trace, 'utf8').trim().split('\n')).toEqual(commands);
    expect(evidence.ok).toBe(shouldAbandon);
    if (shouldAbandon) expect(evidence.state).toBe('held:scope');
    if (exit) expect(evidence.error).toContain('fixture cleanup');
    if (exit) expect(JSON.parse(readFileSync(evidence.evidence_path, 'utf8'))).toMatchObject({ judgement: { diagnostic: evidence.error } });
    else if (shouldAbandon) expect(evidence.error).toBeUndefined();
  }
});

test('matrix compares all shared outcomes', async () => {
  const calls: string[] = [];
  let failRepair = true;
  const run = () =>
    runProbeMatrix('G1', 1, async (level, console, scenario) => {
      calls.push(`${console}/${scenario}`);
      const ok = !(failRepair && console === 'gemini' && scenario === 'repair');
      return {
        ok,
        level,
        console,
        scenario,
        duration_ms: 0,
        evidence_path: 'fixture',
        attempts: [],
        rounds: 0,
        state: ok ? 'completed' : 'failed',
        delivery_state: null,
      };
    });
  const matrix = await run();
  expect(calls).toEqual([
    'claude/simple',
    'claude/repair',
    'claude/review',
    'claude/scope',
    'gemini/simple',
    'gemini/repair',
    'gemini/review',
    'gemini/scope',
  ]);
  expect(matrix).toMatchObject({
    ok: false,
    consistent: false,
    comparisons: [
      { scenario: 'simple', consistent: true },
      { scenario: 'repair', consistent: false },
      { scenario: 'review', consistent: true },
      { scenario: 'scope', consistent: true },
    ],
  });
  failRepair = false;
  expect(await run()).toMatchObject({ ok: true, consistent: true });
});

// prettier-ignore
test('runScenarioProbe supports console=grok and isolates GROK_* session variables', async () => {
  const root = tmp(), shim = join(root, 'shim'), sa = join(root, 'sa'), art = join(sa, 'archon/artifacts/runs/archon-g');
  const snapshot = resolve(import.meta.dir, '../..'), commit = Bun.spawnSync(['git', '-C', snapshot, 'rev-parse', 'HEAD']).stdout.toString().trim();
  mkdirSync(art, { recursive: true }); mkdirSync(join(sa, 'runs'));
  writeFileSync(join(sa, 'runs/run-g.json'), JSON.stringify({ run_id: 'run-g', engine_commit: commit, engine_snapshot: snapshot, console: 'grok', archon_run_id: 'archon-g' }));
  writeFileSync(join(art, 'policy-attempts.json'), JSON.stringify([{ id: '1', node: 'code-quick', provider: 'grok', model: 'grok-4.7', status: 'completed' }]));
  writeFileSync(shim, `#!/bin/sh\n[ "\${GROK_SESSION_ID-u}\${GROK_CUSTOM_SESSION-u}" = "" ] || exit 95\ncase "$1" in quick) echo '{"run_id":"run-g"}' ;; wait) echo '${JSON.stringify({ run_id: 'run-g', state: 'completed', delivery_state: 'published', evidence: art })}' ;; esac\n`, { mode: 0o755 });
  const prev = { SUPERAGENT_HOME: process.env.SUPERAGENT_HOME, ARCHON_HOME: process.env.ARCHON_HOME, GROK_SESSION_ID: process.env.GROK_SESSION_ID, GROK_CUSTOM_SESSION: process.env.GROK_CUSTOM_SESSION };
  Object.assign(process.env, { SUPERAGENT_HOME: sa, ARCHON_HOME: join(sa, 'archon'), GROK_SESSION_ID: 's', GROK_CUSTOM_SESSION: 'x' });
  try {
    expect(await runScenarioProbe('G1', 'grok', 'simple', shim)).toMatchObject({ ok: true, console: 'grok' });
  } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

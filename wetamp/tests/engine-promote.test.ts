import { afterAll, afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { lock } from '../src/archon';
import { coord } from '../src/coord';
import {
  autoPromote,
  autoVerify,
  currentEngineSnapshot,
  engineCommand,
  engineStatus,
  executeVerifyTests,
  followCurrentConsole,
  POST_PROMOTION_VERIFY_SHARD_COUNT,
  promote,
  rollback,
  runAcceptance,
  runVerify,
  runSnapshotProbe,
} from '../src/engine';
import type { ProbeEvidence } from '../src/probe';
import type { PublishReceipt } from '../src/integration';
import { removeTempTree, testTimeout } from '@archon/paths/test-utils';
import { sh, tmp } from './helpers';

const makeWritable = (path: string): void => {
  chmodSync(path, statSync(path).mode | 0o200);
  for (const entry of readdirSync(path, { withFileTypes: true }))
    if (entry.isDirectory()) makeWritable(join(path, entry.name));
};

const original = { ...process.env };
afterEach(async () => {
  const engine = process.env.SUPERAGENT_HOME && join(process.env.SUPERAGENT_HOME, 'engine');
  if (engine && existsSync(engine)) {
    makeWritable(engine);
    await removeTempTree(engine);
  }
  for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
  Object.assign(process.env, original);
}, testTimeout(120_000));

let sourceSeed: string | undefined;
afterAll(async () => {
  if (!sourceSeed) return;
  const dir = sourceSeed;
  sourceSeed = undefined;
  await removeTempTree(dir);
}, testTimeout(120_000));

function ensureSourceSeed(): string {
  if (sourceSeed) return sourceSeed;
  const seed = tmp();
  const scripts = join(seed, 'wetamp', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(
    join(seed, 'package.json'),
    `${JSON.stringify({ private: true, workspaces: ['wetamp'] })}\n`
  );
  writeFileSync(
    join(seed, 'wetamp', 'package.json'),
    `${JSON.stringify({ name: 'wetamp', private: true })}\n`
  );
  writeFileSync(join(seed, '.gitignore'), 'node_modules\n');
  const heavySlot = join(scripts, 'heavy-slot.sh');
  writeFileSync(heavySlot, readFileSync(join(import.meta.dir, '../scripts/heavy-slot.sh')));
  chmodSync(heavySlot, 0o755);
  const install = Bun.spawnSync([process.execPath, 'install'], {
    cwd: seed,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (install.exitCode !== 0 || !existsSync(join(seed, 'bun.lock')))
    throw new Error(`seed bun install failed: ${install.stderr.toString().trim()}`);
  rmSync(join(seed, 'node_modules'), { recursive: true, force: true });
  sh(
    'git init -q -b 1.0.0 && git config user.name test && git config user.email test@example.com && git add -A && git commit -qm init',
    seed
  );
  const acceptance = join(scripts, 'engine-acceptance.sh');
  writeFileSync(
    acceptance,
    '#!/usr/bin/env bash\nprobe=.acceptance-writable\n: > "$probe"\nrm "$probe"\n'
  );
  chmodSync(acceptance, 0o755);
  sh('git add wetamp/scripts/engine-acceptance.sh && git commit -qm acceptance', seed);
  sourceSeed = seed;
  return seed;
}

function cloneSeed(seed: string, destination: string): void {
  const cow = Bun.spawnSync(['cp', '-cR', seed, destination], { stdout: 'pipe', stderr: 'pipe' });
  if (cow.exitCode === 0) return;
  rmSync(destination, { recursive: true, force: true });
  const fallback = Bun.spawnSync(['cp', '-R', seed, destination], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (fallback.exitCode !== 0)
    throw new Error(`seed clone failed: ${fallback.stderr.toString().trim()}`);
}

function sourceFixture(): { root: string; source: string; evidence: string; sha: () => string } {
  const root = tmp(),
    source = join(root, 'source');
  cloneSeed(ensureSourceSeed(), source);
  const evidence = join(root, 'evidence.json');
  writeFileSync(evidence, '{"accepted":true}\n');
  Object.assign(process.env, {
    HOME: root,
    SUPERAGENT_HOME: join(root, 'home'),
    ARCHON_HOME: join(root, 'archon'),
    SA_ENGINE_SOURCE: source,
    SA_ENGINE_AUTO_PROMOTE: '0',
    SA_ENGINE_PROMOTER_TOKEN: '',
    SA_HEAVY_LOCK_FILE: join(root, 'heavy.lock'),
  });
  return { root, source, evidence, sha: () => sh('git rev-parse HEAD', source).trim() };
}

const commit = (source: string, name: string): string => {
  writeFileSync(join(source, name), name);
  sh(`git add '${name}' && git commit -qm '${name}'`, source);
  return sh('git rev-parse HEAD', source).trim();
};

const recordVerify = (
  sha: string,
  base: string,
  status: 'passed' | 'failed' = 'passed',
  failed_files: string[] = [],
  at = new Date().toISOString()
): void => {
  const promotions = join(process.env.SUPERAGENT_HOME!, 'engine/promotions');
  mkdirSync(promotions, { recursive: true });
  writeFileSync(
    join(promotions, `${sha}.verify.json`),
    JSON.stringify({ sha, base, status, files: failed_files, failed_files, log: `/${sha}.log`, at })
  );
};

// prettier-ignore
const successfulProbe = (): ProbeEvidence => JSON.parse('{"ok":true,"level":"G1","run_id":"probe-run","duration_ms":7,"evidence_path":"/probe/evidence.json"}');

test(
  'promotion versions use published runs, default to patch and reuse an existing tag',
  () => {
    const f = sourceFixture();
    const first = f.sha();
    const sa = process.env.SUPERAGENT_HOME!;
    const engine = join(sa, 'engine');
    mkdirSync(process.env.ARCHON_HOME!, { recursive: true });
    using db = new Database(join(process.env.ARCHON_HOME!, 'archon.db'));
    db.exec(`CREATE TABLE remote_agent_workflow_runs (
    id TEXT, status TEXT, working_path TEXT, output_root TEXT, started_at TEXT, completed_at TEXT
  )`);
    const record = (id: string, integrated: string, target_tip: string, version_bump?: string) => {
      const gen_dir = join(sa, 'gen', id);
      const output = join(sa, 'output');
      const artifacts = join(output, 'artifacts', 'runs', id);
      const target = { checkout: f.source, branch: '1.0.0', head: target_tip };
      mkdirSync(gen_dir, { recursive: true });
      mkdirSync(artifacts, { recursive: true });
      mkdirSync(join(sa, 'runs'), { recursive: true });
      writeFileSync(join(gen_dir, 'plan.json'), JSON.stringify({ version_bump }));
      writeFileSync(
        join(sa, 'runs', `${id}.json`),
        JSON.stringify({
          run_id: id,
          archon_run_id: id,
          gen_dir,
          repo: f.source,
          branch: target.branch,
          workflow: 'test',
          delivery: target,
        })
      );
      const receipt: PublishReceipt = {
        task: id,
        source: integrated,
        target,
        target_tip,
        integrated,
        contract: 'test',
        evidence: 'test',
        status: 'published',
      };
      writeFileSync(join(artifacts, 'publish-m1.json'), JSON.stringify(receipt));
      db.run(
        "INSERT INTO remote_agent_workflow_runs VALUES (?, 'completed', NULL, ?, NULL, NULL)",
        [id, output]
      );
    };
    const deps = { probe: successfulProbe, followConsole: () => {} };
    const gitBin = Bun.which('git')!;
    const bin = join(f.root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/bash\nprintf '%s\\n' "$*" >> '${f.root}/git-calls'\nexec '${gitBin}' "$@"\n`,
      { mode: 0o755 }
    );
    process.env.PATH = `${bin}:${process.env.PATH}`;
    expect(promote(first, f.evidence, deps).version).toBe('1.0.0');
    sh('git tag -a v90.0.0 -m upstream', f.source);
    const patch = commit(f.source, 'patch');
    record('legacy-plan-run', patch, first);
    recordVerify(patch, first);
    expect(promote(patch, undefined, deps).version).toBe('1.0.1');
    const minor = commit(f.source, 'minor');
    record('minor-run', minor, patch, 'minor');
    const next = commit(f.source, 'legacy-plan');
    record('legacy-run', next, minor);
    record('no-op-run', next, next, 'major');
    recordVerify(next, patch);
    expect(promote(next, undefined, deps).version).toBe('1.1.0');
    const annotation = sh("git tag -l 'superagent-v1.1.0' -n9", f.source);
    for (const part of ['superagent-v1.1.0', 'minor', 'minor-run', 'legacy-run'])
      expect(annotation).toContain(part);
    expect(annotation).not.toContain('no-op-run');
    const major = commit(f.source, 'major');
    record('major-run', major, next, 'major');
    recordVerify(major, next);
    expect(promote(major, undefined, deps).version).toBe('2.0.0');
    expect(engineStatus()).toMatchObject({ version: '2.0.0', source_in_sync: true });
    const tagged = sh('git rev-parse superagent-v2.0.0', f.source);
    expect(rollback()).toEqual({ from: major, to: next });
    rmSync(join(engine, 'rejected.json'));
    rmSync(join(engine, 'receipts', `${major}.json`));
    writeFileSync(join(engine, 'promotions', `${major}.json`), '{"status":"failed"}');
    expect(promote(major, undefined, deps).version).toBe('2.0.0');
    expect(sh('git rev-parse superagent-v2.0.0', f.source)).toBe(tagged);
    expect(readFileSync(join(f.root, 'git-calls'), 'utf8')).not.toMatch(/(?:^| )push(?: |$)/m);
  },
  testTimeout(120_000)
);

test(
  'a conflicting version tag leaves promotion successful and the original error visible',
  () => {
    const f = sourceFixture();
    const first = f.sha();
    const deps = { probe: successfulProbe, followConsole: () => {} };
    sh(`git tag -a superagent-v1.0.0 -m baseline '${first}^'`, f.source);
    sh(
      `side=$(printf side | git commit-tree '${first}^{tree}' -p '${first}^') && git tag -a superagent-v1.0.1 -m conflicting "$side"`,
      f.source
    );
    const promoted = promote(first, f.evidence, deps);
    expect(currentEngineSnapshot()).toEndWith(first);
    expect(promoted).toMatchObject({
      version_error: expect.stringContaining("tag 'superagent-v1.0.1' already exists"),
    });
    expect(engineStatus()).toMatchObject({ version: null, version_error: promoted.version_error });
  },
  testTimeout(60_000)
);

test('engine acceptance removes success, failure, and timeout scratch but refuses a symlink', () => {
  const root = tmp(),
    snapshot = join(root, 'snapshot'),
    script = join(snapshot, 'wetamp/scripts/engine-acceptance.sh'),
    trace = join(root, 'trace');
  mkdirSync(join(snapshot, 'wetamp/scripts'), { recursive: true });
  writeFileSync(
    join(snapshot, 'wetamp/scripts/heavy-slot.sh'),
    readFileSync(join(import.meta.dir, '../scripts/heavy-slot.sh'))
  );
  process.env.TMPDIR = root;
  process.env.SUPERAGENT_HOME = join(root, 'home');
  process.env.TRACE = trace;
  process.env.SA_SERVED_RUN = 'served';
  process.env.SA_HISTORICAL_RUN = 'historical';
  process.env.SA_HEAVY_LOCK_FILE = join(root, 'heavy.lock');
  process.env.SA_ENGINE_ACCEPTANCE_KILL_GRACE_MS = '50';
  const log = join(root, 'home/engine/promotions/snapshot.acceptance.log');
  for (const body of ['exit 0', 'exit 7', 'sleep 2']) {
    writeFileSync(
      script,
      `mkdir -p "$SUPERAGENT_HOME"\nprintf '%s' "${'$'}{SUPERAGENT_HOME%/sa}" > "$TRACE"\nprintf 'body=${body} served=%s historical=%s\\n' "$SA_SERVED_RUN" "$SA_HISTORICAL_RUN"\nprintf 'stderr=${body}\\n' >&2\n${body}\n`
    );
    const invoke = () => runAcceptance(snapshot, body === 'sleep 2' ? 100 : 1_000);
    if (body === 'exit 0') expect(invoke().exit).toBe(0);
    else expect(invoke).toThrow(log);
    expect(readFileSync(log, 'utf8')).toBe(`body=${body} served= historical=\nstderr=${body}\n`);
    expect(existsSync(readFileSync(trace, 'utf8'))).toBe(false);
  }
  const target = join(root, 'target');
  mkdirSync(target);
  process.env.TARGET = target;
  writeFileSync(
    script,
    `mkdir -p "$SUPERAGENT_HOME"\nscratch="${'$'}{SUPERAGENT_HOME%/sa}"\nrmdir "$SUPERAGENT_HOME" "$scratch"\nln -s "$TARGET" "$scratch"\n`
  );
  expect(() => runAcceptance(snapshot, 1_000)).toThrow('scratch symlink retained');
  expect(existsSync(target)).toBe(true);
});

test('engine acceptance timeout kills its descendant process group', () => {
  const root = tmp(),
    snapshot = join(root, 'snapshot'),
    scripts = join(snapshot, 'wetamp/scripts');
  mkdirSync(scripts, { recursive: true });
  for (const name of ['engine-acceptance.sh', 'heavy-slot.sh'])
    writeFileSync(join(scripts, name), readFileSync(join(import.meta.dir, '../scripts', name)));
  const descendant = join(root, 'descendant.pid');
  writeFileSync(
    join(scripts, 'engine-acceptance.sh'),
    `#!/bin/sh\nsleep 30 & echo $! > '${descendant}'\nwait\n`
  );
  process.env.SUPERAGENT_HOME = join(root, 'home');
  process.env.SA_HEAVY_LOCK_FILE = join(root, 'heavy.lock');
  process.env.SA_ENGINE_ACCEPTANCE_KILL_GRACE_MS = '50';
  expect(() => runAcceptance(snapshot, 100)).toThrow('engine acceptance failed');
  const pid = Number(readFileSync(descendant, 'utf8'));
  expect(() => process.kill(pid, 0)).toThrow();
});

test('current console follows only a loaded launchd job', () => {
  const root = tmp(),
    snapshot = join(root, 'snapshot'),
    restarted: string[] = [];
  process.env.SUPERAGENT_HOME = root;
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'web.json'), JSON.stringify({ label: 'fixture' }));
  followCurrentConsole(
    snapshot,
    () => ({ status: 1, signal: null, stdout: '', stderr: '', pid: 1 }),
    path => restarted.push(path)
  );
  expect(restarted).toEqual([]);
  followCurrentConsole(
    snapshot,
    () => ({ status: 0, signal: null, stdout: '', stderr: '', pid: 1 }),
    path => restarted.push(path)
  );
  expect(restarted).toEqual([snapshot]);
});

test('engine acceptance script isolates files and stops at the first failure', () => {
  const root = tmp(),
    wetamp = join(root, 'wetamp'),
    bin = join(root, 'bin'),
    trace = join(root, 'trace');
  mkdirSync(join(wetamp, 'scripts'), { recursive: true });
  mkdirSync(join(wetamp, 'tests/scenarios'), { recursive: true });
  mkdirSync(bin);
  for (const script of ['engine-acceptance.sh', 'heavy-slot.sh'])
    writeFileSync(
      join(wetamp, 'scripts', script),
      readFileSync(join(import.meta.dir, '../scripts', script))
    );
  for (const file of [
    'tests/scenarios/a.test.ts',
    'tests/scenarios/b.test.ts',
    'tests/engine-c.test.ts',
  ])
    writeFileSync(join(wetamp, file), '');
  const bun = join(bin, 'bun');
  writeFileSync(
    bun,
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$TRACE"\n[ "$5" != tests/scenarios/b.test.ts ]\n'
  );
  chmodSync(bun, 0o755);
  const result = Bun.spawnSync(['bash', 'scripts/engine-acceptance.sh', '--full'], {
    cwd: wetamp,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      TRACE: trace,
      SA_HEAVY_LOCK_FILE: join(root, 'heavy.lock'),
      SA_HEAVY_LOCK_HELD: '',
    },
  });
  expect(result.exitCode).not.toBe(0);
  expect(readFileSync(trace, 'utf8').trim().split('\n')).toEqual([
    'run type-check',
    'test --isolate --timeout 900000 tests/scenarios/a.test.ts',
    'test --isolate --timeout 900000 tests/scenarios/b.test.ts',
  ]);
});

// prettier-ignore
test('snapshot probe removes successful scratch and preserves failed output', () => {
  const root = tmp(),
    snapshot = join(root, 'candidate'),
    cli = join(snapshot, 'wetamp', 'src', 'cli.ts'),
    trace = join(root, 'trace.json');
  mkdirSync(join(snapshot, 'wetamp', 'src'), { recursive: true });
  process.env.TMPDIR = '/var/folders/launchd-not-allowed';
  process.env.SUPERAGENT_HOME = join(root, 'sa');
  process.env.SA_ENGINE_PROBE_TRACE = trace;
  process.env.SA_ENGINE_PROMOTER_TOKEN = 'leaked';
  writeFileSync(cli, `import { mkdirSync, writeFileSync } from 'node:fs'; const home = process.env.SUPERAGENT_HOME!; mkdirSync(home, { recursive: true }); const evidence = home + '/candidate-evidence.json'; writeFileSync(evidence, '{}'); writeFileSync(process.env.SA_ENGINE_PROBE_TRACE!, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), home, archon: process.env.ARCHON_HOME, token: process.env.SA_ENGINE_PROMOTER_TOKEN })); console.log(JSON.stringify({ ok: true, level: 'G1', duration_ms: 1, evidence_path: evidence }));`);
  const scratch = join(root, 'sa', 'scratch', '.engine-probes'),
    evidence = runSnapshotProbe(snapshot),
    invoked = JSON.parse(readFileSync(trace, 'utf8'));
  expect(evidence.ok).toBe(true); expect(invoked.argv).toEqual(['engine', 'probe', 'G1']); expect(invoked.cwd).toBe(join(snapshot, 'wetamp'));
  expect(invoked.home).not.toBe(process.env.SUPERAGENT_HOME);
  expect(invoked.home.startsWith(scratch + '/')).toBe(true);
  expect(invoked.archon).toBe(join(invoked.home, 'archon')); expect(invoked.token).toBe('');
  expect(existsSync(join(invoked.home, '..'))).toBe(false);
  writeFileSync(cli, `import { mkdirSync, writeFileSync } from 'node:fs'; const home = process.env.SUPERAGENT_HOME!; mkdirSync(home, { recursive: true }); const evidence = home + '/failed.json'; writeFileSync(evidence, '{}'); console.log(JSON.stringify({ ok: false, level: 'G1', duration_ms: 1, reason: 'not_published', evidence_path: evidence }));`);
  const failed = runSnapshotProbe(snapshot);
  expect(failed).toMatchObject({ ok: false, reason: 'not_published' });
  expect(existsSync(failed.evidence_path)).toBe(true);
});

// prettier-ignore
// Each promote runs a real bun install; under load, one install can take over 10 seconds.
test('bootstrap, descendant promotion, rollback rejection, and a newer descendant', () => {
  const f = sourceFixture(),
    first = f.sha();
  expect(promote(first, f.evidence).bootstrap_evidence).toBe(f.evidence);
  expect(() => promote(first, f.evidence)).toThrow('first-use only');
  const second = commit(f.source, 'second');
  expect(() => promote(second, undefined, { probe: successfulProbe })).toThrow(
    'candidate verify has not passed'
  );
  expect(currentEngineSnapshot()).toEndWith(first);
  recordVerify(second, first);
  engineCommand(['hold', 'on']);
  let follows = 0;
  expect(promote(second, undefined, { probe: successfulProbe, followConsole: () => { follows++; throw new Error('restart failed'); } })).toMatchObject({
    sha: second,
    results: [{ command: 'wetamp/scripts/engine-acceptance.sh' }, { run_id: 'probe-run' }],
  });
  expect(follows).toBe(1);
  expect(JSON.parse(readFileSync(join(process.env.SUPERAGENT_HOME!, 'engine', 'promotions', `${second}.json`), 'utf8'))).toMatchObject({ status: 'promoted', console_follow_error: 'Error: restart failed' });
  const installedAcceptance = join(
    process.env.SUPERAGENT_HOME!,
    'engine',
    second,
    'wetamp/scripts/engine-acceptance.sh'
  );
  expect(statSync(installedAcceptance).mode & 0o111).not.toBe(0);
  expect(statSync(installedAcceptance).mode & 0o222).toBe(0);
  expect(Bun.spawnSync(['bash', '-n', installedAcceptance]).exitCode).toBe(0);
  sh(`git switch -qc side '${first}'`, f.source);
  const divergent = commit(f.source, 'divergent');
  expect(() => promote(divergent, undefined, { probe: successfulProbe })).toThrow('not 1.0.1 HEAD');
  expect(
    existsSync(join(process.env.SUPERAGENT_HOME!, 'engine', 'receipts', `${divergent}.json`))
  ).toBe(false);
  sh('git switch -q 1.0.0', f.source);
  expect(rollback()).toEqual({ from: second, to: first });
  expect(() => promote(second.slice(0, 8), undefined, { probe: successfulProbe })).toThrow(
    'sha is rejected'
  );
  const third = commit(f.source, 'third');
  recordVerify(third, second);
  expect(promote(third, undefined, { probe: successfulProbe }).sha).toBe(third);
  expect(currentEngineSnapshot()).toEndWith(third);
}, testTimeout(120_000));

// prettier-ignore
test('promotion keeps its verified candidate when 1.0.0 advances during the probe', () => {
  const f = sourceFixture(), first = f.sha();
  promote(first, f.evidence);
  const candidate = commit(f.source, 'candidate');
  recordVerify(candidate, first);
  const receipt = promote(candidate, undefined, { probe: () => (commit(f.source, 'advanced'), successfulProbe()) });
  expect(receipt.sha).toBe(candidate);
  expect(JSON.parse(readFileSync(join(process.env.SUPERAGENT_HOME!, 'engine', 'receipts', `${candidate}.json`), 'utf8')).sha).toBe(candidate);
  expect(currentEngineSnapshot()).toEndWith(candidate);
}, testTimeout(120_000));

// prettier-ignore
test('promotion rejects a rewritten 1.0.0 and preserves current', () => {
  const f = sourceFixture(), first = f.sha();
  promote(first, f.evidence);
  const candidate = commit(f.source, 'candidate');
  recordVerify(candidate, first);
  expect(() => promote(candidate, undefined, { probe: () => {
    sh(`git switch -q --detach '${first}'`, f.source);
    sh(`git branch -f 1.0.0 '${commit(f.source, 'rewritten')}'`, f.source);
    return successfulProbe();
  } })).toThrow('1.0.0 was rewritten during acceptance');
  expect(currentEngineSnapshot()).toEndWith(first);
  expect(existsSync(join(process.env.SUPERAGENT_HOME!, 'engine', 'receipts', `${candidate}.json`))).toBe(false);
}, testTimeout(120_000));

test(
  'promotion lock and protocol downgrade fail closed without publishing a receipt',
  () => {
    const f = sourceFixture(),
      first = f.sha();
    promote(first, f.evidence);
    const engine = join(process.env.SUPERAGENT_HOME!, 'engine');
    const held = lock(join(engine, 'engine.lock'));
    expect(held.ok).toBe(true);
    try {
      expect(() => promote(first)).toThrow('locked');
    } finally {
      if (held.ok) held.release();
    }

    const second = commit(f.source, 'second');
    recordVerify(second, first);
    const receipts = join(engine, 'receipts');
    const firstReceipt = JSON.parse(readFileSync(join(receipts, `${first}.json`), 'utf8'));
    firstReceipt.protocol_version = 2;
    writeFileSync(join(receipts, `${first}.json`), JSON.stringify(firstReceipt));
    expect(() => promote(second, undefined, { probe: successfulProbe })).toThrow(
      'protocol downgrade'
    );
    expect(existsSync(join(receipts, `${second}.json`))).toBe(false);
  },
  testTimeout(120_000)
);

// prettier-ignore
test('failed read-only candidate retries explicitly while in-service snapshots stay locked', () => {
  const f = sourceFixture(),
    first = f.sha();
  promote(first, f.evidence);
  const acceptance = join(f.source, 'wetamp/scripts/engine-acceptance.sh');
  writeFileSync(acceptance, '#!/bin/sh\necho full-failure-output\nexit 7\n');
  sh('git add wetamp/scripts/engine-acceptance.sh && git commit -qm failed-acceptance', f.source);
  const failed = f.sha(), failedLog = join(process.env.SUPERAGENT_HOME!, 'engine', 'promotions', `${failed}.acceptance.log`);
  recordVerify(failed, first);
  expect(() => promote(failed, undefined, { probe: successfulProbe })).toThrow(failedLog);
  expect(JSON.parse(readFileSync(join(process.env.SUPERAGENT_HOME!, 'engine', 'promotions', `${failed}.json`), 'utf8'))).toMatchObject({ status: 'failed', evidence_path: failedLog });
  writeFileSync(acceptance, '#!/bin/sh\nexit 0\n'); sh('git add wetamp/scripts/engine-acceptance.sh && git commit -qm restored-acceptance', f.source);
  const second = commit(f.source, 'second');
  recordVerify(second, failed);
  expect(() => promote(second, undefined, { probe: path => { expect(statSync(path).mode & 0o222).toBe(0); return { ...successfulProbe(), ok: false, reason: 'not_published' }; } })).toThrow('probe_failed');
  const snapshot = join(process.env.SUPERAGENT_HOME!, 'engine', second),
    receipt = join(process.env.SUPERAGENT_HOME!, 'engine', 'receipts', `${second}.json`),
    mode = statSync(snapshot).mode;
  expect(statSync(snapshot).mode & 0o222).toBe(0); expect(existsSync(receipt)).toBe(false); expect(currentEngineSnapshot()).toEndWith(first);
  expect(JSON.parse(readFileSync(join(process.env.SUPERAGENT_HOME!, 'engine', 'promotions', `${second}.json`), 'utf8'))).toMatchObject({ status: 'failed', error: 'probe_failed', evidence_path: '/probe/evidence.json' });
  const ledger = join(process.env.SUPERAGENT_HOME!, 'runs', 'referenced.json');
  mkdirSync(join(process.env.SUPERAGENT_HOME!, 'runs'));
  writeFileSync(ledger, JSON.stringify({ run_id: 'referenced', archon_run_id: 'a', repo: f.source, engine_snapshot: snapshot }));
  expect(() => promote(second, undefined, { probe: successfulProbe })).toThrow('snapshot_in_service');
  rmSync(ledger);
  writeFileSync(receipt, '{}');
  expect(() => promote(second, undefined, { probe: successfulProbe })).toThrow('snapshot_in_service');
  rmSync(receipt);
  expect(statSync(snapshot).mode).toBe(mode);
  expect(promote(second, undefined, { probe: successfulProbe }).sha).toBe(second);
  expect(() => promote(second, undefined, { probe: successfulProbe })).toThrow('snapshot_in_service');
  expect(statSync(snapshot).mode).toBe(mode);
}, testTimeout(120_000));

// prettier-ignore
test('auto promotion detaches once and marks a lost promoter with an explicit retry', () => {
  const f = sourceFixture(),
    first = f.sha();
  promote(first, f.evidence);
  delete process.env.SA_ENGINE_AUTO_PROMOTE;
  const second = commit(f.source, 'second'),
    marker = join(process.env.SUPERAGENT_HOME!, 'engine', 'promotions', `${second}.json`);
  let state: 'online' | 'offline' = 'online',
    detached = 0;
  const deps = { spawn: () => ({ pid: 424242, unref: () => detached++ }), inspect: () => state === 'online' ? ({ state, start: 'Mon Oct 20 00:00:00 2026' } as const) : ({ state } as const) };
  expect(autoPromote(deps)).toEqual({ sha: second, promoted: false });
  expect(detached).toBe(0);
  recordVerify(second, first);
  expect(autoPromote(deps)).toEqual({ sha: second, promoted: false });
  expect(detached).toBe(1);
  expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ status: 'running', pid: 424242, pid_start: 'Mon Oct 20 00:00:00 2026' });
  expect(autoPromote(deps)).toEqual({ sha: second, promoted: false });
  state = 'offline';
  expect(autoPromote(deps)).toMatchObject({ sha: second, error: expect.stringContaining('superagent engine promote') });
  expect(JSON.parse(readFileSync(marker, 'utf8')).status).toBe('failed');
}, testTimeout(60_000));

// prettier-ignore
test('engine hold is visible, idempotent, and pauses only automatic promotion', () => {
  const f = sourceFixture(), first = f.sha();
  promote(first, f.evidence);
  delete process.env.SA_ENGINE_AUTO_PROMOTE;
  const second = commit(f.source, 'second'), engine = join(process.env.SUPERAGENT_HOME!, 'engine'), marker = join(engine, 'promotions', `${second}.json`);
  let spawned = 0;
  const deps = { spawn: () => (spawned++, { pid: 424242, unref: () => {} }), inspect: () => ({ state: 'online', start: 'Mon Oct 20 00:00:00 2026' } as const) };
  expect(engineCommand(['hold', 'on'])).toMatchObject({ hold: { by: expect.any(String), at: expect.any(String) } });
  expect(engineCommand(['hold', 'on'])).toMatchObject({ hold: { by: expect.any(String), at: expect.any(String) } });
  expect(engineCommand(['hold', 'status'])).toEqual({ hold: (engineStatus() as { hold: unknown }).hold });
  expect(autoPromote(deps)).toEqual({ sha: second, promoted: false, held: true });
  expect(spawned).toBe(0); expect(existsSync(marker)).toBe(false);
  expect(engineCommand(['hold', 'off'])).toEqual({ hold: null });
  expect(engineCommand(['hold', 'off'])).toEqual({ hold: null });
  expect(autoPromote(deps)).toEqual({ sha: second, promoted: false });
  expect(spawned).toBe(0); expect(existsSync(marker)).toBe(false);
  recordVerify(second, first);
  expect(autoPromote(deps)).toEqual({ sha: second, promoted: false });
  expect(spawned).toBe(1); expect(existsSync(marker)).toBe(true);
}, testTimeout(60_000));

// prettier-ignore
test('auto promotion waits for the promotion lock before spawning', () => {
  const f = sourceFixture(), first = f.sha();
  promote(first, f.evidence);
  delete process.env.SA_ENGINE_AUTO_PROMOTE;
  const second = commit(f.source, 'second'),
    engine = join(process.env.SUPERAGENT_HOME!, 'engine'),
    marker = join(engine, 'promotions', `${second}.json`),
    held = lock(join(engine, 'engine.lock'));
  recordVerify(second, first);
  expect(held.ok).toBe(true);
  let spawned = 0;
  const deps = { spawn: () => (spawned++, { pid: 424242, unref: () => {} }), inspect: () => ({ state: 'online', start: 'Mon Oct 20 00:00:00 2026' } as const) };
  try {
    expect(autoPromote(deps)).toEqual({ sha: second, promoted: false });
    expect(spawned).toBe(0);
    expect(existsSync(marker)).toBe(false);
  } finally { if (held.ok) held.release(); }
  expect(autoPromote(deps)).toEqual({ sha: second, promoted: false });
  expect(spawned).toBe(1);
  expect(JSON.parse(readFileSync(marker, 'utf8')).status).toBe('running');
}, testTimeout(60_000));

// prettier-ignore
test('post-promotion verify handles retries, no affected tests, persistent failure, and timeout', async () => {
  const f = sourceFixture(), base = f.sha(), xml = (file = '', failed = false) => `<testsuites><testsuite${file ? ` file="${file}" tests="1" failures="${failed ? 1 : 0}"><testcase name="caller"${failed ? '><failure/></testcase>' : '/>'}</testsuite>` : ' tests="0"/>'}</testsuites>`;
  const run = (name: string, mode: 'transient' | 'persistent' | 'empty' | 'timeout') => {
    const sha = commit(f.source, name), commands: string[][] = [], timeouts: number[] = [];
    const result = runVerify(sha, base, { prepare: () => {}, cleanup: () => {}, execute: (_worktree, args, report, _log, timeout) => { commands.push(args); timeouts.push(timeout); const shard = args.find(x => x.startsWith('--shard=')); if (!shard) { writeFileSync(report, xml('tests/caller.test.ts', mode === 'persistent')); return { exit: mode === 'persistent' ? 1 : 0, duration_ms: 50 }; } const n = Number(shard.split(/[=/]/)[1]); if (mode === 'timeout' && n === 1) return { exit: 124, duration_ms: timeout }; if (mode === 'empty' || n !== 3) return { exit: 0, duration_ms: 100 }; writeFileSync(report, xml('tests/caller.test.ts', true)); return { exit: 1, duration_ms: 100 }; } });
    return { result, commands, timeouts };
  };
  const transient = run('transient', 'transient');
  expect(transient.result).toMatchObject({ status: 'passed', files: ['tests/caller.test.ts'], failed_files: [] });
  expect(transient.commands).toEqual([...Array.from({ length: POST_PROMOTION_VERIFY_SHARD_COUNT }, (_, i) => [`--changed=${base}`, `--shard=${String(i + 1)}/${String(POST_PROMOTION_VERIFY_SHARD_COUNT)}`]), ['tests/caller.test.ts']]);
  expect(transient.timeouts.slice(0, 3)).toEqual([60 * 60_000, 60 * 60_000 - 100, 60 * 60_000 - 200]);
  expect(run('persistent', 'persistent').result).toMatchObject({ status: 'failed', failed_files: ['tests/caller.test.ts'] });
  expect(run('no-tests', 'empty').result).toMatchObject({ status: 'passed', files: [], failed_files: [] });
  expect(run('timeout', 'timeout').result.status).toBe('failed');
  expect((await import('../src/cli')).parseArgs(['engine', 'verify', 'abc1234', '--base', 'def5678']).flags.base).toBe('def5678');
}, testTimeout(60_000));

// prettier-ignore
test('verify uses an independent local clone without registering a worktree', () => {
  const f = sourceFixture(), base = f.sha(), sha = commit(f.source, 'verify-clone'), before = sh('git worktree list --porcelain', f.source);
  let checkout = '', common = '', resolvedBase = '', during = '';
  const result = runVerify(sha, base, { execute: (worktree, _args, report) => { checkout = worktree; common = realpathSync(join(worktree, sh('git rev-parse --git-common-dir', worktree).trim())); resolvedBase = sh(`git rev-parse '${base}^{commit}'`, worktree).trim(); during = sh('git worktree list --porcelain', f.source); writeFileSync(report, '<testsuites><testsuite tests="0"/></testsuites>'); return { exit: 0, duration_ms: 1 }; } });
  expect(result.status, JSON.stringify(result)).toBe('passed'); expect(common).not.toBe(realpathSync(join(f.source, '.git'))); expect(resolvedBase).toBe(base);
  expect(during).toBe(before); expect(sh('git worktree list --porcelain', f.source)).toBe(before); expect(existsSync(checkout)).toBe(false);
}, testTimeout(60_000));

// prettier-ignore
test('P19 invariant: only verified regressions create deduped handoffs', () => {
  const f = sourceFixture(), promotions = join(process.env.SUPERAGENT_HOME!, 'engine/promotions'); mkdirSync(promotions, { recursive: true });
  const record = (sha: string, failed_files: string[], error?: string) => ({ sha, base: 'base', status: 'failed', files: failed_files, failed_files, log: `/${sha}.log`, at: sha, error, retries: error ? 1 : undefined });
  for (const item of [record('one', ['a.test.ts', 'b.test.ts', 'a.test.ts']), record('two', ['b.test.ts', 'a.test.ts']), record('three', ['a.test.ts', 'c.test.ts']), record('infra', [], 'git clone failed')]) writeFileSync(join(promotions, `${item.sha}.verify.json`), JSON.stringify(item));
  autoVerify(join(f.root, 'current'));
  const messages = coord().messages().filter(message => !message.type);
  expect(messages).toHaveLength(2); expect(messages.find(message => message.evidence.includes('one'))?.evidence).toEqual(expect.arrayContaining(['one', '/one.log', 'two', '/two.log']));
  expect(new Set(messages.map(message => message.dedupe_key)).size).toBe(2); expect(existsSync(join(process.env.SUPERAGENT_HOME!, 'ntfy/state.json'))).toBe(false);
  for (const sha of ['one', 'two', 'three', 'infra']) expect(JSON.parse(readFileSync(join(promotions, `${sha}.verify.json`), 'utf8')).reported).toBe(true);
  expect(JSON.parse(readFileSync(join(promotions, 'infra.verify.json'), 'utf8')).failure_kind).toBe('infrastructure');
});

// prettier-ignore
test('verify shards include tests and scripts and exclude Orca host tests', () => {
  const root = tmp(), wetamp = join(root, 'wetamp'), report = join(root, 'junit.xml');
  for (const dir of ['tests', 'scripts', 'plugins/fixture'])
    mkdirSync(join(wetamp, dir), { recursive: true });
  writeFileSync(join(wetamp, 'scripts/heavy-slot.sh'), readFileSync(join(import.meta.dir, '../scripts/heavy-slot.sh')));
  for (const dir of ['tests', 'scripts'])
    writeFileSync(join(wetamp, dir, `${dir}.test.ts`), `import { test } from 'bun:test'; test('${dir} fixture', () => {});`);
  writeFileSync(join(wetamp, 'plugins/fixture/worker.test.mjs'), "import 'orca/testing';");
  process.env.SA_HEAVY_LOCK_FILE = join(root, 'heavy.lock');
  expect(executeVerifyTests(root, ['--shard=1/1'], report, join(root, 'verify.log'), 10_000).exit).toBe(0);
  const junit = readFileSync(report, 'utf8');
  expect(junit).toContain('tests fixture');
  expect(junit).toContain('scripts fixture');
}, testTimeout(60_000));

// prettier-ignore
test('verify executor uses heavy slot and kills a timed-out test process', () => {
  const root = tmp(), wetamp = join(root, 'wetamp'), scripts = join(wetamp, 'scripts'), report = join(root, 'junit.xml'), log = join(root, 'verify.log');
  mkdirSync(scripts, { recursive: true }); writeFileSync(join(scripts, 'heavy-slot.sh'), readFileSync(join(import.meta.dir, '../scripts/heavy-slot.sh')));
  process.env.SA_HEAVY_LOCK_FILE = join(root, 'heavy.lock'); process.env.SA_HEAVY_LOCK_HELD = ''; process.env.SA_ENGINE_ACCEPTANCE_KILL_GRACE_MS = '50';
  writeFileSync(join(wetamp, 'fixture.test.ts'), `import { test, expect } from 'bun:test'; test('ok', () => { expect(process.env.SA_HEAVY_LOCK_HELD).toBeUndefined(); expect(process.env.SA_HEAVY_CLASS).toBeUndefined(); expect(process.env.SA_HEAVY_READY_FILE).toBeUndefined(); expect(process.env.SA_ENGINE_TIMED_READY_FILE).toBeUndefined(); });`);
  expect(executeVerifyTests(root, ['fixture.test.ts'], report, log, 10_000).exit).toBe(0); expect(existsSync(report)).toBe(true);
  writeFileSync(join(wetamp, 'fixture.test.ts'), `import { expect, test } from 'bun:test'; test('hang', async () => { expect(process.env.SA_HEAVY_LOCK_HELD).toBeUndefined(); await Bun.sleep(30_000); });`);
  expect(executeVerifyTests(root, ['fixture.test.ts'], report, log, 100).exit).toBe(124);
}, testTimeout(60_000));

// prettier-ignore
test('candidate verify uses the nearest graph ancestor and failures preserve current', () => {
  const f = sourceFixture(), first = f.sha(); promote(first, f.evidence);
  delete process.env.SA_ENGINE_AUTO_PROMOTE;
  const promotions = join(process.env.SUPERAGENT_HOME!, 'engine/promotions'), second = commit(f.source, 'verify-second');
  let spawned = 0, detached = 0, state: 'online' | 'offline' = 'online'; const handoffs: string[] = [];
  const dependencies = { spawn: () => (spawned++, { pid: 424242, unref: () => detached++ }), inspect: () => state === 'online' ? ({ state, start: 'start' } as const) : ({ state } as const), handoff: (_record: unknown, title: string) => handoffs.push(title) };
  expect(autoVerify(currentEngineSnapshot(), dependencies)).toEqual({ sha: second, base: first, started: true });
  recordVerify(second, first, 'passed', [], '2099-01-01T00:00:00.000Z'); promote(second, undefined, { probe: successfulProbe });
  const third = commit(f.source, 'verify-third'); recordVerify(third, second, 'passed', [], '2000-01-01T00:00:00.000Z');
  const fourth = commit(f.source, 'verify-fourth');
  expect(autoVerify(currentEngineSnapshot(), dependencies)).toEqual({ sha: fourth, base: third, started: true });
  recordVerify(fourth, third, 'failed', ['regression.test.ts']);
  expect(autoPromote({ spawn: () => (spawned++, { pid: 1, unref() {} }) })).toEqual({ sha: fourth, promoted: false });
  expect(currentEngineSnapshot()).toEndWith(second);
  expect(autoVerify(currentEngineSnapshot(), dependencies)).toEqual({ sha: fourth, started: false });
  expect(handoffs).toHaveLength(1);
  const fifth = commit(f.source, 'verify-fifth'); recordVerify(fifth, third, 'failed');
  expect(autoVerify(currentEngineSnapshot(), dependencies)).toEqual({ sha: fifth, base: third, started: true });
  expect(JSON.parse(readFileSync(join(promotions, `${fifth}.verify.json`), 'utf8'))).toMatchObject({ status: 'running', retries: 1 });
  recordVerify(fifth, third, 'failed'); writeFileSync(join(promotions, `${fifth}.verify.json`), JSON.stringify({ ...JSON.parse(readFileSync(join(promotions, `${fifth}.verify.json`), 'utf8')), retries: 1 }));
  expect(autoVerify(currentEngineSnapshot(), dependencies)).toEqual({ sha: fifth, started: false });
  expect(currentEngineSnapshot()).toEndWith(second);
  expect(engineStatus()).toMatchObject({ verify: { sha: fifth, status: 'failed', failure_kind: 'infrastructure', retries: 1 } });
  expect({ spawned, detached, handoffs: handoffs.length }).toEqual({ spawned: 3, detached: 3, handoffs: 1 });
}, testTimeout(180_000));

// prettier-ignore
test('semver release branch syncs on minor promotion and pins targetRef across probe switches', () => {
  const f = sourceFixture(), deps = { probe: successfulProbe, followConsole: () => {} }, sa = process.env.SUPERAGENT_HOME!;
  sh('git checkout -q -B 2.4.0 && git branch -D 1.0.0', f.source);
  const first = f.sha(); sh(`git tag -a superagent-v2.4.0 -m baseline '${first}'`, f.source);
  expect(promote(first, f.evidence, deps).version).toBe('2.4.0');
  const second = commit(f.source, 'minor-feature'), gen_dir = join(sa, 'gen', 'minor-run');
  mkdirSync(gen_dir, { recursive: true }); mkdirSync(join(sa, 'runs'), { recursive: true });
  writeFileSync(join(gen_dir, 'plan.json'), '{"version_bump":"minor"}');
  writeFileSync(join(sa, 'runs', 'minor-run.json'), JSON.stringify({ run_id: 'minor-run', archon_run_id: 'minor-run', gen_dir, repo: f.source, branch: '2.4.0', workflow: 'test', delivery_result: { status: 'integrated', integrated: second, target_tip: first } }));
  recordVerify(second, first);
  const minorPromo = promote(second, undefined, deps);
  expect([minorPromo.version, minorPromo.version_error]).toEqual(['2.5.0', undefined]);
  expect({ tag: sh('git rev-parse superagent-v2.5.0^{commit}', f.source).trim(), branch: sh('git rev-parse refs/heads/2.5.0', f.source).trim(), head: sh('git symbolic-ref --short HEAD', f.source).trim(), old: sh('git rev-parse refs/heads/2.4.0', f.source).trim() }).toEqual({ tag: second, branch: second, head: '2.5.0', old: second });
  const third = commit(f.source, 'pin-target'); recordVerify(third, second);
  const switched = promote(third, undefined, { ...deps, probe: () => (sh(`git switch -qc 9.0.0 '${first}'`, f.source), commit(f.source, 'other-line'), successfulProbe()) });
  expect([switched.version, switched.version_error, sh('git rev-parse refs/heads/2.5.1', f.source).trim(), sh('git symbolic-ref --short HEAD', f.source).trim()]).toEqual(['2.5.1', undefined, third, '9.0.0']);
  sh('git switch -q 2.5.1', f.source); const fourth = commit(f.source, 'rewrite-pinned'); recordVerify(fourth, third);
  expect(() => promote(fourth, undefined, { ...deps, probe: () => (sh(`git switch -qc 9.0.1 '${fourth}'`, f.source), sh(`git branch -f 2.5.1 '${first}'`, f.source), successfulProbe()) })).toThrow('2.5.1 was rewritten during acceptance');
}, testTimeout(180_000));

// prettier-ignore
test('release branch sync preserves dirty primary and records version_error on divergence or worktree lock', () => {
  const f = sourceFixture(), first = f.sha(), deps = { probe: successfulProbe, followConsole: () => {} };
  promote(first, f.evidence, deps);
  const second = commit(f.source, 'dirty-ff'); recordVerify(second, first);
  sh(`git branch 1.0.1 '${first}'`, f.source); writeFileSync(join(f.source, 'dirty.txt'), 'wip');
  const dirtyPromo = promote(second, undefined, deps);
  expect([dirtyPromo.version, dirtyPromo.version_error, sh('git rev-parse refs/heads/1.0.1', f.source).trim(), sh('git symbolic-ref --short HEAD', f.source).trim(), readFileSync(join(f.source, 'dirty.txt'), 'utf8')]).toEqual(['1.0.1', undefined, second, '1.0.0', 'wip']);
  rmSync(join(f.source, 'dirty.txt'));
  const third = commit(f.source, 'divergent-target'); recordVerify(third, second);
  sh(`git branch 1.0.2 $(printf side | git commit-tree '${first}^{tree}' -p '${first}')`, f.source);
  const oldDiv = sh('git rev-parse refs/heads/1.0.2', f.source).trim(), divPromo = promote(third, undefined, deps);
  expect(divPromo).toMatchObject({ version: '1.0.2', version_error: expect.stringContaining('diverged') });
  expect(sh('git rev-parse refs/heads/1.0.2', f.source).trim()).toBe(oldDiv);
  expect(engineStatus()).toMatchObject({ version: '1.0.2', version_error: divPromo.version_error });
  const fourth = commit(f.source, 'wt-target'), extraWt = join(f.root, 'wt-103'); recordVerify(fourth, third);
  sh(`git worktree add -q -b 1.0.3 '${extraWt}' '${third}'`, f.source);
  expect(promote(fourth, undefined, deps)).toMatchObject({ version: '1.0.3', version_error: expect.stringContaining('worktree') });
  expect(sh('git rev-parse refs/heads/1.0.3', f.source).trim()).toBe(third);
}, testTimeout(180_000));

// prettier-ignore
test('promote reuses acceptance receipt CAS with zero rerun and misses on script or source tamper', () => {
  const f = sourceFixture(), trace = join(f.root, 'acc-runs.log'), deps = { probe: successfulProbe, followConsole: () => {} };
  mkdirSync(join(f.source, 'wetamp/src'), { recursive: true });
  mkdirSync(join(f.source, 'wetamp/tests/scenarios'), { recursive: true });
  writeFileSync(join(f.source, 'wetamp/package.json'), `${JSON.stringify({ name: 'wetamp', private: true, scripts: { 'type-check': 'true' } })}\n`);
  writeFileSync(join(f.source, 'wetamp/src/mod.ts'), 'export const v = 1;\n');
  writeFileSync(join(f.source, 'wetamp/tests/scenarios/scenario-core.test.ts'), "import { expect, test } from 'bun:test'; import { v } from '../../src/mod'; test('core', () => { expect(v).toBeGreaterThan(0); });\n");
  writeFileSync(join(f.source, 'wetamp/scripts/engine-acceptance.sh'), `#!/usr/bin/env bash\necho run >> '${trace}'\n`);
  chmodSync(join(f.source, 'wetamp/scripts/engine-acceptance.sh'), 0o755);
  sh('git add wetamp && git commit -qm setup-cas', f.source);
  const first = f.sha();
  promote(first, f.evidence, deps);
  writeFileSync(join(f.source, 'wetamp/src/mod.ts'), 'export const v = 2;\n');
  sh('git add wetamp/src/mod.ts && git commit -qm mod2', f.source);
  const second = f.sha();
  expect(runVerify(second, first).status).toBe('passed');
  const promoted = promote(second, undefined, deps);
  expect(promoted.results[0]).toMatchObject({ command: 'wetamp/scripts/engine-acceptance.sh', exit: 0, duration_ms: 0 });
  expect(existsSync(trace)).toBe(false);
  writeFileSync(join(f.source, 'wetamp/scripts/engine-acceptance.sh'), `#!/usr/bin/env bash\necho tampered >> '${trace}'\nexit 7\n`);
  sh('git add wetamp/scripts/engine-acceptance.sh && git commit -qm tamper-script', f.source);
  const third = f.sha();
  expect(runVerify(third, second).status).toBe('passed');
  expect(() => promote(third, undefined, deps)).toThrow('engine acceptance failed');
  expect(readFileSync(trace, 'utf8')).toContain('tampered');
  writeFileSync(join(f.source, 'wetamp/scripts/engine-acceptance.sh'), `#!/usr/bin/env bash\necho ok >> '${trace}'\n`);
  sh('git add wetamp/scripts/engine-acceptance.sh && git commit -qm restore-script', f.source);
  const fourth = f.sha();
  recordVerify(fourth, third);
  expect(promote(fourth, undefined, deps).sha).toBe(fourth);
  rmSync(trace, { force: true });
  writeFileSync(join(f.source, 'wetamp/src/mod.ts'), 'export const v = 3;\n');
  sh('git add wetamp/src/mod.ts && git commit -qm mod3', f.source);
  const fifth = f.sha();
  recordVerify(fifth, fourth);
  expect(promote(fifth, undefined, deps).sha).toBe(fifth);
  expect(readFileSync(trace, 'utf8').trim()).toBe('ok');
}, testTimeout(180_000));

// prettier-ignore
test('autoPromote defers on active primary-checkout runs and resumes once completed', () => {
  const f = sourceFixture(), first = f.sha(), sa = process.env.SUPERAGENT_HOME!, archonDir = process.env.ARCHON_HOME!;
  promote(first, f.evidence);
  delete process.env.SA_ENGINE_AUTO_PROMOTE;
  const second = commit(f.source, 'second'), marker = join(sa, 'engine/promotions', `${second}.json`);
  recordVerify(second, first);
  mkdirSync(join(sa, 'runs'), { recursive: true });
  mkdirSync(archonDir, { recursive: true });
  const link = join(f.root, 'source-link');
  symlinkSync(f.source, link);
  const db = new Database(join(archonDir, 'archon.db'));
  db.run('create table remote_agent_workflow_runs (id text, status text)');
  db.run("insert into remote_agent_workflow_runs values ('archon-primary', 'running')");
  writeFileSync(join(sa, 'runs', 'primary.json'), JSON.stringify({ run_id: 'primary', archon_run_id: 'archon-primary', repo: join(f.root, 'other'), delivery: { checkout: link } }));
  let spawned = 0;
  const deps = { spawn: () => (spawned++, { pid: 424242, unref: () => {} }), inspect: () => ({ state: 'online', start: 'Mon Oct 20 00:00:00 2026' } as const) };
  try {
    for (const status of ['running', 'pending', 'paused']) {
      db.run('update remote_agent_workflow_runs set status = ? where id = ?', [status, 'archon-primary']);
      expect(autoPromote(deps)).toEqual({ sha: second, promoted: false, deferred: 'active_runs' });
      expect(spawned).toBe(0);
      expect(existsSync(marker)).toBe(false);
    }
    db.run("update remote_agent_workflow_runs set status = 'completed' where id = 'archon-primary'");
    expect(autoPromote(deps)).toEqual({ sha: second, promoted: false });
    expect(spawned).toBe(1);
    expect(JSON.parse(readFileSync(marker, 'utf8')).status).toBe('running');
  } finally { db.close(); }
}, testTimeout(60_000));

// prettier-ignore
test('autoPromote ignores active runs in other repos, rejected runs, and unknown states', () => {
  const f = sourceFixture(), first = f.sha(), sa = process.env.SUPERAGENT_HOME!, archonDir = process.env.ARCHON_HOME!;
  promote(first, f.evidence);
  delete process.env.SA_ENGINE_AUTO_PROMOTE;
  const second = commit(f.source, 'second'), marker = join(sa, 'engine/promotions', `${second}.json`);
  recordVerify(second, first);
  mkdirSync(join(sa, 'runs'), { recursive: true });
  mkdirSync(archonDir, { recursive: true });
  const otherRepo = join(f.root, 'other-repo');
  mkdirSync(otherRepo, { recursive: true });
  const db = new Database(join(archonDir, 'archon.db'));
  db.run('create table remote_agent_workflow_runs (id text, status text)');
  db.run("insert into remote_agent_workflow_runs values ('archon-other', 'running'), ('archon-rej', 'running')");
  writeFileSync(join(sa, 'runs', 'other.json'), JSON.stringify({ run_id: 'other', archon_run_id: 'archon-other', repo: otherRepo }));
  writeFileSync(join(sa, 'runs', 'rej.json'), JSON.stringify({ run_id: 'rej', archon_run_id: 'archon-rej', repo: f.source, rejected: 'archon-rej' }));
  writeFileSync(join(sa, 'runs', 'missing.json'), JSON.stringify({ run_id: 'missing', archon_run_id: 'archon-missing', repo: f.source }));
  let spawned = 0;
  const deps = { spawn: () => (spawned++, { pid: 424242, unref: () => {} }), inspect: () => ({ state: 'online', start: 'Mon Oct 20 00:00:00 2026' } as const) };
  try {
    expect(autoPromote(deps)).toEqual({ sha: second, promoted: false });
    expect(spawned).toBe(1);
    expect(JSON.parse(readFileSync(marker, 'utf8')).status).toBe('running');
  } finally { db.close(); }
}, testTimeout(60_000));

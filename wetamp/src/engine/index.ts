import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { executionAdmissionLock } from '@archon/workflows/execution-lifecycle';
import { archonRunIds, getRun, lastJson, lock, runProjections, runStatuses } from '../archon';
import { WETAMP, home, writeAtomic } from '../config';
import { inspectProcess } from '../launcher';
import { isVersionBump, scratch as scratchPaths, type VersionBump } from '../plan';
import { runProbe, type ProbeEvidence } from '../probe';
import { printLaunchd, type LaunchctlRunner } from '../launchd';
import { caller, coord, repoScope } from '../coord';
import { confined } from '../board/workflow';
import { canonicalRepo } from '../debt';
import { deliveryProjection, readPublishReceipt } from '../land';
import { artifactsOf, loadLedger, readJson } from '../ledger';
import {
  buildTestDependencyGraph,
  filterUncachedTests,
  loadTestTimings,
  lookupAcceptanceReceiptCas,
  lookupCommandCas,
  lookupTestFileCas,
  parseJunitTimingsXml,
  planLptTestBatches,
  recordAcceptanceReceiptCas,
  recordCommandCas,
  recordTestFileCas,
  resolveGlobalTestCasDir,
  resolveTestTimingsPath,
  updateTestTimingsFromJunit,
  type TestDependencyGraph,
} from '../test-graph';

export const ENGINE_PROTOCOL_VERSION = 1;
export const POST_PROMOTION_VERIFY_SHARD_COUNT = 24;
export const VERIFY_SHARD_CONCURRENCY = 3;
export const ENGINE_ACTION_USAGE =
  'promote <sha> [--bootstrap-evidence <path>] | verify <sha> --base <base-sha> | probe [G1|G2] | rollback | status [--all] | continuation <run> | hold <on|off|status> | adopt <run> <sha>';

export interface EngineReceipt {
  sha: string;
  protocol_version: number;
  acceptance_hash: string;
  results: { command: string; exit: number; duration_ms?: number; run_id?: string }[];
  at: string;
  bootstrap_evidence?: string;
  version?: string;
  version_error?: string;
}
// prettier-ignore
export interface EngineVerifyRecord { sha: string; base: string; status: 'running' | 'passed' | 'failed' | 'superseded'; files: string[]; failed_files: string[]; log: string; at: string; attempt?: string; checkout?: string; pid?: number; pid_start?: string; ppid?: number; pgid?: number; pgid_start?: string; host?: string; token?: string; signal?: NodeJS.Signals; error?: string; failure_kind?: 'infrastructure' | 'regression'; reported?: boolean; retries?: number; }

const root = (): string => join(home().sa, 'engine');
const receiptsDir = (): string => join(root(), 'receipts');
const currentLink = (): string => join(root(), 'current');
const promotionDir = (): string => join(root(), 'promotions');
const holdPath = (): string => join(root(), 'hold.json');
interface EngineHold {
  by: string;
  at: string;
}
const engineHold = (): EngineHold | null => {
  if (!existsSync(holdPath())) return null;
  try {
    const value = JSON.parse(readFileSync(holdPath(), 'utf8')) as EngineHold;
    if (typeof value.by === 'string' && typeof value.at === 'string') return value;
  } catch {
    // A damaged marker must keep automatic promotion paused.
  }
  return { by: 'unknown', at: 'unknown' };
};
const sourceRoot = (): string =>
  resolve(
    process.env.SA_ENGINE_SOURCE !== undefined && process.env.SA_ENGINE_SOURCE !== ''
      ? process.env.SA_ENGINE_SOURCE
      : join(WETAMP, '..')
  );
export const runningEngineSnapshot = (): string => {
  const path = resolve(WETAMP, '..');
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

function currentEngineSnapshotAt(sa: string): string | undefined {
  try {
    return realpathSync(join(sa, 'engine', 'current'));
  } catch {
    return undefined;
  }
}

export function currentEngineSnapshot(): string | undefined {
  return currentEngineSnapshotAt(home().sa);
}

export type EngineSnapshotIdentity = 'current' | 'served' | 'candidate';

export function runEngineSnapshot(): { path: string; identity: EngineSnapshotIdentity } {
  const current = currentEngineSnapshot();
  const running = runningEngineSnapshot();
  const served = receipt(basename(running)) !== undefined;
  return {
    path: current && current === running ? current : running,
    identity: current === running ? 'current' : served ? 'served' : 'candidate',
  };
}

const git = (args: string[], cwd = sourceRoot()): string => {
  const p = Bun.spawnSync(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString().trim()}`);
  return p.stdout.toString().trim();
};
const canonicalSha = (value: string): string => git(['rev-parse', '--verify', `${value}^{commit}`]);
const primaryCheckout = (): string =>
  git(['worktree', 'list', '--porcelain', '-z']).split('\0', 1)[0].slice('worktree '.length);
const VERSION_REF = /^refs\/heads\/(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const headRef = (cwd: string): string | undefined => {
  const p = Bun.spawnSync(['git', '-C', cwd, 'symbolic-ref', '-q', 'HEAD'], {
    stdout: 'pipe',
    stderr: 'ignore',
  });
  return p.exitCode === 0 ? p.stdout.toString().trim() : undefined;
};
const releaseRef = (): string => {
  try {
    const head = headRef(primaryCheckout());
    if (head && VERSION_REF.test(head)) return head;
  } catch {
    // 主检出不可用时回退到本地语义版本分支
  }
  return (
    git(['for-each-ref', '--format=%(refname)', '--sort=-version:refname', 'refs/heads/'])
      .split('\n')
      .find(ref => VERSION_REF.test(ref)) ?? 'refs/heads/1.0.0'
  );
};
const releaseHead = (ref = releaseRef()): string =>
  git(['rev-parse', '--verify', `${ref}^{commit}`]);

const VERSION_PREFIX = 'superagent-v';
const BUMP_ORDER = { patch: 0, minor: 1, major: 2 } satisfies Record<VersionBump, number>;

function highestVersionTag(filter: '--merged' | '--points-at', sha: string): string | undefined {
  return git(['tag', '--list', filter, sha, '--sort=-version:refname', `${VERSION_PREFIX}*`])
    .split('\n')
    .find(tag => /^superagent-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag));
}

function versionRuns(sha: string, previousTag?: string): { bump: VersionBump; runs: string[] } {
  const repo = canonicalRepo(sourceRoot());
  const ledgers = ledgerPaths().flatMap(path => {
    try {
      const ledger = loadLedger(basename(path, '.json'));
      return canonicalRepo(ledger.repo) === repo ? [ledger] : [];
    } catch {
      return [];
    }
  });
  let bump: VersionBump = 'patch';
  const runs: string[] = [];
  if (ledgers.length === 0) return { bump, runs };
  const range = new Set(
    git(['rev-list', previousTag ? `refs/tags/${previousTag}..${sha}` : sha]).split('\n')
  );
  const projections = runProjections(ledgers.flatMap(archonRunIds));
  for (const ledger of ledgers) {
    const integrated = deliveryProjection(ledger);
    const published = archonRunIds(ledger).some(id => {
      try {
        const run = projections ? projections.get(id) : getRun(id, ledger.repo);
        const artifacts = run?.output_root && confined(ledger, artifactsOf(run));
        return (
          !!artifacts &&
          readdirSync(artifacts).some(file => {
            if (!/^publish-.+\.json$/.test(file)) return false;
            const receipt = readPublishReceipt(ledger, artifacts, file);
            return (
              !!receipt &&
              receipt.integrated !== receipt.target_tip &&
              range.has(receipt.integrated)
            );
          })
        );
      } catch {
        return false; // Missing or retired artifacts supply no publication evidence.
      }
    });
    if (
      !published &&
      (!integrated ||
        integrated.integrated === integrated.target_tip ||
        !range.has(integrated.integrated))
    )
      continue;
    runs.push(ledger.run_id);
    try {
      const path = confined(ledger, join(ledger.gen_dir, 'plan.json'));
      const version = path && (readJson(path) as { version_bump?: unknown } | null)?.version_bump;
      if (isVersionBump(version) && BUMP_ORDER[version] > BUMP_ORDER[bump]) bump = version;
    } catch {
      // Retained delivery receipts without a readable frozen plan contribute the default patch.
    }
  }
  return { bump, runs: runs.sort() };
}

function tagPromotion(sha: string): string {
  const existing = highestVersionTag('--points-at', sha);
  if (existing) return existing.slice(VERSION_PREFIX.length);
  const previous = highestVersionTag('--merged', sha);
  const { bump, runs } = versionRuns(sha, previous);
  let version = '1.0.0';
  if (previous) {
    const [major, minor, patch] = previous.slice(VERSION_PREFIX.length).split('.').map(BigInt);
    version = {
      major: [major + 1n, 0n, 0n],
      minor: [major, minor + 1n, 0n],
      patch: [major, minor, patch + 1n],
    }[bump].join('.');
  }
  git([
    'tag',
    '--no-sign',
    '-a',
    VERSION_PREFIX + version,
    sha,
    '-m',
    `superagent ${version}\nbump: ${bump}\nruns: ${runs.join(', ') || '(none)'}`,
  ]);
  return version;
}

function syncReleaseBranch(sha: string, version: string): void {
  const newRef = `refs/heads/${version}`;
  const worktrees = git(['worktree', 'list', '--porcelain', '-z']).split('\0\0').filter(Boolean);
  const primary = worktrees[0].split('\0', 1)[0].slice('worktree '.length);
  if (worktrees.slice(1).some(entry => entry.split('\0').includes(`branch ${newRef}`)))
    throw new Error(`engine promote: branch ${version} is checked out in another worktree`);
  const oldRef = Bun.spawnSync(
    ['git', '-C', sourceRoot(), 'show-ref', '--verify', '--hash', newRef],
    { stdout: 'pipe', stderr: 'ignore' }
  );
  const oldSha = oldRef.exitCode === 0 ? oldRef.stdout.toString().trim() : undefined;
  if (oldSha) {
    if (oldSha !== sha && !isAncestor(oldSha, sha))
      throw new Error(`engine promote: branch ${version} has diverged from ${sha}`);
    if (oldSha !== sha && headRef(primary) !== newRef) git(['update-ref', newRef, sha, oldSha]);
  } else {
    git(['update-ref', newRef, sha, '']);
  }
  const primaryRef = headRef(primary);
  if (!primaryRef || !VERSION_REF.test(primaryRef)) return;
  if (git(['status', '--porcelain'], primary) !== '') return;
  const primaryHead = git(['rev-parse', '--verify', 'HEAD'], primary);
  if (primaryHead !== sha && !isAncestor(primaryHead, sha)) return;
  if (primaryRef !== newRef) git(['switch', '-q', version], primary);
  else if (primaryHead !== sha) git(['merge', '--ff-only', sha], primary);
}

const receiptPath = (sha: string): string => join(receiptsDir(), `${sha}.json`);
const receipt = (sha: string): EngineReceipt | undefined => {
  try {
    return JSON.parse(readFileSync(receiptPath(sha), 'utf8')) as EngineReceipt;
  } catch {
    return undefined;
  }
};
const receipts = (): EngineReceipt[] =>
  (existsSync(receiptsDir()) ? readdirSync(receiptsDir()).filter(x => x.endsWith('.json')) : [])
    .flatMap(file => {
      try {
        return [JSON.parse(readFileSync(join(receiptsDir(), file), 'utf8')) as EngineReceipt];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.at.localeCompare(b.at));

interface EngineLedger {
  run_id: string;
  archon_run_id: string;
  repo: string;
  delivery?: { checkout?: string; branch?: string };
  engine_snapshot?: string;
  engine_snapshot_identity?: EngineSnapshotIdentity;
  rejected?: string;
  engine_adoptions?: { at: string; from: string | null; to: string }[];
}

const ledgerPaths = (): string[] => {
  const runs = join(home().sa, 'runs');
  return (existsSync(runs) ? readdirSync(runs).filter(x => x.endsWith('.json')) : []).map(file =>
    join(runs, file)
  );
};

const readEngineLedger = (path: string): EngineLedger => {
  const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<EngineLedger>;
  if (typeof value.run_id !== 'string' || typeof value.archon_run_id !== 'string')
    throw new Error('ledger missing run identity');
  return value as EngineLedger;
};

const runLedgers = (): EngineLedger[] => {
  return ledgerPaths().flatMap(path => {
    try {
      return [readEngineLedger(path)];
    } catch {
      return [];
    }
  });
};

export function bootstrapEngineSnapshot(): string | undefined {
  const first = receipts().at(0);
  if (first === undefined) return undefined;
  const snapshot = join(root(), first.sha);
  return existsSync(snapshot) ? realpathSync(snapshot) : undefined;
}

export const fixedEngineSnapshot = (ledger: { engine_snapshot?: string }): string | undefined =>
  ledger.engine_snapshot ?? bootstrapEngineSnapshot();

export const engineSnapshotUsable = (snapshot: string | undefined): snapshot is string =>
  !!snapshot &&
  existsSync(join(snapshot, 'wetamp', 'bin', 'archon')) &&
  existsSync(join(snapshot, 'wetamp', 'src', 'cli.ts'));

const canonicalSnapshot = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

export const staleEngineSnapshot = (ledger: { engine_snapshot?: string }): boolean => {
  const pinned = fixedEngineSnapshot(ledger);
  return (
    pinned !== undefined && canonicalSnapshot(pinned) !== canonicalSnapshot(runningEngineSnapshot())
  );
};

const rejected = (): string[] => {
  try {
    const value = JSON.parse(readFileSync(join(root(), 'rejected.json'), 'utf8')) as unknown;
    return Array.isArray(value) && value.every(x => typeof x === 'string') ? value : [];
  } catch {
    return [];
  }
};
const isRejected = (sha: string): boolean =>
  rejected().some(value => {
    try {
      return canonicalSha(value) === sha;
    } catch {
      return value === sha;
    }
  });

const shaOfSnapshot = (path: string): string => basename(path);
const isAncestor = (older: string, newer: string): boolean =>
  Bun.spawnSync(['git', '-C', sourceRoot(), 'merge-base', '--is-ancestor', older, newer], {
    stdout: 'ignore',
    stderr: 'ignore',
  }).exitCode === 0;

const switchCurrent = (snapshot: string): void => {
  const temporary = join(root(), `.current.${String(process.pid)}.${crypto.randomUUID()}`);
  symlinkSync(snapshot, temporary);
  renameSync(temporary, currentLink());
};

const makeReadonly = (path: string): void => {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) makeReadonly(child);
    if (!entry.isSymbolicLink())
      chmodSync(child, entry.isDirectory() ? 0o555 : lstatSync(child).mode & 0o111 ? 0o555 : 0o444);
  }
  chmodSync(path, 0o555);
};

export const makeWritable = (path: string): void => {
  chmodSync(path, lstatSync(path).mode | 0o200);
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) makeWritable(child);
    else if (!entry.isSymbolicLink()) chmodSync(child, lstatSync(child).mode | 0o200);
  }
};

const snapshotReferenced = (snapshot: string): boolean =>
  ledgerPaths().some(path => {
    try {
      const value = readEngineLedger(path);
      if (!value.engine_snapshot) return false;
      try {
        return realpathSync(value.engine_snapshot) === realpathSync(snapshot);
      } catch {
        return resolve(value.engine_snapshot) === resolve(snapshot);
      }
    } catch {
      return true;
    }
  });

function prepareSnapshot(sha: string, retryingFailedCandidate: boolean): string {
  const snapshot = join(root(), sha);
  if (existsSync(snapshot)) {
    const current = currentEngineSnapshot();
    if (
      !retryingFailedCandidate ||
      (current && realpathSync(snapshot) === current) ||
      existsSync(receiptPath(sha)) ||
      snapshotReferenced(snapshot)
    )
      throw new Error('engine promote: snapshot_in_service');
    makeWritable(snapshot);
    return snapshot;
  }
  mkdirSync(root(), { recursive: true });
  git(['worktree', 'add', '--detach', snapshot, sha]);
  installCheckoutDependencies(snapshot);
  return snapshot;
}

export function removeTreeForce(target: string): void {
  const opts = { recursive: true, force: true, maxRetries: 3, retryDelay: 10 };
  try {
    rmSync(target, opts);
    if (!existsSync(target)) return;
  } catch {
    // Retry after restoring owner write permissions on read-only cloned subtrees.
  }
  if (existsSync(target)) {
    Bun.spawnSync(['/bin/chmod', '-R', 'u+w', target], { stdout: 'ignore', stderr: 'ignore' });
    rmSync(target, opts);
  }
}

const DEPENDENCY_MANIFEST_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'overrides',
  'trustedDependencies',
  'workspaces',
] as const;

export function dependencyManifestFingerprint(dir: string): string {
  const packageDirs = existsSync(join(dir, 'packages'))
    ? readdirSync(join(dir, 'packages'), { withFileTypes: true })
        .filter(e => e.isDirectory())
        .map(e => `packages/${e.name}`)
    : [];
  const paths = ['', 'wetamp', ...packageDirs]
    .flatMap(prefix => [
      `${prefix ? `${prefix}/` : ''}package.json`,
      `${prefix ? `${prefix}/` : ''}bun.lock`,
      `${prefix ? `${prefix}/` : ''}bun.lockb`,
    ])
    .sort();
  const hash = createHash('sha256');
  for (const rel of paths) {
    hash.update(rel).update('\0');
    const path = join(dir, rel);
    if (existsSync(path)) {
      const raw = readFileSync(path);
      if (rel === 'package.json' || rel.endsWith('/package.json')) {
        try {
          const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
          const picked: Record<string, unknown> = {};
          for (const field of DEPENDENCY_MANIFEST_FIELDS)
            if (field in parsed) picked[field] = parsed[field];
          hash.update(JSON.stringify(picked));
        } catch {
          hash.update(raw);
        }
      } else hash.update(raw);
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function cloneNodeModules(source: string, target: string): boolean {
  const sourceWetampModules = join(source, 'wetamp/node_modules');
  if (
    process.platform !== 'darwin' ||
    !existsSync(join(source, 'wetamp/package.json')) ||
    !existsSync(join(target, 'wetamp/package.json')) ||
    !existsSync(sourceWetampModules) ||
    !(
      existsSync(join(sourceWetampModules, 'typescript')) ||
      existsSync(join(sourceWetampModules, 'ajv')) ||
      existsSync(join(sourceWetampModules, '.bin/tsc'))
    ) ||
    dependencyManifestFingerprint(source) !== dependencyManifestFingerprint(target)
  )
    return false;
  const packageDirs = existsSync(join(source, 'packages'))
    ? readdirSync(join(source, 'packages'), { withFileTypes: true })
        .filter(e => e.isDirectory())
        .map(e => `packages/${e.name}`)
    : [];
  const dirs = ['', 'wetamp', ...packageDirs]
    .map(prefix => `${prefix ? `${prefix}/` : ''}node_modules`)
    .filter(rel => existsSync(join(source, rel)));
  const created: string[] = [];
  let ok = false;
  try {
    for (const rel of dirs) {
      const from = join(source, rel),
        to = join(target, rel);
      if (existsSync(to)) return false;
      mkdirSync(dirname(to), { recursive: true });
      const copied = Bun.spawnSync(['/bin/cp', '-cR', from, to], {
        stdout: 'ignore',
        stderr: 'pipe',
      });
      if (copied.exitCode !== 0) return false;
      created.push(to);
      if ((lstatSync(to).mode & 0o200) === 0) {
        const ch = Bun.spawnSync(['/bin/chmod', '-R', 'u+w', to], {
          stdout: 'ignore',
          stderr: 'pipe',
        });
        if (ch.exitCode !== 0) return false;
      }
    }
    const wetampModules = join(target, 'wetamp/node_modules');
    ok =
      existsSync(join(wetampModules, 'typescript')) ||
      existsSync(join(wetampModules, 'ajv')) ||
      existsSync(join(wetampModules, '.bin/tsc'));
    return ok;
  } finally {
    if (!ok) for (const path of created.reverse()) removeTreeForce(path);
  }
}

function installCheckoutDependencies(targetDir: string, logFd?: number, timeoutMs?: number): void {
  const candidates = [
    ...new Set([sourceRoot(), currentEngineSnapshot()].filter((p): p is string => Boolean(p))),
  ];
  if (candidates.some(reference => cloneNodeModules(reference, targetDir))) return;
  const install =
    logFd === undefined
      ? Bun.spawnSync([process.execPath, 'install', '--frozen-lockfile'], {
          cwd: targetDir,
          stdout: 'pipe',
          stderr: 'pipe',
          ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
        })
      : Bun.spawnSync([process.execPath, 'install', '--frozen-lockfile'], {
          cwd: targetDir,
          stdout: logFd,
          stderr: logFd,
          ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
        });
  if (install.exitCode !== 0)
    throw new Error(
      `bun install: ${install.stderr?.toString().trim() ?? `exit ${String(install.exitCode)}`}`
    );
}

function removeAcceptanceScratch(scratch: string): void {
  try {
    if (lstatSync(scratch).isSymbolicLink())
      throw new Error('engine acceptance scratch symlink retained');
    makeWritable(scratch);
    rmSync(scratch, { recursive: true, force: true });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}

class AcceptanceFailed extends Error {
  constructor(
    readonly evidencePath: string,
    message: string
  ) {
    super(message);
  }
}

const timedRunner = `
  const timeout = Number(process.argv[1]), grace = Number(process.env.SA_ENGINE_ACCEPTANCE_KILL_GRACE_MS ?? 2000);
  const verifyToken = process.env.SA_ENGINE_VERIFY_TOKEN || undefined;
  const lifecycle = process.env.SA_ENGINE_VERIFY_MODULE ? await import(process.env.SA_ENGINE_VERIFY_MODULE) : undefined;
  const child = Bun.spawn(process.argv.slice(2), { env: { ...process.env, SA_ENGINE_VERIFY_TOKEN: '' }, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', detached: true });
  lifecycle?.recordVerifyGroup(process.env.SA_ENGINE_VERIFY_SHA, process.env.SA_ENGINE_VERIFY_ATTEMPT, verifyToken, child.pid);
  const ready = process.env.SA_ENGINE_TIMED_READY_FILE;
  while (ready && !(await Bun.file(ready).exists())) { const early = await Promise.race([child.exited, Bun.sleep(50).then(() => null)]); if (early !== null) { lifecycle?.finishVerifyGroup(process.env.SA_ENGINE_VERIFY_SHA, process.env.SA_ENGINE_VERIFY_ATTEMPT, verifyToken, child.signalCode); process.exit(early); } }
  const result = await Promise.race([child.exited, Bun.sleep(timeout).then(() => null)]);
  if (result !== null) { lifecycle?.finishVerifyGroup(process.env.SA_ENGINE_VERIFY_SHA, process.env.SA_ENGINE_VERIFY_ATTEMPT, verifyToken, child.signalCode); process.exit(result); }
  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  const stopped = await Promise.race([child.exited, Bun.sleep(grace).then(() => null)]);
  if (stopped === null) try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  await child.exited;
  lifecycle?.finishVerifyGroup(process.env.SA_ENGINE_VERIFY_SHA, process.env.SA_ENGINE_VERIFY_ATTEMPT, verifyToken, child.signalCode ?? (stopped === null ? 'SIGKILL' : 'SIGTERM'));
  process.exit(124);
`;
// prettier-ignore
const runTimed = (command: string[], cwd: string, output: number, timeoutMs: number, env = process.env): number => Bun.spawnSync([process.execPath, '-e', timedRunner, String(timeoutMs), ...command], { cwd, env, stdout: output, stderr: output }).exitCode;

const REAL_SUPERAGENT_HOME = resolve(homedir(), '.superagent');
const isRealHomeInTest = (): boolean => {
  const sa = process.env.SUPERAGENT_HOME?.trim();
  return (
    process.env.NODE_ENV === 'test' &&
    typeof sa === 'string' &&
    sa.length > 0 &&
    resolve(sa) === REAL_SUPERAGENT_HOME
  );
};
const engineCasDir = (): string | null =>
  !process.env.SUPERAGENT_TEST_CAS_DIR?.trim() && isRealHomeInTest()
    ? null
    : resolveGlobalTestCasDir();
const engineTimingsPath = (): string | null =>
  !process.env.SUPERAGENT_TEST_TIMINGS_PATH?.trim() && isRealHomeInTest()
    ? null
    : resolveTestTimingsPath();

export function runAcceptance(
  snapshot: string,
  timeoutMs = 40 * 60_000
): EngineReceipt['results'][number] {
  const script = join(snapshot, 'wetamp', 'scripts', 'engine-acceptance.sh');
  const scratch = join(tmpdir(), `sa-engine-${crypto.randomUUID()}`);
  mkdirSync(promotionDir(), { recursive: true });
  const evidencePath = join(promotionDir(), `${basename(snapshot)}.acceptance.log`);
  const output = openSync(evidencePath, 'w');
  const started = Date.now();
  try {
    const exit = runTimed(['bash', script], join(snapshot, 'wetamp'), output, timeoutMs, {
      ...process.env,
      SA_ENGINE_PROMOTER_TOKEN: '',
      SA_SERVED_RUN: '',
      SA_HISTORICAL_RUN: '',
      SUPERAGENT_HOME: join(scratch, 'sa'),
      ARCHON_HOME: join(scratch, 'sa', 'archon'),
    });
    if (exit !== 0)
      throw new AcceptanceFailed(
        evidencePath,
        `engine acceptance failed (${String(exit)}), see ${evidencePath}: ${readFileSync(evidencePath, 'utf8').trim().slice(-500)}`
      );
  } finally {
    closeSync(output);
    removeAcceptanceScratch(scratch);
  }
  const duration_ms = Date.now() - started;
  const casDir = engineCasDir();
  if (casDir) {
    try {
      recordAcceptanceReceiptCas(buildTestDependencyGraph(snapshot), duration_ms, { casDir });
    } catch {
      // CAS 写入失败不阻断已通过的验收
    }
  }
  return {
    command: 'wetamp/scripts/engine-acceptance.sh',
    exit: 0,
    duration_ms,
  };
}

const verifyRoot = (): string => join(root(), 'verify');
const verifyLockPath = (): string => join(root(), 'verify.lock');
const verifyPath = (sha: string): string => join(promotionDir(), `${sha}.verify.json`);
const verifyAttemptsPath = (sha: string): string =>
  join(promotionDir(), `${sha}.verify.attempts.jsonl`);
// prettier-ignore
const writeVerify = (value: EngineVerifyRecord): void => { mkdirSync(promotionDir(), { recursive: true }); appendFileSync(verifyAttemptsPath(value.sha), JSON.stringify(value) + '\n'); writeAtomic(verifyPath(value.sha), JSON.stringify(value, null, 2) + '\n'); };
// prettier-ignore
export const verifyRecord = (sha: string): EngineVerifyRecord | undefined => { try { return JSON.parse(readFileSync(verifyPath(sha), 'utf8')) as EngineVerifyRecord; } catch { return; } };
// prettier-ignore
const verifyRecords = (): EngineVerifyRecord[] => (existsSync(promotionDir()) ? readdirSync(promotionDir()).filter(x => x.endsWith('.verify.json')) : []).flatMap(file => { try { return [JSON.parse(readFileSync(join(promotionDir(), file), 'utf8')) as EngineVerifyRecord]; } catch { return []; } });
// prettier-ignore
const objects = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.flatMap(objects) : value && typeof value === 'object' ? [value as Record<string, unknown>] : [];
// prettier-ignore
const junit = (path: string): { files: string[]; failed: string[]; tests: number } => { const xml = (Bun as unknown as { XML: { parse(value: string): unknown } }).XML.parse(readFileSync(path, 'utf8')) as Record<string, unknown>, root = xml.testsuites as Record<string, unknown> | undefined; if (!root) throw new Error('verify junit: missing testsuites'); const suites = objects(root.testsuite), files = suites.flatMap(s => typeof s['@file'] === 'string' ? [s['@file']] : []), failed = suites.flatMap(s => { const file = typeof s['@file'] === 'string' ? s['@file'] : undefined, cases = objects(s.testcase); return file && (Number(s['@failures'] ?? 0) > 0 || Number(s['@errors'] ?? 0) > 0 || cases.some(c => c.failure !== undefined || c.error !== undefined)) ? [file] : []; }); return { files: [...new Set(files)], failed: [...new Set(failed)], tests: suites.reduce((n, s) => n + Number(s['@tests'] ?? objects(s.testcase).length), 0) }; };
// prettier-ignore
export interface VerifyExecution { exit: number; duration_ms: number; }
// prettier-ignore
export function executeVerifyTests(worktree: string, args: string[], report: string, log: string, timeoutMs: number): VerifyExecution {
  const directories = args.some(arg => !arg.startsWith('-')) ? [] : ['tests/', 'scripts/'].filter(dir => existsSync(join(worktree, 'wetamp', dir)));
  const shardLog = `${report}.log`, tmpDir = join(tmpdir(), `sa-v-${crypto.randomUUID().slice(0, 12)}`), heavy = join(worktree, 'wetamp/scripts/heavy-slot.sh'), ready = `${report}.ready`, started = Date.now();
  mkdirSync(tmpDir, { recursive: true }); rmSync(ready, { force: true }); rmSync(shardLog, { force: true }); const output = openSync(shardLog, 'w');
  try { const exit = runTimed(['bash', '-c', '. "$1"; shift; heavy_exec env -u SA_HEAVY_LOCK_HELD "$@"', 'verify', heavy, process.execPath, 'test', '--isolate', ...args, ...directories, '--timeout', '120000', '--reporter=junit', `--reporter-outfile=${report}`], join(worktree, 'wetamp'), output, timeoutMs, { ...process.env, TMPDIR: tmpDir, SA_ENGINE_VERIFY_MODULE: import.meta.path, SA_ENGINE_PROMOTER_TOKEN: '', SA_SERVED_RUN: '', SA_HISTORICAL_RUN: '', SA_HEAVY_CLASS: 'background', SA_HEAVY_READY_FILE: ready, SA_ENGINE_TIMED_READY_FILE: ready }), acquired = existsSync(ready) ? statSync(ready).mtimeMs : started; return { exit, duration_ms: Math.max(0, Date.now() - Math.max(started, acquired)) }; } finally { closeSync(output); if (existsSync(shardLog)) appendFileSync(log, readFileSync(shardLog)); rmSync(shardLog, { force: true }); rmSync(ready, { force: true }); rmSync(tmpDir, { recursive: true, force: true }); } }
// prettier-ignore
const batchCoordinator = `
  import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
  await new Response(Bun.stdin.stream()).text();
  const cfg = JSON.parse(process.argv[1]), total = cfg.batches.length, exits = Array(total).fill(1), active = new Map(), held = process.env.SA_HEAVY_LOCK_HELD === '1';
  let next = 0, activeMs = 0, timedOut = false, last = Date.now(), onTimeout = () => {};
  const timeoutDone = new Promise(r => { onTimeout = () => r(124); });
  const timer = setInterval(() => { const now = Date.now(), dt = Math.max(0, now - last); last = now; if ((held && active.size > 0) || [...active.values()].some(i => existsSync(i.ready))) { activeMs += dt; if (activeMs >= cfg.budgetMs && !timedOut) { timedOut = true; for (const i of active.values()) try { i.p.kill('SIGTERM'); } catch {} onTimeout(); } } }, 50);
  const worker = async () => { while (!timedOut && next < total) { const idx = next++, report = cfg.reports[idx], batchLog = report + '.log', ready = report + '.ready', batchTmp = join(cfg.tmpRoot, 'b' + String(idx + 1)); mkdirSync(batchTmp, { recursive: true }); rmSync(report, { force: true }); rmSync(batchLog, { force: true }); rmSync(ready, { force: true }); const fd = openSync(batchLog, 'w'); try { const env = { ...process.env, TMPDIR: batchTmp, SA_ENGINE_VERIFY_TOKEN: '', SA_ENGINE_VERIFY_MODULE: '', SA_ENGINE_PROMOTER_TOKEN: '', SA_SERVED_RUN: '', SA_HISTORICAL_RUN: '', SA_HEAVY_CLASS: 'background', SA_HEAVY_READY_FILE: ready, SA_ENGINE_TIMED_READY_FILE: '' }; const p = Bun.spawn(['bash', '-c', '. "$1"; shift; heavy_exec env -u SA_HEAVY_LOCK_HELD "$@"', 'verify', cfg.heavy, process.execPath, 'test', '--isolate', ...cfg.batches[idx], '--timeout', '120000', '--reporter=junit', '--reporter-outfile=' + report], { cwd: cfg.cwd, env, stdin: 'ignore', stdout: fd, stderr: fd, detached: false }); active.set(idx, { p, ready }); const code = await Promise.race([p.exited, timeoutDone]); active.delete(idx); exits[idx] = timedOut ? 124 : p.signalCode ? 1 : code; } finally { closeSync(fd); if (!timedOut) { rmSync(ready, { force: true }); rmSync(batchTmp, { recursive: true, force: true }); } } } };
  await Promise.all(Array.from({ length: Math.min(cfg.concurrency, total) }, worker)); clearInterval(timer);
  writeFileSync(cfg.meta, JSON.stringify({ exits, activeMs })); process.exit(timedOut ? 124 : 0);
`;
// prettier-ignore
const batchLauncher = `
  import { writeSync } from 'node:fs';
  const token = process.env.SA_ENGINE_VERIFY_TOKEN || undefined, attempt = process.env.SA_ENGINE_VERIFY_ATTEMPT || undefined, lifecycle = process.env.SA_ENGINE_VERIFY_MODULE ? await import(process.env.SA_ENGINE_VERIFY_MODULE) : undefined;
  const child = Bun.spawn([process.execPath, '-e', process.argv[1], process.argv[2]], { env: { ...process.env, SA_ENGINE_VERIFY_TOKEN: '', SA_ENGINE_VERIFY_MODULE: '', SA_ENGINE_VERIFY_SHA: '', SA_ENGINE_VERIFY_ATTEMPT: '' }, stdin: 'pipe', stdout: 'ignore', stderr: 'inherit', detached: true });
  lifecycle?.recordVerifyGroup(process.env.SA_ENGINE_VERIFY_SHA, attempt, token, child.pid); try { child.stdin.end(); } catch {}
  writeSync(1, JSON.stringify({ pgid: child.pid, exit: await child.exited, signal: child.signalCode }));
`;
// prettier-ignore
const waitGroupDead = (pgid: number, checkGroup: (pgid: number) => boolean | 'unknown', ms: number): boolean => { for (const end = Date.now() + ms; checkGroup(pgid) !== false; ) { if (Date.now() >= end) return false; Bun.sleepSync(50); } return true; };
// prettier-ignore
export function executeVerifyBatches(worktree: string, batches: string[][], reports: string[], log: string, timeoutMs: number, meta: { sha?: string; attempt?: string; token?: string; tmpRoot: string; groupAlive?: (pgid: number) => boolean | 'unknown' }): { exits: number[]; duration_ms: number; lingering: boolean; failed: boolean } {
  if (batches.length === 0) return { exits: [], duration_ms: 0, lingering: false, failed: false };
  mkdirSync(meta.tmpRoot, { recursive: true });
  const metaFile = join(meta.tmpRoot, 'result.json'), cfg = { cwd: join(worktree, 'wetamp'), heavy: join(worktree, 'wetamp/scripts/heavy-slot.sh'), batches, reports, tmpRoot: meta.tmpRoot, meta: metaFile, budgetMs: timeoutMs, concurrency: Math.min(VERIFY_SHARD_CONCURRENCY, batches.length) }, env: Record<string, string | undefined> = { ...process.env, SA_ENGINE_VERIFY_MODULE: meta.sha ? import.meta.path : '', SA_ENGINE_VERIFY_SHA: meta.sha ?? '', SA_ENGINE_VERIFY_ATTEMPT: meta.attempt ?? '' };
  if (meta.token === undefined) delete env.SA_ENGINE_VERIFY_TOKEN; else env.SA_ENGINE_VERIFY_TOKEN = meta.token;
  const run = Bun.spawnSync([process.execPath, '-e', batchLauncher, batchCoordinator, JSON.stringify(cfg)], { cwd: cfg.cwd, env, stdout: 'pipe', stderr: 'inherit' });
  let launched: { pgid?: number; exit?: number | null; signal?: NodeJS.Signals | null } = {}; try { launched = JSON.parse(run.stdout.toString().trim()) as typeof launched; } catch { /* ignore */ }
  const pgid = launched.pgid ?? (meta.sha ? verifyRecord(meta.sha)?.pgid : undefined), checkGroup = meta.groupAlive ?? defaultGroupAlive, coordExit = launched.exit ?? (run.exitCode || 1), coordSignal = launched.signal ?? (run.signalCode as NodeJS.Signals | null) ?? null;
  let finalSignal: NodeJS.Signals | null = coordSignal, lingering = false;
  if (pgid !== undefined) {
    if (coordExit !== 0 || coordSignal !== null || checkGroup(pgid) !== false) { try { process.kill(-pgid, 'SIGTERM'); } catch { /* ignore */ } let dead = waitGroupDead(pgid, checkGroup, Number(process.env.SA_ENGINE_ACCEPTANCE_KILL_GRACE_MS ?? 2000)); if (!dead) { try { process.kill(-pgid, 'SIGKILL'); } catch { /* ignore */ } finalSignal ??= 'SIGKILL'; dead = waitGroupDead(pgid, checkGroup, 5000); } else finalSignal ??= 'SIGTERM'; lingering = !dead; }
    if (!lingering && checkGroup(pgid) === false) finishVerifyGroup(meta.sha, meta.attempt, meta.token, finalSignal); else lingering = true;
  }
  for (const report of reports) { const batchLog = `${report}.log`; if (existsSync(batchLog)) appendFileSync(log, readFileSync(batchLog)); if (!lingering) { rmSync(batchLog, { force: true }); rmSync(`${report}.ready`, { force: true }); } }
  let out: { exits?: number[]; activeMs?: number } = {}; try { if (existsSync(metaFile)) out = JSON.parse(readFileSync(metaFile, 'utf8')) as typeof out; } catch { /* ignore */ }
  if (!lingering) rmSync(meta.tmpRoot, { recursive: true, force: true });
  return { exits: Array.isArray(out.exits) && out.exits.length === reports.length ? out.exits : Array<number>(reports.length).fill(coordExit || 1), duration_ms: typeof out.activeMs === 'number' ? out.activeMs : 0, lingering, failed: coordExit !== 0 || coordSignal !== null };
}
// prettier-ignore
export interface VerifyDependencies { prepare?: (worktree: string, sha: string, log: string, timeoutMs: number) => void; execute?: typeof executeVerifyTests; cleanup?: (worktree: string) => void; inspect?: typeof inspectProcess; groupAlive?: (pgid: number) => boolean | 'unknown'; kill?: (target: number, signal: NodeJS.Signals) => void; }

const defaultGroupAlive = (pgid: number): boolean | 'unknown' => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    return 'unknown';
  }
};
const attemptState = (
  record: EngineVerifyRecord,
  inspect: typeof inspectProcess,
  groupAlive = defaultGroupAlive
): 'live' | 'dead' | 'unknown' => {
  if (!record.pid || !record.pid_start || !record.host || record.host !== hostname())
    return 'unknown';
  const parent = inspect(record.pid);
  if (parent.state === 'unknown') return 'unknown';
  if (parent.state === 'online' && parent.start === record.pid_start) return 'live';
  if (record.pgid === undefined) return 'dead';
  const leader = inspect(record.pgid);
  if (leader.state === 'unknown') return 'unknown';
  if (leader.state === 'online') return leader.start === record.pgid_start ? 'live' : 'dead';
  const group = groupAlive(record.pgid);
  return group === true ? 'live' : group === false ? 'dead' : 'unknown';
};
const lostVerify = (
  record: EngineVerifyRecord,
  status: EngineVerifyRecord['status'] = 'failed'
): EngineVerifyRecord => ({
  ...record,
  status,
  error: 'verify_process_lost',
  at: new Date().toISOString(),
});
const cleanupVerify = (record: EngineVerifyRecord, cleanup?: (worktree: string) => void): void => {
  if (record.attempt) {
    rmSync(join(tmpdir(), `sa-v-${record.attempt.slice(0, 12)}`), { recursive: true, force: true });
    if (existsSync(promotionDir()))
      for (const f of readdirSync(promotionDir()))
        if (
          f.startsWith(`${record.sha}.${record.attempt}.shard-`) ||
          f.startsWith(`${record.sha}.${record.attempt}.rerun-`)
        )
          rmSync(join(promotionDir(), f), { force: true });
  }
  const checkout = record.checkout ?? (record.attempt ? undefined : join(verifyRoot(), record.sha));
  if (!checkout) return;
  if (cleanup) cleanup(checkout);
  else removeTreeForce(checkout);
};

export function recordVerifyGroup(
  sha: string | undefined,
  attempt: string | undefined,
  token: string | undefined,
  pgid: number,
  inspect = inspectProcess
): void {
  if (!sha || !attempt) return;
  const record = verifyRecord(sha);
  if (record?.status !== 'running' || record.attempt !== attempt || record.token !== token) return;
  const identity = inspect(pgid);
  if (identity.state !== 'online') return;
  writeVerify({ ...record, pgid, pgid_start: identity.start, at: new Date().toISOString() });
}
export function finishVerifyGroup(
  sha: string | undefined,
  attempt: string | undefined,
  token: string | undefined,
  signal: NodeJS.Signals | null
): void {
  if (!sha || !attempt) return;
  const record = verifyRecord(sha);
  if (record?.status !== 'running' || record.attempt !== attempt || record.token !== token) return;
  const next = { ...record, at: new Date().toISOString(), ...(signal ? { signal } : {}) };
  delete next.pgid;
  delete next.pgid_start;
  writeVerify(next);
}

const defaultKill = (target: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(target, signal);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return;
    throw error;
  }
};
const signalVerifyRecord = (
  record: EngineVerifyRecord,
  signal: NodeJS.Signals,
  inspect: typeof inspectProcess,
  kill: (target: number, signal: NodeJS.Signals) => void
): void => {
  const send = (target: number): void => {
    try {
      kill(target, signal);
    } catch {
      /* ignore */
    }
  };
  if (record.pgid && record.pgid > 0) {
    const leader = inspect(record.pgid);
    if (!(leader.state === 'online' && record.pgid_start && leader.start !== record.pgid_start))
      send(-record.pgid);
  }
  if (record.pid && record.pid > 0) {
    const parent = inspect(record.pid);
    if (parent.state === 'online' && (!record.pid_start || parent.start === record.pid_start))
      send(record.pid);
  }
};
const waitAttemptDead = (
  record: EngineVerifyRecord,
  inspect: typeof inspectProcess,
  groupAlive: ((pgid: number) => boolean | 'unknown') | undefined,
  ms: number
): 'live' | 'dead' | 'unknown' => {
  const end = Date.now() + ms;
  let state = attemptState(record, inspect, groupAlive);
  while (state !== 'dead' && Date.now() < end) {
    Bun.sleepSync(Math.min(50, Math.max(1, end - Date.now())));
    state = attemptState(record, inspect, groupAlive);
  }
  return state;
};
const supersedeRunningAncestors = (
  targetSha: string,
  dependencies: {
    inspect?: typeof inspectProcess;
    groupAlive?: (pgid: number) => boolean | 'unknown';
    kill?: (target: number, signal: NodeJS.Signals) => void;
    cleanup?: (worktree: string) => void;
  }
): void => {
  const inspect = dependencies.inspect ?? inspectProcess,
    kill = dependencies.kill ?? defaultKill,
    termGraceMs = Number(process.env.SA_ENGINE_ACCEPTANCE_KILL_GRACE_MS ?? 2000),
    killGraceMs = Number(process.env.SA_ENGINE_ACCEPTANCE_KILL_GRACE_MS ?? 5000);
  for (const record of verifyRecords()) {
    if (
      record.status !== 'running' ||
      record.sha === targetSha ||
      !isAncestor(record.sha, targetSha)
    )
      continue;
    let state = attemptState(record, inspect, dependencies.groupAlive),
      usedSignal: NodeJS.Signals | null = null;
    if (state === 'live') {
      signalVerifyRecord(record, 'SIGTERM', inspect, kill);
      usedSignal = 'SIGTERM';
      state = waitAttemptDead(record, inspect, dependencies.groupAlive, termGraceMs);
      if (state !== 'dead') {
        signalVerifyRecord(record, 'SIGKILL', inspect, kill);
        usedSignal = 'SIGKILL';
        state = waitAttemptDead(record, inspect, dependencies.groupAlive, killGraceMs);
      }
    }
    if (state !== 'dead') continue;
    if (record.pgid !== undefined)
      finishVerifyGroup(record.sha, record.attempt, record.token, usedSignal);
    const superseded: EngineVerifyRecord = {
      ...(verifyRecord(record.sha) ?? record),
      status: 'superseded',
      error: 'verify_superseded',
      at: new Date().toISOString(),
      ...(usedSignal ? { signal: usedSignal } : {}),
    };
    delete superseded.pgid;
    delete superseded.pgid_start;
    writeVerify(superseded);
    cleanupVerify(superseded, dependencies.cleanup);
  }
};

const beginVerify = (
  sha: string,
  base: string,
  log: string,
  dependencies: VerifyDependencies
): EngineVerifyRecord => {
  const expected = process.env.SA_ENGINE_VERIFY_TOKEN,
    inspect = dependencies.inspect ?? inspectProcess;
  if (expected) {
    for (let i = 0; i < 500; i++) {
      const record = verifyRecord(sha),
        identity = inspect(process.pid);
      if (
        record?.status === 'running' &&
        record.base === base &&
        record.token === expected &&
        record.pid === process.pid &&
        identity.state === 'online' &&
        identity.start === record.pid_start
      )
        return record;
      Bun.sleepSync(10);
    }
    throw new Error('engine verify: process identity mismatch');
  }
  mkdirSync(root(), { recursive: true });
  const held = lock(verifyLockPath());
  if (!held.ok) throw new Error('engine verify: locked');
  try {
    supersedeRunningAncestors(sha, dependencies);
    const prior = verifyRecord(sha);
    if (prior?.status === 'running') {
      const state = attemptState(prior, inspect, dependencies.groupAlive);
      if (state !== 'dead')
        throw new Error(
          `engine verify: attempt already running pid=${String(prior.pid ?? 'unknown')} at=${prior.at}`
        );
      const lost = lostVerify(prior);
      writeVerify(lost);
      cleanupVerify(lost, dependencies.cleanup);
    }
    const identity = inspect(process.pid);
    if (identity.state !== 'online') throw new Error('engine verify: process identity unavailable');
    const attempt = crypto.randomUUID(),
      record: EngineVerifyRecord = {
        sha,
        base,
        status: 'running',
        files: [],
        failed_files: [],
        log,
        at: new Date().toISOString(),
        attempt,
        checkout: join(verifyRoot(), sha, attempt),
        pid: process.pid,
        pid_start: identity.start,
        ppid: process.ppid,
        host: hostname(),
      };
    writeVerify(record);
    return record;
  } finally {
    held.release();
  }
};

const toWetampRel = (file: string): string => file.replace(/^wetamp\//, '');
const timingOf = (map: Record<string, number>, norm: string): number =>
  norm in map ? map[norm] : toWetampRel(norm) in map ? map[toWetampRel(norm)] : 0;

function maybeRecordAcceptanceReceipt(
  worktree: string,
  graph: TestDependencyGraph,
  changedPaths: string[],
  casDir: string | null,
  log: string,
  remainingMs: number
): void {
  if (!casDir) return;
  const scriptRel = 'wetamp/scripts/engine-acceptance.sh',
    coreRel = 'wetamp/tests/scenarios/scenario-core.test.ts';
  if (!existsSync(join(worktree, scriptRel)) || !existsSync(join(worktree, coreRel))) return;
  if (changedPaths.some(p => p === scriptRel || p === 'wetamp/scripts/heavy-slot.sh')) return;
  const casOpts = { casDir },
    coreHit = lookupTestFileCas(graph, coreRel, casOpts);
  if (!coreHit.hit) return;
  const tcCmd = 'cd wetamp && bun run type-check',
    tcHit = lookupCommandCas(graph, tcCmd, casOpts);
  let tcDurationMs = tcHit?.hit ? tcHit.duration_ms : -1;
  if (tcDurationMs < 0) {
    const pkgPath = join(worktree, 'wetamp', 'package.json');
    let hasTypeCheck = false;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, unknown>;
      };
      hasTypeCheck = typeof pkg.scripts?.['type-check'] === 'string';
    } catch {
      return;
    }
    if (!hasTypeCheck) return;
    const output = openSync(log, 'a'),
      started = Date.now();
    let exit = 1;
    try {
      exit = Bun.spawnSync([process.execPath, 'run', 'type-check'], {
        cwd: join(worktree, 'wetamp'),
        stdout: output,
        stderr: output,
        timeout: Math.max(1, remainingMs),
      }).exitCode;
    } finally {
      closeSync(output);
    }
    if (exit !== 0) return;
    tcDurationMs = Math.max(0, Date.now() - started);
    recordCommandCas(graph, tcCmd, tcDurationMs, casOpts);
  }
  recordAcceptanceReceiptCas(graph, tcDurationMs + coreHit.duration_ms, casOpts);
}

// prettier-ignore
export function runVerify(inputSha: string, inputBase: string, dependencies: VerifyDependencies = {}): EngineVerifyRecord {
  if (!/^[0-9a-f]{7,40}$/i.test(inputSha) || !/^[0-9a-f]{7,40}$/i.test(inputBase))
    throw new Error('usage: superagent engine verify <sha> --base <base-sha>');
  const sha = canonicalSha(inputSha), base = canonicalSha(inputBase);
  if (!isAncestor(base, sha)) throw new Error('engine verify: base is not an ancestor');
  const log = join(promotionDir(), `${sha}.verify.log`), timeoutMs = 60 * 60_000, running = beginVerify(sha, base, log, dependencies), attemptTag = running.attempt ?? 'legacy',
    worktree = running.checkout ?? join(verifyRoot(), sha, attemptTag), execute = dependencies.execute ?? executeVerifyTests, checkGroup = dependencies.groupAlive ?? defaultGroupAlive,
    tmpRoot = join(tmpdir(), `sa-v-${attemptTag.slice(0, 12)}`), rerunReports: string[] = [];
  let batchReports: string[] = [], result = running, prepared = false, remainingMs = timeoutMs, latest: EngineVerifyRecord | undefined, groupLingering = false;
  const remaining = (): number => Math.max(1, remainingMs),
    run = (args: string[], report: string): number => { const previous = { sha: process.env.SA_ENGINE_VERIFY_SHA, attempt: process.env.SA_ENGINE_VERIFY_ATTEMPT }; process.env.SA_ENGINE_VERIFY_SHA = sha; process.env.SA_ENGINE_VERIFY_ATTEMPT = running.attempt; try { const execution = execute(worktree, args, report, log, remaining()); remainingMs = Math.max(0, remainingMs - execution.duration_ms); return execution.exit; } finally { if (previous.sha === undefined) delete process.env.SA_ENGINE_VERIFY_SHA; else process.env.SA_ENGINE_VERIFY_SHA = previous.sha; if (previous.attempt === undefined) delete process.env.SA_ENGINE_VERIFY_ATTEMPT; else process.env.SA_ENGINE_VERIFY_ATTEMPT = previous.attempt; } };
  try {
    mkdirSync(verifyRoot(), { recursive: true });
    if (dependencies.prepare) { dependencies.prepare(worktree, sha, log, remaining()); prepared = true; } else {
      git(['clone', '--local', '--no-checkout', sourceRoot(), worktree]);
      git(['checkout', '--detach', sha], worktree); prepared = true;
      const output = openSync(log, 'a');
      try { installCheckoutDependencies(worktree, output, remaining()); } finally { closeSync(output); }
    }
    const files: string[] = [], initialFailed: string[] = [], failed: string[] = [];
    let unclassifiedFailure = false, graph: TestDependencyGraph | undefined, changedPaths: string[] = [], casDir: string | null = null, timingsPath: string | null = null;
    if (dependencies.execute) {
      batchReports = Array.from({ length: POST_PROMOTION_VERIFY_SHARD_COUNT }, (_, i) => join(promotionDir(), `${sha}.${attemptTag}.shard-${String(i + 1)}.xml`));
      const shardExits = batchReports.map((report, i) => (rmSync(report, { force: true }), run([`--changed=${base}`, `--shard=${String(i + 1)}/${String(POST_PROMOTION_VERIFY_SHARD_COUNT)}`], report)));
      for (let i = 0; i < batchReports.length; i++) {
        const report = batchReports[i], exit = shardExits[i];
        try {
          if (!existsSync(report)) { if (exit !== 0) unclassifiedFailure = true; continue; }
          const parsed = junit(report); files.push(...parsed.files); initialFailed.push(...parsed.failed);
          if (exit !== 0 && parsed.tests > 0 && !parsed.failed.length) failed.push(...parsed.files);
        } catch { unclassifiedFailure = true; }
      }
    } else {
      const diffOut = git(['diff', '--name-only', `${base}..${sha}`]);
      changedPaths = diffOut ? diffOut.split('\n').map(s => s.trim()).filter(Boolean) : [];
      graph = buildTestDependencyGraph(worktree);
      casDir = engineCasDir();
      timingsPath = engineTimingsPath();
      const casOpts = { casDir }, affected = graph.affectedTests(changedPaths);
      const { hitFiles, missFiles } = filterUncachedTests(graph, affected, casOpts);
      files.push(...hitFiles.map(toWetampRel));
      if (missFiles.length > 0) {
        const planned = planLptTestBatches(missFiles, loadTestTimings(timingsPath), { maxWorkers: VERIFY_SHARD_CONCURRENCY, singleBatchThresholdMs: 15_000 });
        batchReports = planned.map((_, i) => join(promotionDir(), `${sha}.${attemptTag}.batch-${String(i + 1)}.xml`));
        const batch = executeVerifyBatches(worktree, planned.map(b => b.files.map(toWetampRel)), batchReports, log, remaining(), { sha, attempt: running.attempt, token: running.token, tmpRoot, groupAlive: dependencies.groupAlive });
        remainingMs = Math.max(0, remainingMs - batch.duration_ms);
        if (batch.lingering) throw new Error('verify_process_group_lingering');
        if (batch.failed) unclassifiedFailure = true;
        for (let i = 0; i < batchReports.length; i++) {
          const report = batchReports[i], exit = batch.exits[i], expected = planned[i].files;
          try {
            if (!existsSync(report)) { if (exit !== 0) { if (exit === 124 || batch.failed) unclassifiedFailure = true; else initialFailed.push(...expected.map(toWetampRel)); } continue; }
            const xmlText = readFileSync(report, 'utf8'), batchTimings = parseJunitTimingsXml(xmlText, worktree);
            updateTestTimingsFromJunit(report, timingsPath, worktree);
            const parsed = junit(report); files.push(...parsed.files);
            if (exit === 0 && parsed.failed.length === 0) {
              for (const f of expected) { const norm = graph.normalizeRelPath(f); recordTestFileCas(graph, norm, timingOf(batchTimings, norm), casOpts); }
            } else if (parsed.failed.length > 0) initialFailed.push(...parsed.failed);
            else if (exit === 124) unclassifiedFailure = true;
            else initialFailed.push(...(parsed.files.length > 0 ? parsed.files : expected.map(toWetampRel)));
          } catch { unclassifiedFailure = true; }
        }
      }
    }
    for (const [i, file] of [...new Set(initialFailed)].entries()) {
      const rerun = join(promotionDir(), `${sha}.${attemptTag}.rerun-${String(i)}.xml`);
      rerunReports.push(rerun); rmSync(rerun, { force: true });
      const exit = run([toWetampRel(file)], rerun);
      try {
        if (exit !== 0 || !existsSync(rerun) || junit(rerun).failed.length) failed.push(file);
        else if (graph) {
          const rerunTimings = parseJunitTimingsXml(readFileSync(rerun, 'utf8'), worktree);
          updateTestTimingsFromJunit(rerun, timingsPath, worktree);
          const norm = graph.normalizeRelPath(file);
          recordTestFileCas(graph, norm, timingOf(rerunTimings, norm), { casDir });
        }
      } catch { failed.push(file); }
    }
    if (!unclassifiedFailure && failed.length === 0 && graph) {
      try { maybeRecordAcceptanceReceipt(worktree, graph, changedPaths, casDir, log, remaining()); } catch { /* 忽略收据预热失败 */ }
    }
    result = { ...running, status: !unclassifiedFailure && failed.length === 0 ? 'passed' : 'failed', files: [...new Set(files)], failed_files: [...new Set(failed)], at: new Date().toISOString() };
  } catch (error) { result = { ...running, status: 'failed', files: [], failed_files: [], error: error instanceof Error ? error.message : String(error), at: new Date().toISOString() };
  } finally {
    latest = verifyRecord(sha);
    groupLingering = Boolean(latest && latest.attempt === running.attempt && latest.pgid !== undefined && checkGroup(latest.pgid) !== false);
    if (!groupLingering) {
      try {
        if (prepared && dependencies.cleanup) dependencies.cleanup(worktree);
        else if (prepared || existsSync(worktree)) removeTreeForce(worktree);
        for (const report of [...batchReports, ...rerunReports]) { rmSync(report, { force: true }); rmSync(`${report}.log`, { force: true }); rmSync(`${report}.ready`, { force: true }); }
        rmSync(tmpRoot, { recursive: true, force: true });
      } catch (error) { result.status = 'failed'; result.error = `cleanup: ${error instanceof Error ? error.message : String(error)}`; }
    }
  }
  if (groupLingering && latest) return { ...latest, status: 'failed', error: result.error ?? 'verify_process_group_lingering' };
  writeVerify(result);
  return result;
}
// prettier-ignore
export interface AutoVerifyDependencies { spawn?: (command: string[], env: Record<string, string | undefined>) => { pid: number; unref(): void }; inspect?: typeof inspectProcess; groupAlive?: (pgid: number) => boolean | 'unknown'; kill?: (target: number, signal: NodeJS.Signals) => void; handoff?: (record: EngineVerifyRecord, title: string) => void; }
const verifyFailureTitle = (record: EngineVerifyRecord, currentSha: string): string => {
  let subject = '';
  try {
    const parents = git(['show', '-s', '--format=%P', record.sha]).split(' ').filter(Boolean);
    subject = git(
      parents.length > 1
        ? ['log', '-1', '--no-merges', '--format=%s', record.sha]
        : ['show', '-s', '--format=%s', record.sha]
    ).slice(0, 30);
  } catch {
    subject = '';
  }
  const kind = record.failed_files.length === 0 ? '基础设施异常' : '发现回归';
  return `引擎候选验证${kind}｜${record.sha.slice(0, 10)}${subject ? `（${subject}）` : ''}｜线上版本 ${currentSha.slice(0, 10)} 仍在服务`;
};
// prettier-ignore
const reportVerifyFailure = (record: EngineVerifyRecord, currentSha: string, dependencies: AutoVerifyDependencies): void => { const failure_kind = record.failed_files.length === 0 ? 'infrastructure' : 'regression'; if (failure_kind === 'regression') { const title = verifyFailureTitle(record, currentSha); (dependencies.handoff ?? ((item, messageTitle) => { const dedupe_key = JSON.stringify(['post-promotion-verify', failure_kind, [...new Set(item.failed_files)].sort()]); coord().handoff(repoScope(WETAMP), caller(true), { kind: 'bug', title: messageTitle, body: `base: ${item.base}\nfailed_files: ${item.failed_files.join(', ')}\nlog: ${item.log}`, evidence: [item.sha, item.log], dedupe_key, severity: 'normal' }, 0, false); }))(record, title); } writeVerify({ ...record, failure_kind, reported: true }); };
// prettier-ignore
export function autoVerify(current: string | undefined, dependencies: AutoVerifyDependencies = {}): { sha: string; base?: string; started: boolean; error?: string } | undefined {
  if (!current) return;
  const inspect = dependencies.inspect ?? inspectProcess,
    currentSha = basename(current);
  let targetSha = currentSha;
  try {
    targetSha = releaseHead();
    mkdirSync(root(), { recursive: true });
    const held = lock(verifyLockPath());
    if (!held.ok) return { sha: targetSha, started: false };
    try {
      supersedeRunningAncestors(targetSha, dependencies);
      let records = verifyRecords();
      for (const record of records.filter(r => r.status === 'running')) {
        const state = attemptState(record, inspect, dependencies.groupAlive);
        if (state !== 'dead') return { sha: record.sha, started: false, ...(record.pgid ? { error: state === 'live' ? 'verify_process_group_alive' : 'verify_process_group_unknown' } : {}) };
        const lost = lostVerify(record, record.sha !== targetSha && isAncestor(record.sha, targetSha) ? 'superseded' : 'failed');
        writeVerify(lost); cleanupVerify(lost);
      }
      if (engineHold()) return { sha: targetSha, started: false };
      records = verifyRecords();
      const retryableInfrastructure = (record: EngineVerifyRecord): boolean => record.status === 'failed' && record.failed_files.length === 0 && (record.retries ?? 0) < 1;
      const prior = verifyRecord(targetSha), retry = targetSha !== currentSha && prior && retryableInfrastructure(prior) ? prior : undefined;
      for (const record of records.filter(r => r.status === 'failed' && !r.reported && r.sha !== retry?.sha)) reportVerifyFailure(record, currentSha, dependencies);
      if (targetSha === currentSha || (prior && !retry)) return { sha: targetSha, started: false };
      const passed = records
          .filter(r => r.status === 'passed' && r.sha !== targetSha && isAncestor(r.sha, targetSha))
          .sort((a, b) => Number(git(['rev-list', '--ancestry-path', '--count', `${a.sha}..${targetSha}`])) - Number(git(['rev-list', '--ancestry-path', '--count', `${b.sha}..${targetSha}`])))
          .at(0),
        base = retry?.base ?? passed?.sha ?? (receipt(currentSha) && isAncestor(currentSha, targetSha) ? currentSha : undefined);
      if (!base) return { sha: targetSha, started: false };
      if (retry && !/^[0-9a-f]{40}$/i.test(retry.sha)) throw new Error('engine auto-verify: invalid retry sha');
      const token = crypto.randomUUID(), attempt = crypto.randomUUID(), command = [process.execPath, join(current, 'wetamp/src/cli.ts'), 'engine', 'verify', targetSha, '--base', base],
        spawned = dependencies.spawn
          ? dependencies.spawn(command, { ...process.env, SA_ENGINE_VERIFY_TOKEN: token })
          : Bun.spawn(command, { cwd: current, env: { ...process.env, SA_ENGINE_VERIFY_TOKEN: token }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', detached: true }),
        identity = inspect(spawned.pid);
      if (identity.state !== 'online') throw new Error('engine auto-verify: process identity unavailable');
      writeVerify({ sha: targetSha, base, status: 'running', files: [], failed_files: [], log: join(promotionDir(), `${targetSha}.verify.log`), at: new Date().toISOString(), attempt, checkout: join(verifyRoot(), targetSha, attempt), pid: spawned.pid, pid_start: identity.start, host: hostname(), token, ...(retry ? { retries: (retry.retries ?? 0) + 1 } : {}) });
      spawned.unref();
      return { sha: targetSha, base, started: true };
    } finally { held.release(); }
  } catch (error) { return { sha: targetSha, started: false, error: error instanceof Error ? error.message : String(error) }; }
}

interface PromotionMarker {
  sha: string;
  status: 'running' | 'promoted' | 'failed';
  pid: number;
  pid_start: string;
  host: string;
  at: string;
  token?: string;
  error?: string;
  evidence_path?: string;
  console_follow_error?: string;
}

const markerPath = (sha: string): string => join(promotionDir(), `${sha}.json`);
const writeMarker = (marker: PromotionMarker): void => {
  mkdirSync(promotionDir(), { recursive: true });
  writeAtomic(markerPath(marker.sha), JSON.stringify(marker) + '\n');
};

function beginPromotion(sha: string): PromotionMarker {
  const expected = process.env.SA_ENGINE_PROMOTER_TOKEN;
  if (expected) {
    for (let i = 0; i < 500; i++) {
      try {
        const marker = JSON.parse(readFileSync(markerPath(sha), 'utf8')) as PromotionMarker;
        const identity = inspectProcess(process.pid);
        if (
          marker.status === 'running' &&
          marker.token === expected &&
          marker.pid === process.pid &&
          identity.state === 'online' &&
          identity.start === marker.pid_start
        )
          return marker;
      } catch {
        // Parent publishes the detached process identity immediately after spawning it.
      }
      Bun.sleepSync(10);
    }
    throw new Error('engine promote: promoter identity mismatch');
  }
  const identity = inspectProcess(process.pid);
  if (identity.state !== 'online') throw new Error('engine promote: process identity unavailable');
  const marker: PromotionMarker = {
    sha,
    status: 'running',
    pid: process.pid,
    pid_start: identity.start,
    host: hostname(),
    at: new Date().toISOString(),
  };
  writeMarker(marker);
  return marker;
}

class ProbeFailed extends Error {
  constructor(readonly evidence: ProbeEvidence) {
    super(`probe_failed: ${evidence.reason ?? 'unknown'}`);
  }
}

export interface PromotionDependencies {
  probe?: (snapshot: string) => ProbeEvidence;
  followConsole?: (snapshot: string) => void;
  runAcceptance?: (snapshot: string) => EngineReceipt['results'][number];
}

export function followCurrentConsole(
  snapshot: string,
  launch?: LaunchctlRunner,
  restart = (path: string): void => {
    const result = Bun.spawnSync(
      [process.execPath, join(path, 'wetamp', 'src', 'cli.ts'), 'console', 'start'],
      { cwd: join(path, 'wetamp'), stdout: 'ignore', stderr: 'pipe' }
    );
    if (result.exitCode !== 0)
      throw new Error(result.stderr.toString().trim() || `exit ${String(result.exitCode)}`);
  }
): void {
  let state: { label?: unknown };
  try {
    state = JSON.parse(readFileSync(join(home().sa, 'web.json'), 'utf8')) as typeof state;
  } catch {
    return;
  }
  if (typeof state.label !== 'string' || process.getuid === undefined) return;
  if (printLaunchd(`gui/${String(process.getuid())}/${state.label}`, launch).status !== 0) return;
  restart(snapshot);
}

export function runSnapshotProbe(
  snapshot: string,
  scratchRoot = scratchPaths.engineProbeRoot()
): ProbeEvidence {
  const scratch = join(scratchRoot, `sa-engine-probe-${crypto.randomUUID()}`),
    evidencePath = join(scratch, 'evidence.json'),
    started = Date.now();
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const result = Bun.spawnSync(
    [process.execPath, join(snapshot, 'wetamp', 'src', 'cli.ts'), 'engine', 'probe', 'G1'],
    {
      cwd: join(snapshot, 'wetamp'),
      env: {
        ...process.env,
        ANTIGRAVITY_CONVERSATION_ID: '',
        ORCA_STRUCTURED_SESSION: '',
        ORCA_AGENT_SESSION_ID: '',
        SA_ENGINE_PROMOTER_TOKEN: '',
        DATABASE_URL: '',
        SUPERAGENT_HOME: join(scratch, 'sa'),
        ARCHON_HOME: join(scratch, 'sa', 'archon'),
        TMPDIR: '',
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 15 * 60_000,
      killSignal: 'SIGKILL',
    }
  );
  const output = result.stdout.toString() + result.stderr.toString(),
    value = lastJson(output);
  if (
    result.exitCode === 0 &&
    value &&
    typeof value.ok === 'boolean' &&
    value.level === 'G1' &&
    typeof value.duration_ms === 'number' &&
    typeof value.evidence_path === 'string'
  ) {
    if (value.ok) {
      makeWritable(scratch);
      rmSync(scratch, { recursive: true, force: true });
    }
    return value as unknown as ProbeEvidence;
  }
  const elapsed = Date.now() - started,
    evidence: ProbeEvidence = {
      ok: false,
      level: 'G1',
      duration_ms: elapsed,
      reason: elapsed >= 15 * 60_000 ? 'timeout' : 'probe_process_failed',
      error: output.trim().slice(-500) || `probe process exit ${String(result.exitCode)}`,
      evidence_path: evidencePath,
    };
  writeAtomic(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
  return evidence;
}

export function promote(
  sha: string,
  bootstrapEvidence?: string,
  dependencies: PromotionDependencies = {}
): EngineReceipt {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error('engine promote: invalid sha');
  mkdirSync(receiptsDir(), { recursive: true });
  const held = lock(join(root(), 'engine.lock'));
  if (!held.ok) throw new Error('engine promote: locked');
  let marker: PromotionMarker | undefined;
  try {
    sha = canonicalSha(sha);
    let retryingFailedCandidate = false;
    try {
      retryingFailedCandidate =
        (JSON.parse(readFileSync(markerPath(sha), 'utf8')) as PromotionMarker).status === 'failed';
    } catch {
      // No prior attempt.
    }
    const current = currentEngineSnapshot();
    if (bootstrapEvidence && current)
      throw new Error('engine promote: bootstrap evidence is first-use only');
    if (isRejected(sha)) throw new Error('engine promote: sha is rejected');
    const targetRef = releaseRef(),
      targetBranch = targetRef.slice('refs/heads/'.length);
    if (sha !== releaseHead(targetRef))
      throw new Error(`engine promote: candidate is not ${targetBranch} HEAD`);
    if (!(bootstrapEvidence && !current)) {
      const verified = verifyRecord(sha);
      if (verified?.sha !== sha || verified.status !== 'passed')
        throw new Error('engine promote: candidate verify has not passed');
    }
    marker = beginPromotion(sha);
    const snapshot = prepareSnapshot(sha, retryingFailedCandidate);
    const next: EngineReceipt = bootstrapEvidence
      ? (() => {
          const evidence = resolve(bootstrapEvidence);
          if (!existsSync(evidence)) throw new Error('engine promote: bootstrap evidence missing');
          return {
            sha,
            protocol_version: ENGINE_PROTOCOL_VERSION,
            acceptance_hash: createHash('sha256').update(readFileSync(evidence)).digest('hex'),
            results: [],
            at: new Date().toISOString(),
            bootstrap_evidence: evidence,
          } satisfies EngineReceipt;
        })()
      : (() => {
          const acceptance = dependencies.runAcceptance
            ? dependencies.runAcceptance(snapshot)
            : (() => {
                const casDir = engineCasDir();
                const hit = casDir
                  ? lookupAcceptanceReceiptCas(buildTestDependencyGraph(snapshot), { casDir })
                  : undefined;
                return hit?.hit
                  ? { command: 'wetamp/scripts/engine-acceptance.sh', exit: 0, duration_ms: 0 }
                  : runAcceptance(snapshot);
              })();
          makeReadonly(snapshot);
          const probe = (dependencies.probe ?? runSnapshotProbe)(snapshot);
          if (!probe.ok) throw new ProbeFailed(probe);
          return {
            sha,
            protocol_version: ENGINE_PROTOCOL_VERSION,
            acceptance_hash: createHash('sha256')
              .update(readFileSync(join(snapshot, 'wetamp', 'scripts', 'engine-acceptance.sh')))
              .digest('hex'),
            results: [
              acceptance,
              {
                command: 'superagent engine probe G1',
                exit: 0,
                duration_ms: probe.duration_ms,
                ...(probe.run_id ? { run_id: probe.run_id } : {}),
              },
            ],
            at: new Date().toISOString(),
          } satisfies EngineReceipt;
        })();
    if (bootstrapEvidence) makeReadonly(snapshot);
    const currentSha = current && shaOfSnapshot(current);
    if (currentSha && !isAncestor(currentSha, sha))
      throw new Error('engine promote: candidate is not a current descendant');
    const newer = receipts().find(r => r.sha !== sha && isAncestor(sha, r.sha));
    if (newer) throw new Error(`engine promote: newer verified sha exists (${newer.sha})`);
    const currentReceipt = currentSha && receipt(currentSha);
    if (currentReceipt && next.protocol_version < currentReceipt.protocol_version)
      throw new Error('engine promote: protocol downgrade');
    if (!isAncestor(sha, releaseHead(targetRef)))
      throw new Error(`engine promote: ${targetBranch} was rewritten during acceptance`);
    writeAtomic(receiptPath(sha), JSON.stringify(next, null, 2) + '\n');
    switchCurrent(snapshot);
    try {
      const version = tagPromotion(sha);
      next.version = version;
      syncReleaseBranch(sha, version);
    } catch (error) {
      next.version_error = error instanceof Error ? error.message : String(error);
    }
    try {
      writeAtomic(receiptPath(sha), JSON.stringify(next, null, 2) + '\n');
    } catch (error) {
      console.warn(`engine promote: version receipt update failed: ${String(error)}`);
      if (next.version_error) console.warn(next.version_error);
    }
    const promoted: PromotionMarker = {
      ...marker,
      status: 'promoted',
      at: new Date().toISOString(),
    };
    writeMarker(promoted);
    try {
      (dependencies.followConsole ?? followCurrentConsole)(snapshot);
    } catch (error) {
      const message = String(error);
      console.warn(`engine promote: console follow failed: ${message}`);
      try {
        writeMarker({ ...promoted, console_follow_error: message });
      } catch (markerError) {
        console.warn(
          `engine promote: console follow warning persistence failed: ${String(markerError)}`
        );
      }
    }
    return next;
  } catch (error) {
    if (marker) {
      writeMarker({
        ...marker,
        status: 'failed',
        error: error instanceof ProbeFailed ? 'probe_failed' : (error as Error).message,
        ...(error instanceof ProbeFailed
          ? { evidence_path: error.evidence.evidence_path }
          : error instanceof AcceptanceFailed
            ? { evidence_path: error.evidencePath }
            : {}),
        at: new Date().toISOString(),
      });
    }
    throw error;
  } finally {
    held.release();
  }
}

export function rollback(): { from: string; to: string } {
  mkdirSync(root(), { recursive: true });
  const held = lock(join(root(), 'engine.lock'));
  if (!held.ok) throw new Error('engine rollback: locked');
  try {
    const current = currentEngineSnapshot();
    if (!current) throw new Error('engine rollback: current is unset');
    const from = shaOfSnapshot(current);
    const protocol = receipt(from)?.protocol_version ?? ENGINE_PROTOCOL_VERSION;
    const denied = new Set(rejected());
    const previous = receipts()
      .filter(
        r =>
          r.sha !== from &&
          !denied.has(r.sha) &&
          r.protocol_version >= protocol &&
          existsSync(join(root(), r.sha))
      )
      .at(-1);
    if (!previous) throw new Error('engine rollback: no previous verified snapshot');
    switchCurrent(join(root(), previous.sha));
    writeAtomic(
      join(root(), 'rejected.json'),
      JSON.stringify([...new Set([...rejected(), from])], null, 2) + '\n'
    );
    return { from, to: previous.sha };
  } finally {
    held.release();
  }
}

export function adoptEngineSnapshot(
  run: string,
  value: string
): {
  run: string;
  from: string | null;
  to: string;
} {
  if (!/^[0-9a-f]{7,40}$/i.test(value)) throw new Error('engine adopt: invalid sha');
  const sha = canonicalSha(value);
  if (!receipt(sha)) throw new Error('engine adopt: snapshot was never served');
  const snapshot = join(root(), sha);
  if (!existsSync(snapshot)) throw new Error('engine adopt: snapshot is unavailable');
  const path = join(home().sa, 'runs', `${run}.json`);
  if (!existsSync(path)) throw new Error(`engine adopt: unknown run ${run}`);
  const initial = JSON.parse(readFileSync(path, 'utf8')) as EngineLedger;
  if (initial.run_id !== run || typeof initial.archon_run_id !== 'string')
    throw new Error('engine adopt: invalid ledger identity');
  if (initial.rejected === initial.archon_run_id)
    throw new Error('engine adopt: rejected run cannot be adopted');
  const held = executionAdmissionLock(home().archon, initial.archon_run_id);
  if (!held.ok) throw new Error('engine adopt: locked');
  try {
    const ledger = JSON.parse(readFileSync(path, 'utf8')) as EngineLedger;
    if (ledger.run_id !== run || ledger.archon_run_id !== initial.archon_run_id)
      throw new Error('engine adopt: ledger identity changed');
    const from = fixedEngineSnapshot(ledger) ?? null;
    const to = realpathSync(snapshot);
    if (from !== to) {
      (ledger.engine_adoptions ??= []).push({ at: new Date().toISOString(), from, to });
      ledger.engine_snapshot = to;
      ledger.engine_snapshot_identity = currentEngineSnapshot() === to ? 'current' : 'served';
      writeAtomic(path, JSON.stringify(ledger, null, 2) + '\n');
    }
    return { run, from, to };
  } finally {
    held.release();
  }
}

const ACTIVE_RUN_STATES = new Set(['running', 'pending', 'paused']);

function hasActivePrimaryRun(): boolean {
  const ledgers = runLedgers();
  if (ledgers.length === 0) return false;
  const primary = canonicalSnapshot(primaryCheckout());
  const statuses = runStatuses();
  return ledgers.some(ledger => {
    if (ledger.rejected === ledger.archon_run_id) return false;
    const target = ledger.delivery?.checkout ?? ledger.repo;
    if (!target || canonicalSnapshot(target) !== primary) return false;
    try {
      const state = statuses
        ? (statuses.get(ledger.archon_run_id) ?? 'unknown')
        : getRun(ledger.archon_run_id, ledger.repo).status;
      return ACTIVE_RUN_STATES.has(state);
    } catch {
      return false;
    }
  });
}

export function engineStatus(options: { all?: boolean } = {}): Record<string, unknown> {
  const current = currentEngineSnapshot();
  const counts: Record<string, Record<string, number>> = {};
  const statuses = runStatuses();
  for (const value of runLedgers()) {
    const key = value.engine_snapshot ? basename(value.engine_snapshot) : 'bootstrap';
    let state = 'unknown';
    try {
      state =
        value.rejected === value.archon_run_id
          ? 'rejected'
          : statuses
            ? (statuses.get(value.archon_run_id) ?? 'unknown')
            : getRun(value.archon_run_id, value.repo).status;
    } catch {
      // Unknown is executable by policy and must remain visible.
    }
    counts[key] ??= {};
    counts[key][state] = (counts[key][state] ?? 0) + 1;
  }
  const currentSha = current && basename(current);
  const currentReceipt = currentSha ? receipt(currentSha) : undefined;
  let version: string | null = null;
  let sourceInSync: boolean | null = null;
  if (currentSha) {
    try {
      const tag = highestVersionTag('--points-at', currentSha);
      version = tag ? tag.slice(VERSION_PREFIX.length) : null;
    } catch {
      version = currentReceipt?.version ?? null;
    }
    try {
      sourceInSync = git(['rev-parse', '--verify', 'HEAD'], primaryCheckout()) === currentSha;
    } catch {
      // A missing source checkout leaves synchronization unknown.
    }
  }
  let verify: EngineVerifyRecord | null = null;
  try {
    verify = verifyRecord(releaseHead()) ?? null;
  } catch {
    // Status remains available when the release ref is missing.
  }
  const verified = receipts();
  const rejectedShas = rejected();
  const presentSnapshot = (sha: string): boolean => existsSync(join(root(), sha));
  const visibleReceipts = options.all
    ? verified
    : verified.filter(item => item.sha === currentSha || presentSnapshot(item.sha));
  const recentReceiptShas = new Set(verified.slice(-10).map(item => item.sha));
  const visibleRuns = options.all
    ? counts
    : Object.fromEntries(
        Object.entries(counts).filter(
          ([key, states]) =>
            key === 'bootstrap' ||
            key === currentSha ||
            presentSnapshot(key) ||
            recentReceiptShas.has(key) ||
            Object.keys(states).some(state => ACTIVE_RUN_STATES.has(state))
        )
      );
  return {
    current,
    version,
    version_error: currentReceipt?.version_error ?? null,
    source_in_sync: sourceInSync,
    verify,
    hold: engineHold(),
    protocol_version: ENGINE_PROTOCOL_VERSION,
    snapshots: visibleReceipts.map(item => ({
      sha: item.sha,
      identity: item.sha === currentSha ? 'current' : 'served',
      receipt: item,
      rejected: rejectedShas.includes(item.sha),
      runs: counts[item.sha] ?? {},
    })),
    snapshots_total: verified.length,
    receipts: visibleReceipts,
    receipts_total: verified.length,
    rejected: rejectedShas,
    runs: visibleRuns,
    runs_total: Object.keys(counts).length,
  };
}

export function continuationOnCurrent(run: string): { current: boolean } {
  const path = join(home().sa, 'runs', `${run}.json`);
  if (!existsSync(path) || currentEngineSnapshot() !== runningEngineSnapshot())
    return { current: false };
  const ledger = readEngineLedger(path);
  if (ledger.rejected === ledger.archon_run_id || !staleEngineSnapshot(ledger))
    return { current: false };
  return {
    current: ['failed', 'cancelled'].includes(getRun(ledger.archon_run_id, ledger.repo).status),
  };
}

export function engineCommand(args: string[]): unknown {
  const action = args[0],
    sha = args.at(1);
  if (action === 'promote')
    return promote(sha ?? '', args[2] === '--bootstrap-evidence' ? args[3] : undefined);
  if (action === 'verify') {
    const baseIndex = args.indexOf('--base');
    if (baseIndex < 0 || !args[baseIndex + 1])
      throw new Error('usage: superagent engine verify <sha> --base <base-sha>');
    return runVerify(sha ?? '', args[baseIndex + 1]);
  }
  if (action === 'rollback') return rollback();
  if (action === 'status') {
    const rest = args.slice(1);
    if (rest.length > 0 && (rest.length !== 1 || rest[0] !== '--all'))
      throw new Error('usage: superagent engine status [--all]');
    return engineStatus({ all: rest[0] === '--all' });
  }
  if (action === 'continuation') return continuationOnCurrent(sha ?? '');
  if (action === 'hold') {
    if (sha === 'status') return { hold: engineHold() };
    if (sha === 'off') {
      rmSync(holdPath(), { force: true });
      return { hold: null };
    }
    if (sha === 'on') {
      mkdirSync(root(), { recursive: true });
      const hold = {
        by: `${process.env.USER ?? process.env.LOGNAME ?? 'unknown'}@${hostname()}`,
        at: new Date().toISOString(),
      };
      writeAtomic(holdPath(), JSON.stringify(hold, null, 2) + '\n');
      return { hold };
    }
    throw new Error('usage: superagent engine hold <on|off|status>');
  }
  if (action === 'adopt') return adoptEngineSnapshot(sha ?? '', args[2] ?? '');
  if (action === 'probe') {
    const level = sha ?? 'G1';
    if (level !== 'G1' && level !== 'G2') throw new Error('usage: superagent engine probe [G1|G2]');
    return runProbe(level);
  }
  throw new Error(`usage: superagent engine ${ENGINE_ACTION_USAGE}`);
}

export interface AutoPromoteDependencies {
  spawn?: (
    command: string[],
    env: Record<string, string | undefined>
  ) => { pid: number; unref(): void };
  inspect?: typeof inspectProcess;
}

export function autoPromote(
  dependencies: AutoPromoteDependencies = {}
):
  | { sha: string; promoted: boolean; held?: boolean; deferred?: 'active_runs'; error?: string }
  | undefined {
  const current = currentEngineSnapshot();
  if (process.env.SA_ENGINE_AUTO_PROMOTE === '0' || current === undefined) return undefined;
  const hold = engineHold();
  if (hold) return { sha: releaseHead(), promoted: false, held: true };
  mkdirSync(promotionDir(), { recursive: true });
  try {
    const sha = releaseHead();
    if (shaOfSnapshot(current) === sha) return { sha, promoted: false };
    const verified = verifyRecord(sha);
    if (verified?.sha !== sha || verified.status !== 'passed') return { sha, promoted: false };
    const marker = join(promotionDir(), `${sha}.json`);
    if (existsSync(marker)) {
      const prior = JSON.parse(readFileSync(marker, 'utf8')) as PromotionMarker;
      if (prior.status === 'running') {
        const identity =
          prior.host === hostname()
            ? (dependencies.inspect ?? inspectProcess)(prior.pid)
            : undefined;
        if (!identity || identity.state === 'unknown') return { sha, promoted: false };
        if (identity.state === 'online' && identity.start === prior.pid_start)
          return { sha, promoted: false };
        const failed = {
          ...prior,
          status: 'failed' as const,
          error: 'promoter_lost',
          at: new Date().toISOString(),
        };
        writeMarker(failed);
        return {
          sha,
          promoted: false,
          error: `promoter_lost; retry: superagent engine promote ${sha}`,
        };
      }
      if (prior.status === 'promoted') return { sha, promoted: false };
      return {
        sha,
        promoted: false,
        error: `${prior.error ?? 'promotion failed'}; retry: superagent engine promote ${sha}`,
      };
    }
    if (hasActivePrimaryRun()) return { sha, promoted: false, deferred: 'active_runs' };
    const promotionLock = lock(join(root(), 'engine.lock'));
    if (!promotionLock.ok) return { sha, promoted: false };
    promotionLock.release();
    const token = crypto.randomUUID(),
      command = [
        process.execPath,
        join(current, 'wetamp', 'src', 'cli.ts'),
        'engine',
        'promote',
        sha,
      ],
      spawned = dependencies.spawn
        ? dependencies.spawn(command, { ...process.env, SA_ENGINE_PROMOTER_TOKEN: token })
        : Bun.spawn(command, {
            cwd: current,
            env: { ...process.env, SA_ENGINE_PROMOTER_TOKEN: token },
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'ignore',
            detached: true,
          });
    const identity = (dependencies.inspect ?? inspectProcess)(spawned.pid);
    if (identity.state !== 'online')
      throw new Error('engine auto-promote: process identity unavailable');
    writeMarker({
      sha,
      status: 'running',
      pid: spawned.pid,
      pid_start: identity.start,
      host: hostname(),
      token,
      at: new Date().toISOString(),
    });
    spawned.unref();
    return { sha, promoted: false };
  } catch (error) {
    const result = {
      sha: 'unknown',
      promoted: false,
      error: error instanceof Error ? error.message : String(error),
    };
    try {
      const sha = releaseHead();
      writeAtomic(
        join(promotionDir(), `${sha}.json`),
        JSON.stringify({
          sha,
          status: 'failed',
          pid: process.pid,
          pid_start:
            inspectProcess(process.pid).state === 'online' ? inspectProcess(process.pid).start : '',
          host: hostname(),
          error: result.error,
          at: new Date().toISOString(),
        }) + '\n'
      );
      result.sha = sha;
    } catch {
      // A missing release ref is already preserved in result.error.
    }
    return result;
  }
}

const READ_ONLY = new Set([
  'help',
  'models',
  'wait',
  'status',
  'brief',
  'report',
  'health',
  'quota',
]);

/** Fence production writes by the identity of the checkout executing this CLI. */
export function assertEngineAccess(argv: string[]): void {
  const canonical = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  const defaults = join(process.env.HOME ?? homedir(), '.superagent');
  const state = home();
  const saProduction = canonical(state.sa) === canonical(defaults);
  const archonProduction = canonical(state.archon) === canonical(join(defaults, 'archon'));
  if (!saProduction && !archonProduction) return;
  const engineSa = saProduction ? state.sa : defaults;
  const current = currentEngineSnapshotAt(engineSa);
  if (!current) return;
  const running = runningEngineSnapshot();
  const verb = argv[0] ?? 'help';
  const mutatingRun = new Set(['resume', 'recover', 'decide', 'cancel', 'accept']);
  if (verb === 'land' && argv.includes('--apply')) mutatingRun.add('land');
  if (running === current) {
    const run = argv[1],
      path = run && join(home().sa, 'runs', `${run}.json`);
    if (mutatingRun.has(verb) && path && existsSync(path)) {
      const ledger = JSON.parse(readFileSync(path, 'utf8')) as { engine_snapshot?: string };
      const pinned = fixedEngineSnapshot(ledger),
        continuation =
          ['resume', 'recover'].includes(verb) || (verb === 'decide' && argv[2] === 'retry');
      if (!pinned || (resolve(pinned) !== running && !continuation))
        throw new Error(`engine snapshot unavailable; run superagent engine adopt ${run} <sha>`);
    }
    return;
  }
  const served = process.env.SA_SERVED_RUN;
  const isServedSnapshot = existsSync(
    join(engineSa, 'engine', 'receipts', `${basename(running)}.json`)
  );
  if (!isServedSnapshot)
    throw new Error('engine identity: candidate checkout cannot access production state');
  if (!served) throw new Error('engine identity: non-current snapshot requires SA_SERVED_RUN');
  const requested =
    verb === 'supervise-tick' && argv.includes('--no-global')
      ? argv.flatMap((arg, index) => (arg === '--runs' ? [argv[index + 1]] : [])).filter(Boolean)
      : [argv[1]];
  const runVerbs = new Set([
    ...READ_ONLY,
    'resume',
    'recover',
    'decide',
    'land',
    'cancel',
    'accept',
    'supervise-tick',
  ]);
  if (
    !runVerbs.has(verb) ||
    !requested.length ||
    requested.some(id => id !== served && verb !== 'supervise-tick')
  )
    throw new Error('engine identity: non-current snapshot cannot execute an unscoped write');
  for (const id of requested) {
    const ledger = JSON.parse(readFileSync(join(home().sa, 'runs', `${id}.json`), 'utf8')) as {
      engine_snapshot?: string;
    };
    const pinned = fixedEngineSnapshot(ledger);
    if (!pinned || resolve(pinned) !== running)
      throw new Error('engine identity: SA_SERVED_RUN snapshot mismatch');
  }
}

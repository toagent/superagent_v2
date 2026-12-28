import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { lock, QUERY_TIMEOUT_MS } from './archon';
import { diffHash } from '../templates/.archon/scripts/sa-check';
import type { PublishReceipt, PublishResult, SyncResult } from './contract';
import { readJson } from './ledger';
import { mergirafMergeConfig } from './mergiraf';

export { mergirafMergeConfig } from './mergiraf';
export type { PublishReceipt, PublishResult, SyncResult } from './contract';

/** Fixed codes are safe for intervention persistence; diagnostics stay in message. */
export class LandError extends Error {
  constructor(code: 'delivery_git_failed' | 'git_failed', message: string) {
    super(message);
    this.name = `land_${code}`;
  }
}

export interface DeliveryTarget {
  checkout: string;
  branch: string;
  head: string;
  /** Default delivery must update the pinned checkout with its branch. */
  require_checkout?: true;
}

export interface DeliveryReceipt {
  task: string;
  source: string;
  target: DeliveryTarget;
  contract: string;
  evidence: string;
  accepted: string;
  reused?: { paths: string[]; tree: string };
  integrated: string;
  target_tip: string;
  status: 'manual_push';
  push: string;
}

export type DeliveryOutcome =
  | DeliveryReceipt
  | (Omit<DeliveryReceipt, 'accepted' | 'target_tip' | 'status'> & {
      status: 'unknown';
      reason: string;
    });

/** Capture the immutable target identity stored in a run ledger. */
export function captureDelivery(checkout: string): DeliveryTarget {
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', '-C', checkout, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (result.exitCode !== 0)
      throw new LandError('delivery_git_failed', `delivery: ${result.stderr.toString().trim()}`);
    return result.stdout.toString().replace(/\n$/, '');
  };
  const ref = git('symbolic-ref', 'HEAD');
  return {
    checkout: realpathSync(git('rev-parse', '--show-toplevel')),
    branch: ref.replace(/^refs\/heads\//, ''),
    head: git('rev-parse', ref),
  };
}

const WORKTREE_SHARED_EXCLUDES = [
  'node_modules',
  'node_modules/',
  '.venv',
  '.venv/',
  'venv',
  'venv/',
] as const;

function appendCommonExclude(repo: string, entries: readonly string[]): void {
  const result = Bun.spawnSync(
    ['git', '-C', repo, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'],
    { stdout: 'pipe', stderr: 'pipe', timeout: QUERY_TIMEOUT_MS }
  );
  if (result.exitCode !== 0)
    throw new LandError('git_failed', 'worktree: cannot resolve common info/exclude');
  const file = result.stdout.toString().replace(/\n$/, '');
  const patterns = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
  const missing = entries.filter(pattern => !patterns.includes(pattern));
  if (missing.length) {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `\n${missing.join('\n')}\n`);
  }
}

/** Shared Git metadata keeps linked index and dependency directories out of worktree clean checks. */
export function excludeWorktreeSharedPaths(repo: string): void {
  appendCommonExclude(repo, WORKTREE_SHARED_EXCLUDES);
}

// prettier-ignore
export function checkoutChanges(checkout: string): string[] {
  const p = Bun.spawnSync(['git', '-C', checkout, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { stdout: 'pipe', stderr: 'pipe', timeout: QUERY_TIMEOUT_MS });
  if (p.exitCode !== 0) throw new LandError('git_failed', `land: ${p.stderr.toString().trim()}`);
  const records = p.stdout.toString().split('\0'), paths: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const row = records[i]; if (!row) continue;
    paths.push(`${row.startsWith('??') ? 'untracked' : 'tracked'}: ${JSON.stringify(row.slice(3))}`);
    if (/[RC]/.test(row.slice(0, 2))) i++;
  }
  return paths;
}

export const integrationLockTimeout = (): number =>
  (process.env.NODE_ENV === 'test' && Number(process.env.SA_INTEGRATION_LOCK_TIMEOUT_MS)) ||
  20 * 60_000;

export const INTEGRATION_RECLAIM_TIMEOUT_MS = 10 * 60_000;
// Covers both reclaim waits and two bounded Git passes when reauthorization retries publish.
export const integrationNodeTimeout = (): number =>
  integrationLockTimeout() + 2 * INTEGRATION_RECLAIM_TIMEOUT_MS + 30 * QUERY_TIMEOUT_MS;

export const integrationLockPath = (commonDir: string, branch: string): string =>
  join(commonDir, `sa-land-${createHash('sha256').update(branch).digest('hex')}.lock`);

export const targetCheckout = (worktrees: string, branch: string): string | undefined =>
  worktrees
    .split('\0\0')
    .find(record => record.split('\0').includes(`branch refs/heads/${branch}`))
    ?.split('\0')
    .find(line => line.startsWith('worktree '))
    ?.slice(9);

export interface PublishRun {
  worktree: string;
  target: Omit<DeliveryTarget, 'head'> & { head?: string };
  task: string;
  contract: string;
  evidence: string;
  receipt: string;
  review:
    | { required: false }
    | { required: true; reviewed_head: string; reviewed_diff_hash: string };
  /** Revalidates owner/generation immediately before the ref mutation and receipt write. */
  fence: () => void;
  /** Optional transport allowlist inherited by hooks on the ref mutation. */
  gitAllowProtocol?: string;
  /** Enable in-memory disjoint merge fast-forward when target advanced (defaults to Boolean(process.env.INPUTS_RUN)). */
  fastDisjointTrain?: boolean;
}

export interface PublishExpected {
  target_tip: string;
}

export class IntegrationError extends Error {
  constructor(
    public readonly code:
      | 'git_failed'
      | 'git_lock_held'
      | 'reclaim_pending'
      | 'lock_timeout'
      | 'publish_outcome_unknown',
    message: string
  ) {
    super(message);
    this.name = `integration_${code}`;
  }
}

const worktreeIndexLock = (cwd: string): string | undefined => {
  const dotGit = join(cwd, '.git');
  if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return;
  const match = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'));
  return match ? join(realpathSync(resolve(cwd, match[1])), 'index.lock') : undefined;
};

const gitResult = (cwd: string, args: string[]) => {
  const started = Date.now();
  const run = () =>
    Bun.spawnSync(['git', '-C', cwd, ...args], {
      env: process.env,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: QUERY_TIMEOUT_MS,
    });
  let result = run();
  const lockPath = worktreeIndexLock(cwd);
  if (
    result.exitCode === 0 ||
    !lockPath ||
    !existsSync(lockPath) ||
    !result.stderr.toString().includes(lockPath)
  )
    return result;

  const lsof = Bun.which('lsof', { PATH: process.env.PATH });
  if (!lsof)
    throw new IntegrationError(
      'git_lock_held',
      `git lock ${lockPath}; holder unknown (lsof unavailable)`
    );
  const holders = Bun.spawnSync([lsof, '-t', lockPath], { stdout: 'pipe', stderr: 'pipe' });
  const pids = holders.stdout.toString().trim().split(/\s+/).filter(Boolean);
  if (holders.exitCode === 0 && pids.length)
    throw new IntegrationError(
      'git_lock_held',
      `git lock ${lockPath}; holder pid ${pids.join(',')}`
    );
  const artifacts = process.env.ARTIFACTS_DIR;
  if (
    holders.exitCode !== 1 ||
    holders.stderr.length > 0 ||
    statSync(lockPath).mtimeMs >= started ||
    !artifacts ||
    !existsSync(artifacts)
  )
    throw new IntegrationError('git_lock_held', `git lock ${lockPath}; holder unknown`);

  renameSync(
    lockPath,
    join(realpathSync(artifacts), `stale-index-lock-${String(started)}-${String(process.pid)}`)
  );
  result = run();
  return result;
};

const gitFailure = (args: string[], result: ReturnType<typeof gitResult>): IntegrationError => {
  const excerpt = (output: Uint8Array): string => {
    const text = Buffer.from(output).toString().trim();
    return text.length > 4000 ? `${text.slice(0, 4000)}...` : text || '(empty)';
  };
  return new IntegrationError(
    'git_failed',
    `git ${args.join(' ')} failed with exit code ${String(result.exitCode)}\nstderr:\n${excerpt(result.stderr)}\nstdout:\n${excerpt(result.stdout)}`
  );
};

const git = (cwd: string, ...args: string[]): string => {
  const result = gitResult(cwd, args);
  if (result.exitCode !== 0) throw gitFailure(args, result);
  return result.stdout.toString().trimEnd();
};

export function captureRunDelivery(repo: string, explicit?: string): DeliveryTarget {
  if (explicit === undefined) {
    const first = git(repo, 'worktree', 'list', '--porcelain', '-z').split('\0', 1)[0];
    return { ...captureDelivery(first.slice('worktree '.length)), require_checkout: true };
  }
  if (!isAbsolute(explicit))
    throw new Error('plan invalid: delivery_checkout must be an absolute path');
  const target = captureDelivery(explicit);
  const commonDir = (path: string): string =>
    realpathSync(git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  if (target.checkout !== realpathSync(explicit) || commonDir(target.checkout) !== commonDir(repo))
    throw new Error(
      'plan invalid: delivery_checkout must be a checkout root in the same repository'
    );
  return target;
}

const gitBytes = (cwd: string, ...args: string[]): Buffer => {
  const result = gitResult(cwd, args);
  if (result.exitCode !== 0) throw gitFailure(args, result);
  return result.stdout;
};

const diffBytes = (cwd: string, base: string, head: string): Buffer =>
  gitBytes(
    cwd,
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--binary',
    '--find-renames',
    base,
    head,
    '--'
  );

const normalizedChange = (diff: Buffer): string => {
  const kept: string[] = [];
  let hunk = false,
    binary = false;
  for (const line of diff.toString().split('\n')) {
    if (line.startsWith('diff --git ')) {
      hunk = false;
      binary = false;
      kept.push(line);
    } else if (line.startsWith('@@')) hunk = true;
    else if (line === 'GIT binary patch') {
      binary = true;
      kept.push(line);
    } else if (
      binary ||
      (hunk && /^[+-]/.test(line)) ||
      line === '\\ No newline at end of file' ||
      /^(?:old mode|new mode|new file mode|deleted file mode|similarity index|rename from|rename to|copy from|copy to|Binary files )/.test(
        line
      )
    )
      kept.push(line);
  }
  return kept.join('\n');
};

const OID_RE = /^[0-9a-f]{40,64}$/;

export type InMemoryMergeTreeResult =
  | { clean: true; treeSha: string }
  | { clean: false; files: string[] };

export function inMemoryMergeTree(
  repo: string,
  baseOrHead: string,
  otherRef: string
): InMemoryMergeTreeResult {
  const args = [
    'merge-tree',
    '--write-tree',
    '--no-messages',
    '--name-only',
    '-z',
    baseOrHead,
    otherRef,
  ];
  const result = gitResult(repo, args);
  const parts = result.stdout.toString().split('\0').filter(Boolean);
  const treeSha = parts[0] ?? '';
  if (result.exitCode === 0 && OID_RE.test(treeSha)) return { clean: true, treeSha };
  if (result.exitCode === 1 && OID_RE.test(treeSha) && parts.length > 1)
    return { clean: false, files: [...new Set(parts.slice(1))] };
  throw gitFailure(args, result);
}

const hasCommit = (cwd: string, oid: string): boolean =>
  gitResult(cwd, ['cat-file', '-e', `${oid}^{commit}`]).exitCode === 0;

const changedFiles = (cwd: string, base: string, tip: string): string[] =>
  git(cwd, 'diff', '--name-only', '-z', base, tip).split('\0').filter(Boolean);

const tryFastDisjointMerge = (
  repo: string,
  ref: string,
  branch: string,
  targetTip: string,
  expectedTip: string,
  run: PublishRun
): { source: string; merged: string } | undefined => {
  const head = git(run.worktree, 'rev-parse', 'HEAD');
  if (
    head === expectedTip ||
    gitResult(repo, ['merge-base', '--is-ancestor', expectedTip, targetTip]).exitCode !== 0 ||
    gitResult(run.worktree, ['merge-base', '--is-ancestor', expectedTip, head]).exitCode !== 0
  )
    return undefined;
  if (!hasCommit(run.worktree, targetTip)) {
    const f = gitResult(run.worktree, ['fetch', '--quiet', '--no-tags', repo, ref]);
    if (f.exitCode !== 0 || !hasCommit(run.worktree, targetTip)) return undefined;
  }
  if (!hasCommit(repo, head)) {
    const f = gitResult(repo, ['fetch', '--quiet', '--no-tags', run.worktree, 'HEAD']);
    if (f.exitCode !== 0 || !hasCommit(repo, head)) return undefined;
  }
  const upstream = new Set(changedFiles(repo, expectedTip, targetTip));
  if (changedFiles(run.worktree, expectedTip, head).some(file => upstream.has(file)))
    return undefined;
  let merged: InMemoryMergeTreeResult;
  try {
    merged = inMemoryMergeTree(repo, head, targetTip);
  } catch {
    return undefined;
  }
  if (!merged.clean) return undefined;
  const commitArgs = [
    'commit-tree',
    merged.treeSha,
    '-p',
    head,
    '-p',
    targetTip,
    '-m',
    `Merge ${branch} (${targetTip.slice(0, 9)}) into ${run.task}`,
  ];
  let committed = gitResult(repo, commitArgs);
  if (committed.exitCode !== 0)
    committed = gitResult(repo, [
      '-c',
      'user.name=superagent',
      '-c',
      'user.email=superagent@local',
      ...commitArgs,
    ]);
  const mergedHead = committed.exitCode === 0 ? committed.stdout.toString().trim() : '';
  return OID_RE.test(mergedHead) ? { source: head, merged: mergedHead } : undefined;
};

export interface MergeTrainLane {
  id: string;
  head: string;
}
export interface RejectedTrainLane extends MergeTrainLane {
  files: string[];
}
export interface BisectMergeTrainPlan {
  accepted: MergeTrainLane[];
  rejected: RejectedTrainLane[];
  treeSha: string;
  tip: string;
  splits: number;
}

export function planBisectMergeTrain(
  repo: string,
  targetTip: string,
  lanes: readonly MergeTrainLane[]
): BisectMergeTrainPlan {
  const baseTree = git(repo, 'rev-parse', `${targetTip}^{tree}`);
  if (!lanes.length)
    return { accepted: [], rejected: [], treeSha: baseTree, tip: targetTip, splits: 0 };
  type Step = { ok: true; tip: string; treeSha: string } | { ok: false; files: string[] };
  const cache = new Map<string, Step>();
  const mergeOne = (base: string, lane: MergeTrainLane): Step => {
    const key = `${base}:${lane.head}`,
      hit = cache.get(key);
    if (hit) return hit;
    const merged = inMemoryMergeTree(repo, base, lane.head);
    const step: Step = merged.clean
      ? {
          ok: true,
          treeSha: merged.treeSha,
          tip: git(
            repo,
            '-c',
            'user.name=superagent',
            '-c',
            'user.email=superagent@local',
            'commit-tree',
            merged.treeSha,
            '-p',
            base,
            '-p',
            lane.head,
            '-m',
            `train: ${lane.id}`
          ),
        }
      : { ok: false, files: merged.files };
    cache.set(key, step);
    return step;
  };
  const tryBatch = (base: string, tree: string, batch: readonly MergeTrainLane[]): Step => {
    let tip = base,
      treeSha = tree;
    for (const lane of batch) {
      const step = mergeOne(tip, lane);
      if (!step.ok) return step;
      tip = step.tip;
      treeSha = step.treeSha;
    }
    return { ok: true, tip, treeSha };
  };
  let splits = 0;
  const bisect = (
    base: string,
    tree: string,
    batch: readonly MergeTrainLane[]
  ): {
    accepted: MergeTrainLane[];
    rejected: RejectedTrainLane[];
    tip: string;
    treeSha: string;
  } => {
    if (!batch.length) return { accepted: [], rejected: [], tip: base, treeSha: tree };
    const attempt = tryBatch(base, tree, batch);
    if (attempt.ok)
      return { accepted: [...batch], rejected: [], tip: attempt.tip, treeSha: attempt.treeSha };
    if (batch.length === 1)
      return {
        accepted: [],
        rejected: [{ ...batch[0], files: attempt.files }],
        tip: base,
        treeSha: tree,
      };
    splits++;
    const mid = Math.ceil(batch.length / 2);
    const left = bisect(base, tree, batch.slice(0, mid));
    const right = bisect(left.tip, left.treeSha, batch.slice(mid));
    return {
      accepted: [...left.accepted, ...right.accepted],
      rejected: [...left.rejected, ...right.rejected],
      tip: right.tip,
      treeSha: right.treeSha,
    };
  };
  return { ...bisect(targetTip, baseTree, lanes), splits };
}

const conflicts = (worktree: string): string[] =>
  git(worktree, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);

export function sync(
  worktree: string,
  target: Pick<DeliveryTarget, 'checkout' | 'branch'>
): SyncResult {
  git(worktree, 'fetch', '--quiet', '--no-tags', target.checkout, `refs/heads/${target.branch}`);
  const targetTip = git(worktree, 'rev-parse', 'FETCH_HEAD');
  const before = git(worktree, 'rev-parse', 'HEAD');
  if (gitResult(worktree, ['merge-base', '--is-ancestor', targetTip, before]).exitCode === 0)
    return {
      status: 'noop',
      target_tip: targetTip,
      merge_base: git(worktree, 'merge-base', before, targetTip),
      head: before,
    };

  const mergiraf = mergirafMergeConfig();
  if (!mergiraf.length && !checkoutChanges(worktree).length) {
    const probe = inMemoryMergeTree(worktree, before, targetTip);
    if (!probe.clean) return { status: 'conflict', target_tip: targetTip, files: probe.files };
  }

  const mergeArgs = [...mergiraf, 'merge', '--no-edit', targetTip];
  const merged = gitResult(worktree, mergeArgs);
  if (merged.exitCode !== 0) {
    const mergeHead = gitResult(worktree, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD']);
    if (mergeHead.exitCode !== 0) throw gitFailure(mergeArgs, merged);
    const files = conflicts(worktree);
    if (!files.length) throw gitFailure(mergeArgs, merged);
    git(worktree, 'merge', '--abort');
    return { status: 'conflict', target_tip: targetTip, files };
  }
  const head = git(worktree, 'rev-parse', 'HEAD');
  return {
    status: 'merged',
    target_tip: targetTip,
    merge_base: git(worktree, 'merge-base', head, targetTip),
    head,
  };
}

const writeReceipt = (file: string, receipt: PublishReceipt): void => {
  const temp = `${file}.${String(process.pid)}.tmp`;
  writeFileSync(temp, JSON.stringify(receipt, null, 2));
  renameSync(temp, file);
};

export function publish(run: PublishRun, expected: PublishExpected): PublishResult {
  const repo = realpathSync(run.target.checkout);
  const common = git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const lockfile = integrationLockPath(common, run.target.branch);
  let lease = lock(lockfile);
  const deadline = Date.now() + integrationLockTimeout();
  while (!lease.ok && Date.now() < deadline) {
    Bun.sleepSync(50);
    lease = lock(lockfile);
  }
  if (!lease.ok)
    throw new IntegrationError('lock_timeout', 'timed out waiting for integration lock');
  try {
    const { require_checkout, ...target } = run.target;
    const ref = `refs/heads/${target.branch}`;
    const switched = (): PublishResult | undefined => {
      if (!require_checkout) return undefined;
      const args = ['symbolic-ref', '--quiet', 'HEAD'];
      const current = gitResult(repo, args);
      if (current.exitCode !== 0 && current.exitCode !== 1) throw gitFailure(args, current);
      const branch = current.stdout.toString().trimEnd();
      if (branch === ref) return undefined;
      return {
        status: 'rejected',
        reason: 'target_switched',
        evidence: `expected branch ${target.branch}; current branch ${branch.replace(/^refs\/heads\//, '') || '(detached HEAD)'}`,
      };
    };
    const initialSwitch = switched();
    if (initialSwitch) return initialSwitch;
    const targetTip = git(repo, 'rev-parse', ref);
    let checkout: string | undefined;
    let sourceHead = '';
    let head = '';
    let fastMerged = false;
    if (targetTip !== expected.target_tip) {
      const fastEnabled =
        (run.fastDisjointTrain ?? Boolean(process.env.INPUTS_RUN)) && !run.review.required;
      if (!fastEnabled) return { status: 'advanced', target_tip: targetTip };
      checkout = require_checkout
        ? repo
        : targetCheckout(git(repo, 'worktree', 'list', '--porcelain', '-z'), target.branch);
      const targetChanged =
        !require_checkout &&
        checkout &&
        (realpathSync(checkout) !== repo || git(repo, 'symbolic-ref', 'HEAD') !== ref);
      const merged =
        !targetChanged && !(checkout && checkoutChanges(checkout).length)
          ? tryFastDisjointMerge(repo, ref, target.branch, targetTip, expected.target_tip, run)
          : undefined;
      if (!merged) return { status: 'advanced', target_tip: targetTip };
      sourceHead = merged.source;
      head = merged.merged;
      fastMerged = true;
    } else {
      checkout = require_checkout
        ? repo
        : targetCheckout(git(repo, 'worktree', 'list', '--porcelain', '-z'), target.branch);
      if (
        !require_checkout &&
        checkout &&
        (realpathSync(checkout) !== repo || git(repo, 'symbolic-ref', 'HEAD') !== ref)
      )
        return {
          status: 'rejected',
          reason: 'target_checkout_changed',
          evidence: `target branch is checked out at ${checkout}`,
        };
      if (checkout) {
        const paths = checkoutChanges(checkout);
        if (paths.length) return { status: 'dirty', paths };
      }
      sourceHead = git(run.worktree, 'rev-parse', 'HEAD');
      head = sourceHead;
    }
    const ancestor = Bun.spawnSync(
      ['git', '-C', repo, 'merge-base', '--is-ancestor', targetTip, head],
      { stdout: 'pipe', stderr: 'pipe', timeout: QUERY_TIMEOUT_MS }
    );
    if (ancestor.exitCode !== 0)
      return {
        status: 'rejected',
        reason: 'not_descendant',
        evidence:
          ancestor.exitCode === 1
            ? `${head} is not a descendant of ${targetTip}`
            : ancestor.stderr.toString().trim(),
      };
    let reviewPath = 'not_required';
    if (run.review.required) {
      const currentDiff = diffBytes(run.worktree, targetTip, 'HEAD');
      const currentDiffHash = diffHash(currentDiff);
      reviewPath = 'diff_hash';
      if (run.review.reviewed_diff_hash !== currentDiffHash) {
        if (!run.review.reviewed_head.trim())
          return {
            status: 'rejected',
            reason: 'review_stale',
            evidence: 'review=missing_head; review required without reviewed_head',
          };
        reviewPath = 'normalized_diff';
        const reviewedBase = git(run.worktree, 'merge-base', run.review.reviewed_head, targetTip);
        const reviewedDiff = diffBytes(run.worktree, reviewedBase, run.review.reviewed_head);
        if (
          diffHash(reviewedDiff) !== run.review.reviewed_diff_hash ||
          normalizedChange(reviewedDiff) !== normalizedChange(currentDiff)
        )
          return {
            status: 'rejected',
            reason: 'review_stale',
            evidence: 'review=normalized_diff; reviewed and current changes differ',
          };
      }
    }

    const pending = `${run.receipt}.pending`;
    const completed = head === targetTip ? readJson(run.receipt) : undefined;
    const previous = (completed ?? (head === targetTip ? readJson(pending) : undefined)) as
      | Partial<PublishReceipt>
      | undefined;
    const range = `${targetTip}..${head}`;
    const log = ['log', '--no-show-signature', '--no-notes', '-30', '--format=%H %s', range];
    const commits = git(repo, ...log)
      .split('\n')
      .filter(Boolean)
      .map(line => ({ sha: line.slice(0, 9), title: line.replace(/^[0-9a-f]+ ?/, '') }));
    const total =
      commits.length === 30 ? Number(git(repo, 'rev-list', '--count', range)) : commits.length;
    const receipt: PublishReceipt = {
      task: run.task,
      source: sourceHead,
      target,
      target_tip: targetTip,
      contract: run.contract,
      evidence: `review=${reviewPath}; artifacts=${run.evidence}`,
      integrated: head,
      commits,
      ...(total > commits.length ? { commit_count: total } : {}),
      status: 'published',
    };
    run.fence();
    // Preserve the original range if Git succeeds before the receipt can be finalized.
    if (head !== targetTip) writeReceipt(pending, receipt);
    const lateSwitch = switched();
    if (lateSwitch) return lateSwitch;
    if (
      previous?.status === 'published' &&
      previous.task === run.task &&
      previous.integrated === head &&
      previous.target?.checkout === target.checkout &&
      previous.target.branch === target.branch
    ) {
      if (!completed) renameSync(pending, run.receipt);
      return { status: 'published', receipt: previous as PublishReceipt };
    }
    if (head !== targetTip) {
      // An unoccupied ref touches no worktree or index; CAS plus the integration lock prevents races.
      const args = checkout ? ['merge', '--ff-only', head] : ['update-ref', ref, head, targetTip];
      const merged = Bun.spawnSync(['git', '-C', checkout ?? repo, ...args], {
        env:
          run.gitAllowProtocol === undefined
            ? undefined
            : { ...process.env, GIT_ALLOW_PROTOCOL: run.gitAllowProtocol },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: QUERY_TIMEOUT_MS,
      });
      if (merged.exitCode !== 0) {
        const current = git(repo, 'rev-parse', ref);
        if (current !== targetTip) return { status: 'advanced', target_tip: current };
        throw new IntegrationError('git_failed', merged.stderr.toString().trim());
      }
      if (git(repo, 'rev-parse', ref) !== head)
        throw new IntegrationError(
          'publish_outcome_unknown',
          'target ref does not match the published head'
        );
      renameSync(pending, run.receipt);
      if (fastMerged && !checkoutChanges(run.worktree).length) {
        if (!hasCommit(run.worktree, head))
          gitResult(run.worktree, ['fetch', '--quiet', '--no-tags', repo, ref]);
        gitResult(run.worktree, ['merge', '--ff-only', head]);
      }
    } else writeReceipt(run.receipt, receipt);
    return { status: 'published', receipt };
  } finally {
    lease.release();
  }
}

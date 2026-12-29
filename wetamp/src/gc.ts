import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  lstatSync,
  readdirSync,
  rmdirSync,
  rmSync,
  statSync,
  type Stats,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { isPathInside } from '@archon/paths';
import { openSqliteLeaseDatabase } from '@archon/core/workflows/sqlite-lease-store';
// prettier-ignore
import { archonJson, getRun, lock, QUERY_TIMEOUT_MS, reportRunRevisions, runProjections, runStatuses, type RunView } from './archon';
import { home, writeAtomic } from './config';
import {
  artifactsOf,
  consoleLaunchdPlist,
  ledgerIds,
  ledgerPath,
  loadLedger,
  updateLedger,
  type Ledger,
} from './cli';
import type { Plan } from './plan';
import { makeWritable, removeTreeForce, runningEngineSnapshot } from './engine';
import { inspectProcess } from './launcher';
import { alive, parseJobRecord } from './jobs';
import { createRequire } from 'node:module';
import { containsDelivery } from './reclaim';
import { HEARTBEAT_TTL_MS } from './heartbeat';
export interface ScratchAction {
  path: string;
  action: 'removed' | 'skipped' | 'would_remove';
  reason: string;
}
const scratch = createRequire(import.meta.url)('../hooks/scratch.cjs') as {
  sessionScratch: () => {
    clean: (
      session: string | undefined,
      dryRun: boolean,
      referenced: (path: string) => boolean
    ) => ScratchAction[];
  };
  engineProbeRoot: () => string;
};
const { abandoned } = createRequire(import.meta.url)('../hooks/coord.cjs') as {
  abandoned: (ledger: Ledger) => boolean;
};
export function scratchClean(session?: string, dryRun = false): ScratchAction[] {
  let ledgers: Ledger[] | undefined;
  const cachedPlans = new Map<string, string[]>();
  let statuses: Map<string, RunView['status']> | null = null;
  try {
    statuses = runStatuses();
  } catch {
    statuses = null;
  }
  return scratch.sessionScratch().clean(session, dryRun, path =>
    (ledgers ??= ledgerIds().map(loadLedger)).some(l => {
      // l.plan keeps the launch argument verbatim; a relative one only resolves in the launch
      // cwd, so the absolute gen copy (same parsed plan) stands in for it.
      const plans = [
        ...new Set([join(l.gen_dir, 'plan.json'), ...(isAbsolute(l.plan) ? [l.plan] : [])]),
      ];
      let texts = cachedPlans.get(l.run_id);
      if (!texts) {
        texts = plans.flatMap(file => {
          try {
            return [readFileSync(file, 'utf8')];
          } catch (e) {
            if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return [];
            throw e;
          }
        });
        cachedPlans.set(l.run_id, texts);
      }
      if (texts.length && !texts.some(text => text.includes(path))) return false;
      const status = statuses?.get(l.archon_run_id) ?? getRun(l.archon_run_id, l.repo).status;
      return !['completed', 'failed', 'cancelled'].includes(status);
    })
  );
}

export interface GcAction {
  run_id: string;
  object:
    | 'run'
    | 'worktree'
    | 'branch'
    | 'gen'
    | 'engine'
    | 'live'
    | 'job'
    | 'supervise_lock'
    | 'engine_verify'
    | 'plan'
    | 'test_cas';
  action: 'removed' | 'skipped' | 'would_remove';
  reason: string;
  path?: string;
  at?: string;
  record_error?: string;
}

const JOB_RETENTION_MS = 14 * 24 * 60 * 60_000;
function collectJobs(dryRun: boolean, now = Date.now()): GcAction[] {
  const dir = join(home().sa, 'jobs'),
    archive = join(dir, 'archive'),
    actions: GcAction[] = [];
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return actions;
  const guard = dryRun ? undefined : lock(join(dir, 'archive.lock'));
  if (guard?.ok === false) return actions;
  try {
    const months = new Map<
      string,
      {
        job: ReturnType<typeof parseJobRecord>;
        stat: Stats;
        action: GcAction & { path: string; at: string };
      }[]
    >();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(dir, entry.name);
      try {
        const stat = lstatSync(path);
        if (!stat.isFile()) continue;
        const job = parseJobRecord(readFileSync(path, 'utf8'));
        if (
          !job.id ||
          job.id !== basename(entry.name, '.json') ||
          !['done', 'failed', 'lost'].includes(job.state) ||
          job.worktree ||
          !Number.isSafeInteger(job.wrapper_pid) ||
          job.wrapper_pid <= 0 ||
          !Number.isSafeInteger(job.pid) ||
          job.pid < 0
        )
          continue;
        const at = Date.parse(job.ended_at ?? '') || stat.mtimeMs;
        if (
          at >= now - JOB_RETENTION_MS ||
          alive(job.wrapper_pid) ||
          (job.pid > 0 && alive(job.pid))
        )
          continue;
        const action = {
          run_id: job.id,
          object: 'job',
          action: 'would_remove',
          reason: 'terminal job older than 14 days',
          path,
          at: new Date(at).toISOString(),
        } satisfies GcAction;
        if (dryRun) actions.push(action);
        else {
          const month = action.at.slice(0, 7);
          const entries = months.get(month) ?? [];
          entries.push({ job, stat, action });
          months.set(month, entries);
        }
      } catch {
        // Invalid or concurrently removed records never enter the archive.
      }
    }
    if (months.size) {
      mkdirSync(archive, { recursive: true, mode: 0o700 });
      if (!lstatSync(archive).isDirectory()) throw new Error('job archive is not a directory');
    }
    for (const [month, entries] of months) {
      const file = join(archive, `${month}.jsonl`);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw new Error('job archive is not a regular file');
      const previous = stat ? readFileSync(file, 'utf8').trimEnd() : '';
      const seen = new Set(
        previous ? previous.split('\n').map(line => parseJobRecord(line).id) : []
      );
      const added = entries.filter(({ job }) => !seen.has(job.id));
      // Commit the whole month's additions before unlinking any source. A retry sees the same IDs.
      if (added.length)
        writeAtomic(
          file,
          [previous, ...added.map(({ job }) => JSON.stringify(job))].filter(Boolean).join('\n') +
            '\n'
        );
      for (const { action, stat } of entries) {
        const current = lstatSync(action.path, { throwIfNoEntry: false });
        if (
          current?.ino !== stat.ino ||
          current.mtimeMs !== stat.mtimeMs ||
          current.size !== stat.size
        )
          continue;
        rmSync(action.path);
        actions.push({ ...action, action: 'removed' });
      }
    }
  } catch (e) {
    actions.push({ run_id: '*', object: 'job', action: 'skipped', reason: String(e), path: dir });
  } finally {
    guard?.release();
  }
  return actions;
}

function collectLive(dryRun: boolean, now = Date.now()): GcAction[] {
  const dir = join(home().sa, 'live'),
    processes = new Map<number, ReturnType<typeof inspectProcess>>();
  let names: string[];
  try {
    names = readdirSync(dir).filter(name => name.endsWith('.json'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    return [{ run_id: '*', object: 'live', action: 'skipped', reason: String(error), path: dir }];
  }
  return names.flatMap(name => {
    const path = join(dir, name);
    try {
      const before = lstatSync(path);
      if (!before.isFile()) return [];
      const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      const at = typeof record.at === 'string' ? Date.parse(record.at) : NaN;
      if (!Number.isFinite(at) || now - at <= HEARTBEAT_TTL_MS) return [];
      if (
        record.host !== hostname() ||
        typeof record.pid !== 'number' ||
        typeof record.pid_start !== 'string' ||
        !record.pid_start
      )
        return [];
      let process = processes.get(record.pid);
      if (!process) {
        process = inspectProcess(record.pid);
        processes.set(record.pid, process);
      }
      if (
        process.state !== 'offline' &&
        (process.state !== 'online' || process.start === record.pid_start)
      )
        return [];
      const action: GcAction = {
        run_id: name,
        object: 'live',
        action: dryRun ? 'would_remove' : 'removed',
        reason: 'dead process heartbeat older than 1 hour',
        path,
        at: new Date(at).toISOString(),
      };
      if (!dryRun) {
        const current = lstatSync(path);
        if (
          current.ino !== before.ino ||
          current.mtimeMs !== before.mtimeMs ||
          current.size !== before.size
        )
          return [];
        rmSync(path);
      }
      return [action];
    } catch {
      return [];
    }
  });
}

class GcSkip extends Error {}
// prettier-ignore
function liveAdoptions(): Map<string, string> {
  const postgres = !!process.env.DATABASE_URL, path = postgres ? '' : join(home().archon, 'archon.db'); let rows: { id: string; status: RunView['status']; adopted_from_run_id: string | null }[];
  if (postgres || !existsSync(path)) { const result = archonJson(['workflow', 'runs', '--all', '--limit', String(2 ** 31 - 1), '--verbose']); if (!Array.isArray(result.runs)) throw new Error('archon workflow runs: invalid runs payload'); rows = result.runs as typeof rows; }
  else { const db = openSqliteLeaseDatabase(home().archon); try { rows = db.query<typeof rows[number], []>('SELECT id, status, adopted_from_run_id FROM remote_agent_workflow_runs').all(); } finally { db.close(); } }
  const parent = new Map(rows.flatMap(r => r.adopted_from_run_id ? [[r.id, r.adopted_from_run_id]] : [])), live = new Map<string, string>();
  for (const run of rows) if (!['completed', 'failed', 'cancelled'].includes(run.status)) for (let id = run.id, left = rows.length; left-- && (id = parent.get(id) ?? ''); ) live.set(id, run.id);
  return live;
}
type RepoState = [git: (...args: string[]) => string, trees: string[][], refs: string];
interface GcInput {
  fingerprint: string;
  rule_version: string;
  working_path: string;
}

const gcRuleVersion = (): string =>
  new Bun.CryptoHasher('sha256').update(readFileSync(import.meta.path)).digest('hex');

function consoleEngineSnapshot(engineRoot: string, configuredRoot: string) {
  const plist = consoleLaunchdPlist();
  if (!existsSync(plist)) return {};
  const cmd = ['plutil', '-extract', 'ProgramArguments', 'json', '-o', '-', plist];
  const parsed = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' });
  try {
    if (parsed.exitCode !== 0) throw new Error(parsed.stderr.toString().trim());
    const args = JSON.parse(parsed.stdout.toString()) as string[];
    for (const argument of args)
      for (const root of [engineRoot, configuredRoot]) {
        const absolute = resolve(argument),
          sha = absolute.startsWith(root + '/')
            ? absolute.slice(root.length + 1).split('/')[0]
            : '';
        if (/^[0-9a-f]{7,40}$/i.test(sha)) return { path: join(engineRoot, sha) };
      }
    return {};
  } catch (error) {
    return { error: String(error) };
  }
}
export function collectEngineSnapshots(dryRun: boolean): GcAction[] {
  const configuredRoot = resolve(home().sa, 'engine');
  if (!existsSync(configuredRoot)) return [];
  const skipped = (reason: string): GcAction[] => [
    { run_id: '*', object: 'engine', action: 'skipped', reason, path: configuredRoot },
  ];
  let held;
  try {
    held = lock(join(configuredRoot, 'engine.lock'));
  } catch (error) {
    return skipped(`engine.lock unavailable: ${String(error)}`);
  }
  if (!held.ok) return skipped('engine.lock held');
  try {
    return collectLockedEngineSnapshots(configuredRoot, dryRun);
  } finally {
    held.release();
  }
}

const STALE_FAILED_MS = 7 * 24 * 60 * 60_000;
function readReceipts(engineRoot: string): { sha: string; at: string }[] {
  const receiptRoot = join(engineRoot, 'receipts');
  return (
    existsSync(receiptRoot) ? readdirSync(receiptRoot).filter(file => file.endsWith('.json')) : []
  )
    .flatMap(file => {
      try {
        const value = JSON.parse(readFileSync(join(receiptRoot, file), 'utf8')) as {
          sha?: unknown;
          at?: unknown;
        };
        return typeof value.sha === 'string' && typeof value.at === 'string'
          ? [{ sha: value.sha, at: value.at }]
          : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.at.localeCompare(b.at));
}
function prefetchRunStatuses(hasLedgers: boolean): Map<string, RunView['status']> | null {
  if (!hasLedgers) return null;
  try {
    return runStatuses();
  } catch {
    return null;
  }
}
function isSettledLedger(
  ledger: Ledger,
  statuses: Map<string, RunView['status']> | null,
  now = Date.now()
): boolean {
  if (ledger.rejected === ledger.archon_run_id || abandoned(ledger) || !existsSync(ledger.repo))
    return true;
  try {
    const status =
      statuses?.get(ledger.archon_run_id) ?? getRun(ledger.archon_run_id, ledger.repo).status;
    if (['completed', 'cancelled'].includes(status)) return true;
    return (
      status === 'failed' && now - statSync(ledgerPath(ledger.run_id)).mtimeMs > STALE_FAILED_MS
    );
  } catch {
    return false;
  }
}

// prettier-ignore
function collectLockedEngineSnapshots(configuredRoot: string, dryRun: boolean): GcAction[] {
  let engineRoot: string, current: string;
  try {
    engineRoot = realpathSync(configuredRoot);
    current = realpathSync(join(configuredRoot, 'current'));
  } catch (error) {
    return [
      {
        run_id: '*',
        object: 'engine',
        action: 'skipped',
        reason: `engine identity unavailable: ${String(error)}`,
      },
    ];
  }
  const receipts = readReceipts(engineRoot);
  const currentSha = current.startsWith(engineRoot + '/')
    ? current.slice(engineRoot.length + 1)
    : undefined;
  if (!currentSha)
    return [
      {
        run_id: '*',
        object: 'engine',
        action: 'skipped',
        reason: 'current engine snapshot is outside engine root',
      },
    ];
  const consoleSnapshot = consoleEngineSnapshot(engineRoot, configuredRoot);
  if (consoleSnapshot.error) return [{ run_id: '*', object: 'engine', action: 'skipped', reason: `console plist unreadable; all engine snapshots retained: ${consoleSnapshot.error}` }];
  const previous = receipts.filter(value => value.sha !== currentSha).at(-1)?.sha;
  const ledgers: Ledger[] = [];
  for (const id of ledgerIds()) {
    try {
      ledgers.push(loadLedger(id));
    } catch (error) {
      return [
        {
          run_id: id,
          object: 'engine',
          action: 'skipped',
          reason: `ledger unreadable; all engine snapshots retained: ${String(error)}`,
        },
      ];
    }
  }
  const bootstrap = receipts.at(0)?.sha;
  const statuses = prefetchRunStatuses(ledgers.length > 0);
  return readdirSync(engineRoot, { withFileTypes: true }).flatMap(entry => {
    if (!entry.isDirectory() || !/^[0-9a-f]{7,40}$/i.test(entry.name)) return [];
    const path = join(engineRoot, entry.name);
    if (entry.name === currentSha || entry.name === previous) return [];
    if (path === consoleSnapshot.path) return [{ run_id: '*', object: 'engine', action: 'skipped', reason: 'console snapshot retained', path }];
    const references = ledgers.filter(ledger => {
      const pinned = ledger.engine_snapshot ?? (bootstrap && join(engineRoot, bootstrap));
      if (!pinned) return false;
      try {
        return realpathSync(pinned) === path;
      } catch {
        return resolve(pinned) === path;
      }
    });
    let reason = 'completed or rejected run snapshots';
    // prettier-ignore
    if (!references.length) {
      let marker: { status?: string; pid?: number; pid_start?: string; host?: string };
      try {
        marker = JSON.parse(readFileSync(join(engineRoot, 'promotions', `${entry.name}.json`), 'utf8')) as typeof marker;
      } catch {
        return [{ run_id: '*', object: 'engine', action: 'skipped', reason: 'unreferenced snapshot has no promotion record', path }];
      }
      if (marker.status === 'running') {
        const identity = marker.host === hostname() && typeof marker.pid === 'number' ? inspectProcess(marker.pid) : undefined;
        if (!identity || identity.state === 'unknown' || identity.state === 'online' && identity.start === marker.pid_start) return [];
      }
      reason = 'unreferenced promotion candidate';
    }
    for (const ledger of references) if (!isSettledLedger(ledger, statuses)) return [];
    const action: GcAction = {
      run_id: references.map(ledger => ledger.run_id).join(',') || '*',
      object: 'engine',
      action: dryRun ? 'would_remove' : 'removed',
      reason,
      path,
    };
    if (dryRun) return [action];
    try {
      if (lstatSync(path).isSymbolicLink()) throw new Error('engine snapshot symlink retained');
      makeWritable(path);
      const common = Bun.spawnSync(
        ['git', '-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
        { stdout: 'pipe', stderr: 'pipe', timeout: QUERY_TIMEOUT_MS }
      );
      if (common.exitCode === 0) {
        const removed = Bun.spawnSync(
          [
            'git',
            '--git-dir',
            common.stdout.toString().trim(),
            'worktree',
            'remove',
            '--force',
            path,
          ],
          { stdout: 'pipe', stderr: 'pipe', timeout: QUERY_TIMEOUT_MS }
        );
        if (removed.exitCode !== 0) throw new Error(removed.stderr.toString().trim());
      }
      rmSync(path, { recursive: true, force: true });
      return [action];
    } catch (error) {
      return [
        {
          ...action,
          action: 'skipped',
          reason: error instanceof Error ? error.message : String(error),
        },
      ];
    }
  });
}

// Only engine probe directories enter this path; run/user worktrees keep their existing guards.
// prettier-ignore
function collectProbe(path: string, id: string, dryRun: boolean, repo?: string, engine = false): GcAction {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error('probe symlink retained');
    if (!repo && !engine) {
      const status = Bun.spawnSync(
        ['git', '-C', path, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
        { stdout: 'pipe', stderr: 'pipe', timeout: QUERY_TIMEOUT_MS }
      );
      // Legacy probes have no run ledger: retain anything except clean trees or tracked deletions.
      if (
        status.exitCode !== 0 ||
        status.stdout
          .toString()
          .split('\0')
          .filter(Boolean)
          .some(row => ![' D ', 'D  '].includes(row.slice(0, 3)))
      )
        throw new Error('legacy probe is not clean or tracked-deletions-only');
    }
    if (!dryRun) {
      makeWritable(path);
      const options = { stdout: 'pipe', stderr: 'pipe', timeout: QUERY_TIMEOUT_MS } as const;
      const common = Bun.spawnSync(
        ['git', '-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
        options
      );
      const owner = repo
        ? ['-C', repo]
        : common.exitCode === 0
          ? ['--git-dir', common.stdout.toString().trim()]
          : [];
      if (owner.length && common.exitCode === 0) {
        const removed = Bun.spawnSync(
          ['git', ...owner, 'worktree', 'remove', '--force', path],
          options
        );
        if (removed.exitCode !== 0) throw new Error(removed.stderr.toString());
      }
      rmSync(path, { recursive: true, force: true });
    }
    return {
      run_id: id,
      object: 'worktree',
      action: dryRun ? 'would_remove' : 'removed',
      reason: engine ? 'stale engine probe' : 'terminal probe',
      path,
    };
  } catch (e) {
    return { run_id: id, object: 'worktree', action: 'skipped', reason: String(e), path };
  }
}

const GEN_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const SUPERVISE_LOCK_RETENTION_MS = 24 * 60 * 60_000;
export const ENGINE_VERIFY_RETENTION_MS = 24 * 60 * 60_000;
export const ENGINE_PROMOTION_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const PLAN_RETENTION_MS = GEN_RETENTION_MS;
export const TEST_CAS_RETENTION_MS = 7 * 24 * 60 * 60_000;

const latestMtimeMs = (path: string, st: { mtimeMs: number; isDirectory(): boolean }): number => {
  let latest = st.mtimeMs;
  if (!st.isDirectory()) return latest;
  for (const child of readdirSync(path)) {
    try {
      latest = Math.max(latest, lstatSync(join(path, child)).mtimeMs);
    } catch {
      /* ignore */
    }
  }
  return latest;
};
const overlapsRef = (path: string, refs: string[]): boolean =>
  refs.some(ref => isPathInside(path, ref, { includeRoot: true }) || isPathInside(ref, path));

export function collectSuperviseLocks(dryRun: boolean, now = Date.now()): GcAction[] {
  const out: GcAction[] = [],
    root = resolve(home().sa);
  try {
    if (!existsSync(root)) return out;
    if (lstatSync(root).isSymbolicLink()) throw new Error('superagent home symlink retained');
    const saRoot = realpathSync(root);
    const sanitize = (name: string): string => name.replaceAll(/[^0-9A-Za-z.-]/g, '_');
    const keep = new Set<string>([sanitize(basename(runningEngineSnapshot()))]);
    const engineDir = join(saRoot, 'engine');
    if (existsSync(engineDir) && !lstatSync(engineDir).isSymbolicLink()) {
      const engineRoot = realpathSync(engineDir);
      try {
        keep.add(sanitize(basename(realpathSync(join(engineRoot, 'current')))));
      } catch {
        /* ignore */
      }
      for (const e of readdirSync(engineRoot, { withFileTypes: true }))
        if (e.isDirectory()) keep.add(sanitize(e.name));
      const c = consoleEngineSnapshot(engineRoot, engineDir);
      if (c.path) keep.add(sanitize(basename(c.path)));
    }
    for (const entry of readdirSync(saRoot, { withFileTypes: true })) {
      if (entry.name === 'supervise.lock') continue;
      const match = /^supervise\.(.+)\.lock$/.exec(entry.name);
      if (!match) continue;
      const path = resolve(saRoot, entry.name);
      let action: GcAction['action'] = 'skipped',
        reason = '';
      try {
        if (!isPathInside(saRoot, path)) throw new Error('supervise lock outside root');
        const before = lstatSync(path);
        if (before.isSymbolicLink()) reason = 'supervise lock symlink retained';
        else if (!before.isFile()) continue;
        else if (keep.has(match[1])) reason = 'active engine snapshot lock retained';
        else if (now - before.mtimeMs <= SUPERVISE_LOCK_RETENTION_MS)
          reason = 'supervise lock younger than 24 hours';
        else {
          const raw = readFileSync(path, 'utf8').trim();
          if (raw) {
            const holder = JSON.parse(raw) as { pid?: unknown; host?: unknown };
            if (typeof holder.host === 'string' && holder.host !== hostname())
              reason = 'supervise lock owned by another host';
            else if (
              typeof holder.pid === 'number' &&
              inspectProcess(holder.pid).state !== 'offline'
            )
              reason = 'supervise lock process still active';
          }
          if (!reason && !dryRun) {
            const held = lock(path);
            if (!held.ok) reason = 'supervise lock held';
            else
              try {
                const cur = lstatSync(path);
                if (!cur.isFile() || cur.ino !== before.ino)
                  reason = 'supervise lock changed concurrently';
                else rmSync(path, { force: true });
              } finally {
                held.release();
              }
          }
          if (!reason) {
            action = dryRun ? 'would_remove' : 'removed';
            reason = 'stale supervise lock older than 24 hours';
          }
        }
      } catch (e) {
        reason = String(e);
      }
      out.push({ run_id: entry.name, object: 'supervise_lock', action, reason, path });
    }
  } catch (e) {
    out.push({
      run_id: '*',
      object: 'supervise_lock',
      action: 'skipped',
      reason: String(e),
      path: root,
    });
  }
  return out;
}

function isActiveVerifyRecord(rec: Record<string, unknown>): boolean {
  if (rec.status !== 'running') return false;
  if (rec.host !== hostname() || typeof rec.pid !== 'number' || typeof rec.pid_start !== 'string')
    return true;
  const proc = inspectProcess(rec.pid);
  if (proc.state === 'unknown' || (proc.state === 'online' && proc.start === rec.pid_start))
    return true;
  if (typeof rec.pgid === 'number') {
    if (inspectProcess(rec.pgid).state !== 'offline') return true;
    try {
      process.kill(-rec.pgid, 0);
      return true;
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'ESRCH')) return true;
    }
  }
  return false;
}

export function collectEngineVerify(dryRun: boolean, now = Date.now()): GcAction[] {
  const configuredRoot = resolve(home().sa, 'engine'),
    verifyDir = join(configuredRoot, 'verify'),
    promosDir = join(configuredRoot, 'promotions');
  if (!existsSync(configuredRoot) || (!existsSync(verifyDir) && !existsSync(promosDir))) return [];
  const skipped = (reason: string, path = verifyDir): GcAction[] => [
    { run_id: '*', object: 'engine_verify', action: 'skipped', reason, path },
  ];
  const scan = (): GcAction[] => {
    const out: GcAction[] = [];
    if (lstatSync(configuredRoot).isSymbolicLink())
      return skipped('engine verify root symlink retained');
    const engineRoot = realpathSync(configuredRoot),
      activeShas = new Set<string>(),
      activeCheckouts: string[] = [],
      promos = join(engineRoot, 'promotions'),
      promosSafe =
        existsSync(promos) &&
        !lstatSync(promos).isSymbolicLink() &&
        isPathInside(engineRoot, realpathSync(promos));
    if (promosSafe) {
      for (const file of readdirSync(promos).filter(f => f.endsWith('.verify.json'))) {
        try {
          const rec = JSON.parse(readFileSync(join(promos, file), 'utf8')) as Record<
            string,
            unknown
          >;
          if (!isActiveVerifyRecord(rec)) continue;
          if (typeof rec.sha === 'string') activeShas.add(rec.sha);
          if (typeof rec.checkout === 'string')
            activeCheckouts.push(
              resolve(rec.checkout),
              ...(existsSync(rec.checkout) ? [realpathSync(rec.checkout)] : [])
            );
        } catch {
          activeShas.add(file.slice(0, -'.verify.json'.length));
        }
      }
    }
    if (existsSync(verifyDir)) {
      if (lstatSync(verifyDir).isSymbolicLink())
        out.push(...skipped('engine verify root symlink retained', verifyDir));
      else {
        const verifyRoot = realpathSync(verifyDir);
        if (!isPathInside(engineRoot, verifyRoot))
          out.push(...skipped('engine verify outside engine root', verifyRoot));
        else
          for (const entry of readdirSync(verifyRoot, { withFileTypes: true })) {
            const path = resolve(verifyRoot, entry.name);
            let action: GcAction['action'] = 'skipped',
              reason = '';
            try {
              if (!isPathInside(verifyRoot, path))
                throw new Error('engine verify path outside root');
              const st = lstatSync(path);
              if (st.isSymbolicLink()) reason = 'engine verify symlink retained';
              else if (activeShas.has(entry.name) || overlapsRef(path, activeCheckouts))
                reason = 'active engine verify retained';
              else if (now - latestMtimeMs(path, st) <= ENGINE_VERIFY_RETENTION_MS)
                reason = 'engine verify younger than 24 hours';
              else {
                if (!dryRun) removeTreeForce(path);
                action = dryRun ? 'would_remove' : 'removed';
                reason = 'stale engine verify older than 24 hours';
              }
            } catch (e) {
              reason = String(e);
            }
            out.push({ run_id: entry.name, object: 'engine_verify', action, reason, path });
          }
      }
    }
    if (existsSync(promos)) {
      if (lstatSync(promos).isSymbolicLink())
        out.push(...skipped('engine promotions root symlink retained', promos));
      else {
        const promosRoot = realpathSync(promos),
          consoleSnapshot = consoleEngineSnapshot(engineRoot, configuredRoot);
        if (!isPathInside(engineRoot, promosRoot))
          out.push(...skipped('engine promotions outside engine root', promosRoot));
        else if (consoleSnapshot.error)
          out.push(
            ...skipped(
              `console plist unreadable; promotion artifacts retained: ${consoleSnapshot.error}`,
              promosRoot
            )
          );
        else {
          let currentSha: string | undefined;
          try {
            const cur = realpathSync(join(configuredRoot, 'current'));
            if (cur.startsWith(engineRoot + '/')) currentSha = cur.slice(engineRoot.length + 1);
          } catch {
            /* current symlink optional when only verify/promotions exist */
          }
          const previous = readReceipts(engineRoot)
              .filter(v => v.sha !== currentSha)
              .at(-1)?.sha,
            consoleSha = consoleSnapshot.path ? basename(consoleSnapshot.path) : undefined,
            protectedShas = [currentSha, previous, consoleSha, ...activeShas]
              .filter((s): s is string => !!s)
              .map(s => s.toLowerCase());
          for (const entry of readdirSync(promosRoot, { withFileTypes: true })) {
            const name = entry.name,
              path = resolve(promosRoot, name);
            try {
              if (!isPathInside(promosRoot, path))
                throw new Error('engine promotion path outside root');
              const st = lstatSync(path);
              if (st.isSymbolicLink() || !st.isFile()) continue;
              const match = /^([0-9a-f]{7,40})(?:[.-]|$)/i.exec(name);
              if (!match) continue;
              const sha = match[1],
                lower = sha.toLowerCase();
              if (
                protectedShas.some(p => p === lower || p.startsWith(lower) || lower.startsWith(p))
              )
                continue;
              if (name.toLowerCase() === `${lower}.json` && existsSync(join(engineRoot, sha)))
                continue;
              if (now - st.mtimeMs <= ENGINE_PROMOTION_RETENTION_MS) continue;
              if (!dryRun) rmSync(path, { force: true });
              // prettier-ignore
              out.push({ run_id: name, object: 'engine_verify', action: dryRun ? 'would_remove' : 'removed', reason: 'stale engine promotion artifact older than 7 days', path });
            } catch (e) {
              out.push({
                run_id: name,
                object: 'engine_verify',
                action: 'skipped',
                reason: String(e),
                path,
              });
            }
          }
        }
      }
    }
    return out;
  };
  if (dryRun) {
    try {
      return scan();
    } catch (e) {
      return skipped(String(e));
    }
  }
  let held;
  try {
    held = lock(join(configuredRoot, 'engine.lock'));
  } catch (e) {
    return skipped(`engine.lock unavailable: ${String(e)}`, configuredRoot);
  }
  if (!held.ok) return skipped('engine.lock held', configuredRoot);
  try {
    return scan();
  } catch (e) {
    return skipped(String(e));
  } finally {
    held.release();
  }
}

export function collectTestCas(dryRun: boolean, now = Date.now()): GcAction[] {
  const out: GcAction[] = [],
    root = resolve(home().sa, 'cache', 'test-cas');
  try {
    if (!existsSync(root)) return out;
    if (lstatSync(root).isSymbolicLink()) throw new Error('test-cas root symlink retained');
    const casRoot = realpathSync(root);
    for (const entry of readdirSync(casRoot, { withFileTypes: true })) {
      const name = entry.name;
      // prettier-ignore
      if (!name.endsWith('.json') || name === 'test-timings.json' || name.startsWith('.key') || name.includes('.tmp')) continue;
      const path = resolve(casRoot, name);
      try {
        if (!isPathInside(casRoot, path)) throw new Error('test-cas path outside root');
        const st = lstatSync(path);
        if (!st.isFile() || now - st.mtimeMs <= TEST_CAS_RETENTION_MS) continue;
        if (!dryRun) rmSync(path, { force: true });
        // prettier-ignore
        out.push({ run_id: name, object: 'test_cas', action: dryRun ? 'would_remove' : 'removed', reason: 'test-cas entry older than 7 days', path });
      } catch (e) {
        out.push({ run_id: name, object: 'test_cas', action: 'skipped', reason: String(e), path });
      }
    }
  } catch (e) {
    out.push({ run_id: '*', object: 'test_cas', action: 'skipped', reason: String(e), path: root });
  }
  return out;
}

export function collectPlans(dryRun: boolean, now = Date.now()): GcAction[] {
  const out: GcAction[] = [],
    root = resolve(home().sa, 'plans');
  try {
    if (!existsSync(root)) return out;
    if (lstatSync(root).isSymbolicLink()) throw new Error('plans root symlink retained');
    const plansRoot = realpathSync(root),
      ledgers = ledgerIds().map(loadLedger),
      statuses = prefetchRunStatuses(ledgers.length > 0);
    const refs = ledgers.flatMap(ledger => {
      if (!ledger.plan) return [];
      if (
        isAbsolute(ledger.gen_dir) &&
        existsSync(join(ledger.gen_dir, 'plan.json')) &&
        isSettledLedger(ledger, statuses, now)
      )
        return [];
      const paths = isAbsolute(ledger.plan)
        ? [resolve(ledger.plan)]
        : [resolve(ledger.repo, ledger.plan), resolve(home().sa, ledger.plan)];
      return paths.flatMap(p => [p, ...(existsSync(p) ? [realpathSync(p)] : [])]);
    });
    for (const entry of readdirSync(plansRoot, { withFileTypes: true })) {
      const path = resolve(plansRoot, entry.name);
      let action: GcAction['action'] = 'skipped',
        reason = '';
      try {
        if (!isPathInside(plansRoot, path)) throw new Error('plan path outside root');
        const st = lstatSync(path);
        if (st.isSymbolicLink()) reason = 'plan symlink retained';
        else if (overlapsRef(path, refs)) reason = 'ledger reference retained';
        else if (now - latestMtimeMs(path, st) <= PLAN_RETENTION_MS)
          reason = 'plan younger than 30 days';
        else {
          if (!dryRun) rmSync(path, { recursive: true, force: true });
          action = dryRun ? 'would_remove' : 'removed';
          reason = 'unreferenced plan older than 30 days';
        }
      } catch (e) {
        reason = String(e);
      }
      out.push({ run_id: entry.name, object: 'plan', action, reason, path });
    }
  } catch (e) {
    out.push({ run_id: '*', object: 'plan', action: 'skipped', reason: String(e), path: root });
  }
  return out;
}
function collectGen(dryRun: boolean, now = Date.now()): GcAction[] {
  const out: GcAction[] = [],
    root = resolve(home().sa, 'gen');
  try {
    if (!existsSync(root)) return out;
    if (lstatSync(root).isSymbolicLink()) throw new Error('gen root symlink retained');
    const genRoot = realpathSync(root);
    // Every ledger remains a reader, including terminal runs used by report/usage/memory.
    const ledgers = ledgerIds().map(id => {
      const ledger = loadLedger(id),
        dir = ledger.gen_dir;
      if (!isAbsolute(dir)) throw new Error(`ambiguous gen_dir in ledger ${id}`);
      return { ledger, paths: [resolve(dir), ...(existsSync(dir) ? [realpathSync(dir)] : [])] };
    });
    const statuses = prefetchRunStatuses(ledgers.length > 0);
    for (const entry of readdirSync(genRoot, { withFileTypes: true })) {
      const path = resolve(genRoot, entry.name);
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      let action: GcAction['action'] = 'skipped',
        reason = '';
      try {
        if (!isPathInside(genRoot, path)) throw new Error('gen path outside root');
        const st = lstatSync(path),
          owners = ledgers.filter(r => overlapsRef(path, r.paths));
        if (st.isSymbolicLink()) reason = 'gen symlink retained';
        else if (owners.length) {
          if (
            !owners.every(o => o.paths.includes(path) && isSettledLedger(o.ledger, statuses, now))
          )
            reason = 'ledger reference retained';
          else {
            const extra = readdirSync(path).filter(n => n !== 'plan.json' && n !== 'engine.json');
            if (!extra.length) reason = 'settled gen already compacted';
            else if (now - st.mtimeMs <= GEN_RETENTION_MS)
              reason = 'settled gen younger than 30 days';
            else {
              for (const name of extra) {
                const child = resolve(path, name);
                if (!isPathInside(path, child)) throw new Error('gen child outside root');
                if (!dryRun)
                  if (lstatSync(child).isSymbolicLink()) rmSync(child, { force: true });
                  else removeTreeForce(child);
              }
              action = dryRun ? 'would_remove' : 'removed';
              reason = 'compacted settled gen older than 30 days';
            }
          }
        } else if (now - st.mtimeMs <= GEN_RETENTION_MS) reason = 'gen younger than 30 days';
        else {
          if (!dryRun) removeTreeForce(path);
          action = dryRun ? 'would_remove' : 'removed';
          reason = 'unreferenced gen older than 30 days';
        }
      } catch (e) {
        reason = String(e);
      }
      out.push({ run_id: entry.name, object: 'gen', action, reason, path });
    }
  } catch (e) {
    out.push({ run_id: '*', object: 'gen', action: 'skipped', reason: String(e), path: root });
  }
  return out;
}

/** Registered runs use the recovery lock; unreferenced gen snapshots use age and path guards. */
export function gc(
  dryRun = false,
  probeRoots = [tmpdir(), '/tmp'],
  ruleVersion = gcRuleVersion()
): GcAction[] {
  const out: GcAction[] = [];
  let statuses: Map<string, RunView['status']> | null = null;
  let revisions: Map<string, string> | null = null;
  let runs: Map<string, RunView> | null = null;
  let adoptions: Map<string, string> | null = null;
  try {
    adoptions = liveAdoptions();
  } catch (e) {
    console.error(`gc live adoption state unavailable: ${(e as Error).message}`);
  }
  try {
    if (!dryRun) {
      statuses = runStatuses();
      revisions = reportRunRevisions();
    }
  } catch (e) {
    console.error(`gc revision cache unavailable: ${(e as Error).message}`);
  }
  let cached: Partial<Record<string, GcInput>> = {};
  if (!dryRun)
    try {
      cached = JSON.parse(
        readFileSync(join(home().sa, 'gc-inputs.json'), 'utf8')
      ) as unknown as Partial<Record<string, GcInput>>;
    } catch {
      cached = {};
    }
  const next: Partial<Record<string, GcInput>> = {},
    repos = new Map<string, RepoState>(),
    successors = new Map<string, { id: string; ledger: Ledger }>();
  const ids = ledgerIds(),
    archonIds: string[] = [];
  for (const ledgerId of ids) {
    try {
      const ledger = loadLedger(ledgerId);
      archonIds.push(ledger.archon_run_id);
      for (const adoption of ledger.adoptions ?? [])
        successors.set(adoption.from, { id: adoption.to, ledger });
    } catch {
      // The owning ledger will report its own read failure below.
    }
  }
  try {
    runs = runProjections(archonIds);
  } catch (e) {
    console.error(`gc run projection unavailable: ${(e as Error).message}`);
  }
  const repoState = (repo: string): RepoState => {
    const hit = repos.get(repo);
    if (hit) return hit;
    const git = (...args: string[]): string => {
      const p = Bun.spawnSync(['git', '-C', repo, ...args], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: QUERY_TIMEOUT_MS,
      });
      if (p.exitCode !== 0)
        throw new Error(p.stderr.toString() || `git ${args.join(' ')} exit ${String(p.exitCode)}`);
      return p.stdout.toString();
    };
    const rawTrees = git('worktree', 'list', '--porcelain', '-z'),
      rawRefs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/'),
      state: RepoState = [git, rawTrees.split('\0\0').map(r => r.split('\0')), rawRefs];
    repos.set(repo, state);
    return state;
  };
  const fingerprint = (
    id: string,
    l: Ledger,
    state: RepoState,
    path?: string | null
  ): string | undefined => {
    const revision = revisions?.get(l.archon_run_id);
    if (!revision || !path) return undefined;
    const { mtimeMs, size } = statSync(ledgerPath(id));
    const ref = `refs/heads/sa/${id}`,
      refs = state[2].trim().split('\n'),
      tree = state[1].find(t => t.includes(`worktree ${path}`) || t.includes(`branch ${ref}`)),
      sha = refs.find(r => r.startsWith(`${ref} `)),
      landed = sha
        ? refs.filter(r => r.startsWith('refs/heads/') && !r.startsWith('refs/heads/sa/')).sort()
        : [];
    return JSON.stringify([l.archon_run_id, mtimeMs, size, revision, tree, sha, landed]);
  };
  try {
    for (const id of ids) {
      const events: GcAction[] = [];
      const failures: unknown[] = [];
      let workingPath: string | null | undefined = cached[id]?.working_path;
      const collect = (l: Ledger): void => {
        let object: GcAction['object'] = 'run';
        const event = (action: GcAction['action'], reason: string, path?: string): void => {
          events.push({ run_id: id, object, action, reason, ...(path ? { path } : {}) });
        };
        try {
          const plan = JSON.parse(readFileSync(join(l.gen_dir, 'plan.json'), 'utf8')) as Plan;
          let engine: { fake?: boolean } = {};
          try {
            engine = JSON.parse(readFileSync(join(l.gen_dir, 'engine.json'), 'utf8')) as {
              fake?: boolean;
            };
          } catch (e) {
            if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e;
          }
          if (plan.repo !== l.repo || l.branch !== `sa/${id}`)
            throw new Error('ledger/plan identity mismatch');
          const ref = `refs/heads/sa/${id}`;
          const knownStatus = runs?.get(l.archon_run_id)?.status ?? statuses?.get(l.archon_run_id);
          if (knownStatus && !['completed', 'failed', 'cancelled'].includes(knownStatus))
            throw new GcSkip(`run ${knownStatus} remains recoverable`);
          const run = runs?.get(l.archon_run_id) ?? getRun(l.archon_run_id, plan.repo);
          if (run.id !== l.archon_run_id) throw new Error('Archon run identity mismatch');
          workingPath = run.working_path;
          if (!['completed', 'failed', 'cancelled'].includes(run.status))
            throw new GcSkip(`run ${run.status} remains recoverable`);
          let finalReason: 'superseded' | 'resources_collected' | undefined;
          const finalize = (
            reason: NonNullable<typeof finalReason>,
            evidence: Record<string, unknown>
          ): void => {
            finalReason = reason;
            if (run.status !== 'failed' || l.rejected === run.id || dryRun) return;
            l.rejected = run.id;
            (l.intervention_events ??= []).push({
              at: new Date().toISOString(),
              action: 'abandon',
              reason,
              origin: 'engine',
              source: 'superagent',
              ok: true,
              evidence,
            });
          };
          if (
            !existsSync(plan.repo) &&
            (!workingPath || !lstatSync(workingPath, { throwIfNoEntry: false }))
          ) {
            finalize('resources_collected', {
              missing: { repo: plan.repo, branch: ref, worktree: workingPath ?? null },
            });
            return;
          }
          const state = repoState(plan.repo),
            git = state[0];
          const trees = (): string[][] =>
            git('worktree', 'list', '--porcelain', '-z')
              .split('\0\0')
              .map(r => r.split('\0'));
          const listed = state[1];
          const refs = state[2].trim().split('\n');
          const sha = refs.find(r => r.startsWith(`${ref} `))?.slice(ref.length + 1);
          if (run.output_root) {
            const art = artifactsOf(run),
              trash = join(art, '.trash');
            const candidates = existsSync(art)
              ? readdirSync(art, { withFileTypes: true })
                  .filter(e => e.isDirectory() && e.name.startsWith('probe-'))
                  .map(e => join(art, e.name))
              : [];
            if (existsSync(trash) && lstatSync(trash).isDirectory())
              candidates.push(...readdirSync(trash).map(e => join(trash, e)), trash);
            events.push(...candidates.map(p => collectProbe(p, id, dryRun, plan.repo)));
          }
          const path = run.working_path,
            root = join(home().archon, 'workspaces');
          object = 'worktree';
          const successor = successors.get(run.id);
          if (successor) finalize('superseded', { successor: successor.id });
          if (
            !path ||
            !isPathInside(root, path) ||
            (existsSync(path) && !isPathInside(realpathSync(root), realpathSync(path)))
          )
            throw new Error('Archon working_path outside workspaces');
          const tree = listed.find(t => t.includes(`worktree ${path}`));
          const removed = l.gc?.some(
            e => e.object === 'worktree' && e.action === 'removed' && e.path === path
          );
          const resourcesCollected = !tree && !sha && !existsSync(path);
          if (resourcesCollected)
            finalize('resources_collected', { missing: { branch: ref, worktree: path } });
          if (resourcesCollected) return;
          if (successor) {
            const successorStatus =
              runs?.get(successor.ledger.archon_run_id)?.status ??
              statuses?.get(successor.ledger.archon_run_id) ??
              getRun(successor.ledger.archon_run_id, successor.ledger.repo).status;
            if (successorStatus !== 'completed' && !abandoned(successor.ledger))
              throw new GcSkip(`successor ${successor.id} ${successorStatus} remains recoverable`);
          }
          const adoptedBy = adoptions?.get(l.archon_run_id);
          // prettier-ignore
          if (!adoptions || adoptedBy) throw new GcSkip(adoptedBy ? `adopted by live run ${adoptedBy}` : 'live adoption state unavailable');
          let halfDeleted = false;
          if (!tree && !removed && existsSync(path)) {
            if (!sha) throw new GcSkip('half-deleted worktree branch ref missing');
            if (lstatSync(path).isSymbolicLink())
              throw new GcSkip('half-deleted worktree path is a symlink');
            if (existsSync(join(path, '.git')))
              throw new GcSkip('half-deleted worktree still contains .git');
            const entries = readdirSync(path);
            if (entries.length)
              throw new GcSkip(
                `half-deleted worktree contains unknown entries: ${entries.slice(0, 3).join(',')}`
              );
            if (!dryRun) rmdirSync(path);
            event(dryRun ? 'would_remove' : 'removed', 'terminal half-deleted worktree', path);
            halfDeleted = true;
          }
          if (
            tree ? !tree.includes(`branch ${ref}`) : !halfDeleted && (!removed || existsSync(path))
          )
            throw new GcSkip('worktree path/branch registration mismatch');
          if (!sha) {
            if (!tree && removed) return;
            throw new GcSkip('registered branch missing');
          }
          const merged = containsDelivery(
            git('for-each-ref', '--contains', sha, '--format=%(refname)', 'refs/heads/'),
            run.status === 'cancelled' ? l.delivery : undefined
          );
          // A failed run stays retryable through tick/decide whether or not it is fake.
          const disposable = engine.fake === true && run.status !== 'failed';
          if (run.status === 'failed' && l.rejected !== run.id && !finalReason)
            throw new GcSkip(
              merged
                ? 'run failed remains recoverable'
                : 'run failed branch not merged; remains recoverable'
            );
          if (
            !merged &&
            !disposable &&
            l.rejected !== run.id &&
            !finalReason &&
            run.status !== 'completed'
          )
            throw new GcSkip(`run ${run.status} branch not merged; remains recoverable`);
          if (tree) {
            if (
              git(
                '-C',
                path,
                'status',
                '--porcelain=v1',
                '--untracked-files=all',
                '--ignore-submodules=none'
              ) !== ''
            )
              throw new GcSkip('worktree dirty');
            if (!dryRun) git('worktree', 'remove', '--force', path);
            event(dryRun ? 'would_remove' : 'removed', 'terminal run worktree', path);
          }
          object = 'branch';
          if (!merged && !disposable)
            event('skipped', 'branch not merged into a local non-sa branch');
          else if (
            trees().some(
              t => t.includes(`branch ${ref}`) && !(dryRun && t.includes(`worktree ${path}`))
            )
          )
            event('skipped', 'branch checked out in a worktree');
          else {
            if (!dryRun) git('update-ref', '-d', ref, sha);
            event(dryRun ? 'would_remove' : 'removed', 'terminal run branch');
          }
        } catch (e) {
          if (!(e instanceof GcSkip)) failures.push(e);
          event('skipped', e instanceof Error ? e.message : String(e));
        } finally {
          if (!dryRun)
            for (const e of events) {
              if (
                e.action === 'skipped' &&
                l.gc?.some(
                  p => p.action === e.action && p.object === e.object && p.reason === e.reason
                )
              )
                continue;
              (l.gc ??= []).push({ ...e, at: new Date().toISOString() });
            }
        }
      };
      try {
        const l = loadLedger(id);
        const state = (() => {
            try {
              return existsSync(l.repo) ? repoState(l.repo) : undefined;
            } catch {
              return undefined;
            }
          })(),
          fp = state && fingerprint(id, l, state, workingPath);
        if (fp && cached[id]?.rule_version === ruleVersion && cached[id].fingerprint === fp)
          next[id] = cached[id];
        else if (dryRun) collect(l);
        else {
          updateLedger(l, collect);
          const after = state && fingerprint(id, l, state, workingPath);
          // prettier-ignore
          if (!failures.length && after && workingPath && adoptions && !adoptions.has(l.archon_run_id) && !successors.has(l.archon_run_id) && events.every(e => e.action === 'skipped'))
            next[id] = { fingerprint: after, rule_version: ruleVersion, working_path: workingPath };
        }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        events.push({ run_id: id, object: 'run', action: 'skipped', reason, record_error: reason });
      }
      out.push(...events);
    }
  } catch (e) {
    out.push({ run_id: '*', object: 'run', action: 'skipped', reason: String(e) });
  }
  if (!dryRun && revisions) writeAtomic(join(home().sa, 'gc-inputs.json'), JSON.stringify(next));
  try {
    const roots = [...probeRoots, scratch.engineProbeRoot()];
    for (const root of new Set(roots.filter(existsSync).map(p => realpathSync(p)))) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        const path = join(root, entry.name);
        if (!entry.isDirectory() || Date.now() - statSync(path).mtimeMs <= 24 * 60 * 60_000)
          continue;
        if (entry.name.startsWith('sa-probe-')) out.push(collectProbe(path, '*', dryRun));
        else if (entry.name.startsWith('sa-engine-probe-')) {
          const engineRoot = resolve(home().sa, 'engine'),
            held = existsSync(engineRoot) ? lock(join(engineRoot, 'engine.lock')) : undefined;
          try {
            if (held?.ok !== false) out.push(collectProbe(path, '*', dryRun, undefined, true));
          } finally {
            if (held?.ok) held.release();
          }
        }
      }
    }
  } catch (e) {
    out.push({ run_id: '*', object: 'worktree', action: 'skipped', reason: String(e) });
  }
  // prettier-ignore
  return [...out, ...collectLive(dryRun), ...collectJobs(dryRun), ...collectGen(dryRun), ...collectEngineSnapshots(dryRun), ...collectSuperviseLocks(dryRun), ...collectEngineVerify(dryRun), ...collectPlans(dryRun), ...collectTestCas(dryRun)];
}

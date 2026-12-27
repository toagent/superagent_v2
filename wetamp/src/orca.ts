import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { getArchonWorkspacesPath, getRunArtifactsDirForRoot } from '@archon/paths';
import { engineDateTime, engineUtcOffset, home, WETAMP, writeAtomic } from './config';
import { lock } from './archon';
import { createLoader, type Snapshot } from './board/data';
import { cockpit, type Cockpit } from './board/cockpit';
import { presence, type Identity, type Presence } from './coord';
import { heartbeat, shouldWriteHeartbeat, type Heartbeat } from './heartbeat';
import { loadLedger, readJson } from './ledger';
import type { PublishReceipt } from './contract';

export interface OrcaView {
  status: 'in-review' | 'in-progress' | 'completed';
  comment: string;
  needs: string[];
}

export function orcaView(_c: Cockpit, pulse: Heartbeat): OrcaView {
  const running = new Set(
    pulse.marshals.flatMap(m => m.running.map(item => `${m.project}\0${item.id}`))
  ).size;
  const waiting = pulse.marshals.flatMap(m => m.waiting.filter(item => item.actionable !== false));
  const head = `跑 ${String(running)} · 等你 ${String(waiting.length)}`;
  const parts = pulse.marshals
    .filter(m => m.owner !== 'unknown')
    .map(m => m.line.replace(/[\r\n]+/g, ' '));
  const suffix = [
    ...(pulse.reclaim_pending ? [`待回收 ${String(pulse.reclaim_pending)}`] : []),
    ...(pulse.unowned ? [`归属未知 ${String(pulse.unowned)}`] : []),
    ...(pulse.unreadable ? [`不可读 ${String(pulse.unreadable)}`] : []),
  ];
  let kept = parts.length;
  const comment = (): string =>
    [
      head,
      ...parts.slice(0, kept),
      ...(kept < parts.length ? [`…+${String(parts.length - kept)}`] : []),
      ...suffix,
    ].join('｜');
  while (comment().length > 200 && kept > 0) kept--;
  return {
    status: waiting.length
      ? 'in-review'
      : running ||
          pulse.marshals.length ||
          pulse.reclaim_pending ||
          pulse.unowned ||
          pulse.unreadable
        ? 'in-progress'
        : 'completed',
    comment: comment(),
    needs: [...new Set(waiting.map(item => JSON.stringify([item.id, item.waiting_for])))].sort(),
  };
}

export interface OrcaDeps {
  env: NodeJS.ProcessEnv;
  sa: () => string;
  exists: (path: string) => boolean;
  read: (path: string) => string | undefined;
  write: (path: string, text: string) => void;
  lock: typeof lock;
  load: (signal: AbortSignal) => Promise<Snapshot>;
  presence: (owner: Identity) => Presence;
  now: () => number;
  exec: (bin: string, args: string[], signal: AbortSignal) => Promise<string>;
  timeoutMs: number;
  commandTimeoutMs: number;
}

// prettier-ignore
export const orcaBin = (env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string | undefined =>
  [env.SA_ORCA_BIN, '/usr/local/bin/orca', '/Applications/Orca.app/Contents/Resources/bin/orca'].find((path): path is string => !!path && exists(path));

// prettier-ignore
export type AgentLaunch = { kind: 'launched'; outcome: unknown } | { kind: 'lost'; operation_id: string } | { kind: 'unknown'; evidence: string } | { kind: 'failed'; error: string };

const operationId = (value: unknown): string | undefined => {
  if (!record(value)) return undefined;
  for (const key of ['operation_id', 'operationId'])
    if (typeof value[key] === 'string' && value[key]) return value[key];
  for (const child of Object.values(value)) {
    const found = operationId(child);
    if (found) return found;
  }
  return undefined;
};

// prettier-ignore
export async function launchAgent(bin: string, args: string[], exec: (bin: string, args: string[]) => Promise<string> = (command, argv) => new Promise((resolve, reject) => {
  execFile(command, argv, (error, stdout, stderr) => { if (error) reject(Object.assign(new Error(error.message), { stdout, stderr })); else resolve(stdout); });
})): Promise<AgentLaunch> {
  try {
    const value = JSON.parse(await exec(bin, args)) as unknown;
    if (record(value) && value.ok === true) return { kind: 'launched', outcome: value.result ?? value };
    const id = operationId(value);
    if (id) return { kind: 'lost', operation_id: id };
    return { kind: 'failed', error: JSON.stringify(value) };
  } catch (error) {
    const e = error as Error & { stdout?: string; stderr?: string };
    const evidence = [e.stdout, e.stderr, e.message].filter(Boolean).join('\n');
    try {
      const value = JSON.parse(e.stdout ?? '') as unknown;
      const id = operationId(value);
      if (id) return { kind: 'lost', operation_id: id };
      if (record(value) && value.ok === false)
        return { kind: 'failed', error: JSON.stringify(value) };
    } catch {
      // A dispatched launch without structured evidence is intentionally ambiguous.
    }
    return { kind: 'unknown', evidence };
  }
}

const abortError = (signal: AbortSignal): Error => {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error(String(reason));
};
const defaults: OrcaDeps = {
  env: process.env,
  sa: () => home().sa,
  exists: existsSync,
  read: path => (existsSync(path) ? readFileSync(path, 'utf8') : undefined),
  write: writeAtomic,
  lock,
  load: signal => createLoader(signal)(20),
  presence: owner => presence(owner, home().sa),
  now: Date.now,
  exec: (bin, args, signal) =>
    new Promise((resolve, reject) => {
      execFile(bin, args, { signal, killSignal: 'SIGKILL' }, (error, stdout) => {
        if (signal.aborted) reject(abortError(signal));
        else if (error) reject(error instanceof Error ? error : new Error('orca command failed'));
        else resolve(stdout);
      });
    }),
  timeoutMs: 20_000,
  commandTimeoutMs: 10_000,
};
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Enforce a deadline even when an injected loader/executor does not settle on abort. */
async function bounded<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort = (): void => undefined;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => {
      reject(abortError(signal));
    };
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([run(), stopped]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

const orcaCall =
  (d: OrcaDeps, bin: string, signal: AbortSignal) =>
  async (args: string[]): Promise<unknown> => {
    const child = AbortSignal.any([signal, AbortSignal.timeout(d.commandTimeoutMs)]);
    return JSON.parse(await bounded(child, () => d.exec(bin, args, child))) as unknown;
  };

export async function readAgentEntries(
  bin: string,
  session: string,
  exec: OrcaDeps['exec'] = defaults.exec
): Promise<unknown[]> {
  const call = orcaCall({ ...defaults, exec }, bin, AbortSignal.timeout(defaults.timeoutMs));
  const value = await call([
    'agent',
    'read',
    `orca_session_id:${session}`,
    '--limit',
    '100',
    '--json',
  ]);
  if (
    !record(value) ||
    value.ok !== true ||
    !record(value.result) ||
    !Array.isArray(value.result.entries)
  )
    throw new Error('Orca agent read: 缺少有效的 entries');
  const entries: unknown[] = value.result.entries;
  return entries;
}

const publicationFiles = new Bun.Glob(
  join(getRunArtifactsDirForRoot(join('*', '*'), '*'), 'publish-*.json')
);

const SEMVER_BRANCH = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
interface DeliveryEntry {
  key: string;
  block: string;
  mtimeMs: number;
}
const setBase = async (call: ReturnType<typeof orcaCall>, dir: string, ref: string) => {
  const r = await call(['repo', 'set-base-ref', '--repo', `path:${dir}`, '--ref', ref, '--json']);
  return record(r) && r.ok === true;
};

async function setDeliveryComment(
  call: ReturnType<typeof orcaCall>,
  checkout: string,
  entries: { block: string; mtimeMs: number }[],
  completed = false,
  baseRef?: string
): Promise<void> {
  const target = ['--worktree', `path:${checkout}`];
  const shown = (await call(['worktree', 'show', ...target, '--json'])) as {
    ok?: boolean;
    result?: { worktree?: { comment?: unknown; isMainWorktree?: unknown; branch?: unknown } };
  } | null;
  const worktree = shown?.ok === true ? shown.result?.worktree : undefined;
  if (!record(worktree)) throw new Error('Orca worktree show failed');
  const comment = worktree.comment ?? '';
  if (typeof comment !== 'string') throw new Error('Invalid Orca worktree comment');
  const managed =
    /^【引擎合入 (\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}(?::\d{2}[+-]\d{2}:\d{2})?|T\d{2}:\d{2}:\d{2}\.\d{3}Z))】[^\n]*【\/引擎合入】\n/gm;
  const blocks = new Map(entries.map(({ block, mtimeMs }) => [block, mtimeMs]));
  // Compare UTC and local headers on the same timeline while keeping the original text.
  for (const [block, time] of comment.matchAll(managed)) {
    if (!blocks.has(block)) blocks.set(block, Date.parse(time.replace(' ', 'T')));
  }
  const latest = [...blocks].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const next = latest.map(([block]) => block).join('') + comment.replace(managed, '');
  if (next !== comment || completed) {
    const updated = await call([
      'worktree',
      'set',
      ...target,
      '--comment',
      next,
      ...(completed ? ['--workspace-status', 'completed'] : []),
      '--json',
    ]);
    if (!record(updated) || updated.ok !== true) throw new Error('Orca worktree set failed');
  }
  if (!completed && worktree.isMainWorktree === true) {
    const raw = baseRef ?? (typeof worktree.branch === 'string' ? worktree.branch : '');
    const ref = raw.replace(/^refs\/heads\//, '').trim();
    if (ref && !ref.startsWith('sa/') && ref !== 'HEAD' && !(await setBase(call, checkout, ref)))
      throw new Error('Orca repo set-base-ref failed');
  }
}

export async function syncOrcaMerge(
  parent: string,
  source: string,
  receipt: PublishReceipt,
  at: number
): Promise<void> {
  if (process.env.SA_ORCA === '0') return;
  const bin = orcaBin();
  if (!bin) throw new Error('Orca CLI unavailable');
  const held = lock(join(home().sa, 'orca-deliveries.lock'));
  if (!held.ok) throw new Error('Orca delivery comment update busy');
  try {
    const call = orcaCall(defaults, bin, AbortSignal.timeout(defaults.timeoutMs));
    const time = engineDateTime(at) + engineUtcOffset(at);
    const changes =
      receipt.commits
        ?.map(c => `${c.sha} ${c.title}`)
        .join('；')
        .replace(/[\r\n]/g, ' ') ?? '';
    const block = `【引擎合入 ${time}】merge ${receipt.integrated} → ${receipt.target.branch}｜${changes}【/引擎合入】\n`;
    const entries = [{ block, mtimeMs: at }];
    await setDeliveryComment(call, parent, entries, false, receipt.target.branch);
    await setDeliveryComment(call, source, entries, true);
  } finally {
    held.release();
  }
}

export async function syncOrcaDeliveries(): Promise<void> {
  if (process.env.SA_ORCA === '0') return;
  const root = getArchonWorkspacesPath();
  if (!existsSync(root)) return;
  const { sa } = home();
  const state = join(sa, 'orca-deliveries.json');
  const held = lock(join(sa, 'orca-deliveries.lock'));
  if (!held.ok) return;
  try {
    const seen = (readJson(state) ?? {}) as Record<string, boolean | string | undefined>;
    const groups = new Map<string, { branch: string; mtimeMs: number; entries: DeliveryEntry[] }>();
    for (const file of publicationFiles.scanSync({ cwd: root })) {
      const path = join(root, file),
        st = lstatSync(path, { throwIfNoEntry: false });
      if (!st?.isFile()) continue;
      const key = `${file}:${String(st.mtimeMs)}`;
      if (seen[key] === true) continue;
      let receipt: Partial<PublishReceipt>;
      let ledger: ReturnType<typeof loadLedger>;
      try {
        const value = readJson(path) as Partial<PublishReceipt> | undefined;
        if (value?.status !== 'published' || !Array.isArray(value.commits)) continue;
        if (typeof value.task !== 'string' || basename(value.task) !== value.task) continue;
        ledger = loadLedger(value.task);
        receipt = value;
      } catch {
        continue;
      }
      const nativeId = basename(dirname(file));
      const target = ledger.delivery;
      if (!target || target.checkout !== receipt.target?.checkout) continue;
      if (target.branch !== receipt.target.branch || target.checkout === join(sa, 'orca-board'))
        continue;
      if (ledger.archon_run_id !== nativeId && !ledger.adoptions?.some(a => a.from === nativeId))
        continue;
      const commits = receipt.commits ?? [];
      const changes = commits
        .filter(
          (c: unknown) => record(c) && typeof c.sha === 'string' && typeof c.title === 'string'
        )
        .map(c => `${c.sha} ${c.title}`)
        .join('；')
        .replace(/[\r\n]/g, ' ');
      const count = String(receipt.commit_count ?? commits.length);
      const time = engineDateTime(st.mtime) + engineUtcOffset(st.mtime);
      const block = `【引擎合入 ${time}】run ${ledger.run_id}/${basename(file, '.json')} → ${target.branch}：${count} 个提交｜${changes}【/引擎合入】\n`;
      const g = groups.get(target.checkout) ?? { branch: target.branch, mtimeMs: 0, entries: [] };
      if (st.mtimeMs >= g.mtimeMs) [g.branch, g.mtimeMs] = [target.branch, st.mtimeMs];
      g.entries.push({ key, block, mtimeMs: st.mtimeMs });
      groups.set(target.checkout, g);
    }
    const bin = orcaBin(),
      signal = AbortSignal.timeout(defaults.timeoutMs);
    for (const [checkout, { branch, entries }] of groups) {
      if (signal.aborted) break;
      let synced = false;
      try {
        if (!bin) throw new Error('Orca CLI unavailable');
        const call = orcaCall(defaults, bin, signal);
        await setDeliveryComment(call, checkout, entries, false, branch);
        synced = true;
      } catch {
        if (entries.some(({ key }) => seen[key] === undefined))
          console.warn(`supervise-tick: Orca delivery comment unavailable for ${checkout}`);
      }
      if (entries.some(({ key }) => seen[key] !== synced)) {
        for (const { key } of entries) seen[key] = synced;
        writeAtomic(state, JSON.stringify(seen));
      }
    }
    const primary = resolve(WETAMP, '..');
    const isPrimary =
      !process.env.SA_ENGINE_SOURCE &&
      lstatSync(join(primary, '.git'), { throwIfNoEntry: false })?.isDirectory();
    if (bin && !signal.aborted && isPrimary) {
      const head = Bun.spawnSync(['git', '-C', primary, 'symbolic-ref', '--short', '-q', 'HEAD'], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const branch = head.exitCode === 0 ? head.stdout.toString('utf8').trim() : '';
      const key = `baseRef:${primary}`;
      if (SEMVER_BRANCH.test(branch) && seen[key] !== branch) {
        try {
          if (await setBase(orcaCall(defaults, bin, signal), primary, branch)) {
            seen[key] = branch;
            writeAtomic(state, JSON.stringify(seen));
          }
        } catch {
          // Orca 暂不可达或未登记该仓库时静默跳过，下轮巡检重试。
        }
      }
    }
  } finally {
    held.release();
  }
}

// Orca shows only the running count and actionable waits for unknown owners.
const orcaHeartbeat = (pulse: Heartbeat): Heartbeat => ({
  ...pulse,
  marshals: pulse.marshals.flatMap(marshal => {
    if (marshal.owner !== 'unknown') return [marshal];
    const waiting = marshal.waiting.filter(item => item.actionable !== false);
    return waiting.length ? [{ ...marshal, running: [], waiting }] : [];
  }),
});

export async function syncOrca(
  snapshotOrOverrides: Snapshot | Partial<OrcaDeps> = {},
  overrides: Partial<OrcaDeps> = {}
): Promise<{ synced: true } | { skipped: string } | { error: string }> {
  const snapshot = 'rows' in snapshotOrOverrides ? snapshotOrOverrides : undefined;
  const d = { ...defaults, ...(snapshot ? overrides : snapshotOrOverrides) };
  let held: ReturnType<typeof lock> | undefined;
  try {
    if (d.env.SA_ORCA === '0') return { skipped: 'disabled' };
    const board = join(d.sa(), 'orca-board'),
      state = join(d.sa(), 'orca-board.json');
    if (!d.exists(board)) return { skipped: 'no-board' };
    const bin = orcaBin(d.env, d.exists);
    if (!bin) return { skipped: 'no-orca' };
    held = d.lock(join(d.sa(), 'orca-board.lock'));
    if (!held.ok) return { skipped: 'locked' };
    const signal = AbortSignal.timeout(d.timeoutMs);
    const call = orcaCall(d, bin, signal);
    let probe: unknown;
    try {
      probe = await call(['status', '--json']);
    } catch (e) {
      if (e instanceof Error && ['TimeoutError', 'AbortError'].includes(e.name)) throw e;
      return { skipped: 'unavailable' };
    }
    if (
      !record(probe) ||
      probe.ok !== true ||
      !record(probe.result) ||
      !record(probe.result.app) ||
      probe.result.app.running !== true ||
      !record(probe.result.runtime) ||
      probe.result.runtime.reachable !== true
    )
      return { skipped: 'unavailable' };
    const now = d.now(),
      source = snapshot ?? (await bounded(signal, () => d.load(signal))),
      c = cockpit(source, now);
    const pulse = heartbeat(source, c, now, d.presence),
      next = orcaView(c, pulse),
      compactPulse = orcaHeartbeat(pulse);
    signal.throwIfAborted();
    const saved = d.read(state);
    let previous: (OrcaView & { heartbeat: Heartbeat }) | undefined;
    if (saved !== undefined) {
      let p: unknown;
      try {
        p = JSON.parse(saved) as unknown;
      } catch {
        /* A corrupt projection cache has no history; rebuild after a successful set. */
      }
      if (
        record(p) &&
        (p.status === 'in-review' || p.status === 'in-progress' || p.status === 'completed') &&
        typeof p.comment === 'string' &&
        Array.isArray(p.needs) &&
        p.needs.every((s: unknown) => typeof s === 'string') &&
        record(p.heartbeat) &&
        typeof p.heartbeat.at === 'string' &&
        typeof p.heartbeat.reclaim_pending === 'number' &&
        typeof p.heartbeat.unowned === 'number' &&
        typeof p.heartbeat.unreadable === 'number' &&
        Array.isArray(p.heartbeat.marshals)
      )
        previous = {
          status: p.status,
          comment: p.comment,
          needs: p.needs,
          heartbeat: p.heartbeat as unknown as Heartbeat,
        };
    }
    if (
      !shouldWriteHeartbeat(previous?.heartbeat, compactPulse, now) &&
      previous?.status === next.status &&
      previous.comment.split('｜', 1)[0] === next.comment.split('｜', 1)[0] &&
      JSON.stringify(previous.needs) === JSON.stringify(next.needs)
    )
      return { skipped: 'unchanged' };
    const readFlag = next.needs.some(id => !previous?.needs.includes(id))
      ? ['--unread']
      : previous?.needs.length && !next.needs.length
        ? ['--read']
        : [];
    const result = await call([
      'worktree',
      'set',
      '--worktree',
      `path:${board}`,
      '--workspace-status',
      next.status,
      '--comment',
      next.comment,
      ...readFlag,
      '--json',
    ]);
    if (!record(result) || result.ok !== true) {
      const error = record(result) && record(result.error) ? result.error : undefined;
      throw new Error(
        error && typeof error.message === 'string' ? error.message : 'orca worktree set failed'
      );
    }
    signal.throwIfAborted();
    d.write(state, JSON.stringify({ ...next, heartbeat: compactPulse }) + '\n');
    return { synced: true };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  } finally {
    if (held?.ok) held.release();
  }
}

// board 活动区：登记作业（jobs.ts）、未登记的无头 AI 进程与终端会话（ps，见 terminals.ts）、twin-agent 远端队列。三个来源
// 并发、各自 ≤3s，互不拖累：失败只记一行 notes（远端队列不可用时静默省略）。进程绝不留 prompt 或 --model 外的 argv。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { tail } from '../archon';
import { home, loadTiers, type Tiers } from '../config';
import { alive, modelOf, parseJobRecord, recent, type Job, type Kind, type Tier } from '../jobs';
import type { Launcher } from '../launcher';
import { presence, type Identity } from '../coord';
import * as term from './terminals';
import { sessionModel } from '../models';

export interface Proc {
  pid: number;
  kind: Kind;
  model: string | null;
  cwd: string | null;
  started_ms: number;
}
export interface Remote {
  id: string;
  state: string;
  host: string;
  agent: string;
}
export interface Owned {
  pidAlive?: boolean;
  heartbeatAt?: string | null;
  tier: Tier | null;
  inferred?: boolean; // owner inferred from unique cwd
  guess: boolean; // tier 是按模型池推断的
  owner: number | null; // 祖先终端会话的 pid（Term.pid）
  owner_session_id?: string;
}
export interface RunRef {
  run_id: string;
  cwd: string;
  launcher?: Launcher;
  controller?: Identity | null;
}
export interface Ownership {
  owner: number | null;
  owner_session_id?: string;
  inferred: boolean;
}
export interface Activity {
  jobHistory?: Job[];
  runs?: (RunRef & Ownership)[];
  jobs: (Job & Owned)[];
  procs: (Proc & Owned)[];
  terms: term.Term[];
  remote: Remote[];
  notes: string[];
}

export const SOURCE_TIMEOUT_MS = 3000;
const CWD_MAX = 24;
// twin-agent-remote 的 state_of：其余（finished/failed/cancelled/abandoned/unknown）不算活动
const REMOTE_ACTIVE = new Set(['running', 'queued', 'preparing', 'cancelling']);
const jobCache = new Map<string, { mtimeMs: number; size: number; value: Job | string }>();
let jobSnapshot: { root: string; stamp?: number; jobs: Job[]; bad: string[] } | undefined;
interface SourceCache<T> {
  at: number;
  value?: T;
  pending?: Promise<T>;
}
const scanCache = new Map<string, SourceCache<Procs>>();
const remoteCache = new Map<string, SourceCache<Remote[]>>();

async function staleSource<T>(
  cache: Map<string, SourceCache<T>>,
  key: string,
  ttl: number,
  load: () => Promise<T>
): Promise<T> {
  const entry = cache.get(key) ?? { at: 0 };
  cache.set(key, entry);
  if (entry.value === undefined) {
    entry.pending ??= load().then(value => ((entry.value = value), (entry.at = Date.now()), value));
    try {
      return await entry.pending;
    } finally {
      entry.pending = undefined;
    }
  }
  const stale = entry.value;
  if (Date.now() - entry.at >= ttl && !entry.pending)
    entry.pending = load()
      .then(value => ((entry.value = value), (entry.at = Date.now()), value))
      .catch(() => stale)
      .finally(() => {
        entry.pending = undefined;
      });
  return entry.value;
}

// prettier-ignore
function cachedJobs(): { jobs: Job[]; bad: string[] } {
  const root = join(home().sa, 'jobs'), jobs: Job[] = [], bad: string[] = [], stamp = statSync(root, { throwIfNoEntry: false })?.mtimeMs;
  const project = (j: Job): Job => ['queued', 'running'].includes(j.state) && !alive(j.wrapper_pid) && (j.pid === 0 || !alive(j.pid)) ? { ...j, state: 'lost' } : j;
  let files: string[];
  try { files = readdirSync(root).filter(f => f.endsWith('.json')); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { jobs, bad };
    throw e;
  }
  if (files.length > 200 && jobSnapshot?.root === root && jobSnapshot.stamp === stamp) return { jobs: jobSnapshot.jobs.map(project), bad: jobSnapshot.bad };
  for (const file of jobCache.keys()) if (file.startsWith(root + sep) && !files.includes(basename(file))) jobCache.delete(file);
  for (const name of files) {
    const file = join(root, name);
    let entry = jobCache.get(file);
    if (files.length <= 200 || !entry || typeof entry.value === 'string' || ['queued', 'running'].includes(entry.value.state)) {
      const { mtimeMs, size } = statSync(file);
      if (entry?.mtimeMs !== mtimeMs || entry.size !== size) {
        try {
          const value = parseJobRecord(readFileSync(file, 'utf8'));
          entry = { mtimeMs, size, value };
        } catch (e) { entry = { mtimeMs, size, value: `${name}: ${(e as Error).message}` }; }
        jobCache.set(file, entry);
      }
    }
    if (typeof entry.value === 'string') bad.push(entry.value);
    else jobs.push(entry.value);
  }
  jobs.sort((a, b) => b.started_at.localeCompare(a.started_at));
  jobSnapshot = { root, stamp, jobs, bad };
  return { jobs: jobs.map(project), bad };
}

/** 跑一个短命令取 stdout；超时或 abort 杀整个进程组（ssh 之类可能有孙进程握着管道）。非零退出由调用方判断。 */
async function capture(
  cmd: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ code: number; out: string }> {
  signal?.throwIfAborted();
  const p = Bun.spawn(cmd, {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
    detached: true,
    env: cmd[0] === 'ps' ? { ...process.env, LC_ALL: 'C' } : undefined,
  });
  let onAbort = (): void => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const killed = new Promise<never>((_, reject) => {
    const kill = (why: string): void => {
      try {
        process.kill(-p.pid, 'SIGKILL');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') {
          reject(e as Error);
          return;
        }
      }
      reject(new Error(`${basename(cmd[0])}: ${why}`));
    };
    timer = setTimeout(() => {
      kill(`timed out after ${String(timeoutMs)}ms`);
    }, timeoutMs);
    onAbort = () => {
      kill('aborted');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const [out, code] = await Promise.race([
      Promise.all([new Response(p.stdout).text(), p.exited]),
      killed,
    ]);
    return { code, out };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** ps 的 etime `[[dd-]hh:]mm:ss` → 秒。 */
export function etimeS(s: string): number {
  const [d, hms] = s.includes('-') ? s.split('-') : ['0', s];
  return hms.split(':').reduce((a, x) => a * 60 + Number(x), 0) + Number(d) * 86400;
}

const isArchon = (argv: string[]): boolean =>
  argv.slice(0, 2).some(t => basename(t) === 'archon' || t.endsWith('/packages/cli/src/cli.ts'));

const PS_FIELDS = 'pid=,ppid=,tty=,%cpu=,etime=,lstart=,command=';
/** 解析 `ps -axo PS_FIELDS`。argv 按空白切分，只用来判种类、交互与否与 --model。 */
export function psRows(out: string): Map<number, term.PsRow> {
  const rows = new Map<number, term.PsRow>();
  for (const line of out.split('\n')) {
    const m =
      /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(\S+)\s+(?:([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+)?(.+)$/.exec(
        line
      );
    if (m)
      rows.set(Number(m[1]), {
        ppid: Number(m[2]),
        tty: m[3],
        cpu: Number(m[4]),
        etime: etimeS(m[5]),
        ...(m[6] ? { pidStart: m[6] } : {}),
        argv: m[7].split(/\s+/),
      });
  }
  return rows;
}

/**
 * 无头 AI 进程。祖先里有 archon（ledger run 的节点，表格已显示）、已登记作业的 wrapper
 * 或另一个命中的 AI 进程（codex 的 node 启动器 → 原生二进制）的不再单列。
 */
export function parsePs(rows: term.Rows, now: number, wrappers: ReadonlySet<number>): Proc[] {
  const kinds = new Map<number, Kind>();
  for (const [pid, r] of rows) {
    const c = term.cliOf(r.argv);
    if (c?.headless) kinds.set(pid, c.kind);
  }
  const owned = (ppid: number): boolean => {
    for (let p = ppid, n = 0; n < 64; n++) {
      if (kinds.has(p) || wrappers.has(p)) return true;
      const up = rows.get(p);
      if (!up) return false;
      if (isArchon(up.argv)) return true;
      p = up.ppid;
    }
    return false;
  };
  const procs: Proc[] = [];
  for (const [pid, kind] of kinds) {
    const r = rows.get(pid);
    if (r && !owned(r.ppid))
      procs.push({
        pid,
        kind,
        model: modelOf(r.argv),
        cwd: null,
        started_ms: now - r.etime * 1000,
      });
  }
  return procs.sort((a, b) => b.started_ms - a.started_ms);
}

/** `lsof -Fn` 输出里的 cwd：`p<pid>`、`fcwd` 后跟 `n<path>`。 */
export function parseLsof(out: string): Map<number, string> {
  const cwd = new Map<number, string>();
  let [pid, fd] = [0, ''];
  for (const l of out.split('\n')) {
    if (l.startsWith('p')) pid = Number(l.slice(1));
    else if (l.startsWith('f')) fd = l.slice(1);
    else if (l.startsWith('n') && fd === 'cwd') cwd.set(pid, l.slice(1));
  }
  return cwd;
}

/** twin-agent `list` 的 TSV：`job_id\tstate\thost agent mode workspace_mode path`（元数据缺失时只有前两列）。 */
export function parseQueue(out: string): Remote[] {
  return out
    .split('\n')
    .map(l => l.split('\t'))
    .filter(([, state]) => REMOTE_ACTIVE.has(state))
    .map(([id, state, meta = '']) => {
      const [host = '?', agent = '?'] = meta.split(/\s+/).filter(Boolean);
      return { id, state, host, agent };
    });
}

type Pools = Tiers['tiers'] | null;
type Rank = Pick<Owned, 'tier' | 'guess'>;
/** 显式角色原样用；否则模型只落在将军/军师之一的池里时推断为该档，两边都有或都没有为 null。 */
export function rankOf(role: Tier | null | undefined, model: string | null, pools: Pools): Rank {
  if (role) return { tier: role, guess: false };
  const hit = (['general', 'strategist'] as const).filter(t =>
    Object.values(pools?.[t]?.pools ?? {}).some(ms => model !== null && ms.includes(model))
  );
  return hit.length === 1 ? { tier: hit[0], guess: true } : { tier: null, guess: false };
}

// 心跳先归到最近的锚点（会话/作业/进程）：派生会话的心跳归它的作业或进程，不会顶替祖先元帅会话的心跳。
// 作业角色取 --role，其次心跳 role，最后按模型池推断；owner 从 wrapper（已退出则作业 pid）沿 ppid 找会话。
export function attach(
  rows: term.Rows,
  sessions: term.Session[],
  jobs: Job[],
  procs: Proc[],
  lives: term.Live[],
  pools: Pools
): Pick<Activity, 'jobs' | 'procs'> & { bound: Map<object, term.Live>; sessions: term.Session[] } {
  const leaders = new Map(sessions.flatMap(s => s.pids.map(p => [p, s] as const)));
  const anchors = new Map<number, object>([
    ...sessions.flatMap(s => s.pids.map(p => [p, s] as const)),
    ...jobs.flatMap(j => [[j.wrapper_pid, j] as const, [j.pid, j] as const]),
    ...procs.map(p => [p.pid, p] as const),
  ]);
  const host = hostname();
  const conversations = new Map<object, Map<string, term.Session>>(
    sessions.filter(s => s.tty === 'ACP').map(s => [s, new Map()])
  );
  const bound = term.bindLive(anchors, lives, rows, (anchor, live) => {
    const byId = conversations.get(anchor);
    if (!byId) return anchor;
    const id = live.session_id?.trim();
    if (!id || live.client !== 'agy' || live.host !== host || !live.pid_start || !live.pid)
      return undefined;
    const session = leaders.get(live.pid);
    if (session !== anchor || rows.get(live.pid)?.pidStart !== live.pid_start) return undefined;
    const projected = byId.get(id) ?? { ...session };
    byId.set(id, projected);
    return projected;
  });
  const own = (x: Job | Proc, role: Tier | null | undefined, ...pids: number[]): Owned => ({
    ...rankOf(role ?? bound.get(x)?.role, x.model, pools),
    owner:
      pids.map(p => term.up(leaders, p, rows)).find(s => s && s.tty !== 'ACP')?.pids[0] ?? null,
  });
  return {
    bound,
    sessions: sessions.flatMap(s => {
      const byId = conversations.get(s);
      return byId?.size ? [...byId.values()] : [s];
    }),
    jobs: jobs.map(j => ({
      ...j,
      pidAlive: rows.has(j.pid),
      heartbeatAt: bound.get(j)?.at ?? null,
      model:
        j.model ??
        bound.get(j)?.model ??
        sessionModel(bound.get(j)?.transcript_path ?? null, j.kind),
      ...own(j, j.role, j.wrapper_pid, j.pid),
    })),
    procs: procs.map(p => ({
      ...p,
      model:
        p.model ??
        bound.get(p)?.model ??
        sessionModel(bound.get(p)?.transcript_path ?? null, p.kind),
      ...own(p, null, p.pid),
    })),
  };
}

/** Recorded ownership wins; watcher/cwd inference is only for references without ownership evidence. */
export function ownership(
  x: RunRef,
  rows: term.Rows,
  sessions: term.Session[],
  terms: term.Term[],
  pids: number[] = [],
  probe = (who: Launcher | Identity) =>
    presence(who, process.env.SUPERAGENT_HOME ?? join(homedir(), '.superagent'))
): Ownership {
  const leaders = new Map(sessions.flatMap(s => s.pids.map(p => [p, s.pids[0]] as const)));
  const owned = (t: term.Term, inferred: boolean): Ownership => ({
    owner: t.pid,
    ...(t.tty === 'ACP' && t.session_id ? { owner_session_id: t.session_id } : {}),
    inferred,
  });
  const controller = x.controller === undefined ? x.launcher : x.controller;
  if (controller && probe(controller).state === 'online' && rows.has(controller.pid)) {
    const leader = leaders.get(controller.pid);
    const t = terms.find(
      t =>
        t.pid === leader &&
        t.kind === controller.client &&
        (t.tty !== 'ACP' || (t.session_id && t.session_id === controller.session_id))
    );
    if (t) return owned(t, false);
  }
  if (x.controller !== undefined || x.launcher) return { owner: null, inferred: false };
  const watchers = [...rows]
    .filter(([, r]) => {
      const a = ['bun', 'node'].includes(basename(r.argv[0])) ? r.argv.slice(1) : r.argv;
      return (
        (basename(a[0] ?? '') === 'superagent' || a[0]?.endsWith('/wetamp/src/cli.ts')) &&
        ['wait', 'status', 'board'].includes(a[1]) &&
        a.slice(2).find(arg => /^\d{8}-\d{6}-[0-9a-f]{4}$/.test(arg)) === x.run_id
      );
    })
    .map(([pid]) => pid);
  const owners = [
    ...new Set(
      [...watchers, ...pids]
        .map(p => term.up(leaders, p, rows))
        .filter(p => p !== undefined && terms.some(t => t.pid === p && t.tty !== 'ACP'))
    ),
  ];
  if (owners.length === 1) return { owner: owners[0] ?? null, inferred: false };
  const cwd = resolve(x.cwd);
  const inside = (root: string): boolean =>
    cwd === root || cwd.startsWith(root.endsWith(sep) ? root : root + sep);
  const hits = terms.filter(t => t.cwd && inside(resolve(t.cwd)));
  if (hits.length === 1) return owned(hits[0], true);
  return { owner: null, inferred: false };
}
export const visible = (ended: string | number | null | undefined, now: number): boolean =>
  ended === null ||
  (ended !== undefined &&
    now - (typeof ended === 'number' ? ended : Date.parse(ended)) <= 30 * 60_000);
export const processJobs = (jobs: Job[]): Job[] =>
  jobs.filter(j => ['queued', 'running'].includes(j.state));

type Procs = Pick<Activity, 'jobs' | 'procs' | 'terms' | 'runs'>;
async function scan(
  now: number,
  jobs: Job[],
  pools: Pools,
  signal?: AbortSignal,
  runs: RunRef[] = []
): Promise<Procs> {
  const t0 = Date.now();
  const ps = await capture(['ps', '-axo', PS_FIELDS], SOURCE_TIMEOUT_MS, signal);
  if (ps.code !== 0) throw new Error(`ps exited ${String(ps.code)}`);
  const rows = psRows(ps.out);
  // ps drops quoting in Orca's executable path. Confirm the executable for split paths.
  const split = [...rows].filter(
    ([, r]) =>
      !term.cliOf(r.argv) && r.argv.slice(1).some(arg => arg.endsWith('/agy_acp_server.par'))
  );
  if (split.length) {
    const left = Math.max(1, SOURCE_TIMEOUT_MS - (Date.now() - t0));
    const { out } = await capture(
      ['ps', '-p', split.map(([pid]) => pid).join(','), '-o', 'pid=,comm='],
      left,
      signal
    );
    for (const line of out.split('\n')) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      const row = match && rows.get(Number(match[1]));
      if (row && basename(match[2]) === 'agy_acp_server.par') row.argv = ['agy_acp_server.par'];
    }
  }
  const active = processJobs(jobs);
  const wrappers = new Set(active.map(j => j.wrapper_pid));
  const procs = parsePs(rows, now, wrappers);
  const sessions = term.findSessions(rows);
  const lives = term.readLive(join(home().sa, 'live'), now, true);
  const own = attach(rows, sessions, active, procs, lives, pools);
  // 一次 lsof 取全部 fd：cwd，以及 codex 握着的 rollout（只在回合中写入时打开）。
  // 已退出的 pid 让 lsof 返回 1，其余照常输出：只看输出；与 ps 共用 3s 额度
  const pids = [
    ...procs.map(p => p.pid),
    ...sessions.filter(s => s.tty !== 'ACP').flatMap(s => s.pids),
  ].slice(0, CWD_MAX);
  const left = Math.max(1, SOURCE_TIMEOUT_MS - (Date.now() - t0));
  const out = pids.length
    ? (await capture(['lsof', '-p', pids.join(','), '-Fn'], left, signal)).out
    : '';
  const cwd = parseLsof(out);
  const terms = term.settle(own.sessions, own.bound, cwd, term.parseRollouts(out), now);
  // prettier-ignore
  const passive = new Map(attach(new Map(), [], jobs.filter(j => !active.includes(j)), [], [], pools).jobs.map(j => [j.id, j]));
  // prettier-ignore
  const activeOwned = new Map(own.jobs.map(j => [j.id, { ...j, ...ownership({ run_id: j.id, cwd: j.cwd, launcher: j.launcher }, rows, sessions, terms, [j.wrapper_pid, j.pid]) }]));
  return {
    runs: runs.map(r => ({ ...r, ...ownership(r, rows, sessions, terms) })),
    jobs: jobs.map(j => {
      const projected = activeOwned.get(j.id) ?? passive.get(j.id);
      if (!projected) throw new Error(`job ${j.id}: missing activity projection`);
      return projected;
    }),
    procs: own.procs.map(p => ({ ...p, cwd: cwd.get(p.pid) ?? null })),
    terms,
  };
}

async function remoteOf(signal?: AbortSignal): Promise<Remote[]> {
  const bin =
    process.env.TWIN_AGENT_QUEUE_CLIENT ??
    join(homedir(), 'work/_mcp_workspace/tools/twin-agent/twin-agent-queue-client');
  if (!existsSync(bin)) return [];
  const r = await capture([bin, 'list'], SOURCE_TIMEOUT_MS, signal);
  return r.code === 0 ? parseQueue(r.out) : [];
}

export async function loadActivity(
  now: number,
  signal?: AbortSignal,
  runs: RunRef[] = []
): Promise<Activity> {
  const notes: string[] = [];
  const note = (src: string, e: unknown): void => {
    notes.push(`${src}: ${tail((e as Error).message, 120)}`);
  };
  let jobs: Job[] = [],
    jobHistory: Job[] = [];
  try {
    const r = cachedJobs();
    jobHistory = r.jobs;
    jobs = r.jobs.filter(j => recent(j, now));
    for (const b of r.bad) note('jobs', new Error(b));
  } catch (e) {
    note('jobs', e);
  }
  let pools: Pools = null;
  try {
    pools = loadTiers().tiers;
  } catch (e) {
    note('tiers', e); // 只影响角色推断：显式角色照常
  }
  const [cached, remote] = await Promise.all([
    staleSource(scanCache, home().sa, 15_000, () => scan(now, jobs, pools, signal, runs)).catch(
      (e: unknown): Procs => {
        note('procs', e);
        return {
          jobs: attach(new Map(), [], jobs, [], [], pools).jobs,
          procs: [],
          terms: [],
          runs: runs.map(r => ({ run_id: r.run_id, cwd: r.cwd, owner: null, inferred: false })),
        };
      }
    ),
    staleSource(
      remoteCache,
      `${home().sa}\0${process.env.TWIN_AGENT_QUEUE_CLIENT ?? 'default'}`,
      30_000,
      () => remoteOf(signal)
    ).catch(() => []), // 远端不可达不是看板的问题：静默省略
  ]);
  const oldJobs = new Map(cached.jobs.map(job => [job.id, job]));
  const fallback = new Map(
    attach(new Map(), [], jobs, [], [], pools).jobs.map(job => [job.id, job])
  );
  const oldRuns = new Map(cached.runs?.map(run => [run.run_id, run]) ?? []);
  const act: Procs = {
    ...cached,
    jobs: jobs.map(job => {
      const prior = oldJobs.get(job.id) ?? fallback.get(job.id);
      if (!prior) throw new Error(`job ${job.id}: missing cached activity projection`);
      return { ...prior, ...job };
    }),
    runs: runs.map(run => {
      const cached = oldRuns.get(run.run_id);
      return {
        ...cached,
        ...run,
        owner: cached?.owner ?? null,
        inferred: cached?.inferred ?? false,
      };
    }),
  };
  return { ...act, remote, notes, jobHistory };
}

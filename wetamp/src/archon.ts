import { inspectProcess } from './launcher';
// Archon CLI 调用与崩溃恢复。全部经 wetamp/bin/archon，状态只在 $ARCHON_HOME。
import {
  openSqliteLeaseDatabase,
  type SqliteLeaseDatabase,
} from '@archon/core/workflows/sqlite-lease-store';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { archonMutation, coord } from './coord';
import { WETAMP, home } from './config';
import { toSqlUtcTimestamp } from './date-arg';
import type { Ledger } from './cli';
import { executionOwnership, recoveryAdmissionAction, unknownEffects } from './recovery';
import type { RunWaitResult } from '@archon/core/services/run-attention-watch';

export interface Exec {
  code: number;
  out: string;
  err: string;
}
export type Json = Record<string, unknown>;

export class RunQueryError extends Error {
  constructor(
    public readonly kind: 'not_found',
    id: string
  ) {
    super(`workflow get ${id}: ${kind}`);
  }
}

/** `workflow get --json --verbose` 中本层读取的字段（PoC 实测）。 */
export type { ExecutionRunView as RunView } from '@archon/workflows/execution-lifecycle';
import type { ExecutionRunView as RunView } from '@archon/workflows/execution-lifecycle';
// SA_ARCHON_BIN：测试桩；空串视同未设（子进程靠空串屏蔽继承值）
const archonBin = (): string => {
  const stub = process.env.SA_ARCHON_BIN;
  return stub !== undefined && stub !== '' ? stub : join(WETAMP, 'bin', 'archon');
};

/**
 * 拉起 worker 的进程环境：Claude/Codex 子进程及其 hooks 据此判定为派生会话（N-1 禁再派生）。
 * Archon 不支持按节点注入 env，一个进程跑全部节点；调用方已是 general/reviewer 时保留该角色，
 * 不把 reviewer 降成可写的 worker。reviewer 节点的只读边界在执行层（generate 逐节点生成）：
 * 评审节点允许测试写入，以 mutates_checkout:false 在结束时检查 checkout 污染；
 * hooks 白名单只是纵深防御。
 */
const workerEnv = (): Record<string, string | undefined> => ({
  ...process.env,
  // Routing identity belongs to the CLI entrypoint; child CLIs derive their own via the shim.
  SA_SERVED_RUN: '',
  SA_HISTORICAL_RUN: '',
  SUPERAGENT_ROLE: ['general', 'reviewer'].includes(process.env.SUPERAGENT_ROLE ?? '')
    ? process.env.SUPERAGENT_ROLE
    : 'worker',
  SUPERAGENT_HOME: home().sa,
});

/** 同步子进程（archon 查询、--detach 启动、supervisor）的期限：挂死的子进程不能卡住 tick 或 wait。 */
export const QUERY_TIMEOUT_MS = 120_000;

interface LaunchIntent {
  path: string;
  token: string;
}
// The shell registers its own identity before exec: the PID then belongs to the actual Archon CLI.
const registerLaunch = (): string => `
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
const [path, token, pid] = process.argv.slice(1);
const intent = JSON.parse(readFileSync(path, 'utf8'));
if (intent.token !== token) throw new Error('launch reservation changed');
const {createRequire} = await import('node:module');
const birth = createRequire(import.meta.path)(${JSON.stringify(join(WETAMP, 'hooks/identity.cjs'))}).inspect(Number(pid));
if (birth.state !== 'online') throw new Error('launch identity unavailable');
intent.pid = Number(pid); intent.pid_start = birth.start;
const tmp = path + '.' + token; writeFileSync(tmp, JSON.stringify(intent)); renameSync(tmp, path);
`;
export function archon(
  args: string[],
  cwd?: string,
  intent?: LaunchIntent,
  timeoutMs = QUERY_TIMEOUT_MS,
  extraEnv?: Record<string, string | undefined>
): Exec {
  // 只有 run/resume/approve --detach 拉起 worker；status/get/doctor 等查询保持调用方环境
  const launches = ['run', 'resume', 'approve'].includes(args[1]) && args.includes('--detach');
  const cmd = intent
    ? [
        'bash',
        '-c',
        '"$1" -e "$2" "$3" "$4" "$$" || exit 1; shift 4; exec "$@"',
        'sa-admission',
        process.execPath,
        registerLaunch(),
        intent.path,
        intent.token,
        archonBin(),
        ...args,
      ]
    : [archonBin(), ...args];
  const p = Bun.spawnSync(cmd, {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...(launches ? workerEnv() : process.env),
      ...extraEnv,
      ...(archonMutation(args) ? coord().admissionEnv(true) : {}),
    },
    timeout: timeoutMs,
  });
  const code = Number.isInteger(p.exitCode) ? p.exitCode : -1;
  const err = code === -1 ? `timed out after ${String(timeoutMs / 1000)}s` : '';
  return { code, out: p.stdout.toString(), err: err || p.stderr.toString() };
}

/** `--json` 可能输出多段 JSON（PoC #16）：取最后一个从行首开始的完整对象。 */
export function lastJson(text: string): Json | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      return JSON.parse(lines.slice(i).join('\n')) as Json;
    } catch {
      /* 不是对象起点，继续向前 */
    }
  }
  return null;
}

const jsonOf = (args: string[], r: Exec): Json => {
  const j = lastJson(r.out);
  if (!j)
    throw new Error(
      `archon ${args.slice(0, 2).join(' ')} exit ${String(r.code)}: ${errorExcerpt(r.err || r.out)}`
    );
  return j;
};

export function archonJson(args: string[], cwd?: string, intent?: LaunchIntent): Json {
  return jsonOf(args, archon([...args, '--json'], cwd, intent));
}

/** Cheap change detector only; CLI still owns the run/event projection. No DB is created.
 * PostgreSQL and test stubs without a registry use the existing CLI query path. */
export function runRevision(id: string): string | null {
  const path = join(home().archon, 'archon.db');
  if (process.env.DATABASE_URL || !existsSync(path)) return null;
  const db = openSqliteLeaseDatabase(home().archon);
  try {
    const row = db
      .query(
        `SELECT status, last_activity_at, completed_at, metadata,
      (SELECT COUNT(*) FROM remote_agent_workflow_events WHERE workflow_run_id = r.id) AS events
      FROM remote_agent_workflow_runs r WHERE id = ?`
      )
      .get(id);
    return row ? new Bun.CryptoHasher('sha256').update(JSON.stringify(row)).digest('hex') : null;
  } finally {
    db.close();
  }
}

/** One SQLite pass for report caches; null keeps PostgreSQL and test stubs on the live path. */
export function reportRunRevisions(ids?: string[]): Map<string, string> | null {
  const path = join(home().archon, 'archon.db');
  if (process.env.DATABASE_URL || !existsSync(path)) return null;
  if (ids?.length === 0) return new Map();
  const db = openSqliteLeaseDatabase(home().archon);
  try {
    const rows = db
      .query(
        `SELECT id, status, last_activity_at, completed_at, metadata,
      (SELECT COUNT(*) FROM remote_agent_workflow_events WHERE workflow_run_id = r.id) AS events
      FROM remote_agent_workflow_runs r${ids ? ` WHERE id IN (${ids.map(() => '?').join(',')})` : ''}`
      )
      .all(...(ids ?? [])) as Record<string, unknown>[];
    return new Map(
      rows.map(row => [
        String(row.id),
        new Bun.CryptoHasher('sha256').update(JSON.stringify(row)).digest('hex'),
      ])
    );
  } finally {
    db.close();
  }
}

export function runStatuses(): Map<string, RunView['status']> | null {
  const path = join(home().archon, 'archon.db');
  if (process.env.DATABASE_URL || !existsSync(path)) return null;
  const db = openSqliteLeaseDatabase(home().archon);
  try {
    // prettier-ignore
    const rows = db.query<{ id: string; status: RunView['status'] }, []>('SELECT id, status FROM remote_agent_workflow_runs').all();
    return new Map(rows.map(row => [row.id, row.status]));
  } finally {
    db.close();
  }
}

export function runAdoptionStates(): Map<
  string,
  Pick<RunView, 'status' | 'last_activity_at' | 'completed_at'>
> | null {
  const path = join(home().archon, 'archon.db');
  if (process.env.DATABASE_URL || !existsSync(path)) return null;
  const db = openSqliteLeaseDatabase(home().archon);
  try {
    const rows = db
      .query<
        RunView,
        []
      >('SELECT id, status, last_activity_at, completed_at FROM remote_agent_workflow_runs')
      .all();
    return new Map(rows.map(run => [run.id, run]));
  } finally {
    db.close();
  }
}

/** GC needs only these run-row fields; keep PostgreSQL and CLI stubs on their existing path. */
export function runProjections(ids: string[]): Map<string, RunView> | null {
  const path = join(home().archon, 'archon.db');
  if (process.env.DATABASE_URL || process.env.SA_ARCHON_BIN || !existsSync(path)) return null;
  const requested = [...new Set(ids)];
  if (requested.length === 0) return new Map();
  const db = openSqliteLeaseDatabase(home().archon);
  try {
    const rows = db
      .query<RunView, string[]>(
        `SELECT id, status, working_path, output_root, started_at, completed_at FROM remote_agent_workflow_runs
         WHERE id IN (${requested.map(() => '?').join(',')})`
      )
      .all(...requested);
    return new Map(rows.map(run => [run.id, run]));
  } finally {
    db.close();
  }
}

const startedSql = (col: string): string =>
  `COALESCE(strftime('%Y-%m-%d %H:%M:%f', ${col}), replace(substr(${col}, 1, 19), 'T', ' '))`;

const liveEvents = 'remote_agent_workflow_events';
const triggerArchive = 'remote_agent_workflow_event_archive';
function eventTables(db: SqliteLeaseDatabase, prefix = '') {
  const exists = db.query(`SELECT 1 FROM ${prefix}sqlite_master WHERE type='table' AND name=?`);
  return [
    liveEvents,
    ...[triggerArchive, 'workflow_events_archive'].filter(name => exists.get(name)),
  ];
}

// prettier-ignore
export function compactWorkflowEvents(dryRun = false, { retentionMs = 7 * 86400_000, maxPayloadBytes = 4096 } = {}) {
  const root = home().archon;
  const stats = { deleted: 0, compacted: 0, vacuumed: false };
  if (process.env.DATABASE_URL || !existsSync(join(root, 'archon.db')))
    return { action: 'skipped', ...stats };
  let db: SqliteLeaseDatabase | undefined;
  try {
    const sql = openSqliteLeaseDatabase(root, dryRun ? { readonly: true } : { readwrite: true, create: false });
    db = sql;
    const cutoff = new Date(Date.now() - retentionMs).toISOString();
    const runColumns = new Set(sql.query<{ name: string }, []>('PRAGMA table_info(remote_agent_workflow_runs)').all().map(r => r.name));
    const timestamps = ['completed_at', ...(runColumns.has('last_activity_at') ? ['last_activity_at'] : []), ...(runColumns.has('started_at') ? ['started_at'] : [])].join(',');
    const timestampExpr = timestamps.includes(',') ? `COALESCE(${timestamps})` : timestamps;
    const expiredRuns = new Set(sql.query<{ id: string }, [string]>(`SELECT id FROM remote_agent_workflow_runs
      WHERE status IN ('completed','failed','cancelled')
      AND julianday(${timestampExpr}) < julianday(?)`).all(cutoff).map(r => r.id));
    if (!expiredRuns.size) return { action: dryRun ? 'dry-run' : 'compacted', ...stats };
    const tables = eventTables(sql);
    const triggered = tables.includes(triggerArchive);
    if (triggered && !dryRun)
      sql.run(`CREATE TEMP TABLE batch AS SELECT rowid AS rid,id,workflow_run_id,event_order FROM ${liveEvents} LIMIT 0`);
    for (const table of tables) {
      const types = table === liveEvents ? ['provider_event', 'workflow_parse_warnings', 'workflow_failed'] : ['*'];
      for (const type of types) {
      let cursor = 0;
      const select = sql.query<{ rid: number; workflow_run_id: string; event_type: string; data: string; id: string; event_order: number | null }, [string, string, number, string, number]>(
        `SELECT rowid AS rid,workflow_run_id,event_type,data,id,event_order FROM ${table}
         WHERE (?='*' OR event_type=?) AND rowid > ? AND (? IN ('provider_event','*') OR length(CAST(data AS BLOB)) > ?)
         ORDER BY rowid LIMIT ${type === 'provider_event' ? '10000' : '500'}`);
      const batch = sql.transaction(() => {
        const rows = select.all(type, type, cursor, type, maxPayloadBytes);
        const eligible = rows.filter(r => expiredRuns.has(r.workflow_run_id) &&
          (r.event_type === 'provider_event' || Buffer.byteLength(r.data) > maxPayloadBytes));
        if (!rows.length) return;
        cursor = rows[rows.length - 1].rid;
        const ids = eligible.filter(r => r.event_type === 'provider_event').map(r => r.rid);
        let deleted = ids.length, compacted = 0;
        if (ids.length && !dryRun) {
          if (table === liveEvents && triggered) {
            sql.run(`INSERT INTO temp.batch SELECT rowid,id,workflow_run_id,event_order FROM ${liveEvents} WHERE rowid IN (${ids.join(',')})`);
            deleted += sql.run(`DELETE FROM ${triggerArchive} WHERE event_order IN (SELECT event_order FROM temp.batch WHERE event_order IS NOT NULL)`).changes;
            deleted += sql.run(`DELETE FROM ${triggerArchive} WHERE event_type='provider_event' AND id IN (SELECT id FROM temp.batch WHERE event_order IS NULL)`).changes;
          }
          sql.run(`DELETE FROM ${table} WHERE rowid IN (${ids.join(',')})`);
          if (table === liveEvents && triggered) {
            sql.run(`DELETE FROM ${triggerArchive} WHERE event_order IN (SELECT event_order FROM temp.batch WHERE event_order IS NOT NULL)`);
            sql.run(`DELETE FROM ${triggerArchive} WHERE event_type='provider_event' AND id IN (SELECT id FROM temp.batch WHERE event_order IS NULL)`);
            sql.run('DELETE FROM temp.batch');
          }
        }
        for (const row of eligible) {
          if (row.event_type === 'provider_event') continue;
          let value: unknown;
          try { value = JSON.parse(row.data); } catch { value = null; }
          const scalars: Record<string, unknown> = {};
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            if ('claim_check' in value) continue;
            for (const [key, v] of Object.entries(value)) {
              if (typeof v === 'string') scalars[key] = Buffer.byteLength(v) > maxPayloadBytes ? v.slice(0, 512) : v;
              else if (v === null || typeof v !== 'object') scalars[key] = v;
            }
          }
          const originalBytes = Buffer.byteLength(row.data);
          let summary = JSON.stringify({ ...scalars, claim_check: { original_bytes: originalBytes } });
          if (Buffer.byteLength(summary) > maxPayloadBytes) summary = JSON.stringify({ claim_check: { original_bytes: originalBytes } });
          if (!dryRun) sql.run(`UPDATE ${table} SET data=? WHERE rowid=?`, [summary, row.rid]);
          compacted++;
        }
        return { deleted, compacted };
      });
      for (;;) {
        const result = dryRun ? batch() : batch.immediate();
        if (!result) break;
        stats.deleted += result.deleted;
        stats.compacted += result.compacted;
      }
      }
    }
    if (!dryRun && (stats.deleted || stats.compacted)) {
      sql.run('PRAGMA wal_checkpoint(TRUNCATE)');
      if (sql.query(`SELECT 1 FROM pragma_freelist_count, pragma_page_size WHERE freelist_count * page_size >= 67108864
        AND NOT EXISTS (SELECT 1 FROM remote_agent_workflow_runs WHERE status='running')`).get()) {
        sql.run('VACUUM');
        stats.vacuumed = true;
      }
    }
    return { action: dryRun ? 'dry-run' : 'compacted', ...stats };
  } catch (error) {
    return { action: 'skipped', ...stats, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    db?.close();
  }
}

/** Report snapshot: read-only SQLite, complete histories of runs selected by started_at.
 * No provider/CLI processes, and no truncation of attempts crossing the window boundary. */
// prettier-ignore
export function reportRuns(since: string, until: string, opts?: { includeProviderEvents?: boolean; history?:boolean; state?: SqliteLeaseDatabase }) {
  if (!opts?.state && process.env.DATABASE_URL) return new Map<string, RunView & { workflow_name: string; events: import('@archon/workflows/schemas/workflow-event').WorkflowEventRow[] }>();
  const db = opts?.state ?? openSqliteLeaseDatabase(home().archon);
  const prefix = opts?.state ? 'engine.' : '';
  if(opts?.state) {
    const path=join(home().archon,'archon.db');
    if(!existsSync(path)) throw new Error('archon.db missing');
    db.run("ATTACH DATABASE ? AS engine",[path]);
  }
  const start = toSqlUtcTimestamp(since || '0001-01-01', '--since');
  const end = toSqlUtcTimestamp(until, '--until');
  try {
    return db.transaction(() => {
      const runs = db.query<Omit<RunView, 'metadata'> & Pick<import('@archon/workflows/schemas/workflow-run').WorkflowRun, 'workflow_name'> & { metadata: string | null; in_window: number }, [string, string]>(
        `SELECT *, (${startedSql('started_at')} >= ?1) AS in_window FROM ${prefix}remote_agent_workflow_runs WHERE ${startedSql('started_at')} < ?2 AND (${startedSql('started_at')} >= ?1 ${opts?.history ? "OR status='paused'" : ''})`
      ).all(start, end);
      type Event = import('@archon/workflows/schemas/workflow-event').WorkflowEventRow;
      const result = new Map<string, RunView & { workflow_name: string; events: Event[] }>();
      const windowIds: string[] = [];
      for (const { in_window, ...row } of runs) {
        if (in_window) windowIds.push(row.id);
        result.set(row.id, { ...row, metadata: JSON.parse(row.metadata ?? '{}') as RunView['metadata'], events: [] });
      }
      if (!windowIds.length) return result;
      const tables = eventTables(db, prefix);
      for (let i = 0; i < windowIds.length; i += 400) {
        const ids = windowIds.slice(i, i + 400);
        const queries = tables.map((table, rank) => `SELECT *, rowid AS source_order, ${String(rank)} AS source_rank FROM ${prefix}${table}
          WHERE workflow_run_id IN (${ids.map((_, n) => '?' + String(n + 1)).join(',')})
          AND event_type != 'workflow_parse_warnings'${opts?.includeProviderEvents === false ? " AND event_type != 'provider_event'" : ''}`);
        const rows = db.query<Omit<Event, 'data'> & { data: string; source_order:number; source_rank:number }, string[]>(
          queries.join(' UNION ALL ') + ' ORDER BY workflow_run_id, event_order, created_at, source_rank, source_order'
        ).all(...ids);
        const seenIds = new Set<string>();
        const seenTupleRank = new Map<string, number>();
        for (const row of rows) {
          if (typeof row.id === 'string' && row.id.length > 0) {
            if (seenIds.has(row.id)) continue;
            seenIds.add(row.id);
          } else if (tables.length > 1) {
            const tuple = [row.workflow_run_id, row.event_order, row.event_type, row.step_name ?? '', row.created_at, row.data].join('\0');
            const firstRank = seenTupleRank.get(tuple);
            if (firstRank !== undefined && firstRank !== row.source_rank) continue;
            if (firstRank === undefined) seenTupleRank.set(tuple, row.source_rank);
          }
          const events = result.get(row.workflow_run_id)?.events;
          if (!events) continue;
          const event = { ...row, data: JSON.parse(row.data) as Event['data'] };
          Reflect.deleteProperty(event, 'source_rank');
          events.push(event);
        }
      }
      return result;
    })();
  } finally { if(!opts?.state) db.close(); }
}

export const tail = (s: string, n = 400): string => s.trim().slice(-n);

export const errorExcerpt = (s: string, n = 400): string => {
  s = s.trim();
  if (s.length <= n) return s;
  const head = Math.min(n - 1, Math.max(s.indexOf('\n'), Math.ceil((n - 1) / 2)));
  return s.slice(0, head) + '…' + s.slice(s.length - (n - head - 1));
};

/** Ledger order preserves generation chronology; each engine run contributes once. */
export const archonRunIds = (l: Pick<Ledger, 'archon_run_id' | 'adoptions'>): string[] => [
  ...new Set([...(l.adoptions ?? []).flatMap(a => [a.from, a.to]), l.archon_run_id]),
];

/** Archon 要求 cwd 在 git 仓库内；传 run 的目标 repo，避免把别的仓库登记成 codebase。 */
export function getRun(id: string, cwd?: string): RunView {
  return runOf(
    id,
    archonJson(['workflow', 'get', id, '--verbose'], cwd && existsSync(cwd) ? cwd : undefined)
  );
}

/** Native attention is a notification, not a verbose RunView: classification still needs one get.
 * Native wait owns the remaining business deadline; the existing query budget separately
 * bounds CLI startup/shutdown overhead so a cold start cannot consume the wait's margin. */
export function waitNotification(id: string, cwd: string, seconds: number): RunWaitResult {
  const timeoutMs = Math.ceil(seconds * 1000) + QUERY_TIMEOUT_MS;
  if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(timeoutMs))
    throw new Error('workflow wait timeout must be a positive finite number of seconds');
  const args = ['workflow', 'wait', id, '--json', '--timeout', String(seconds)];
  const r = archon(args, cwd, undefined, timeoutMs);
  const j = jsonOf(args, r);
  const kinds: RunWaitResult['kind'][] = [
    'attention',
    'owner_lost',
    'deadline',
    'aborted',
    'not_found',
  ];
  const kind = kinds.find(k => k === j.result);
  if (
    ![0, 3].includes(r.code) ||
    j.ok !== true ||
    j.action !== 'wait' ||
    j.runId !== id ||
    !kind ||
    (kind === 'attention' && (typeof j.attention !== 'object' || j.attention === null)) ||
    (['deadline', 'owner_lost'].includes(kind) && typeof j.observedStatus !== 'string')
  )
    throw new Error(`workflow wait ${id}: ${errorExcerpt(r.err || r.out)}`);
  if (kind === 'aborted' || kind === 'not_found') throw new Error(`workflow wait ${id}: ${kind}`);
  return {
    kind,
    ...(kind === 'attention'
      ? { attention: j.attention }
      : { runId: id, observedStatus: j.observedStatus }),
  } as RunWaitResult;
}

function runOf(id: string, j: Json): RunView {
  if (typeof j.id !== 'string' || typeof j.status !== 'string')
    throw new Error(`workflow get ${id}: ${JSON.stringify(j).slice(0, 300)}`);
  return j as unknown as RunView;
}

/**
 * getRun 的异步版（board 并行查询用）：同一子命令、同一解析，外加超时与取消。子进程自成进程组（detached），
 * 超时或 abort 时整组 SIGKILL：只杀直接子进程的话，它派生的进程仍握着 stdout 管道，读管道会一直挂到它们退出。
 */
async function archonJsonAsync(
  args: string[],
  cwd: string | undefined,
  opts: { timeoutMs: number; signal?: AbortSignal }
): Promise<Json> {
  opts.signal?.throwIfAborted();
  const p = Bun.spawn([archonBin(), ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    detached: true,
    env: { ...process.env },
  });
  let onAbort = (): void => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const killed = new Promise<never>((_, reject) => {
    const kill = (why: string): void => {
      try {
        process.kill(-p.pid, 'SIGKILL');
      } catch (e) {
        // ESRCH：整组已退出；其余错误（如 EPERM）原样交给调用方
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') {
          reject(e as Error);
          return;
        }
      }
      reject(new Error(`archon ${args.slice(0, 2).join(' ')}: ${why}`));
    };
    timer = setTimeout(() => {
      kill(`timed out after ${String(opts.timeoutMs)}ms`);
    }, opts.timeoutMs);
    onAbort = () => {
      kill('aborted');
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const [out, err, code] = await Promise.race([
      Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]),
      killed,
    ]);
    return jsonOf(args, { code, out, err });
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

export async function getRunAsync(
  id: string,
  cwd: string | undefined,
  opts: { timeoutMs: number; signal?: AbortSignal }
): Promise<RunView> {
  const result = await archonJsonAsync(['workflow', 'get', id, '--verbose', '--json'], cwd, opts);
  if (result.error === 'not_found') throw new RunQueryError('not_found', id);
  return runOf(id, result);
}

/** One targeted database query plus one event query supplies every requested board projection. */
export async function getRunsAsync(
  ids: string[],
  cwd: string | undefined,
  opts: { timeoutMs: number; signal?: AbortSignal }
): Promise<Map<string, RunView>> {
  const requested = [...new Set(ids)];
  if (requested.length === 0) return new Map();
  if (process.env.SA_ARCHON_BIN) {
    const result = await archonJsonAsync(
      ['workflow', 'runs', '--ids', requested.join(','), '--verbose', '--json'],
      cwd,
      opts
    );
    if (!Array.isArray(result.runs)) throw new Error('archon workflow runs: invalid runs payload');
    return new Map(
      result.runs.map(value => {
        const run = runOf('batch', value as Json);
        return [run.id, run];
      })
    );
  }
  const path = join(home().archon, 'archon.db');
  if (!process.env.DATABASE_URL && !existsSync(path))
    throw new Error(`archon database not found: ${path}`);
  opts.signal?.throwIfAborted();
  const [{ pool }, { normalizeWorkflowRun }, { listEventsForRuns }, projection] = await Promise.all(
    [
      import('@archon/core/db/connection'),
      import('@archon/core/db/workflow-run-normalization'),
      import('@archon/core/db/workflow-events'),
      import('@archon/cli/commands/workflow'),
    ]
  );
  const placeholders = requested.map((_, index) => `$${String(index + 1)}`);
  const result = await pool.query<
    import('@archon/core/db/workflow-run-normalization').WorkflowRunRow
  >(
    `SELECT *, CAST(origin AS TEXT) AS origin FROM remote_agent_workflow_runs WHERE id IN (${placeholders.join(',')})`,
    requested
  );
  const runs = result.rows.map(normalizeWorkflowRun);
  const events = await listEventsForRuns(requested, projection.NODE_SUMMARY_EVENT_TYPES);
  opts.signal?.throwIfAborted();
  return new Map(
    runs.map(run => {
      const value = JSON.parse(
        JSON.stringify({ ...run, nodes: projection.buildRunNodes(run, events.get(run.id) ?? []) })
      ) as Json;
      return [run.id, runOf(run.id, value)];
    })
  );
}

export function pidAlive(pid: number): boolean {
  return inspectProcess(pid).state !== 'offline';
}

/** Only a confirmed dead executor can enter REC recovery; COORD owns controller admission. */
export function ownerLost(run: RunView): boolean {
  return run.status === 'running' && executionOwnership(run).state === 'offline';
}

/** Reuse Archon's exact-run owner endpoint before changing lifecycle state. */
function liveOwnerAnswering(id: string): boolean | undefined {
  const source = Bun.resolveSync('@archon/core/services/run-live-owner', import.meta.dir);
  const p = Bun.spawnSync(
    [
      process.execPath,
      '-e',
      `import { isRunOwnerAnswering } from ${JSON.stringify(source)}; console.log(await isRunOwnerAnswering(process.argv[1]));`,
      id,
    ],
    { stdout: 'pipe', stderr: 'pipe', timeout: 5000 }
  );
  const out = p.stdout.toString().trim();
  return p.exitCode === 0 && ['true', 'false'].includes(out) ? out === 'true' : undefined;
}

/** busy：recover 锁被另一进程持有（它正在恢复同一 run）。不是业务失败：调用方重读状态再定，不计次、不记处置。 */
export type {
  ResumeExecutionResult as RecoverResult,
  Lock,
} from '@archon/workflows/execution-lifecycle';
import {
  resumeExecution,
  admitExecution,
  type Admission,
  executionLock as lock,
} from '@archon/workflows/execution-lifecycle';
import { claimInterruptedExecution } from '@archon/core/workflows/execution-lifecycle';
export { lock };
/** The engine owns launch reservations; the adapter supplies a read-only registry count. */
export function admitRun(): Admission {
  return admitExecution({
    root: home().archon,
    inspectProcess,
    countActive: () => {
      const path = join(home().archon, 'archon.db');
      if (process.env.DATABASE_URL || !existsSync(path)) return 0;
      const db = openSqliteLeaseDatabase(home().archon);
      try {
        return (
          db
            .query<
              { n: number },
              []
            >("select count(*) as n from remote_agent_workflow_runs where status not in ('completed','failed','cancelled','paused')")
            .get()?.n ?? 0
        );
      } finally {
        db.close();
      }
    },
    launch: archonJson,
  });
}

/** Transport adapter only; Archon owns continuation fences and interrupted-run transitions. */
export function recover(
  ...args: Parameters<typeof resumeExecution> extends [unknown, ...infer Rest] ? Rest : never
): ReturnType<typeof resumeExecution> {
  const result = resumeExecution(
    {
      root: home().archon,
      inspectProcess,
      getRun,
      liveOwnerAnswering,
      reconcileEffects: unknownEffects,
      claimInterrupted: (run, claim) => claimInterruptedExecution(home().archon, run, claim),
      launch: archon,
      parseAck: lastJson,
    },
    ...args
  );
  if (!result.ok && result.reason === 'recovery_admission_unknown')
    result.action = recoveryAdmissionAction(args[5]?.operatorId ?? args[0]);
  return result;
}

/** 脱离本进程的 archon 子进程（signal/wake 会在调用进程内执行剩余 DAG）；输出追加到 log。 */
export function archonDetached(
  args: string[],
  log: string,
  cwd?: string,
  inheritLock = false,
  engineSnapshot?: string
): number {
  const fd = openSync(log, 'a');
  const p = spawn(
    engineSnapshot ? join(engineSnapshot, 'wetamp', 'bin', 'archon') : archonBin(),
    args,
    {
      cwd,
      detached: true,
      stdio: ['ignore', fd, fd],
      env: { ...workerEnv(), ...(archonMutation(args) ? coord().admissionEnv(inheritLock) : {}) },
    }
  );
  closeSync(fd); // 子进程已继承 fd；不关的话 tick/wait 每次调用泄漏一个
  p.unref();
  return p.pid ?? -1;
}

const SIGNAL_ACK_MS = 30_000;

/** 对 sa.human.* 事件门发 signal；引擎清掉这次暂停（状态离开 paused 或换了 resumeAt）即视为接受。 */
export function signalHuman(
  run: RunView,
  data: unknown,
  log: string,
  cwd: string,
  engineSnapshot?: string
): { ok: true; pid: number; log: string } | { ok: false; reason: string } {
  const w = run.metadata?.wait;
  if (run.status !== 'paused' || !w?.event?.startsWith('sa.human.'))
    return { ok: false, reason: `run ${run.id} is not waiting for a human signoff` };
  const args = ['workflow', 'signal', run.id, '--event', w.event, '--resume-at', w.resumeAt];
  // This parent waits for the signal acknowledgement while holding admission; verify and inherit its lock.
  const pid = archonDetached(
    [...args, '--data', JSON.stringify(data), '--json'],
    log,
    cwd,
    true,
    engineSnapshot
  );
  for (const end = Date.now() + SIGNAL_ACK_MS; Date.now() < end; ) {
    const now = getRun(run.id, cwd);
    if (now.status !== 'paused' || now.metadata?.wait?.resumeAt !== w.resumeAt)
      return { ok: true, pid, log };
    Bun.sleepSync(500);
  }
  return {
    ok: false,
    reason: `signal not admitted within ${String(SIGNAL_ACK_MS / 1000)}s; see ${log}`,
  };
}

export function dueWorkflowContinuations(): string[] {
  const result = archonJson(['workflow', 'due']);
  if (result.ok !== true)
    throw new Error(typeof result.error === 'string' ? result.error : 'workflow due failed');
  if (!Array.isArray(result.runs) || result.runs.some(id => typeof id !== 'string'))
    throw new Error('workflow due returned invalid run ids');
  return result.runs as string[];
}

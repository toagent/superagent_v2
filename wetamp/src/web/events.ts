import { Database } from 'bun:sqlite';
import { archonRunIds } from '../archon';
import { clock } from '../ledger-metrics';
import type { Snapshot } from '../board/data';
import { sessionKey, type UsageSession } from '../usage';
import { openSqliteLeaseDatabase } from '@archon/core/workflows/sqlite-lease-store';
import { tmpdir } from 'node:os';
import { basename, resolve, sep } from 'node:path';
import { stageKind, type Observations } from '../board/cockpit';
import { workflowRoles, type Role } from '../board/workflow';
import { loadLedger } from '../cli';
import { engineDay, home } from '../config';
import { scratch } from '../plan';
import { classifyMcpCall } from '../provider-timing';
export class HudEventsUnsupported extends Error {}
type ToolKind = keyof typeof TOOLS | 'mcp' | 'other';
type Delivery = [run: string, project: string, roles?: Map<string, Role>];
type Row = Record<
  'workflow_run_id' | 'workflow_name' | 'event_type' | 'data' | 'created_at',
  string
> & {
  event_order: number;
  step_name: string | null;
};
const eventKind = (type: string): string | undefined =>
  'node_start,node_done,node_fail,node_retry,run_done,run_fail,run_cancel'.split(',')[
    'node_started,node_completed,node_failed,node_retry_scheduled,workflow_completed,workflow_failed,workflow_cancelled'
      .split(',')
      .indexOf(type)
  ];
const TOOLS = {
  edit: new Set([
    'file_change',
    'fileChange',
    'Edit',
    'Write',
    'MultiEdit',
    'NotebookEdit',
    'apply_patch',
    'edit_file',
    'write_file',
    'write_to_file',
    'replace_file_content',
    'multi_replace_file_content',
    'create_file',
  ]),
  exec: new Set(['Bash', 'exec_command', 'shell', 'command_execution', 'run_command']),
  read: new Set([
    'Read',
    'NotebookRead',
    'Grep',
    'Glob',
    'LS',
    'read_file',
    'view_file',
    'list_dir',
    'find_by_name',
    'grep_search',
    'search_code',
    'query_repository',
    'list_repositories',
    'search_repositories',
    'find_symbol',
  ]),
  structured: new Set(['StructuredOutput']),
  subagent: new Set(['Task', 'spawn_agent', 'invoke_subagent']),
};
const EVENTS_SQL = `SELECT e.event_order, e.workflow_run_id, r.workflow_name, e.event_type, e.step_name, e.data, e.created_at FROM remote_agent_workflow_events e JOIN remote_agent_workflow_runs r ON r.id = e.workflow_run_id WHERE e.event_order > ? AND e.event_order IS NOT NULL AND r.workflow_name LIKE 'sa-%' AND e.event_type IN ('node_started','node_completed','node_failed','node_retry_scheduled','workflow_completed','workflow_failed','workflow_cancelled','provider_event') AND (e.event_type != 'provider_event' OR (json_valid(e.data) AND json_extract(e.data, '$.event.type') = 'tool_call')) ORDER BY e.event_order LIMIT ?`;
const object = (value: unknown): Record<string, unknown> =>
  Object(value ?? {}) as Record<string, unknown>;
const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
export function toolKind(name: string, meta?: unknown): ToolKind {
  const info =
    typeof meta === 'object' && meta !== null && !Array.isArray(meta)
      ? (meta as { title?: unknown; rawInput?: unknown })
      : undefined;
  const mcp = classifyMcpCall({ name, title: info?.title, rawInput: info?.rawInput });
  if (mcp.isMcp) return mcp.isCodegraph ? 'read' : 'mcp';
  for (const kind of Object.keys(TOOLS) as (keyof typeof TOOLS)[])
    if (TOOLS[kind].has(name)) return kind;
  return /^(find_|get_symbols_|search_for_pattern$|list_dir$)/.test(name) ? 'read' : 'other';
}
let cached: { root: string; runs: Map<string, Delivery | null> } | undefined;
function delivery(row: Row): Delivery | undefined {
  const root = home().sa;
  if (cached?.root !== root) cached = { root, runs: new Map() };
  const known = cached.runs.get(row.workflow_run_id);
  if (known !== undefined) return known ?? undefined;
  try {
    const ledger = loadLedger(row.workflow_name.slice(3)),
      repo = resolve(ledger.repo),
      project = basename(repo),
      excluded =
        ledger.archon_run_id !== row.workflow_run_id ||
        !ledger.workflow.startsWith('sa-') ||
        repo.startsWith(resolve(tmpdir()) + sep) ||
        scratch.isScratchPath(repo) ||
        /fake/i.test(project),
      value: Delivery | null = excluded ? null : [ledger.run_id, project, workflowRoles(ledger)];
    if (cached.runs.size >= 512) cached.runs.clear();
    cached.runs.set(row.workflow_run_id, value);
    return value ?? undefined;
  } catch {
    return;
  }
}
function project(row: Row, delivery: Delivery): Record<string, unknown> | undefined {
  const [run, project, roles] = delivery;
  const data = object(JSON.parse(row.data));
  const provider = object(data.event);
  const tool =
    provider.type === 'tool_call' && typeof provider.name === 'string'
      ? toolKind(provider.name, provider)
      : undefined;
  const kind = tool ? 'tool' : eventKind(row.event_type);
  if (!kind) return;
  const done = kind === 'node_done';
  const tokens = done ? finite(object(data.tokens).input) : undefined;
  const ms = done ? finite(data.duration_ms) : undefined;
  return {
    seq: row.event_order,
    at: row.created_at,
    project,
    run,
    stage: stageKind(row.step_name),
    role: row.step_name ? (roles?.get(row.step_name) ?? null) : null,
    kind,
    ...(tool ? { tool } : {}),
    ...(tokens === undefined ? {} : { tokens }),
    ...(ms === undefined ? {} : { ms }),
  };
}
export function hudEvents(after?: string | null, requestedLimit?: string | null) {
  if (process.env.DATABASE_URL)
    throw new HudEventsUnsupported('Postgres event projection is not supported');
  const db = openSqliteLeaseDatabase(home().archon);
  try {
    const parsedAfter = Number(after),
      parsedLimit = Number(requestedLimit);
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(500, Math.floor(parsedLimit))
        : 200;
    const initial =
      after != null && Number.isFinite(parsedAfter) && parsedAfter >= 0
        ? Math.floor(parsedAfter)
        : (db
            .query<
              { seq: number },
              []
            >("SELECT COALESCE(MAX(event_order), 0) AS seq FROM remote_agent_workflow_events WHERE created_at < datetime('now', '-24 hours')")
            .get()?.seq ?? 0);
    const rows = db.query<Row, [number, number]>(EVENTS_SQL).all(initial, limit + 1);
    const scanned = rows.slice(0, limit);
    const events = scanned.flatMap(row => {
      const event = delivery(row);
      const projected = event && project(row, event);
      return projected ? [projected] : [];
    });
    return {
      cursor: String(scanned.at(-1)?.event_order ?? initial),
      more: rows.length > limit,
      events,
    };
  } finally {
    db.close();
  }
}

export function observedUsage(snapshot: Snapshot): Observations {
  const result: Observations = { today: [], runs: new Map() };
  const now = Date.parse(snapshot.at),
    day = engineDay(now);
  let state: Database | undefined, archon: Database | undefined;
  try {
    state = new Database(resolve(home().sa, 'state.db'), { readonly: true });
    const attempts = state.query<Record<string, string>, [string]>(
      'SELECT node,attempt_id,model,provider,tokens_json FROM policy_attempts WHERE run_id=? AND tokens_json IS NOT NULL LIMIT 2048'
    );
    try {
      archon = openSqliteLeaseDatabase(home().archon);
    } catch {
      /* Lifetime totals still have evidence. */
    }
    const key = (client: string, id: string) => JSON.stringify([client, sessionKey(id)]);
    const sessions = (xs: UsageSession[] = []) => new Map(xs.map(x => [key(x.client, x.id), x]));
    const all = sessions(snapshot.usage?.sessions);
    const today = sessions(
      snapshot.usage?.today?.day === day && snapshot.usage.today.sessions.length
        ? snapshot.usage.today.sessions
        : snapshot.usage?.since === day.replaceAll('-', '')
          ? snapshot.usage.sessions
          : []
    );
    // Policy retries may share one engine session. Consume each cached balance once.
    const balance = (xs: Map<string, UsageSession>) =>
      new Map([...xs].map(([k, v]) => [k, v.total]));
    const lifetime = balance(all),
      daily = balance(today);
    const uncovered = (index: Map<string, number>, k: string, amount: number) => {
      const available = index.get(k) ?? 0;
      index.set(k, Math.max(0, available - amount));
      return Math.max(0, amount - available);
    };
    const seen = new Set<string>();
    let remaining = 4096;
    for (const row of snapshot.rows.slice(0, 200)) {
      if (!remaining) break;
      try {
        const ledger = loadLedger(row.run_id),
          roles = workflowRoles(ledger);
        for (const id of archonRunIds(ledger).reverse().slice(0, 16)) {
          if (!remaining) break;
          const indexed = attempts.all(id);
          if (!indexed.length) continue;
          // Policy dispatch and engine attempts have independent UUIDs.
          const events = new Map<string, { created_at: string; session: string }>();
          try {
            const rows = archon
              ?.query<Record<string, string>, [string]>(
                `SELECT step_name,created_at,data FROM remote_agent_workflow_events
               WHERE workflow_run_id=? AND event_type IN ('node_completed','node_failed')
               ORDER BY event_order DESC LIMIT 2048`
              )
              .all(id);
            for (const e of rows ?? []) {
              let data;
              try {
                data = object(JSON.parse(e.data));
              } catch {
                continue;
              }
              const attempt = object(data.attempt).id;
              const evidence = {
                created_at: e.created_at,
                session: typeof data.session_id === 'string' ? data.session_id : '',
              };
              if (!events.has(e.step_name)) events.set(e.step_name, evidence);
              if (typeof attempt !== 'string') continue;
              const k = key(e.step_name, attempt);
              if (!events.has(k)) events.set(k, evidence);
            }
          } catch {
            /* A missing event store cannot establish the day of a terminal run. */
          }
          for (const a of indexed) {
            if (!remaining) break;
            remaining--;
            // Adoption aliases point to one Superagent run. Deduplicate at that
            // boundary so replayed attempts from the old and current Archon IDs
            // cannot inflate the run or daily totals.
            const identity = JSON.stringify([row.run_id, a.node, a.attempt_id]);
            if (seen.has(identity)) continue;
            seen.add(identity);
            let t;
            try {
              t = object(JSON.parse(a.tokens_json));
            } catch {
              continue;
            }
            if (finite(t.input) === undefined || finite(t.output) === undefined) continue;
            const total = Math.max(finite(t.total) ?? 0, Number(t.input) + Number(t.output));
            const e = events.get(key(a.node, a.attempt_id)) ?? events.get(a.node);
            const at = e
              ? clock(e.created_at)
              : row.state === 'running' && id === ledger.archon_run_id
                ? clock(row.started_at)
                : NaN;
            const session = e?.session && key(a.provider, e.session);
            const extra =
              session && all.get(session)?.owner?.run_id === row.run_id
                ? uncovered(lifetime, session, total)
                : total;
            if (extra || !result.runs.has(row.run_id))
              result.runs.set(row.run_id, (result.runs.get(row.run_id) ?? 0) + extra);
            if (at <= now && engineDay(at) === day) {
              const delta = session ? uncovered(daily, session, total) : total;
              if (delta || !total)
                result.today.push({
                  total: delta,
                  model: a.model,
                  owner: { run_id: row.run_id, role: roles?.get(a.node) },
                });
            }
          }
        }
      } catch {
        /* A missing ledger must not hide other runs. */
      }
    }
  } catch {
    /* The read-only index may not exist yet. */
  } finally {
    state?.close();
    archon?.close();
  }
  return result;
}

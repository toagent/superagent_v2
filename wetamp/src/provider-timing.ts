import { clock as utcClock } from './ledger-metrics';
import {
  providerEventEnvelopeSchema,
  type ProviderEventEnvelope,
} from '@archon/workflows/schemas/provider-event';
import { createRequire } from 'node:module';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

interface ShellSegment {
  argv: string[];
  pipeFrom?: ShellSegment;
}
const requireHook = createRequire(import.meta.url);
const shell = requireHook('../hooks/shell.cjs') as {
  parse(command: string): { writes: string[]; argvs: string[][]; segments: ShellSegment[] };
  unwrap(argv: string[]): { argv: string[]; lines: string[]; writes: string[] };
  SHELLS: Set<string>;
};
const { MCP_CODE_READ, mcpCodeSubcommand, isRedactSource } = requireHook(
  '../hooks/command-class.cjs'
) as {
  MCP_CODE_READ: Set<string>;
  mcpCodeSubcommand: (args: readonly string[]) => string | undefined;
  isRedactSource: (seg: ShellSegment, next?: ShellSegment) => boolean;
};
// p90 from the preceding three days: 544 attempts (2026-10-14 efficiency-budget brief).
const baselines = {
  code: [1092000, 63],
  repair: [156000, 19],
  fix: [498000, 46],
  review: [444000, 43],
} as const;
const baseline = (node: string) =>
  Object.entries(baselines).find(([role]) => node === role || node.startsWith(`${role}-`))?.[1];

const SHELL_TOOLS = new Set(['Bash', 'shell', 'exec_command', 'command_execution', 'run_command']);
const EDIT_TOOLS = new Set([
  'file_change',
  'fileChange',
  'apply_patch',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
]);
const READ_TOOLS = new Set([
  'Read',
  'NotebookRead',
  'Glob',
  'Grep',
  'LS',
  'read_file',
  'view_file',
  'list_dir',
  'find_by_name',
  'grep_search',
]);
const NON_MCP_BUILTIN = new Set([
  'StructuredOutput',
  'Task',
  'spawn_agent',
  'invoke_subagent',
  'TodoWrite',
  'TodoRead',
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
  'ToolSearch',
  'Skill',
  'Think',
]);
const FILE_READ_TOOLS = new Set(['Read', 'read_file', 'view_file']);
const RG_GLOB_TOOLS = new Set(['Grep', 'Glob', 'grep_search', 'find_by_name']);
const CGM_TOOLS = new Set([
  'search_code',
  'query_repository',
  'list_repositories',
  'search_repositories',
]);
const MCP_CODE_GRAPH = new Set(['search', 'info', 'repos']);
const SHELL_READS = new Set([
  'rg',
  'grep',
  'cat',
  'sed',
  'head',
  'tail',
  'ls',
  'find',
  'fd',
  'pwd',
  'git',
  'mcp-code',
]);
const SHELL_NEUTRAL = new Set(['cd', 'true', 'false']);
const GIT_READ = new Set(['status', 'diff', 'show', 'log', 'blame', 'grep', 'ls-files']);
const LEADING_REDACT_TEXT =
  /^\s*(?:\.|source)\s+(?:"[^"]*sa-redact\.sh"|'[^']*sa-redact\.sh'|\S*sa-redact\.sh)\s*(?:;|&&)\s*/;
const GRAPH_FILE_PATH =
  /(?<![A-Za-z0-9_.:/-])(?:\.?\/)?(?:[A-Za-z0-9._@-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10}(?=(?::\d+)?(?:[^A-Za-z0-9_./-]|$))/g;
const isCgmServer = (value: unknown): boolean =>
  typeof value === 'string' && /^cgm[-_]code$/i.test(value.trim());

function stripLeadingRedact(command: string): string {
  let text = command;
  while (LEADING_REDACT_TEXT.test(text)) text = text.replace(LEADING_REDACT_TEXT, '');
  return text;
}
function gitSubcommand(args: readonly string[]): string | undefined {
  let i = 0;
  while (['-C', '--git-dir', '--work-tree', '--namespace'].includes(args[i] ?? '')) i += 2;
  return args[i];
}
const isInlineShell = (cmd: string, args: readonly string[]): boolean =>
  (shell.SHELLS.has(cmd) &&
    args.some(
      (arg, i) =>
        /^-[a-z]*c[a-z]*$/.test(arg) &&
        i + 1 < args.length &&
        args.slice(0, i).every(o => /^-[a-z]+$/.test(o))
    )) ||
  (cmd === 'eval' && args.length > 0);
function effectiveSegments(segments: readonly ShellSegment[]) {
  const out: { cmd: string; args: string[]; pipeFrom?: ShellSegment }[] = [];
  let seenAction = false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i],
      { argv } = shell.unwrap(seg.argv);
    if (!argv.length) continue;
    const cmd = basename(argv[0]),
      args = argv.slice(1);
    if (isInlineShell(cmd, args)) continue;
    if (!seenAction && i + 1 < segments.length && isRedactSource(seg, segments[i + 1])) continue;
    if (!SHELL_NEUTRAL.has(cmd)) seenAction = true;
    out.push({ cmd, args, pipeFrom: seg.pipeFrom });
  }
  return out;
}
export function classifyMcpCall(action: { name: string; title?: unknown; rawInput?: unknown }) {
  const { name } = action,
    title = typeof action.title === 'string' ? action.title : undefined;
  if (/^mcp__cgm[-_]code__/i.test(name) || /^mcp_cgm[-_]code_/i.test(name))
    return { isMcp: true, isCodegraph: true };
  if (name.startsWith('mcp__') || name.startsWith('mcp_'))
    return { isMcp: true, isCodegraph: false };
  if (name === 'call_mcp_tool' || name === 'mcpToolCall') {
    const input = object(action.rawInput);
    const server = input?.ServerName ?? input?.server_name ?? input?.server;
    const tool = input?.ToolName ?? input?.tool_name ?? input?.tool;
    const hasServer = typeof server === 'string' && server.trim().length > 0;
    return {
      isMcp: true,
      isCodegraph:
        isCgmServer(server) ||
        (title !== undefined && /^cgm[-_]code\//i.test(title)) ||
        (!hasServer && typeof tool === 'string' && CGM_TOOLS.has(tool)),
    };
  }
  if (
    title !== undefined &&
    !SHELL_TOOLS.has(name) &&
    !EDIT_TOOLS.has(name) &&
    !READ_TOOLS.has(name) &&
    !NON_MCP_BUILTIN.has(name)
  ) {
    if (/^cgm[-_]code\//i.test(title)) return { isMcp: true, isCodegraph: true };
    const slash = title.indexOf('/');
    if (
      slash > 0 &&
      title.slice(slash + 1) === name &&
      /^[A-Za-z0-9._-]+$/.test(title.slice(0, slash))
    )
      return { isMcp: true, isCodegraph: isCgmServer(title.slice(0, slash)) };
  }
  return CGM_TOOLS.has(name)
    ? { isMcp: true, isCodegraph: true }
    : { isMcp: false, isCodegraph: false };
}
function normalizeFilePath(value: string): string | undefined {
  let raw = value.trim();
  if (!raw) return undefined;
  if (/^file:/i.test(raw)) {
    try {
      raw = fileURLToPath(raw);
    } catch {
      return undefined;
    }
  }
  return (
    raw.replaceAll('\\', '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/$/, '') ||
    undefined
  );
}
function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value && typeof value === 'object')
    for (const item of Object.values(value)) collectStrings(item, out);
}
function extractGraphPaths(output: string): string[] {
  const texts: string[] = [],
    trimmed = output.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      collectStrings(JSON.parse(trimmed), texts);
    } catch {
      texts.push(output.replace(/\\n|\\r|\\t/g, ' '));
    }
  } else texts.push(output);
  const paths = new Set<string>();
  for (const text of texts)
    for (const match of text.matchAll(GRAPH_FILE_PATH)) {
      const normalized = normalizeFilePath(match[0]);
      if (normalized) paths.add(normalized);
    }
  return [...paths];
}
function readToolPath(
  event: Extract<ProviderEventEnvelope['event'], { type: 'tool_call' }>
): string | undefined {
  if (!FILE_READ_TOOLS.has(event.name)) return undefined;
  const input = object(event.rawInput);
  const raw = input?.file_path ?? input?.Path ?? input?.AbsolutePath ?? input?.path;
  return typeof raw === 'string' ? normalizeFilePath(raw) : undefined;
}
function matchesGraphPath(readPath: string, graphFiles: ReadonlySet<string>): boolean {
  for (const file of graphFiles)
    if (
      readPath === file ||
      readPath.endsWith(`/${file}`) ||
      (readPath.includes('/') && file.endsWith(`/${readPath}`))
    )
      return true;
  return false;
}

function providerCommand(event: ProviderEventEnvelope['event']): string | undefined {
  if (event.type !== 'tool_call') return undefined;
  if (!SHELL_TOOLS.has(event.name)) return undefined;
  const input = object(event.rawInput),
    command = input?.command ?? input?.cmd ?? input?.CommandLine ?? event.title;
  return typeof command === 'string' ? command : undefined;
}

// prettier-ignore
function editAction(event: ProviderEventEnvelope['event']): boolean | 'unknown' {
  if (event.type !== 'tool_call') return false;
  if (EDIT_TOOLS.has(event.name)) return true;
  if (!SHELL_TOOLS.has(event.name)) return false;
  const command = providerCommand(event);
  if (command === undefined) return 'unknown';
  try {
    const parsed = shell.parse(command);
    return parsed.writes.length > 0 || effectiveSegments(parsed.segments).some(({ cmd, args }) =>
      cmd === 'apply_patch' || (cmd === 'sed' && args.some(arg => /^-[^-]*i|^--in-place/.test(arg))));
  } catch { return 'unknown'; }
}

interface TimingRow {
  workflow_run_id?: string;
  event_type: string;
  step_name?: string | null;
  created_at?: string;
  data?: unknown;
}
export interface AttemptTiming {
  first_edit_ms: number | 'n/a' | 'unknown';
  unrecognized_by_name?: Record<string, number>;
}
interface Interval {
  start: string;
  end: string;
}
const object = (x: unknown): Record<string, unknown> | undefined =>
  typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : undefined;
/** Only an explicit executable descriptor proves provider metrics do not apply. */
// prettier-ignore
export function providerMetricMissing(data: unknown): 'n/a' | 'unknown' {
  const d = object(data), node = object(d?.node), binding = object(d?.binding);
  if (binding?.provider || binding?.model || d?.provider || d?.model) return 'unknown';
  return (node ? node.kind === 'exec' : d?.type === 'bash' || d?.type === 'script') ? 'n/a' : 'unknown';
}
const clock = (x: unknown): string =>
  typeof x === 'string' && Number.isFinite(utcClock(x)) ? x : 'unknown';

/** Client arrival boundaries only: neither a request clock nor server reasoning time. */
// prettier-ignore
export function providerTiming(runId: string, rows: readonly TimingRow[], acceptCommands: readonly string[] = []) {
  const acceptance = new Set(acceptCommands);
  const groups = new Map<string, { run: string; node: string; attempt: string; rows: TimingRow[] }>();
  for (const row of rows) {
    if (!['provider_event', 'node_completed', 'node_failed'].includes(row.event_type)) continue;
    const data = object(row.data);
    const attempt = row.event_type === 'provider_event' ? data?.attemptId : object(data?.attempt)?.id;
    if (typeof attempt !== 'string' || !attempt || !row.step_name) continue;
    const run = row.workflow_run_id ?? runId, node = row.step_name;
    const key = JSON.stringify([run, node, attempt]);
    if (!groups.has(key)) groups.set(key, { run, node, attempt, rows: [] });
    groups.get(key)?.rows.push(row);
  }
  return [...groups.values()].map(group => {
    const raw = group.rows.filter(r => r.event_type === 'provider_event');
    const parsed = raw.map(r => providerEventEnvelopeSchema.safeParse(r.data));
    const events = parsed.flatMap(p => p.success ? [p.data] : []).sort((a, b) => a.seq - b.seq);
    const counts = new Map<number, number>();
    for (const e of events) counts.set(e.seq, (counts.get(e.seq) ?? 0) + 1);
    const unique = events.filter(e => counts.get(e.seq) === 1);
    const ordered = events.every((e, i) => e.seq === i && (i === 0 ||
      utcClock(e.observedAt) >= utcClock(events[i - 1].observedAt)));
    const complete = raw.length > 0 && parsed.every(p => p.success) && ordered;
    const terminals = group.rows.filter(r => r.event_type !== 'provider_event');
    const terminal = terminals.length === 1 ? terminals[0] : undefined;
    const missing = raw.length ? 'unknown' : providerMetricMissing(terminal?.data);
    // Boundary summaries must not hide the warning or lifecycle event that ends silence.
    const boundaries = unique.filter(e => !(e.event.type === 'state_update' &&
      e.event.state === 'running' && e.event.progress));
    const silence = complete ? boundaries.slice(1).reduce<{ start: string; ms: number; end: ProviderEventEnvelope['event'] } | undefined>((best, e, i) => {
      const start = boundaries[i].observedAt, ms = utcClock(e.observedAt) - utcClock(start);
      return !best || ms > best.ms ? { start, ms, end: e.event } : best;
    }, undefined) : undefined;
    const longGaps = complete ? unique.slice(1).flatMap((e, i) => {
      const start = unique[i].observedAt, end = e.observedAt;
      const ms = utcClock(end) - utcClock(start);
      if (ms < 180000) return [];
      const p = e.event.type === 'state_update' ? e.event.progress : undefined;
      const covered = p && utcClock(p.since) <= utcClock(start) &&
        utcClock(p.at) >= utcClock(start) && utcClock(p.at) <= utcClock(end);
      const model = p && [p.reasoning, p.message].some(d => d.count > 0 && d.lastAt &&
        utcClock(d.lastAt) > utcClock(start) && utcClock(d.lastAt) <= utcClock(p.at));
      // Observed activity wins; silence describes client observation, not server health.
      const classification = !covered ? 'unclassified' : model ? 'model_progress' :
        p.activeTools + p.activeTasks > 0 ? 'tool_active' : 'silent';
      return [{ start, end, ms, classification }];
    }) : undefined;
    const warnings = complete ? unique.flatMap(e => e.event.type === 'warning'
      ? [{ code: e.event.code, at: e.observedAt }] : []) : missing;
    const settled = clock(terminal?.created_at);
    const starts = new Map<string, ProviderEventEnvelope[]>();
    const ends = new Map<string, ProviderEventEnvelope[]>();
    for (const e of unique) {
      const event = e.event;
      let id: string, map: typeof starts;
      if (event.type === 'tool_call' || event.type === 'tool_call_update') {
        id = JSON.stringify(['tool_call', event.toolCallId]);
        map = event.type === 'tool_call' ? starts : ends;
      } else if (event.type === 'subtask' && event.taskType === 'command_execution') {
        id = JSON.stringify(['subtask', event.taskId]);
        if (event.status === 'started') map = starts;
        else if (event.status === 'completed' || event.status === 'failed') map = ends;
        else continue;
      } else continue;
      map.set(id, [...(map.get(id) ?? []), e]);
    }
    const intervals: Interval[] = [];
    let closed = true;
    for (const id of new Set([...starts.keys(), ...ends.keys()])) {
      const a = starts.get(id), b = ends.get(id);
      const start = a?.[0], end = b?.[0];
      // A hole, duplicate or bad clock inside a pair can hide another lifecycle edge.
      const span = start && end ? unique.filter(e => e.seq >= start.seq && e.seq <= end.seq) : [];
      if (a?.length !== 1 || b?.length !== 1 || !start || !end || end.seq <= start.seq ||
        span.length !== end.seq - start.seq + 1 || !span.every((e, i) => i === 0 ||
          utcClock(e.observedAt) >= utcClock(span[i - 1].observedAt)) ||
        parsed.some((p, i) => {
          if (p.success) return false;
          const seq = object(raw[i]?.data)?.seq;
          return typeof seq !== 'number' || (seq >= start.seq && seq <= end.seq);
        })) {
        closed = false;
        continue;
      }
      intervals.push({ start: start.observedAt, end: end.observedAt });
    }
    const union: Interval[] = [];
    for (const interval of intervals.sort((a, b) => utcClock(a.start) - utcClock(b.start))) {
      const last = union.at(-1);
      if (last && utcClock(interval.start) <= utcClock(last.end)) {
        if (utcClock(interval.end) > utcClock(last.end)) last.end = interval.end;
      } else union.push({ ...interval });
    }
    const knownMs = union.reduce((sum, i) => sum + utcClock(i.end) - utcClock(i.start), 0);
    const first = events[0], last = events.at(-1);
    const window = complete && last
      ? { start: first.observedAt, end: last.observedAt,
          duration_ms: utcClock(last.observedAt) - utcClock(first.observedAt),
          basis: 'client_provider_event_arrival' }
      : 'unknown' as const;
    const messages = unique.filter(e => e.event.type === 'agent_message_chunk');
    const terminalClock = settled !== 'unknown' && last && utcClock(settled) >= utcClock(last.observedAt);
    const measurable = typeof window === 'object' && closed;
    const gaps: { start: string; ms: number }[] = [];
    if (typeof window === 'object' && closed) {
      let cursor = window.start;
      for (const interval of union) {
        gaps.push({ start: cursor, ms: utcClock(interval.start) - utcClock(cursor) });
        cursor = interval.end;
      }
      gaps.push({ start: cursor, ms: utcClock(window.end) - utcClock(cursor) });
    }
    const longest = gaps.reduce<{ start: string; ms: number } | undefined>((best, gap) =>
      !best || gap.ms > best.ms ? gap : best, undefined);
    // Only positive gaps BETWEEN batches count; window edges are not round trips.
    const turns = measurable ? Math.max(0, union.length - 1) : 'unknown' as const;
    const edit = unique.find(e => editAction(e.event) !== false);
    const firstEdit = !complete || (edit && editAction(edit.event) === 'unknown') ? 'unknown' as const
      : edit ? Math.max(0, utcClock(edit.observedAt) - utcClock(first.observedAt)) : 'n/a' as const;
    const agentRanAcceptance = unique.filter(e => {
      const command = providerCommand(e.event);
      return command !== undefined && (acceptance.has(command) || acceptance.has(stripLeadingRedact(command)));
    }).length;
    const names = new Map<string, number>();
    const recordUnknown = (name: string) => {
      unrecognized++;
      names.set(name, (names.get(name) ?? 0) + 1);
    };
    let actionCount = 0, cmdCount = 0, explore = 0, unrecognized = 0, mcpCalls = 0, codegraphCalls = 0, rgGlobCalls = 0, postGraphRereads = 0;
    const graphCallIds = new Set<string>();
    const graphFiles = new Set<string>();
    for (const envelope of unique) {
      const ev = envelope.event;
      if (ev.type === 'tool_call_update') {
        if (graphCallIds.has(ev.toolCallId) && ev.status === 'completed' && typeof ev.output === 'string' && ev.output.length > 0)
          for (const file of extractGraphPaths(ev.output)) graphFiles.add(file);
        continue;
      }
      const action = ev.type === 'tool_call'
        ? ev
        : ev.type === 'subtask' && ev.taskType === 'command_execution' && ev.status === 'started'
          ? { name: 'command_execution', title: ev.description }
          : undefined;
      if (!action) continue;
      actionCount++;
      if (SHELL_TOOLS.has(action.name)) {
        cmdCount++;
        const input = 'rawInput' in action ? object(action.rawInput) : undefined;
        const text = input?.command ?? input?.cmd ?? input?.CommandLine ?? action.title;
        if (typeof text !== 'string') { recordUnknown(action.name); continue; }
        try {
          const parsed = shell.parse(text);
          const active = effectiveSegments(parsed.segments).filter(s => !SHELL_NEUTRAL.has(s.cmd));
          explore += Number(!parsed.writes.length && active.length > 0 && active.every(s => {
            if (!SHELL_READS.has(s.cmd)) return false;
            if (s.cmd === 'git') return GIT_READ.has(gitSubcommand(s.args) ?? '');
            if (s.cmd === 'sed') return !s.args.some(v => /^-[^-]*i|^--in-place/.test(v));
            if (s.cmd === 'mcp-code') return MCP_CODE_READ.has(mcpCodeSubcommand(s.args) ?? '');
            return true;
          }));
          let shellGraph = 0;
          for (const s of active) {
            if (s.cmd === 'mcp-code' && MCP_CODE_GRAPH.has(mcpCodeSubcommand(s.args) ?? '')) shellGraph++;
            else if (s.cmd === 'rg' || s.cmd === 'find' || s.cmd === 'fd' ||
              (s.cmd === 'grep' && !s.pipeFrom) || (s.cmd === 'git' && gitSubcommand(s.args) === 'grep'))
              rgGlobCalls++;
          }
          if (shellGraph > 0) {
            codegraphCalls += shellGraph;
            if (ev.type === 'tool_call') graphCallIds.add(ev.toolCallId);
          }
        } catch { recordUnknown(action.name); }
        continue;
      }
      const mcp = classifyMcpCall(action);
      if (mcp.isMcp) {
        mcpCalls++;
        if (mcp.isCodegraph) {
          codegraphCalls++;
          explore++;
          if (ev.type === 'tool_call') graphCallIds.add(ev.toolCallId);
        }
        continue;
      }
      if (READ_TOOLS.has(action.name)) {
        explore++;
        if (RG_GLOB_TOOLS.has(action.name)) rgGlobCalls++;
        if (ev.type === 'tool_call' && graphFiles.size > 0) {
          const target = readToolPath(ev);
          if (target && matchesGraphPath(target, graphFiles)) postGraphRereads++;
        }
        continue;
      }
      if (EDIT_TOOLS.has(action.name) || NON_MCP_BUILTIN.has(action.name)) continue;
      recordUnknown(action.name);
    }
    const recognized = complete && actionCount > 0;
    const invocation = object(object(terminal?.data)?.invocation)?.id;
    const limits = baseline(group.node), reasons: string[] = [];
    if (limits && typeof window === 'object' && window.duration_ms > limits[0])
      reasons.push(`wall_clock_ms ${String(window.duration_ms)} > p90 ${String(limits[0])}`);
    if (limits && typeof turns === 'number' && turns > limits[1])
      reasons.push(`model_turns ${String(turns)} > p90 ${String(limits[1])}`);
    if (longest && longest.ms > 180000) reasons.push(`longest_gap_ms ${String(longest.ms)} > 180000`);
    return {
      run: group.run, node: group.node, attempt_id: group.attempt,
      agent_ran_acceptance: agentRanAcceptance,
      invocation_id: typeof invocation === 'string' ? invocation : 'unknown',
      cmds: recognized ? cmdCount : missing,
      unrecognized_by_name: complete ? Object.fromEntries(names) : undefined,
      explore_ratio: recognized ? explore / actionCount : missing, unrecognized_actions: complete ? unrecognized : missing,
      mcp_calls: recognized ? mcpCalls : missing,
      codegraph_calls: recognized ? codegraphCalls : missing,
      rg_glob_calls: recognized ? rgGlobCalls : missing,
      post_graph_rereads: recognized ? postGraphRereads : missing,
      // Arrival gaps include transport; they are not native server reasoning clocks.
      think_gap_ms: recognized ? (typeof window === 'object' && closed ? window.duration_ms - knownMs : 'unknown') : missing,
      window: missing === 'n/a' ? missing : window, request_at: missing, first_token_ms: missing,
      first_content_at: complete ? messages[0]?.observedAt ?? 'unknown' : missing,
      final_answer_at: complete && closed && terminalClock && terminal?.event_type === 'node_completed'
        ? messages.at(-1)?.observedAt ?? 'unknown' : missing,
      node_settled_at: terminalClock ? settled : 'unknown',
      terminal: terminal?.event_type ?? 'unknown',
      tool_intervals: union, known_tool_union_ms: missing === 'n/a' ? missing : knownMs,
      tool_union_ms: complete && closed ? knownMs : missing,
      non_tool_gap_ms: typeof window === 'object' && closed ? window.duration_ms - knownMs : missing,
      model_turns: recognized ? turns : missing, first_edit_ms: missing === 'n/a' ? missing : firstEdit,
      longest_gap_ms: longest?.ms ?? missing, longest_gap_at: longest?.start ?? missing,
      longest_silence_ms: silence?.ms ?? missing, longest_silence_at: silence?.start ?? missing,
      longest_silence_closed_by: silence ? (silence.end.type === 'warning'
        ? { type: silence.end.type, code: silence.end.code } : { type: silence.end.type }) : missing,
      long_gaps: longGaps ?? missing,
      unclassified_gap_ratio: longGaps ? (longGaps.length ?
        longGaps.filter(g => g.classification === 'unclassified').length / longGaps.length : 0) : missing,
      provider_warnings: warnings,
      budget: { over: reasons.length > 0, reasons },
    };
  });
}

/** Rank by the largest ratio to a measured limit, including the universal gap limit. */
// prettier-ignore
export function slowNodes(timings: readonly ReturnType<typeof providerTiming>[number][]) {
  return timings.filter(t => t.budget.over).map(t => {
    const limits = baseline(t.node);
    const ratio = Math.max(typeof t.longest_gap_ms === 'number' ? t.longest_gap_ms / 180000 : 0,
      limits && typeof t.window === 'object' ? t.window.duration_ms / limits[0] : 0,
      limits && typeof t.model_turns === 'number' ? t.model_turns / limits[1] : 0);
    return { run: t.run, node: t.node, attempt: t.attempt_id, reasons: t.budget.reasons,
      over_ratio: ratio, duration_ms: typeof t.window === 'object' ? t.window.duration_ms : 'unknown',
      model_turns: t.model_turns, first_edit_ms: t.first_edit_ms,
      longest_gap_ms: t.longest_gap_ms, longest_gap_at: t.longest_gap_at,
      longest_silence_ms: t.longest_silence_ms, longest_silence_closed_by: t.longest_silence_closed_by,
      provider_warnings: t.provider_warnings };
  }).sort((a, b) => b.over_ratio - a.over_ratio).slice(0, 5);
}

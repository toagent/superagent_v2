'use strict';
// Board heartbeat for interactive sessions: `beat(client, input)` writes
// $SUPERAGENT_HOME/live/<client>-<sha256(session_id)[:16]>.json for `superagent board`.
// Side channel only: every failure is swallowed and nothing reaches stdout/stderr, so a hook's
// output and exit status are the same with or without it. Only the whitelisted fields below are
// stored: never prompts, tool input/output or transcript content.
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const identity = require('./identity.cjs');

const ALWAYS = new Set(['SessionStart', 'Stop', 'SubagentStop', 'UserPromptSubmit']);
const THROTTLE_MS = 2000;
const AGENTS = ['claude', 'codex', 'grok'];
const ROLES = ['commander', 'general', 'strategist'];
const str = v => (typeof v === 'string' && v ? v : null);

// Claude Code 原生二进制名为 claude.exe；经 ai-jail shim 按真实路径启动时进程名不再是软链名 claude，
// 比较前去掉 .exe，否则元帅会被误判为临时命令行窗口而离线。
const programOf = arg => path.basename(arg || '').replace(/\.exe$/, '');
// `claude`, a native `codex` or `node …/bin/codex`: the agent CLI an argv runs, else null.
function agentOf(command) {
  const argv = command.trim().split(/\s+/);
  const a = ['node', 'bun'].includes(programOf(argv[0])) ? argv.slice(1) : argv;
  const name = a.length ? programOf(a[0]) : '';
  if (name === 'agy' || name === 'agy_acp_server.par') return 'agy';
  if (
    (name === 'grok' || name === 'xai-grok-agent-host.cjs' || /^agent-host-.*-macos-/.test(name)) &&
    !['mcp', 'leader', 'agent-host'].includes(a[1])
  ) return 'grok';
  return AGENTS.includes(name) ? name : null;
}
// Shared with the board and launcher recording; headless/service processes are not terminals.
function cliOf(argv, controller = false) {
  const a = ['node', 'bun'].includes(programOf(argv[0])) ? argv.slice(1) : argv;
  const [k, sub] = [a.length ? programOf(a[0]) : '', a[1] || ''];
  if (k === 'claude' && sub !== 'mcp')
    return { kind: k, headless: a.some(t => t === '-p' || t === '--print') };
  // The API app-server owns tool subprocesses, but is not a board terminal.
  if (k === 'codex' && !['mcp', 'mcp-server', ...(!controller ? ['app-server'] : [])].includes(sub))
    return { kind: k, headless: sub === 'exec' };
  if (k === 'agy_acp_server.par' && controller) return { kind: 'agy', headless: false };
  if (k === 'agy' && controller)
    return { kind: k, headless: a.some(t => t === '-p' || t === '--print' || t.startsWith('--print=')) };
  const grok = k === 'grok' || k === 'xai-grok-agent-host.cjs' || /^agent-host-.*-macos-/.test(k);
  if (grok && !['mcp', 'leader', 'agent-host'].includes(sub))
    return { kind: 'grok', headless: a.some(t => ['-p', '--single', '--prompt-file', '--prompt-json', 'agent'].includes(t)) };
  return null;
}

let cachedGrokAncestor;
function grokAncestor(parent = process.ppid) {
  if (parent === process.ppid && cachedGrokAncestor !== undefined) return cachedGrokAncestor;
  let found = false;
  for (let pid = parent, n = 0; pid > 1 && n < 16; n++) {
    const m = inspectPid(pid);
    if (!m) break;
    if (agentOf(m[3]) === 'grok') {
      found = true;
      break;
    }
    pid = Number(m[1]);
  }
  if (parent === process.ppid) cachedGrokAncestor = found;
  return found;
}
function resolveHookClient(declared, env = process.env, payload = {}) {
  if (declared !== 'claude') return declared;
  if (
    env?.GROK_HOOK_EVENT || env?.GROK_HOOK_NAME || env?.GROK_SESSION_ID || env?.GROK_WORKSPACE_ROOT ||
    /_[a-z0-9]+(?:_|$)/.test(String(payload?.hookEventName || ''))
  ) return 'grok';
  return grokAncestor() ? 'grok' : declared;
}
function shouldYieldClaudeCompat(declared, resolved, env = process.env) {
  if (declared !== 'claude' || resolved !== 'grok') return false;
  try {
    const home = env.GROK_HOME || path.join(env.HOME || os.homedir(), '.grok');
    const config = JSON.parse(fs.readFileSync(path.join(home, 'hooks/superagent.json'), 'utf8'));
    const registered = value =>
      typeof value === 'string' && /guard\.cjs(?:['"\s]+)grok(?:\s|['"]|$)/.test(value);
    const visit = value =>
      registered(value) || (Array.isArray(value) ? value.some(visit) : value && typeof value === 'object' && Object.values(value).some(visit));
    return visit(config);
  } catch {
    return false;
  }
}
// Nearest agent CLI ancestor of this hook process. One `ps -p` per level: a full `ps -ax`
// costs ~100ms on macOS, a level ~3ms, and hooks sit 1–3 levels below the agent.
function owner(interactive = false, inspect = inspectPid, parent = process.ppid, requiredClient) {
  for (let pid = parent, n = 0; pid > 1 && n < 16; n++) {
    const m = inspect(pid);
    if (!m) return null;
    const cli = cliOf(m[3].trim().split(/\s+/), true);
    if (requiredClient && agentOf(m[3]) && (cli?.kind !== requiredClient || cli.headless)) return null;
    if (interactive ? cli && !cli.headless : agentOf(m[3]))
      return { pid, tty: m[2] === '??' ? null : m[2] };
    pid = Number(m[1]);
  }
  return null;
}
function inspectPid(pid) {
  const r = spawnSync('ps', ['-o', 'ppid=,tty=,command=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: 1000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const row = r.status === 0 && /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(r.stdout.trim());
  if (row && /\/agy_acp_server\.par(?=\s|$)/.test(row[3])) {
    // ps flattens argv without quoting paths like Orca's Application Support directory.
    const executable = spawnSync('ps', ['-o', 'comm=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (executable.status === 0 && programOf(executable.stdout.trim()) === 'agy_acp_server.par')
      row[3] = 'agy_acp_server.par';
  }
  return row;
}
function canonicalCwd(cwd) {
  try {
    return fs.realpathSync(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

// Only identity metadata is returned; absent/ambiguous heartbeat identity stays absent.
function launcher(home, env = process.env, procCwd = process.cwd()) {
  try {
    const who = owner(true);
    if (!who) return undefined;
    const cli = cliOf(inspectPid(who.pid)?.[3]?.trim().split(/\s+/) || [], true);
    if (!cli || cli.headless) return undefined;
    const p = identity.inspect(who.pid);
    const processIdentity = { client: cli.kind, host: os.hostname(), pid: who.pid, pid_start: p.start };
    let beats =
      p.state === 'online'
        ? identity.readProcessHeartbeats(processIdentity, home)
        : [];
    const conversation = cli.kind === 'agy' ? identity.agyConversationId(env) : undefined;
    if (cli.kind === 'agy' && (conversation || env.ORCA_STRUCTURED_SESSION === '1')) {
      const beat = conversation && beats.find(b => b.session_id === conversation);
      if (!beat) return { ...processIdentity, tty: who.tty, cwd: procCwd, session_unknown: true };
      return { ...processIdentity, tty: who.tty, cwd: str(beat.cwd) ?? procCwd, session_id: conversation };
    }
    if (cli.kind === 'agy' && env.ORCA_AGENT_SESSION_ID)
      beats = beats.filter(b => b.orca_session_id === env.ORCA_AGENT_SESSION_ID);
    let cwdMatched = false;
    if (cli.kind === 'agy' && str(procCwd)) {
      const target = canonicalCwd(procCwd);
      const matches = beats
        .filter(b => str(b.cwd))
        .map(b => ({ beat: b, cwd: canonicalCwd(b.cwd) }))
        .filter(({ cwd }) =>
          target === cwd || target.startsWith(cwd.endsWith(path.sep) ? cwd : cwd + path.sep)
        )
        .sort((a, b) => b.cwd.length - a.cwd.length);
      if (matches.length) {
        beats = matches.filter(m => m.cwd === matches[0].cwd).map(m => m.beat);
        cwdMatched = true;
      }
    }
    // App-server processes retain old sessions. Activity cannot disambiguate agy identities.
    if (cli.kind !== 'agy') {
      const fresh = beats.filter(b => Date.now() - Date.parse(b.at) < identity.FRESH_MS);
      if (fresh.length) beats = fresh;
    }
    beats.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const out = cwdMatched
      ? undefined
      : spawnSync('lsof', ['-a', '-p', String(who.pid), '-d', 'cwd', '-Fn'], {
          encoding: 'utf8',
          timeout: 1000,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
    const cwd =
      out?.stdout
        ?.split('\n')
        .find(l => l.startsWith('n'))
        ?.slice(1) || str(beats[0]?.cwd);
    if (!cwd) return undefined;
    const session = new Set(beats.map(b => str(b.session_id)).filter(Boolean));
    const environmentSession = cli.kind === 'agy' ? undefined : [env.CODEX_SESSION_ID, env.CODEX_THREAD_ID]
      .map(str)
      .find(id => session.has(id));
    return {
      ...processIdentity,
      tty: who.tty,
      cwd,
      ...(session.size === 1
        ? { session_id: [...session][0] }
        : environmentSession
          ? { session_id: environmentSession }
          : cli.kind === 'agy' && session.size > 1
            ? { session_unknown: true }
            : {}),
    };
  } catch {
    return undefined;
  }
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// roleOf: () => guard's sessionRole (passed in so live.cjs never requires guard.cjs); anything else is stored as null.
function beat(client, input, roleOf = () => null, env = process.env) {
  try {
    const session = str(input?.session_id) || (client === 'grok' ? str(env.GROK_SESSION_ID) : null);
    // A subagent call carries the parent's session_id: it must not overwrite the parent's phase.
    if (!session || (str(input.agent_type) && str(input.agent_id))) return;
    const event = String(input.hook_event_name || '');
    const dir = path.join(env.SUPERAGENT_HOME || path.join(os.homedir(), '.superagent'), 'live');
    const file = path.join(
      dir,
      `${client}-${crypto.createHash('sha256').update(session).digest('hex').slice(0, 16)}.json`
    );
    let prior = null,
      mtime = 0;
    try {
      mtime = fs.statSync(file).mtimeMs;
      prior = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
    const now = Date.now();
    const tool = event.endsWith('ToolUse') ? str(input.tool_name) : null;
    const recentTool = event === 'PostToolUseFailure' ? str(input.tool_name) : tool;
    // Codex has no UserPromptSubmit: its turn starts with the first tool call after Stop.
    const turn =
      event === 'UserPromptSubmit' ||
      (event === 'PreToolUse' && (!prior || ['Stop', 'SessionStart'].includes(prior.event)));
    // ACP emits consecutive PreToolUse events without a matching PostToolUse.
    // Named commander events must land even when neither phase nor tool name changes.
    const toolRun = !ALWAYS.has(event) && prior?.event === event;
    if (toolRun && !turn && !(recentTool && prior.role === 'commander') && now - mtime < THROTTLE_MS)
      return client === 'agy' ? { record: prior } : undefined;
    // Cache only a verified process identity; a transient miss must retry ancestry discovery.
    const probe = prior?.pid ? identity.inspect(prior.pid) : null;
    const keep = prior?.pid && probe?.state === 'online' && probe.start === prior.pid_start;
    const who = keep ? { pid: prior.pid, tty: str(prior.tty) } : owner();
    let role = null;
    try {
      role = roleOf();
    } catch {}
    const at = new Date(now).toISOString();
    const lastTool = recentTool
      ? { name: recentTool, at, requested: event === 'PreToolUse' }
      : prior?.last_tool ?? (str(prior?.tool) && str(prior?.at)
        ? { name: prior.tool, at: prior.at, requested: prior.event === 'PreToolUse' }
        : null);
    const record = {
      client,
      session_id: session,
      pid: who?.pid ?? null,
      tty: who?.tty ?? null,
      host: os.hostname(),
      pid_start: who?.pid ? (identity.inspect(who.pid).start ?? null) : null,
      orca_pane: str(env.ORCA_PANE_KEY),
      cwd: str(input.cwd),
      transcript_path: str(input.transcript_path),
      ...(client === 'agy' ? {
        model: str(input.model) ?? str(prior?.model),
        orca_session_id: str(env.ORCA_AGENT_SESSION_ID) ?? str(prior?.orca_session_id),
      } : {}),
      event,
      tool,
      last_tool: lastTool,
      turn_at: turn ? at : str(prior?.turn_at),
      at,
      role: ROLES.includes(role) ? role : null,
    };
    let notifications = [];
    if (
      record.role !== 'general' &&
      record.role !== 'strategist' &&
      ['UserPromptSubmit', 'PostToolUse'].includes(event)
    ) {
      const coord = require('./coord.cjs');
      notifications = coord.unread(
        path.dirname(dir),
        record,
        prior?.coord_seen || [],
        env.ARCHON_HOME
      );
    }
    record.coord_seen = [
      ...new Set([...(prior?.coord_seen || []), ...notifications.map(m => m.id)]),
    ];
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(record));
      fs.renameSync(tmp, file);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
    return client === 'agy'
      ? { record, first: !prior, reconnected: Boolean(record.pid_start && !keep) }
      : notifications;
  } catch {}
}
module.exports = { beat, agentOf, cliOf, owner, launcher, resolveHookClient, shouldYieldClaudeCompat, THROTTLE_MS };

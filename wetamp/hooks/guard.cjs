#!/usr/bin/env node
'use strict';
// superagent V2 guard: `node guard.cjs claude|codex|agy`.
// Unknown effects and parser/internal failures are visible advisories, never a hold.
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { tiers, policy } = require('../tiers.json');
const { tokens, parse, unwrap, normalizeOptions } = require('./shell.cjs');
const { classifyShellCall, toolReadLabel, fileReadTool, agyReadLabel } = require('./command-class.cjs');
const microEdit = require('./micro-edit.cjs');
const stopGate = require('./stop-gate.cjs');
const {
  withState, once, markNotice, bunExecutable, sessionStateFile,
} = require('./hook-state.cjs');
const dispatch = require('./dispatch-context.cjs');
const redline = require('./redline.cjs');
const live = require('./live.cjs');
const { resolvePath, within, saHome } = redline;
// Sourcing (not a subshell) keeps cd and exit status; the helper waits for the redactor to flush
// on exit, because clients read output as soon as the shell exits.
const REDACT_PREFIX = '. ~/.wetamp/jail/sa-redact.sh;';

const jailFile = (env, name) =>
  path.join(env.HOME || require('node:os').homedir(), '.wetamp', 'jail', name);
const scannerPath = env => env.SA_SECRET_SCAN_MODULE || jailFile(env, 'secret-scan.cjs');
const scanner = env => require(scannerPath(env));
// The firewall is active only once install.sh has published both artifacts outside the jail.
// Before that, wrapping commands or failing prompt scans would hide every output and block
// every prompt; an uninstalled firewall stays inert instead (install is the activation step).
const firewallInstalled = env =>
  fs.existsSync(scannerPath(env)) &&
  (Boolean(env.SA_SECRET_SCAN_MODULE) ||
    ['sa-redact.cjs', 'sa-redact.sh', 'gitleaks.toml'].every(name => fs.existsSync(jailFile(env, name))));
const mapStrings = (value, transform) => {
  if (typeof value === 'string') return transform(value);
  if (Array.isArray(value)) return value.map(item => mapStrings(item, transform));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, transform)]));
  return value;
};
const scanned = (value, env) =>
  mapStrings(value, text => scanner(env).scanText(text, { keyValues: false }));
const PROMPT_SECRET_REASON = '检测到凭据；请按 ai-secret-sync 录入 1Password AI-Agents 后用 $NAME 引用';
function safePrompt(prompt, env) {
  try {
    return !prompt || scanner(env).scanText(prompt, { keyValues: false, heuristics: false }) === prompt;
  } catch {
    return false;
  }
}

const pool = tier => tiers[tier].pools.chatgpt;
const deny = (reason, superagentPermissionCategory = 'authorization') => ({
  superagentPermissionCategory,
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: reason,
  },
});
// Only two nonempty strings establish a child (subagent) call.
const isChild = payload =>
  Boolean(
    typeof payload.agent_type === 'string' &&
    payload.agent_type.trim() &&
    typeof payload.agent_id === 'string' &&
    payload.agent_id.trim()
  );
const rootCall = payload => !isChild(payload);
function gitRoot(cwd, reportError = false) {
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    timeout: 3000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (reportError && r.error) throw r.error;
  return r.status === 0 ? r.stdout.trim() : null;
}

function isBotWorktree(cwd, env) {
  const tasks = redline.expand('~/.config/wetamp-bot/tasks', env);
  let entries;
  try {
    entries = fs.readdirSync(tasks, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.repo.json')) continue;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(tasks, entry.name), 'utf8'));
      const { wt, repo_path: repo } = record ?? {};
      if (![wt, repo].every(value => typeof value === 'string' && path.isAbsolute(value))) continue;
      const worktree = resolvePath(wt);
      if (within(cwd, worktree) && worktree !== resolvePath(repo)) return true;
    } catch {
      // A missing or invalid record cannot confer the worker role.
    }
  }
  return false;
}

// Why this session is derived (general/reviewer/worker), or null for the commander.
function derivedBy(payload, client, env = process.env) {
  if (['general', 'strategist', 'reviewer', 'worker'].includes(env.SUPERAGENT_ROLE))
    return `SUPERAGENT_ROLE=${env.SUPERAGENT_ROLE}`;
  if (isChild(payload)) return 'child metadata';
  if (env.AI_DISPATCH_ROLE === 'general' || env.TWIN_AGENT_REMOTE === '1')
    return 'AI_DISPATCH_ROLE/TWIN_AGENT_REMOTE';
  const workspaces = resolvePath(path.join(saHome(env), 'archon', 'workspaces'));
  if (typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd)) {
    const cwd = resolvePath(payload.cwd);
    if (cwd !== workspaces && within(cwd, workspaces)) return 'archon workspace';
    if (isBotWorktree(cwd, env)) return 'wetamp-bot worktree';
  }
  // Codex hook payloads carry the turn model; a model in both pools stays commander.
  if (
    client === 'codex' &&
    rootCall(payload) &&
    typeof payload.model === 'string' &&
    pool('general').includes(payload.model) &&
    !pool('commander').includes(payload.model)
  )
    return `general 池模型 ${payload.model}`;
  return null;
}
// Tier whose context advisory threshold applies to this session.
function sessionRole(payload, client, env = process.env) {
  if (env.SUPERAGENT_ROLE === 'reviewer' || env.SUPERAGENT_ROLE === 'strategist') return 'strategist';
  return derivedBy(payload, client, env) ? 'general' : 'commander';
}

const SHELL_TOOLS = ['Bash', 'Shell', 'run_terminal_cmd', 'run_terminal_command', 'exec_command', 'shell_command', 'shell', 'local_shell'];
// Shell text of a shell tool call; Codex `shell` passes argv, re-quoted here losslessly.
function shellText(name, input) {
  if (!SHELL_TOOLS.includes(name)) return undefined;
  const value = input.command ?? input.cmd;
  if (Array.isArray(value))
    return value.map(arg => `'${String(arg).replace(/'/g, "'\\''")}'`).join(' ');
  return typeof value === 'string' ? value : undefined;
}
const stateFile = (payload, env) => {
  const session = payload.session_id || payload.transcript_path;
  return session ? sessionStateFile(saHome(env), session) : null;
};
function renewClaim(payload, client, env) {
  const home = saHome(env);
  if (typeof payload.session_id !== 'string' || !payload.session_id.trim() ||
      !['coord/claims', 'runs'].some(dir => fs.existsSync(path.join(home, dir)))) return true;
  return spawnSync(bunExecutable(), [path.join(__dirname, '../src/coord/resume.ts'), client], {
    input: payload.session_id,
    env: { ...env, SUPERAGENT_HOME: home, ARCHON_HOME: env.ARCHON_HOME || path.join(home, 'archon') },
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 3000,
  }).status === 0;
}
// G-1 write totals are cumulative for the session, independently of dispatches.
function commanderWrite(payload, client, env, block, state) {
  const repositoryFor = target => {
    let dir = path.dirname(target);
    while (dir !== path.dirname(dir) && !fs.existsSync(dir)) dir = path.dirname(dir);
    const repo = gitRoot(dir, true);
    return repo && resolvePath(repo);
  };
  let edit;
  try {
    edit = microEdit.plan(client, client === 'agy' ? agyEdit(payload, env) : payload,
      resolvePath, repositoryFor);
  } catch (error) {
    if (client === 'agy' && block &&
      (typeof payload.tool_input.Path === 'string' || typeof payload.tool_input.TargetFile === 'string' ||
        redline.checkoutOf(payload.cwd)))
      return deny(agyUnmetered('原生编辑缺少可计量的路径或内容'));
    return {
      systemMessage: `SUPERAGENT advisory G-1: 无法计量本次写入（${error.message}），已放行；超过微改请走 superagent run。`,
    };
  }
  if (!edit.files.length) return null;
  const account = state =>
    once(
      state,
      'micro',
      payload,
      () => {
        const next = microEdit.accumulate(
          state.micro === undefined ? { lines: 0, files: [], risk: [], newCode: [] } : state.micro,
          edit
        );
        const violations = microEdit.violations(next);
        // A rejected edit never spends the remaining micro-edit allowance.
        if (block && violations.length)
          return deny(`G-1 微改超限（${violations.join('；')}）。${MICRO_HELP}`);
        state.micro = next;
        const prior = state.micro_notice;
        if (
          violations.length &&
          (!prior ||
            next.lines >= prior.lines + 100 ||
            next.files.length >= prior.files + 2 ||
            next.risk.some(file => !prior.risk.includes(file)))
        ) {
          state.micro_notice = { lines: next.lines, files: next.files.length, risk: next.risk };
          const limit = policy.micro_edit;
          const scope =
            next.lines > limit.max_lines || next.files.length > limit.max_files
              ? `超过微改 ${limit.max_lines} 行/${limit.max_files} 文件`
              : '超出微改范围';
          const paths = next.risk.length ? `；命中风险路径：${next.risk.join(', ')}` : '';
          const fresh = next.newCode.length ? `；新建代码文件：${next.newCode.join(', ')}` : '';
          return {
            systemMessage: `SUPERAGENT advisory G-1: 本会话已改 ${next.lines} 行 / ${next.files.length} 个文件（${scope}）${paths}${fresh}，建议改用 superagent quick 交将军编码；本次不拦截。`,
          };
        }
        return null;
      },
      block
    );
  if (client !== 'agy' || block) return account(state);
  // Commit the count only on allow. A notification can cause a retry with a new tool ID.
  const draft = { ...state, events: structuredClone(state.events) };
  const result = account(draft);
  if (result && markNotice(state, result.systemMessage)) return { ...result, notified: true };
  Object.assign(state, draft);
  return null;
}

const DISPATCH_HELP =
  "superagent job exec --title '<标题>' --role general --prompt-file '<卡片>' --output '<结论文件>'";

const agyUnmetered = reason =>
  `已拒绝：G-1 无法计量本次写入（${reason}）。请交 superagent run 或 superagent quick。`;

const MICRO_HELP =
  "请用 superagent quick --card '<任务卡.md>' --accept '<验收命令>' --scope '<文件范围>'。";

function commanderGate(payload, client, env, text, root) {
  if (env.SUPERAGENT_ALLOW_COMMANDER_WRITE === '1' || payload.hook_event_name !== 'PreToolUse')
    return null;
  const name = String(payload.tool_name || '');
  const input = payload.tool_input;
  const shell = SHELL_TOOLS.includes(name) || (client === 'agy' && name === 'run_command');
  const edit =
    client === 'agy' ? AGY_WRITES.has(name) || AGY_EDITS.has(name) : microEdit.isEdit(client, name);
  const agent = (client === 'grok' && name === 'spawn_subagent') ||
    (['claude', 'grok'].includes(client) && ['Agent', 'Task', 'agent'].includes(name));
  try {
    const gate = policy.commander_gate;
    microEdit.validateCommanderGate(gate);
    const block = gate.mode === 'block';
    let toolLabel = client === 'agy'
      ? agyReadLabel(name, input, gate.read_tools)
      : toolReadLabel(name, gate.read_tools);
    const home = env.HOME || require('node:os').homedir();
    if (toolLabel && fileReadTool(name)) {
      const file =
        input.file_path ?? input.notebook_path ?? input.path ?? input.file ?? input.target_file ?? input.target_notebook ?? payload.resolvedPath ??
        input[redline.AGY_PATH_FIELDS.get(name)];
      if (typeof file === 'string' && file.trim()) {
        const target = resolvePath(path.resolve(payload.cwd, redline.agyPath(redline.expand(file, env))));
        const memory = path.relative(resolvePath(path.join(home, '.claude/projects')), target).split(path.sep);
        if (
          [saHome(env), path.join(home, '.ai-agent-shared')].some(root => within(target, resolvePath(root))) ||
          (memory[0] && memory[0] !== '..' && memory[1] === 'memory')
        ) toolLabel = null;
      }
    }
    let classification, advisory;
    if (shell) {
      try {
        if (text === undefined) throw new Error('缺少 shell 命令');
        const command = text.startsWith(REDACT_PREFIX) ? text.slice(REDACT_PREFIX.length) : text;
        classification = classifyShellCall(parse(command), { home, rules: gate.rules });
      } catch (error) {
        advisory = { systemMessage: `SUPERAGENT advisory G-1: 无法计量本次命令（${error.message}），已放行。` };
      }
    }
    const labels = classification?.labels ?? (toolLabel ? [toolLabel] : []);
    const pureRead = classification ? classification.kind === 'read' : Boolean(toolLabel);
    if (root === undefined) root = gitRoot(payload.cwd, true);
    if (!root && !edit && !labels.length && !agent) return advisory ?? null;
    const file = stateFile(payload, env);
    if (!file) throw new Error('缺少会话身份');
    return withState(file, state => {
      let outcomeNotice = advisory ?? null;
      if (root) {
        let violations = [];
        try {
          violations = microEdit.outcome(state, root);
        } catch (error) {
          outcomeNotice = { systemMessage: `SUPERAGENT advisory G-1: 无法计量工作树（${error.message}）。` };
        }
        if (violations.length) {
          const message = `G-1 工作树微改超限（${violations.join('；')}）。${MICRO_HELP}`;
          if (block) return classification?.recovery ? null : deny(message);
          if (markNotice(state, message)) outcomeNotice = { systemMessage: `SUPERAGENT advisory ${message}` };
        }
      }
      if (agent && block) return deny(`G-1 请用 ${DISPATCH_HELP} 把排查交给 Codex 将军。`);
      if (edit) return commanderWrite(payload, client, env, block, state) ?? outcomeNotice;
      if (!labels.length) return outcomeNotice;
      return once(state, 'investigate', payload, () => {
        const calls = state.investigate_calls === undefined ? 0 : state.investigate_calls;
        const grant = state.investigate_grant;
        const limit = grant?.calls ?? gate.investigate_calls;
        if (!Number.isSafeInteger(calls) || calls < 0 ||
            (grant !== undefined && (!Number.isSafeInteger(grant?.calls) || grant.calls < 1)))
          throw new Error('排查计量状态损坏');
        const recent = state.investigate_recent ?? [];
        const message =
          `排查预算已用完（${limit} 次）。请在后台用 ${DISPATCH_HELP} 把排查交给将军，派出后预算自动恢复。测试、构建、部署与线上核验等执行命令不计入预算。`;
        const next = calls + labels.length;
        if (next > limit && block && pureRead) {
          const history = recent.length ? `最近计数类别：${recent.join('、')}。` : '';
          return deny(`G-1 ${message}${history}用户明确授权更高上限时：superagent grant <次数> --reason '<用户原话>'。`);
        }
        state.investigate_calls = Math.min(next, Number.MAX_SAFE_INTEGER);
        state.investigate_recent = [...recent, ...labels].slice(-3);
        if (!block && calls <= limit && next > limit)
          return { systemMessage: `SUPERAGENT advisory G-1: ${message}` };
        const remaining = limit - next;
        if (block && remaining <= 2 && !state.investigate_warned) {
          state.investigate_warned = true;
          const grantedLimit = grant === undefined ? '' : `（上限 ${limit} 次）`;
          return { systemMessage: `SUPERAGENT G-1：排查预算剩 ${remaining} 次${grantedLimit}，后续只读排查请交将军。` };
        }
        return null;
      }) ?? outcomeNotice;
    });
  } catch (error) {
    return { systemMessage: `SUPERAGENT advisory G-1: 无法计量本次调用（${error.message}），已放行。` };
  }
}

const WORKER_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'StrReplace', 'search_replace', 'write', 'Delete', 'hashline_edit', 'EditNotebook', 'write_file', 'edit_file']);
const STUCK_CMD_MSG =
  'G-S 检测到连续重复执行相同命令打转无新进展。禁止原样盲试：请立即换最小定位手段、回退死胡同改动，或将非阻断边缘项记入 deviations 直接收口提交。';
const WORKER_BUDGET_DEFAULTS = { warn: 85, max: 120 };
const WORKER_EXT_STEP = 25;
const WORKER_EXT_MAX = 2;
const WORKER_GRACE_CALLS = 12;
const PROGRESS_GIT_TIMEOUT_MS = 1500;
const WRAPUP_GIT_SUBS = new Set(['status', 'diff', 'add', 'commit', 'rev-parse', 'log']);
function workerTurnBudget(env = process.env) {
  const cfg = policy.worker_turn_budget;
  if (cfg === undefined) return { ...WORKER_BUDGET_DEFAULTS };
  if (!cfg || typeof cfg !== 'object') return null;
  const size = env.SA_PKG_THOROUGH !== '1' && typeof env.SA_PKG_SIZE === 'string'
    ? env.SA_PKG_SIZE.trim().toUpperCase()
    : '';
  const tier =
    size && cfg.by_size && typeof cfg.by_size === 'object' && Object.hasOwn(cfg.by_size, size) &&
    cfg.by_size[size] && typeof cfg.by_size[size] === 'object'
      ? cfg.by_size[size]
      : cfg;
  const pick = key =>
    tier[key] !== undefined ? tier[key] : cfg[key] !== undefined ? cfg[key] : WORKER_BUDGET_DEFAULTS[key];
  const warn = pick('warn');
  const max = pick('max');
  if (
    typeof warn !== 'number' || !Number.isFinite(warn) || warn <= 0 ||
    typeof max !== 'number' || !Number.isFinite(max) || max <= 0
  ) return null;
  return { warn, max };
}
function workerTurnStateFile(payload, env) {
  const scope = String(env.ARCHON_PROVIDER_OUTCOME || env.SA_JOB_ID || '').trim();
  const session = String(
    payload.session_id || payload.conversationId || payload.transcript_path || payload.transcriptPath || ''
  ).trim();
  return scope || session ? sessionStateFile(saHome(env), `${scope}:${session}`) : null;
}
function normalizeShellAction(raw) {
  let text = raw.trim();
  while (text.startsWith(REDACT_PREFIX)) text = text.slice(REDACT_PREFIX.length).trim();
  return `cmd:${text.replace(/\s+/g, ' ')}`;
}
function workerAction(payload, client, env) {
  const name = String(payload.tool_name || payload.toolCall?.name || '');
  const input =
    payload.tool_input && typeof payload.tool_input === 'object'
      ? payload.tool_input
      : payload.toolCall?.args && typeof payload.toolCall.args === 'object'
        ? payload.toolCall.args
        : {};
  const cwd =
    typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd) ? payload.cwd : process.cwd();
  const shell =
    client === 'agy'
      ? name === 'run_command' && typeof input.CommandLine === 'string'
        ? input.CommandLine
        : undefined
      : shellText(name, input);
  if (shell !== undefined) return { kind: 'shell', action: normalizeShellAction(shell), shell };
  let target = null;
  try {
    if (client === 'agy' && (AGY_WRITES.has(name) || AGY_EDITS.has(name))) {
      const raw = name === 'edit_file' ? input.Path || input.TargetFile : input.TargetFile || input.Path;
      if (typeof raw === 'string' && raw.trim()) {
        const decoded = redline.agyPath(raw);
        target = resolvePath(path.resolve(cwd, decoded === raw ? redline.expand(raw, env) : decoded));
      }
    } else if (client !== 'agy' && name === 'apply_patch') {
      const files = [...new Set(
        microEdit.patchEdits(input)
          .map(e => (typeof e.file === 'string' && e.file.trim() ? resolvePath(path.resolve(cwd, e.file)) : ''))
          .filter(Boolean)
      )].sort();
      if (files.length) target = files.join(',');
    } else if (client !== 'agy' && WORKER_EDIT_TOOLS.has(name)) {
      const raw = input.file_path || input.notebook_path || input.path || input.file ||
        input.target_file || input.target_notebook || payload.resolvedPath;
      if (typeof raw === 'string' && raw.trim())
        target = resolvePath(path.resolve(cwd, redline.expand(raw, env)));
    }
  } catch {
    target = null;
  }
  return target ? { kind: 'edit', path: target, action: `edit:${target}` } : { kind: 'other', action: `tool:${name}` };
}
function detectStuck(recent, edit, isEdit) {
  const last = recent.at(-1);
  if (
    typeof last === 'string' && last.startsWith('cmd:') &&
    recent.length >= 4 && recent.slice(-4).every(item => item === last)
  )
    return { key: `repeat:${last}`, reason: STUCK_CMD_MSG };
  if (
    recent.length === 6 &&
    recent.every(item => typeof item === 'string' && item.startsWith('cmd:')) &&
    recent[0] === recent[2] && recent[2] === recent[4] &&
    recent[1] === recent[3] && recent[3] === recent[5] &&
    recent[0] !== recent[1]
  )
    return { key: `osc:${[recent[0], recent[1]].sort().join('\0')}`, reason: STUCK_CMD_MSG };
  if (isEdit && edit && edit.count >= 5)
    return {
      key: `edit:${edit.path}`,
      reason: `G-S 已连续修改同一文件 ${edit.count} 次未运行任何验证命令；请停止过度防御盲改，立即运行一次 brief 中的定向 accept 命令根据真实结果收口。`,
    };
  return null;
}
function gitRun(cwd, args, deadline) {
  const left = deadline - Date.now();
  if (left <= 0) return null;
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: left,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return !r.error && r.status === 0 ? r.stdout : null;
}
function gitHead(cwd) {
  const out = gitRun(cwd, ['rev-parse', 'HEAD'], Date.now() + PROGRESS_GIT_TIMEOUT_MS);
  return out ? out.trim() : '';
}
function sampleWorkspaceProgress(cwd, baseHead) {
  const deadline = Date.now() + PROGRESS_GIT_TIMEOUT_MS;
  const headOut = gitRun(cwd, ['rev-parse', 'HEAD'], deadline);
  const head = headOut ? headOut.trim() : '';
  if (!head) return null;
  const statusOut = gitRun(cwd, ['status', '--porcelain'], deadline);
  if (statusOut === null) return null;
  const diffOut = gitRun(cwd, ['diff', '--stat'], deadline);
  if (diffOut === null) return null;
  if (!((baseHead && head !== baseHead) || statusOut.trim() || diffOut.trim())) return null;
  const fp = crypto.createHash('sha256').update(`${head}\0${statusOut}\0${diffOut}`).digest('hex').slice(0, 16);
  return { fp };
}
function isWrapUpClause(rawWords) {
  if (!rawWords.length) return false;
  const words = normalizeOptions(rawWords);
  const { argv, lines, writes, heads } = unwrap(words);
  if (!argv.length || lines.length || writes.length) return false;
  const cmdStart = heads.at(-1);
  const prefixes = heads.slice(0, -1);
  const assigns = words.slice(0, heads[0]);
  if (
    prefixes.length > 1 ||
    (prefixes.length === 1 &&
      (path.posix.basename(words[prefixes[0]]) !== 'rtk' ||
        !(cmdStart === prefixes[0] + 1 || (words[prefixes[0] + 1] === 'proxy' && cmdStart === prefixes[0] + 2))))
  )
    return false;
  const cmd = path.posix.basename(argv[0]);
  if (cmd === 'cd') return !prefixes.length && !assigns.length && argv.length === 2;
  if (cmd === 'git') {
    if (assigns.length) return false;
    let i = 1;
    while (i < argv.length) {
      if (argv[i] === '-C' && i + 1 < argv.length) i += 2;
      else if (argv[i].startsWith('-C') && argv[i].length > 2) i += 1;
      else if (argv[i] === '--no-pager') i += 1;
      else break;
    }
    return WRAPUP_GIT_SUBS.has(argv[i]);
  }
  if (cmd === 'bun')
    return (
      typeof argv[1] === 'string' &&
      path.posix.basename(argv[1]) === 'sa-check.ts' &&
      (assigns.some(a => /^INPUTS_KIND=(?:warmAccept|warm-accept)$/.test(a)) ||
        argv.slice(2).some(a => a === 'warmAccept' || a === 'warm-accept'))
    );
  return false;
}
function isWrapUpShell(act) {
  if (act.kind !== 'shell' || typeof act.shell !== 'string') return false;
  let raw = act.shell.trim();
  while (raw.startsWith(REDACT_PREFIX)) raw = raw.slice(REDACT_PREFIX.length).trim();
  if (!raw) return false;
  try {
    const clauses = [];
    let cur = [],
      lastOp = '';
    for (const tok of tokens(raw)) {
      if (tok.operator) {
        if (tok.value !== ';' && tok.value !== '&&') return false;
        if (!cur.length) return false;
        clauses.push(cur);
        cur = [];
        lastOp = tok.value;
      } else {
        if (tok.dynamic) return false;
        cur.push(tok.value);
      }
    }
    if (cur.length) clauses.push(cur);
    else if (lastOp === '&&') return false;
    return clauses.length > 0 && clauses.every(isWrapUpClause);
  } catch {
    return false;
  }
}
function workerTurnGate(payload, client, env = process.env) {
  try {
    if (!derivedBy(payload, client, env) || sessionRole(payload, client, env) !== 'general')
      return null;
    const file = workerTurnStateFile(payload, env);
    if (!file) return null;
    const event =
      payload.hook_event_name ||
      payload.hookEventName ||
      (client === 'agy'
        ? isAcpToolUse(payload)
          ? 'PreToolUse'
          : Number.isSafeInteger(payload?.invocationNum)
            ? 'PreInvocation'
            : ''
        : '');
    if (event === 'SessionStart' || event === 'UserPromptSubmit' || event === 'PreInvocation') {
      if (fs.existsSync(file))
        withState(file, state => {
          state.worker_tool_calls = 0;
          state.worker_warned = false;
          state.worker_extensions = 0;
          state.worker_progress_fp = null;
          delete state.worker_base_head;
          state.worker_grace_warned = false;
          state.recent_actions = [];
          state.consec_edit = null;
          state.stuck_notices = [];
        });
      return null;
    }
    if (event !== 'PreToolUse') return null;
    const toolName = String(payload.tool_name || payload.toolCall?.name || '');
    if (['StructuredOutput', 'structured_output'].includes(toolName) || (client === 'agy' && toolName === 'finish')) return null;
    const budget = workerTurnBudget(env);
    if (!budget) return null;
    const cwd =
      typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd) ? payload.cwd : process.cwd();
    const act = workerAction(payload, client, env);
    return withState(file, state => {
      const calls = state.worker_tool_calls === undefined ? 0 : state.worker_tool_calls;
      if (!Number.isSafeInteger(calls) || calls < 0) return null;
      if (state.worker_base_head === undefined) state.worker_base_head = gitHead(cwd);
      const count = calls + 1;
      const ext =
        Number.isSafeInteger(state.worker_extensions) && state.worker_extensions >= 0
          ? state.worker_extensions
          : 0;
      let effectiveMax = budget.max + ext * WORKER_EXT_STEP;
      let extMsg = null;
      let nextExt = ext;
      let nextFp = state.worker_progress_fp ?? null;
      if (count > effectiveMax) {
        const progress =
          ext < WORKER_EXT_MAX ? sampleWorkspaceProgress(cwd, state.worker_base_head || '') : null;
        if (progress && progress.fp !== nextFp) {
          nextExt = ext + 1;
          nextFp = progress.fp;
          effectiveMax = budget.max + nextExt * WORKER_EXT_STEP;
          extMsg = `SUPERAGENT 进展感知预算自动延期（${nextExt}/${WORKER_EXT_MAX}）：检测到工作区新进展，上限延至 ${effectiveMax} 次（封顶 ${budget.max + WORKER_EXT_MAX * WORKER_EXT_STEP} 次），请继续推进并尽早收口。`;
        } else {
          const limit = effectiveMax + WORKER_GRACE_CALLS;
          if (count <= limit && isWrapUpShell(act)) {
            state.worker_tool_calls = count;
            if (client === 'agy' || state.worker_grace_warned) return null;
            state.worker_grace_warned = true;
            return { systemMessage: `G-W 收口宽限期（${count}/${limit}），请完成提交和 warmAccept 后立即交回。` };
          }
          const msg = `G-W budget_exhausted 已达上限（${effectiveMax} 次）。${count <= limit ? '仅可在第 ' + limit + ' 次以内执行 git status/add/commit 与 warmAccept。' : '收口宽限期已结束。'}请立即用 StructuredOutput/finish 交回，未完成填 status:"partial"、error_class:"budget_exhausted"。`;
          return client === 'agy' ? { decision: 'deny', reason: msg } : deny(msg, 'budget');
        }
      }
      const recent = Array.isArray(state.recent_actions) ? state.recent_actions : [];
      const notices = Array.isArray(state.stuck_notices) ? state.stuck_notices : [];
      const prevEdit =
        state.consec_edit && typeof state.consec_edit === 'object' &&
        typeof state.consec_edit.path === 'string' && Number.isSafeInteger(state.consec_edit.count)
          ? state.consec_edit
          : null;
      const nextRecent = [...recent, act.action].slice(-6);
      const nextEdit =
        act.kind === 'shell'
          ? null
          : act.kind === 'edit'
            ? { path: act.path, count: prevEdit?.path === act.path ? prevEdit.count + 1 : 1 }
            : prevEdit;
      const stuck = detectStuck(nextRecent, nextEdit, act.kind === 'edit');
      if (stuck && !notices.includes(stuck.key)) {
        state.stuck_notices = [...notices, stuck.key];
        return client === 'agy' ? { decision: 'deny', reason: stuck.reason } : deny(stuck.reason, 'stuck');
      }
      if (extMsg) {
        state.worker_extensions = nextExt;
        state.worker_progress_fp = nextFp;
        if (client === 'agy') return agyNotice(extMsg);
      }
      const warnMsg = `SUPERAGENT 轮次收敛提醒（${count}/${effectiveMax}）：当前节点工具调用已达预警线，请停止支线探索，完成最小定向验证后立即输出最终结构化结果交回。`;
      const shouldWarn = !extMsg && count >= budget.warn && !state.worker_warned;
      if (shouldWarn) {
        state.worker_warned = true;
        if (client === 'agy') return agyNotice(warnMsg);
      }
      state.worker_tool_calls = count;
      state.recent_actions = nextRecent;
      state.consec_edit = nextEdit;
      if (extMsg) return { systemMessage: extMsg };
      return shouldWarn ? { systemMessage: warnMsg } : null;
    });
  } catch {
    return null;
  }
}

function decide(payload, client, env = process.env) {
  const resolved = live.resolveHookClient(client, env, payload);
  if (live.shouldYieldClaudeCompat(client, resolved, env)) return null;
  client = resolved;
  const event = payload.hook_event_name;
  const name = String(payload.tool_name || '');
  const input =
    payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const cwd =
    typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd) ? payload.cwd : process.cwd();
  const derived = derivedBy(payload, client, env);
  if (event !== 'PreToolUse') {
    if (event === 'UserPromptSubmit') {
      if (firewallInstalled(env) && !safePrompt(String(payload.prompt || ''), env))
        return {
          decision: 'block',
          reason: PROMPT_SECRET_REASON,
          ...(client === 'claude'
            ? { hookSpecificOutput: { hookEventName: event, suppressOriginalPrompt: true } }
            : {}),
        };
      if (derived) workerTurnGate(payload, client, env);
      return null;
    }
    if (!['SessionStart', 'PostToolUse', 'SubagentStop', 'Stop'].includes(event)) return null;
    if (event === 'PostToolUse') {
      if (shellText(name, input) !== undefined || !firewallInstalled(env)) return null;
      const next = scanned(payload.tool_response, env);
      if (JSON.stringify(next) === JSON.stringify(payload.tool_response)) return null;
      return client === 'claude'
        ? { hookSpecificOutput: { hookEventName: event, updatedToolOutput: next } }
        : { decision: 'block', reason: JSON.stringify(next) };
    }
    if (derived) {
      if (event === 'SessionStart') workerTurnGate(payload, client, env);
      return null;
    }
    if (event === 'SessionStart') {
      const result = require('./scratch.cjs').sessionScratch(env).start(payload, client, env);
      require('./heartbeat-panel.cjs').ensurePanel(payload, env);
      if (payload.source === 'resume' && !renewClaim(payload, client, env))
        return { ...result, systemMessage: 'SUPERAGENT advisory：归属续约失败，会话可继续启动。' };
      return result;
    }
    if (event === 'Stop') require('./heartbeat-panel.cjs').ensurePanel(payload, env);
    return stopGate.gate(payload, client);
  }
  const text = shellText(name, input);
  const notices = new Set();
  if (SHELL_TOOLS.includes(name) && text === undefined) notices.add('shell_text_missing');
  let category = 'diagnostic';
  const root = gitRoot(cwd);
  const red = redline.reason({
    client,
    name,
    input,
    cwd,
    root,
    resolvedPath: payload.resolvedPath,
    shell: text,
    env,
    onCategory: value => {
      category = value;
    },
    onAdvisory: code => notices.add(code),
  });
  if (red) return deny(red, category);
  let rewrite = null;
  // Only a leading prefix counts as wrapped: a prefix inside a comment or string must not opt out.
  if (text !== undefined && firewallInstalled(env) && !text.startsWith(REDACT_PREFIX)) {
    const updatedInput = {
      ...input,
      [Object.hasOwn(input, 'cmd') ? 'cmd' : 'command']: `${REDACT_PREFIX} ${text}`,
    };
    // Codex accepts updatedInput only beside permissionDecision "allow"; local Codex already
    // runs danger-full-access inside the outer jail, so this does not broaden its permissions.
    rewrite = {
      hookSpecificOutput: {
        hookEventName: event,
        ...(client === 'codex' ? { permissionDecision: 'allow' } : {}),
        updatedInput,
      },
    };
  }
  const withRewrite = result => (rewrite ? { ...rewrite, ...(result || {}) } : result);
  const advisory = notices.size
    ? {
        systemMessage: `SUPERAGENT advisory：本次护栏无法完整确认命令效果，已放行（${[...notices].join(', ')}）。`,
      }
    : null;
  if (derived) {
    const budget = workerTurnGate(payload, client, env);
    if (budget?.hookSpecificOutput?.permissionDecision === 'deny') return budget;
    const message = [advisory?.systemMessage, budget?.systemMessage].filter(Boolean).join('\n');
    return withRewrite(message ? { systemMessage: message } : null);
  }
  const context = dispatch.contextReason(
    client,
    name,
    input,
    dispatch.contextPolicy(policy.dispatch_context)
  );
  if (context) notices.add(context);
  if (
    client === 'codex' &&
    name === 'spawn_agent' &&
    input.model &&
    ![...pool('general'), ...pool('strategist')].includes(input.model)
  )
    notices.add(
      'G-2: spawn_agent 的显式 model 建议属于将军或军师池；缺省使用 default_subagent_model。'
    );
  const gate = commanderGate({ ...payload, cwd, tool_name: name, tool_input: input }, client, env, text, root);
  if (gate) return withRewrite(gate);
  return withRewrite(
    notices.size
      ? { systemMessage: `SUPERAGENT advisory：${[...notices].join('; ')}。已放行。` }
      : advisory
  );
}

// 官方 Hooks 工具清单及 CLI 实际上报的 read_file、write_file、edit_file、finish。
const AGY_BUILTINS = new Set([
  ...redline.AGY_PATH_FIELDS.keys(),
  'search_web', 'read_url_content', 'run_command', 'manage_task', 'schedule',
  'list_permissions', 'ask_permission', 'invoke_subagent',
  'send_message', 'manage_subagents', 'ask_question', 'generate_image', 'finish',
]);
const AGY_READ_LIMIT = 1024 * 1024;
function agyReadReason(file, cwd, env) {
  try {
    if (typeof file === 'string' && file.trim()) {
      const decoded = redline.agyPath(file);
      const target = fs.realpathSync(path.resolve(cwd, decoded === file ? redline.expand(file, env) : decoded));
      const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(fd);
        if (stat.isFile() && stat.size <= AGY_READ_LIMIT) {
          const bytes = Buffer.alloc(AGY_READ_LIMIT + 1);
          let size = 0, count;
          while (size < bytes.length && (count = fs.readSync(fd, bytes, size, bytes.length - size)) > 0)
            size += count;
          if (size <= AGY_READ_LIMIT) {
            const text = bytes.toString('utf8', 0, size);
            return scanned(text, env) === text ? null : '检测到凭据';
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    // 读文件和扫描失败都没有可供确认的结果。
  }
  return '无法完成文件秘密扫描';
}
const isAcpToolUse = payload => payload?.hookEventName === undefined && Boolean(payload?.toolCall);
const isAcpStop = payload =>
  payload?.hookEventName === undefined && !isAcpToolUse(payload) &&
  ['terminationReason', 'executionNum', 'continuationActive', 'continuation_active'].some(
    key => payload?.[key] !== undefined
  );
const agyCwd = (payload, acp) =>
  !acp && typeof payload?.cwd === 'string' && path.isAbsolute(payload.cwd) ? payload.cwd : process.cwd();
const agyWorkdir = (cwd, input) =>
  typeof input?.Cwd === 'string' ? path.resolve(cwd, redline.agyPath(input.Cwd)) : cwd;
const AGY_WRITES = new Set(['write_file', 'write_to_file', 'create_file']);
const AGY_EDITS = new Set(['edit_file', 'replace_file_content', 'multi_replace_file_content']);
function agyEdit(payload, env) {
  const { tool_name: name, tool_input: input } = payload;
  const file = name === 'edit_file' ? input.Path || input.TargetFile : input.TargetFile || input.Path;
  const nativePath = redline.agyPath(file);
  const file_path = typeof nativePath === 'string' && nativePath === file
    ? redline.expand(file, env) : nativePath;
  const edit = change => ({
    old_string: change?.Target ?? change?.TargetContent,
    new_string: change?.Replacement ?? change?.ReplacementContent,
    replace_all: change?.AllowMultiple,
  });
  if (AGY_WRITES.has(name))
    return { ...payload, tool_name: 'Write', tool_input: { file_path, content: input.CodeContent ?? input.Content } };
  const changes = name === 'multi_replace_file_content' ? input.ReplacementChunks
    : name === 'edit_file' && Object.hasOwn(input, 'Edits') ? input.Edits : [input];
  const edits = Array.isArray(changes) ? changes.map(edit) : undefined;
  return { ...payload, tool_name: 'MultiEdit', tool_input: { file_path, edits } };
}
async function decideAgy(payload, env, latestInput) {
  const acp = isAcpToolUse(payload);
  const acpInvocation =
    !acp && payload?.hookEventName === undefined && Number.isSafeInteger(payload?.invocationNum);
  // ACP PreInvocation has no toolCall and does not supply lastUserInput for secret scanning.
  if (payload?.hookEventName === 'PreInvocation' || acpInvocation) {
    if (
      payload?.hookEventName === 'PreInvocation' &&
      firewallInstalled(env) &&
      !safePrompt(String(payload.lastUserInput || ''), env)
    )
      return {
        terminationBehavior: 'terminate',
        injectSteps: [{ errorMessage: { userMessage: PROMPT_SECRET_REASON } }],
      };
    workerTurnGate(
      { ...payload, hook_event_name: 'PreInvocation', cwd: agyCwd(payload, acpInvocation) },
      'agy',
      env
    );
    return {};
  }
  if (!acp && payload?.hookEventName !== 'PreToolUse') return {};
  const { name, args = {} } = payload.toolCall || {};
  const cwd = agyCwd(payload, acp);
  const command = name === 'run_command';
  const shell = command && typeof args?.CommandLine === 'string' ? args.CommandLine : undefined;
  if (command && shell === undefined)
    return { decision: 'deny', reason: redline.message('执行终端命令', '无法识别终端命令参数', '使用字符串类型的 CommandLine 后重试') };
  let workdir = cwd;
  try {
    if (command) workdir = agyWorkdir(cwd, args);
  } catch {
    return { decision: 'deny', reason: redline.message('执行终端命令', '无法识别工作目录 URI', '使用有效的文件系统路径') };
  }
  if (shell) await redline.init();
  const reason = redline.reason({
    client: 'agy', name, cwd, root: shell ? gitRoot(acp ? workdir : cwd) : null,
    shell: shell || undefined,
    input: command ? { workdir } : args || {}, env,
    onAdvisory: code => process.stderr.write(`SUPERAGENT advisory：${code}\n`),
  });
  if (reason) return { decision: 'deny', reason };
  if (['run_workflow', 'swarm', 'define_subagent'].includes(name))
    return { decision: 'deny', reason: redline.message('执行私有编排工具', 'Gemini(agy) 须遵循引擎统一角色调度，禁止自建工作流/Swarm/子代理定义', '编码走 superagent run，单次角色任务走 superagent job exec --role general|strategist') };
  const derived = derivedBy(acp ? { ...payload, cwd } : payload, 'agy', env);
  if (derived && ['invoke_subagent', 'manage_subagents', 'send_message'].includes(name))
    return { decision: 'deny', reason: redline.message('嵌套委派子代理', '派生会话只做本角色，禁止再次委派', '直接在本会话内完成当前角色任务') };
  const firewallActive = firewallInstalled(env);
  if (acp && firewallActive) {
    const prompt = latestInput()?.content;
    if (!safePrompt(prompt, env))
      return { decision: 'deny', reason: '检测到本回合输入含凭据；请立即轮换该凭据，并在新回合用 $NAME 引用。' };
  }
  if (name === 'invoke_subagent') {
    const type = typeof args?.TypeName === 'string' ? args.TypeName.trim().toLowerCase() : '';
    if (type === 'self')
      return { decision: 'deny', reason: redline.message('委派全能子代理', '禁止用 self 子代理替代将军或军师执行编码/评审', '走 superagent run 或 superagent job exec --role general|strategist') };
    if (type !== 'research' && type !== 'browser')
      return {
        decision: 'deny',
        reason: redline.message('委派自定义子代理', '自定义子代理按 4 倍额度计费', '改用内置 research、browser 子代理或在本会话完成'),
      };
  }
  // agy 的 PreToolUse 必须返回 decision，空对象会被视为拒绝。
  let allow = { decision: 'allow' };
  if (firewallActive) {
    if (acp && shell !== undefined && !shell.startsWith(REDACT_PREFIX))
      return {
        decision: 'deny',
        reason: redline.message('执行终端命令', 'ACP 无法改写命令以遮蔽输出', `在命令开头加上 ${REDACT_PREFIX} 后重试`),
      };
    if (shell && !shell.startsWith(REDACT_PREFIX))
      allow = { decision: 'allow', overwrite: { CommandLine: `${REDACT_PREFIX} ${shell}` } };
    else {
      const alternative = '改用终端命令，输出会经过秘密遮蔽';
      const builtin = AGY_BUILTINS.has(name) || (acp && redline.AGY_ACP_PATH_FIELDS.has(name));
      if ((name === 'grep_search' || !builtin) && derived) {
        const rawServer = args?.ServerName ?? args?.server_name ?? args?.server;
        const server = typeof rawServer === 'string' ? rawServer.trim().toLowerCase() : '';
        const cgmTool =
          (name === 'call_mcp_tool' && /^cgm[-_]code$/i.test(server)) ||
          (typeof name === 'string' && /cgm[-_]code/i.test(name));
        return {
          decision: 'deny',
          reason: redline.message(
            '执行工具',
            '无法预扫或遮蔽工具输出',
            cgmTool
              ? '改用 run_command 执行 mcp-code search "<2-5 个符号短词>" --repo <repo>（或 mcp-code info/repos），输出会经过秘密遮蔽'
              : alternative
          ),
        };
      }
      if (name === 'read_file' || name === 'view_file') {
        const why = agyReadReason(args?.[redline.AGY_PATH_FIELDS.get(name)], cwd, env);
        if (why) return { decision: 'deny', reason: redline.message('读取文件', why, alternative) };
      }
    }
  }
  if (derived) {
    const budget = workerTurnGate(
      { ...payload, hook_event_name: 'PreToolUse', cwd, tool_name: name, tool_input: args },
      'agy',
      env
    );
    if (budget) return budget;
  }
  return allow;
}
const agyNotice = text => ({
  decision: 'deny',
  reason: `SUPERAGENT 通知（非错误）：\n${text}\n处理后或与本步无关时原样重试本次调用`,
});
function agyRemediatesWait(shell) {
  if (typeof shell !== 'string' || !shell) return false;
  try {
    return parse(shell).argvs.some(([command, subcommand, ...args]) =>
      path.basename(command) === 'superagent' &&
      ((subcommand === 'wait' && args[0] && !args[0].startsWith('-')) ||
        (subcommand === 'inbox' && args.includes('--wait')))
    );
  } catch {
    return false;
  }
}
const agyInputKey = step => Number.isSafeInteger(step) && step >= 0 ? String(step) : null;
function agyCapture(payload, prompt, turn_id, env) {
  if (!turn_id || typeof prompt !== 'string' || !prompt.trim()) return;
  if (firewallInstalled(env) && !safePrompt(prompt, env)) return;
  spawnSync(bunExecutable(), [path.join(__dirname, '../src/intake-hook.ts'), 'agy'], {
    input: JSON.stringify({
      hook_event_name: 'UserPromptSubmit', cwd: payload.cwd, session_id: payload.session_id,
      turn_id, prompt,
    }),
    env,
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 10000,
  });
}
function agyNotifications(payload, who, env) {
  const context = require('./context-advisory.cjs');
  const coord = require('./coord.cjs');
  const { tool_name: name, tool_input: input } = payload;
  const shell = name === 'run_command' ? input.CommandLine : undefined;
  const waiter = stopGate.waiterGate(payload, 'agy', {
    rootPid: who?.pid ?? undefined,
    remediatesWait: agyRemediatesWait(shell),
  });
  const inbox = (waiter?.responsibilities ?? []).map(item => ({ type: 'responsibility', item }));
  try {
    if (who) inbox.push(...coord.unread(saHome(env), who, [], env.ARCHON_HOME));
  } catch {}
  const dispatchNotice = dispatch.contextReason('agy', name, input, dispatch.contextPolicy(policy.dispatch_context));
  const pending = [...(waiter?.notices ?? []), dispatchNotice].filter(Boolean);
  let notices = [];
  if (pending.length || inbox.length) {
    try {
      notices = withState(stateFile(payload, env), state => [
        coord.notifications(inbox.filter(item => markNotice(state, coord.notifications([item])))),
        ...pending.filter(message => markNotice(state, message)),
      ].filter(Boolean));
    } catch {}
  }
  try {
    const advisory = context.agyAdvisory(payload, env);
    if (advisory) notices.push(advisory);
  } catch {}
  try {
    const scratch = require('./scratch.cjs').sessionScratch(env);
    const message = `scratch: ${scratch.directory('agy', payload.session_id)}/`;
    if (withState(stateFile(payload, env), state =>
      markNotice(state, message) && scratch.start(payload, 'agy', env))) notices.push(message);
  } catch {}
  if (notices.length) return agyNotice(notices.join('\n'));
  const gate = commanderGate(payload, 'agy', env, shell);
  const reason = gate?.hookSpecificOutput?.permissionDecisionReason;
  if (reason) return { decision: 'deny', reason };
  if (gate?.notified) return agyNotice(gate.systemMessage);
  if (gate?.systemMessage) process.stderr.write(gate.systemMessage + '\n');
  return null;
}

if (require.main === module)
  (async () => {
    let client = process.argv[2];
    let payload;
    try {
      if (!['claude', 'codex', 'agy', 'grok'].includes(client)) throw new Error('usage: guard.cjs claude|codex|agy|grok');
      payload = JSON.parse(fs.readFileSync(0, 'utf8'));
      const declared = client;
      client = live.resolveHookClient(declared, process.env, payload);
      if (live.shouldYieldClaudeCompat(declared, client, process.env)) process.exit(0);
      if (client === 'agy') {
        const env = process.env, acpTool = isAcpToolUse(payload), acpStop = isAcpStop(payload);
        const neon = {
          session_id: payload?.conversationId,
          agy_shared: acpTool || acpStop || env.ORCA_STRUCTURED_SESSION === '1',
          transcript_path: payload?.transcriptPath,
          hook_event_name: payload?.hookEventName ??
            (acpTool ? 'PreToolUse' : acpStop ? 'Stop' : 'PreInvocation'),
          // agy 1.5.20 can leave continuationActive false on the continued execution.
          stop_hook_active: Boolean(payload?.continuationActive || payload?.continuation_active ||
            (Number.isInteger(payload?.executionNum) && payload.executionNum > 0)),
          cwd: agyCwd(payload, acpTool || acpStop),
          model: payload?.modelName,
          tool_name: payload?.toolCall?.name,
          tool_input: payload?.toolCall?.args || {},
          tool_use_id: payload?.toolCall?.id,
        };
        let commander = false, heartbeat;
        try {
          commander = typeof neon.session_id === 'string' && Boolean(neon.session_id.trim()) &&
            sessionRole({ ...payload, cwd: neon.cwd }, client) === 'commander';
          if (commander) {
            heartbeat = require('./live.cjs').beat(client, neon, () => 'commander');
            if (heartbeat?.first || neon.hook_event_name === 'Stop')
              require('./heartbeat-panel.cjs').ensurePanel(neon);
            if (heartbeat?.reconnected) renewClaim(neon, client, process.env);
          }
        } catch (error) {
          if (neon.hook_event_name === 'Stop') throw error;
        }
        const context = require('./context-advisory.cjs');
        if (neon.hook_event_name === 'Stop') {
          const termination = payload?.terminationReason;
          const handoff = commander && context.rolloverNotice(neon, client, env);
          const gated = commander && !handoff &&
            (!termination || termination === 'NO_TOOL_CALL' || termination === 'TERMINAL_STEP_TYPE')
            ? stopGate.gate(neon, client, { rootPid: heartbeat?.record?.pid ?? undefined })
            : null;
          if (gated?.systemMessage) process.stderr.write(gated.systemMessage + '\n');
          const result = gated?.decision === 'block' && gated.reason
            ? { decision: 'continue', reason: gated.reason }
            : { decision: '' };
          process.stdout.write(JSON.stringify(result) + '\n');
          return;
        }
        let input;
        const latestInput = () => input ??= context.latestAgyInput(neon.transcript_path) ?? {};
        let result = await decideAgy(payload, env, latestInput);
        const handoff = commander && context.rolloverNotice(neon, client, env);
        if (commander && !handoff) {
          const terminalInvocation = payload.hookEventName === 'PreInvocation';
          const acpInvocation = !acpTool && payload.hookEventName === undefined && Number.isSafeInteger(payload.invocationNum);
          if (terminalInvocation || acpInvocation || heartbeat?.reconnected) {
            try { require('./scratch.cjs').sessionScratch(env).start(neon, client, env); } catch {}
          }
          try {
            // ACP can run PreInvocation before its current USER_INPUT is appended.
            if (fs.existsSync(path.join(saHome(env), 'intake'))) {
              if (acpTool) {
                const { content, step_index } = latestInput();
                agyCapture(neon, content, agyInputKey(step_index), env);
              } else if (terminalInvocation && result.terminationBehavior !== 'terminate') {
                const prompt = payload.lastUserInput;
                if (typeof prompt === 'string' && prompt.trim()) {
                  const { content, step_index } = latestInput();
                  // PreInvocation also runs between tool calls. Prefer the user step over the invocation step.
                  const turn = content === prompt ? agyInputKey(step_index) : null;
                  agyCapture(neon, prompt, turn ?? crypto.randomUUID(), env);
                }
              }
            }
          } catch {}
        }
        if (commander && result.decision === 'allow') {
          try {
            result = (handoff ? agyNotice(handoff) : agyNotifications(neon, heartbeat?.record, env)) ?? result;
          } catch {} // Advisory failures preserve the original agy decision and overwrite.
        }
        process.stdout.write(JSON.stringify(result) + '\n');
        return;
      }
      let inbox = [];
      try {
        inbox =
          require('./live.cjs').beat(client, payload, () => sessionRole(payload, client)) || [];
      } catch {}
      if (
        payload.hook_event_name === 'PreToolUse' &&
        shellText(String(payload.tool_name || ''), payload.tool_input || {}) !== undefined
      ) {
        const error = await redline.init();
        if (error) {
          /* decide records parser unavailability through the advisory channel. */
        }
      }
      const result = decide(payload, client);
      const context = require('./coord.cjs').notifications(inbox);
      const output =
        context && (!result || payload.hook_event_name === 'SessionStart')
          ? {
              ...result,
              hookSpecificOutput: {
                ...result?.hookSpecificOutput,
                hookEventName: payload.hook_event_name,
                additionalContext: [result?.hookSpecificOutput?.additionalContext, context]
                  .filter(Boolean)
                  .join('\n'),
              },
            }
          : result;
      if (client === 'codex' && output?.superagentPermissionCategory) {
        // Codex rejects unknown output properties; keep category in its native message channel.
        output.systemMessage = `superagent.permission.${output.superagentPermissionCategory}`;
        delete output.superagentPermissionCategory;
      }
      if (output) process.stdout.write(JSON.stringify(output) + '\n');
    } catch {
      const systemMessage = 'SUPERAGENT advisory：护栏内部异常，本次已放行。';
      if (client === 'agy') {
        process.stderr.write(systemMessage + '\n');
        if (payload?.hookEventName === 'Stop' || isAcpStop(payload))
          process.stdout.write(JSON.stringify({ decision: '' }) + '\n');
        else if (isAcpToolUse(payload) || payload?.hookEventName === 'PreToolUse')
          process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n');
      } else process.stdout.write(JSON.stringify({ systemMessage }) + '\n');
    }
  })();
module.exports = { decide, derivedBy, sessionRole, isChild, workerTurnGate };

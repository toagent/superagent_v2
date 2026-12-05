#!/usr/bin/env node
'use strict';
// superagent V2 guard: `node guard.cjs claude|codex|agy`.
// Unknown effects and parser/internal failures are visible advisories, never a hold.
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { tiers, policy } = require('../tiers.json');
const { parse, tokens } = require('./shell.cjs');
const microEdit = require('./micro-edit.cjs');
const stopGate = require('./stop-gate.cjs');
const { withState, once, markNotice, bunExecutable } = require('./hook-state.cjs');
const dispatch = require('./dispatch-context.cjs');
const redline = require('./redline.cjs');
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
  if (env.SUPERAGENT_ROLE === 'reviewer') return 'strategist';
  return derivedBy(payload, client, env) ? 'general' : 'commander';
}

const SHELL_TOOLS = ['Bash', 'exec_command', 'shell_command', 'shell', 'local_shell'];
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
  return session
    ? path.join(
        saHome(env),
        'hooks',
        `${crypto.createHash('sha256').update(String(session)).digest('hex')}.json`
      )
    : null;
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
function commanderWrite(payload, client, env, parsed, block) {
  const repositoryFor = target => {
    let dir = path.dirname(target);
    while (dir !== path.dirname(dir) && !fs.existsSync(dir)) dir = path.dirname(dir);
    const repo = gitRoot(dir, true);
    return repo && resolvePath(repo);
  };
  const plan = (owner, request) => microEdit.plan(owner, request, resolvePath, repositoryFor);
  let edit;
  try {
    if (parsed) {
      const targets = parsed.writes;
      if (
        parsed.argvs.some(
          a =>
            ['node', 'bun', 'python', 'python3', 'perl', 'ruby'].includes(
              path.posix.basename(a[0])
            ) && a.slice(1).some(v => /^-(?:e|c|pe|pi)/.test(v))
        )
      )
        throw new Error('内联脚本可能写代码，无法可靠计量；请交 superagent run');
      if (!targets.length) return null;
      // Shell output size and cwd-dependent destinations cannot be measured before execution.
      if (targets.some(t => !t || /[$`*?\[\]{}~]/.test(t)) || parsed.argvs.some(a => a[0] === 'cd'))
        throw new Error('无法确认 shell 写入范围');
      for (const target of targets) {
        const candidate = plan(
          'claude',
          { ...payload, tool_name: 'Write', tool_input: { file_path: target, content: '' } }
        );
        if (candidate.files.length)
          throw new Error(
            '无法可靠计量 shell 代码写入；请用 Edit/Write/apply_patch 或 superagent run'
          );
      }
      return null;
    }
    edit = client === 'agy' ? plan('claude', agyEdit(payload)) : plan(client, payload);
  } catch (error) {
    return {
      systemMessage: `SUPERAGENT advisory G-1: 无法计量本次写入（${error.message}），已放行；超过微改请走 superagent run。`,
    };
  }
  if (!edit.files.length) return null;
  const file = stateFile(payload, env);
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
          return deny(`G-1 微改超限（${violations.join('；')}）。请用 superagent quick --card '<任务卡.md>' --accept '<验收命令>' --scope '<文件范围>'。`);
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
  if (!file)
    return { systemMessage: 'SUPERAGENT advisory G-1: 缺少会话身份，无法累计本次写入，已放行。' };
  try {
    return withState(file, state => {
      if (client !== 'agy' || block) return account(state);
      // Commit the count only on allow. A notification can cause a retry with a new tool ID.
      const draft = { ...state, events: structuredClone(state.events) };
      const result = account(draft);
      if (result && markNotice(state, result.systemMessage)) return { ...result, notified: true };
      Object.assign(state, draft);
      return null;
    });
  } catch (error) {
    return {
      systemMessage: `SUPERAGENT advisory G-1: 无法计量本次写入（${error.message}），已放行；请检查计量状态。`,
    };
  }
}

const DISPATCH_HELP =
  "superagent job exec --title '<标题>' --role general --prompt-file '<卡片>' --output '<结论文件>'";
const RESET_COMMANDS = ['run', 'quick', 'wait', 'land', 'merge', 'decide', 'resume'];
const READ_TOOLS = ['Read', 'NotebookRead', 'read_file', 'view_file'];
const TEXT_FILTERS = ['head', 'tail', 'jq', 'grep', 'rg', 'wc', 'cut', 'sort', 'uniq', 'awk', 'sed'];
const SHELL_READ_COMMANDS = ['cat', 'less', 'more', 'find', 'fd', 'ls', 'tree', 'bat'];
const GIT_READ_COMMANDS = ['status', 'show', 'log', 'diff', 'blame', 'grep', 'ls-files'];
const LIST_OPERATORS = ['&&', '||', ';', ';;', '&', '\n'];

function readOnlyFilter([command, ...args]) {
  const name = path.basename(command);
  if (!TEXT_FILTERS.includes(name)) return false;
  // uniq's second operand is an output file. Keep only its stdout form.
  if (name === 'uniq') return args.every(arg => ['-c', '-d', '-u', '-i'].includes(arg));
  if (name === 'sort') return !args.some(arg =>
    arg.startsWith('--')
      ? arg !== '--' && ['--output', '--compress-program', '--temporary-directory'].some(option => option.startsWith(arg))
      : arg.startsWith('-') && (arg.includes('o') || arg.includes('T'))
  );
  if (name === 'rg') return !args.some(arg => arg.startsWith('--pre'));
  if (name === 'awk') {
    // Inline programs only. File redirects, pipes and system() can have side effects.
    const offset = args[0] === '-F' ? 2 : args[0]?.startsWith('-F') ? 1 : 0;
    const [program, ...files] = args.slice(offset);
    return Boolean(program && !program.startsWith('-') &&
      !['>', '|', 'system', '@', '\\\n'].some(part => program.includes(part)) &&
      files.every(file => file === '-' || !file.startsWith('-')));
  }
  if (name === 'sed') {
    // Recognize single inline print/delete/substitute scripts. A script file, unknown flag
    // or a second command may perform writes even without an in-place option.
    const operands = args.filter(arg => !['-n', '-E', '-r'].includes(arg));
    if (operands[0] === '-e') operands.shift();
    const [script, ...files] = operands;
    if (!script || script.startsWith('-') || script.includes('\n') ||
      files.some(arg => arg.startsWith('-') && arg !== '-')) return false;
    const parts = script.split('/');
    if (parts.slice(0, -1).some(part => part.endsWith('\\'))) return false;
    if (parts.length === 4 && parts[0] === 's') return [...parts[3]].every(flag => 'gipI'.includes(flag));
    if (parts.length === 3 && parts[0] === '') return ['p', 'd'].includes(parts[2]);
    return ['p', 'd'].includes(script.at(-1)) &&
      [...script.slice(0, -1)].every(char => '0123456789,$'.includes(char));
  }
  return true;
}

function shellRead(argv) {
  const [command, ...args] = argv;
  const name = path.basename(command);
  if (name === 'git') {
    let i = 0;
    while (args[i]?.startsWith('-')) {
      const option = args[i++];
      if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(option))
        i++;
    }
    return GIT_READ_COMMANDS.includes(args[i]) && !args.slice(i + 1).includes('--output');
  }
  if (name === 'find') return !args.some(arg => /^-(?:delete|fprint|fprint0|fprintf|fls)$/.test(arg));
  if (name === 'fd') return !args.some(arg => /^(-[xX]|--exec)/.test(arg));
  if (name === 'tree') return !args.some(arg => /^(-o|--output)/.test(arg));
  if (name === 'uniq') return args.filter(arg => arg === '-' || !arg.startsWith('-')).length < 2;
  return SHELL_READ_COMMANDS.includes(name) || readOnlyFilter(argv);
}

function commanderGate(payload, client, env, text) {
  if (env.SUPERAGENT_ALLOW_COMMANDER_WRITE === '1') return null;
  const name = String(payload.tool_name || '');
  const input = payload.tool_input;
  const read = READ_TOOLS.includes(name);
  const shell = SHELL_TOOLS.includes(name) || (client === 'agy' && name === 'run_command');
  const edit =
    client === 'agy' ? AGY_WRITES.has(name) || AGY_EDITS.has(name) : microEdit.isEdit(client, name);
  const agent = client === 'claude' && ['Agent', 'Task'].includes(name);
  const investigate =
    read ||
    ['Grep', 'Glob', 'LS', 'LSP', 'list_dir', 'find_by_name', 'grep_search'].includes(name) ||
    name.startsWith('mcp__codegraph__') || name.startsWith('mcp__serena__');
  if (!shell && !investigate && !edit && !agent) return null;
  try {
    const gate = policy.commander_gate;
    microEdit.validateCommanderGate(gate);
    const block = gate.mode === 'block';
    if (agent) return block ? deny(`G-1 请用 ${DISPATCH_HELP} 把排查交给 Codex 将军。`) : null;
    const home = env.HOME || require('node:os').homedir();
    if (read) {
      const file =
        input.file_path ?? input.notebook_path ?? input.path ?? input[redline.AGY_PATH_FIELDS.get(name)];
      if (typeof file === 'string' && file.trim()) {
        const target = resolvePath(path.resolve(payload.cwd, redline.agyPath(redline.expand(file, env))));
        const memory = path.relative(resolvePath(path.join(home, '.claude/projects')), target).split(path.sep);
        if (
          [saHome(env), path.join(home, '.ai-agent-shared')].some(root => within(target, resolvePath(root))) ||
          (memory[0] && memory[0] !== '..' && memory[1] === 'memory')
        ) return null;
      }
    }
    if (shell && text === undefined) throw new Error('缺少 shell 命令');
    const commandLine = shell && text.startsWith(REDACT_PREFIX) ? text.slice(REDACT_PREFIX.length) : text;
    const parsed = shell ? parse(commandLine) : null;
    const resetsBudget = ([command, verb, action]) =>
      path.basename(command) === 'superagent' &&
      (RESET_COMMANDS.includes(verb) || (verb === 'job' && action === 'exec'));
    const exemptCommand = ([command]) =>
      ['superagent', 'date', 'orca'].includes(path.basename(command)) ||
      [path.join(home, '.wetamp/bin/tasks.sh'), path.join(home, '.config/wetamp-bot/bot-api.sh')]
        .includes(redline.expand(command, env));
    const [first, ...filters] = parsed?.argvs ?? [];
    let exempt = false;
    let reset = false;
    if (first && !parsed.writes.length && exemptCommand(first)) {
      const words = tokens(commandLine);
      const isPipe = word => word.operator && (word.value === '|' || word.value === '|&');
      const firstPipe = words.findIndex(isPipe);
      if (firstPipe !== -1) {
        exempt = words.filter(isPipe).length === filters.length &&
          !words.some(word => word.operator && LIST_OPERATORS.includes(word.value)) &&
          !words.slice(firstPipe + 1).some(word => word.dynamic) && filters.every(readOnlyFilter);
        reset = exempt && resetsBudget(first);
      } else {
        exempt = filters.every(exemptCommand);
        reset = exempt && parsed.argvs.some(resetsBudget);
      }
    }
    if (exempt && !reset) return null;
    const write = edit || (parsed && !exempt) ? commanderWrite(payload, client, env, parsed, block) : null;
    if (write) return write;
    const shellInvestigation = parsed && !parsed.writes.length &&
      parsed.argvs.some(shellRead) &&
      parsed.argvs.every(argv => argv[0] === 'cd' || exemptCommand(argv) || shellRead(argv));
    if (!reset && !investigate && !shellInvestigation) return null;
    const file = stateFile(payload, env);
    if (!file) throw new Error('缺少会话身份');
    return withState(file, state =>
      once(state, 'investigate', payload, () => {
        if (exempt && reset) {
          state.investigate_calls = 0;
          return null;
        }
        const calls = state.investigate_calls === undefined ? 0 : state.investigate_calls;
        if (!Number.isSafeInteger(calls) || calls < 0) throw new Error('排查计量状态损坏');
        const message =
          `排查预算已用完（${gate.investigate_calls} 次）。请在后台用 ${DISPATCH_HELP} 把排查交给将军，派出后预算自动恢复。测试、构建、部署与线上核验等执行命令不计入预算。`;
        if (calls >= gate.investigate_calls && block) return deny(`G-1 ${message}`);
        state.investigate_calls = calls + Number(calls <= gate.investigate_calls);
        return calls === gate.investigate_calls ? { systemMessage: `SUPERAGENT advisory G-1: ${message}` } : null;
      })
    );
  } catch (error) {
    return { systemMessage: `SUPERAGENT advisory G-1: 无法计量本次调用（${error.message}），已放行。` };
  }
}

function decide(payload, client, env = process.env) {
  const event = payload.hook_event_name;
  const name = String(payload.tool_name || '');
  const input =
    payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const cwd =
    typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd) ? payload.cwd : process.cwd();
  const derived = derivedBy(payload, client, env);
  if (event !== 'PreToolUse') {
    if (event === 'UserPromptSubmit') {
      if (!firewallInstalled(env)) return null;
      if (safePrompt(String(payload.prompt || ''), env)) return null;
      return {
        decision: 'block',
        reason: PROMPT_SECRET_REASON,
        ...(client === 'claude'
          ? { hookSpecificOutput: { hookEventName: event, suppressOriginalPrompt: true } }
          : {}),
      };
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
    if (derived) return null;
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
  const red = redline.reason({
    client,
    name,
    input,
    cwd,
    root: gitRoot(cwd),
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
        ...(client === 'claude' ? {} : { permissionDecision: 'allow' }),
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
  if (derived) return withRewrite(advisory);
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
  const gate = commanderGate({ ...payload, cwd, tool_name: name, tool_input: input }, client, env, text);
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
function agyEdit(payload) {
  const { tool_name: name, tool_input: input } = payload;
  const file_path = redline.agyPath(input.TargetFile || input.Path);
  const edit = change => ({
    old_string: change.TargetContent, new_string: change.ReplacementContent,
    replace_all: change.AllowMultiple,
  });
  if (AGY_WRITES.has(name))
    return { ...payload, tool_name: 'Write', tool_input: { file_path, content: input.CodeContent ?? input.Content } };
  const edits = name === 'multi_replace_file_content' ? input.ReplacementChunks.map(edit) : [edit(input)];
  return { ...payload, tool_name: 'MultiEdit', tool_input: { file_path, edits } };
}
async function decideAgy(payload, env, latestInput) {
  const acp = isAcpToolUse(payload);
  // ACP PreInvocation has no toolCall and does not supply lastUserInput for secret scanning.
  if (payload?.hookEventName === 'PreInvocation') {
    if (!firewallInstalled(env) || safePrompt(String(payload.lastUserInput || ''), env)) return {};
    return {
      terminationBehavior: 'terminate',
      injectSteps: [{ errorMessage: { userMessage: PROMPT_SECRET_REASON } }],
    };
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
  if (!firewallActive) return { decision: 'allow' };
  if (acp && shell !== undefined && !shell.startsWith(REDACT_PREFIX))
    return {
      decision: 'deny',
      reason: redline.message('执行终端命令', 'ACP 无法改写命令以遮蔽输出', `在命令开头加上 ${REDACT_PREFIX} 后重试`),
    };
  if (shell && !shell.startsWith(REDACT_PREFIX))
    return { decision: 'allow', overwrite: { CommandLine: `${REDACT_PREFIX} ${shell}` } };
  const alternative = '改用终端命令，输出会经过秘密遮蔽';
  const builtin = AGY_BUILTINS.has(name) || (acp && redline.AGY_ACP_PATH_FIELDS.has(name));
  if ((name === 'grep_search' || !builtin) && derived)
    return { decision: 'deny', reason: redline.message('执行工具', '无法预扫或遮蔽工具输出', alternative) };
  if (name === 'read_file' || name === 'view_file') {
    const why = agyReadReason(args?.[redline.AGY_PATH_FIELDS.get(name)], cwd, env);
    if (why) return { decision: 'deny', reason: redline.message('读取文件', why, alternative) };
  }
  return { decision: 'allow' };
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
  const cwd = name === 'run_command' ? agyWorkdir(payload.cwd, input) : payload.cwd;
  const gate = commanderGate({ ...payload, cwd }, 'agy', env, shell);
  const reason = gate?.hookSpecificOutput?.permissionDecisionReason;
  if (reason) return { decision: 'deny', reason };
  if (gate?.notified) return agyNotice(gate.systemMessage);
  if (gate?.systemMessage) process.stderr.write(gate.systemMessage + '\n');
  return null;
}

if (require.main === module)
  (async () => {
    const client = process.argv[2];
    let payload;
    try {
      if (!['claude', 'codex', 'agy'].includes(client)) throw new Error('usage: guard.cjs claude|codex|agy');
      payload = JSON.parse(fs.readFileSync(0, 'utf8'));
      if (client === 'agy') {
        const env = process.env, acpTool = isAcpToolUse(payload), acpStop = isAcpStop(payload);
        const neon = {
          session_id: payload?.conversationId,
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
module.exports = { decide, derivedBy, sessionRole, isChild };

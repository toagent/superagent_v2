'use strict';
const { basename, join } = require('node:path');
const { SHELLS, unwrap } = require('./shell.cjs');

const FILE_READ_TOOLS = ['Read', 'NotebookRead', 'read_file', 'view_file'];
const READ_TOOLS = [
  ...FILE_READ_TOOLS,
  'Grep', 'Glob', 'LS', 'LSP', 'list_dir', 'find_by_name', 'grep_search',
  'mcp__codegraph__*', 'mcp__serena__*',
];
const NEUTRAL = new Set(['cd', 'pwd', 'echo', 'true', 'false', 'which', 'date', 'printf', 'test', '[']);
const RESET = new Set(['run', 'quick', 'wait', 'land', 'merge', 'decide', 'resume']);
const AGY_READ_TOOLS = new Set(['search_web', 'read_url_content']);
const AGY_MCP_READS = new Map([
  ['ai-search', new Set(['search', 'read', 'sources'])],
  ['codegraph', new Set(['codegraph_explore', 'codegraph_search', 'codegraph_context',
    'codegraph_node', 'codegraph_callers', 'codegraph_callees', 'codegraph_impact',
    'codegraph_files', 'codegraph_status', 'codegraph_trace'])],
]);
const GIT_READ = new Set(['status', 'show', 'log', 'diff', 'blame', 'grep', 'ls-files']);

function gitReadLabel(args) {
  let i = 0;
  while (['-C', '--git-dir', '--work-tree', '--namespace'].includes(args[i])) i += 2;
  const verb = args[i];
  if (GIT_READ.has(verb) && !args.slice(i + 1).includes('--output')) return `git ${verb}`;
}

function sedReads(args) {
  const operands = args.filter(arg => arg !== '-n');
  if (operands[0] === '-e') operands.shift();
  const [script, ...files] = operands;
  return args.includes('-n') && /^([0-9]+|\$)(,([0-9]+|\$))?p$/.test(script ?? '') &&
    files.every(file => file === '-' || !file.startsWith('-'));
}

function awkReads(args) {
  // Inline programs can write via redirects, pipes and system().
  const offset = args[0] === '-F' ? 2 : args[0]?.startsWith('-F') ? 1 : 0;
  const [program, ...files] = args.slice(offset);
  return Boolean(program && !program.startsWith('-') &&
    !['>', '|', 'system', '@', '\\\n'].some(part => program.includes(part)) &&
    files.every(file => file === '-' || !file.startsWith('-')));
}

const READ = new Map([
  ...['cat', 'less', 'more', 'ls', 'bat', 'head', 'tail', 'jq', 'grep', 'wc', 'cut']
    .map(name => [name, () => true]),
  ['find', args => !args.some(arg => /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(arg))],
  ['fd', args => !args.some(arg => /^(?:-[^-]*[xX]|--exec)/.test(arg))],
  ['tree', args => !args.some(arg => /^(?:-[^-]*o|--output)/.test(arg))],
  ['rg', args => !args.some(arg => /^(?:--pre|--search-zip$|-[^-]*z)/.test(arg))],
  ['uniq', args => args.filter(arg => arg === '-' || !arg.startsWith('-')).length < 2],
  ['sort', args => !args.some(arg => arg.startsWith('--')
    ? arg !== '--' && ['--output', '--compress-program', '--temporary-directory'].some(option => option.startsWith(arg))
    : arg.startsWith('-') && (arg.includes('o') || arg.includes('T')))],
  ['awk', awkReads],
  ['sed', sedReads],
]);

const fileReadTool = name => FILE_READ_TOOLS.includes(name);
const safeLabel = (name, fallback) => /^[\w-]{1,64}$/.test(name) ? name : fallback;
function toolReadLabel(name, tools = READ_TOOLS) {
  const match = tools.find(tool => tool.endsWith('*') ? name.startsWith(tool.slice(0, -1)) : name === tool);
  return match ? safeLabel(match.replace(/\*$/, ''), '自定义读工具') : null;
}
const classifyTool = (name, tools) => toolReadLabel(name, tools) ? 'read' : null;
function agyReadLabel(name, input, tools) {
  if (name === 'call_mcp_tool') {
    const { ServerName, ToolName } = input;
    if (!AGY_MCP_READS.get(ServerName)?.has(ToolName)) return null;
    const canonical = `mcp__${ServerName}__${ToolName}`;
    return tools ? toolReadLabel(canonical, tools) : canonical;
  }
  if (tools === undefined && AGY_READ_TOOLS.has(name)) return name;
  return toolReadLabel(name, tools);
}

function classifySegment(words, ctx) {
  const { argv, lines } = unwrap(words);
  const [command, ...args] = argv;
  if (!command) return lines.length ? { kind: 'neutral' } : { kind: 'exec' };
  let rule;
  for (const candidate of ctx.rules ?? [])
    if ((!rule || candidate.prefix.length > rule.prefix.length) &&
      candidate.prefix.every((value, index) => value === argv[index])) rule = candidate;
  if (rule) return {
    kind: rule.class,
    label: rule.class === 'read' ? safeLabel(rule.prefix[0], '自定义只读命令') : undefined,
  };

  const name = basename(command);
  // parse() already emitted the command bodies for shell -c and eval.
  const inlineShell = SHELLS.has(name) && args.some((arg, index) =>
    /^-[a-z]*c[a-z]*$/.test(arg) && index + 1 < args.length &&
    args.slice(0, index).every(option => /^-[a-z]+$/.test(option)));
  if (NEUTRAL.has(name) || (name === 'eval' && args.length) || inlineShell)
    return { kind: 'neutral' };
  if (name === 'superagent') {
    if (RESET.has(args[0]) || (args[0] === 'job' && args[1] === 'exec'))
      return { kind: ctx.resetOnPreToolUse === false ? 'exec' : 'reset' };
    return { kind: 'exempt' };
  }
  const expanded = ctx.home
    ? command.replace(/^~(?=\/|$)|\$\{HOME\}|\$HOME\b/g, () => ctx.home)
    : command;
  if (name === 'orca' || (ctx.home && [
    join(ctx.home, '.wetamp/bin/tasks.sh'), join(ctx.home, '.config/wetamp-bot/bot-api.sh'),
  ].includes(expanded))) return { kind: 'exempt' };

  const label = name === 'git' ? gitReadLabel(args) : READ.get(name)?.(args) ? name : undefined;
  // G-1 only budgets known investigations. Unknown commands are executions for accounting.
  return label ? { kind: 'read', label } : { kind: 'exec' };
}

function stdinFormatter(argv) {
  const [program, ...args] = unwrap(argv).argv;
  const name = basename(program);
  if (name === 'head' || name === 'tail') {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (['-n', '-c', '--lines', '--bytes'].includes(arg)) {
        if (!/^[+-]?\d+$/.test(args[++i] ?? '')) return false;
      } else if (arg !== '-' && !/^-(?:[nc][+-]?)?\d+$/.test(arg)) return false;
    }
    return true;
  }
  if (name === 'jq') {
    const operands = args.filter(arg => !/^-(?:[Mcren]+|-(?:compact-output|raw-output|monochrome-output|exit-status))$/.test(arg));
    return operands.length === 1 && !operands[0].startsWith('-') &&
      !/\b(?:import|include|module)\b/.test(operands[0]);
  }
  if (name === 'grep') {
    const operands = args.filter(arg => !/^-[EinFivqcswox]+$/.test(arg));
    return operands.length === 1 && !operands[0].startsWith('-');
  }
  return false;
}

function classifyAgyShell(parsed, ctx) {
  let engine = false;
  let exec = false;
  const formatSources = new Set();
  const gitLabels = [];
  let label;
  for (const segment of parsed.segments) {
    const { kind, label: read } = classifySegment(segment.argv, ctx);
    const [command = ''] = unwrap(segment.argv).argv;
    const name = basename(command);
    // Only members of the same pipeline inherit its source's accounting.
    const formatted = kind === 'read' && !parsed.reads.length &&
      formatSources.has(segment.pipeFrom) && stdinFormatter(segment.argv);
    if (formatted) {
      formatSources.add(segment);
      continue;
    }
    if (name === 'superagent') {
      engine = true;
      if (kind === 'exec' || kind === 'exempt') {
        formatSources.add(segment);
        continue;
      }
    }
    if (kind === 'exec') exec = true;
    if (kind === 'read') {
      if (name === 'git') gitLabels.push(read);
      label ??= read;
    }
  }
  if (gitLabels.length && engine) return { kind: 'read', label: gitLabels[0], labels: gitLabels };
  if (exec) return { kind: 'exec' };
  return label ? { kind: 'read', label } : { kind: 'exempt' };
}

function classifyShellCall(parsed, ctx = {}) {
  if (parsed.writes.length || !parsed.argvs.length) return { kind: 'exec' };
  if (ctx.agy && parsed.segments) return classifyAgyShell(parsed, ctx);
  let reset = false;
  let label;
  for (const argv of parsed.argvs) {
    const segment = classifySegment(argv, ctx);
    if (segment.kind === 'exec') return segment;
    if (segment.kind === 'reset') reset = true;
    if (segment.kind === 'read') label ??= segment.label;
  }
  if (reset) return { kind: 'reset' };
  return label ? { kind: 'read', label } : { kind: 'exempt' };
}
const classifyShell = (parsed, ctx) => classifyShellCall(parsed, ctx).kind;

module.exports = { classifyShell, classifyTool, classifyShellCall, toolReadLabel, fileReadTool, agyReadLabel };

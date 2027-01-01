'use strict';
const { basename, join } = require('node:path');
const { SHELLS, unwrap } = require('./shell.cjs');

const FILE_READ_TOOLS = ['Read', 'NotebookRead', 'read_file', 'hashline_read', 'view_file', 'list_dir'];
const READ_TOOLS = [
  ...FILE_READ_TOOLS,
  'Grep', 'Glob', 'grep', 'hashline_grep', 'LS', 'LSP', 'find_by_name', 'grep_search',
  'mcp__cgm-code__*', 'mcp__serena__*',
];
const NEUTRAL = new Set(['cd', 'pwd', 'echo', 'true', 'false', 'which', 'date', 'printf', 'test', '[']);
const RECOVERY = new Set(['run', 'quick', 'wait', 'inbox', 'ask', 'retro', 'land', 'decide', 'handoff', 'broadcast']);
const INLINE_FLAGS = new Map([
  ['node', /^(?:-[ep]|-pe|--eval|--print)$/],
  ['bun', /^(?:-[ep]|-pe|--eval|--print)$/],
  ['python', /^-c/],
  ['python3', /^-c/],
  ['perl', /^-[a-z]*[eE]/],
  ['ruby', /^-e/],
]);

function inlineProgram(name, args) {
  const flag = INLINE_FLAGS.get(name);
  if (!flag) return;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--' || !arg.startsWith('-') || arg === '-') break;
    if (flag.test(arg)) return args[i + 1] ?? '';
    if (['-r', '--require', '--import', '--input-type', '--conditions', '--loader', '-W', '-X'].includes(arg)) i++;
  }
}

function networkProbe(name, source) {
  // A probe is execution for budget denial, but its inline program still spends a read.
  return ['node', 'bun'].includes(name)
    ? /\b(?:fetch|request)\s*\(/.test(source) && /['"]HEAD['"]/.test(source)
    : ['python', 'python3'].includes(name) && /\bsubprocess\./.test(source) &&
      /['"](?:[^'"]*\/)?curl['"]/.test(source);
}
const AGY_READ_TOOLS = new Set(['search_web', 'read_url_content']);
const AGY_MCP_READS = new Map([
  ['ai-search', new Set(['search', 'read', 'sources'])],
  ['cgm-code', new Set(['search_code', 'query_repository', 'list_repositories', 'search_repositories'])],
]);
const GIT_READ = new Set(['status', 'show', 'log', 'diff', 'blame', 'grep', 'ls-files']);
const MCP_CODE_READ = new Set(['search', 'info', 'repos', 'status', 'verify']);
const MCP_CODE_VALUE_OPTIONS = new Set([
  '--url', '--repo', '--branch', '--max-files', '--status', '--clients', '--auth-mode', '--backup',
]);
const REDACT_SCRIPT = /(?:^|\/)sa-redact\.sh$/;

function gitReadLabel(args) {
  let i = 0;
  while (['-C', '--git-dir', '--work-tree', '--namespace'].includes(args[i])) i += 2;
  const verb = args[i];
  if (GIT_READ.has(verb) && !args.slice(i + 1).includes('--output')) return `git ${verb}`;
}

function mcpCodeSubcommand(args) {
  let optionsEnded = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!optionsEnded && arg === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && MCP_CODE_VALUE_OPTIONS.has(arg.toLowerCase())) {
      i++;
      continue;
    }
    if (optionsEnded || !arg.startsWith('-')) return arg;
  }
}

function mcpCodeReadLabel(args) {
  const verb = mcpCodeSubcommand(args);
  return MCP_CODE_READ.has(verb) ? `mcp-code ${verb}` : undefined;
}

function isRedactSource(segment, next) {
  if (!segment || segment.pipeFrom || next?.pipeFrom === segment) return false;
  const { argv, lines, writes } = unwrap(segment.argv);
  return (
    !lines.length &&
    !writes.length &&
    argv.length === 2 &&
    (argv[0] === '.' || argv[0] === 'source') &&
    REDACT_SCRIPT.test(argv[1])
  );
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
  if (name === 'superagent')
    return { kind: 'exempt', recovery: RECOVERY.has(args[0]) || (args[0] === 'job' && args[1] === 'exec') };
  const source = inlineProgram(name, args);
  if (source !== undefined)
    return { kind: networkProbe(name, source) ? 'exec' : 'read', label: name };
  const expanded = ctx.home
    ? command.replace(/^~(?=\/|$)|\$\{HOME\}|\$HOME\b/g, () => ctx.home)
    : command;
  if (name === 'orca' || (ctx.home && [
    join(ctx.home, '.wetamp/bin/tasks.sh'), join(ctx.home, '.config/wetamp-bot/bot-api.sh'),
  ].includes(expanded))) return { kind: 'exempt' };

  const label =
    name === 'git'
      ? gitReadLabel(args)
      : name === 'mcp-code'
        ? mcpCodeReadLabel(args)
        : READ.get(name)?.(args)
          ? name
          : undefined;
  // G-1 only budgets known investigations. Unknown commands are executions for accounting.
  return label ? { kind: 'read', label, recovery: name === 'git' } : { kind: 'exec' };
}

function stdinFormatter(argv) {
  const [program, ...args] = unwrap(argv).argv;
  const name = basename(program ?? '');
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

function classifyShellCall(parsed, ctx = {}) {
  let exec = parsed.writes.length > 0 || !parsed.segments.length;
  let exempt = false;
  let recovery = !exec && !parsed.reads.length;
  const pipeline = new Map();
  const labels = [];
  let seenAction = false;
  for (let i = 0; i < parsed.segments.length; i++) {
    const segment = parsed.segments[i];
    if (!seenAction && i + 1 < parsed.segments.length && isRedactSource(segment, parsed.segments[i + 1]))
      continue;
    const classified = classifySegment(segment.argv, ctx);
    if (classified.kind !== 'neutral') seenAction = true;
    const source = pipeline.get(segment.pipeFrom);
    if (classified.kind === 'read' && source && !parsed.reads.length && stdinFormatter(segment.argv)) {
      pipeline.set(segment, source);
      recovery &&= source.recovery === true;
      continue;
    }
    pipeline.set(segment, classified);
    if (classified.kind === 'exec') exec = true;
    if (classified.kind === 'exempt') exempt = true;
    if (classified.label) labels.push(classified.label);
    if (classified.kind !== 'neutral') recovery &&= classified.recovery === true;
  }
  return {
    kind: exec ? 'exec' : exempt ? 'exempt' : labels.length ? 'read' : 'exempt',
    labels,
    recovery: recovery && (exempt || labels.length > 0),
  };
}
const classifyShell = (parsed, ctx) => classifyShellCall(parsed, ctx).kind;

module.exports = {
  classifyShell,
  classifyTool,
  classifyShellCall,
  toolReadLabel,
  fileReadTool,
  agyReadLabel,
  MCP_CODE_READ,
  mcpCodeSubcommand,
  isRedactSource,
};

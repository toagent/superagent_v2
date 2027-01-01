'use strict';
// Default allow. Only privacy and irreversible destruction establish a denial.
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const microEdit = require('./micro-edit.cjs');
const { fileURLToPath } = require('node:url');

// child is parent itself or below it.
const within = (child, parent) => {
  const r = path.relative(parent, child);
  return r !== '..' && !r.startsWith('../') && !path.isAbsolute(r);
};
function resolvePath(file) {
  let cursor = file;
  const tail = [];
  while (!fs.existsSync(cursor)) {
    tail.unshift(path.basename(cursor));
    const parent = path.dirname(cursor);
    if (parent === cursor) return file;
    cursor = parent;
  }
  return path.join(fs.realpathSync(cursor), ...tail);
}
const homeOf = env => env.HOME || os.homedir();
const saHome = env => env.SUPERAGENT_HOME || path.join(homeOf(env), '.superagent');
const NON_FILESYSTEM_TOOLS = new Set([
  'AskUserQuestion',
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'ExitPlanMode',
  'EnterPlanMode',
  'ToolSearch',
]);
const AGY_PATH_FIELDS = new Map([
  ['read_file', 'Path'],
  ['write_file', 'Path'],
  ['edit_file', 'Path'],
  ['view_file', 'AbsolutePath'],
  ['write_to_file', 'TargetFile'],
  ['replace_file_content', 'TargetFile'],
  ['multi_replace_file_content', 'TargetFile'],
  ['list_dir', 'DirectoryPath'],
  ['find_by_name', 'SearchDirectory'],
  ['grep_search', 'SearchPath'],
]);
const AGY_ACP_PATH_FIELDS = new Map([
  ['create_file', 'TargetFile'],
  ['edit_file', 'TargetFile'],
]);
const agyPath = value => typeof value === 'string' && /^file:/i.test(value)
  ? fileURLToPath(value)
  : value;
const expand = (word, env) =>
  word.replace(/^~(?=\/|$)/, homeOf(env)).replace(/\$\{HOME\}|\$HOME\b/g, homeOf(env));

const SSH_PUBLIC = ['known_hosts', 'known_hosts.old', 'config'];
const SECRET_PATHS = require('./secret-paths.json');
const SECRET_FILES = [...SECRET_PATHS.os, ...SECRET_PATHS.hook, ...SECRET_PATHS.client_auth]
  .filter(file => file !== '.ssh')
  .map(file => file.split('/'));
const BROWSER = [
  ['Library', 'Application Support', 'Google', 'Chrome'],
  ['Library', 'Application Support', 'Chromium'],
  ['Library', 'Application Support', 'Arc'],
  ['Library', 'Application Support', 'Microsoft Edge'],
  ['Library', 'Application Support', 'Firefox'],
  ['Library', 'Safari'],
  ['Library', 'Containers', 'com.apple.Safari'],
  ['Library', 'Cookies'],
];
// 绝对路径命中的红线类别，未命中为 null。APFS 默认大小写不敏感，按小写比较。
function secretKind(abs, env) {
  const p = path.normalize(abs).toLowerCase(),
    home = path.normalize(homeOf(env)).toLowerCase();
  const under = segs => {
    const root = path.join(home, ...segs).toLowerCase();
    return p === root || p.startsWith(root + '/');
  };
  const segments = p.split('/');
  const privateDir = segments.indexOf('_private');
  // uv 缓存之外，豁免要求所有包目录段均位于首个 _private 之前。
  const lastPackage = Math.max(
    segments.lastIndexOf('node_modules'),
    segments.lastIndexOf('site-packages')
  );
  if (
    privateDir !== -1 &&
    (lastPackage === -1 || lastPackage > privateDir) &&
    !under(['.cache', 'uv'])
  )
    return '_private';
  if (under(['.ssh']) && p !== path.join(home, '.ssh')) {
    const base = path.basename(p);
    if (!base.endsWith('.pub') && !SSH_PUBLIC.includes(base)) return 'ssh 私钥';
  }
  const cloudflared = path.join(home, '.cloudflared');
  if (
    p.startsWith(cloudflared + '/') &&
    !['config.yml', 'config.yaml'].includes(path.relative(cloudflared, p))
  )
    return '凭据文件';
  if (under(['Library', 'Keychains'])) return '钥匙串';
  if (
    SECRET_FILES.some(segs =>
      segs.some(seg => seg.includes('*'))
        ? new RegExp(
            `^${path
              .join(home, ...segs)
              .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
              .replaceAll('*', '[^/]*')}(?:/|$)`,
            'i'
          ).test(p)
        : under(segs)
    )
  )
    return '凭据文件';
  if (under(['Library', 'Mobile Documents'])) return 'iCloud';
  const cloud = path.join(home, 'library', 'cloudstorage') + '/';
  if (p.startsWith(cloud) && p.slice(cloud.length).split('/')[0].startsWith('icloud'))
    return 'iCloud';
  if (BROWSER.some(under)) return '浏览器资料';
  return null;
}
function pathKind(file, base, env, literal = false) {
  const abs = path.resolve(base, literal ? file : expand(file, env));
  return (
    secretKind(abs, env) ?? secretKind(resolvePath(abs), { ...env, HOME: resolvePath(homeOf(env)) })
  );
}
// 一个 shell 词里可能指向受保护路径的部分：整词（含 `--opt=` 后的值）与词内嵌的 ~/$HOME/绝对路径。
// 不含 / 的相对词只在文件存在时才算路径（`grep _private src` 里的 _private 是模式）。
function wordKind(word, dir, env) {
  const parts = [
    word,
    word.slice(word.indexOf('=') + 1),
    ...(word.match(/(?:~|\$\{?HOME\}?|\/)[^\s'"`;|&<>()=,]*/g) ?? []),
  ];
  for (const part of parts) {
    if (!part || part.startsWith('-')) continue;
    const literal = /^(?:~|\$\{?HOME\}?|\/)/.test(part) || part.includes('/');
    if (!literal && !fs.existsSync(path.resolve(dir, part))) continue;
    const kind = pathKind(part, dir, env);
    if (kind) return kind;
  }
  return null;
}

// One reminder exit: call sites supply actions, categories and file targets, never command contents.
const message = (action, consequence, alternative = '需要主控执行', target) => {
  let label = target?.kind || '';
  if (target?.url) {
    try {
      label = new URL(target.url).hostname;
    } catch {
      label = '外部服务';
    }
  }
  return `已拦截：${action}${label ? `（${label}）` : ''}。原因：${consequence}。可以：${alternative}。`;
};
function checkoutOf(file) {
  let dir = file;
  while (path.dirname(dir) !== dir) {
    if (fs.existsSync(path.join(dir, '.git'))) return resolvePath(dir);
    dir = path.dirname(dir);
  }
  return null;
}
// Privacy applies to every tool's arguments, including bare MCP names.
function strings(value) {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
}
const MCP_CODE_WRITE_SUBCOMMANDS = new Set(['install', 'uninstall', 'rollback']);
const MCP_CODE_VALUE_OPTIONS = new Set([
  '--url', '--repo', '--branch', '--max-files', '--status', '--clients', '--auth-mode', '--backup',
]);
const MCP_CODE_SECRET_OPTION =
  /^--(?:(?:api|access|auth|bearer|cgm)[-_]?)?(?:tokens?|keys?|secrets?|passwords?|credentials?)(?:=|$)/i;
function mcpCodeReason(argv, onCategory) {
  let subcommand = null;
  let optionsEnded = false;
  const args = argv.slice(1);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== 'string') continue;
    if (!optionsEnded && arg === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && MCP_CODE_SECRET_OPTION.test(arg)) {
      onCategory('privacy');
      return message(
        '向 mcp-code 命令行传递凭据参数',
        '命令行凭据会进入进程列表与会话上下文',
        '省略凭据参数，让 mcp-code 自动读取本机已配置的环境变量或凭据文件'
      );
    }
    if (!optionsEnded && MCP_CODE_VALUE_OPTIONS.has(arg.toLowerCase())) {
      if (i + 1 < args.length && !MCP_CODE_SECRET_OPTION.test(String(args[i + 1]))) i++;
      continue;
    }
    if (!subcommand && (optionsEnded || !arg.startsWith('-'))) subcommand = arg;
  }
  if (MCP_CODE_WRITE_SUBCOMMANDS.has(subcommand)) {
    onCategory('authorization');
    return message(
      `执行 mcp-code ${subcommand}`,
      '该子命令会改写客户端 MCP 配置、凭据或技能快照',
      '由用户在普通终端执行；AI 会话仅允许 mcp-code search/info/repos/status/verify'
    );
  }
  return null;
}
function deletionReason(argv, dir, root, env) {
  if (path.basename(argv[0] || '') !== 'rm') return null;
  let recursive = false,
    force = false,
    positional = false;
  const targets = [];
  for (const arg of argv.slice(1)) {
    if (!positional && arg === '--') {
      positional = true;
      continue;
    }
    if (!positional && arg.startsWith('-')) {
      recursive ||=
        (arg.startsWith('--') && arg.length > 2 && 'recursive'.startsWith(arg.slice(2))) ||
        /^-[^-]*[rR]/.test(arg);
      force ||=
        (arg.startsWith('--') && arg.length > 2 && 'force'.startsWith(arg.slice(2))) ||
        /^-[^-]*f/.test(arg);
    } else targets.push(arg);
  }
  if (!recursive || !force) return null;
  const roots = [
    '/',
    homeOf(env),
    saHome(env),
    path.join(saHome(env), 'gen'),
    root,
    checkoutOf(dir),
  ]
    .filter(Boolean)
    .map(resolvePath);
  for (const target of targets) {
    const expanded = expand(target, env).replace(
      /\$\{SUPERAGENT_HOME\}|\$SUPERAGENT_HOME\b/g,
      value => env.SUPERAGENT_HOME || value
    );
    // Unknown targets do not establish a protected directory.
    if (/[$`*?\[\]{}]|__sa_/.test(expanded)) continue;
    const lexical = path.resolve(dir, expanded),
      resolved = resolvePath(lexical);
    if (roots.some(root => within(root, lexical) || within(root, resolved)))
      return message(
        '删除目录',
        '它是或包含家目录、引擎根、gen、仓库根或 /',
        '只删除明确的产物文件',
        { kind: '受保护目录' }
      );
  }
  return null;
}
function reason({
  client,
  name,
  input = {},
  resolvedPath,
  cwd,
  root,
  shell,
  env = process.env,
  onAdvisory = () => {},
  onCategory = () => {},
}) {
  const failed = () =>
    message('工具调用', 'redline_internal_error：无法完成隐私路径检查', '修复检查器后重试');
  const jailDenied = () => {
    onCategory('privacy');
    return message(
      '读写隐私文件',
      'ai-jail 禁止访问该路径',
      '不要访问该路径，也不要修改 jail 或检查器'
    );
  };
  const privacy = (values, dir, context) => {
    try {
      for (const value of values) {
        const kind = wordKind(value, dir, context);
        if (kind) {
          onCategory('privacy');
          return message(
            '读写隐私文件',
            '会让凭据或隐私内容进入模型上下文',
            '使用不含凭据或隐私的文件',
            { kind }
          );
        }
      }
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'EPERM') return jailDenied();
      throw error;
    }
    return null;
  };
  try {
    // Shell strings are interpreted by the parser; quoted prose is not executed.
    if (shell === undefined) {
      const field = client === 'agy' ? (name === 'create_file' ? 'Path' : AGY_PATH_FIELDS.get(name)) : undefined;
      const acpField = client === 'agy' ? AGY_ACP_PATH_FIELDS.get(name) : undefined;
      const paths = client === 'agy'
        ? [field, acpField].filter(Boolean).flatMap(key => strings(input[key])).filter(value => value.trim())
        : client === 'codex' && microEdit.isEdit(client, name)
          ? microEdit.patchEdits(input).map(edit => edit.file)
          : microEdit.isEdit(client, name) ||
            ['Read', 'NotebookRead', 'read_file', 'hashline_read', 'Grep', 'Glob', 'grep',
              'hashline_grep', 'LS', 'list_dir', 'view_image'].includes(name)
            ? [input.file_path, input.notebook_path, input.path, input.file, input.target_file,
                input.target_notebook, input.directory, input.target_directory, resolvedPath]
            : null;
      if (paths)
        for (const file of new Set(paths.filter(value => typeof value === 'string' && value.trim()))) {
          let target = file;
          if (client === 'agy') {
            try {
              target = agyPath(file);
            } catch {
              return message('读写文件', '无法识别文件 URI', '使用有效的文件系统路径');
            }
          }
          const kind = pathKind(target, cwd, env, target !== file);
          if (kind) {
            onCategory('privacy');
            return message(
              '读写隐私文件',
              '会让凭据或隐私内容进入模型上下文',
              '使用不含凭据或隐私的文件',
              { kind }
            );
          }
        }
      if (client === 'agy' ? paths.length : paths || NON_FILESYSTEM_TOOLS.has(name)) return null;
      return privacy(strings(input), cwd, env);
    }
    let analysisFailed = false;
    const result = require('./shell-ast.cjs').analyze(
      shell,
      input.workdir || cwd,
      env,
      (parsed, dir) => {
        const context = { ...env, ...parsed.env };
        const secret = privacy(
          [...parsed.argvs.flat(), ...parsed.reads, ...parsed.writes],
          dir,
          context
        );
        if (secret) return secret;
        const commands = parsed.rawArgv ? [parsed.rawArgv] : parsed.argvs;
        if (
          ['claude', 'codex', 'agy', 'grok'].includes(client) &&
          commands.some(([program, ...args]) =>
            ['agy', 'anti'].includes(path.basename(program || '')) &&
            args.some(arg => arg === '--agent' || arg.startsWith('--agent='))
          )
        ) {
          onCategory('authorization');
          return message(
            '启动 agy 自定义 Agent',
            '自定义 Agent 按 4 倍额度计费',
            '去掉 --agent，角色指令放提示词、GEMINI.md/AGENTS.md 或 skills'
          );
        }
        for (const argv of commands) {
          if (path.basename(argv[0] || '') === 'mcp-code') {
            const why = mcpCodeReason(argv, onCategory);
            if (why) return why;
          }
        }
        for (const argv of parsed.argvs) {
          const command = path.basename(argv[0] || '');
          if (command === 'op') {
            onCategory('privacy');
            return message(
              '执行 1Password CLI',
              'AI 会话不得直接访问 1Password',
              '在普通终端运行 superagent secret sync'
            );
          }
          if (
            command === 'security' &&
            argv.slice(1).some(arg => /^(find-.*-password|dump-keychain|export)$/.test(arg))
          ) {
            onCategory('privacy');
            return message('通过 security 读取钥匙串', '凭据内容不能交给模型');
          }
          if (
            (command === 'gh' && argv[1] === 'auth' && argv[2] === 'token') ||
            (command === 'git' && argv[1] === 'credential' && argv[2] === 'fill') ||
            (command === 'kubectl' &&
              argv[1] === 'config' &&
              argv[2] === 'view' &&
              argv.includes('--raw')) ||
            (/^docker-credential-/.test(command) && argv[1] === 'get')
          ) {
            onCategory('privacy');
            return message('输出凭据', '凭据内容不能交给模型', '直接使用对应 CLI，不打印凭据');
          }
          if (command === 'git') {
            const why = require('./git-danger.cjs').reason(
              argv,
              dir,
              root,
              context,
              undefined,
              onCategory
            );
            if (why) return why;
          }
          const deletion = deletionReason(argv, dir, root, context);
          if (deletion) {
            onCategory('destruction');
            return deletion;
          }
        }
        return null;
      },
      word => expand(word, env),
      code => {
        if (code === 'shell_analysis_failed') analysisFailed = true;
        onAdvisory(code);
      }
    );
    return analysisFailed ? failed() : result;
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'EPERM') return jailDenied();
    return failed();
  }
}
const init = () => require('./shell-ast.cjs').init();
module.exports = {
  AGY_PATH_FIELDS,
  AGY_ACP_PATH_FIELDS,
  agyPath,
  init,
  reason,
  expand,
  resolvePath,
  within,
  secretKind,
  message,
  checkoutOf,
  saHome,
};

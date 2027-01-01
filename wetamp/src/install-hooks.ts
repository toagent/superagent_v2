// 客户端 hook 条目与 V1 残留。只动 superagent 受管条目，其他 hooks 原样保留；
// 真正写入/移动前先备份到 $SUPERAGENT_HOME/backups/；--dry-run 只打印统一 diff 或清单。
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { getArchonWorkspacesPath, isPathInside } from '@archon/paths';
import { WETAMP } from './config';
import { createRequire } from 'node:module';
const { withLock, atomicWrite } = createRequire(import.meta.url)('../hooks/hook-state.cjs') as {
  withLock: <T>(file: string, fn: () => T) => T;
  atomicWrite: (file: string, text: string) => void;
};

interface Handler {
  type?: string;
  command?: unknown;
  [k: string]: unknown;
}
interface Group {
  hooks?: Handler[];
  [k: string]: unknown;
}
type Hooks = Record<string, Group[]>;
const INSTALL_CLIENTS = ['claude', 'codex', 'agy', 'grok'] as const;
type InstallClient = (typeof INSTALL_CLIENTS)[number];
type Client = Exclude<InstallClient, 'agy'>;

// V1 的 checkout 与 release 安装都算 V1：只改写其一会让同一事件挂两份 guard
const V1_HOOKS =
  /[^\s'"]*(?:\/work\/github\/superagent|\/\.local\/share\/superagent\/releases\/[^/\s'"]+)\/hooks\//g;
const isV1 = (c: string): boolean => new RegExp(V1_HOOKS.source).test(c);
const V2_HOOKS = join(WETAMP, 'hooks') + '/';
const envOr = (key: string, fallback: string, env = process.env): string =>
  env[key] === '' ? fallback : (env[key] ?? fallback);

let accountHome: string | undefined;
function realUserHome(): string {
  // Bun also captures HOME for userInfo().homedir. Query without inherited env or .env.
  if (accountHome) return accountHome;
  const child = Bun.spawnSync(
    [process.execPath, '--no-env-file', '-e', 'process.stdout.write(require("node:os").homedir())'],
    { env: {} }
  );
  const path = child.stdout.toString();
  if (child.exitCode !== 0 || !isAbsolute(path)) throw new Error('无法确定系统用户主目录');
  return (accountHome = path);
}

// A config may not exist yet. Resolve its existing ancestors before comparing paths.
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error) {
    const parent = dirname(absolute);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === absolute) throw error;
    return join(canonicalPath(parent), basename(absolute));
  }
}

function rejectTemporaryGuard(guard: string, ...files: string[]): void {
  const realHome = realUserHome();
  const defaultSa = join(realHome, '.superagent');
  const roots = [tmpdir(), '/tmp', getArchonWorkspacesPath()];
  for (const root of [defaultSa, envOr('SUPERAGENT_HOME', defaultSa)])
    roots.push(join(root, 'archon/workspaces'), join(root, 'engine/verify'));
  const source = canonicalPath(guard);
  if (!roots.some(root => isPathInside(root, guard) || isPathInside(canonicalPath(root), source)))
    return;
  const home = canonicalPath(homedir());
  const configured = [...Object.values(paths(realHome)), agyChatHooksFile(realHome)].filter(
    (file): file is string => file !== undefined
  );
  const protectedPaths = new Set(
    [
      ...Object.values(paths(realHome, {})),
      agyChatHooksFile(realHome, {}),
      // Overrides within an alternate HOME belong to that installation.
      ...configured.filter(
        file => home === canonicalPath(realHome) || !isPathInside(home, canonicalPath(file))
      ),
    ].flatMap(file => (file === undefined ? [] : [resolve(file), canonicalPath(file)]))
  );
  for (const file of files)
    if (protectedPaths.has(resolve(file)) || protectedPaths.has(canonicalPath(file)))
      throw new Error(`拒绝将临时护栏 ${guard} 安装到用户配置 ${file}`);
}
const quote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
const cmd = (file: string, client?: Client): string =>
  `node ${quote(V2_HOOKS + file)}${client ? ` ${client}` : ''}`;
export const agyGuardPath = (wetamp = WETAMP): string => join(wetamp, 'hooks', 'guard.cjs');
export const agyGuardCommand = (wetamp = WETAMP): string =>
  `node ${quote(agyGuardPath(wetamp))} agy`;
export const grokGuardPath = (wetamp = WETAMP): string => join(wetamp, 'hooks', 'guard.cjs');
export const grokGuardCommand = (wetamp = WETAMP): string =>
  `node ${quote(grokGuardPath(wetamp))} grok`;

/** 延续 V1 事件清单与顺序：guard 五个事件；两端另有 advisory 两个。 */
export function wanted(client: Client): [string, string][] {
  const guard = [
    'SessionStart',
    'UserPromptSubmit',
    'PreToolUse',
    'PostToolUse',
    'SubagentStop',
    'Stop',
  ].map((e): [string, string] => [e, cmd('guard.cjs', client)]);
  const intake = ['UserPromptSubmit', 'SessionStart'].map((e): [string, string] => [
    e,
    cmd('intake.cjs', client),
  ]);
  const resume: [string, string] = ['SessionStart', cmd('resume-card.cjs', client)];
  return [
    ...guard,
    ...intake,
    resume,
    ...['UserPromptSubmit', 'PreToolUse'].map((e): [string, string] => [
      e,
      cmd('context-advisory.cjs', client === 'claude' ? undefined : client),
    ]),
  ];
}

export const grokHooksFile = (home: string, env = process.env): string =>
  join(envOr('GROK_HOME', join(home, '.grok'), env), 'hooks/superagent.json');
const paths = (home: string, env = process.env): Record<InstallClient, string> => ({
  claude: join(envOr('CLAUDE_CONFIG_DIR', join(home, '.claude'), env), 'settings.json'),
  codex: join(envOr('CODEX_HOME', join(home, '.codex'), env), 'hooks.json'),
  agy: join(home, '.gemini/config/hooks.json'),
  grok: grokHooksFile(home, env),
});
export function agyChatHooksFile(home: string, env = process.env): string | undefined {
  const fallback = join(home, 'Library/Application Support/orca');
  const data =
    canonicalPath(home) === canonicalPath(realUserHome())
      ? envOr('ORCA_USER_DATA_PATH', fallback, env)
      : fallback;
  const chat = join(data, 'antigravity-chat');
  return statSync(chat, { throwIfNoEntry: false })?.isDirectory()
    ? join(chat, 'config/hooks.json')
    : undefined;
}
export const agyTerminalAvailable = (home: string, env = process.env): boolean =>
  !!statSync(join(home, '.gemini'), { throwIfNoEntry: false })?.isDirectory() ||
  Bun.which('agy', { PATH: env.PATH }) !== null;
export const grokTerminalAvailable = (home: string, env = process.env): boolean =>
  !!statSync(envOr('GROK_HOME', join(home, '.grok'), env), {
    throwIfNoEntry: false,
  })?.isDirectory() || Bun.which('grok', { PATH: env.PATH }) !== null;
const ours = (h: Handler): boolean =>
  typeof h.command === 'string' && (isV1(h.command) || h.command.includes(V2_HOOKS));
// 遗留独立 git-guardrail.sh 已被 guard.cjs 取代；安装/刷新时仅摘除注册项，不动脚本文件本体。
const isLegacyGitGuardrail = (h: Handler): boolean =>
  typeof h.command === 'string' && /(?:^|[\s/'"])git-guardrail\.sh(?:['"]|\s|$)/.test(h.command);

// context-advisory 在 claude 下不读 client 参数：V1 尾部带不带 claude 都是同一个 handler
const canonical = (c: string): string =>
  c.replace(V1_HOOKS, V2_HOOKS).replace(/(context-advisory\.cjs'?)\s+claude\s*$/, '$1');
// 组级执行条件（matcher 等 hooks 以外的键）；未设置、空串与 '*' 都是"全部"
const condition = (g: Group): string => {
  const all = g.matcher === undefined || g.matcher === '' || g.matcher === '*';
  return JSON.stringify({ ...g, hooks: undefined, matcher: all ? '*' : g.matcher });
};
const ALL = condition({});
// prettier-ignore
export function configuredGuard(client: Client | 'agy', env: NodeJS.ProcessEnv, acp = false): string | undefined {
  const home = envOr('HOME', homedir(), env);
  const file = acp ? agyChatHooksFile(home, env) : paths(home, env)[client];
  if (!file || !existsSync(file)) return undefined;
  const doc = JSON.parse(readFileSync(file, 'utf8')) as { hooks?: Partial<Hooks>; superagent?: Partial<Hooks> & { enabled?: boolean } };
  if (client === 'agy' && ![true, undefined].includes(doc.superagent?.enabled)) return undefined;
  const groups = (client === 'agy' ? doc.superagent : doc.hooks)?.PreToolUse;
  return groups?.filter(group => condition(group) === ALL).flatMap(group => group.hooks ?? []).map(({ type, command }) => {
    if (type !== 'command' || typeof command !== 'string') return undefined;
    const script = (/^node '(.+\/hooks\/guard\.cjs)' /.exec(command))?.[1]?.replaceAll("'\\''", "'");
    return script && isAbsolute(script) && command === `node ${quote(script)} ${client}` ? script : undefined;
  }).find(Boolean);
}

/** V1 路径改写为本 wetamp/hooks/、按（事件 × 执行条件 × command）去重、按 V1 清单补齐；purge 时只删 V1 条目。 */
export function mergeHooks(hooks: Hooks, client: Client, purge = false): Hooks {
  const out: Hooks = {};
  for (const [event, groups] of Object.entries(hooks)) {
    const seen = new Set<string>();
    out[event] = groups.flatMap(g => {
      if (!Array.isArray(g.hooks)) return [g];
      const kept = g.hooks.flatMap(h => {
        if (!purge && event === 'PreToolUse' && isLegacyGitGuardrail(h)) return [];
        if (!ours(h)) return [h];
        const c = h.command as string;
        if (purge) return isV1(c) ? [] : [h];
        const next = canonical(c);
        if (event === 'SessionEnd' && next === cmd('scratch.cjs', client)) return [];
        const key = `${condition(g)}\0${next}`;
        if (seen.has(key)) return [];
        seen.add(key);
        const handler: Handler = { ...h, command: next };
        // 遵循 guard.cjs 的失败放行约定，避免 hook 进程故障锁死会话。
        delete handler.onFailure;
        return [handler];
      });
      return kept.length || !g.hooks.length ? [{ ...g, hooks: kept }] : [];
    });
  }
  // purge 掉最后一个条目的事件整体移除；原本就为空的事件保留
  if (purge)
    return Object.fromEntries(Object.entries(out).filter(([e, g]) => g.length || !hooks[e].length));
  // V1 清单的条目都不带 matcher：只挂在 matcher=Edit 之类分组里的同一 command 不算已注册
  for (const [event, command] of wanted(client)) {
    const list = (out[event] ??= []);
    if (!list.some(g => condition(g) === ALL && g.hooks?.some(h => h.command === command)))
      list.push({ hooks: [{ type: 'command', command, timeout: 30 }] });
  }
  // A managed all-events handler already covers its matcher-scoped copies. Keep
  // unrelated handlers and their group/handler fields; do not execute ours twice.
  for (const [event, command] of wanted(client)) {
    out[event] = out[event].flatMap(g => {
      if (condition(g) === ALL || !Array.isArray(g.hooks)) return [g];
      const kept = g.hooks.filter(h => h.command !== command);
      return kept.length || !g.hooks.length ? [{ ...g, hooks: kept }] : [];
    });
  }
  return out;
}

/** 新文本：只有命令串改写时原地替换字符串字面量（保留文件排版），结构变化才整体重排。 */
function render(raw: string, client: Client, purge: boolean): string {
  const doc = JSON.parse(raw || '{}') as {
    hooks?: Hooks;
    permissions?: { deny?: string[]; [key: string]: unknown };
  };
  const before = JSON.stringify(doc);
  if (client === 'claude' && !purge) {
    const permissions = (doc.permissions ??= {});
    // Official file rules use ~/ for HOME and ** for recursive matching.
    // Edit covers Write too; Write(path) is not consulted by Claude Code.
    // Claude 的 deny glob 无法表达 node_modules 例外，故保留更严格的规则。
    const rules = ['Read', 'Edit'].flatMap(tool =>
      [
        '~/Library/Mobile Documents',
        '~/Library/CloudStorage/[iI][cC][lL][oO][uU][dD]*',
        '~/**/_private',
      ].flatMap(path => [path, `${path}/**`].map(pattern => `${tool}(${pattern})`))
    );
    permissions.deny = [...new Set([...(permissions.deny ?? []), ...rules])];
  }
  const permissionsChanged = before !== JSON.stringify(doc);
  const next = mergeHooks(doc.hooks ?? {}, client, purge);
  if (!permissionsChanged && JSON.stringify(next) === JSON.stringify(doc.hooks ?? {})) return raw;
  let text = raw || '{}';
  for (const m of new Set(raw.match(V1_HOOKS) ?? [])) text = text.replaceAll(m, V2_HOOKS);
  // 原地替换只在结果与结构化合并完全一致（含 hooks 以外的键未被波及）时采用
  const same =
    JSON.stringify({ ...(JSON.parse(text) as object), hooks: next }) ===
    JSON.stringify({ ...doc, hooks: next });
  if (
    !purge &&
    !permissionsChanged &&
    same &&
    JSON.stringify((JSON.parse(text) as { hooks?: Hooks }).hooks) === JSON.stringify(next)
  )
    return text;
  return (
    JSON.stringify({ ...doc, hooks: next }, null, 2) + (!raw || raw.endsWith('\n') ? '\n' : '')
  );
}

function renderAgy(raw: string, purge: boolean): string {
  const doc = JSON.parse(raw || '{}') as Record<string, unknown> | null;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc))
    throw new Error('agy hooks.json 必须是 JSON 对象');
  const handler = { type: 'command', command: agyGuardCommand(), timeout: 30 };
  const managed = {
    PreToolUse: [{ matcher: '*', hooks: [handler] }],
    PreInvocation: [handler],
    Stop: [handler],
  };
  if (JSON.stringify(doc.superagent) === JSON.stringify(purge ? undefined : managed)) return raw;
  if (purge) delete doc.superagent;
  else doc.superagent = managed;
  return JSON.stringify(doc, null, 2) + '\n';
}

const utc = (): string => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
const backups = (): string =>
  join(envOr('SUPERAGENT_HOME', join(homedir(), '.superagent')), 'backups');

function diff(file: string, before: string, after: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa-hooks-'));
  try {
    writeFileSync(join(dir, 'a'), before);
    writeFileSync(join(dir, 'b'), after);
    return Bun.spawnSync([
      'diff',
      '-u',
      '--label',
      file,
      '--label',
      file,
      join(dir, 'a'),
      join(dir, 'b'),
    ]).stdout.toString();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 返回 diff 文本（dry-run 不写）；写入前把原文件复制到 backups/hooks-<UTC>/。目标不存在时按空文件补齐并创建。 */
export function installHooks(dryRun: boolean, purge = false, only?: InstallClient): string {
  let out = '';
  const stamp = utc();
  const home = homedir();
  const targets = Object.entries(paths(home)) as [Client | 'agy', string][];
  const chat = !only || only === 'agy' ? agyChatHooksFile(home) : undefined;
  if (chat) targets.push(['agy', chat]);
  const selected = targets.filter(([client, file]) => {
    if (only && client !== only) return false;
    if (client === 'agy' && file !== chat && !agyTerminalAvailable(home)) {
      out += 'agy: 未找到 agy 或 ~/.gemini，跳过\n';
      return false;
    }
    if (client === 'grok' && !only && !grokTerminalAvailable(home)) {
      out += 'grok: 未找到 grok 或 ~/.grok，跳过\n';
      return false;
    }
    return true;
  });
  if (!dryRun && !purge && selected.length)
    rejectTemporaryGuard(agyGuardPath(), ...selected.map(([, file]) => file));
  for (const [client, file] of selected) {
    if (client === 'agy' && purge && !existsSync(file)) continue;
    const update = (): void => {
      const exists = existsSync(file);
      if (!exists && purge) return;
      const raw = exists ? readFileSync(file, 'utf8') : '';
      const next = client === 'agy' ? renderAgy(raw, purge) : render(raw, client, purge);
      if (next === raw) return;
      out += diff(file, raw, next);
      if (dryRun) return;
      if (exists) {
        let dir = join(backups(), `${purge ? 'v1' : 'hooks'}-${stamp}`, client);
        mkdirSync(dir, { recursive: true });
        if (client === 'agy' && existsSync(join(dir, basename(file))))
          dir = mkdtempSync(join(dir, 'backup-'));
        cpSync(file, join(dir, basename(file)));
      }
      atomicWrite(file, next);
    };
    if (dryRun) update();
    else withLock(file, update);
  }
  return out;
}

/** V1 文件残留：带 managed 标记的子代理、release/state 目录、V1 checkout（--hooks 产生的 V2 install.json 所在目录除外）。 */
export function v1Leftovers(): string[] {
  const h = homedir();
  const agents = ['coder-1', 'coder-2', 'reviewer-1', 'reviewer-2', 'reviewer-3']
    .map(n => join(envOr('CLAUDE_CONFIG_DIR', join(h, '.claude')), 'agents', `${n}.md`))
    .filter(f => existsSync(f) && readFileSync(f, 'utf8').includes('superagent:managed:agent'));
  const state = join(envOr('XDG_STATE_HOME', join(h, '.local', 'state')), 'superagent');
  const v2State =
    existsSync(join(state, 'install.json')) &&
    readFileSync(join(state, 'install.json'), 'utf8').includes('"superagent_v2"');
  const dirs = [
    join(h, '.local', 'share', 'superagent', 'releases'),
    ...(v2State ? [] : [state]),
    join(h, 'work', 'github', 'superagent'),
  ];
  return [...agents, ...dirs.filter(d => existsSync(d))];
}

/** 先清 settings/hooks.json 里的 V1 条目，再把残留整体移到 backups/v1-<UTC>/（保留原绝对路径结构，永不删除）。 */
export function purgeV1(dryRun: boolean): string {
  const items = v1Leftovers();
  let out = installHooks(dryRun, true);
  out += items.map(p => `${dryRun ? 'would move' : 'moved'} ${p}\n`).join('');
  if (dryRun) return out;
  const dest = join(backups(), `v1-${utc()}`, 'files');
  for (const p of items) {
    const to = join(dest, p);
    mkdirSync(join(to, '..'), { recursive: true });
    renameSync(p, to);
  }
  return out;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const { values } = parseArgs({
    args,
    strict: false,
    options: { only: { type: 'string', multiple: true } },
  });
  const only = INSTALL_CLIENTS.find(client => client === values.only?.[0]);
  if (values.only !== undefined && (!only || values.only.length !== 1))
    throw new Error(`--only 必须指定一个客户端：${INSTALL_CLIENTS.join(', ')}`);
  const dry = args.includes('--dry-run');
  const purge = args.includes('--purge-v1');
  // 限定客户端时只清理其 hook 条目，避免移动跨客户端共享的 V1 残留。
  const out = purge && !only ? purgeV1(dry) : installHooks(dry, purge, only);
  process.stdout.write(out || 'hooks: no changes\n');
}

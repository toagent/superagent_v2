import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';

// prettier-ignore
const hookNames = new Set(('applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg commit-msg post-commit pre-rebase post-checkout post-merge pre-push pre-receive update proc-receive post-receive post-update reference-transaction push-to-checkout pre-auto-gc post-rewrite sendemail-validate fsmonitor-watchman post-index-change').split(' '));
const LOCK_FILES = [
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
] as const;
const installs: Record<string, string> = {
  bun: 'bun install --frozen-lockfile',
  npm: 'npm ci',
  pnpm: 'pnpm install --frozen-lockfile',
  yarn: 'yarn install --immutable',
};
interface PackageDeclaration {
  packageManager?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
  scripts?: Record<string, string>;
}
export interface EnvironmentFailure {
  failure_class: 'test_env';
  evidence: string;
  recovery: string[];
  reason?: 'dependency_record_stale';
}
export function invalidScopePath(path: string, cwd?: string): boolean {
  const normalized = path.replaceAll('\\', '/');
  const segments = normalized.toLowerCase().split('/');
  if (
    !path.trim() ||
    isAbsolute(path) ||
    !segments[0] ||
    /^[A-Za-z]:/.test(path) ||
    segments.some(part =>
      ['..', '.git', '_private', '.superagent', '$superagent_home', 'mobile documents'].includes(
        part
      )
    ) ||
    segments.some(
      (part, index) => part.startsWith('icloud') && segments[index - 1] === 'cloudstorage'
    )
  )
    return true;
  const home = process.env.SUPERAGENT_HOME;
  if (!cwd || !home) return false;
  const relativeHome = relative(cwd, resolve(home));
  if (
    !relativeHome ||
    relativeHome === '..' ||
    relativeHome.startsWith('../') ||
    isAbsolute(relativeHome)
  )
    return false;
  const candidate = relative(cwd, resolve(cwd, normalized));
  return candidate === relativeHome || candidate.startsWith(relativeHome + '/');
}

export function worktreeBinPath(
  cwd: string,
  basePath = process.env.PATH ?? '',
  repoRoot?: string
): string {
  const roots = [
    ...new Set([cwd, repoRoot].filter((dir): dir is string => !!dir).map(dir => resolve(dir))),
  ];
  const bins = roots
    .flatMap(root => [
      join(root, '.venv', 'bin'),
      join(root, 'venv', 'bin'),
      join(root, 'node_modules', '.bin'),
    ])
    .filter(dir => statSync(dir, { throwIfNoEntry: false })?.isDirectory());
  const existing = basePath ? basePath.split(delimiter).filter(Boolean) : [];
  return [...new Set([...bins, ...existing])].join(delimiter);
}

/** 只核验可以静态解析的首个程序，复合 shell 表达式交给实际验收。 */
export function acceptanceExecutable(cwd: string, cmd: string): string | undefined {
  const rootCwd = cwd;
  let command = cmd.trim();
  if (!command) return '<empty>';
  const cd = /^cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*&&\s*/.exec(command);
  if (cd) {
    const directory = cd.slice(1).find(Boolean);
    if (!directory || /[$`~*?]/.test(directory)) return undefined;
    cwd = resolve(cwd, directory);
    command = command.slice(cd[0].length);
  }
  const prefix =
    /^(?:(?:env|command|exec)\s+|[A-Za-z_]\w*=(?:"[^"$`]*"|'[^']*'|[^\s;&|$'"()`]*)\s+)*/.exec(
      command
    )?.[0] ?? '';
  if (/\bPATH=/.test(prefix)) return undefined;
  command = command.slice(prefix.length);
  const match = /^(?:"([\w./-]+)"|'([\w./-]+)'|([\w./-]+))(?=\s|[;&|<>]|$)/.exec(command);
  const executable = match?.[1] ?? match?.[2] ?? match?.[3];
  if (
    !executable ||
    executable.startsWith('-') ||
    /^(?:cd|true|false|test|echo|printf|exit|set|export|unset|read|source|if|for|while|until|case|return|wait|trap|umask|pwd|alias|type)$/.test(
      executable
    )
  )
    return undefined;
  return Bun.which(executable, { cwd, PATH: worktreeBinPath(cwd, process.env.PATH, rootCwd) })
    ? undefined
    : executable;
}

export function staticAcceptanceFailures(
  cwd: string,
  packages: readonly {
    id: string;
    accept: readonly { cmd: string }[];
    scope: { write: string[]; read_hint?: string[] };
  }[]
): string[] {
  return packages.flatMap(pkg => {
    const executable = acceptanceExecutable(cwd, pkg.accept[0]?.cmd ?? '');
    return [
      ...(executable === undefined
        ? []
        : [`[${pkg.id}] accept[0]: missing executable ${executable}`]),
      ...[...pkg.scope.write, ...(pkg.scope.read_hint ?? [])]
        .filter(path => invalidScopePath(path, cwd))
        .map(path => `[${pkg.id}] invalid scope path: ${path}`),
    ];
  });
}

const workspaceManifests = (cwd: string, pkg: PackageDeclaration): string[] => {
  const patterns = Array.isArray(pkg.workspaces)
    ? pkg.workspaces
    : (pkg.workspaces?.packages ?? []);
  return patterns.flatMap(pattern => [
    ...new Bun.Glob(`${pattern.replace(/\/$/, '')}/package.json`).scanSync({
      cwd,
      onlyFiles: true,
    }),
  ]);
};

const dependencyRecord = (cwd: string, pkg: PackageDeclaration, locks: string[]) => {
  const files = [...new Set(['package.json', ...locks, ...workspaceManifests(cwd, pkg)])].sort();
  const digest = createHash('sha256');
  for (const file of files)
    digest
      .update(file)
      .update('\0')
      .update(readFileSync(join(cwd, file)))
      .update('\0');
  return { digest: digest.digest('hex'), path: join(cwd, 'node_modules', '.sa-deps.sha256') };
};

const sharedDependenciesMatch = (cwd: string, dir: string, digest: string): boolean => {
  try {
    const sourceRoot = dirname(realpathSync(dir));
    if (sourceRoot === realpathSync(cwd)) return false;
    const manifest = join(sourceRoot, 'package.json');
    if (!existsSync(manifest)) return false;
    const sourcePkg = JSON.parse(readFileSync(manifest, 'utf8')) as PackageDeclaration;
    const sourceLocks = LOCK_FILES.filter(file => existsSync(join(sourceRoot, file)));
    if (!sourceLocks.length) return false;
    return dependencyRecord(sourceRoot, sourcePkg, sourceLocks).digest === digest;
  } catch {
    return false;
  }
};

const unlinkSymlinkedNodeModules = (cwd: string): void => {
  const targets = new Set<string>([join(cwd, 'node_modules')]);
  const manifest = join(cwd, 'package.json');
  if (existsSync(manifest)) {
    try {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as PackageDeclaration;
      for (const file of workspaceManifests(cwd, pkg))
        targets.add(join(cwd, dirname(file), 'node_modules'));
    } catch {
      // Fall back to direct child scan when package.json cannot be parsed.
    }
  }
  if (statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(cwd, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules')
        targets.add(join(cwd, entry.name, 'node_modules'));
    }
  }
  for (const target of targets) {
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(target);
  }
};

/** Shared, portable observation only. Recovery is a separate, explicitly authorized operation. */
// prettier-ignore
export function envPrecheck(cwd: string) {
  const failures: EnvironmentFailure[] = [];
  const fail = (evidence: string, recovery: string[] = [], reason?: EnvironmentFailure['reason']) =>
    failures.push({ failure_class: 'test_env', evidence, recovery, ...(reason ? { reason } : {}) });
  const git = (...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  let dependencies: 'unknown' | 'not_required' = 'not_required';
  let hookStatus: 'unknown' | 'observed' | 'not_configured' = 'not_configured';
  try {
    const manifest = join(cwd, 'package.json');
    const pkg = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) as PackageDeclaration : undefined;
    const locks = [['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm'],
      ['npm-shrinkwrap.json', 'npm'], ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn']] as const;
    const present = locks.filter(([file]) => existsSync(join(cwd, file)));
    const managers = new Set(present.map(([, manager]): string => manager));
    const selected = pkg?.packageManager?.split('@')[0];
    if (selected) managers.add(selected);
    for (const manager of managers) if (!Bun.which(manager)) fail(`missing declared tool: ${manager}`);
    const manager = selected ?? (managers.size === 1 ? [...managers][0] : undefined);
    const prepare = pkg?.scripts?.prepare && manager ? [`${manager} run prepare`] : [];
    const needed = !pkg || !!pkg.workspaces || Object.keys(pkg.dependencies ?? {}).length > 0 ||
      Object.keys(pkg.devDependencies ?? {}).length > 0;
    if (present.length && needed) {
      dependencies = 'unknown';
      const dir = join(cwd, 'node_modules');
      if (!existsSync(dir) || !statSync(dir).isDirectory())
        fail(`missing dependency directory: ${dir}; lockfiles: ${present.map(([f]) => f).join(', ')}`,
          manager && installs[manager] ? [installs[manager]] : []);
      else if (pkg) {
        const record = dependencyRecord(cwd, pkg, present.map(([file]) => file));
        const stale = lstatSync(dir).isSymbolicLink()
          ? !sharedDependenciesMatch(cwd, dir, record.digest)
          : !existsSync(record.path) || readFileSync(record.path, 'utf8').trim() !== record.digest;
        if (stale)
          fail(`dependency declarations changed: ${record.path}`,
            manager && installs[manager] ? [installs[manager]] : [], 'dependency_record_stale');
      }
    }
    // Exit 1 is git-config's structured "unset" result, not an error-text heuristic.
    if (git('rev-parse', '--is-inside-work-tree').status === 0) {
      const configured = git('config', '--get', 'core.hooksPath');
      if (configured.status !== 0 && configured.status !== 1) fail('cannot resolve core.hooksPath');
      if (configured.status === 0 && configured.stdout.trim()) {
        const root = git('rev-parse', '--show-toplevel');
        if (root.status !== 0) fail('cannot resolve checkout root');
        else {
          const hooks = resolve(cwd, configured.stdout.trim());
          // Husky tracks the source hooks beside its generated `_` dispatchers.
          const sources = basename(hooks) === '_' ? dirname(hooks) : hooks;
          const scope = relative(root.stdout.trim(), sources);
          const external = scope === '..' || scope.startsWith('../') || isAbsolute(scope);
          hookStatus = external ? 'unknown' : 'observed';
          const files = external ? { status: 0, stdout: '' } : spawnSync('git', ['ls-files', '-z', '--', scope || '.'],
            { cwd: root.stdout.trim(), encoding: 'utf8' });
          if (files.status !== 0) fail('cannot enumerate tracked hooks');
          else for (const file of files.stdout.split('\0').filter(Boolean)) {
            const source = join(root.stdout.trim(), file);
            if (dirname(source) !== sources || !hookNames.has(basename(source))) continue;
            const hook = join(hooks, basename(source));
            try {
              if (!statSync(source).isFile() || !statSync(hook).isFile()) throw new Error('not a file');
              accessSync(hook, constants.X_OK);
            } catch { fail(`missing or non-executable required hook: ${hook}`, prepare); }
          }
        }
      }
    }
  } catch {
    fail('cannot read environment declaration or filesystem metadata');
  }
  return { ok: failures.length === 0, dependencies, hooks: hookStatus, failures };
}
export const RECOVERY_TIMEOUT_MS = 120_000;
// prettier-ignore
export interface Recovery { cmd: string; exit: number; ms: number; output: string }
/** Caller must establish engine ownership before authorizing recovery. */
// prettier-ignore
export async function provisionEnvironment(cwd: string, signal?: AbortSignal,
  record?: (result: Recovery, environment: ReturnType<typeof envPrecheck>) => void) {
  let environment = envPrecheck(cwd);
  const provisioned: Recovery[] = [];
  if (!environment.ok && environment.failures.every(f =>
    f.recovery.length > 0 && f.recovery.every(cmd => cmd.trim()))) {
    for (const cmd of new Set(environment.failures.flatMap(f => f.recovery))) {
      const start = Date.now();
      let exit = -1, output = '';
      try {
        signal?.throwIfAborted();
        if (Object.values(installs).includes(cmd)) unlinkSymlinkedNodeModules(cwd);
        const p = Bun.spawn(['sh', '-c', cmd], { cwd, env: process.env, stdin: 'ignore',
          stdout: 'pipe', stderr: 'pipe', timeout: RECOVERY_TIMEOUT_MS, signal });
        const [status, stdout, stderr] = await Promise.all([
          p.exited, new Response(p.stdout).text(), new Response(p.stderr).text(),
        ]);
        exit = status;
        output = (stdout + stderr).slice(-4000);
        signal?.throwIfAborted();
      } catch (e) { exit = -1; output = String(e).slice(-4000); }
      const result = { cmd, exit, ms: Date.now() - start, output };
      provisioned.push(result);
      record?.(result, environment);
      if (exit !== 0) {
        environment.failures.push({ failure_class: 'test_env', recovery: [cmd],
          evidence: `recovery ${cmd}; exit=${String(exit)}; ${output}` });
        break;
      }
      if (Object.values(installs).includes(cmd)) {
        const manifest = join(cwd, 'package.json');
        const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as PackageDeclaration;
        const locks = LOCK_FILES.filter(file => existsSync(join(cwd, file)));
        const dependency = dependencyRecord(cwd, pkg, locks);
        // An install that exits 0 without node_modules stays a typed precheck failure below.
        if (existsSync(dirname(dependency.path))) writeFileSync(dependency.path, `${dependency.digest}\n`);
      }
    }
    if (provisioned.every(p => p.exit === 0)) environment = envPrecheck(cwd);
  }
  return { environment, provisioned };
}

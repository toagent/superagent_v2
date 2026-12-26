import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceLifecycleHook } from '@archon/isolation/spi';
import { excludeWorktreeSharedPaths } from '../integration';

const SHARED_DEPENDENCY_DIRS = ['node_modules', '.venv', 'venv'] as const;
const ROOT_SHARED_DIRS = ['.codegraph', ...SHARED_DEPENDENCY_DIRS] as const;
const SKIP_SUBDIRS = new Set<string>(['.git', ...ROOT_SHARED_DIRS]);

interface WorkspaceMatcher {
  negated: boolean;
  glob: Bun.Glob;
}

const isRealDir = (dir: string): boolean =>
  lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;

function resolveMainRepo(workingPath: string): string | undefined {
  const result = Bun.spawnSync(
    ['git', '-C', workingPath, 'worktree', 'list', '--porcelain', '-z'],
    { stdout: 'pipe', stderr: 'pipe', timeout: 5_000 }
  );
  const first = result.stdout.toString().split('\0', 1)[0];
  if (result.exitCode !== 0 || !first.startsWith('worktree ')) return undefined;
  const mainRepo = first.slice('worktree '.length);
  try {
    return realpathSync(mainRepo) === realpathSync(workingPath) ? undefined : mainRepo;
  } catch {
    return undefined;
  }
}

function readWorkspaceMatchers(repoRoot: string): WorkspaceMatcher[] {
  const pkgPath = join(repoRoot, 'package.json');
  if (!existsSync(pkgPath)) return [];
  try {
    const ws = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { workspaces?: unknown } | null)
      ?.workspaces;
    const entries = Array.isArray(ws)
      ? ws
      : ws && typeof ws === 'object' && Array.isArray((ws as { packages?: unknown }).packages)
        ? (ws as { packages: unknown[] }).packages
        : [];
    const matchers = entries.flatMap(item => {
      if (typeof item !== 'string') return [];
      const trimmed = item.trim();
      const negated = trimmed.startsWith('!');
      const pattern = (negated ? trimmed.slice(1) : trimmed)
        .replace(/^(\.\/)+/, '')
        .replace(/\/+$/, '');
      return pattern ? [{ negated, glob: new Bun.Glob(pattern) }] : [];
    });
    return matchers.some(m => !m.negated) ? matchers : [];
  } catch {
    return [];
  }
}

const matchesWorkspace = (rel: string, matchers: readonly WorkspaceMatcher[]): boolean =>
  matchers.reduce((ok, { negated, glob }) => (glob.match(rel) ? !negated : ok), false);

function safeReadDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !SKIP_SUBDIRS.has(entry.name))
      .map(entry => entry.name);
  } catch {
    return [];
  }
}

function listSharedParentDirs(
  workingPath: string,
  matchers: readonly WorkspaceMatcher[]
): string[] {
  const parents: string[] = [];
  for (const top of safeReadDirs(workingPath)) {
    parents.push(top);
    if (!matchers.length) continue;
    for (const child of safeReadDirs(join(workingPath, top))) {
      const rel = `${top}/${child}`;
      if (matchesWorkspace(rel, matchers)) parents.push(rel);
    }
  }
  return parents;
}

function isUntracked(workingPath: string, rel: string): boolean {
  const tracked = Bun.spawnSync(['git', '-C', workingPath, 'ls-files', '--', rel], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 5_000,
  });
  return tracked.exitCode === 0 && tracked.stdout.toString().trim() === '';
}

function linkSharedPaths(workingPath: string): void {
  try {
    const mainRepo = resolveMainRepo(workingPath);
    if (!mainRepo) return;

    const candidates: string[] = [...ROOT_SHARED_DIRS];
    const matchers = readWorkspaceMatchers(mainRepo);
    for (const parent of listSharedParentDirs(workingPath, matchers)) {
      const top = parent.includes('/') ? parent.slice(0, parent.indexOf('/')) : undefined;
      if ((top && !isRealDir(join(mainRepo, top))) || !isRealDir(join(mainRepo, parent))) continue;
      for (const name of SHARED_DEPENDENCY_DIRS) candidates.push(`${parent}/${name}`);
    }

    let excluded = false;
    for (const rel of candidates) {
      const source = join(mainRepo, rel);
      const target = join(workingPath, rel);
      if (!isRealDir(source)) continue;
      if (lstatSync(target, { throwIfNoEntry: false })) continue;
      if (rel !== '.codegraph' && !isUntracked(workingPath, rel)) continue;
      if (!excluded) {
        excludeWorktreeSharedPaths(workingPath);
        excluded = true;
      }
      symlinkSync(source, target, 'dir');
    }
  } catch (error) {
    console.warn('workspace hook: cannot share worktree paths', error);
  }
}

function unlinkSharedPaths(workingPath: string): void {
  const unlinkIfSymlink = (path: string) => {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(path);
  };
  for (const name of ROOT_SHARED_DIRS) unlinkIfSymlink(join(workingPath, name));
  if (!statSync(workingPath, { throwIfNoEntry: false })?.isDirectory()) return;
  const mainRepo = resolveMainRepo(workingPath);
  const mainMatchers = mainRepo ? readWorkspaceMatchers(mainRepo) : [];
  const matchers =
    mainMatchers.length || !mainRepo ? mainMatchers : readWorkspaceMatchers(workingPath);
  for (const parent of listSharedParentDirs(workingPath, matchers)) {
    for (const name of SHARED_DEPENDENCY_DIRS) unlinkIfSymlink(join(workingPath, parent, name));
  }
}

export interface SuperagentWorkspaceHookOptions {
  onAfterCreate?: (workingPath: string) => Promise<void> | void;
  onBeforeRemove?: (workingPath: string) => Promise<void> | void;
}
export const createSuperagentWorkspaceHook = (
  options: SuperagentWorkspaceHookOptions = {}
): WorkspaceLifecycleHook => ({
  async afterCreate(workingPath) {
    if (!workingPath || !existsSync(workingPath))
      throw new Error(`workspace hook: working path missing (${workingPath})`);
    linkSharedPaths(workingPath);
    await options.onAfterCreate?.(workingPath);
  },
  async beforeRemove(workingPath) {
    if (!workingPath) throw new Error('workspace hook: working path missing');
    unlinkSharedPaths(workingPath);
    await options.onBeforeRemove?.(workingPath);
  },
});

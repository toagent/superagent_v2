import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { writeAtomic } from './config';

const FALLBACK_BINS = ['/opt/homebrew/bin/mergiraf', '/usr/local/bin/mergiraf'] as const;
const PROBE_TIMEOUT_MS = 5_000;
const DRIVER_TIMEOUT_MS = 5_000;

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveMergirafBin(env: NodeJS.ProcessEnv): string | null {
  if (env.SA_DISABLE_MERGIRAF === '1') return null;
  const explicit = env.SA_MERGIRAF_BIN?.trim();
  if (explicit) {
    const candidate = explicit.includes('/')
      ? resolve(explicit)
      : Bun.which(explicit, { PATH: env.PATH ?? '' });
    return candidate && isExecutable(candidate) ? resolve(candidate) : null;
  }
  const fromPath = env.PATH ? Bun.which('mergiraf', { PATH: env.PATH }) : null;
  if (fromPath) {
    const abs = resolve(fromPath);
    if (isExecutable(abs)) return abs;
  }
  for (const candidate of FALLBACK_BINS) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function runProbe(bin: string, args: string[], env: NodeJS.ProcessEnv): string | null {
  try {
    const res = Bun.spawnSync([bin, ...args], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: PROBE_TIMEOUT_MS,
    });
    return res.exitCode === 0 ? res.stdout.toString() : null;
  } catch {
    return null;
  }
}

function ensureAttributesFile(bin: string, env: NodeJS.ProcessEnv): string | null {
  const version = runProbe(bin, ['--version'], env)?.trim();
  if (!version) return null;

  const hash = createHash('sha256').update(`${bin}\0${version}`).digest('hex').slice(0, 16);
  const saHome = env.SUPERAGENT_HOME?.trim();
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  const attrsPath = saHome
    ? join(resolve(saHome), 'cache', `mergiraf-${hash}.gitattributes`)
    : join(tmpdir(), `sa-mergiraf-${uid}-${hash}.gitattributes`);

  try {
    const cached = lstatSync(attrsPath, { throwIfNoEntry: false });
    if (cached?.isFile() && cached.size > 0) return attrsPath;
    const attrs = runProbe(bin, ['languages', '--gitattributes'], env);
    if (!attrs?.trim()) return null;
    mkdirSync(dirname(attrsPath), { recursive: true });
    writeAtomic(attrsPath, attrs, 0o600);
    return attrsPath;
  } catch {
    return null;
  }
}

/**
 * 构造单次 git merge 注入参数：通过临时 attributes 缓存与 -c 配置零污染启用本机 mergiraf；
 * 禁用、缺失或探测/缓存异常时返回空数组，平滑回退标准 Git 三方合并。
 */
export function mergirafMergeConfig(env: NodeJS.ProcessEnv = process.env): string[] {
  const bin = resolveMergirafBin(env);
  if (!bin) return [];
  const attrsPath = ensureAttributesFile(bin, env);
  if (!attrsPath) return [];
  return [
    '-c',
    `core.attributesfile=${attrsPath}`,
    '-c',
    'merge.mergiraf.name=mergiraf',
    '-c',
    `merge.mergiraf.driver=${shellQuote(bin)} merge --git %O %A %B -s %S -x %X -y %Y -p %P -l %L --timeout ${String(DRIVER_TIMEOUT_MS)}`,
  ];
}

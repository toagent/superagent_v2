import { createHash, randomBytes } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const wetampDir = resolve(import.meta.dir, '..');

function resolveCacheDir(): string {
  const rawHome = process.env.SUPERAGENT_HOME?.trim();
  if (rawHome) {
    const absHome = resolve(rawHome);
    if (process.env.NODE_ENV === 'test' && absHome === resolve(join(homedir(), '.superagent')))
      return join(tmpdir(), 'superagent-tsbuildinfo-test');
    return join(absHome, 'cache', 'tsbuildinfo');
  }
  return join(tmpdir(), 'superagent-tsbuildinfo');
}

function resolveTsc(): string {
  const candidates = [
    Bun.which('tsc'),
    resolve(import.meta.dir, '../node_modules/.bin/tsc'),
    resolve(import.meta.dir, '../../node_modules/.bin/tsc'),
  ];
  for (const bin of candidates) if (bin && existsSync(bin)) return bin;
  throw new Error('type-check: unable to locate tsc binary');
}

function copyCow(src: string, dst: string): void {
  try {
    copyFileSync(src, dst, constants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(src, dst);
  }
}

const cacheDir = resolveCacheDir();
mkdirSync(cacheDir, { recursive: true });
const hash = createHash('sha256').update(wetampDir).digest('hex').slice(0, 16);
const wtFile = join(cacheDir, `${hash}.tsbuildinfo`);
const seedFile = join(cacheDir, 'seed.tsbuildinfo');

if (!existsSync(wtFile) && existsSync(seedFile)) {
  try {
    copyCow(seedFile, wtFile);
  } catch {
    /* seed 预热失败时回退冷编译 */
  }
}

const tsc = resolveTsc();
const args = [
  tsc,
  '--noEmit',
  '--incremental',
  '--tsBuildInfoFile',
  wtFile,
  '-p',
  'tsconfig.json',
  ...process.argv.slice(2),
];
const hadPriorBuildInfo = existsSync(wtFile);
let res = Bun.spawnSync(args, { cwd: wetampDir, stdout: 'pipe', stderr: 'pipe' });

if (res.exitCode !== 0 && hadPriorBuildInfo && existsSync(wtFile)) {
  const output = `${res.stdout.toString()}\n${res.stderr.toString()}`;
  if (/tsbuildinfo|buildinfo/i.test(output)) {
    rmSync(wtFile, { force: true });
    res = Bun.spawnSync(args, { cwd: wetampDir, stdout: 'pipe', stderr: 'pipe' });
  }
}

if (res.stdout.length) process.stdout.write(res.stdout);
if (res.stderr.length) process.stderr.write(res.stderr);

if (res.exitCode === 0 && existsSync(wtFile)) {
  const tmpSeed = join(
    cacheDir,
    `seed.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
  );
  try {
    copyCow(wtFile, tmpSeed);
    renameSync(tmpSeed, seedFile);
  } catch {
    rmSync(tmpSeed, { force: true });
  }
}

process.exit(res.exitCode);

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
// prettier-ignore
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, posix, relative, resolve } from 'node:path';

// prettier-ignore
export interface TestGraphNode { relPath: string; sha256: string; imports: string[]; importedBy: string[]; }
// prettier-ignore
export interface AffectedTestsOptions { excludeHeavyMutations?: boolean; }
// prettier-ignore
export interface TestDependencyGraph { repoRoot: string; nodes: Map<string, TestGraphNode>; testFiles: string[]; lockSha: string; normalizeRelPath(p: string): string; testInputs(testRelPath: string): string[]; testMerkleRoot(testRelPath: string): string; typecheckMerkleRoot(): string; affectedTests(changedPaths: string[], options?: AffectedTestsOptions): string[]; }
// prettier-ignore
export interface CasOptions { casDir?: string | null; env?: NodeJS.ProcessEnv; extraArgs?: string[]; }
// prettier-ignore
export interface ParsedCacheableCommand { kind: 'bun-test' | 'type-check'; testRelPaths: string[]; extraArgs: string[]; }
// prettier-ignore
export interface CommandCasLookup { hit: boolean; duration_ms: number; keys: string[]; cachedCount: number; totalCount: number; uncachedTestRelPaths: string[]; uncachedCmd: string | null; }
// prettier-ignore
export interface AcceptanceReceiptOptions extends CasOptions { acceptanceScriptRelPath?: string; coreTestRelPath?: string; }
// prettier-ignore
export interface LptBatch { files: string[]; estimatedMs: number; }
// prettier-ignore
export interface LptOptions { maxWorkers?: number; singleBatchThresholdMs?: number; defaultDurationMs?: number; }

// prettier-ignore
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.cache', 'build', 'target', '.venv', '.context', 'artifacts']),
  GLOBAL_CONFIG_RE = /(?:^|\/)(?:package\.json|tsconfig\.json|bun\.lockb?)$/,
  TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  HEAVY_MUTATION_RE = /(?:^|\/)tests\/scenarios\/mutations-[^/]+\.test\.ts$/,
  TYPECHECK_EXT_RE = /\.(?:ts|tsx|mts|cts|json)$/,
  DATA_FILE_RE = /\.(?:sh|json|toml|lockb?|sql|ya?ml|csv|xml|md|txt)$/i,
  FIXTURE_DIR_RE = /(?:^|\/)(?:fixtures|testdata)\//,
  CODE_LOADERS: Partial<Record<string, 'ts' | 'tsx' | 'js' | 'jsx'>> = { '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx', '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'jsx' },
  RESOLVE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json'],
  JS_TO_TS: Partial<Record<string, string[]>> = { '.js': ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx'], '.mjs': ['.mts', '.ts', '.mjs'], '.cjs': ['.cts', '.ts', '.cjs'] },
  TRANSPILERS = { ts: new Bun.Transpiler({ loader: 'ts' }), tsx: new Bun.Transpiler({ loader: 'tsx' }), js: new Bun.Transpiler({ loader: 'js' }), jsx: new Bun.Transpiler({ loader: 'jsx' }) },
  LITERAL_DEP_RE = /((?:templates\/\.archon\/scripts|scripts|hooks|schemas|secrets)\/[\w./-]+)|(?:^|['"`\s(/])\.archon\/scripts\/([\w.-]+)|\b(tiers\.json|rules\.json)\b/g,
  FIXTURE_LITERAL_RE = /(['"`])([\w.-]+(?:\/[\w.-]+)+)\1|\$\{[^}\r\n]+\}\/([\w.-]+(?:\/[\w.-]+)*)(?=['"`])/g;

// prettier-ignore
const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex'),
  toPosix = (p: string): string => p.replace(/\\/g, '/'),
  tryRealpath = (p: string): string => { try { return realpathSync(p); } catch { return p; } },
  isFilePath = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } },
  asRecordList = (v: unknown): Record<string, unknown>[] => Array.isArray(v) ? v.flatMap(asRecordList) : v && typeof v === 'object' ? [v as Record<string, unknown>] : [],
  resolveCachePath = (env: NodeJS.ProcessEnv, directKey: string, leaf: string): string | null => {
    const direct = env[directKey]?.trim();
    if (direct) return resolve(direct);
    const home = env.SUPERAGENT_HOME?.trim();
    return home ? join(resolve(home), 'cache', leaf) : null;
  };

// prettier-ignore
function atomicWriteFile(filePath: string, content: string): void {
  const dir = dirname(filePath), tmp = join(dir, `.tmp-${String(process.pid)}-${randomBytes(8).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  try { writeFileSync(tmp, content, 'utf8'); renameSync(tmp, filePath); }
  catch (err) { try { unlinkSync(tmp); } catch { /* 忽略 */ } throw err; }
}

// ── 支柱一：70ms 全仓依赖图与 TIA ──
// prettier-ignore
interface PkgExportMap { pkgDir: string; exact: Map<string, string>; wildcards: { prefix: string; suffix: string; target: string }[]; }
// prettier-ignore
function extractExportTarget(val: unknown): string | null {
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object') for (const k of ['bun', 'import', 'default', 'types']) { const h = extractExportTarget((val as Record<string, unknown>)[k]); if (h) return h; }
  return null;
}
// prettier-ignore
function loadArchonExports(root: string): Map<string, PkgExportMap> {
  const map = new Map<string, PkgExportMap>(), pkgsRoot = join(root, 'packages');
  if (!existsSync(pkgsRoot)) return map;
  for (const e of readdirSync(pkgsRoot, { withFileTypes: true })) {
    const pkgJson = join(pkgsRoot, e.name, 'package.json');
    if (!e.isDirectory() || !existsSync(pkgJson)) continue;
    try {
      const parsed = JSON.parse(readFileSync(pkgJson, 'utf8')) as { name?: string; exports?: unknown };
      const info: PkgExportMap = { pkgDir: `packages/${e.name}`, exact: new Map(), wildcards: [] };
      if (parsed.exports && typeof parsed.exports === 'object' && !Array.isArray(parsed.exports)) {
        for (const [k, v] of Object.entries(parsed.exports as Record<string, unknown>)) {
          const target = extractExportTarget(v);
          if (!target) continue;
          const star = k.indexOf('*');
          if (star >= 0) info.wildcards.push({ prefix: k.slice(0, star), suffix: k.slice(star + 1), target });
          else info.exact.set(k, target);
        }
      }
      map.set(parsed.name ?? `@archon/${e.name}`, info);
    } catch { /* 忽略损坏 package.json */ }
  }
  return map;
}
// prettier-ignore
function walkDir(root: string, relDir: string, out: string[]): void {
  if (!existsSync(join(root, relDir))) return;
  for (const stack = [relDir]; stack.length > 0; ) {
    const cur = stack.pop();
    if (cur === undefined) continue;
    let entries;
    try { entries = readdirSync(join(root, cur), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const rel = posix.join(cur, e.name);
      if (e.isDirectory() && !SKIP_DIRS.has(e.name) && (e.name !== '.archon' || posix.basename(cur) === 'templates')) stack.push(rel);
      else if (e.isFile() && (CODE_LOADERS[extname(rel)] || DATA_FILE_RE.test(rel) || FIXTURE_DIR_RE.test(rel))) out.push(rel);
    }
  }
}
// prettier-ignore
function resolveCandidate(root: string, nodes: Map<string, TestGraphNode>, base: string, allowDisk: boolean): string | null {
  const clean = posix.normalize(base).replace(/^\.\//, '');
  if (clean.startsWith('..')) return null;
  const has = (c: string): boolean => nodes.has(c) || (allowDisk && isFilePath(join(root, c)));
  if (has(clean)) return clean;
  const ext = extname(clean), jsAlts = ext ? JS_TO_TS[ext] : undefined;
  if (jsAlts) for (const alt of jsAlts) if (has(clean.slice(0, -ext.length) + alt)) return clean.slice(0, -ext.length) + alt;
  for (const alt of RESOLVE_EXTS) if (has(clean + alt)) return clean + alt;
  for (const alt of RESOLVE_EXTS) if (has(`${clean}/index${alt}`)) return `${clean}/index${alt}`;
  return null;
}
// prettier-ignore
function resolveImportSpec(root: string, importer: string, spec: string, nodes: Map<string, TestGraphNode>, archonExports: Map<string, PkgExportMap>): string | null {
  const clean = spec.split(/[?#]/)[0];
  if (clean.startsWith('./') || clean.startsWith('../')) return resolveCandidate(root, nodes, posix.join(posix.dirname(importer), clean), false);
  if (!clean.startsWith('@archon/')) return null;
  const parts = clean.split('/'), sub = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.', exp = archonExports.get(`${parts[0]}/${parts[1]}`);
  if (exp) {
    const exactTarget = exp.exact.get(sub);
    if (exactTarget) { const h = resolveCandidate(root, nodes, posix.join(exp.pkgDir, exactTarget), true); if (h) return h; }
    for (const w of exp.wildcards) {
      if (sub.startsWith(w.prefix) && sub.endsWith(w.suffix)) {
        const h = resolveCandidate(root, nodes, posix.join(exp.pkgDir, w.target.replace('*', sub.slice(w.prefix.length, sub.length - w.suffix.length))), true);
        if (h) return h;
      }
    }
  }
  return resolveCandidate(root, nodes, parts.length > 2 ? `packages/${parts[1]}/src/${parts.slice(2).join('/')}` : `packages/${parts[1]}/src`, true);
}
// prettier-ignore
const isFixtureTarget = (t: string): boolean => !GLOBAL_CONFIG_RE.test(t) && (FIXTURE_DIR_RE.test(t) || (!CODE_LOADERS[extname(t)] && DATA_FILE_RE.test(t)));
// prettier-ignore
function scanLiteralDeps(relPath: string, text: string, nodes: Map<string, TestGraphNode>, add: (t: string) => void): void {
  const tryAdd = (c: string, filter?: (t: string) => boolean, localOnly = false) => {
    const n = c.replace(/[./]+$/, '');
    if (!n) return;
    const emit = (t: string) => { if (!filter || filter(t)) add(t); };
    if (c.startsWith('./') || c.startsWith('../')) { const t = posix.normalize(posix.join(posix.dirname(relPath), n)); if (!t.startsWith('..') && nodes.has(t)) emit(t); return; }
    if (!localOnly && nodes.has(n)) { emit(n); return; }
    for (let dir = posix.dirname(relPath); dir !== '.'; dir = posix.dirname(dir)) {
      const candidate = posix.join(dir, n);
      if (nodes.has(candidate)) { emit(candidate); return; }
      if (localOnly) return;
    }
  };
  const src = relPath.startsWith('wetamp/src/'),
    prev = (i: number) => text.slice(Math.max(0, i - 60), i),
    allowSrcScript = (target: string, i: number) => !src || !target.startsWith('wetamp/scripts/') || /require|import/i.test(prev(i));
  for (const m of text.matchAll(LITERAL_DEP_RE)) {
    if (m[1]) tryAdd(m[1], target => allowSrcScript(target, m.index) && (!src || !target.startsWith('wetamp/hooks/') || /require/i.test(prev(m.index))));
    else if (m[2]) tryAdd(`templates/.archon/scripts/${m[2]}`);
    else if (m[3] === 'tiers.json') tryAdd('tiers.json');
    else if (m[3] === 'rules.json') tryAdd('.superagent/rules.json');
  }
  for (const m of text.matchAll(FIXTURE_LITERAL_RE)) {
    const ok = (target: string) => isFixtureTarget(target) && allowSrcScript(target, m.index);
    if (m[2]) tryAdd(m[2], ok);
    else if (m[3]) tryAdd(m[3], ok, !m[3].includes('/'));
  }
  if (relPath.endsWith('.sh')) for (const m of text.matchAll(/SCRIPT_DIR\/([\w.-]+)/g)) tryAdd(`${posix.dirname(relPath)}/${m[1]}`);
}
// prettier-ignore
export function buildTestDependencyGraph(repoRoot: string): TestDependencyGraph {
  const root = resolve(repoRoot), realRoot = tryRealpath(root), files: string[] = [];
  walkDir(root, '', files);
  const nodes = new Map<string, TestGraphNode>(), archonExports = loadArchonExports(root), queue: { rel: string; readText: () => string }[] = [];
  const registerFile = (rel: string): void => {
    if (nodes.has(rel)) return;
    const abs = join(root, rel), ext = extname(rel), imports: string[] = [], importedBy: string[] = [];
    let hash: string | null = null;
    nodes.set(rel, {
      relPath: rel,
      get sha256() { return (hash ??= sha256(readFileSync(abs))); },
      get imports() { linkDependencies(); return imports; },
      get importedBy() { linkDependencies(); return importedBy; },
    });
    if (CODE_LOADERS[ext] !== undefined || ext === '.sh') queue.push({ rel, readText: () => { const buf = readFileSync(abs); hash ??= sha256(buf); return buf.toString('utf8'); } });
  };
  for (const rel of [...new Set(files)].sort()) registerFile(rel);

  // 文件内容与哈希按需读取并缓存，只有查询依赖边时才解析导入。
  let linked = false;
  function linkDependencies(): void {
    if (linked) return;
    linked = true;
    for (const { rel, readText } of queue) {
      const node = nodes.get(rel);
      if (!node) continue;
      const text = readText(), deps = new Set<string>(), loader = CODE_LOADERS[extname(rel)];
      const addDep = (t: string) => {
        if (t === rel) return;
        if (!nodes.has(t) && t.startsWith('packages/') && isFilePath(join(root, t))) registerFile(t);
        if (nodes.has(t)) deps.add(t);
      };
      if (loader !== undefined) {
        const code = text.startsWith('#!') ? text.replace(/^#![^\r\n]*(?:\r?\n|$)/, '\n') : text;
        try { for (const imp of TRANSPILERS[loader].scanImports(code)) { const r = resolveImportSpec(root, rel, imp.path, nodes, archonExports); if (r) addDep(r); } }
        catch { /* 跳过负面语法契约用例 */ }
      }
      scanLiteralDeps(rel, text, nodes, addDep);
      node.imports.push(...[...deps].sort());
      for (const dep of node.imports) nodes.get(dep)?.importedBy.push(rel);
    }
    for (const n of nodes.values()) n.importedBy.sort();
    queue.length = 0;
  }

  const allSorted = [...nodes.keys()].sort(), testFiles = allSorted.filter(f => TEST_FILE_RE.test(f)), testFileSet = new Set(testFiles);
  const lockSha = sha256(allSorted.filter(f => GLOBAL_CONFIG_RE.test(f)).flatMap(f => { const n = nodes.get(f); return n ? [`${f}\0${n.sha256}`] : []; }).join('\n'));
  const inputsCache = new Map<string, string[]>(), merkleCache = new Map<string, string>();
  let tcMerkleCache: string | null = null;

  const normalizeRelPath = (p: string): string => {
    if (!p) return '';
    let rel = toPosix(p);
    if (isAbsolute(p)) { const abs = resolve(p); rel = toPosix(relative(realRoot !== root && (abs === realRoot || abs.startsWith(`${realRoot}/`)) ? realRoot : root, abs)); }
    rel = rel.replace(/^\.\//, '').replace(/\/+$/, '');
    if (nodes.has(rel)) return rel;
    if (rel && !rel.startsWith('..') && !existsSync(join(root, rel))) {
      const matches = allSorted.filter(file => file.endsWith('/' + rel));
      if (matches.length === 1) return matches[0];
    }
    return rel;
  };
  const testInputs = (testRelPath: string): string[] => {
    const start = normalizeRelPath(testRelPath), cached = inputsCache.get(start);
    if (cached) return cached;
    if (!nodes.has(start)) return [];
    const seen = new Set<string>([start]), bfs = [start];
    for (const cur of bfs) for (const dep of nodes.get(cur)?.imports ?? []) if (!seen.has(dep)) { seen.add(dep); bfs.push(dep); }
    const sorted = [...seen].sort();
    inputsCache.set(start, sorted);
    return sorted;
  };
  const testMerkleRoot = (testRelPath: string): string => {
    const start = normalizeRelPath(testRelPath), cached = merkleCache.get(start);
    if (cached) return cached;
    const inputs = testInputs(start), h = createHash('sha256').update(`test-merkle-v1\0${lockSha}\0${start}\n`);
    if (inputs.length > 0) for (const f of inputs) { const n = nodes.get(f); if (n) h.update(`${f}\0${n.sha256}\n`); }
    else if (start && isFilePath(join(root, start))) h.update(`${start}\0${sha256(readFileSync(join(root, start)))}\n`);
    else h.update(`missing\0${start}\n`);
    const digest = h.digest('hex');
    merkleCache.set(start, digest);
    return digest;
  };
  const typecheckMerkleRoot = (): string => {
    if (tcMerkleCache) return tcMerkleCache;
    const h = createHash('sha256').update(`typecheck-merkle-v1\0${lockSha}\n`);
    for (const f of allSorted) { const n = nodes.get(f); if (n && TYPECHECK_EXT_RE.test(f)) h.update(`${f}\0${n.sha256}\n`); }
    return (tcMerkleCache = h.digest('hex'));
  };
  const affectedTests = (changedPaths: string[], options?: AffectedTestsOptions): string[] => {
    const normPaths = changedPaths.map(normalizeRelPath).filter(Boolean);
    const filterHeavy = (list: string[]) => (options?.excludeHeavyMutations ? list.filter(f => !HEAVY_MUTATION_RE.test(f)) : list);
    if (normPaths.some(p => GLOBAL_CONFIG_RE.test(p) && !p.includes('/'))) return filterHeavy([...testFiles]);
    const seen = new Set<string>(), bfs: string[] = [], impacted = new Set<string>();
    for (const p of normPaths) {
      if (GLOBAL_CONFIG_RE.test(p)) { const prefix = `${posix.dirname(p)}/`; for (const f of testFiles) if (f.startsWith(prefix)) impacted.add(f); }
      if (nodes.has(p) && !seen.has(p)) { seen.add(p); bfs.push(p); }
    }
    for (const cur of bfs) {
      if (testFileSet.has(cur)) impacted.add(cur);
      for (const parent of nodes.get(cur)?.importedBy ?? []) if (!seen.has(parent)) { seen.add(parent); bfs.push(parent); }
    }
    return filterHeavy([...impacted].sort());
  };
  return { repoRoot: root, nodes, testFiles, lockSha, normalizeRelPath, testInputs, testMerkleRoot, typecheckMerkleRoot, affectedTests };
}

// ── 支柱二：全局内容寻址 Test CAS ──
// prettier-ignore
export const resolveGlobalTestCasDir = (env: NodeJS.ProcessEnv = process.env): string | null => resolveCachePath(env, 'SUPERAGENT_TEST_CAS_DIR', 'test-cas');
// prettier-ignore
export function sanitizeCasEnvFingerprint(env: NodeJS.ProcessEnv = process.env): string {
  const entries: [string, string][] = [];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k === 'NODE_ENV' || k === 'TZ' || k === 'CI' || k === 'NODE_OPTIONS' || k === 'BUN_INSTALL' || ['BUN_CONFIG_', 'SA_TEST_', 'SCENARIO_', 'SUPERAGENT_ALLOW_', 'SA_ACCEPT_'].some(prefix => k.startsWith(prefix))) entries.push([k, v]);
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  return sha256(JSON.stringify(['env-fp-v1', process.platform, process.arch, Bun.version, entries]));
}
// prettier-ignore
function splitShellWords(input: string): string[] | null {
  const out: string[] = [];
  let cur = '', quote: '"' | "'" | null = null, hasToken = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === '\\' && i + 1 < input.length) cur += input[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") { quote = ch; hasToken = true; }
    else if (ch === '\\' && i + 1 < input.length) { cur += input[++i]; hasToken = true; }
    else if (/\s/.test(ch)) { if (hasToken) { out.push(cur); cur = ''; hasToken = false; } }
    else { cur += ch; hasToken = true; }
  }
  return quote ? null : (hasToken && out.push(cur), out);
}
// prettier-ignore
interface ParsedCommandDetails extends ParsedCacheableCommand { inWetamp: boolean; timeoutArgs: string[]; }
// prettier-ignore
const shellQuoteArg = (s: string): string => (/^[A-Za-z0-9_./:=+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
// prettier-ignore
function parseCheckCommandDetails(cmd: string, repoRoot: string): ParsedCommandDetails | null {
  let rest = cmd.trim(), inWetamp = false;
  if (!rest) return null;
  const cdMatch = /^cd\s+(?:wetamp|'wetamp'|"wetamp")\s*&&\s*(.+)$/.exec(rest);
  if (cdMatch) { inWetamp = true; rest = cdMatch[1].trim(); }
  if (/[|;&`<>()\r\n]|\$\(/.test(rest)) return null;
  const tokens = splitShellWords(rest);
  if (tokens?.[0] !== 'bun' || tokens.length < 2) return null;
  if (tokens.length === 3 && tokens[1] === 'run' && tokens[2] === 'type-check') return { kind: 'type-check', testRelPaths: [], extraArgs: [], inWetamp, timeoutArgs: [] };
  if (tokens[1] !== 'test') return null;

  const root = resolve(repoRoot), cwd = inWetamp ? join(root, 'wetamp') : root;
  const extraArgs: string[] = [], timeoutArgs: string[] = [], testRelPaths: string[] = [], seen = new Set<string>();
  for (let i = 2; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '--timeout') { const v = tokens[++i]; if (!v || !/^\d+$/.test(v)) return null; timeoutArgs.push('--timeout', v); continue; }
    if (tok.startsWith('--timeout=')) { if (!/^\d+$/.test(tok.slice(10))) return null; timeoutArgs.push(tok); continue; }
    if (tok === '-t' || tok === '--test-name-pattern') { const v = tokens[++i]; if (!v) return null; extraArgs.push(tok, v); continue; }
    if (tok.startsWith('-t=') || tok.startsWith('--test-name-pattern=')) { const eq = tok.indexOf('='), v = tok.slice(eq + 1); if (!v) return null; extraArgs.push(tok.slice(0, eq), v); continue; }
    if (tok === '--bail') { extraArgs.push(i + 1 < tokens.length && /^\d+$/.test(tokens[i + 1]) ? `--bail=${tokens[++i]}` : '--bail'); continue; }
    if (tok.startsWith('--bail=')) { if (!/^\d+$/.test(tok.slice(7))) return null; extraArgs.push(tok); continue; }
    if (tok.startsWith('-') || /[*?[\]]/.test(tok) || !tok.endsWith('.test.ts')) return null;
    const abs = resolve(cwd, tok), rel = toPosix(relative(root, abs));
    if (rel.startsWith('..') || !isFilePath(abs)) return null;
    if (!seen.has(rel)) { seen.add(rel); testRelPaths.push(rel); }
  }
  return testRelPaths.length > 0 ? { kind: 'bun-test', testRelPaths, extraArgs, inWetamp, timeoutArgs } : null;
}
// prettier-ignore
export function parseCacheableCheckCommand(cmd: string, repoRoot: string): ParsedCacheableCommand | null {
  const parsed = parseCheckCommandDetails(cmd, repoRoot);
  return parsed ? { kind: parsed.kind, testRelPaths: parsed.testRelPaths, extraArgs: parsed.extraArgs } : null;
}

type CasKind = 'test' | 'type-check' | 'acceptance';
// prettier-ignore
interface CasPayload { v: 1; kind: CasKind; key: string; duration_ms: number; recorded_at: string; }
// prettier-ignore
const resolveCasDirOpt = (o?: CasOptions): string | null => o && 'casDir' in o ? (o.casDir ? resolve(o.casDir) : null) : resolveGlobalTestCasDir(o?.env);
// prettier-ignore
function getCasKey(casDir: string, create: boolean): Buffer | null {
  const keyPath = join(casDir, '.key');
  if (!existsSync(keyPath)) {
    if (!create) return null;
    mkdirSync(casDir, { recursive: true });
    const tmp = join(casDir, `.key-${randomBytes(16).toString('hex')}`);
    writeFileSync(tmp, randomBytes(32), { mode: 0o600, flag: 'wx' });
    try { linkSync(tmp, keyPath); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; } finally { try { unlinkSync(tmp); } catch { /* 忽略 */ } }
  }
  try { const k = readFileSync(keyPath); return k.length === 32 ? k : null; } catch { return null; }
}
// prettier-ignore
function readSignedCas(casDir: string | null, kind: CasKind, key: string): { hit: boolean; key: string; duration_ms: number } {
  const miss = { hit: false, key, duration_ms: 0 }, entryPath = casDir ? join(casDir, `${key}.json`) : '';
  const hmacKey = casDir && existsSync(entryPath) ? getCasKey(casDir, false) : null;
  if (!hmacKey) return miss;
  try {
    const raw = JSON.parse(readFileSync(entryPath, 'utf8')) as { payload?: CasPayload; mac?: unknown }, p = raw.payload;
    if (p?.v !== 1 || p.kind !== kind || p.key !== key || typeof p.duration_ms !== 'number' || !Number.isFinite(p.duration_ms) || p.duration_ms < 0 || typeof raw.mac !== 'string' || !/^[0-9a-f]{64}$/.test(raw.mac)) return miss;
    const expected = createHmac('sha256', hmacKey).update(JSON.stringify(p)).digest(), actual = Buffer.from(raw.mac, 'hex');
    return actual.length === expected.length && timingSafeEqual(actual, expected) ? { hit: true, key, duration_ms: p.duration_ms } : miss;
  } catch { return miss; }
}
// prettier-ignore
function writeSignedCas(casDir: string | null, kind: CasKind, key: string, durationMs: number): boolean {
  const hmacKey = casDir ? getCasKey(casDir, true) : null;
  if (!casDir || !hmacKey) return false;
  const payload: CasPayload = { v: 1, kind, key, duration_ms: Math.max(0, Math.round(Number.isFinite(durationMs) ? durationMs : 0)), recorded_at: new Date().toISOString() };
  atomicWriteFile(join(casDir, `${key}.json`), JSON.stringify({ payload, mac: createHmac('sha256', hmacKey).update(JSON.stringify(payload)).digest('hex') }));
  return true;
}
// prettier-ignore
const buildTestFileKey = (g: TestDependencyGraph, p: string, o?: CasOptions): string => { const n = g.normalizeRelPath(p); return sha256(JSON.stringify(['test-cas-v1', n, g.testMerkleRoot(n), sanitizeCasEnvFingerprint(o?.env), o?.extraArgs ?? []])); };
// prettier-ignore
const buildTypecheckKey = (g: TestDependencyGraph, o?: CasOptions): string => sha256(JSON.stringify(['typecheck-cas-v1', g.typecheckMerkleRoot(), sanitizeCasEnvFingerprint(o?.env)]));
// prettier-ignore
export const lookupTestFileCas = (graph: TestDependencyGraph, testRelPath: string, options?: CasOptions): { hit: boolean; key: string; duration_ms: number } => readSignedCas(resolveCasDirOpt(options), 'test', buildTestFileKey(graph, testRelPath, options));
// prettier-ignore
export const recordTestFileCas = (graph: TestDependencyGraph, testRelPath: string, durationMs: number, options?: CasOptions): boolean => writeSignedCas(resolveCasDirOpt(options), 'test', buildTestFileKey(graph, testRelPath, options), durationMs);
// prettier-ignore
function testCommand(graph: TestDependencyGraph, parsed: ParsedCommandDetails, files: string[]): string {
    const cmdCwd = parsed.inWetamp ? join(graph.repoRoot, 'wetamp') : graph.repoRoot;
    const cmdArgs = ['bun', 'test', ...parsed.timeoutArgs, ...parsed.extraArgs, ...files.map(rel => toPosix(relative(cmdCwd, join(graph.repoRoot, rel))))].map(shellQuoteArg).join(' ');
    return parsed.inWetamp ? `cd wetamp && ${cmdArgs}` : cmdArgs;
}

export function planUncachedCommandBatches(
  graph: TestDependencyGraph,
  cmd: string,
  options?: CasOptions
): string[] | null {
  const parsed = parseCheckCommandDetails(cmd, graph.repoRoot);
  if (parsed?.kind !== 'bun-test' || parsed.extraArgs.some(arg => arg.startsWith('--bail')))
    return null;
  const misses = lookupCommandCas(graph, cmd, options)?.uncachedTestRelPaths;
  if (!misses || misses.length < 2) return null;
  const timings = loadTestTimings(resolveTestTimingsPath(options?.env));
  const batches = planLptTestBatches(misses, timings, {
    maxWorkers: 3,
    singleBatchThresholdMs: 8000,
    defaultDurationMs: 3000,
  });
  return batches.length > 1 ? batches.map(batch => testCommand(graph, parsed, batch.files)) : null;
}

export function lookupCommandCas(
  graph: TestDependencyGraph,
  cmd: string,
  options?: CasOptions
): CommandCasLookup | null {
  const parsed = parseCheckCommandDetails(cmd, graph.repoRoot);
  if (!parsed) return null;
  if (parsed.kind === 'type-check') {
    const r = readSignedCas(
      resolveCasDirOpt(options),
      'type-check',
      buildTypecheckKey(graph, options)
    );
    return {
      hit: r.hit,
      duration_ms: r.duration_ms,
      keys: [r.key],
      cachedCount: r.hit ? 1 : 0,
      totalCount: 1,
      uncachedTestRelPaths: [],
      uncachedCmd: null,
    };
  }
  const extraArgs = [...parsed.extraArgs, ...(options?.extraArgs ?? [])],
    results = parsed.testRelPaths.map(f => lookupTestFileCas(graph, f, { ...options, extraArgs }));
  const uncachedTestRelPaths = parsed.testRelPaths.filter((_, i) => !results[i].hit),
    totalCount = parsed.testRelPaths.length,
    cachedCount = totalCount - uncachedTestRelPaths.length,
    hit = cachedCount === totalCount;
  let uncachedCmd: string | null = null;
  if (cachedCount > 0 && cachedCount < totalCount) {
    uncachedCmd = testCommand(graph, parsed, uncachedTestRelPaths);
  }
  return {
    hit,
    duration_ms: hit ? results.reduce((s, r) => s + r.duration_ms, 0) : 0,
    keys: results.map(r => r.key),
    cachedCount,
    totalCount,
    uncachedTestRelPaths,
    uncachedCmd,
  };
}
// prettier-ignore
export function recordCommandCas(graph: TestDependencyGraph, cmd: string, durationMs: number, options?: CasOptions): boolean {
  const parsed = parseCacheableCheckCommand(cmd, graph.repoRoot);
  if (!parsed) return false;
  if (parsed.kind === 'type-check') return writeSignedCas(resolveCasDirOpt(options), 'type-check', buildTypecheckKey(graph, options), durationMs);
  const casDir = resolveCasDirOpt(options);
  if (!casDir) return false;
  const extraArgs = [...parsed.extraArgs, ...(options?.extraArgs ?? [])], perFileMs = Math.max(0, Math.round(durationMs / parsed.testRelPaths.length));
  return parsed.testRelPaths.every(f => recordTestFileCas(graph, f, perFileMs, { ...options, casDir, extraArgs }));
}
// prettier-ignore
export function filterUncachedTests(graph: TestDependencyGraph, testRelPaths: string[], options?: CasOptions): { hitFiles: string[]; missFiles: string[] } {
  const hitFiles: string[] = [], missFiles: string[] = [];
  for (const p of testRelPaths) { const n = graph.normalizeRelPath(p); (lookupTestFileCas(graph, n, options).hit ? hitFiles : missFiles).push(n); }
  return { hitFiles, missFiles };
}
// prettier-ignore
function buildAcceptanceKey(graph: TestDependencyGraph, options?: AcceptanceReceiptOptions): { key: string; scriptPresent: boolean } {
  const scriptRel = graph.normalizeRelPath(options?.acceptanceScriptRelPath ?? 'wetamp/scripts/engine-acceptance.sh');
  const coreRel = graph.normalizeRelPath(options?.coreTestRelPath ?? 'wetamp/tests/scenarios/scenario-core.test.ts');
  const scriptAbs = join(graph.repoRoot, scriptRel), scriptPresent = isFilePath(scriptAbs);
  const scriptSha = scriptPresent ? sha256(readFileSync(scriptAbs)) : 'missing';
  return { key: sha256(JSON.stringify(['acceptance-receipt-v1', scriptRel, scriptSha, graph.typecheckMerkleRoot(), coreRel, graph.testMerkleRoot(coreRel), sanitizeCasEnvFingerprint(options?.env)])), scriptPresent };
}
// prettier-ignore
export const lookupAcceptanceReceiptCas = (graph: TestDependencyGraph, options?: AcceptanceReceiptOptions): { hit: boolean; key: string; duration_ms: number } => { const { key, scriptPresent } = buildAcceptanceKey(graph, options); return scriptPresent ? readSignedCas(resolveCasDirOpt(options), 'acceptance', key) : { hit: false, key, duration_ms: 0 }; };
// prettier-ignore
export const recordAcceptanceReceiptCas = (graph: TestDependencyGraph, durationMs: number, options?: AcceptanceReceiptOptions): boolean => { const { key, scriptPresent } = buildAcceptanceKey(graph, options); return scriptPresent ? writeSignedCas(resolveCasDirOpt(options), 'acceptance', key, durationMs) : false; };

// ── 支柱三：JUnit 耗时采集与 LPT 动态装箱 ──
// prettier-ignore
export const resolveTestTimingsPath = (env: NodeJS.ProcessEnv = process.env): string | null => resolveCachePath(env, 'SUPERAGENT_TEST_TIMINGS_PATH', 'test-timings.json');
// prettier-ignore
export function loadTestTimings(timingsPath: string | null): Record<string, number> {
  if (!timingsPath || !existsSync(timingsPath)) return {};
  try {
    const raw = JSON.parse(readFileSync(timingsPath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = Math.round(v);
    return out;
  } catch { return {}; }
}
// prettier-ignore
function normalizeJunitFile(raw: string, repoRoot?: string): string {
  let rel = toPosix(raw.trim());
  if (repoRoot && isAbsolute(raw)) { const root = resolve(repoRoot), real = tryRealpath(root), abs = resolve(raw); rel = toPosix(relative(real !== root && abs.startsWith(`${real}/`) ? real : root, abs)); }
  rel = rel.replace(/^\.\//, '');
  if (repoRoot && !rel.startsWith('wetamp/') && !rel.startsWith('..') && !existsSync(join(repoRoot, rel)) && existsSync(join(repoRoot, 'wetamp', rel))) return `wetamp/${rel}`;
  return rel;
}
// prettier-ignore
export function parseJunitTimingsXml(xml: string, repoRoot?: string): Record<string, number> {
  const parser = xml.trim() ? (Bun as unknown as { XML?: { parse(v: string): unknown } }).XML : undefined;
  if (!parser) return {};
  let parsed: Record<string, unknown>;
  try { parsed = parser.parse(xml) as Record<string, unknown>; } catch { return {}; }
  const rootSuites = asRecordList((parsed.testsuites as Record<string, unknown> | undefined)?.testsuite ?? parsed.testsuite);
  const directMs = new Map<string, number>(), summedSec = new Map<string, number>();
  const visitSuite = (suite: Record<string, unknown>, inheritedFile?: string): void => {
    const fileAttr = typeof suite['@file'] === 'string' && suite['@file'] ? suite['@file'] : undefined;
    const nameFile = typeof suite['@name'] === 'string' && suite['@name'].endsWith('.test.ts') ? suite['@name'] : undefined;
    const rawFile = fileAttr ?? nameFile ?? inheritedFile, normFile = rawFile ? normalizeJunitFile(rawFile, repoRoot) : undefined;
    const timeSec = suite['@time'] !== undefined && suite['@time'] !== '' ? Number(suite['@time']) : Number.NaN;
    if (normFile && Number.isFinite(timeSec) && timeSec >= 0) { directMs.set(normFile, Math.max(directMs.get(normFile) ?? 0, Math.round(timeSec * 1000))); return; }
    for (const child of asRecordList(suite.testsuite)) visitSuite(child, normFile);
    for (const tc of asRecordList(suite.testcase)) {
      const f = typeof tc['@file'] === 'string' && tc['@file'] ? normalizeJunitFile(tc['@file'], repoRoot) : normFile;
      const t = tc['@time'] !== undefined && tc['@time'] !== '' ? Number(tc['@time']) : Number.NaN;
      if (f && Number.isFinite(t) && t >= 0) summedSec.set(f, (summedSec.get(f) ?? 0) + t);
    }
  };
  for (const s of rootSuites) visitSuite(s);
  const out: Record<string, number> = {};
  for (const [f, sec] of summedSec) out[f] = Math.round(sec * 1000);
  for (const [f, ms] of directMs) out[f] = ms;
  return out;
}
// prettier-ignore
export function updateTestTimingsFromJunit(junitXmlPath: string, timingsPath: string | null, repoRoot?: string): Record<string, number> {
  const merged = loadTestTimings(timingsPath);
  if (junitXmlPath && existsSync(junitXmlPath)) for (const [k, v] of Object.entries(parseJunitTimingsXml(readFileSync(junitXmlPath, 'utf8'), repoRoot))) merged[k] = v;
  const sorted = Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)));
  if (timingsPath) atomicWriteFile(timingsPath, `${JSON.stringify(sorted, null, 2)}\n`);
  return sorted;
}
// prettier-ignore
export function planLptTestBatches(testRelPaths: string[], timings: Record<string, number> = {}, options?: LptOptions): LptBatch[] {
  const unique = [...new Set(testRelPaths.filter(Boolean))];
  if (unique.length === 0) return [];
  const maxWorkers = Math.max(1, Math.floor(options?.maxWorkers ?? 3)), threshold = options?.singleBatchThresholdMs ?? 15_000, fallback = options?.defaultDurationMs ?? 3_000;
  const map = timings as Partial<Record<string, number>>;
  const items = unique.map(file => { const raw = map[file] ?? map[file.replace(/^wetamp\//, '')] ?? map[`wetamp/${file}`]; return { file, ms: typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : fallback }; });
  const totalMs = items.reduce((s, it) => s + it.ms, 0);
  if (items.length === 1 || totalMs < threshold || maxWorkers <= 1) return [{ files: items.map(it => it.file), estimatedMs: totalMs }];
  items.sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file));
  const bins: LptBatch[] = Array.from({ length: Math.min(maxWorkers, items.length) }, () => ({ files: [], estimatedMs: 0 }));
  for (const it of items) {
    let minIdx = 0;
    for (let i = 1; i < bins.length; i++) if (bins[i].estimatedMs < bins[minIdx].estimatedMs) minIdx = i;
    bins[minIdx].files.push(it.file);
    bins[minIdx].estimatedMs += it.ms;
  }
  return bins.filter(b => b.files.length > 0).sort((a, b) => b.estimatedMs - a.estimatedMs);
}

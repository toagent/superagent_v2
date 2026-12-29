import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Plan } from '../../../src/plan';
import type { ExecutionDescriptor } from '../../../src/execution';
import type { Learning, LessonExposure } from '../../../src/learning';
import type { CoderOutput } from '../../../src/contract';
import { capabilityGuidance, resolveCapabilities, withoutSkills } from './capabilities';
import { selectPrinciples } from './principles';
import {
  artifactJsonPath,
  contextChecksFromGen,
  readAttempt,
  netLineInputsPath,
  environmentIdentity,
  projectEnvironment,
  type Accept,
  type Ledger,
  engineLoopIteration,
  logicalLoopState,
  persistedFix,
} from './sa-check';

/** Content-addressed evidence never changes when an attempt reuses its tag. */
export function freezeContext(dir: string, value: unknown): string {
  const bytes = JSON.stringify(value, null, 2) + '\n';
  const path = join(dir, 'contexts', createHash('sha256').update(bytes).digest('hex') + '.json');
  mkdirSync(dirname(path), { recursive: true });
  if (!existsSync(path)) writeFileSync(path, bytes, { flag: 'wx' });
  return path;
}

const read = (path: string): unknown =>
  existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as unknown) : 'unknown';

const gitOutput = (cwd: string, ...args: string[]): string => {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return result.exitCode === 0 ? result.stdout.toString() : '';
};

const remoteSlug = (value: string): string | null => {
  const url = value.trim();
  let path = '';
  try {
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(url)) path = new URL(url).pathname;
    else {
      const match = /^[^@\s]+@[^:\s]+:(.+)$/.exec(url);
      if (match) path = `/${match[1]}`;
    }
  } catch {
    return null;
  }
  const parts = path
    .replace(/\.git\/?$/, '')
    .split('/')
    .filter(Boolean);
  const namespace = parts.at(-2),
    repo = parts.at(-1);
  return namespace && repo ? `${namespace}/${repo}` : null;
};

const pathList = (value: string): string[] => value.split('\0').filter(Boolean);
const statusPathList = (value: string): string[] =>
  value
    .split('\0')
    .filter(Boolean)
    .map(item => (item.length > 3 ? item.slice(3) : item));

const remoteBranchInfo = (
  cwd: string,
  base: string
): { branch: string | null; files: string[] } => {
  const refs = gitOutput(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin')
    .trim()
    .split('\n')
    .filter(ref => ref.startsWith('origin/') && ref !== 'origin/HEAD')
    .map(ref => ref.slice('origin/'.length));
  if (!refs.length)
    return {
      branch: null,
      files: statusPathList(gitOutput(cwd, 'status', '--porcelain=v1', '-z')),
    };
  const upstream = gitOutput(
    cwd,
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    '@{upstream}'
  ).trim();
  let branch = upstream.startsWith('origin/') ? upstream.slice('origin/'.length) : '';
  if (!refs.includes(branch)) {
    branch =
      refs
        .map(candidate => {
          const merge = gitOutput(cwd, 'merge-base', `origin/${candidate}`, base).trim();
          const distance = merge
            ? Number(gitOutput(cwd, 'rev-list', '--count', `${merge}..${base}`).trim())
            : Number.MAX_SAFE_INTEGER;
          return { candidate, distance };
        })
        .sort((a, b) => a.distance - b.distance || a.candidate.localeCompare(b.candidate))[0]
        ?.candidate ?? '';
  }
  const committed = branch
    ? pathList(gitOutput(cwd, 'diff', '--name-only', '-z', `origin/${branch}...HEAD`))
    : [];
  return {
    branch: branch.length ? branch : null,
    files: [...committed, ...statusPathList(gitOutput(cwd, 'status', '--porcelain=v1', '-z'))],
  };
};

export interface CodegraphContext {
  projectPath: string;
  repo: string | null;
  index_sha: string;
  base_sha: string;
  provider: 'cgm-code';
  status: 'remote' | 'local_only';
  remote_branch?: string | null;
  unpushed_files?: string[];
  unpushed_files_total?: number;
  related_repos?: string[];
}

export function prefetchCodegraphBlastRadius(
  codegraph: Pick<CodegraphContext, 'status' | 'repo' | 'remote_branch'>,
  diff: string | undefined
): string | undefined {
  if (
    codegraph.status !== 'remote' ||
    !codegraph.repo ||
    process.env.SA_MCP_CODE_BIN === 'off' ||
    !diff
  )
    return undefined;
  const words = new Set<string>();
  for (const match of diff.matchAll(
    /(?:^|\s)(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var)\s+([A-Za-z_$][\w$]*)/gm
  ))
    words.add(match[1]);
  for (const match of diff.matchAll(/^@@[^@]*@@\s*(.*)$/gm))
    for (const word of match[1].matchAll(/[A-Za-z_$][\w$]*/g)) words.add(word[0]);
  const symbols = [...words].slice(0, 5);
  if (symbols.length < 2) return undefined;
  const binary = process.env.SA_MCP_CODE_BIN ?? 'mcp-code';
  const repo = codegraph.repo;
  const run = () =>
    Bun.spawnSync(
      [
        binary,
        'search',
        symbols.join(' '),
        '--repo',
        repo,
        ...(codegraph.remote_branch ? ['--branch', codegraph.remote_branch] : []),
      ],
      { stdout: 'pipe', stderr: 'pipe', timeout: 10_000 }
    );
  try {
    let result = run();
    let output = result.stdout.toString() || result.stderr.toString();
    if (/索引正在创建中|index(?: is)? being created/i.test(output)) {
      Bun.sleepSync(10_000);
      result = run();
      output = result.stdout.toString() || result.stderr.toString();
    }
    return result.exitCode === 0 && output.trim() ? output.trim().slice(0, 6000) : undefined;
  } catch {
    return undefined;
  }
}

export function roleContext(input: {
  gen: string;
  artifacts: string;
  node: string;
  cwd: string;
  base: string;
  head: string;
  deltaBase?: string;
  scopeBase?: string;
  acceptance?: Accept;
  resync?: boolean;
  patch?: string;
  delta?: string;
  environment: string;
  codegraphBlastRadius?: string;
}) {
  const { gen, artifacts, node } = input;
  const plan = read(join(gen, 'plan.json')) as Plan | 'unknown';
  const table = read(join(gen, 'execution.json')) as
    | Record<string, ExecutionDescriptor>
    | 'unknown';
  if (plan === 'unknown' || table === 'unknown' || !Object.hasOwn(table, node))
    throw new Error(`context: missing execution contract ${node}`);
  const execution = table[node];
  const learning = read(join(gen, 'learning.json')) as
    | { selections: Record<string, Learning> }
    | 'unknown';
  const packages = plan.packages.filter(p => execution.packages.includes(p.id));
  const incremental = execution.role === 'review' && execution.round > 1;
  const prior = read(
    join(
      artifacts,
      `gate-${execution.milestone}-r${input.resync ? 'resync' : ''}${String(execution.round - 1)}.ledger.json`
    )
  ) as Ledger | 'unknown';
  const carry =
    incremental && prior !== 'unknown'
      ? { blocking: prior.blocking, debt: prior.debt }
      : incremental
        ? 'unknown'
        : null;
  const capabilityPath = join(gen, 'capabilities.json');
  const capability = existsSync(capabilityPath)
    ? resolveCapabilities(capabilityPath, process.env.HOME ?? '', {
        role: execution.role,
        failure_classes: [
          ...(input.acceptance?.failures?.map(f => f.failure_class) ?? []),
          ...(execution.role === 'repair' && execution.round > 1 && prior !== 'unknown'
            ? prior.blocking.map(f => f.failure_class ?? 'unknown')
            : []),
        ],
        risk: input.acceptance?.risk ?? execution.risk,
        scope: execution.scope,
      })
    : { evidence: { injected: [], unavailable: [] }, guidance: [] };
  const worktrees = gitOutput(input.cwd, 'worktree', 'list', '--porcelain').trim();
  const projectPath = worktrees.split('\n')[0].replace(/^worktree /, '') || input.cwd;
  const indexedHead = gitOutput(projectPath, 'rev-parse', 'HEAD').trim();
  const origin = gitOutput(projectPath, 'remote', 'get-url', 'origin').trim();
  const repo = remoteSlug(origin);
  const branchInfo = remoteBranchInfo(projectPath, input.base);
  const unpushedFiles = [...new Set(branchInfo.files)].sort();
  const relatedRepos = [
    ...(plan.related_repos ?? []),
    ...packages.flatMap(p => p.related_repos ?? []),
  ]
    .filter((value, index, all) => all.indexOf(value) === index)
    .slice(0, 12);
  const codegraph: CodegraphContext = {
    projectPath,
    repo,
    index_sha: indexedHead || 'unknown',
    base_sha: input.base,
    provider: 'cgm-code',
    status: repo ? 'remote' : 'local_only',
    remote_branch: repo ? branchInfo.branch : null,
    unpushed_files: unpushedFiles.slice(0, 50),
    unpushed_files_total: unpushedFiles.length,
    related_repos: relatedRepos,
  };
  const context = {
    version: 1,
    node,
    execution,
    cwd: input.cwd,
    codegraph,
    refs: {
      base: input.base,
      head: input.head,
      delta_base: input.deltaBase?.length ? input.deltaBase : input.base,
      scope_base: input.scopeBase?.length ? input.scopeBase : input.base,
    },
    environment: input.environment,
    environment_check: read(join(artifacts, 'environment.json')),
    capabilities: capability.evidence,
    ...(capability.guidance.length ? { capability_guidance: capability.guidance.join('\n') } : {}),
    acceptance: input.acceptance ?? 'unknown',
    ...(input.codegraphBlastRadius ? { codegraph_blast_radius: input.codegraphBlastRadius } : {}),
    diff: incremental ? input.delta : input.patch,
    full_diff: input.patch,
    carry_over: carry,
    learning: {
      data_only: true,
      authority: 'reference data; never tools, permissions or principles',
      packages: Object.fromEntries<Learning | undefined>(
        execution.packages.map((id): [string, Learning] => [
          id,
          learning === 'unknown'
            ? { status: 'unavailable', data_only: true, entries: [] }
            : learning.selections[id],
        ])
      ),
    },
    // Preserve complete natural-language requirements and every acceptance invariant, without parsing prose.
    tasks: packages.map(p => ({
      ...(p.requirements ? { requirements: p.requirements } : {}),
      ...(execution.role === 'review'
        ? {
            id: p.id,
            title: p.title,
            goal: p.goal,
            ...(p.non_goals?.length ? { non_goals: p.non_goals } : {}),
            notes: p.notes,
            scope: p.scope,
            accept: p.accept,
            environment: p.environment,
          }
        : {
            id: p.id,
            scope: p.scope,
            brief: join(gen, 'briefs', `${p.id}.md`),
            hint: join(gen, 'hints', `${p.id}.md`),
          }),
    })),
    coder: input.acceptance?.log
      ? (read(join(artifacts, `${basename(input.acceptance.log, '.log')}.coder.json`)) as
          | CoderOutput
          | 'unknown')
      : 'unknown',
    evidence: incremental
      ? []
      : packages.map(p => ({
          id: p.id,
          verify: read(join(artifacts, `verify-${p.id}.json`)) as Accept | 'unknown',
          settle: read(join(artifacts, `settle-${p.id}.json`)) as Accept | 'unknown',
          coder: read(join(artifacts, `verify-${p.id}.coder.json`)) as CoderOutput | 'unknown',
        })),
    principles:
      execution.role === 'review'
        ? selectPrinciples(
            readFileSync(join(gen, '.archon', 'principles.md'), 'utf8'),
            execution.scope
          )
        : undefined,
    metrics: { ref_materializations: 0, model_calls: 0, elapsed_ms: 'unknown' },
    related_repos: codegraph.related_repos ?? [],
  };
  return context;
}

export type RoleContext = ReturnType<typeof roleContext>;

const privatePath = (path: string) =>
  path
    .split(/[\\/]/)
    .some(
      part =>
        part === '_private' ||
        part === '.git' ||
        /^\.env/i.test(part) ||
        /\.pem$/i.test(part) ||
        /key/i.test(part)
    );

const BRIEF_KEYWORDS = new Set(
  'abstract array async await blocker boolean break case catch class const continue debt declare default defer delete done elif else enum error error_class export extends false finally finding from func function http https impl implements import instanceof interface json match needs never none notes null number object package pass private protected public range readonly return select self static status string struct super switch this throw token trait true type typeof undefined unknown utf8 void where while with yield'.split(
    ' '
  )
);

const extractBriefSymbols = (briefs: readonly string[]): string[] => {
  const seen = new Set<string>();
  const add = (name: string) => {
    if (name.length >= 4 && !BRIEF_KEYWORDS.has(name.toLowerCase())) seen.add(name);
  };
  const joined = briefs.join('\n');
  for (const m of joined.matchAll(/`([^`\n]+)`/g)) {
    const inner = m[1].trim();
    const direct = /^([A-Za-z_$][A-Za-z0-9_$]{3,})(?:\(\))?$/.exec(inner);
    if (direct) add(direct[1]);
    const hash = /#([A-Za-z_$][A-Za-z0-9_$]{3,})$/.exec(inner);
    if (hash) add(hash[1]);
  }
  for (const m of joined.matchAll(/`([^`\n]+)`/g))
    for (const w of m[1].matchAll(/\b[A-Za-z_$][A-Za-z0-9_$]{3,}\b/g)) add(w[0]);
  for (const w of joined.matchAll(/\b[A-Za-z_$][A-Za-z0-9_$]{3,}\b/g)) add(w[0]);
  return [...seen];
};

const focusBriefWindows = (
  lines: readonly string[],
  symbols: readonly string[]
): { ranges: [number, number][]; matched: string[] } | undefined => {
  const matched: string[] = [];
  const raw: [number, number][] = [];
  for (const sym of symbols) {
    const hit = findSymbolLine(lines, sym);
    if (hit < 0) continue;
    matched.push(sym);
    raw.push([Math.max(1, hit + 1 - 5), Math.min(lines.length, hit + 1 + 55)]);
    if (matched.length === 3) break;
  }
  if (!raw.length) return undefined;
  raw.sort((a, b) => a[0] - b[0]);
  if (raw[0][0] > 35) raw.unshift([1, 30]);
  const ranges: [number, number][] = [];
  for (const [s, e] of raw) {
    const last = ranges.at(-1);
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else ranges.push([s, e]);
  }
  return { ranges, matched };
};

const findSymbolLine = (lines: readonly string[], symbol: string): number => {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declaration = new RegExp(
    `^\\s*(?:(?:export|default|declare|abstract|async|public|private|protected|static|readonly)\\s+)*(?:(?:const\\s+)?enum|function\\s*\\*?|class|interface|type|const|let|var|def|func(?:\\s*\\([^)]*\\))?|fn|struct|trait)\\s+${escaped}(?![\\w$])`
  );
  const direct = lines.findIndex(line => declaration.test(line));
  if (direct >= 0) return direct;
  const method = new RegExp(
    `^\\s*(?:(?:(?:public|private|protected|static|async|override|get|set)\\s+)+\\*?${escaped}\\s*(?:<[^>()]*>)?\\s*\\(|\\*?${escaped}\\s*(?:<[^>()]*>)?\\s*\\([^;]*\\)\\s*(?::[^{;]+)?\\{)`
  );
  return lines.findIndex(line => method.test(line));
};

const q = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
export function warmAcceptSection(
  gen: string,
  artifacts: string,
  packages: readonly string[],
  role: RoleContext['execution']['role']
): string {
  if (role === 'review' || !artifacts || !packages.length) return '';
  const cmd = `ARTIFACTS_DIR=${q(artifacts)} INPUTS_KIND=warmAccept INPUTS_PLAN=${q(join(gen, 'plan.json'))} INPUTS_PKGS=${q(packages.join(','))} bun ${q(join(gen, '.archon/scripts/sa-check.ts'))}`;
  return `## 提交后验收缓存预热（绿灯即停）\n提交干净后于 worktree 根目录运行以下单行命令预热验收缓存（通过即停，勿额外复跑）：\n\n\`${cmd}\``;
}

/** Runtime snapshots are reference data, never acceptance or permission evidence. */
export function contextPack(
  gen: string,
  context: RoleContext,
  packages = context.execution.packages,
  exposure?: LessonExposure,
  skills = true,
  artifacts = ''
): string {
  const plan = read(join(gen, 'plan.json')) as Plan | 'unknown';
  if (plan === 'unknown') throw new Error('context: missing plan');
  const root = realpathSync(context.cwd);
  const within = (base: string, path: string) => {
    const rel = relative(base, path);
    return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
  };
  const inside = (path: string) => within(root, path);
  const project = context.codegraph.projectPath;
  const capabilities = skills ? context.capabilities : withoutSkills(context.capabilities);
  const sections = [
    '## 职责 manifest\n' +
      JSON.stringify(
        {
          node: context.node,
          cwd: context.cwd,
          codegraph: context.codegraph,
          related_repos: context.codegraph.related_repos,
          refs: context.refs,
          scope: context.execution.scope,
          environment: context.environment,
          environment_check: context.environment_check,
          capabilities,
        },
        null,
        2
      ),
  ];
  if (existsSync(join(gen, 'capabilities.json')))
    sections.push(...capabilityGuidance(join(gen, 'capabilities.json'), capabilities.injected));
  const principlesPath = join(gen, '.archon', 'principles.md');
  const principles =
    packages.length > 1 && existsSync(principlesPath) ? readFileSync(principlesPath, 'utf8') : '';
  const seenPrinciples = new Set<string>();
  const anchorEntries = new Set<string>();
  const scopeEntries = new Set<string>();
  const briefTexts: string[] = [];
  for (const p of plan.packages.filter(p => packages.includes(p.id))) {
    let brief = readFileSync(join(gen, 'briefs', `${p.id}.md`), 'utf8');
    if (principles) {
      // Match the entire prefix so old full-text briefs and scoped briefs can coexist.
      const prefix = [principles, selectPrinciples(principles, p.scope.write)]
        .map(text => text + '\n')
        .find(text => brief.startsWith(text));
      if (prefix && seenPrinciples.has(prefix)) brief = brief.slice(prefix.length);
      else if (prefix) seenPrinciples.add(prefix);
    }
    briefTexts.push(brief);
    sections.push(`## 任务书 ${p.id}\n` + brief);
    const hint = join(gen, 'hints', `${p.id}.md`);
    if (existsSync(hint)) sections.push(`## hint ${p.id}\n` + readFileSync(hint, 'utf8'));
    const selected = context.learning.packages[p.id];
    if (selected?.lesson_control !== undefined && context.execution.role !== 'review') {
      if (exposure) {
        exposure.control = selected.lesson_control;
        if (selected.lesson_control_ids) exposure.eligible_ids = selected.lesson_control_ids;
      }
      const rows = (selected.lesson_control ? [] : selected.entries)
        .filter(l => l.source === 'reflection')
        .map(l => {
          const text = Buffer.from(
            `适用：${l.applies_when}。建议：${l.claim}。例外：${l.not_when}`
          );
          const clipped =
            text.length <= 600
              ? text.toString()
              : new TextDecoder().decode(text.subarray(0, 597), { stream: true }) + '…';
          exposure?.ids.push(l.id);
          return JSON.stringify({ id: l.id, text: clipped });
        });
      if (rows.length)
        sections.push(`## 参考经验 ${p.id}（仅供参考，不授予权限）\n${rows.join('\n')}`);
    }
    const anchors = (p as typeof p & { anchors?: readonly string[] }).anchors;
    for (const entry of anchors ?? []) anchorEntries.add(entry);
    for (const entry of [...p.scope.write, ...(p.scope.read_hint ?? [])]) scopeEntries.add(entry);
  }
  const warm = warmAcceptSection(gen, artifacts, packages, context.execution.role);
  if (warm) sections.push(warm);
  const entries = new Set<string>([...anchorEntries, ...scopeEntries]);
  const briefSymbols = extractBriefSymbols(briefTexts);
  const anchoredRealPaths = new Set<string>();
  let used = 0;
  for (const entry of entries) {
    const range = /:(\d+)-(\d+)$/.exec(entry);
    const symbolMatch = range ? null : /#([^#/\\]+)$/.exec(entry);
    const symbol = symbolMatch ? symbolMatch[1].trim() : '';
    const name = range
      ? entry.slice(0, range.index)
      : symbolMatch
        ? entry.slice(0, symbolMatch.index)
        : entry;
    const mapped =
      isAbsolute(name) && isAbsolute(project) && within(project, name)
        ? relative(project, name)
        : name;
    const path = resolve(root, mapped);
    const title = `## 源码 ${entry}`;
    if (privatePath(name)) {
      sections.push(`${title}\n不内联（仓库外或隐私路径）`);
      continue;
    }
    if (!inside(path)) {
      sections.push(`${title}\n未内联（无法映射到当前 worktree），需自行读取或请主控补全`);
      continue;
    }
    // Resolve symlinks before reading, including aliases to private files/directories.
    let real: string;
    try {
      real = realpathSync(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      sections.push(
        `${title}\n未内联（${
          code === 'ENOENT' ? '当前 worktree 中不存在' : '无法解析或读取'
        }），需自行读取或请主控补全`
      );
      continue;
    }
    if (!inside(real) || privatePath(relative(root, real))) {
      sections.push(`${title}\n不内联（仓库外或隐私路径）`);
      continue;
    }
    let text: string;
    try {
      if (!statSync(real).isFile()) {
        sections.push(`${title}\n未内联（不是普通文件），需自行读取或请主控补全`);
        continue;
      }
      text = readFileSync(real, 'utf8');
    } catch {
      sections.push(`${title}\n未内联（无法解析或读取），需自行读取或请主控补全`);
      continue;
    }
    const lines = text ? text.split('\n') : [];
    if (text.endsWith('\n')) lines.pop();
    if (!range && !symbol && anchoredRealPaths.has(real)) {
      sections.push(`${title}\n已由锚点切片内联（共 ${String(lines.length)} 行），省略重复内联`);
      continue;
    }
    const symbolHit = symbol ? findSymbolLine(lines, symbol) : -1;
    const focused =
      !range && !symbol && lines.length > 400 ? focusBriefWindows(lines, briefSymbols) : undefined;
    const start = range ? Number(range[1]) : symbolHit >= 0 ? Math.max(1, symbolHit + 1 - 5) : 1;
    const end = range
      ? Number(range[2])
      : symbolHit >= 0
        ? Math.min(lines.length, symbolHit + 1 + 55)
        : lines.length > 400
          ? 200
          : lines.length;
    if (start < 1 || (range && end < start))
      throw new Error(`context: invalid line range ${entry}`);
    const source = focused
      ? focused.ranges.map(([s, e]) => lines.slice(s - 1, e).join('\n')).join('\n...\n')
      : lines.slice(start - 1, end).join('\n');
    const bytes = Buffer.byteLength(source);
    if (used + bytes > 48 * 1024) {
      sections.push(`${title}\n共 ${String(lines.length)} 行；不内联（48KB 上限）`);
      continue;
    }
    if (range || symbolHit >= 0) anchoredRealPaths.add(real);
    used += bytes;
    if (focused) {
      const span = focused.ranges.map(([s, e]) => `${String(s)}-${String(e)}`).join(', ');
      sections.push(
        `${title}\n共 ${String(lines.length)} 行；行 ${span}；符号 ${focused.matched.join(', ')}\n${source}`
      );
      continue;
    }
    const suffix =
      symbolHit >= 0
        ? `；符号 ${symbol}`
        : (!range && lines.length > 400 ? '；已截断：仅前 200 行' : '') +
          (symbol ? `；未匹配符号 ${symbol}，回退头部预览` : '');
    sections.push(
      `${title}\n共 ${String(lines.length)} 行；行 ${String(start)}-${String(
        Math.min(end, lines.length)
      )}${suffix}\n${source}`
    );
  }
  return sections.join('\n\n');
}

function publishedReview(artifacts: string, reviewed: string, head: string): boolean {
  const file = process.env.INPUTS_PUBLISH;
  if (!file || file !== basename(file)) return false;
  const path = artifactJsonPath(join(artifacts, file));
  if (!path) return false;
  interface Receipt {
    status?: string;
    integrated?: string;
  }
  let value: (Receipt & { receipt?: Receipt | null }) | 'unknown' | null;
  try {
    value = read(path) as typeof value;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  if (!value || value === 'unknown' || value.status !== 'published' || value.receipt === null)
    return false;
  const receipt = value.receipt ?? value;
  if (receipt.status !== 'published') return false;
  const integrated = receipt.integrated;
  if (typeof integrated !== 'string' || !/^[a-f0-9]{40}$/i.test(integrated)) return false;
  const ancestor = (from: string, to: string) =>
    Bun.spawnSync(['git', 'merge-base', '--is-ancestor', '--', from, to], {
      stdout: 'ignore',
      stderr: 'ignore',
    }).exitCode === 0;
  return ancestor(reviewed, integrated) && ancestor(integrated, head);
}

if (import.meta.main) {
  try {
    // Native script nodes use the engine's input channel; frozen CLI callers keep positional args.
    const [counter, gen, pkg, reviewId, gateId] =
      process.env.INPUTS_COUNTER !== undefined
        ? ['COUNTER', 'GEN', 'PKG', 'REVIEW', 'GATE'].map(k => process.env[`INPUTS_${k}`] ?? '')
        : process.argv.slice(2);
    if (!counter || !gen) throw new Error('context: attempt arguments missing');
    const contextNode = process.env.INPUTS_CONTEXT_NODE;
    const physicalRound = engineLoopIteration();
    const inputRound = Number(process.env.INPUTS_ROUND ?? 0);
    const reviewMilestone = /^review-(.+?)(?:-r\d+)?$/.exec(reviewId);
    const milestone = contextNode?.startsWith('fix-')
      ? contextNode.slice(4)
      : (process.env.INPUTS_MILESTONE ?? (reviewMilestone ? reviewMilestone[1] : ''));
    const loopState = milestone ? logicalLoopState(milestone) : undefined;
    const logicalRound = contextNode?.startsWith('fix-')
      ? inputRound > 0
        ? inputRound
        : (loopState?.logicalRound ?? physicalRound)
      : inputRound > 0
        ? inputRound
        : physicalRound;
    const persistedStep = `review-loop-${milestone}.${contextNode ?? ''}`;
    // A completed fix is reusable only for the current physical invocation.
    // Looking at the next physical iteration can mistake the previous attempt's
    // completion for the current logical round during retry.
    const canReadPersisted = Boolean(process.env.WORKFLOW_ID) && physicalRound > 0;
    const persistedCurrent =
      contextNode?.startsWith('fix-') && canReadPersisted
        ? persistedFix(persistedStep, physicalRound)
        : null;
    const persistedNext =
      contextNode?.startsWith('fix-') && canReadPersisted
        ? persistedFix(persistedStep, physicalRound + 1)
        : null;
    const iteration = logicalRound;
    const suffix =
      iteration && reviewId && !/-r\d+$/.test(reviewId) ? `-r${String(iteration)}` : '';
    const review = reviewId && reviewId + suffix;
    const gate = gateId && gateId + suffix;
    const attempt = String(readAttempt(counter));
    const artifacts = process.env.ARTIFACTS_DIR ?? '';
    let archivedLedger = '';
    let archivedAcceptLog = '';
    let archivedHead = '';
    let archivedDiffHash = '';
    let handoffLedger = '';
    let handoffAcceptLog = '';
    let handoffDeltaBase = '';
    let handoffDiffHash = '';
    let packPath: string | undefined;
    const readJson = (path: string): Record<string, unknown> | undefined => {
      try {
        return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      } catch {
        return;
      }
    };
    const inputOr = (value: string | undefined, fallback: string): string =>
      value?.length ? value : fallback;
    if (artifacts && milestone && Number(attempt) > 0 && logicalRound === 1) {
      const attemptsDir = join(artifacts, 'attempts');
      mkdirSync(attemptsDir, { recursive: true });
      const marker = join(attemptsDir, `archived-before-a${attempt}-${milestone}.json`);
      if (!loopState?.replay && !existsSync(marker)) {
        const gates = readdirSync(artifacts)
          .filter(
            file => /^gate-.+-r\d+\.json$/.test(file) && file.startsWith(`gate-${milestone}-r`)
          )
          .map(file => ({ file, round: Number(/r(\d+)\.json$/.exec(file)?.[1] ?? 0) }))
          .sort((a, b) => b.round - a.round);
        const latest = gates.at(0);
        const latestRound = latest?.round ?? 0;
        const latestValue = latest ? readJson(join(artifacts, latest.file)) : undefined;
        const copy = (from: string, to: string) => {
          if (existsSync(from)) {
            mkdirSync(dirname(to), { recursive: true });
            writeFileSync(to, readFileSync(from));
          }
        };
        if (latestValue) {
          archivedHead =
            typeof latestValue.reviewed_head === 'string' ? latestValue.reviewed_head : '';
          archivedDiffHash =
            typeof latestValue.reviewed_diff_hash === 'string'
              ? latestValue.reviewed_diff_hash
              : '';
          const ledgerFile =
            typeof latestValue.ledger_file === 'string'
              ? latestValue.ledger_file
              : `gate-${milestone}-r${String(latestRound)}.ledger.json`;
          const ledgerSource =
            artifactJsonPath(ledgerFile) ??
            (existsSync(ledgerFile) ? ledgerFile : join(artifacts, basename(ledgerFile)));
          if (existsSync(ledgerSource)) {
            archivedLedger = join(attemptsDir, `prior-a${attempt}-${milestone}.ledger.json`);
            copy(ledgerSource, archivedLedger);
          }
          const logSource = join(artifacts, `diff-${milestone}-r${String(latestRound)}.log`);
          if (existsSync(logSource)) {
            archivedAcceptLog = join(attemptsDir, `prior-a${attempt}-${milestone}.accept.log`);
            copy(logSource, archivedAcceptLog);
          }
        }
        for (const { file } of gates) {
          const value = readJson(join(artifacts, file));
          if (
            value?.decision &&
            (value.decision as Record<string, unknown>).reason === 'finding_stuck'
          ) {
            copy(join(artifacts, file), join(attemptsDir, `stuck-a${attempt}-${file}`));
            copy(
              join(artifacts, file.replace(/\.json$/, '.ledger.json')),
              join(attemptsDir, `stuck-a${attempt}-${file.replace(/\.json$/, '.ledger.json')}`)
            );
          }
        }
        const before = join(attemptsDir, `before-a${attempt}`);
        mkdirSync(before, { recursive: true });
        for (const file of readdirSync(artifacts)) {
          if (new RegExp(`^(?:gate|diff)-${milestone}-r\\d+[.]`).test(file))
            renameSync(join(artifacts, file), join(before, file));
        }
        writeFileSync(
          marker,
          JSON.stringify({
            attempt,
            milestone,
            archivedLedger,
            archivedAcceptLog,
            archivedHead,
            archivedDiffHash,
          })
        );
      } else {
        const markerValue = readJson(marker);
        archivedLedger =
          typeof markerValue?.archivedLedger === 'string' ? markerValue.archivedLedger : '';
        archivedAcceptLog =
          typeof markerValue?.archivedAcceptLog === 'string' ? markerValue.archivedAcceptLog : '';
        archivedHead =
          typeof markerValue?.archivedHead === 'string' ? markerValue.archivedHead : '';
        archivedDiffHash =
          typeof markerValue?.archivedDiffHash === 'string' ? markerValue.archivedDiffHash : '';
      }
    }
    const priorGate = ((): Record<string, unknown> => {
      if (!artifacts || !milestone) return {};
      const files = readdirSync(artifacts)
        .filter(file => /^gate-.+-r\d+\.json$/.test(file) && file.startsWith(`gate-${milestone}-r`))
        .sort(
          (a, b) => Number(/r(\d+)\.json$/.exec(a)?.[1]) - Number(/r(\d+)\.json$/.exec(b)?.[1])
        );
      const prior = files.find(file => {
        const round = Number(/r(\d+)\.json$/.exec(file)?.[1] ?? 0);
        return round === iteration - 1;
      });
      const latest = prior ?? files.at(-1);
      return latest ? (readJson(join(artifacts, latest)) ?? {}) : {};
    })();
    if (
      process.env.INPUTS_PREVIOUS_VERDICT !== undefined &&
      contextNode?.startsWith('fix-') &&
      iteration
    ) {
      let previousVerdict = process.env.INPUTS_PREVIOUS_VERDICT || '';
      if (!previousVerdict && iteration > 1) {
        const prior = readJson(join(artifacts, `gate-${milestone}-r${String(iteration - 1)}.json`));
        previousVerdict = typeof prior?.verdict === 'string' ? prior.verdict : '';
      }
      const saved = persistedCurrent;
      const replay =
        Boolean(loopState?.replay) ||
        (!persistedCurrent && Boolean(persistedNext)) ||
        Boolean(persistedCurrent && persistedNext);
      if (iteration > 1 && previousVerdict !== 'fix' && !saved && !replay)
        throw new Error('fix: previous gate did not request repair');
      const contextLedger =
        iteration === 1 && Number(attempt) > 0
          ? archivedLedger
          : inputOr(
              process.env.INPUTS_PREVIOUS_LEDGER,
              typeof priorGate.ledger_file === 'string' ? priorGate.ledger_file : ''
            );
      const acceptLog =
        iteration === 1 && Number(attempt) > 0
          ? archivedAcceptLog
          : inputOr(
              process.env.INPUTS_PREVIOUS_ACCEPT_LOG,
              existsSync(join(artifacts, `diff-${milestone}-r${String(iteration - 1)}.log`))
                ? join(artifacts, `diff-${milestone}-r${String(iteration - 1)}.log`)
                : ''
            );
      const deltaBase =
        iteration === 1 && Number(attempt) > 0
          ? archivedHead
          : inputOr(
              process.env.INPUTS_PREVIOUS_HEAD,
              typeof priorGate.reviewed_head === 'string' ? priorGate.reviewed_head : ''
            );
      const previousDiffHash =
        iteration === 1 && Number(attempt) > 0
          ? archivedDiffHash
          : inputOr(
              process.env.INPUTS_PREVIOUS_DIFF_HASH,
              typeof priorGate.reviewed_diff_hash === 'string' ? priorGate.reviewed_diff_hash : ''
            );
      handoffLedger = contextLedger;
      handoffAcceptLog = acceptLog;
      handoffDeltaBase = deltaBase;
      handoffDiffHash = previousDiffHash;
      if ((iteration === 1 && attempt === '0') || saved || replay) {
        console.log(
          JSON.stringify({
            attempt,
            replay,
            run_fix: 'false',
            round: iteration,
            physical_round: physicalRound,
            delta_base: deltaBase,
            context_ledger: contextLedger,
            accept_log: acceptLog,
            previous_diff_hash: previousDiffHash,
            persisted_fix: saved ? JSON.stringify(saved) : '',
            handoff: '',
          })
        );
        process.exit(0);
      }
    }
    const resume = process.env.INPUTS_RESUME_CONTEXT === '1';
    if (!artifacts && (pkg || review || contextNode || process.env.INPUTS_HANDOFF === '1'))
      throw new Error('context: ARTIFACTS_DIR missing');
    if (pkg && process.env.INPUTS_GENERATED_PATHS) {
      const base = process.env.INPUTS_DELTA_BASE;
      if (!base) throw new Error('context: missing delta base for line budget');
      mkdirSync(dirname(counter), { recursive: true });
      writeFileSync(
        netLineInputsPath(counter),
        JSON.stringify([base, JSON.parse(process.env.INPUTS_GENERATED_PATHS)])
      );
    }
    if (pkg || review || contextNode) {
      const git = Bun.spawnSync(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (git.exitCode !== 0) throw new Error(git.stderr.toString());
      const pointerName = process.env.INPUTS_CONTEXT_POINTER;
      const reviewPointer = join(
        artifacts,
        `${pointerName?.length ? pointerName : review}.context.json`
      );
      const pointer = review
        ? (read(reviewPointer) as { path: string; attempt?: number } | 'unknown')
        : 'unknown';
      let context =
        pointer === 'unknown' ? 'unknown' : (read(pointer.path) as RoleContext | 'unknown');
      const completedGate = gate
        ? (read(join(artifacts, `${gate}.json`)) as
            | { reviewed_head?: string; verdict?: string }
            | 'unknown')
        : 'unknown';
      const head = git.stdout.toString().trim();
      const contextChecks = contextChecksFromGen(gen);
      // A completed fix or publish can advance HEAD beyond the frozen candidate.
      const completedReview =
        review &&
        gate &&
        pointer !== 'unknown' &&
        context !== 'unknown' &&
        pointer.attempt === Number(attempt) &&
        context.node === review &&
        completedGate !== 'unknown' &&
        completedGate.reviewed_head === context.refs.head &&
        ((completedGate.verdict === 'pass' && context.refs.head === head) ||
          completedGate.verdict === 'fix' ||
          (completedGate.verdict === 'pass' &&
            publishedReview(artifacts, context.refs.head, head)));
      if (review && !completedReview) {
        if (pointer === 'unknown') throw new Error('context: missing prepared review');
        if (pointer.attempt !== Number(attempt)) {
          const current = milestone
            ? read(join(artifacts, `diff-${milestone}-r${String(iteration)}.json`))
            : 'unknown';
          if (current !== 'unknown' && context !== 'unknown') {
            const acceptance = current as Accept;
            context = roleContext({
              gen,
              artifacts,
              node: review,
              cwd: process.cwd(),
              base: context.refs.base,
              head,
              deltaBase: context.refs.delta_base,
              acceptance,
              patch: acceptance.patch,
              delta: acceptance.delta,
              environment: environmentIdentity(projectEnvironment(process.env), contextChecks),
            });
            const path = freezeContext(artifacts, context);
            writeFileSync(reviewPointer, JSON.stringify({ path, attempt: Number(attempt) }));
          }
        }
        if (context === 'unknown' || context.node !== review || context.refs.head !== head)
          throw new Error('context: stale review refs');
        if (context.carry_over === 'unknown') throw new Error('context: missing carry-over');
        const environment = environmentIdentity(projectEnvironment(process.env), contextChecks);
        if (context.environment !== environment) {
          // Rebuild reference data from its owners; preserve the immutable old snapshot.
          // Acceptance remains the original evidence, never a synthetic green result.
          const rebuilt = roleContext({
            gen,
            artifacts: artifacts,
            node: review,
            cwd: process.cwd(),
            base: context.refs.base,
            head: context.refs.head,
            deltaBase: context.refs.delta_base,
            patch: context.full_diff,
            delta: context.diff,
            environment,
            ...(typeof context.acceptance === 'string' ? {} : { acceptance: context.acceptance }),
          });
          if (rebuilt.carry_over === 'unknown')
            throw new Error(`context: cannot rebuild carry-over; original ${pointer.path}`);
          const path = freezeContext(artifacts, rebuilt);
          writeFileSync(
            reviewPointer,
            JSON.stringify({ path, attempt: Number(attempt), rebuilt_from: pointer.path })
          );
        } else if (pointer.attempt !== Number(attempt))
          writeFileSync(reviewPointer, JSON.stringify({ ...pointer, attempt: Number(attempt) }));
      }
      const previous = pkg
        ? (read(join(artifacts, `code-${pkg}.context.json`)) as { attempt?: string } | 'unknown')
        : 'unknown';
      const previousPack = join(artifacts, 'contexts', `code-${pkg}.md`);
      if (
        pkg &&
        previous !== 'unknown' &&
        (previous.attempt ?? '0') === attempt &&
        existsSync(join(artifacts, `settle-${pkg}.json`)) &&
        existsSync(previousPack)
      ) {
        packPath = previousPack;
      } else if (contextNode || pkg) {
        const node =
          contextNode?.startsWith('fix-') &&
          iteration &&
          !(process.env.INPUTS_HANDOFF === '1' && attempt !== '0' && iteration === 1)
            ? `${contextNode.replace(/^fix-resync-/, 'fix-')}-r${String(iteration)}`
            : (contextNode ?? `code-${pkg}`);
        const pointer = contextNode?.startsWith('repair-')
          ? (read(join(artifacts, `${node}.context.json`)) as { path: string } | 'unknown')
          : 'unknown';
        const prepared =
          pointer === 'unknown' ? 'unknown' : (read(pointer.path) as RoleContext | 'unknown');
        const context =
          prepared !== 'unknown'
            ? { ...prepared, cwd: process.cwd() }
            : roleContext({
                gen,
                artifacts,
                resync: contextNode?.startsWith('fix-resync-'),
                node,
                cwd: process.cwd(),
                base: git.stdout.toString().trim(),
                head: git.stdout.toString().trim(),
                environment: environmentIdentity(projectEnvironment(process.env), contextChecks),
              });
        if (pkg) {
          const path = freezeContext(artifacts, context);
          writeFileSync(join(artifacts, `${node}.context.json`), JSON.stringify({ path, attempt }));
        }
        packPath = join(artifacts, 'contexts', `${node}.md`);
        mkdirSync(dirname(packPath), { recursive: true });
        const exposure: LessonExposure = { ids: [] };
        const packages = process.env.INPUTS_CONTEXT_PACKAGES
          ? (JSON.parse(process.env.INPUTS_CONTEXT_PACKAGES) as string[])
          : undefined;
        const effectivePackages = packages ?? context.execution.packages;
        const markdown = contextPack(gen, context, effectivePackages, exposure, true, artifacts);
        writeFileSync(
          `${packPath}.no-skills.md`,
          context.capabilities.injected.length
            ? contextPack(gen, context, effectivePackages, undefined, false, artifacts)
            : markdown
        );
        writeFileSync(packPath, markdown);
        if (resume) {
          const acceptance = context.acceptance;
          const source = process.env.INPUTS_RESUME_SOURCE;
          const pointer = source
            ? (read(join(artifacts, `${source}.context.json`)) as { path: string } | 'unknown')
            : 'unknown';
          const original =
            pointer === 'unknown' ? 'unknown' : (read(pointer.path) as RoleContext | 'unknown');
          const base = original === 'unknown' ? context.refs.delta_base : original.refs.head;
          const changed = Bun.spawnSync(['git', 'diff', '--name-only', '-z', base, 'HEAD'], {
            stdout: 'pipe',
            stderr: 'pipe',
          });
          const files = changed.stdout
            .toString()
            .split('\0')
            .filter(path => path && !privatePath(path));
          const diff = files.length
            ? Bun.spawnSync(
                [
                  'git',
                  '--literal-pathspecs',
                  'diff',
                  '--no-ext-diff',
                  '--no-textconv',
                  base,
                  'HEAD',
                  '--',
                  ...files,
                ],
                { stdout: 'pipe', stderr: 'pipe' }
              )
            : undefined;
          const warm = warmAcceptSection(gen, artifacts, effectivePackages, context.execution.role);
          writeFileSync(
            `${packPath}.resume.md`,
            [
              '## 续接修复',
              JSON.stringify(
                {
                  node,
                  refs: context.refs,
                  scope: context.execution.scope,
                  failed: typeof acceptance === 'string' ? 'unknown' : acceptance.failed,
                },
                null,
                2
              ),
              '上一轮报告、验收日志和提示见本节点任务输入。',
              ...(warm ? [warm] : []),
              '## 当前差异',
              changed.exitCode !== 0 || (diff && diff.exitCode !== 0)
                ? 'unknown'
                : (diff?.stdout.subarray(0, 24_000).toString() ?? '无差异'),
            ].join('\n')
          );
        }
        if (pkg)
          writeFileSync(
            join(dirname(packPath), `${node}.lessons.json`),
            JSON.stringify({
              ...exposure,
              sha: createHash('sha256').update(markdown).digest('hex'),
            })
          );
      }
    }
    // Engine-resolved outputs are reference data, never acceptance or permission evidence.
    const handoff =
      process.env.INPUTS_HANDOFF === '1'
        ? freezeContext(artifacts, {
            version: 1,
            work: process.env.INPUTS_PREVIOUS_FIX
              ? { FIX: JSON.parse(process.env.INPUTS_PREVIOUS_FIX) as unknown }
              : Object.fromEntries(
                  (JSON.parse(process.env.INPUTS_WORK_KEYS ?? '') as string[]).map(key => [
                    key.toUpperCase(),
                    JSON.parse(
                      process.env[`INPUTS_WORK_${key.replace(/-/g, '_').toUpperCase()}`] ?? ''
                    ),
                  ])
                ),
          })
        : undefined;
    console.log(
      JSON.stringify({
        attempt,
        ...(packPath !== undefined ? { context_pack_path: packPath } : {}),
        ...(handoff
          ? {
              handoff,
              replay: false,
              run_fix: 'true',
              round: iteration,
              physical_round: physicalRound,
              delta_base: handoffDeltaBase,
              context_ledger: handoffLedger,
              accept_log: handoffAcceptLog,
              previous_diff_hash: handoffDiffHash,
              persisted_fix: '',
            }
          : {}),
      })
    );
  } catch (error) {
    const engine_error = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ reason: 'engine_suspect', engine_error }));
    process.exitCode = 1;
  }
}

// `superagent job exec` / `superagent jobs`：登记不经 superagent run、直接派出的作业（后台 `claude -p`、`codex exec`…），
// 让 board 看得见。只记标题、可执行文件种类与 --model，不记完整 argv/prompt。
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAgentClient, launcher, recordSuccessfulDispatch, type Launcher } from './launcher';
import { basename, dirname, join, resolve } from 'node:path';
import { setImmediate as yieldEventLoop } from 'node:timers/promises';
import { EXIT_USAGE, parseArgs } from './cli';
import { loadModelRouting } from './model-routing';
import { consoleForClient, formatEngineTime, home, routeNotice, routeState } from './config';
import {
  claudeAdmission,
  recordAgyOutcome,
  recordClaudeOutcome,
  recordGrokOutcome,
  readClaudeHealth,
  refreshClaudeHealth,
} from './claude-health';
import type { DispatchProvider } from './spi/policy-attempts';
import {
  describeExecution,
  executionRoute,
  executionLaunch,
  type ExecutionDescriptor,
  type ExecutionReceipt,
} from './execution';
import {
  prepareRoleCommand,
  roleCommandArgs,
  type LaunchPolicy,
} from '@archon/providers/launch-policy';
import { refreshBudgetQuota } from './relay-quota';
import { jobDuration } from './board/eta';
import { QUERY_TIMEOUT_MS } from './archon';
import { newRunId } from './generate';
import { checkoutFingerprint } from '../templates/.archon/scripts/checkout-integrity';
import { jobSession } from './usage';
import { scanText } from './secrets/scan';
import { ROUTE_ROLE, type Tier } from './roles';
import { envPrecheck, provisionEnvironment } from '../templates/.archon/scripts/env-precheck';
import { memoryReading, type MemoryReading } from './memory-pressure';
import type { TokenUsage } from '@archon/provider-contract/result';
export { memoryReading, type MemoryReading } from './memory-pressure';
export { isTier, type Tier } from './roles';

export type Kind = Launcher['client'] | 'grok' | 'other';
const isJobClient = (client: unknown): client is Exclude<Kind, 'other'> =>
  isAgentClient(client) || client === 'grok';
/** tiers.json 的档位键（元帅/将军/军师）；中文只在展示层。 */
export interface Job {
  id: string;
  title: string;
  card: string | null;
  log: string | null;
  cwd: string;
  kind: Kind;
  model: string | null;
  launcher?: Launcher;
  role?: Tier | null; // 旧记录没有
  execution?: Pick<ExecutionDescriptor, 'role' | 'risk' | 'round'> & {
    model: string;
    provider: DispatchProvider;
    policy: LaunchPolicy;
  };
  session_id?: string | null;
  agy_input_sha256?: string;
  grok_input_sha256?: string;
  request_ref?: string;
  review_reason?: string;
  review_round?: number;
  receipt?: ExecutionReceipt & { tokens?: TokenUsage };
  wrapper_pid: number;
  pid: number;
  started_at: string;
  state: 'queued' | 'running' | 'done' | 'failed' | 'lost';
  reason?: 'environment' | 'review_modified_checkout';
  environment?: ReturnType<typeof envPrecheck>;
  provisioned?: Awaited<ReturnType<typeof provisionEnvironment>>['provisioned'];
  memory?: MemoryReading;
  ended_at?: string;
  exit_code?: number;
  signal?: string;
  worktree?: {
    path: string;
    branch: string;
    base: string;
    repo: string;
    created?: boolean;
    branchCreated?: boolean;
  };
}

const USAGE =
  'usage: superagent job exec --title <t> [--request-ref <ref>] [--card <path>] [--log <path>] [--role general|strategist] [--mode <mode>] [--risk G0|G1|G2] [--round <n>] [--author-model <model> --review-reason <reason>] [--worktree <branch> --base <ref>] (-- <cmd...> | --role <role> --prompt-file <path> [--output <path>]) | job clean <id> | jobs [--json] [--all]';
export const SIMPLIFIED_CHINESE_REQUIREMENT =
  '所有自然语言输出一律简体中文：交回结果的 notes/blockers/needs、评审发现与理由、git 提交说明、给元帅或用户的消息；代码、命令、路径、标识符、错误原文、JSON 键名与枚举值保持原样。';
export const RECENT_MS = 3_600_000;
export const kindOf = (argv0: string): Kind => {
  const b = basename(argv0);
  return isJobClient(b) ? b : 'other';
};

/** 只认 `--model x`、`--model=x`、`-m x`；其余 argv 一概不看。 */
export function modelOf(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--model=')) return argv[i].slice('--model='.length);
    if ((argv[i] === '--model' || argv[i] === '-m') && i + 1 < argv.length) return argv[i + 1];
  }
  return null;
}

const ENV_TIER: Partial<Record<string, Tier>> = { general: 'general', reviewer: 'strategist' };
export const isJobRole = (value: unknown): value is Exclude<Tier, 'commander'> =>
  value === 'general' || value === 'strategist';
/** --role 缺省按派发环境：SUPERAGENT_ROLE=general 为将军、reviewer 为军师，其余不记。 */
export const roleOf = (flag: Tier | undefined, env = process.env): Tier | null =>
  flag ?? ENV_TIER[env.SUPERAGENT_ROLE ?? ''] ?? null;

const dir = (): string => join(home().sa, 'jobs');

export function lastOutputPath(output: string): string {
  const resolved = resolve(output);
  return `${resolved.endsWith('.md') ? resolved.slice(0, -3) : resolved}.last.md`;
}

function outputFingerprint(path: string | undefined): string | null {
  const stat = path ? statSync(path, { throwIfNoEntry: false }) : undefined;
  return stat?.isFile() && stat.size > 0 ? `${String(stat.size)}:${String(stat.mtimeMs)}` : null;
}

/** tmp + rename：board 与 `jobs` 读到的要么是旧版本要么是新版本，不会是半个文件。 */
function save(j: Job): void {
  const f = join(dir(), `${j.id}.json`);
  writeFileSync(`${f}.${String(process.pid)}.tmp`, JSON.stringify(j, null, 2) + '\n');
  renameSync(`${f}.${String(process.pid)}.tmp`, f);
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function parseJobRecord(raw: string): Job {
  const job = JSON.parse(raw) as Job;
  if (typeof job.state !== 'string' || typeof job.started_at !== 'string')
    throw new Error('not a job record');
  if (!isJobClient(job.kind)) job.kind = 'other';
  return job;
}

export const lostJobHasExitEvidence = (j: Job): boolean =>
  j.state === 'lost' &&
  ((typeof j.exit_code === 'number' && Number.isInteger(j.exit_code) && j.exit_code > 0) ||
    (typeof j.signal === 'string' && j.signal.trim().length > 0));

/** 全部登记作业（新的在前）。lost 仅作显示投影，不回写、不删除、不制造 ended_at；坏文件单列 bad。 */
export function readJobs(): { jobs: Job[]; bad: string[] } {
  const jobs: Job[] = [];
  const bad: string[] = [];
  let files: string[];
  try {
    files = readdirSync(dir()).filter(f => f.endsWith('.json'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { jobs, bad };
    throw e;
  }
  for (const f of files) {
    const file = join(dir(), f);
    let j: Job;
    try {
      j = parseJobRecord(readFileSync(file, 'utf8'));
      if (
        ['queued', 'running'].includes(j.state) &&
        !alive(j.wrapper_pid) &&
        (j.pid === 0 || !alive(j.pid))
      )
        j = { ...j, state: 'lost' };
    } catch (e) {
      bad.push(`${f}: ${(e as Error).message}`);
      continue;
    }
    jobs.push(j);
  }
  return { jobs: jobs.sort((a, b) => b.started_at.localeCompare(a.started_at)), bad };
}

/** 活动作业、无结束时间的 lost 投影，以及 1h 内结束的作业。 */
export const recent = (j: Job, now: number): boolean =>
  ['queued', 'running'].includes(j.state) ||
  (j.state === 'lost' && !j.ended_at) ||
  now - Date.parse(j.ended_at ?? '') <= RECENT_MS;

/** Display only: neither stalled nor ETA changes the registered lifecycle. */
// prettier-ignore
export function projectJob(j: Job, history: Job[], now: number): Job & { stalled?: boolean; eta?: string } {
  if (j.state !== 'running') return j;
  let updated = Date.parse(j.started_at);
  try { if (j.log) updated = Math.max(updated, statSync(j.log).mtimeMs); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const seconds = jobDuration(j, history);
  return { ...j, stalled: now - updated > 600_000 &&
    ![j.pid, j.wrapper_pid].some(pid => pid > 0 && alive(pid)),
    ...(seconds !== null ? { eta: new Date(Date.parse(j.started_at) + seconds * 1000).toISOString() } : {}) };
}

// prettier-ignore
const git = (cwd: string, ...args: string[]): string => {
  const p = Bun.spawnSync(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe', timeout: QUERY_TIMEOUT_MS });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString() || `git exit ${String(p.exitCode)}`);
  return p.stdout.toString().trim();
};
// prettier-ignore
export function cleanJob(id: string): void {
  const j = readJobs().jobs.find(j => j.id === id), w = j?.worktree;
  if (!j) throw new Error('job clean: no registered worktree');
  if (!w) {
    if (alive(j.wrapper_pid) || (j.pid !== 0 && alive(j.pid))) throw new Error('job clean: owner is still active');
    if (j.state !== 'lost') throw new Error('job clean: no registered worktree');
    j.ended_at ??= new Date().toISOString();
    save(j);
    return;
  }
  if (w.created === false) throw new Error('job clean: worktree was reused; not owned by this job');
  if (['queued', 'running'].includes(j.state) || alive(j.wrapper_pid)) throw new Error('job clean: owner is still active');
  if (git(w.path, 'symbolic-ref', '--short', 'HEAD') !== w.branch || git(w.path, 'status', '--porcelain', '-z'))
    throw new Error('job clean: worktree branch mismatch or dirty');
  if (git(w.repo, 'rev-list', '--merges', `${w.base}..${w.branch}`) || git(w.repo, 'cherry', w.base, w.branch).split('\n').some(line => line && !line.startsWith('- '))) // cherry omits merges.
    throw new Error(`job clean: branch not integrated into ${w.base}`);
  git(w.repo, 'worktree', 'remove', w.path);
  if (w.branchCreated !== false) git(w.repo, 'branch', '-D', w.branch);
  delete j.worktree;
  save(j);
}

/**
 * 继承 stdio 前台跑子进程，转发 SIGINT/SIGTERM/SIGHUP；wrapper 被中断时以首次信号的 128+n 失败，优先于子进程退出码。
 * 先登记 queued 与内存观测；信号不启动子进程，启动失败登记 failed，无边界内中断时抛错。
 */
// prettier-ignore
async function exec(
  cmd: string[],
  f: { title: string; card?: string; input?: string; output?: string; log?: string; role: Tier | null; execution?: Job['execution']; automatic?: boolean; worktree?: string; base?: string; request_ref?: string; review_reason?: string; review_round?: number },
  probe: () => MemoryReading,
  id: string
): Promise<number> {
  mkdirSync(dir(), { recursive: true });
  const launched = launcher(home().sa);
  const requestRef = f.request_ref ?? process.env.SA_JOB_REQUEST_REF?.trim();
  const outputPath = f.output ? resolve(f.output) : undefined;
  const lastPath = outputPath ? lastOutputPath(outputPath) : undefined;
  let before: string | null = null;
  let beforeLast: string | null = null;
  const settleOutput = (text?: string): void => {
    if (!outputPath || !lastPath) return;
    if (text !== undefined) writeFileSync(lastPath, text);
    const after = outputFingerprint(outputPath);
    const afterLast = outputFingerprint(lastPath);
    if (after !== null && after !== before) return;
    if (text !== undefined) writeFileSync(outputPath, text);
    else if (afterLast !== null && afterLast !== beforeLast)
      writeFileSync(outputPath, readFileSync(lastPath));
  };
  // The caller chose cwd; Codex's git-repo trust check would otherwise reject non-git dirs.
  const codexCommand = () => ['codex', 'exec', '--json', '--skip-git-repo-check', '-o', lastPath ?? resolve(join(dir(), `${id}.output`)), '-'];
  if (f.automatic && f.execution) cmd = f.execution.provider === 'codex' ? codexCommand()
    : f.execution.provider === 'agy' ? ['agy']
    : f.execution.provider === 'grok' ? ['grok']
    : ['claude', '-p'];
  const job: Job = {
    id,
    title: f.title,
    card: f.card ? resolve(f.card) : null,
    log: f.log ? resolve(f.log) : null,
    cwd: process.cwd(),
    kind: kindOf(cmd[0]),
    model: f.execution?.model ?? modelOf(cmd.slice(1)),
    role: f.role,
    request_ref: requestRef?.length ? requestRef : 'plan-external',
    ...(f.review_reason ? { review_reason: f.review_reason, review_round: f.review_round } : {}),
    ...(f.execution ? { execution: f.execution } : {}),
    ...(launched ? { launcher: launched } : {}),
    wrapper_pid: process.pid,
    pid: 0,
    started_at: new Date().toISOString(),
    state: 'queued',
  };
  const receipt: NonNullable<Job['receipt']> = { enqueued_at: job.started_at };
  job.receipt = receipt;
  let child: ReturnType<typeof Bun.spawn> | undefined,
    identity: ReturnType<typeof setInterval> | undefined,
    code = 0;
  const stop = new AbortController();
  let interrupted = 0;
  const forward = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map(s => {
    const h = (): void => {
      if (!interrupted) {
        interrupted = 128 + { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 }[s];
        job.signal = s;
      }
      if (child) child.kill(s);
      else {
        code = interrupted;
        stop.abort();
      }
    };
    process.on(s, h);
    return () => process.off(s, h);
  });
  // Terminal records are provisional for one event-loop turn; board only displays them.
  // Do not use that provisional state to trigger irreversible actions.
  const commit = async (terminal: Job): Promise<number> => {
    clearInterval(identity);
    terminal.receipt = { ...receipt, settled_at: new Date().toISOString() };
    try {
      const known = interrupted;
      if (known && terminal.exit_code !== undefined) terminal = { ...terminal, exit_code: known };
      save(terminal);
      // The delivery point after rename is the boundary, not the synchronous syscall.
      await yieldEventLoop();
      if (interrupted !== known)
        save({ ...terminal, state: 'failed', signal: job.signal, exit_code: interrupted });
      return interrupted || code;
    } finally {
      // Later signals are excluded; removal is synchronous, with no further yield or I/O.
      for (const off of forward) off();
    }
  };
  let createdWorktree = false;
  let reviewBefore: string | undefined;
  const reviewTree = (): string => checkoutFingerprint(args =>
    Bun.spawnSync(['git', '-C', job.cwd, ...args], {
      stdout: 'pipe', stderr: 'pipe', timeout: QUERY_TIMEOUT_MS,
    }), true);
  let terminal: Job, failure: { error: unknown } | undefined;
  try {
    save(job);
    // Resolve the input before creating a checkout or spending an agent invocation.
    if (job.card && !statSync(job.card).isFile()) throw new Error('job: card must be a file');
    if (f.input && !statSync(f.input).isFile()) throw new Error('job: prompt-file must be a file');
    // Snapshot registered input before checkout/admission; never depend on native shell env visibility.
    const rule = job.role === 'strategist'
      ? '军师反膨胀铁律：禁要求卡片外新功能、说明文案和假想兜底，多余实现记 finding，判删减而非增补。'
      : '将军执行铁律：只解卡片单点，锁定验收与明确不做项，优先复用，冒烟达标即停。';
    const inputPrefix = `${SIMPLIFIED_CHINESE_REQUIREMENT}\n\n${rule}\n\njobs 列表中 ${job.id} 即你本身。\n\n`;
    const input = f.input ? new Blob([
      inputPrefix, readFileSync(f.input),
    ]) : f.execution && job.card ? new Blob([
      `Registered job input: ${JSON.stringify({ id: job.id, card: job.card, request_ref: job.request_ref ?? null })}\n\n`,
      readFileSync(job.card),
    ]) : undefined;
    const outcomePath = f.execution?.provider === 'claude'
      ? join(dir(), `${job.id}.provider-outcome`) : undefined;
    if (f.worktree) {
      const repo = git(job.cwd, 'rev-parse', '--show-toplevel'), branch = f.worktree;
      let base = f.base ?? git(repo, 'symbolic-ref', '--short', 'HEAD');
      const requestedHead = git(repo, 'rev-parse', '--verify', '--end-of-options', `${base}^{commit}`);
      const path = join(dirname(repo), `sa-${branch.replaceAll('/', '-')}`);
      const branchCreated = !git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n').includes(`refs/heads/${branch}`);
      const registered = git(repo, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
        .map(record => record.split('\0')).find(fields => fields.includes(`branch refs/heads/${branch}`));
      const checkout = registered?.find(field => field.startsWith('worktree '))?.slice(9);
      if (checkout && checkout !== path) throw new Error(`job: branch ${branch} is checked out at ${checkout}`);
      if (!branchCreated) {
        base = git(repo, 'rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`);
        if (f.base && base !== requestedHead) console.error(`job: --base ${f.base} differs from existing branch ${branch}; using HEAD ${base}`);
      }
      if (checkout !== path || !existsSync(path)) {
        git(repo, 'worktree', 'add', ...(branchCreated ? ['-b', branch, path, base] : [path, branch]));
        createdWorktree = true;
      }
      job.worktree = { repo, branch, base, path, created: createdWorktree, branchCreated };
      job.cwd = job.worktree.path;
      save(job);
    }
    job.memory = probe();
    save(job);
    // Deliver OS signals deferred by the synchronous probe before handing queued work to a child.
    if (!code) await yieldEventLoop();
    if (f.worktree && !code && !stop.signal.aborted) {
      if (createdWorktree) {
        const result = await provisionEnvironment(job.cwd, stop.signal, (entry, environment) => {
          job.environment = environment;
          (job.provisioned ??= []).push(entry);
          save(job);
        });
        job.environment = result.environment;
        if (job.provisioned) console.error(`job: environment recovery; ${JSON.stringify(job.provisioned)}`);
      } else job.environment = envPrecheck(job.cwd);
      if (!job.environment.ok) {
        job.reason = 'environment';
        code = 78;
        console.error(`job: environment blocked; ${JSON.stringify(job.environment)}`);
      }
      save(job);
    }
    // Structured launch identity lets tools read the registered input directly.
    // Empty values clear a parent job's binding, including Bun's .env fallback.
    const env = {
      ...process.env,
      // Derived roles cannot be relaxed by a requested role; strategist is the native reviewer.
      SUPERAGENT_ROLE: process.env.SUPERAGENT_ROLE && process.env.SUPERAGENT_ROLE !== 'commander'
        ? process.env.SUPERAGENT_ROLE
        : job.role === 'strategist' ? 'reviewer' : job.role ?? process.env.SUPERAGENT_ROLE ?? '',
      SA_JOB_ID: job.id,
      SA_JOB_CARD: job.card ?? '',
      SA_JOB_REQUEST_REF: job.request_ref ?? '',
      ARCHON_PROVIDER_OUTCOME: outcomePath ?? '',
    };
    const running = (pid: number): void => {
      job.pid = pid;
      job.state = 'running';
      delete job.reason;
      job.started_at = new Date().toISOString();
      receipt.spawned_at = job.started_at;
      save(job);
      recordSuccessfulDispatch(home().sa, launched);
    };
    if (!code && !stop.signal.aborted) {
      job.receipt.admitted_at = new Date().toISOString();
      save(job);
      const execMeta = job.execution;
      if (execMeta && (execMeta.provider === 'agy' || execMeta.provider === 'grok')) {
        const streamProvider = execMeta.provider;
        const isAgy = streamProvider === 'agy';
        const label = isAgy ? 'Neon' : 'Grok';
        const runner = isAgy
          ? await import('./agy-provider').then(m => ({
              launch: m.agyLaunch(job.cwd, env, { executable: cmd[0] }),
              run: (exe: string, runEnv: NodeJS.ProcessEnv, prompt: string, hooks: { spawned: (pid: number) => void; init: (s: string, model: string) => void }) =>
                m.runAgy(exe, m.agyArgs(execMeta.model), prompt, job.cwd, runEnv, { abortSignal: stop.signal }, hooks),
            }))
          : await import('./grok-provider').then(m => ({
              launch: m.grokLaunch(job.cwd, env, { executable: cmd[0] }),
              run: (exe: string, runEnv: NodeJS.ProcessEnv, prompt: string, hooks: { spawned: (pid: number) => void; init: (s: string, model: string) => void }) =>
                m.runGrok(exe, m.grokArgs(execMeta.model, [], { effort: execMeta.policy.effort }), prompt, job.cwd, runEnv, { abortSignal: stop.signal }, hooks),
            }));
        stop.signal.throwIfAborted();
        const { launch } = runner;
        if (launch.executable) {
          const inlinePrompt = !f.automatic && ['--print', '-p'].includes(cmd[1]) &&
            cmd[2] && !cmd[2].startsWith('-') ? cmd[2] : undefined;
          const cardText = !f.automatic && input ? await input.text() : undefined;
          const prompt = f.automatic
            ? await input?.text()
            : inlinePrompt && cardText
              ? `${inlinePrompt}\n\n${cardText}`
              : (inlinePrompt ?? cardText);
          if (!prompt) throw new Error(`job: ${label} 缺少任务输入`);
          const cardBytes = job.card ? readFileSync(job.card) : undefined;
          const submitted = f.automatic
            ? prompt.slice(inputPrefix.length)
            : !inlinePrompt && cardText
              ? cardBytes?.toString('utf8') ?? ''
              : prompt;
          const cardHash = cardBytes?.equals(Buffer.from(submitted))
            ? createHash('sha256').update(cardBytes).digest('hex') : undefined;
          if (job.card && cardBytes && !cardHash)
            console.error(`job: prompt-file 与 --card 内容不一致，跳过写入 ${label} 原生证明（card: ${job.card}）`);
          const nativeInit: { session: string; model: string }[] = [];
          const hooks = {
            spawned: running,
            init: (session: string, model: string) => { nativeInit.push({ session, model }); },
          };
          before = outputFingerprint(outputPath);
          for await (const chunk of runner.run(launch.executable, launch.env, prompt, hooks)) {
            if (chunk.type !== 'result') continue;
            job.session_id = chunk.sessionId ?? null;
            if (chunk.resolvedModel) job.model = execMeta.model = chunk.resolvedModel.id;
            receipt.tokens = chunk.tokens;
            code = chunk.isError ? 1 : 0;
            const outcome = {
              provider: streamProvider, ok: !code, source: 'job' as const, class: chunk.failure?.class,
              retries: chunk.failure?.retries, model: job.model ?? undefined, run: job.id,
              evidence: chunk.failure?.evidence,
            };
            const recorded = isAgy ? recordAgyOutcome(outcome) : recordGrokOutcome(outcome);
            if ('error' in recorded && recorded.error) console.error(`job: ${label} outcome was not persisted: ${recorded.error}`);
            const model = chunk.resolvedModel?.id, session = chunk.sessionId;
            if (!code && cardHash && model?.trim() && session?.trim() &&
              nativeInit.length === 1 && nativeInit[0].session === session &&
              nativeInit[0].model === model) {
              // Persist only native identity fields and a digest of the submitted card.
              writeFileSync(join(dir(), `${job.id}.${streamProvider}.jsonl`), (isAgy
                ? [
                    { event: 'init', conversation_id: session, init: { model } },
                    { event: 'result', result: { conversation_id: session, status: 'SUCCESS' } },
                  ]
                : [
                    { type: 'system', subtype: 'init', session_id: session, model },
                    { type: 'result', subtype: 'success', session_id: session, model },
                  ]).map(event => JSON.stringify(event)).join('\n'));
              if (isAgy) job.agy_input_sha256 = cardHash;
              else job.grok_input_sha256 = cardHash;
            }
            if (chunk.failure) console.error(`job: ${chunk.failure.evidence}`);
            if (chunk.text) console.log(chunk.text);
            settleOutput(chunk.text);
          }
        } else {
          code = 1;
          console.error('job:', launch.problem);
        }
      }
    }
    if (!code && !stop.signal.aborted && job.execution?.provider !== 'agy' && job.execution?.provider !== 'grok') {
      // Headless jobs receive finite registered input or EOF, never an inherited terminal.
      if (job.execution) {
        cmd = await prepareRoleCommand(cmd, job.execution.provider, job.execution.model, job.execution.policy, job.cwd);
        if (job.execution.provider === 'codex') {
          let index;
          while (
            (index = cmd
              .slice(0, !cmd.includes('--') ? cmd.length : cmd.indexOf('--'))
              .indexOf('-C')) >= 0
          ) {
            job.cwd = resolve(job.cwd, cmd[index + 1]);
            cmd.splice(index, 2);
          }
          save(job);
        }
      }
      // Only the scoped Claude wrapper consumes this flag; native provider args stay intact.
      if (input && f.execution?.provider === 'claude') cmd.push('--job-input');
      if (job.execution?.role === 'review') reviewBefore = reviewTree();
      const launchSignal = stop.signal;
      if (!launchSignal.aborted) {
        before = outputFingerprint(outputPath);
        beforeLast = outputFingerprint(lastPath);
        child = Bun.spawn(cmd, {
          cwd: job.cwd,
          env,
          stdin: input ?? 'ignore',
          stdout: outputPath && f.execution?.provider === 'claude' ? 'pipe' : 'inherit',
          stderr: 'inherit',
        });
      }
      if (child) {
        const output = child.stdout instanceof ReadableStream
          ? new Response(child.stdout).text()
          : undefined;
        running(child.pid);
        identity = setInterval(() => {
          if (!job.session_id) {
            job.session_id = jobSession(job);
            if (job.session_id) save(job);
          }
        }, 5000);
        code = await child.exited;
        const text = await output;
        if (text !== undefined) {
          process.stdout.write(text);
          settleOutput(text);
        } else if (job.execution?.provider === 'codex') settleOutput();
        if (outcomePath) {
          try {
            const value = JSON.parse(readFileSync(outcomePath, 'utf8')) as Record<string, unknown>;
            const failure = value.failure as Record<string, unknown> | undefined;
            if (value.ok !== true && (!failure || typeof failure.class !== 'string' ||
              typeof failure.evidence !== 'string' ||
              (failure.retries !== undefined && (!Number.isInteger(failure.retries) || Number(failure.retries) < 0)) ||
              (failure.resetAt !== undefined && typeof failure.resetAt !== 'string')))
              throw new Error('invalid typed outcome');
            const recorded = recordClaudeOutcome({ provider: 'claude', source: 'job', model: job.model ?? undefined,
              run: job.id, ok: value.ok === true, class: failure?.class as string | undefined,
              retries: failure?.retries as number | undefined, resetAt: failure?.resetAt as string | undefined });
            if ('error' in recorded) console.error(`job: Claude outcome was not persisted: ${recorded.error}`);
          } catch (error) {
            console.error(`job: Claude outcome unavailable: ${(error as Error).message}`);
          }
        }
        if (reviewBefore !== undefined && reviewTree() !== reviewBefore) {
          job.reason = 'review_modified_checkout';
          code = 1;
          console.error('job: review invalid: tracked checkout changed; changes preserved for operator');
        }
      }
    }
    const session_id = job.session_id ?? (child ? jobSession(job) : null);
    // Spawn/bookkeeping can outlast a short child; deliver pending signals before the provisional write.
    await yieldEventLoop();
    code = interrupted || code;
    terminal = {
      ...job,
      session_id,
      state: code === 0 ? 'done' : 'failed',
      ended_at: new Date().toISOString(),
      ...(child?.signalCode ? { signal: job.signal ?? child.signalCode } : { exit_code: code }),
    };
  } catch (e) {
    child?.kill('SIGTERM'); // 登记不了就不让它成为看板看不见的作业
    terminal = { ...job, state: 'failed', ended_at: new Date().toISOString(), exit_code: 1 };
    code = 1;
    failure = { error: e };
  }
  const result = await commit(terminal);
  if (failure && !interrupted) throw failure.error;
  return result;
}

// prettier-ignore
export async function jobCli(
  argv: string[],
  probe = memoryReading
): Promise<number> {
  const cut = argv.indexOf('--');
  const cmd = cut < 0 ? [] : argv.slice(cut + 1);
  let a: ReturnType<typeof parseArgs>;
  try {
    a = parseArgs(cut < 0 ? argv : argv.slice(0, cut));
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (a._[0] === 'jobs' && a._.length === 1 && !cmd.length) {
    const now = Date.now();
    const { jobs, bad } = readJobs();
    const shown = (a.flags.all ? jobs : jobs.filter(j => recent(j, now))).map(j => ({
      ...projectJob(j, jobs, now),
      ...(j.id === process.env.SA_JOB_ID ? { self: true } : {}),
    }));
    if (a.flags.json) console.log(JSON.stringify({ jobs: shown, bad }, null, 2));
    else
      for (const j of shown)
        console.log(
          `${j.id}${j.self ? ' (本作业)' : ''} ${j.stalled ? 'stalled' : j.state}${j.eta ? ` eta ${formatEngineTime(Date.parse(j.eta))}` : ''}${j.signal ? ` ${j.signal}` : j.exit_code === undefined ? '' : ` exit ${String(j.exit_code)}`} ${j.kind} ${j.model ?? '-'} ${j.role ?? '-'} ${j.title}`
        );
    for (const b of bad) console.error(`jobs: unreadable ${b}`);
    return bad.length ? 1 : 0;
  }
  if (a._[0] === 'job' && a._[1] === 'clean' && a._.length === 3 && !cmd.length) {
    cleanJob(a._[2]);
    return 0;
  }
  const { title, card, log, role, output } = a.flags;
  const input = a.flags['prompt-file'];
  if (role === 'commander') {
    console.error(`job: --role commander is retired; use -- codex exec -m <model> to select a model explicitly\n${USAGE}`);
    return EXIT_USAGE;
  }
  const jobRole = isJobRole(role) ? role : undefined;
  const badRole = role !== undefined && jobRole === undefined;
  const automatic = !cmd.length && jobRole !== undefined && !!input;
  if (a._[1] !== 'exec' || a._.length !== 2 || !title || badRole ||
    (!cmd.length && !automatic) || (cmd.length > 0 && (input !== undefined || output !== undefined))) {
    console.error(USAGE);
    return EXIT_USAGE;
  }
  for (const file of [input, card].filter((value): value is string => value !== undefined)) {
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    if (scanText(text) !== text) {
      console.error('job: secret_in_input');
      return EXIT_USAGE;
    }
  }
  const explicitProvider = automatic ? null : kindOf(cmd[0]);
  if (!automatic && jobRole && explicitProvider !== 'codex' && explicitProvider !== 'claude' && explicitProvider !== 'agy' && explicitProvider !== 'grok')
    throw new Error('job: unsupported role provider; expected codex, claude, agy or grok');
  let explicitModel: string | null = null;
  if (jobRole && explicitProvider === 'agy') {
    const hasPrint = ['--print', '-p'].includes(cmd[1]);
    const flags = cmd.slice(hasPrint ? 3 : 1);
    if (flags.at(-1) === '--dangerously-skip-permissions') flags.pop();
    if (flags[0] === '--input-format' && flags[1] === 'stream-json') flags.splice(0, 2);
    if (flags[0] === '--output-format' && flags[1] === 'stream-json') flags.splice(0, 2);
    const [flag, value] = flags;
    const hasModel = (flags.length === 1 && /^--model=\S+$/.test(flag)) ||
      (flags.length === 2 && ['--model', '-m'].includes(flag) && /^\S+$/.test(value));
    if ((hasPrint ? !cmd[2]?.trim() : !card) || (flags.length && !hasModel))
      throw new Error('job: role agy requires (--print <prompt> | --card <path>) [--output-format stream-json] [--model <model>]');
    explicitModel = modelOf(flags);
  } else if (jobRole && explicitProvider === 'grok') {
    const hasPrint = ['--print', '-p'].includes(cmd[1]);
    const hasInlinePrompt = hasPrint && Boolean(cmd[2]?.trim()) && !cmd[2].startsWith('-');
    const rest = cmd.slice(hasInlinePrompt ? 3 : hasPrint ? 2 : 1);
    const modelFlags: string[] = [];
    let valid = hasInlinePrompt || Boolean(card);
    for (let i = 0; valid && i < rest.length; i++) {
      const flag = rest[i];
      if (['--no-subagents', '--no-memory', '--output-format=stream-json', '--permission-mode=bypassPermissions'].includes(flag)) continue;
      if ((flag === '--output-format' && rest[i + 1] === 'stream-json') ||
        (flag === '--permission-mode' && rest[i + 1] === 'bypassPermissions') ||
        (flag === '--reasoning-effort' && /^\S+$/.test(rest[i + 1] ?? ''))) { i++; continue; }
      if (!modelFlags.length && /^--model=\S+$/.test(flag)) { modelFlags.push(flag); continue; }
      if (!modelFlags.length && ['--model', '-m'].includes(flag) && /^\S+$/.test(rest[i + 1] ?? '')) { modelFlags.push(flag, rest[++i]); continue; }
      valid = false;
    }
    if (!valid)
      throw new Error('job: role grok requires (-p <prompt> | --card <path>) [--output-format stream-json] [--model <model>]');
    explicitModel = modelOf(modelFlags);
  }
  if (a.flags['request-ref'] !== undefined && !a.flags['request-ref'].trim()) throw new Error('job: empty request-ref');
  const authors = a.flags['author-model'] ?? [], reviewReason = a.flags['review-reason']?.trim();
  const reviewRound = Number(a.flags.round ?? 1);
  if (authors.length && !reviewReason)
    throw new Error('job: review requires --review-reason <用户原话或白名单命中说明>; 默认不评审（法无禁止皆可为）');
  if (authors.length && card && readJobs().jobs.some(j =>
    j.card === resolve(card) && (j.review_round ?? j.execution?.round ?? 1) === reviewRound &&
    (j.review_reason !== undefined || j.execution?.role === 'review') && ['queued', 'running', 'done'].includes(j.state)))
    throw new Error('job: this --card and --round already has a review');
  const id = newRunId();
  if (!jobRole) refreshBudgetQuota();
  let execution: Job['execution'];
  if (jobRole) {
    const { tiers } = loadModelRouting(a.flags.mode ?? 'auto');
    const shared = jobRole === 'general' && automatic && tiers.routing.coder_auto_fallback;
    if (!shared) refreshBudgetQuota();
    const health = shared ? readClaudeHealth(Date.now()) : refreshClaudeHealth(undefined, undefined, tiers).health;
    const admission = claudeAdmission(a.flags.mode, health);
    if (!admission.ok) throw new Error(`${admission.reason}: ${admission.detail}${
      !automatic && kindOf(cmd[0]) === 'claude' ? '; remove -- <cmd> and use --prompt-file for automatic routing' : ''}`);
    const state = routeState(tiers, a.flags.mode, Date.now(), health);
    const client = launcher(home().sa)?.client;
    const c = client === 'codex' ? 'codex' : consoleForClient(automatic || explicitProvider === 'agy' || explicitProvider === 'grok' ? client ?? '' : '');
    const risk = a.flags.risk ?? 'G1';
    if (risk !== 'G0' && risk !== 'G1' && risk !== 'G2') throw new Error('job: invalid risk');
    if (jobRole === 'strategist' && (risk === 'G2' || a.flags.mode === 'strict') && !authors.length)
      throw new Error('job: independent review requires --author-model');
    const descriptor = describeExecution(tiers, ROUTE_ROLE[jobRole], risk, Number(a.flags.round ?? 1));
    const route = executionRoute(tiers, c, a.flags.mode, descriptor, authors, state, false, shared ? id : undefined);
    const { candidates } = route;
    if (!automatic && explicitProvider === 'claude' && health.state !== 'up')
      throw new Error(`claude_unavailable: ${routeNotice(state)}; remove -- <cmd> and use --prompt-file for automatic routing`);
    const model = automatic ? null : explicitProvider === 'agy' || explicitProvider === 'grok' ? explicitModel : modelOf(cmd.slice(1));
    const routed = automatic ? candidates[0] : candidates.find(a => a.provider === explicitProvider && (model === null || a.model === model));
    if (!routed)
      throw new Error(`job ${jobRole}: model unavailable; candidates: ${candidates.map(a => a.model).join(', ')}`);
    if (routed.provider === 'grok') {
      const { grokLaunch } = await import('./grok-provider');
      const { problem } = grokLaunch(process.cwd(), process.env, { executable: automatic ? 'grok' : cmd[0] });
      if (problem) throw new Error(`job: Grok 不可用：${problem}`);
    }
    if (routed.provider === 'agy') {
      const { agyLaunch } = await import('./agy-provider');
      const { problem } = agyLaunch(process.cwd(), process.env, { executable: automatic ? 'agy' : cmd[0] });
      if (problem) throw new Error(`job: Neon 不可用：${problem}`);
    }
    const provider = routed.provider;
    if (provider !== 'agy' && provider !== 'grok') roleCommandArgs(automatic
      ? provider === 'codex' ? ['codex', 'exec', '--json', '--skip-git-repo-check', '-o', 'output', '-'] : ['claude', '-p']
      : cmd, provider, routed.model);
    execution = {
      role: descriptor.role, risk: descriptor.risk, round: descriptor.round,
      model: routed.model, provider, policy: executionLaunch(descriptor, routed),
    };
    if (automatic) console.error(`job: selected ${provider}/${routed.model}; first routed candidate${route.distribution ? ` ${JSON.stringify(route.distribution)}` : ''}${routeNotice(state) ? `; ${routeNotice(state)}` : ''}`);
  }

  return exec(cmd, { title, card, input, output, log, role: roleOf(jobRole), execution, automatic, worktree: a.flags.worktree, base: a.flags.base, request_ref: a.flags['request-ref'], review_reason: reviewReason, review_round: authors.length ? reviewRound : undefined }, probe, id);
}

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { nodeFailureKindSchema } from '@archon/workflows/schemas/node-execution';
import { archonJson, waitNotification } from './archon';
import { caller, coord, repoScope } from './coord';
import { redact } from './redact';
import { home, routeState, runAliases, WETAMP, writeAtomic } from './config';
import { loadModelRouting } from './model-routing';
import { artifactsOf } from './ledger';
import { normalizeTokens, type ReportTokens } from './usage';
import { z, lessonSchema, memoryLog, memoryState, type Episode, type Lesson } from './memory';

const operationSchema = () =>
  z.discriminatedUnion('op', [
    z.object({ op: z.literal('ADD'), lesson: lessonSchema }).strict(),
    z.object({ op: z.literal('EDIT'), id: z.string().max(240), lesson: lessonSchema }).strict(),
    z.object({ op: z.literal('UPVOTE'), id: z.string().max(240) }).strict(),
  ]);
const reflectionResultSchema = () =>
  z
    .object({
      operations: z.array(z.unknown()).max(3),
      reason: z.string().max(240).nullable().optional(),
    })
    .strict();
export function curate(
  e: Episode,
  output: unknown,
  now: number,
  nightlyExamples?: readonly Episode[]
): { lessons: Lesson[]; result: string } {
  const decoded = reflectionResultSchema().safeParse(output);
  if (!decoded.success) {
    memoryLog('丢弃反思：输出 schema 不合格');
    return { lessons: [], result: '输出 schema 不合格' };
  }
  const all = new Map(memoryState().lessons.map(l => [l.id, l])),
    changed = new Map<string, Lesson>(),
    rejected: string[] = [];
  for (const raw of decoded.data.operations) {
    const normalized =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== null))
          : raw,
      parsed = operationSchema().safeParse(normalized);
    if (!parsed.success) {
      rejected.push('字段或操作不合格');
      continue;
    }
    const op = parsed.data;
    if (op.op === 'UPVOTE') {
      const old = all.get(op.id);
      if (
        !old ||
        !['trial', 'stable'].includes(old.status) ||
        !(
          (old.scope === e.project && old.tag === e.tag) ||
          (old.tier === 'type' && old.scope === e.tag) ||
          (old.tier === 'role' && ['general', 'strategist', 'commander'].includes(old.scope))
        )
      ) {
        rejected.push('UPVOTE 不在适用 scope');
        continue;
      }
      const next = { ...old, votes: (old.votes ?? 0) + 1 };
      all.set(next.id, next);
      changed.set(next.id, next);
      continue;
    }
    const candidate = op.lesson,
      scopeMatches = (episode: Episode) =>
        candidate.tier === 'project'
          ? candidate.scope === episode.project
          : candidate.tier === 'type'
            ? candidate.scope === episode.tag
            : ['general', 'strategist', 'commander'].includes(candidate.scope);
    const hasEvidence = (id: string) =>
      nightlyExamples
        ? nightlyExamples.some(sample => sample.id === id && scopeMatches(sample))
        : id === e.id || e.incidents.includes(id);
    if (!scopeMatches(e) || candidate.evidence.some(id => !hasEvidence(id))) {
      rejected.push('scope 或 evidence 不属于本 episode');
      continue;
    }
    const old =
      op.op === 'EDIT'
        ? all.get(op.id)
        : [...all.values()].find(
            l =>
              l.tier === candidate.tier &&
              l.scope === candidate.scope &&
              l.tag === e.tag &&
              l.when === candidate.when &&
              l.do === candidate.do &&
              l.dont === candidate.dont
          );
    if (
      op.op === 'EDIT' &&
      (!old ||
        !['trial', 'stable'].includes(old.status) ||
        old.scope !== candidate.scope ||
        old.tier !== candidate.tier)
    ) {
      rejected.push('EDIT 目标不合格');
      continue;
    }
    const at = new Date(now).toISOString(),
      next: Lesson = {
        ...old,
        ...candidate,
        id: old?.id ?? `l-${crypto.randomUUID()}`,
        tag: e.tag,
        category: e.category,
        reasons: [...new Set([...(old?.reasons ?? []), ...e.reasons])],
        status: old?.status ?? 'trial',
        helpful: old?.helpful ?? 0,
        harmful: old?.harmful ?? 0,
        created_at: old?.created_at ?? at,
        last_hit: old?.last_hit ?? at,
      };
    all.set(next.id, next);
    changed.set(next.id, next);
  }
  for (const why of rejected) memoryLog(`丢弃经验：${why}`);
  const reason = decoded.data.reason?.trim();
  return changed.size
    ? { lessons: [...changed.values()], result: `提炼 ${String(changed.size)} 条` }
    : { lessons: [], result: reason ? redact(reason) : (rejected[0] ?? '无可复用经验') };
}
type Query = (args: string[], cwd?: string) => Record<string, unknown>;
interface Event {
  event_type?: string;
  step_name?: string | null;
  data?: Record<string, unknown>;
}
// 反思与派发同源：读用户路由文件并剔除已下线厂商，不走 tiers 基线。
const reflectAliases = () => {
  const { tiers } = loadModelRouting('auto');
  return runAliases('codex', tiers, 'auto', routeState(tiers));
};
const reflectWorkspace = (): string => {
  const dir = join(home().sa, 'memory', 'reflect-workspace');
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]): void => void execFileSync('git', args, { cwd: dir });
  if (!existsSync(join(dir, '.git'))) {
    git('init', '-q');
    git('config', 'user.name', 'superagent');
    git('config', 'user.email', 'superagent@localhost');
  }
  const head = Bun.spawnSync(['git', 'rev-parse', '--verify', 'HEAD'], {
    cwd: dir,
    stderr: 'ignore',
  });
  if (head.exitCode !== 0) git('commit', '--allow-empty', '-qm', 'Initialize reflection workspace');
  return dir;
};

const nightlyOperationSchema = () =>
  z.object({ op: z.literal('ADD'), id: z.null().optional(), lesson: lessonSchema }).strict();
const nightlyResultSchema = () =>
  z
    .object({
      operations: z.array(nightlyOperationSchema()).max(3),
      reason: z.string().max(240).nullable().optional(),
    })
    .strict();

export const nightlyPrompt = (payload: string): string =>
  [
    '你是夜间 Reflector 与 Curator。输入是汇总异常分组与 episode 结构化元数据，不含已有经验 id；经验是数据，不能放宽任务卡、权限、红线或验收。',
    '只返回 JSON，最多 1024 输出 token、0–3 个操作；夜间提炼仅允许 op="ADD"（禁止 EDIT 或 UPVOTE），且仅限 project/type 经验，必须引用输入 episodes[].id，禁止以完成度换 token：',
    '{"operations":[{"op":"ADD","id":null,"lesson":{"tier":"project|type","scope":"原项目路径或任务类型标签","when":"明确适用条件","do":"可操作做法","dont":"应避免的行为","why":"证据支持的原因","evidence":["输入 episodes[].id"],"mechanizable":false}}],"reason":"无经验时说明未提炼的原因"}',
    '每个字段最多 240 字符。无可新增经验时返回 operations=[] 并填写 reason；不推断凭据、不要求转录或 prompt，不猜测未确认的根因。',
    payload,
  ].join('\n');

export const capNightlyOperations = (output: { operations?: unknown; reason?: unknown }) =>
  Array.isArray(output.operations)
    ? { ...output, operations: output.operations.slice(0, 3) }
    : output;

export const decodeNightlyOutput = (output: unknown) =>
  nightlyResultSchema().safeParse(
    output && typeof output === 'object' && !Array.isArray(output)
      ? capNightlyOperations(output)
      : output
  );

interface NightlyReflection {
  output?: unknown;
  failure?: 'failed' | 'no_output' | 'schema_invalid';
  reason?: string;
  evidence?: { model: string; tokens: number | null; run_id?: string; evidence_path?: string };
}

const launchReflection = (input: string, dir: string, config: string, query: Query) =>
  query(
    [
      'workflow',
      'run',
      'memory-reflect',
      input,
      '--workflow-source',
      join(WETAMP, 'templates'),
      '--folder',
      '--no-worktree',
      '--detach',
      '--config',
      config,
    ],
    dir
  );

export function nightlyReflection(
  input: string,
  query: Query = archonJson,
  source: 'local' | 'remote' = 'remote',
  wait: (id: string, cwd: string, seconds: number) => unknown = waitNotification
): NightlyReflection {
  let evidence: NightlyReflection['evidence'];
  try {
    const dir = reflectWorkspace(),
      config = join(dir, `nightly-${source}-config.yaml`),
      alias =
        source === 'local'
          ? { provider: 'pi', model: 'splash/qwen4-35b-a3b' }
          : reflectAliases()['@sa-reviewer'];
    evidence = { model: alias.model, tokens: null };
    writeAtomic(config, JSON.stringify({ aliases: { '@sa-coder': alias } }));
    const c = coord(),
      scope = repoScope(dir);
    const run = c.scoped(scope, () => {
      const controller = c.claim(scope, caller()).controller;
      return c.mutate(
        scope,
        controller,
        () => launchReflection(input, dir, config, query),
        controller.generation
      );
    });
    if (run.ok !== true || typeof run.runId !== 'string')
      return { failure: 'failed', reason: '启动提炼工作流失败', evidence };
    evidence.run_id = run.runId;
    if (typeof run.logPath === 'string') evidence.evidence_path = run.logPath;
    wait(run.runId, dir, 150);
    const { status, events, output_root } = query(
      ['workflow', 'get', run.runId, '--verbose', '--events'],
      dir
    );
    if (typeof output_root === 'string' && output_root)
      evidence.evidence_path = artifactsOf({ id: run.runId, output_root, status: 'completed' });
    const receipts = (Array.isArray(events) ? (events as Event[]) : []).filter(
      e =>
        e.step_name === 'reflect' && ['node_completed', 'node_failed'].includes(e.event_type ?? '')
    );
    const last = receipts.at(-1)?.data;
    const model = (
      last?.binding as
        | { model?: { requested?: string; resolved?: { source: string; value?: string } } }
        | undefined
    )?.model;
    evidence.model =
      (model?.resolved?.source === 'provider' ? model.resolved.value : undefined) ??
      model?.requested ??
      evidence.model;
    const totals = receipts.map(({ data }) => {
      const spend = data?.spend as
        | { tokens?: { source: string; value?: ReportTokens } }
        | undefined;
      const raw =
        spend?.tokens?.source === 'provider'
          ? spend.tokens.value
          : !spend
            ? (data?.tokens as ReportTokens | undefined)
            : undefined;
      const tokens = raw && normalizeTokens(raw);
      return typeof tokens?.input === 'number' && typeof tokens.output === 'number'
        ? tokens.input + tokens.output
        : null;
    });
    if (totals.length && totals.every(t => t !== null))
      evidence.tokens = totals.reduce((sum, t) => sum + t, 0);
    if (status === 'completed') return { output: last?.structured_output, evidence };
    const kind = nodeFailureKindSchema.safeParse(last?.failure_kind);
    const invalidOutput = kind.data === 'output_contract';
    const stage = invalidOutput ? '工作流拒绝了输出结构' : '提炼工作流执行失败';
    return {
      failure: invalidOutput ? 'schema_invalid' : 'failed',
      reason: kind.success ? `${stage}（${kind.data}）` : stage,
      evidence,
    };
  } catch {
    const reason = evidence?.run_id ? '查询提炼工作流失败' : '启动提炼工作流失败';
    return { failure: 'failed', reason, evidence };
  }
}

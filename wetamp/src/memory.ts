import { stateLedgers } from './state-import';
import { parseDbTimestamp } from '@archon/workflows/duration';
// Episodes and lessons are evidence projections; qualified publications and scoped lessons feed learning.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { isPathInside } from '@archon/paths';
import type { infer as Infer } from '../../packages/workflows/node_modules/zod';
import { archonJson, getRun, lock, runRevision, type RunView } from './archon';
import { engineDay, home, loadTiers, runAliases, WETAMP, writeAtomic } from './config';
import { artifactsOf, classifyRun, loadLedger, type Ledger } from './cli';
import { abandoned } from './ledger-metrics';
import { cockpitSignals, persistedSignals, type Asks } from './cockpit-signals';
import { etaInput } from './board/eta';
import { confined, workflowRoles } from './board/workflow';
import { callsOf } from './report';
import { readUsage } from './usage';
import { lostJobHasExitEvidence, readJobs } from './jobs';
import { CLASSIFIED_HOLD_REASONS, reasonOf } from './reasons';
import { redact } from './redact';
import { caller, coord, repoScope } from './coord';
import { budgetUsage } from '../templates/.archon/scripts/sa-check';
import { milestones, scratch, type Plan, type Pkg } from './plan';
import {
  recallLearning,
  selectLearning,
  type Learning,
  type LearningEntry,
  type LessonExposure,
} from './learning';
// Reuse the workflows package's existing schema dependency, as plan.ts does for Ajv.
export const z: typeof import('../../packages/workflows/node_modules/zod').z = (
  createRequire(join(WETAMP, '..', 'packages/workflows/package.json'))(
    'zod'
  ) as typeof import('../../packages/workflows/node_modules/zod')
).z;

export type Category = 'engine' | 'plan' | 'project' | 'role' | 'transient';
export interface Episode {
  id: string;
  at: string;
  source: 'run' | 'job';
  status: string;
  project: string;
  tag: string;
  risk: string;
  size: string;
  model: string | null;
  fake: boolean;
  packages: { id: string; tag: string; risk: string; size: string }[];
  duration_ms: number;
  p50_ratio: number | null;
  reasons: string[];
  category: Category;
  signature: string;
  fingerprint: string | null;
  incidents: string[];
  timeline: {
    node: string;
    state: string;
    started_at: string | null;
    duration_ms: number | null;
  }[];
  acceptance: { cmd: string; ok: boolean | null }[];
  findings: string[];
  diff: { files: number; added: number; removed: number } | null;
  tokens: { role: string | null; model: string | null; total: number | null }[];
  asks: { hold: string; status: string }[];
  dispositions: { at: string; reason: string; action: string; ok: boolean }[];
  signals: ReturnType<typeof cockpitSignals>;
  retro?: NonNullable<Ledger['retro']>;
}
const field = z.string().max(240);
const applicabilitySchema = z.union([z.literal('all'), z.array(field.trim().min(1)).min(1)]);
export const lessonSchema = z
  .object({
    tier: z.enum(['project', 'type', 'role']),
    scope: field.min(1),
    when: field.min(1),
    do: field.min(1),
    dont: field,
    why: field,
    evidence: z.array(field).min(1).max(5),
    mechanizable: z.boolean(),
  })
  .strict();
export type Lesson = Infer<typeof lessonSchema> & {
  id: string;
  tag: string;
  category: Category;
  reasons: string[];
  status: 'trial' | 'stable' | 'retired' | 'mechanized';
  helpful: number;
  harmful: number;
  votes?: number;
  created_at: string;
  last_hit: string;
  curated_at?: string;
  applicability?: Infer<typeof applicabilitySchema>;
  source?: 'local' | 'remote' | 'curated';
  status_at?: string;
  exposures?: number;
  last_exposed_at?: string;
  exposure_outcomes?: number;
  exposure_passes?: number;
};
interface Entry {
  lessons: Lesson[];
  hit_ids?: string[];
  trial?: { at: string; packages: LessonObservation[] };
  scored?: string;
  reflected?: string;
  reflection?: {
    episode: string;
    state: 'produced' | 'rejected' | 'degraded';
    usage?: number | null;
    at?: string;
    failure?:
      | { kind: 'signal'; signal: string }
      | { kind: 'exit_code' | 'launch_rejected'; exit_code: number }
      | { kind: 'output' };
  };
  result?: string;
  day?: string;
  tokens?: number;
}
export interface Prior {
  n: number;
  duration: { p50: number; p90: number };
  tokens: { n: number; p50: number; p90: number };
}
const root = (): string => join(home().sa, 'memory');
export const memoryOn = (): boolean => process.env.SUPERAGENT_MEMORY !== 'off';
const redline = createRequire(import.meta.url)('../hooks/redline.cjs') as {
  reason: (input: { name: string; input: { path: string }; cwd: string }) => string | null;
};
export const privateProject = (p: string): boolean =>
  p.includes('_private') ||
  p.includes('Mobile Documents') ||
  redline.reason({ name: 'Read', input: { path: p }, cwd: process.cwd() }) !== null;
export function lessonTrialEligible(project: string, fake = false): boolean {
  if (fake || privateProject(project)) return false;
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  const resolved = real(project);
  if (scratch.isScratchPath(project) || scratch.isScratchPath(resolved)) return false;
  return ![tmpdir(), '/tmp', '/private/tmp', '/var/tmp'].some(
    root =>
      isPathInside(root, project, { includeRoot: true }) ||
      isPathInside(real(root), resolved, { includeRoot: true })
  );
}
export const memoryLog = (why: string): void => {
  console.error(`memory: ${why}`);
};
interface MemoryError {
  id: string;
  reason: string;
  stage?: 'reflect';
  count?: number;
}
type CountedMemoryError = MemoryError & { count: number };
export const memoryErrors = (): MemoryError[] => {
  const file = join(root(), 'errors.jsonl');
  if (!existsSync(file)) return [];
  const parse = (text: string): CountedMemoryError[] =>
    text.split('\n').flatMap(line => {
      try {
        const value = Object(JSON.parse(line)) as Partial<MemoryError>;
        const count =
          typeof value.count === 'number' && Number.isSafeInteger(value.count) && value.count > 0
            ? value.count
            : 1;
        return typeof value.id === 'string' && typeof value.reason === 'string'
          ? [{ ...value, count } as CountedMemoryError]
          : [];
      } catch {
        return [];
      }
    });
  let records = parse(readFileSync(file, 'utf8'));
  if (records.length > 5000 || records.some(record => record.count > 1)) {
    const held = lock(join(root(), 'store.lock'));
    if (held.ok)
      try {
        const compacted = new Map<string, CountedMemoryError>();
        for (const record of parse(readFileSync(file, 'utf8'))) {
          const key = JSON.stringify([record.id, record.stage, record.reason]),
            previous = compacted.get(key);
          if (previous) previous.count += record.count;
          else compacted.set(key, { ...record });
        }
        records = [...compacted.values()];
        writeAtomic(file, records.map(record => JSON.stringify(record)).join('\n') + '\n');
      } finally {
        held.release();
      }
  }
  return records.flatMap(({ count = 1, ...record }) => Array.from({ length: count }, () => record));
};
export const memoryPath = (path: string): string | null =>
  confined({ repo: home().sa } as Ledger, path);
// Collection may read repository evidence; Web memory reads have no Ledger scope.
export function memoryJson<T>(path: string, fallback: T, owner?: Ledger): T {
  const file = owner ? confined(owner, path) : memoryPath(path);
  return file ? (JSON.parse(readFileSync(file, 'utf8')) as T) : fallback;
}
export const runIsFake = (ledger: Ledger): boolean =>
  memoryJson<{ fake?: boolean }>(join(ledger.gen_dir, 'engine.json'), {}, ledger).fake === true;
const files = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter(f => f.endsWith('.json'))
        .sort()
    : [];
export const episodeOf = (id: string): Episode | null =>
  memoryJson<Episode | null>(
    join(root(), 'projections', id + '.json'),
    memoryJson<Episode | null>(join(root(), 'episodes', id + '.json'), null)
  );
export const episodes = (): Episode[] =>
  files(join(root(), 'episodes')).flatMap(f => {
    const e = episodeOf(f.slice(0, -5));
    return e ? [e] : [];
  });
export function memoryState(): { lessons: Lesson[]; entries: Entry[] } {
  const file = memoryPath(join(root(), 'lessons.jsonl')),
    entries = file
      ? readFileSync(file, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(s => JSON.parse(s) as Entry)
      : [];
  return {
    entries,
    lessons: [...new Map(entries.flatMap(e => e.lessons).map(l => [l.id, l])).values()],
  };
}
export function memoryWrite(fn: (state: ReturnType<typeof memoryState>) => Entry): void;
export function memoryWrite(
  fn: (state: ReturnType<typeof memoryState>) => Entry,
  backup: true
): string | undefined;
export function memoryWrite(
  fn: (state: ReturnType<typeof memoryState>) => Entry,
  backup = false
): string | undefined {
  mkdirSync(root(), { recursive: true });
  const held = lock(join(root(), 'store.lock'));
  if (!held.ok) throw new Error('store busy');
  try {
    const entry = fn(memoryState());
    if (entry.lessons.length || entry.scored || entry.reflected || entry.reflection || entry.day) {
      const path = join(root(), 'lessons.jsonl'),
        line = JSON.stringify(entry) + '\n';
      if (!backup) appendFileSync(path, line);
      else {
        const before = readFileSync(path, 'utf8'),
          copy = path + '.' + crypto.randomUUID() + '.bak';
        writeAtomic(copy, before);
        writeAtomic(path, before + (before.endsWith('\n') ? '' : '\n') + line);
        return copy;
      }
    }
    return undefined;
  } finally {
    held.release();
  }
}
export const taskTag = (paths: string[]): string => {
  const rules: [RegExp, string][] = [
    [/\.(java|xml)$/, 'java-mybatis'],
    [/\.vue$/, 'vue2'],
    [/\.(ts|tsx|js|mjs|cjs)$/, 'ts-cli'],
    [/\.(md|txt|rst)$/, 'docs'],
    [/\.py$/, 'python'],
    [/\.go$/, 'go'],
  ];
  return (
    [...new Set(paths.flatMap(p => rules.filter(([re]) => re.test(p)).map(([, tag]) => tag)))]
      .sort()
      .slice(0, 2)
      .join('+') || 'other'
  );
};
type TriageEvidence = Pick<Episode, 'reasons' | 'signals'> &
  Partial<Pick<Episode, 'status' | 'acceptance' | 'dispositions' | 'p50_ratio'>> & {
    overrun?: boolean;
  };
export function diagnosis(
  e: TriageEvidence,
  contradiction = false
): { category: Category; signature: string } {
  const failureReasons = e.reasons.filter(r => r !== 'review_not_required'),
    reasons = failureReasons.filter(r => r !== 'unclassified').map(reasonOf),
    result = (
      category: Category,
      signature: string
    ): { category: Category; signature: string } => ({ category, signature });
  if (e.reasons.includes('base_branch_missing')) return result('engine', 'base_branch_missing');
  if (e.signals.engine_suspect) return result('engine', 'engine_suspect');
  if (e.signals.dup_ask) return result('engine', 'dup_ask');
  if (e.signals.orphan_hold) return result('engine', 'orphan_hold');
  if (
    e.dispositions?.some(
      d => d.action.startsWith('auto_retry') || d.reason.startsWith('auto_retry')
    )
  )
    return result('engine', 'auto_retry');
  // An operator cancellation is a recorded terminal cause; earlier coder errors don't explain it.
  if (e.status === 'cancelled' && e.reasons.includes('cancelled_source'))
    return result('transient', 'cancelled_source');
  if (e.reasons.includes('abandoned')) return result('transient', 'abandoned');
  if (e.reasons.includes('target_checkout_changed'))
    return result('transient', 'target_checkout_changed');
  if (
    contradiction ||
    (e.status &&
      ['failed', 'cancelled', 'lost'].includes(e.status) &&
      e.acceptance?.length &&
      e.acceptance.every(a => a.ok === true) &&
      !reasons.some(Boolean))
  )
    return result('engine', 'evidence_conflict');
  if (!reasons.length && e.reasons.includes('unclassified'))
    return result('transient', 'unclassified');
  if (['failed', 'cancelled', 'lost'].includes(e.status ?? '') && !reasons.length)
    return result('engine', 'evidence_missing');
  if (reasons.some(r => !r)) return result('engine', 'unregistered_reason');
  if (reasons.some(r => r?.owner === 'engine' && r.determinism === 'deterministic'))
    return result(
      'engine',
      reasons.find(r => r?.owner === 'engine' && r.determinism === 'deterministic')?.code ??
        'evidence_missing'
    );
  if (reasons.some(r => r?.code === 'coder_output_invalid' || r?.code === 'review_failed'))
    return result(
      'role',
      reasons.find(r => r?.code === 'coder_output_invalid' || r?.code === 'review_failed')?.code ??
        'evidence_missing'
    );
  if (reasons.length && reasons.every(r => r?.determinism === 'transient'))
    return result('transient', failureReasons.slice().sort().join('+'));
  if (reasons.some(r => r?.owner === 'human') || e.overrun || (e.p50_ratio ?? 0) > 2)
    return result('plan', reasons.find(r => r?.owner === 'human')?.code ?? 'duration_overrun');
  if (reasons.some(r => r?.owner === 'coder'))
    return result('project', failureReasons.slice().sort().join('+'));
  return result('engine', 'evidence_missing');
}
export const triage = (e: TriageEvidence, contradiction = false): Category =>
  diagnosis(e, contradiction).category;
const defectEligible = (e: Episode): boolean => {
  const unsuccessful =
    e.status !== 'completed' ||
    !e.acceptance.length ||
    e.acceptance.some(acceptance => acceptance.ok !== true);
  const terminalFailure = ['failed', 'cancelled', 'lost'].includes(e.status);
  return (
    unsuccessful &&
    ((e.signature === 'engine_suspect' && terminalFailure) ||
      ['dup_ask', 'orphan_hold'].includes(e.signature) ||
      ['completed', 'failed', 'cancelled', 'lost'].includes(e.status))
  );
};
function mechanize(signature: string, reasons: string[], episode: string): void {
  mkdirSync(join(root(), 'mechanize'), { recursive: true });
  const id = signature.replace(/[^a-zA-Z0-9_-]/g, '_'),
    file = join(root(), 'mechanize', `${id}.json`),
    previous = memoryJson<Mechanism>(file, {
      episodes: [],
      reasons: [],
    });
  writeAtomic(
    file,
    JSON.stringify({
      id,
      signature,
      episodes: [...new Set([...previous.episodes, episode])],
      reasons: [...new Set([...previous.reasons, ...reasons])],
      ...(previous.resolved ? { resolved: previous.resolved } : {}),
      ...(previous.handoff ? { handoff: previous.handoff } : {}),
      invariant: 'I1/I2/I5/I6',
      requirement: '用 episode 证据建立事故回放，将重复失败转为确定性机制。',
    })
  );
}
interface Outcome {
  id: string;
  state: 'done' | 'rejected';
  at: string;
}
type Mechanism = {
  episodes: string[];
  reasons: string[];
  signature?: string;
  resolved?: string[];
} & {
  handoff?: { id: string; state: string; episodes: number; seen?: string[]; outcomes?: Outcome[] };
};
const mechanismAccuracy = (signature: string): string => {
  const outcomes =
      memoryJson<Mechanism>(
        join(root(), 'mechanize', `${signature.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`),
        { episodes: [], reasons: [] }
      ).handoff?.outcomes ?? [],
    done = outcomes.filter(outcome => outcome.state === 'done').length;
  return outcomes.length ? `${String(Math.round((done / outcomes.length) * 100))}%` : '';
};
const holdSince = (run: RunView, ledger: Ledger): string =>
  [run.metadata?.wait?.waitingSince, run.completed_at, run.last_activity_at].find(
    at => at && Number.isFinite(parseDbTimestamp(at))
  ) ?? ledger.started_at;
const holdDisposed = (ledger: Ledger, since: string): boolean =>
  ledger.dispositions?.some(
    d => (d.ok || d.action === 'blocked') && Date.parse(d.at) >= parseDbTimestamp(since)
  ) ?? false;
const liveDefect = (
  episode: Episode,
  asks: Asks,
  jobs: ReturnType<typeof readJobs>['jobs']
): string | null => {
  const hash = createHash('sha256').update(JSON.stringify(episode)).digest('hex');
  if (episode.source === 'job') {
    const job = jobs.find(current => `job-${current.id}` === episode.id);
    if (
      job?.state !== episode.status ||
      (episode.signature === 'engine_suspect' && !lostJobHasExitEvidence(job))
    )
      return null;
    return `sha256=${hash} live=job:${job.state}`;
  }
  const ledger = loadLedger(episode.id),
    run = getRun(ledger.archon_run_id, ledger.repo),
    current = classifyRun(ledger, run);
  if (episode.signature === 'orphan_hold') {
    const hold = current.state.startsWith('held:') ? current.state.slice(5) : undefined,
      since = holdSince(run, ledger),
      disposed = holdDisposed(ledger, since);
    if (!cockpitSignals([{ run_id: ledger.run_id, hold, since, disposed }], asks).orphan_hold)
      return null;
  } else if (run.status !== episode.status) return null;
  return `sha256=${hash} live=run:${run.status}/${current.state}`;
};
export function deliverEngineDefects(asks?: Asks): void {
  const jobs = asks ? readJobs().jobs : [];
  for (const name of files(join(root(), 'mechanize'))) {
    try {
      const file = join(root(), 'mechanize', name),
        mechanism = memoryJson<Mechanism>(file, { episodes: [], reasons: [] }),
        signature = mechanism.signature ?? name.slice(0, -5),
        previous = mechanism.handoff,
        message = previous
          ? coord()
              .messages()
              .find(m => m.id === previous.id)
          : undefined,
        state = message?.state ?? previous?.state;
      if (previous && !['done', 'rejected'].includes(state ?? '')) {
        if (state !== previous.state)
          writeAtomic(file, JSON.stringify({ ...mechanism, handoff: { ...previous, state } }));
        continue;
      }
      const outcomes = previous?.outcomes ?? [],
        settled =
          (message?.state === 'done' || message?.state === 'rejected') &&
          !outcomes.some(outcome => outcome.id === message.id)
            ? [...outcomes, { id: message.id, state: message.state, at: new Date().toISOString() }]
            : outcomes,
        resolved = new Set(mechanism.resolved ?? []);
      if (message?.state === 'done')
        for (const id of previous?.seen ?? mechanism.episodes.slice(0, previous?.episodes ?? 0))
          resolved.add(id);
      const evidence = mechanism.episodes.flatMap(id => {
          if (resolved.has(id)) return [];
          const episode = episodeOf(id),
            current = episode && diagnosis(episode);
          if (
            episode?.signature !== signature ||
            current?.category !== 'engine' ||
            current.signature !== signature ||
            !defectEligible(episode) ||
            privateProject(episode.project)
          )
            return [];
          const diagnostic =
            asks === undefined
              ? `sha256=${createHash('sha256').update(JSON.stringify(episode)).digest('hex')} live=unchecked`
              : liveDefect(episode, asks, jobs);
          return diagnostic ? [{ episode, diagnostic }] : [];
        }),
        seen = new Set(
          previous?.seen ?? (previous ? mechanism.episodes.slice(0, previous.episodes) : [])
        ),
        unseen = evidence.filter(({ episode }) => !seen.has(episode.id)),
        silenced =
          settled.length >= 2 && settled.slice(-2).every(outcome => outcome.state === 'rejected'),
        resolvedChanged = resolved.size !== (mechanism.resolved?.length ?? 0);
      if (
        !evidence.length ||
        (previous && (!['done', 'rejected'].includes(state ?? '') || !unseen.length || silenced))
      ) {
        if (previous && (state !== previous.state || settled !== outcomes || resolvedChanged))
          writeAtomic(
            file,
            JSON.stringify({
              ...mechanism,
              resolved: [...resolved],
              handoff: { ...previous, state, outcomes: settled },
            })
          );
        if (silenced && unseen.length) memoryLog(`engine_handoff_silenced:${signature}`);
        continue;
      }
      const recent = evidence.sort((a, b) => b.episode.at.localeCompare(a.episode.at)).slice(0, 10),
        paths = recent.map(({ episode }) => join(root(), 'episodes', `${episode.id}.json`)),
        regression = state === 'done';
      const sent = coord().handoff(
        repoScope(WETAMP),
        caller(true),
        {
          kind: 'bug',
          title: `engine defect${regression ? ' regression' : ''}: ${signature}`,
          body: `signature: ${signature}\nreason_codes: ${mechanism.reasons.join(',')}\noccurrences: ${String(evidence.length)}\nprojects: ${[...new Set(recent.map(({ episode }) => episode.project))].join(',')}\nrun_ids: ${recent.map(({ episode }) => episode.id).join(',')}\ndiagnostics:\n${recent.map(({ episode, diagnostic }) => `${episode.id} ${diagnostic}`).join('\n')}\nepisode_evidence:\n${paths.join('\n')}`,
          evidence: paths,
          severity: 'normal',
        },
        0,
        false
      );
      mechanism.handoff = {
        id: String(sent.id),
        state: 'queued',
        episodes: evidence.length,
        seen: evidence.map(({ episode }) => episode.id),
        outcomes: settled,
      };
      mechanism.resolved = [...resolved];
      writeAtomic(file, JSON.stringify(mechanism));
    } catch {
      memoryLog('engine_handoff_failed');
    }
  }
}
export function saveEpisode(e: Episode): boolean {
  if (basename(e.id) !== e.id || !e.id || e.id === '..') throw new Error('invalid episode id');
  const dir = join(root(), 'episodes');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${e.id}.json`);
  const first = !existsSync(path);
  if (e.category === 'engine' && defectEligible(e)) mechanize(e.signature, e.reasons, e.id);
  // Drop whole optional rows, never truncate JSON or omit the failure identity.
  while (Buffer.byteLength(JSON.stringify(e)) > 8192) {
    const rows = [e.timeline, e.findings, e.acceptance, e.dispositions, e.asks, e.tokens].sort(
      (a, b) => b.length - a.length
    );
    if (!rows[0].length) throw new Error('episode metadata exceeds 8KB');
    rows[0].pop();
  }
  const target = first ? path : join(root(), 'projections', `${e.id}.json`);
  if (!first) mkdirSync(join(root(), 'projections'), { recursive: true });
  const text = JSON.stringify(e);
  if (!existsSync(target) || readFileSync(target, 'utf8') !== text) writeAtomic(target, text);
  return first;
}
const quantiles = (xs: number[]): { p50: number; p90: number } => {
  const s = [...xs].sort((a, b) => a - b);
  return {
    p50: s[Math.floor((s.length - 1) / 2)] ?? 0,
    p90: s[Math.ceil((s.length - 1) * 0.9)] ?? 0,
  };
};
export const priorKey = (
  project: string,
  p: Pick<Pkg, 'size' | 'risk' | 'scope'>,
  model: string | null
): string => JSON.stringify([project, taskTag(p.scope.write), p.size, p.risk, model]);
// Producer conformance is exercised with sa-check's success and failure artifacts in memory.test.ts.
const evidenceSchema = z
  .object({
    reason: z.string().nullable().optional(),
    ok: z.boolean().optional(),
    failed: z.array(z.string()).optional(),
    findings: z
      .array(
        z
          .object({
            id: z.string(),
            severity: z.enum(['blocker', 'high', 'medium', 'low']),
            status: z.string(),
            evidence: z.unknown().optional(),
          })
          .loose()
      )
      .optional(),
  })
  .loose();
function evidenceRows(
  l: Ledger,
  run: RunView
): { file: string; data: Infer<typeof evidenceSchema> }[] {
  const art = confined(l, artifactsOf(run));
  if (!art) return [];
  return files(art)
    .filter(
      f =>
        /^(verify|settle|gate|final-accept)-|^environment\.json$/.test(f) &&
        !/\.(coder|fingerprint|ledger)\.json$/.test(f)
    )
    .flatMap(file => {
      if (file.startsWith('final-accept-')) {
        const node = run.nodes?.find(
          n => n.state === 'failed' && n.nodeId.split('.').at(-1) === file.slice(0, -'.json'.length)
        );
        if (run.status !== 'failed' || !node) return [];
        const started = parseDbTimestamp(node.execution?.timing.startedAt ?? node.startedAt ?? '');
        const duration = node.execution?.timing.durationMs ?? node.durationMs ?? NaN;
        const parsed = evidenceSchema.safeParse(memoryJson<unknown>(join(art, file), null, l));
        if (!parsed.success || !['fail', 'adjudicate'].some(d => d === parsed.data.disposition))
          return [];
        // Loop iterations and recovery overwrite the tag's receipt.
        const written = statSync(join(art, file)).mtime.getTime();
        if (!(written >= started && written <= started + duration)) return [];
        return [{ file, data: parsed.data }];
      }
      const raw = memoryJson<unknown>(join(art, file), null, l);
      // gate writes a nullable review independently of its mandatory decision object.
      if (raw === null && file.endsWith('.review.json')) return [];
      return [{ file, data: evidenceSchema.parse(raw) }];
    });
}
const publishFailureSchema = z
  .object({
    status: z
      .string()
      .min(1)
      .refine(status => status !== 'ok' && status !== 'published'),
    reason: z.string().trim().min(1),
  })
  .loose();
const publishReasons = (l: Ledger, run: RunView, plan: Plan): string[] => {
  const art = confined(l, artifactsOf(run));
  if (!art) return [];
  return milestones(plan).flatMap(m => {
    const parsed = publishFailureSchema.safeParse(
      memoryJson<unknown>(join(art, `publish-${m.id}.json`), null, l)
    );
    return parsed.success ? [parsed.data.reason] : [];
  });
};
// Closed mapping is diagnostic only: unknown vendor prose is never a retry decision.
export const failureReason = (text: string): string => reasonOf(text)?.code ?? 'unclassified';
const holdCodes: Partial<Record<string, string>> = {
  ...CLASSIFIED_HOLD_REASONS,
  redline: 'coder_redline',
  needs: 'coder_needs',
};
const holdReason = (s: string): string | undefined => holdCodes[s] ?? reasonOf(s)?.code;
const rowReasons = (rows: ReturnType<typeof evidenceRows>): string[] => [
  ...new Set(
    rows.flatMap(r =>
      typeof r.data.reason === 'string'
        ? [reasonOf(r.data.reason)?.code ?? 'unregistered_reason']
        : []
    )
  ),
];
function runUsage(
  l: Ledger,
  plan: Plan,
  events: Parameters<typeof etaInput>[2],
  sessions = readUsage().sessions
): { model: string | null; tokens: Episode['tokens']; calls: ReturnType<typeof callsOf> } {
  const usage = sessions.filter(s => s.owner?.run_id === l.run_id),
    calls = callsOf(l.run_id, events as Parameters<typeof callsOf>[1], plan),
    roles = workflowRoles(l);
  return {
    calls,
    model:
      usage.find(s => s.owner?.role === 'general')?.model ??
      calls.find(x => x.role !== 'review')?.model.replace(/\(pinned\)$/, '') ??
      null,
    tokens: usage.length
      ? usage.flatMap(s =>
          (s.parts?.length ? s.parts : [s]).map(p => ({
            role: s.owner?.role ?? null,
            model: p.model,
            total: p.total,
          }))
        )
      : calls.map(x => ({
          role: roles?.get(x.node) === 'reviewer' || x.role === 'review' ? 'strategist' : 'general',
          model: x.model,
          total:
            typeof x.tokens?.input === 'number' && typeof x.tokens.output === 'number'
              ? x.tokens.input + x.tokens.output
              : null,
        })),
  };
}
export function foldEpisode(
  l: Ledger,
  plan: Plan,
  raw: RunView,
  events: Parameters<typeof etaInput>[2],
  asks: Asks,
  now: number,
  prior?: Prior,
  stats = runUsage(l, plan, events)
): Episode {
  const run = etaInput(l, raw, events).run,
    c = classifyRun(l, run),
    recoveryUnknown =
      c.state === 'held:recovery_admission_unknown' ||
      ['effects_unknown', 'recovery_admission_unknown'].includes(l.auto_recover_paused ?? ''),
    ownAsks = Object.fromEntries(
      Object.entries(asks).filter(([k]) => k.startsWith(`${l.run_id}:`))
    ),
    rows = evidenceRows(l, run),
    reasons = [
      ...new Set([
        ...rowReasons(rows),
        ...publishReasons(l, run, plan),
        ...(run.status !== 'completed' && run.metadata?.stop_reason?.reason === 'process_terminated'
          ? ['process_terminated']
          : []),
        ...(abandoned(l) ? ['abandoned'] : []),
        ...(l.reason ? [l.reason] : []),
        ...(recoveryUnknown ? ['recovery_admission_unknown'] : []),
        ...(l.dispositions ?? []).flatMap(d => holdReason(d.reason) ?? []),
        ...[
          run.terminal_record?.error,
          run.metadata?.error,
          ...(run.nodes ?? []).map(n => n.error),
        ].flatMap(text => (text ? [failureReason(text)] : [])),
      ]),
    ];
  const cancelled = events.some(e =>
    ['operator', 'approval_rejected', 'conversation_reset', 'fan_out'].includes(
      String((e.data as { cancel_reason?: string }).cancel_reason)
    )
  );
  if (run.status === 'cancelled' && cancelled) reasons.push('cancelled_source');
  const since = holdSince(run, l),
    signals = cockpitSignals(
      [
        {
          run_id: l.run_id,
          hold: c.state.startsWith('held:') ? c.state.slice(5) : undefined,
          since,
          disposed: holdDisposed(l, since),
        },
      ],
      ownAsks,
      now
    ),
    { model, tokens } = stats;
  // HF5 keys identify an episode by hash; legacy attempt keys share the pre-HF5 episode.
  const groups = new Map<string, Set<string>>();
  for (const [key, a] of Object.entries(ownAsks))
    if (a && !a.legacy_key) {
      const parts = key.split(':'),
        group =
          parts.slice(0, 2).join(':') +
          (/^[a-f0-9]{16}$/.test(parts[2] ?? '') ? ':' + parts[2] : '');
      const ids = groups.get(group) ?? new Set<string>();
      ids.add(a.id ?? key);
      groups.set(group, ids);
    }
  signals.dup_ask = [...groups.values()].reduce((n, ids) => n + Math.max(0, ids.size - 1), 0);
  signals.engine_suspect = Number(
    (c.state === 'held:engine_suspect' && !reasons.includes('unclassified')) ||
      reasons.some(r => reasonOf(r)?.hold === 'engine_suspect') ||
      existsSync(join(home().sa, 'incidents', l.run_id))
  );
  const repeated = (l.auto_retries ?? []).some(
    (r, i, all) =>
      r.deterministic &&
      all.slice(0, i).some(old => old.reason === r.reason && old.engine_hash === r.engine_hash)
  );
  if ((c.state === 'held:engine_suspect' && !reasons.includes('unclassified')) || repeated)
    reasons.push('engine_suspect');
  const duration_ms = Math.max(
    0,
    parseDbTimestamp(run.completed_at ?? new Date(now).toISOString()) -
      parseDbTimestamp(run.started_at ?? l.started_at)
  );
  const acceptance = plan.packages.flatMap(p => {
    const check =
      rows.find(r => r.file === `settle-${p.id}.json`) ??
      rows.find(r => r.file === `verify-${p.id}.json`);
    return p.accept.map(a => ({
      cmd: redact(a.cmd).slice(0, 240),
      ok: check ? check.data.ok === true && !check.data.failed?.includes(a.cmd) : null,
    }));
  });
  const findings = rows.flatMap(r =>
    (r.data.findings ?? []).map(
      f =>
        `| ${f.id} | ${f.severity} | ${f.status} | ${typeof f.evidence === 'string' ? redact(f.evidence) : ''} |`
    )
  );
  let diff: Episode['diff'] = null;
  if (run.working_path && !privateProject(plan.repo)) {
    const d = Bun.spawnSync(
      ['git', '-C', run.working_path, 'diff', '--numstat', plan.base_ref, 'HEAD'],
      { stdout: 'pipe', stderr: 'ignore', timeout: 5000 }
    );
    if (d.exitCode === 0) {
      const stats = d.stdout
        .toString()
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(s => s.split('\t'));
      diff = {
        files: stats.length,
        added: stats.reduce((n, s) => n + (Number(s[0]) || 0), 0),
        removed: stats.reduce((n, s) => n + (Number(s[1]) || 0), 0),
      };
    }
  }
  const decision = diagnosis(
    {
      reasons,
      signals,
      status: run.status,
      acceptance,
      dispositions: l.dispositions,
      p50_ratio: prior?.duration.p50 ? duration_ms / prior.duration.p50 : null,
    },
    repeated
  );
  return {
    ...decision,
    signals,
    id: l.run_id,
    at: new Date(now).toISOString(),
    source: 'run',
    ...(l.retro ? { retro: l.retro } : {}),
    status: run.status,
    packages: plan.packages.map(p => ({
      id: p.id,
      tag: taskTag(p.scope.write),
      risk: p.risk,
      size: p.size,
    })),
    project: plan.repo,
    tag: taskTag(plan.packages.flatMap(p => p.scope.write)),
    risk: [...plan.packages].sort((a, b) => b.risk.localeCompare(a.risk))[0].risk,
    size: plan.packages.length === 1 ? plan.packages[0].size : 'L',
    model,
    fake: runIsFake(l),
    duration_ms,
    p50_ratio: prior?.duration.p50 ? duration_ms / prior.duration.p50 : null,
    reasons,
    fingerprint: l.engine_hash ?? null,
    incidents: existsSync(join(home().sa, 'incidents', l.run_id))
      ? [`incidents/${l.run_id}/sample.json`]
      : [],
    timeline: (run.nodes ?? []).map(n => ({
      node: n.nodeId,
      state: n.state,
      started_at: n.startedAt ?? null,
      duration_ms: n.durationMs ?? null,
    })),
    acceptance,
    findings,
    diff,
    tokens,
    asks: Object.entries(ownAsks).flatMap(([k, a]) =>
      a ? [{ hold: k.split(':')[1], status: a.status }] : []
    ),
    dispositions: [
      ...(l.dispositions ?? []),
      ...(l.recoveries ?? []).map(at => ({ at, reason: 'recover', action: 'recover', ok: true })),
      ...(l.adoptions ?? []).map(a => ({ at: a.at, reason: 'adopt', action: 'adopt', ok: true })),
    ].map(d => ({
      at: d.at,
      reason: reasonOf(d.reason)?.code ?? d.reason.slice(0, 80),
      action: d.action,
      ok: d.ok,
    })),
  };
}
export function triggered(
  e: Episode,
  heldSince: string | undefined,
  etaMs: number | undefined,
  now: number
): boolean {
  return (
    (e.category === 'engine' && e.signature !== 'evidence_missing') ||
    ['failed', 'cancelled', 'lost'].includes(e.status) ||
    (e.status === 'completed' &&
      (e.asks.length > 0 ||
        e.dispositions.some(d =>
          ['ask', 'approve', 'retry', 'recover', 'adopt'].includes(d.action)
        ))) ||
    (!!heldSince && now - Date.parse(heldSince) > 1800000) ||
    (e.p50_ratio ?? 0) > 2 ||
    (!!etaMs && e.duration_ms > etaMs * 1.5) ||
    e.findings.some(f => /\| (high|blocker) \|/.test(f)) ||
    !!(e.signals.engine_suspect + e.signals.dup_ask + e.signals.orphan_hold)
  );
}
const active = (l: Lesson): boolean => l.status === 'trial' || l.status === 'stable';
const rank = (l: Lesson): number => l.helpful - 2 * l.harmful + Math.min(l.votes ?? 0, 1);
export function selectCandidates(
  project: string,
  tag: string,
  role?: string,
  category?: Category
): Lesson[] {
  return memoryState()
    .lessons.filter(
      l =>
        active(l) &&
        (!category || l.category === category) &&
        (l.tier === 'project'
          ? l.scope === project && l.tag === tag
          : l.tier === 'type'
            ? l.scope === tag
            : !!role && l.scope === role)
    )
    .sort(
      (a, b) =>
        ['project', 'type', 'role'].indexOf(a.tier) - ['project', 'type', 'role'].indexOf(b.tier) ||
        rank(b) - rank(a) ||
        a.id.localeCompare(b.id)
    );
}
export function selectLessons(
  project: string,
  query: string,
  _role?: string,
  _category?: Category
): LearningEntry[] {
  void _role;
  void _category;
  return recallLearning(project, query).entries;
}
const LESSON_POLICY = {
  control: 20,
  minOverlap: 1,
  perPack: 5,
  packBytes: 12000,
  pool: 30,
  min: 5,
  fallbackMs: 7 * 86400000,
  z: 1.96,
};
interface LessonObservation {
  project: string;
  tag: string;
  ids: string[];
  control: boolean;
  eligible_ids?: string[];
  passed?: boolean;
  exposed_at?: string;
}
const curated = (l: Lesson): l is Lesson & { curated_at: string } =>
  !!l.curated_at && (l.tier !== 'role' || l.source === 'curated' || !!l.applicability);
const matchesOriginalScope = (l: Lesson, project: string, tag: string): boolean =>
  l.tier === 'type' ? l.scope === tag : l.tag === tag && (l.tier === 'role' || l.scope === project);
function matches(l: Lesson, project: string, tag: string): boolean {
  if (l.applicability === 'all') return true;
  if (l.applicability) {
    const tags = tag.split('+');
    return l.applicability.some(t => t === tag || tags.includes(t));
  }
  return matchesOriginalScope(l, project, tag);
}
// Older observations recorded only the original project and tag.
const matchesControl = (l: Lesson, p: LessonObservation): boolean =>
  p.eligible_ids?.includes(l.id) ?? matchesOriginalScope(l, p.project, p.tag);

function lessonTerms(text: string): Set<string> {
  const terms = new Set<string>();
  const tokens =
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/\p{Script=Han}+|[a-z0-9]+/gu) ?? [];
  for (const token of tokens) {
    if (/^[a-z0-9]/.test(token)) terms.add(token);
    else {
      const chars = Array.from(token);
      for (let i = 1; i < chars.length; i++) terms.add(chars[i - 1] + chars[i]);
    }
  }
  return terms;
}

export function importLessons(file: string, now = Date.now()) {
  if (privateProject(file) || privateProject(realpathSync(file)))
    throw new Error('禁止读取该候选文件');
  const rows = z
    .array(
      z.object({
        id: field.min(1),
        merged_ids: z.array(field.min(1)),
        content: field.trim().min(1),
        applicability: applicabilitySchema.optional(),
      })
    )
    .parse(JSON.parse(readFileSync(file, 'utf8')));
  const ids = rows.flatMap(row => [row.id, ...row.merged_ids]);
  if (new Set(ids).size !== ids.length) throw new Error('候选或合并 ID 重复');
  const at = new Date(now).toISOString();
  let imported = 0,
    merged = 0;
  const backup = memoryWrite(state => {
    const all = new Map(state.lessons.map(l => [l.id, l])),
      changed: Lesson[] = [];
    const find = (id: string) => {
      const lesson = all.get(id);
      if (!lesson) throw new Error(`找不到经验 ID ${id}`);
      if (lesson.tier === 'project' && privateProject(lesson.scope))
        throw new Error(`经验 ${id} 属于受保护范围`);
      return lesson;
    };
    for (const row of rows) {
      const old = find(row.id),
        evidence = [...new Set([...old.evidence, ...row.merged_ids])];
      const applicability = Array.isArray(row.applicability)
        ? [...new Set(row.applicability)].sort()
        : (row.applicability ?? old.applicability);
      const recurate =
        old.source !== 'curated' ||
        old.do !== row.content ||
        evidence.length !== old.evidence.length;
      if (recurate || JSON.stringify(applicability) !== JSON.stringify(old.applicability)) {
        const next: Lesson = { ...old, applicability };
        if (recurate)
          Object.assign(next, {
            evidence,
            do: row.content,
            source: 'curated',
            curated_at: at,
            status: 'trial',
            status_at: undefined,
            helpful: 0,
            harmful: 0,
            votes: 0,
            exposures: 0,
            last_exposed_at: undefined,
            exposure_outcomes: 0,
            exposure_passes: 0,
          } satisfies Partial<Lesson>);
        all.set(next.id, next);
        changed.push(next);
        imported++;
      }
      for (const id of row.merged_ids) {
        const lesson = find(id);
        if (!active(lesson)) continue;
        const next: Lesson = { ...lesson, status: 'retired', status_at: at };
        all.set(id, next);
        changed.push(next);
        merged++;
      }
    }
    const count = [...all.values()].filter(l => curated(l) && active(l)).length;
    if (changed.length && count > LESSON_POLICY.pool)
      throw new Error(`可注入经验 ${String(count)} 条，超过上限 ${String(LESSON_POLICY.pool)} 条`);
    return { lessons: changed };
  }, true);
  return { imported, merged, backup: backup ?? null };
}

export function lessonSources({ entries }: ReturnType<typeof memoryState>) {
  const outcomes = entries
    .flatMap(e => e.trial?.packages ?? [])
    .filter(p => p.control && p.passed !== undefined);
  const lessons = entries.flatMap(e => e.lessons);
  return Object.fromEntries(
    (['local', 'remote', 'curated'] as const).map(source => {
      const history = lessons.filter(l => l.source === source && curated(l)),
        rows = [...new Map(history.map(l => [l.id, l])).values()];
      const controls = outcomes.filter(p => rows.some(l => matchesControl(l, p)));
      const observed = rows.reduce((sum, l) => sum + (l.exposure_outcomes ?? 0), 0),
        passed = rows.reduce((sum, l) => sum + (l.exposure_passes ?? 0), 0),
        promoted = new Set(history.filter(l => l.status === 'stable').map(l => l.id)),
        retired = new Set(history.filter(l => l.status === 'retired').map(l => l.id));
      return [
        source,
        {
          selected: rows.length,
          adjudicated: new Set([...promoted, ...retired]).size,
          promoted: promoted.size,
          retired: retired.size,
          pass_rate_delta:
            observed && controls.length
              ? passed / observed - controls.filter(p => p.passed).length / controls.length
              : null,
        },
      ];
    })
  );
}
export const lessonControl = (run: string): boolean =>
  createHash('sha256').update(run).digest().readUInt32BE() / 2 ** 32 < LESSON_POLICY.control / 100;

export function wilson(successes: number, n: number): [number, number] {
  if (!n) return [0, 1];
  const p = successes / n,
    z = LESSON_POLICY.z,
    d = 1 + z ** 2 / n;
  const center = (p + z ** 2 / (2 * n)) / d;
  const radius = (z * Math.sqrt((p * (1 - p) + z ** 2 / (4 * n)) / n)) / d;
  return [p === 0 ? 0 : center - radius, p === 1 ? 1 : center + radius];
}
const lessonInterval = (l: Lesson) => wilson(l.exposure_passes ?? 0, l.exposure_outcomes ?? 0);
const byUpper = (a: Lesson, b: Lesson): number =>
  lessonInterval(b)[1] - lessonInterval(a)[1] || a.id.localeCompare(b.id);

export function injectMemory(plan: Plan, dir: string, run: string): Record<string, string[]> {
  const path = join(dir, 'learning.json');
  if (existsSync(path))
    return (JSON.parse(readFileSync(path, 'utf8')) as { ids: Record<string, string[]> }).ids;
  const disabled = !memoryOn() || privateProject(plan.repo);
  const selections: Record<string, Learning> = disabled
    ? {}
    : selectLearning(
        plan.repo,
        Object.fromEntries(
          plan.packages.map(p => [
            p.id,
            [p.goal, ...(p.requirements ?? []).map(r => r.text)].join('\n'),
          ])
        )
      );
  let project: string | undefined,
    pool: Lesson[] = [];
  if (!disabled) {
    try {
      project = realpathSync(plan.repo);
      pool = memoryState()
        .lessons.filter(l => curated(l) && active(l))
        .sort(byUpper)
        .slice(0, LESSON_POLICY.pool);
    } catch {
      memoryLog('lesson selection unavailable');
    }
  }
  for (const p of plan.packages) {
    const selection = selections[p.id] ?? { status: 'disabled', data_only: true, entries: [] };
    // Count matching terms, as stable learning recall does, using task text as the vocabulary.
    const terms = lessonTerms([p.title, p.goal, ...p.scope.write].join('\n'));
    const tag = taskTag(p.scope.write);
    const candidates = project
      ? pool
          .filter(l => matches(l, project, tag))
          .map(l => ({
            l,
            score: [...lessonTerms(l.when + '\n' + l.do)].filter(term => terms.has(term)).length,
          }))
          .filter(({ score }) => score >= LESSON_POLICY.minOverlap)
          .sort((a, b) => b.score - a.score || byUpper(a.l, b.l))
      : [];
    if (!candidates.length) {
      selections[p.id] = selection;
      continue;
    }
    const control = lessonControl(run);
    const relevant: LearningEntry[] = [];
    for (const { l } of candidates) {
      const entry: LearningEntry = {
        id: l.id,
        scope:
          l.applicability === 'all'
            ? 'all'
            : l.applicability
              ? `type:${l.applicability.join(',')}`
              : `${l.tier}:${l.scope}`,
        domain: 'engineering',
        claim: l.do,
        applies_when: l.when,
        not_when: l.dont,
        evidence: l.evidence,
        source: 'reflection',
        status: l.status === 'stable' ? 'active' : 'trial',
      };
      if (Buffer.byteLength(JSON.stringify([...relevant, entry])) <= LESSON_POLICY.packBytes)
        relevant.push(entry);
      if (relevant.length === LESSON_POLICY.perPack) break;
    }
    const entries = control ? [] : relevant;
    for (const entry of selection.entries)
      if (
        entries.length < LESSON_POLICY.perPack &&
        Buffer.byteLength(JSON.stringify([...entries, entry])) <= LESSON_POLICY.packBytes
      )
        entries.push(entry);
    selections[p.id] = {
      ...selection,
      ...(entries.length ? { status: 'available' } : {}),
      entries,
      lesson_control: control,
      ...(control ? { lesson_control_ids: relevant.map(l => l.id) } : {}),
    };
  }
  const ids = Object.fromEntries(
    Object.entries(selections)
      .filter(([, s]) => s.entries.length)
      .map(([id, s]) => [id, s.entries.map(e => e.id)])
  );
  writeAtomic(path, JSON.stringify({ version: 1, data_only: true, selections, ids }) + '\n');
  return ids;
}

export function maintainLessons(
  run?: { id: string; at?: string; packages: LessonObservation[] },
  now = Date.now()
): void {
  memoryWrite(s => {
    if (run && s.entries.some(e => e.scored === run.id)) return { lessons: [] };
    const at = run?.at ?? new Date(now).toISOString(),
      packages = run?.packages ?? [];
    const trials = s.entries.flatMap(e => (e.trial ? [e.trial] : []));
    trials.push({ at, packages });
    const outcomes = trials.flatMap(t => t.packages).filter(p => p.passed !== undefined);
    const recent = trials
      .filter(t => Date.parse(t.at) >= now - LESSON_POLICY.fallbackMs)
      .flatMap(t => t.packages)
      .filter(p => p.passed !== undefined);
    const rate = (ps: LessonObservation[]) => ps.filter(p => p.passed).length / ps.length;
    const global = rate(recent),
      changed = new Map<string, Lesson>();
    const pool = s.lessons.filter(curated).flatMap(old => {
      const l = { ...old };
      for (const p of packages.filter(
        p =>
          p.ids.includes(l.id) &&
          (!p.exposed_at || parseDbTimestamp(p.exposed_at) >= Date.parse(l.curated_at))
      )) {
        l.exposures = (l.exposures ?? 0) + 1;
        const exposed = p.exposed_at ?? at;
        if (!l.last_exposed_at || exposed > l.last_exposed_at) l.last_exposed_at = exposed;
        if (p.passed !== undefined) {
          l.exposure_outcomes = (l.exposure_outcomes ?? 0) + 1;
          l.exposure_passes = (l.exposure_passes ?? 0) + Number(p.passed);
          if (p.passed) l.helpful++;
          else l.harmful++;
        }
      }
      if (active(l) && (l.exposure_outcomes ?? 0) >= LESSON_POLICY.min) {
        const controls = outcomes.filter(p => p.control && matchesControl(l, p));
        const baseline = controls.length >= LESSON_POLICY.min ? rate(controls) : global;
        const [lower, upper] = lessonInterval(l);
        if (upper < baseline) l.status = 'retired';
        else if (lower > baseline) l.status = 'stable';
        if (l.status !== old.status) l.status_at = new Date(now).toISOString();
      }
      if (JSON.stringify(l) !== JSON.stringify(old)) changed.set(l.id, l);
      return active(l) ? [l] : [];
    });
    for (const l of pool.sort(byUpper).slice(LESSON_POLICY.pool))
      changed.set(l.id, { ...l, status: 'retired', status_at: new Date(now).toISOString() });
    return {
      lessons: [...changed.values()],
      ...(run
        ? {
            scored: run.id,
            hit_ids: [...new Set(packages.flatMap(p => p.ids))],
            trial: { at, packages },
          }
        : {}),
    };
  });
}
export function lintPlan(
  plan: Plan,
  override?: string,
  now = Date.now()
): { warnings: string[]; rejected: boolean; override?: string } {
  const warnings: string[] = [];
  const rejected = false;
  if (!memoryOn()) return { warnings, rejected };
  const priors = memoryJson<Partial<Record<string, Prior>>>(join(root(), 'priors.json'), {}),
    model = runAliases(plan.console ?? 'claude')['@sa-coder'].model;
  let suggested = 0,
    duration = 0;
  for (const p of plan.packages) {
    const prior = priors[priorKey(plan.repo, p, model)];
    if (!prior || prior.n < 5) continue;
    duration = Math.max(duration, prior.duration.p50);
    if (prior.tokens.n >= 5) suggested += prior.tokens.p50;
  }
  if (suggested && !plan.budget.unlimited_tokens && plan.budget.weighted_tokens < suggested / 2) {
    warnings.push(`预算低于 p50 一半；建议 weighted_tokens >= ${String(Math.ceil(suggested))}`);
  }
  if (duration && plan.deadline !== undefined && Date.parse(plan.deadline) < now + duration) {
    warnings.push(`截止不现实；建议 deadline >= ${new Date(now + duration).toISOString()}`);
  }
  return {
    warnings,
    rejected,
    ...(override?.trim() ? { override: redact(override).slice(0, 240) } : {}),
  };
}
export const reflectionLimit = (): number =>
  z
    .number()
    .int()
    .nonnegative()
    .parse(
      memoryJson<{ daily_tokens?: number }>(join(root(), 'config.json'), {}).daily_tokens ?? 5000000
    );
export function reflectionQueue(all: Episode[], entries: Entry[], now: number): Episode[] {
  const done = new Set(entries.flatMap(e => (e.reflected ? [e.reflected] : [])));
  const key = (e: Episode): string => JSON.stringify([e.project, e.tag, e.category, e.signature]);
  const attempted = new Set(all.filter(e => done.has(e.id)).map(key));
  const seen = new Set<string>();
  return all.filter(e => {
    const identity = key(e);
    const ordinary = ['completed', 'done'].includes(e.status);
    if (
      done.has(e.id) ||
      (!ordinary && (attempted.has(identity) || seen.has(identity))) ||
      ['engine', 'transient'].includes(e.category) ||
      privateProject(e.project) ||
      e.fake ||
      (!ordinary && !triggered(e, undefined, undefined, now))
    )
      return false;
    seen.add(identity);
    return true;
  });
}
export function memoryData(now = Date.now()): {
  deliveries: Record<string, Delivery>;
  lessons: Lesson[];
  all: (Episode & { result: string })[];
  hits: Record<string, number>;
  scored: number;
  hitRuns: number;
  states: Record<Lesson['status'], number>;
  categories: Record<Category, number>;
  reflection: { day: string; tokens: number; limit: number; yellow: boolean };
  queued: number;
  recent: (Episode & { result: string })[];
} {
  const s = memoryState(),
    all = episodes(),
    day = engineDay(now),
    tokens = s.entries.filter(e => e.day === day).reduce((n, e) => n + (e.tokens ?? 0), 0),
    done = new Map(
      s.entries
        .filter(e => Boolean(e.reflected))
        .map(e => [
          e.reflected ?? e.reflection?.episode ?? '',
          e.result ?? e.reflection?.state ?? '未提炼',
        ])
    );
  const queue = reflectionQueue(all, s.entries, now);
  const categories: Record<Category, number> = {
    engine: 0,
    plan: 0,
    project: 0,
    role: 0,
    transient: 0,
  };
  for (const e of all) categories[e.category]++;
  const history = all
    .sort((a, b) => b.at.localeCompare(a.at))
    .map(e => ({
      ...e,
      result:
        done.get(e.id) ??
        (privateProject(e.project)
          ? '仅分诊：私有项目'
          : e.category === 'engine'
            ? `机制化需求 · 准确率 ${mechanismAccuracy(e.signature) || '—'}`
            : e.category === 'transient'
              ? '仅计数'
              : '排队'),
    }));
  const seen = new Map<string, Lesson>(),
    hits: Record<string, number> = {};
  let scored = 0,
    hitRuns = 0;
  for (const entry of s.entries) {
    let hit = (entry.hit_ids?.length ?? 0) > 0;
    for (const l of entry.lessons) {
      const old = seen.get(l.id);
      if (l.last_hit !== l.created_at && l.last_hit !== old?.last_hit)
        hits[l.id] = (hits[l.id] ?? 0) + 1;
      if (entry.scored && old && l.helpful + l.harmful > old.helpful + old.harmful) hit = true;
      seen.set(l.id, l);
    }
    if (entry.scored) {
      scored++;
      if (hit) hitRuns++;
    }
  }
  const deliveries =
    memoryJson<FoldIndex | null>(join(root(), 'fold-index.json'), null)?.deliveries ?? {};
  return {
    deliveries,
    lessons: s.lessons,
    all: history,
    hits: Object.assign(
      hits,
      Object.fromEntries(
        s.lessons.flatMap(l => (l.exposures === undefined ? [] : [[l.id, l.exposures]]))
      )
    ),
    scored,
    hitRuns,
    categories,
    states: Object.fromEntries(
      ['trial', 'stable', 'retired', 'mechanized'].map(status => [
        status,
        s.lessons.filter(l => l.status === status).length,
      ])
    ) as Record<Lesson['status'], number>,
    reflection: {
      day,
      tokens,
      limit: reflectionLimit(),
      yellow:
        tokens >= reflectionLimit() || (queue.length > 0 && tokens + 9216 > reflectionLimit()),
    },
    queued: queue.length,
    recent: history.slice(0, 10),
  };
}
interface LiveFold {
  stamp: string;
  episode: Episode;
  hold?: string;
  since: string;
  prior_ms: number;
}
export interface Delivery {
  status: string;
  packages: number;
  tokens: number | null;
}
interface FoldIndex {
  version?: number;
  deliveries?: Record<string, Delivery>;
  errors?: Record<string, string[]>;
  live?: Partial<Record<string, LiveFold>>;
  day: string;
  terminal: Record<string, string>;
  samples: Record<string, { key: string; duration: number; tokens: number | null }[]>;
}
export function memoryTick(
  asks: Asks,
  now = Date.now(),
  kick = true,
  dryRun = false
): {
  categories: Record<Category, number>;
  episodes: Episode[];
  errors: { id: string; reason: string }[];
} {
  void kick;
  const result = {
    categories: { engine: 0, plan: 0, project: 0, role: 0, transient: 0 },
    episodes: [] as Episode[],
    errors: [] as { id: string; reason: string }[],
  };
  if (!memoryOn() && !dryRun) return result;
  const day = engineDay(now),
    indexFile = join(root(), 'fold-index.json');
  const index = dryRun
    ? ({ day: '', terminal: {}, samples: {} } as FoldIndex)
    : memoryJson<FoldIndex>(indexFile, { day: '', terminal: {}, samples: {} });
  // Rebuild old total-token priors and backfill all terminal runs once.
  if (index.version !== 2) {
    index.terminal = {};
    index.samples = {};
    index.day = '';
    index.version = 2;
  }
  const deliveries = (index.deliveries ??= {});
  const live = (index.live ??= {});
  const seedErrors = !index.errors,
    foldErrors = (index.errors ??= {});
  if (seedErrors)
    for (const record of memoryErrors()) (foldErrors[record.id] ??= []).push(record.reason);
  const reused: { l: Ledger; cache: LiveFold }[] = [];
  let changed = index.day !== day || seedErrors;
  const error = (id: string, e: unknown): void => {
    const reason =
      e instanceof SyntaxError
        ? 'invalid_json'
        : e instanceof Error && e.message.includes('路径越界')
          ? 'path_outside'
          : ((e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined) ?? 'fold_failed');
    result.errors.push({ id, reason });
    if (!dryRun && !(foldErrors[id] ?? []).includes(reason)) {
      (foldErrors[id] ??= []).push(reason);
      changed = true;
      mkdirSync(root(), { recursive: true });
      appendFileSync(join(root(), 'errors.jsonl'), JSON.stringify({ id, reason }) + '\n');
    }
  };
  const emit = (e: Episode): void => {
    result.episodes.push(e);
    result.categories[e.category]++;
    if (!dryRun) saveEpisode(e);
  };
  try {
    const observed: {
      l: Ledger;
      plan: Plan;
      raw: RunView;
      events: Parameters<typeof etaInput>[2];
      stats: ReturnType<typeof runUsage>;
      stamp: string;
      revision: string | null;
    }[] = [];
    asks = persistedSignals(asks);
    const usage = readUsage();
    const runSessions = new Map<string, typeof usage.sessions>();
    for (const session of usage.sessions) {
      const id = session.owner?.run_id;
      if (!id) continue;
      if (!runSessions.has(id)) runSessions.set(id, []);
      runSessions.get(id)?.push(session);
    }
    const runAsks = new Map<string, Asks>();
    for (const [key, ask] of Object.entries(asks)) {
      const id = key.split(':', 1)[0];
      const group = runAsks.get(id) ?? {};
      group[key] = ask;
      runAsks.set(id, group);
    }
    for (const { ledger: l, stamp } of stateLedgers()) {
      const id = l.run_id;
      try {
        if (index.terminal[id] === stamp) continue;
        const native = dryRun ? null : runRevision(l.archon_run_id),
          revision = native
            ? stamp +
              ':' +
              native +
              ':' +
              new Bun.CryptoHasher('sha256')
                .update(JSON.stringify(runAsks.get(id) ?? {}))
                .digest('hex')
            : null;
        const cached = live[id];
        if (revision && cached?.stamp === revision) {
          reused.push({ l, cache: cached });
          continue;
        }
        const snapshot = memoryJson<unknown>(join(l.gen_dir, 'plan.json'), null, l);
        if (
          !z
            .object({
              repo: z.string(),
              packages: z
                .array(
                  z.object({
                    id: z.string(),
                    risk: z.string(),
                    size: z.string(),
                    scope: z.object({ write: z.array(z.string()) }),
                  })
                )
                .min(1),
            })
            .safeParse(snapshot).success
        )
          continue;
        const plan = snapshot as Plan,
          raw = archonJson(
            ['workflow', 'get', l.archon_run_id, '--verbose', '--events'],
            l.repo
          ) as unknown as RunView & { events: Parameters<typeof etaInput>[2] };
        if (!Array.isArray(raw.events)) throw new Error('events missing');
        const events = raw.events,
          run = etaInput(l, raw, events).run,
          stats = runUsage(l, plan, events, runSessions.get(id) ?? []);
        observed.push({ l, plan, raw: run, events, stats, stamp, revision });
        if (['completed', 'failed', 'cancelled'].includes(run.status)) {
          deliveries[id] = {
            status: run.status,
            packages: plan.packages.length,
            tokens:
              stats.tokens.length && stats.tokens.every(t => t.total !== null)
                ? stats.tokens.reduce((n, t) => n + (t.total ?? 0), 0)
                : null,
          };
          const previous = JSON.stringify(index.samples[id]);
          const settledCalls = callsOf(
            l.run_id,
            events.filter(e => e.event_type !== 'node_started') as Parameters<typeof callsOf>[1],
            plan
          );
          index.samples[id] = plan.packages.flatMap(p => {
            const calls = stats.calls.filter(
                c => c.node === `code-${p.id}` || c.node === `repair-${p.id}`
              ),
              budgetEvents =
                plan.packages.length === 1
                  ? events
                  : events.filter(
                      e => e.step_name === `code-${p.id}` || e.step_name === `repair-${p.id}`
                    ),
              weighted = budgetUsage(
                budgetEvents as Parameters<typeof budgetUsage>[0],
                loadTiers().policy.budget_floor.S
              );
            const duration =
              plan.packages.length === 1
                ? parseDbTimestamp(run.completed_at ?? '') -
                  parseDbTimestamp(run.started_at ?? l.started_at)
                : calls.every(c => c.exec_ms !== null)
                  ? calls.reduce((n, c) => n + (c.exec_ms ?? 0), 0)
                  : 0;
            return calls.length > 0 &&
              settledCalls.filter(c => c.node === `code-${p.id}` || c.node === `repair-${p.id}`)
                .length === calls.length &&
              ['completed', 'failed'].includes(run.status) &&
              Number.isFinite(duration) &&
              duration > 0
              ? [
                  {
                    key: priorKey(plan.repo, p, stats.model),
                    duration,
                    tokens: budgetEvents.some(
                      e =>
                        ['node_completed', 'node_failed'].includes(e.event_type) &&
                        /^(code|repair|fix|review)-/.test(e.step_name ?? '') &&
                        (e.data as Parameters<typeof budgetUsage>[0][number]['data'])?.spend?.tokens
                          ?.source === 'provider'
                    )
                      ? weighted.weighted_tokens
                      : null,
                  },
                ]
              : [];
          });
          changed ||= previous !== JSON.stringify(index.samples[id]);
        }
      } catch (e) {
        error(id, e);
      }
    }
    const priorOf = (ss: { duration: number; tokens: number | null }[]): Prior => {
      const totals = ss.flatMap(v => (v.tokens === null ? [] : [v.tokens]));
      return {
        n: ss.length,
        duration: quantiles(ss.map(v => v.duration)),
        tokens: { n: totals.length, ...quantiles(totals) },
      };
    };
    const samples = Object.values(index.samples).flat(),
      priors = changed
        ? Object.fromEntries(
            [...new Set(samples.map(s => s.key))].map(key => [
              key,
              priorOf(samples.filter(s => s.key === key)),
            ])
          )
        : {};
    const eta = memoryJson<{ runs?: Record<string, { weight: number }> }>(
      join(home().sa, 'usage', 'eta.json'),
      {}
    ).runs;
    for (const { l, cache } of reused)
      try {
        const e = {
            ...cache.episode,
            at: new Date(now).toISOString(),
            duration_ms: Math.max(
              0,
              cache.episode.duration_ms + now - Date.parse(cache.episode.at)
            ),
          },
          etaMs = (eta?.[l.run_id]?.weight ?? 0) * 1000;
        e.p50_ratio = cache.prior_ms ? e.duration_ms / cache.prior_ms : null;
        e.signals = {
          ...e.signals,
          orphan_hold: cockpitSignals(
            [
              {
                run_id: l.run_id,
                hold: cache.hold,
                since: cache.since,
                disposed: holdDisposed(l, cache.since),
              },
            ],
            asks,
            now
          ).orphan_hold,
        };
        Object.assign(e, diagnosis({ ...e, overrun: etaMs > 0 && e.duration_ms > etaMs * 1.5 }));
        if (triggered(e, cache.hold ? cache.since : undefined, etaMs, now)) emit(e);
      } catch (e) {
        error(l.run_id, e);
      }
    for (const { l, plan, raw, events, stats, stamp, revision } of observed)
      try {
        const prior = priorOf(
            Object.entries(index.samples)
              .filter(([id]) => id !== l.run_id)
              .flatMap(([, ss]) => ss)
              .filter(s => s.key === priorKey(plan.repo, plan.packages[0], stats.model))
          ),
          e = foldEpisode(l, plan, raw, events, runAsks.get(l.run_id) ?? {}, now, prior, stats),
          etaMs = (eta?.[l.run_id]?.weight ?? 0) * 1000;
        const heldSince = raw.status === 'paused' ? holdSince(raw, l) : undefined;
        if (
          triggered(e, heldSince, etaMs, now) ||
          existsSync(join(root(), 'episodes', `${e.id}.json`))
        ) {
          if (
            e.category === 'engine' &&
            e.signature === 'evidence_missing' &&
            etaMs > 0 &&
            e.duration_ms > etaMs * 1.5
          )
            Object.assign(e, diagnosis({ ...e, overrun: true }));
          emit(e);
        }
        if (['completed', 'failed', 'cancelled'].includes(raw.status)) {
          if (!dryRun && lessonTrialEligible(e.project, e.fake)) {
            const art = artifactsOf(raw);
            maintainLessons(
              {
                id: l.run_id,
                at: raw.completed_at ?? undefined,
                packages: plan.packages.flatMap(p => {
                  const node = `code-${p.id}`;
                  const executed = raw.nodes?.find(
                    n => n.nodeId === node && ['completed', 'failed', 'running'].includes(n.state)
                  );
                  if (!executed) return [];
                  const pack = confined(l, join(art, 'contexts', `${node}.md`));
                  const proof = memoryJson<(LessonExposure & { sha: string }) | null>(
                    join(art, 'contexts', `${node}.lessons.json`),
                    null,
                    l
                  );
                  const rendered =
                    proof &&
                    pack &&
                    createHash('sha256').update(readFileSync(pack)).digest('hex') === proof.sha;
                  const verify = `verify-${p.id}`;
                  const attempts = events.filter(
                    e =>
                      e.step_name === verify &&
                      ['node_completed', 'node_failed'].includes(e.event_type)
                  );
                  const output = (
                    attempts[0]?.data as { structured_output?: { ok?: unknown } } | null
                  )?.structured_output;
                  // A replay can replace the artifact. Use it only when there is no competing attempt.
                  const first =
                    output ??
                    (attempts.length <= 1
                      ? memoryJson<{ ok?: unknown } | null>(join(art, `${verify}.json`), null, l)
                      : null);
                  const passed =
                    p.accept.length && typeof first?.ok === 'boolean' ? first.ok : undefined;
                  if (!rendered && passed === undefined) return [];
                  return [
                    {
                      project: e.project,
                      tag: taskTag(p.scope.write),
                      passed,
                      exposed_at: executed.startedAt,
                      ids: rendered ? proof.ids : [],
                      control: !!(rendered && proof.control),
                      ...(rendered && proof.eligible_ids
                        ? { eligible_ids: proof.eligible_ids }
                        : {}),
                    },
                  ];
                }),
              },
              now
            );
          }
          index.terminal[l.run_id] = stamp;
          live[l.run_id] = undefined;
        } else if (revision) {
          const c = classifyRun(l, raw);
          live[l.run_id] = {
            stamp: revision,
            episode: e,
            hold: c.state.startsWith('held:') ? c.state.slice(5) : undefined,
            since: holdSince(raw, l),
            prior_ms: prior.duration.p50,
          };
        }
      } catch (e) {
        error(l.run_id, e);
      }
    const { jobs, bad } = readJobs();
    for (const id of bad) error(id.split(':')[0], new SyntaxError());
    for (const j of jobs)
      try {
        const id = `job-${j.id}`,
          lostWithEvidence = lostJobHasExitEvidence(j),
          stamp = JSON.stringify([
            j.state,
            j.ended_at,
            j.exit_code,
            j.role,
            j.card,
            ...(j.state === 'lost' ? [lostWithEvidence] : []),
          ]);
        if (
          !j.role ||
          j.state === 'running' ||
          j.title.startsWith('memory-reflect:') ||
          index.terminal[id] === stamp
        )
          continue;
        const duration_ms = Date.parse(j.ended_at ?? '') - Date.parse(j.started_at),
          history = jobs
            .filter(h => h.id !== j.id && h.role === j.role && h.ended_at)
            .map(h => Date.parse(h.ended_at ?? '') - Date.parse(h.started_at)),
          p50 = quantiles(history).p50;
        if (['failed', 'lost'].includes(j.state) || (p50 > 0 && duration_ms > p50 * 2)) {
          const signals = {
              engine_suspect: Number(lostWithEvidence),
              dup_ask: 0,
              orphan_hold: 0,
              stale_answer: 0,
            },
            reasons =
              j.state === 'failed' && j.role === 'strategist'
                ? ['review_failed']
                : j.state === 'failed' && j.role === 'general'
                  ? ['coder_partial']
                  : j.state === 'lost' && !lostWithEvidence
                    ? ['unclassified']
                    : [],
            decision =
              j.state === 'failed'
                ? { category: 'role' as const, signature: `${j.role}_job_failed` }
                : diagnosis({
                    reasons,
                    signals,
                    status: j.state,
                    overrun: p50 > 0 && duration_ms > p50 * 2,
                  });
          emit({
            ...decision,
            id,
            at: new Date(now).toISOString(),
            source: 'job',
            status: j.state,
            packages: [],
            project: j.cwd,
            tag: `${j.role ?? 'unassigned'}:${j.card ? basename(j.card, '.md') : 'job'}`,
            risk: 'G0',
            size: 'S',
            model: j.model,
            fake: j.kind === 'other',
            duration_ms: Number.isFinite(duration_ms) ? duration_ms : 0,
            p50_ratio: p50 ? duration_ms / p50 : null,
            reasons,
            fingerprint: null,
            incidents: [],
            timeline: [],
            acceptance: [],
            findings: [],
            diff: null,
            tokens: usage.sessions
              .filter(s => s.owner?.job_id === j.id)
              .map(s => ({ role: j.role ?? null, model: s.model, total: s.total })),
            asks: [],
            dispositions: [],
            signals,
          });
        }
        index.terminal[id] = stamp;
      } catch (e) {
        error(`job-${j.id}`, e);
      }
    if (!dryRun) {
      try {
        deliverEngineDefects(asks);
      } catch {
        memoryLog('engine handoff skipped; next tick retries');
      }
      mkdirSync(root(), { recursive: true });
      if (changed) {
        writeAtomic(join(root(), 'priors.json'), JSON.stringify(priors));
        maintainLessons(undefined, now);
      }
      index.day = day;
      writeAtomic(indexFile, JSON.stringify(index));
    }
  } catch (e) {
    error('tick', e);
  }
  return result;
}

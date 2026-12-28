// superagent 确定性节点（bun）：INPUTS_KIND 选择环境/验收/交付判定/合入命令；永不 push。
import reasons from './reasons.json';
import { checkoutFingerprint } from './checkout-integrity';
import { freezeContext, prefetchCodegraphBlastRadius, roleContext } from './sa-context';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  linkSync,
  unlinkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as TestGraphModule from './test-graph';
import type { MemoryReading } from '../../../src/memory-pressure';
// 只引类型：Bun 转译时擦除，复制到 gen 目录后不依赖 src/
import type { Check, Plan, Pkg } from '../../../src/plan';
import type {
  Accept,
  Adjudication,
  CheckFailure,
  CommandResult,
  Completion,
  CoderOutput,
  DeliveryDecision,
  Disposition,
  RequirementContract,
  ReviewerOutput,
  StructuredCases,
} from '../../../src/contract';
export type { Accept, CheckFailure, Completion, DeliveryDecision } from '../../../src/contract';
import type { Ledger as OperatorLedger } from '../../../src/cli';
import { budgetReason, readPolicyAttempts, type PolicyAttempt } from './policy-attempts';
import { FAILURE_CLASSES, failureClass, type FailureClass } from './failure-class';
import { nativeEvidence } from './native-models';
import type { OwnedWorktree } from '@archon/workflows/schemas/workflow-run';
import { envPrecheck, provisionEnvironment, staticAcceptanceFailures } from './env-precheck';
import type { StreamedSubprocessError } from '@archon/workflows/subprocess-output';

type ContractFinding = ReviewerOutput['findings'][number];
export type Finding = Omit<ContractFinding, 'failure_class' | 'command'> &
  Partial<Pick<ContractFinding, 'failure_class' | 'command'>>;
export type Review = Pick<ReviewerOutput, 'status' | 'debt'> & { findings: Finding[] };
type Coder = Pick<CoderOutput, 'status' | 'error_class'> &
  Partial<Pick<CoderOutput, 'needs' | 'blockers' | 'changed_files'>>;
/** sa-check uses these fields from the complete frozen <gen>/policy.json. */
interface Policy {
  risk_paths: string[];
  code_extensions: string[];
  exempt_paths: string[];
  budget_floor: Record<string, number>;
}
interface ReviewEffortPolicy {
  effort: {
    reviewer: Record<string, string>;
    G2_reviewer: Record<string, string>;
  };
}

/** The shared R1..Rn policy ladder is the sole owner of the review-round limit. */
export function reviewRoundLimit(policy: ReviewEffortPolicy): number {
  const rounds = (values: Record<string, string>): string[] =>
    Object.keys(values).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const expected = rounds(policy.effort.reviewer);
  if (
    !expected.length ||
    expected.some((round, index) => round !== `R${String(index + 1)}`) ||
    JSON.stringify(rounds(policy.effort.G2_reviewer)) !== JSON.stringify(expected)
  )
    throw new Error('tiers.policy.effort: reviewer round ladders must be equal and contiguous');
  return expected.length;
}

const env = (k: string): string => process.env[`INPUTS_${k}`] ?? '';

/** loop_group 的 iteration 是唯一动态轮次来源，旧静态节点仍可通过 tag 兼容。 */
export const engineLoopIteration = (): number => {
  try {
    const value = JSON.parse(process.env.ARCHON_NODE_EXECUTION ?? '') as {
      invocation?: { loopPath?: { iteration?: unknown }[] };
    };
    const iteration = value.invocation?.loopPath?.at(-1)?.iteration;
    return typeof iteration === 'number' && Number.isInteger(iteration) && iteration > 0
      ? iteration
      : 0;
  } catch {
    return 0;
  }
};

export interface LogicalLoopState {
  logicalRound: number;
  physicalRound: number;
  replay: boolean;
  attemptStartPhysical: number;
}

const loopOutput = (event: RunEvent): Record<string, unknown> | undefined => {
  const data = event.data as { structured_output?: unknown; node_output?: unknown } | undefined;
  const raw = data?.structured_output ?? data?.node_output;
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return undefined;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

const eventPhysicalRound = (event: RunEvent): number => {
  const iteration = event.data?.invocation?.loopPath?.at(-1)?.iteration;
  return typeof iteration === 'number' && Number.isInteger(iteration) && iteration > 0
    ? iteration
    : 0;
};

/** Derive a loop round from immutable event history and the current physical iteration. */
export const logicalLoopStateFromEvents = (
  events: RunEvent[],
  milestone: string,
  physicalRound: number
): LogicalLoopState => {
  const lastAttemptIdx = events.reduce(
    (index, event, current) =>
      event.step_name === `attempt-${milestone}` && event.event_type === 'node_completed'
        ? current
        : index,
    -1
  );
  const hasPriorLoop = events
    .slice(0, Math.max(0, lastAttemptIdx))
    .some(event => event.step_name?.startsWith(`review-loop-${milestone}.`));
  if (!physicalRound || !hasPriorLoop)
    return {
      logicalRound: physicalRound,
      physicalRound,
      replay: false,
      attemptStartPhysical: physicalRound,
    };

  const previousAttemptIdx = events.reduce(
    (index, event, current) =>
      current < lastAttemptIdx &&
      event.step_name === `attempt-${milestone}` &&
      event.event_type === 'node_completed'
        ? current
        : index,
    -1
  );
  const failedPhysical =
    events
      .slice(previousAttemptIdx + 1, Math.max(0, lastAttemptIdx))
      .map(event => ({ event, physical: eventPhysicalRound(event) }))
      .reverse()
      .find(({ event, physical }) => {
        if (event.step_name !== `review-loop-${milestone}.gate-${milestone}` || !physical)
          return false;
        const output = loopOutput(event);
        return (
          output?.reason === 'finding_stuck' ||
          (output?.decision as Record<string, unknown> | undefined)?.reason === 'finding_stuck'
        );
      })?.physical ?? 0;
  const firstHandoffPhysical =
    events
      .slice(lastAttemptIdx + 1)
      .map(event => ({ event, physical: eventPhysicalRound(event) }))
      .find(
        ({ event, physical }) =>
          physical > 0 &&
          event.event_type === 'node_completed' &&
          (event.step_name === `review-loop-${milestone}.handoff-${milestone}` ||
            event.step_name === `review-loop-${milestone}.loop_iteration_started`)
      )?.physical ?? 0;
  const attemptStartPhysical = failedPhysical || firstHandoffPhysical || physicalRound;
  const replay = physicalRound < attemptStartPhysical;
  return {
    logicalRound: replay ? 1 : physicalRound - attemptStartPhysical + 1,
    physicalRound,
    replay,
    attemptStartPhysical,
  };
};

/** Retry resumes the same loop_group invocation while crash recovery keeps the original physical round. */
export const logicalLoopState = (milestone: string): LogicalLoopState => {
  const physicalRound = engineLoopIteration();
  if (!physicalRound || !env('ARCHON'))
    return {
      logicalRound: physicalRound,
      physicalRound,
      replay: false,
      attemptStartPhysical: physicalRound,
    };
  return logicalLoopStateFromEvents(runEvents(), milestone, physicalRound);
};

export const logicalLoopIteration = (milestone: string): number =>
  logicalLoopState(milestone).logicalRound;

export const loopIteration = (): number => {
  const physical = engineLoopIteration();
  const explicit = Number(env('ROUND'));
  return physical && Number.isInteger(explicit) && explicit > 0 ? explicit : physical;
};

export const dynamicArtifactTag = (tag: string): string => {
  // ROUND is the logical loop round. ARTIFACT_ROUND is retained for older
  // callers, but must not let a physical retry iteration rename fresh output.
  const logicalRound = Number(env('ROUND'));
  const artifactRound = Number(env('ARTIFACT_ROUND'));
  const round =
    Number.isInteger(logicalRound) && logicalRound > 0
      ? logicalRound
      : Number.isInteger(artifactRound) && artifactRound > 0
        ? artifactRound
        : loopIteration();
  if (!round) return tag;
  if (/^gate-resync-(?!.*-r\d+$).+$/.test(tag))
    return `gate-${tag.slice('gate-resync-'.length)}-rresync${String(round)}`;
  if (/^diff-(?!.*-r\d+$).+$/.test(tag)) return `${tag}-r${String(round)}`;
  if (/^gate-(?!.*-r\d+$).+$/.test(tag)) return `${tag}-r${String(round)}`;
  if (/^diff-resync-(?!.*-r\d+$).+$/.test(tag)) return `${tag}-r${String(round)}`;
  return tag;
};
// prettier-ignore
let subprocessOutputModule: Promise<typeof import('@archon/workflows/subprocess-output')> | undefined;
// prettier-ignore
const subprocessOutput = async (): Promise<typeof import('@archon/workflows/subprocess-output')> => {
  if (subprocessOutputModule) return subprocessOutputModule;
  const bases = [import.meta.dir, process.env.SUPERAGENT_HOME ? join(process.env.SUPERAGENT_HOME, 'engine/current/wetamp') : '', (() => { try { return dirname(dirname(realpathSync(join(dirname(env('PLAN')), 'archon')))); } catch { return ''; } })()].filter(Boolean);
  let path = '';
  for (const base of bases) { try { path = Bun.resolveSync('@archon/workflows/subprocess-output', base); break; } catch { /* Try next engine root. */ } }
  if (!path) throw new Error('engine subprocess-output.ts unavailable');
  subprocessOutputModule = import(pathToFileURL(path).href) as Promise<typeof import('@archon/workflows/subprocess-output')>;
  return subprocessOutputModule;
};
export const CHECK_AUX_TIMEOUT_MS = 10_000;
export const CHECK_EVENT_QUERY_TIMEOUT_MS = 60_000;
// prettier-ignore
export const RESOURCE_WAIT_BUDGET_S = 1_800, PROCESS_TREE_RECOVERY_MS = 10_000, RESOURCE_SLOTS = { 'heavy-test': ['/tmp/superagent-heavy-test.lock', '/tmp/superagent-heavy-test.lock.1', '/tmp/superagent-heavy-test.lock.2'], browser: ['/tmp/superagent-browser-0.lock', '/tmp/superagent-browser-1.lock'] } as const satisfies Record<NonNullable<Check['resource']>, readonly string[]>;
// prettier-ignore
let resourceWaitElapsedMs = 0, resourceOutputSequence = 0, resourceWaitTimeoutCommand = '';
// prettier-ignore
const resourceWaitBudgetMs = (): number =>
  process.env.NODE_ENV === 'test' && process.env.SA_TEST_RESOURCE_WAIT_BUDGET_MS ? Number(process.env.SA_TEST_RESOURCE_WAIT_BUDGET_MS) : RESOURCE_WAIT_BUDGET_S * 1000;
// prettier-ignore
class ResourceWaitTimeout extends Error { constructor(readonly command: string) { super(`resource wait budget exhausted before: ${command}`); } }
// prettier-ignore
interface ResourceLease { queuedAt: string; waitedMs: number; release(): Promise<void>; }
// prettier-ignore
const resourceLockFiles = (resource: NonNullable<Check['resource']>): readonly string[] =>
  resource === 'heavy-test' && process.env.SA_HEAVY_LOCK_FILE ? [process.env.SA_HEAVY_LOCK_FILE, `${process.env.SA_HEAVY_LOCK_FILE}.1`, `${process.env.SA_HEAVY_LOCK_FILE}.2`] : RESOURCE_SLOTS[resource];
let memoryModule: Promise<typeof import('../../../src/memory-pressure')> | undefined;
const readMemory = async (): Promise<MemoryReading> => {
  const root = (() => {
    try {
      return dirname(dirname(realpathSync(join(dirname(env('PLAN')), 'archon'))));
    } catch {
      return '';
    }
  })();
  const path = [
    resolve(import.meta.dir, '../../../src/memory-pressure.ts'),
    root && join(root, 'src/memory-pressure.ts'),
  ].find(candidate => candidate && existsSync(candidate));
  if (!path) return { pressure: null, free: 0, source: 'os' };
  memoryModule ??= import(pathToFileURL(path).href) as Promise<
    typeof import('../../../src/memory-pressure')
  >;
  return (await memoryModule).memoryReading();
};
// prettier-ignore
function tryResourceLock(path: string): Promise<ChildProcessWithoutNullStreams | undefined> {
  const command = process.platform === 'darwin' ? ['/usr/bin/lockf', '-t', '0', path, 'sh', '-c', 'printf "acquired\\n"; cat >/dev/null'] : ['flock', '-n', path, 'sh', '-c', 'printf "acquired\\n"; cat >/dev/null'];
  if (process.platform !== 'darwin' && process.platform !== 'linux')
    throw new Error(`resource slots: unsupported platform ${process.platform}`);
  const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let settled = false;
    child.once('error', reject);
    child.once('exit', code => { if (!settled) { settled = true; resolve(code === 0 ? child : undefined); } });
    child.stdout.once('data', (chunk: Buffer) => {
      if (settled || !chunk.toString().startsWith('acquired')) return;
      settled = true; resolve(child);
    });
  });
}
// prettier-ignore
export async function acquireResource(resource: NonNullable<Check['resource']>, budgetMs: number,
  lockFiles = resourceLockFiles(resource), command = '', cwd = process.cwd(), queuedAt = new Date().toISOString(), probe = readMemory, memoryPollMs = CHECK_AUX_TIMEOUT_MS / 2): Promise<ResourceLease | undefined> {
  const started = Date.now(), deadline = started + budgetMs;
  const queue = resource === 'heavy-test' ? `${lockFiles[0]}.queue/${String(process.pid)}.json` : '';
  let waitingFor = '';
  const publish = (waiting_for = '') => { if (!queue || waiting_for === waitingFor) return; waitingFor = waiting_for; mkdirSync(dirname(queue), { recursive: true }); const temporary = `${queue}.tmp`; writeFileSync(temporary, JSON.stringify({ pid: process.pid, command, cwd, queued_at: queuedAt, ...(waiting_for ? { waiting_for } : {}), ...(env('RUN') ? { run: env('RUN') } : {}) })); renameSync(temporary, queue); };
  if (queue) { waitingFor = '__initial__'; publish(); }
  try { while (Date.now() < deadline) {
    const memory = await probe();
    if (memory.pressure !== null && memory.pressure >= 2) {
      publish(`内存压力高（level=${String(memory.pressure)}），等待恢复`);
      await Bun.sleep(Math.min(memoryPollMs, Math.max(1, deadline - Date.now())));
      continue;
    }
    publish();
    for (const path of lockFiles) {
      const child = await tryResourceLock(path);
      if (!child) continue;
      return {
        queuedAt,
        waitedMs: Date.now() - started,
        release: async () => { child.stdin.end(); await new Promise<void>(resolve => child.once('close', () => { resolve(); })); },
      };
    }
    await Bun.sleep(Math.min(25, Math.max(1, deadline - Date.now())));
  } return undefined; } finally { if (queue) rmSync(queue, { force: true }); }
}
// Elapsed auxiliary time has one shared cap, independent of subprocess count.
export const CHECK_AUX_BUDGET_MS = 130_000;
let auxiliaryElapsed = 0;
// The watchdog owns separate pipes, so even an escaped descendant cannot hold this caller open.
// The shared budget includes TERM grace, KILL, pipe destruction and watchdog startup.
const AUX_WATCHDOG = `
import os, signal, subprocess, sys, time
ms = int(sys.argv[1])
grace = min(0.2, ms / 4000)
signal_timeout = sys.argv[-1] == '__SA_SIGNAL_TIMEOUT__'
p = subprocess.Popen(sys.argv[2:-1] if signal_timeout else sys.argv[2:], start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
errors = []
timed_out = False
def terminate(sig):
    try: os.killpg(p.pid, sig)
    except ProcessLookupError: pass
    except OSError as e: errors.append(str(e))
try:
    out, err = p.communicate(timeout=max(0.001, ms / 2000 - grace))
    code = p.returncode if p.returncode >= 0 else 128 - p.returncode
except subprocess.TimeoutExpired:
    timed_out = True
    terminate(signal.SIGTERM)
    try:
        out, err = p.communicate(timeout=grace)
        termination = 'TERM; process exited'
    except subprocess.TimeoutExpired:
        terminate(signal.SIGKILL)
        termination = 'TERM -> SIGKILL'
        try: out, err = p.communicate(timeout=grace)
        except subprocess.TimeoutExpired as e:
            out, err = e.output or b'', e.stderr or b''
            p.stdout.close(); p.stderr.close()
    err += ('\\nauxiliary timed out: ' + termination + '; output pipes reclaimed').encode()
    if errors: err += ('; termination errors: ' + '; '.join(errors)).encode()
    code = 124
sys.stdout.buffer.write(out); sys.stderr.buffer.write(err); sys.stdout.flush(); sys.stderr.flush()
if timed_out and signal_timeout: os.kill(os.getpid(), signal.SIGTERM)
sys.exit(code)
`;
function auxiliary(cmd: string[], limit = CHECK_AUX_TIMEOUT_MS) {
  const bounded = ['accept', 'settle', 'env'].includes(env('KIND'));
  const timeout = Math.floor(Math.min(limit, CHECK_AUX_BUDGET_MS - auxiliaryElapsed));
  if (bounded && timeout <= 0) throw new Error('auxiliary time budget exhausted');
  const started = performance.now();
  const result = Bun.spawnSync(
    bounded ? ['python3', '-c', AUX_WATCHDOG, String(timeout), ...cmd] : cmd,
    {
      stdout: 'pipe',
      stderr: 'pipe',
      ...(bounded ? { timeout, killSignal: 'SIGKILL' as const } : {}),
    }
  );
  if (bounded) auxiliaryElapsed += performance.now() - started;
  return result;
}
const artifacts = process.env.ARTIFACTS_DIR ?? '';
export const artifactJsonPath = (value: string): string | undefined => {
  try {
    const path = realpathSync(value);
    const root = realpathSync(artifacts);
    return (path === root || path.startsWith(root + '/')) && basename(path).endsWith('.json')
      ? path
      : undefined;
  } catch {
    return undefined;
  }
};
const json = (k: string): unknown => {
  const value = env(k);
  if (!value || value === 'null') return null;
  const path = artifactJsonPath(value);
  if (path) return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  return JSON.parse(value) as unknown;
};
const git = (...args: string[]): string => {
  const p = auxiliary(['git', ...args]);
  if (p.exitCode !== 0 || p.signalCode)
    throw new Error(
      `git ${args[0]}: ${p.stderr.toString().trim()}${
        p.signalCode ? ` (signal ${p.signalCode})` : ''
      }`
    );
  return p.stdout.toString();
};
const plan = (): Plan => JSON.parse(readFileSync(env('PLAN'), 'utf8')) as Plan;
const policy = (): Policy & ReviewEffortPolicy =>
  JSON.parse(readFileSync(env('POLICY'), 'utf8')) as Policy & ReviewEffortPolicy;
const emit = (o: unknown): void => {
  const code = (o as { reason?: unknown }).reason;
  if (typeof code === 'string' && !reasons.some(r => r.code === code))
    throw new Error(`unregistered reason: ${code}`);
  console.log(JSON.stringify(o));
};
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
/** One raw-byte diff identity shared by acceptance and publication. */
export const diffHash = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex').slice(0, 16);
const glob = (g: string, p: string): boolean => new Bun.Glob(g).match(p);
const readCheckoutFingerprint = (value?: string): string => {
  if (!value || value.startsWith('[')) return value ?? '';
  try {
    const path = realpathSync(value);
    return dirname(path) === realpathSync(artifacts) && basename(path).endsWith('.fingerprint.json')
      ? readFileSync(path, 'utf8')
      : '';
  } catch {
    return '';
  }
};
// prettier-ignore
const xmlText = (s: string): string => s.replace(/&(?:lt|gt|amp|quot|apos);/g,
  x => ({ '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'" })[x] ?? x);
// prettier-ignore
const attrs = (s: string): Record<string, string | undefined> => Object.fromEntries(
  [...s.matchAll(/([:\w.-]+)\s*=\s*(["'])(.*?)\2/gs)].map(m => [m[1], xmlText(m[3])]));
// prettier-ignore
function validXml(xml: string): boolean {
  const tags = [...xml.matchAll(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(?:"[^"]*"|'[^']*'|[^'">])*>/g)], stack: string[] = [];
  const bad = /&(?!(?:lt|gt|amp|quot|apos|#\d+|#x[\da-f]+);)/i, attr = /\s+([:\w.-]+)\s*=\s*(["'])(.*?)\2/gs;
  let end = 0, roots = 0;
  for (const match of tags) {
    const text = xml.slice(end, match.index), token = match[0]; end = match.index + token.length;
    if (bad.test(text) || (!stack.length && text.trim())) return false;
    if (token.startsWith('<?') || token.startsWith('<!--')) continue;
    if (token.startsWith('<![CDATA[')) { if (!stack.length) return false; continue; }
    if (token.startsWith('<!')) return false;
    const raw = token.slice(1, -1).trim(), closing = raw.startsWith('/'), name = /^\/?([:\w.-]+)/.exec(raw)?.[1];
    if (!name) return false;
    if (closing) { if (raw !== `/${name}` || stack.pop() !== name) return false; continue; }
    const selfClosing = /\/\s*$/.test(raw), tail = raw.slice(name.length).replace(/\/\s*$/, ''), parsed = [...tail.matchAll(attr)];
    if (tail.replace(attr, '').trim() || parsed.some(m => m[3].includes('<') || bad.test(m[3])) || new Set(parsed.map(m => m[1])).size !== parsed.length) return false;
    if (!stack.length && ++roots > 1) return false;
    if (!selfClosing) stack.push(name);
  }
  return roots === 1 && !stack.length && !xml.slice(end).trim() && !bad.test(xml.slice(end));
}
// prettier-ignore
type ParsedCases = StructuredCases & { errors: string[]; report_error: boolean };
// prettier-ignore
interface RerunTarget { id: string; file: string; name: string; classname: string; }
// prettier-ignore
function junitCaseId(a: Record<string, string | undefined>): string {
  const legacy = `${a.classname ?? ''}::${a.name ?? ''}`;
  if (!a.file || !a.classname || !a.name) return legacy;
  const file = a.file.replace(/\\/g, '/'), module = file.replace(/\.py$/, '').split('/'), parts = a.classname.split('.');
  for (let length = Math.min(module.length, parts.length); length > 0; length--) {
    if (module.slice(-length).join('.') !== parts.slice(0, length).join('.')) continue;
    return [file, ...parts.slice(length), a.name].join('::');
  }
  return legacy;
}
// prettier-ignore
function junitCases(path: string, expected: string[], started: number): ParsedCases | undefined {
  try {
    if (!existsSync(path) || statSync(path).mtimeMs < started) return;
    const xml = readFileSync(path, 'utf8');
    if (!validXml(xml)) return;
    const elements = xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '');
    if (![...elements.matchAll(/<testsuite\b([^>]*)>/g)].some(m => Number(attrs(m[1]).tests) > 0))
      return;
    const cases = [...elements.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)];
    const ids: string[] = [], skipped: string[] = [], errors: string[] = [], failures: StructuredCases['failures'] = [];
    for (const match of cases) {
      const a = attrs(match[1]),
        id = junitCaseId(a),
        body = match[2] || '';
      if (!a.classname || !a.name || ids.includes(id)) return;
      ids.push(id);
      if (/<skipped\b/.test(body)) skipped.push(id);
      if (/<error\b/.test(body)) errors.push(id);
      const f = /<failure\b([^>]*)>([\s\S]*?)<\/failure>|<failure\b([^>]*)\/>/.exec(body);
      if (f) {
        const fa = attrs(f[1] || f[3] || ''), text = xmlText(f[2] || '');
        failures.push({ id, type: fa.type ?? '', message: fa.message ?? '', body_hash: sha(text) });
      }
    }
    const sorted = [...failures].sort((a, b) => a.id.localeCompare(b.id));
    const report_error = [...elements.matchAll(/<error\b/g)].length > errors.length;
    const complete = !report_error && errors.length === 0 && ids.length > 0 && new Set(ids).size === ids.length &&
      JSON.stringify([...ids].sort()) === JSON.stringify([...expected].sort());
    return {
      complete,
      tests: ids.length,
      ids,
      skipped,
      errors,
      report_error,
      failures: sorted,
      failure_digest: sha(JSON.stringify(sorted.map(f => [f.id, f.type, f.message, f.body_hash]))),
      report: path,
    };
  } catch {
    return;
  }
}

// prettier-ignore
function junitRerunTargets(path: string, failures: StructuredCases['failures']): RerunTarget[] {
  const wanted = new Set(failures.map(failure => failure.id));
  try {
    const xml = readFileSync(path, 'utf8').replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '');
    return [...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)]
      .map(match => attrs(match[1]))
      .map(a => ({ id: junitCaseId(a), file: a.file ?? '', name: a.name ?? '', classname: a.classname ?? '' }))
      .filter(target => wanted.has(target.id) && target.file && target.name);
  } catch {
    return [];
  }
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;
// prettier-ignore
const exactTestPattern = (name: string): string => `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;

function bunRerunCommand(check: Check, target: RerunTarget, report: string): string | undefined {
  if (!/(?:^|[;&|]\s*)bun\s+test(?:\s|$)/.test(check.cmd)) return;
  return [
    shellQuote(process.execPath),
    'test',
    shellQuote(target.file),
    '-t',
    shellQuote(exactTestPattern([target.classname, target.name].filter(Boolean).join(' '))),
    '--reporter=junit',
    `--reporter-outfile=${shellQuote(report)}`,
  ].join(' ');
}

// prettier-ignore
function pytestRerunCommand(check: Check, target: RerunTarget, report: string,
  attempts: string): string | undefined {
  if (!target.file.endsWith('.py') || !/(?:^|[;&|]\s*)(?:(?:uv\s+run\s+|python\s+-m\s+))?pytest(?:\s|$)/.test(check.cmd)) return;
  return [
    'uv run --with pytest-rerunfailures==16.7 --with pytest-reportlog==1.0.0 pytest',
    shellQuote(target.id),
    '--reruns 2',
    `--report-log=${shellQuote(attempts)}`,
    `--junitxml=${shellQuote(report)}`,
    '-o junit_family=xunit1',
  ].join(' ');
}

// prettier-ignore
function pytestAttemptCount(path: string, id: string): number {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').filter(line => {
      const event = JSON.parse(line) as { nodeid?: string; when?: string };
      return event.nodeid === id && event.when === 'call';
    }).length + 1;
  } catch {
    return 1;
  }
}

// prettier-ignore
function mergeJunit(base: string, rerun: string, ids: string[], deadline: number,
  log: string): boolean {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return false;
  const script = join(import.meta.dir, 'junit_merge.py');
  const merged = Bun.spawnSync(
    ['python3', script, base, rerun, ...ids],
    { stdout: 'pipe', stderr: 'pipe', timeout: remaining }
  );
  if (merged.exitCode !== 0 || merged.signalCode)
    appendFileSync(log, `# junit merge failed exitCode=${String(merged.exitCode)} signalCode=${String(merged.signalCode)} remaining=${String(remaining)}\n${merged.stdout.toString()}${merged.stderr.toString()}\n`);
  return merged.exitCode === 0 && !merged.signalCode;
}

// Publish a complete private key atomically; concurrent nodes share the winner's context.
function cacheKey(): Buffer {
  const dir = join(artifacts, 'accept-cache');
  const path = join(dir, '.key');
  mkdirSync(dir, { recursive: true });
  if (!existsSync(path)) {
    const temp = join(dir, `.key-${randomBytes(16).toString('hex')}`);
    writeFileSync(temp, randomBytes(32), { mode: 0o600, flag: 'wx' });
    try {
      linkSync(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      unlinkSync(temp);
    }
  }
  const key = readFileSync(path);
  if (key.length !== 32) throw new Error('invalid acceptance cache key');
  return key;
}

// Pack scripts cannot import the engine; tests enforce this copy against its owner.
export const NODE_CONTRACT_ENV: readonly string[] = [
  'ARTIFACTS_DIR',
  'STATE_DIR',
  'LOG_DIR',
  'ADOPTED_RUN_DIR',
  'WORKFLOW_ID',
  'BASE_BRANCH',
  'USER_MESSAGE',
  'ARGUMENTS',
  'LOOP_USER_INPUT',
  'LOOP_PREV_OUTPUT',
  'REJECTION_REASON',
  'CONTEXT',
  'EXTERNAL_CONTEXT',
  'ISSUE_CONTEXT',
  'TYPED_ARTIFACTS_FILE',
  'ARCHON_NODE_EXECUTION',
];
// Keep this auth exception aligned with packages/paths/src/strip-cwd-env.ts.
const CLAUDE_CODE_AUTH_ENV = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
]);
const ENV_TOKEN = /\b[A-Z_][A-Z0-9_]{1,63}\b/g;
const normalizePath = (value: string | undefined): string =>
  [
    ...new Set(
      (value ?? '')
        .split(':')
        .map(s => (s.length > 1 ? s.replace(/\/+$/, '') : s))
        .filter(s => s && !s.endsWith('/.wetamp/jail/bin'))
    ),
  ]
    .sort()
    .join(':');
const planEnvChecks = (): readonly Pick<Check, 'cmd'>[] => {
  if (!env('PLAN')) return [];
  try {
    return environmentChecks(plan());
  } catch {
    return [];
  }
};
export const contextChecksFromGen = (genDir?: string): readonly Pick<Check, 'cmd'>[] => {
  const planPath = genDir ? join(genDir, 'plan.json') : env('PLAN');
  if (!planPath) return [];
  try {
    const p = JSON.parse(readFileSync(planPath, 'utf8')) as Plan;
    return [...p.packages.flatMap(k => k.accept), ...environmentChecks(p)];
  } catch {
    return [];
  }
};
export const projectEnvironment = (values: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(values).filter(
      ([k]) =>
        !k.startsWith('INPUTS_') &&
        !NODE_CONTRACT_ENV.includes(k) &&
        !['SA_COORD_ADMISSION', 'SUPERAGENT_ROLE'].includes(k) &&
        k !== 'CLAUDECODE' &&
        !(k.startsWith('CLAUDE_CODE_') && !CLAUDE_CODE_AUTH_ENV.has(k))
    )
  ),
  PYTHONDONTWRITEBYTECODE: '1',
  SA_ACCEPTANCE: '1',
});
export const environmentIdentity = (
  values: NodeJS.ProcessEnv,
  checks: readonly Pick<Check, 'cmd'>[] = []
): string => {
  const keys = new Set<string>(['PATH', 'PYTHONDONTWRITEBYTECODE', 'SA_ACCEPTANCE']);
  for (const check of [...checks, ...planEnvChecks()])
    for (const token of check.cmd.match(ENV_TOKEN) ?? [])
      if (!token.startsWith('INPUTS_') && !NODE_CONTRACT_ENV.includes(token) && token !== 'TMPDIR')
        keys.add(token);
  return createHmac('sha256', cacheKey())
    .update(
      JSON.stringify(
        [...keys].sort().map(k => [k, k === 'PATH' ? normalizePath(values[k]) : values[k]])
      )
    )
    .digest('hex');
};

const acceptanceCachePath = (
  head: string,
  tree: string,
  check: Check,
  envKey: string,
  environment: string
): string =>
  join(
    artifacts,
    'accept-cache',
    sha(
      JSON.stringify([
        'hmac-v2',
        FAILURE_CLASSES,
        head,
        tree,
        check.cmd,
        check.timeout_s,
        'junit-v2',
        check.report ?? null,
        check.known_failures ?? null,
        envKey,
        environment,
      ])
    )
  );

type CachedCommandResult = Partial<
  Pick<
    CommandResult,
    | 'pass'
    | 'exit'
    | 'duration_ms'
    | 'structured'
    | 'started_at'
    | 'ended_at'
    | 'attempts'
    | 'summary'
  >
> & {
  tag?: string;
  failure?: CheckFailure | null;
  stdout?: string;
  stderr?: string;
};
// prettier-ignore
const completeCachedResult = (saved: CachedCommandResult, report: boolean): boolean =>
  !saved.failure && saved.pass === true && saved.exit === 0 && typeof saved.duration_ms === 'number' &&
  Number.isInteger(saved.duration_ms) && saved.duration_ms >= 0 &&
  !!saved.started_at && !!saved.ended_at && Array.isArray(saved.attempts) && saved.attempts.length > 0 &&
  (saved.attempts as unknown[]).every(value => {
    if (!value || typeof value !== 'object') return false;
    const attempt = value as Record<string, unknown>;
    return typeof attempt.started_at === 'string' && !!attempt.started_at &&
      typeof attempt.ended_at === 'string' && !!attempt.ended_at &&
      (typeof attempt.exit === 'number' || typeof attempt.exit === 'string') &&
      typeof attempt.duration_ms === 'number' && Number.isInteger(attempt.duration_ms) && attempt.duration_ms >= 0 &&
      typeof attempt.log === 'string' && [attempt.tests, attempt.failures, attempt.skipped].every(item =>
        typeof item === 'number' && Number.isInteger(item) && item >= 0);
  }) &&
  !!saved.summary && saved.summary.pass === 1 && saved.summary.fail === 0 && saved.summary.skip === 0 &&
  saved.summary.retry === saved.attempts.length - 1 && (!report || saved.structured?.complete === true);

// prettier-ignore
const cacheJson = (value: unknown): string => JSON.stringify(value, (key: string, item: unknown): unknown => key === 'resource' ? undefined : item);
// prettier-ignore
const packageRequirementContract = (pkgs: readonly Pkg[]) =>
  pkgs.map(({ id, accept, requirements }) => ({ id, accept, ...(requirements ? { requirements } : {}) }));
// prettier-ignore
const acceptanceEnvKey = (p: Plan, pkgs: readonly Pkg[]): string =>
  sha(cacheJson(pkgs.some(pkg => pkg.requirements) ? [environmentChecks(p), packageRequirementContract(pkgs)] : environmentChecks(p)));
const conflictingResourceCachePaths = (
  checks: readonly Check[],
  head: string,
  tree: string,
  envKey: string,
  environmentFor: (check: Check) => string
): Set<string> => {
  const seen = new Map<string, boolean>(),
    conflicts = new Set<string>();
  if (!tree) return conflicts;
  for (const c of checks) {
    const environment = environmentFor(c);
    if (!environment) continue;
    const path = acceptanceCachePath(head, tree, c, envKey, environment),
      hasResource = Boolean(c.resource),
      prev = seen.get(path);
    if (prev === undefined) seen.set(path, hasResource);
    else if (prev !== hasResource) conflicts.add(path);
  }
  return conflicts;
};
export function acceptanceCacheReady(cwd = process.cwd()): boolean {
  const p = plan(),
    ids = env('PKGS').split(',').filter(Boolean);
  const packages = p.packages.filter(pkg => ids.includes(pkg.id));
  const checks = packages.flatMap(pkg => pkg.accept);
  const envKey = acceptanceEnvKey(p, packages);
  const revision = Bun.spawnSync(['git', '-C', cwd, 'rev-parse', 'HEAD', 'HEAD^{tree}'], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: CHECK_AUX_TIMEOUT_MS,
  });
  if (revision.exitCode !== 0) return false;
  const [head, tree] = revision.stdout.toString().trim().split('\n');
  const projectEnv = projectEnvironment(process.env);
  const environmentFor = (check: Check) => environmentIdentity(projectEnv, [check]);
  const conflicts = conflictingResourceCachePaths(checks, head, tree, envKey, environmentFor);
  return checks.every(check => {
    if (check.cache === false) return false;
    const path = acceptanceCachePath(head, tree, check, envKey, environmentFor(check));
    if (conflicts.has(path) || !existsSync(path)) return false;
    try {
      return completeCachedResult(
        JSON.parse(readFileSync(path, 'utf8')) as CachedCommandResult,
        !!check.report
      );
    } catch {
      return false;
    }
  });
}

async function recordFlaky(
  check: Check,
  structured: StructuredCases | undefined,
  log: string,
  attempts: number
): Promise<void> {
  const home = process.env.SUPERAGENT_HOME;
  if (!home) return;
  const file = join(home, 'flaky-acceptance.jsonl'),
    command_hash = sha(check.cmd),
    repo = plan().repo,
    test_ids = structured?.failures.map(f => f.id) ?? [],
    identities = test_ids.length ? test_ids : [command_hash];
  let previous: { repo?: string; command_hash?: string; test_ids?: string[] }[] = [];
  try {
    previous = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as (typeof previous)[number]);
  } catch {
    /* A new ledger has no prior occurrences. */
  }
  const repeated = identities.find(
    id =>
      previous.filter(
        row =>
          row.repo === repo &&
          (row.test_ids?.length ? row.test_ids.includes(id) : row.command_hash === id)
      ).length === 1
  );
  const identity = repeated ?? identities[0];
  let debt: string | undefined;
  if (repeated)
    try {
      const run = basename(dirname(env('PLAN')));
      const local = resolve(import.meta.dir, '../../../src/coord/index.ts');
      const module = existsSync(local)
        ? local
        : join(home, 'engine/current/wetamp/src/coord/index.ts');
      const coordination = (await import(
        pathToFileURL(module).href
      )) as typeof import('../../../src/coord');
      coordination.coord().handoff(
        coordination.repoScope(repo),
        coordination.caller(true),
        {
          kind: 'bug',
          title: `验收偶发x2: ${identity}`,
          body: `repo: ${repo}\ntest: ${identity}\nrun: ${run}\ntag: ${env('TAG')}`,
          evidence: [file, log],
          severity: 'normal',
        },
        0,
        false
      );
    } catch (error) {
      debt = String(error);
    }
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(
    file,
    JSON.stringify({
      repo,
      command_hash,
      test_ids,
      attempts,
      run: basename(dirname(env('PLAN'))),
      tag: env('TAG'),
      at: new Date().toISOString(),
      ...(debt ? { debt } : {}),
    }) + '\n'
  );
}

type TestGraphApi = typeof TestGraphModule;
interface GlobalCasState {
  graph?: TestGraphModule.TestDependencyGraph;
}
let cachedTestGraphApi: TestGraphApi | null | undefined;
function tryLoadTestGraph(): TestGraphApi | null {
  if (cachedTestGraphApi !== undefined) return cachedTestGraphApi;
  try {
    cachedTestGraphApi = createRequire(import.meta.url)('./test-graph') as TestGraphApi;
  } catch {
    cachedTestGraphApi = null;
  }
  return cachedTestGraphApi;
}

function resolveL2CasDir(tg: TestGraphApi): string | null {
  const direct = process.env.SUPERAGENT_TEST_CAS_DIR?.trim();
  if (direct) return resolve(direct);
  const home = process.env.SUPERAGENT_HOME?.trim();
  if (
    process.env.NODE_ENV === 'test' &&
    home &&
    resolve(home) === resolve(join(homedir(), '.superagent'))
  )
    return null;
  return tg.resolveGlobalTestCasDir(process.env);
}

const isCleanSameTree = (cwd: string | undefined, expectedTree: string): boolean => {
  if (!expectedTree) return false;
  const st = auxiliary(
    cwd ? ['git', '-C', cwd, 'status', '--porcelain'] : ['git', 'status', '--porcelain']
  );
  if (st.exitCode !== 0 || st.stdout.toString().trim()) return false;
  const rev = auxiliary(
    cwd ? ['git', '-C', cwd, 'rev-parse', 'HEAD^{tree}'] : ['git', 'rev-parse', 'HEAD^{tree}']
  );
  return rev.exitCode === 0 && rev.stdout.toString().trim() === expectedTree;
};

const writeL1Cache = (path: string, entry: CachedCommandResult): void => {
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(entry));
  renameSync(tmpPath, path);
};

async function run(
  checks: Check[],
  log: string,
  cwd?: string,
  envKey = '',
  failures: CheckFailure[] = [],
  results: CommandResult[] = [],
  retryFailure = true,
  artifactTag = env('TAG'),
  rerun: readonly string[] = [],
  beforeCacheWrite?: () => void,
  globalCas?: GlobalCasState
): Promise<string[]> {
  const failed: string[] = [];
  const commandEnv =
    env('KIND') === 'env'
      ? Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'SA_ACCEPTANCE'))
      : projectEnvironment(process.env);
  // prettier-ignore
  const revision = artifacts && envKey ? auxiliary(cwd ? ['git', '-C', cwd, 'rev-parse', 'HEAD', 'HEAD^{tree}'] : ['git', 'rev-parse', 'HEAD', 'HEAD^{tree}']) : undefined;
  // prettier-ignore
  const [head = '', tree = ''] = revision?.exitCode === 0 ? revision.stdout.toString().trim().split('\n') : [];
  const environmentFor = (check: Check) =>
    tree && check.cache !== false ? environmentIdentity(commandEnv, [check]) : '';
  const conflictingResourcePaths = conflictingResourceCachePaths(
    checks,
    head,
    tree,
    envKey,
    environmentFor
  );
  const repoRoot = cwd ?? process.cwd();
  const casEnv: NodeJS.ProcessEnv = { ...commandEnv, SA_ACCEPTANCE_ENV_KEY: envKey };
  const resolveCasForCheck = (
    check: Check,
    hasHitPath: boolean
  ): { tg: TestGraphApi; casDir: string; graph: TestGraphModule.TestDependencyGraph } | null => {
    if (
      !globalCas ||
      !hasHitPath ||
      !tree ||
      !envKey ||
      check.cache === false ||
      rerun.includes(check.cmd) ||
      Boolean(check.report) ||
      Boolean(check.base_expect_fail?.length) ||
      Boolean(check.known_failures?.length) ||
      Boolean(check.resource)
    )
      return null;
    const tg = tryLoadTestGraph();
    if (!tg) return null;
    const casDir = resolveL2CasDir(tg);
    if (!casDir || !tg.parseCacheableCheckCommand(check.cmd, repoRoot)) return null;
    if (!isCleanSameTree(cwd, tree)) return null;
    globalCas.graph ??= tg.buildTestDependencyGraph(repoRoot);
    return { tg, casDir, graph: globalCas.graph };
  };
  for (const c of checks) {
    if (c.requires_prior_pass && failed.length) {
      const at = new Date().toISOString();
      appendFileSync(log, `$ ${c.cmd}\n# 前置检查失败，未运行\n\n`);
      results.push({
        check: c,
        pass: false,
        evidence: log,
        exit: 'skipped',
        duration_ms: 0,
        started_at: at,
        ended_at: at,
        attempts: [],
        summary: { pass: 0, fail: 0, skip: 1, retry: 0 },
      });
      continue;
    }
    // prettier-ignore
    const rawHit = tree && c.cache !== false ? acceptanceCachePath(head, tree, c, envKey, environmentFor(c)) : '';
    const hit = rawHit && !conflictingResourcePaths.has(rawHit) ? rawHit : '';
    if (hit && !rerun.includes(c.cmd) && existsSync(hit)) {
      let saved: CachedCommandResult = {};
      try {
        saved = JSON.parse(readFileSync(hit, 'utf8')) as CachedCommandResult;
      } catch {
        /* Invalid cache entries are misses. */
      }
      if (completeCachedResult(saved, !!c.report)) {
        appendFileSync(
          log,
          `$ ${c.cmd}\n# reused pass from ${saved.tag ?? 'unknown'}\n${saved.stdout ?? ''}${
            saved.stderr ?? ''
          }\n`
        );
        results.push({
          check: c,
          pass: true,
          exit: saved.exit,
          evidence: log,
          duration_ms: saved.duration_ms ?? 0,
          started_at: saved.started_at,
          ended_at: saved.ended_at,
          attempts: saved.attempts,
          summary: saved.summary,
          ...(saved.structured ? { structured: saved.structured } : {}),
        });
        continue;
      }
    }
    const casCtx = resolveCasForCheck(c, Boolean(hit));
    if (casCtx) {
      const l2 = casCtx.tg.lookupCommandCas(casCtx.graph, c.cmd, {
        casDir: casCtx.casDir,
        env: casEnv,
      });
      if (l2?.hit) {
        const at = new Date().toISOString();
        const l2Attempt = {
          started_at: at,
          ended_at: at,
          exit: 0 as const,
          duration_ms: 0,
          log,
          tests: 0,
          failures: 0,
          skipped: 0,
        };
        const l2Summary = { pass: 1, fail: 0, skip: 0, retry: 0 };
        appendFileSync(
          log,
          `$ ${c.cmd}\n# reused pass from global-cas (original ${String(l2.duration_ms)}ms)\n\n`
        );
        results.push({
          check: c,
          pass: true,
          exit: 0,
          evidence: log,
          duration_ms: 0,
          started_at: at,
          ended_at: at,
          attempts: [l2Attempt],
          summary: l2Summary,
        });
        beforeCacheWrite?.();
        if (hit && isCleanSameTree(cwd, tree))
          writeL1Cache(hit, {
            tag: artifactTag || env('TAG'),
            failure: null,
            pass: true,
            exit: 0,
            duration_ms: 0,
            stdout: '',
            stderr: '',
            started_at: at,
            ended_at: at,
            attempts: [l2Attempt],
            summary: l2Summary,
          });
        continue;
      }
    }
    let lease: ResourceLease | undefined;
    // prettier-ignore
    if (c.resource) {
      const remainingWait = resourceWaitBudgetMs() - resourceWaitElapsedMs;
      const queuedAt = new Date().toISOString();
      lease = remainingWait > 0 ? await acquireResource(c.resource, remainingWait, resourceLockFiles(c.resource), c.cmd, cwd, queuedAt) : undefined;
      resourceWaitElapsedMs += lease?.waitedMs ?? Math.max(0, remainingWait);
      if (!lease) {
        const at = new Date().toISOString();
        results.push({ check: c, pass: null, evidence: log, exit: null, duration_ms: 0,
          queued_at: queuedAt, started_at: at, finished_at: at, waited_ms: Math.max(0, Date.parse(at) - Date.parse(queuedAt)), ended_at: at,
          attempts: [], summary: { pass: 0, fail: 1, skip: 0, retry: 0 } });
        failures.push({ command: c.cmd, failure_class: 'test_env', evidence: log });
        resourceWaitTimeoutCommand = c.cmd;
        throw new ResourceWaitTimeout(c.cmd);
      }
    }
    const t0 = Date.now(),
      deadline = t0 + c.timeout_s * 1000;
    const attempts: NonNullable<CommandResult['attempts']> = [];
    let reportPath = '';
    let expected: string[] = [];
    if (c.report) {
      reportPath = resolve(cwd ?? process.cwd(), c.report.junit);
      const rel = relative(cwd ?? process.cwd(), reportPath);
      if (rel === '..' || rel.startsWith('../') || rel === '')
        throw new Error('junit report path escapes cwd');
      if (c.report.collect && deadline > Date.now()) {
        const collected = Bun.spawnSync(['bash', '-c', c.report.collect], {
          cwd,
          env: commandEnv,
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: deadline - Date.now(),
        });
        if (collected.exitCode === 0 && !collected.signalCode)
          expected = collected.stdout
            .toString()
            .split(/\r?\n/)
            .map(x => x.trim())
            .filter(x => x.includes('::'));
      }
    }
    const execute = async (command = c.cmd, outputReport = reportPath) => {
      const executionStarted = Date.now();
      if (outputReport) rmSync(outputReport, { force: true });
      const remaining = deadline - Date.now();
      if (remaining <= 0) return [undefined, 'timeout', undefined, false, Date.now() - t0] as const;
      // prettier-ignore
      const commandEnvironment = c.resource === 'heavy-test' ? { ...commandEnv, SA_HEAVY_LOCK_HELD: '1' } : commandEnv;
      let p: { exitCode: number | null; signalCode: string | null; stdout: Buffer; stderr: Buffer };
      // prettier-ignore
      if (c.resource) {
        const { recordNodeProcessTrees, runStreamingSubprocess } = await subprocessOutput();
        const recorder = recordNodeProcessTrees();
        const sequence = String(resourceOutputSequence++), stdoutPath = `${log}.${sequence}.stdout`, stderrPath = `${log}.${sequence}.stderr`;
        let failure: StreamedSubprocessError | undefined;
        try {
          await runStreamingSubprocess({
            cmd: 'bash', args: ['-c', command], cwd: cwd ?? process.cwd(), env: commandEnvironment,
            timeout: remaining, credentialValues: [], stdoutPath, stderrPath,
          });
        } catch (error) {
          failure = error as StreamedSubprocessError;
        } finally {
          await recorder.end(); recorder.release();
        }
        p = {
          exitCode: failure ? (typeof failure.code === 'number' ? failure.code : null) : 0,
          signalCode: failure?.signal ?? (failure?.killed ? 'SIGTERM' : null),
          stdout: readFileSync(stdoutPath), stderr: readFileSync(stderrPath),
        };
      } else {
        const result = Bun.spawnSync(['python3', '-c', AUX_WATCHDOG, String(remaining * 2), 'bash', '-c', command, '__SA_SIGNAL_TIMEOUT__'], {
          cwd, env: commandEnvironment, stdout: 'pipe', stderr: 'pipe', timeout: remaining + 500, killSignal: 'SIGKILL',
        });
        p = {
          exitCode: result.exitCode, signalCode: result.signalCode ?? null,
          stdout: result.stdout, stderr: result.stderr,
        };
      }
      const code = p.exitCode,
        displayedExit = p.signalCode ? `signal ${p.signalCode}` : (code ?? 'unknown');
      const structured = outputReport
        ? junitCases(outputReport, expected, executionStarted)
        : undefined;
      // prettier-ignore
      const junit = outputReport && artifacts ? join(artifacts, `${artifactTag}.attempt-${String(attempts.length + 1)}.junit.xml`) : outputReport;
      if (outputReport && junit !== outputReport && existsSync(outputReport))
        writeFileSync(junit, readFileSync(outputReport));
      const consistent =
        !structured ||
        (!p.signalCode &&
          (code === 0) === (structured.failures.length === 0) &&
          (code === 0 || structured.failures.length > 0));
      if (structured && !consistent) structured.complete = false;
      const duration = Date.now() - t0;
      appendFileSync(
        log,
        `$ ${command}\n${p.stdout.toString()}${p.stderr.toString()}# exit=${String(displayedExit)} ms=${String(duration)}\n\n`
      );
      // prettier-ignore
      attempts.push({ started_at: new Date(executionStarted).toISOString(), ended_at: new Date().toISOString(),
        exit: displayedExit, duration_ms: Date.now() - executionStarted, log, ...(junit ? { junit } : {}),
        tests: structured?.tests ?? 0, failures: structured?.failures.length ?? 0, skipped: structured?.skipped.length ?? 0 });
      return [
        p,
        code,
        structured,
        code === null ? null : code === 0 && (!c.report || structured?.complete === true),
        duration,
      ] as const;
    };
    let first;
    let attempt;
    let attemptCount = 1;
    try {
      first = await execute();
      attempt = first;
      // prettier-ignore
      if (
        reportPath &&
        first[2]?.complete &&
        first[2].failures.length &&
        !first[0].signalCode &&
        env('KIND') !== 'env' &&
        retryFailure
      ) {
        let merged = first[2];
        const pytest = merged.failures.every(failure => failure.id.split('::')[0]?.endsWith('.py'));
        for (let rerun = 1; rerun <= (pytest ? 1 : 2) && merged.failures.length && deadline > Date.now(); rerun++) {
          const targets = junitRerunTargets(reportPath, merged.failures);
          if (targets.length !== merged.failures.length) break;
          let last: (typeof first)[0] = first[0];
          let mergeFailed = false;
          for (const target of targets) {
            const rerunPath = `${reportPath}.rerun-${String(rerun)}.xml`,
              attemptsPath = `${rerunPath}.attempts.jsonl`,
              command = bunRerunCommand(c, target, rerunPath) ?? pytestRerunCommand(c, target, rerunPath, attemptsPath);
            if (!command) { mergeFailed = true; break; }
            const result = await execute(command, rerunPath);
            if (result[0]) last = result[0];
            attemptCount = Math.max(attemptCount, pytest ? pytestAttemptCount(attemptsPath, target.id) : rerun + 1);
            if (!existsSync(rerunPath) || !mergeJunit(reportPath, rerunPath, [target.id], deadline, log))
              mergeFailed = true;
            rmSync(rerunPath, { force: true });
            rmSync(attemptsPath, { force: true });
            if (mergeFailed) break;
          }
          const structured = mergeFailed ? undefined : junitCases(reportPath, expected, t0);
          if (!structured?.complete) {
            appendFileSync(log, `# merged JUnit failed completeness: ${JSON.stringify(structured ?? null)}\n`);
            break;
          }
          merged = structured;
          const passed = merged.failures.length === 0;
          attempt = [last, passed ? 0 : 1, merged, passed, Date.now() - t0] as const;
        }
      } else if (
        !reportPath &&
        !first[3] &&
        !first[0]?.signalCode &&
        c.cache !== false &&
        env('KIND') !== 'env' &&
        retryFailure &&
        deadline > Date.now()
      )
        attempt = await execute();
    } finally {
      if (lease) await lease.release();
    }
    const [p, code, structured, passed, duration] = attempt;
    const flaky = !first[3] && passed;
    results.push({
      check: c,
      pass: passed,
      evidence: log,
      exit: code,
      duration_ms: duration,
      queued_at: lease?.queuedAt ?? new Date(t0).toISOString(),
      waited_ms: lease?.waitedMs ?? 0,
      started_at: new Date(t0).toISOString(),
      finished_at: new Date().toISOString(),
      ended_at: new Date().toISOString(),
      attempts,
      summary: {
        pass: passed ? 1 : 0,
        fail: passed ? 0 : 1,
        skip: 0,
        retry: Math.max(0, attempts.length - 1),
      },
      ...(flaky ? { flaky: true } : {}),
      ...(structured ? { structured } : {}),
    });
    if (flaky) await recordFlaky(c, first[2], log, attemptCount);
    if (!passed) {
      failed.push(c.cmd);
      let classification: unknown;
      try {
        const output: unknown = JSON.parse(p?.stdout.toString() ?? '');
        if (
          !p?.signalCode &&
          output &&
          typeof output === 'object' &&
          'evidence' in output &&
          typeof output.evidence === 'string' &&
          output.evidence.trim() &&
          'failure_class' in output
        )
          classification = output.failure_class;
      } catch {
        /* Unstructured output fails closed. */
      }
      const failure: CheckFailure = {
        command: c.cmd,
        failure_class: failureClass(classification),
        evidence: log,
        ...(structured
          ? {
              failed_tests: structured.failures.map(f => f.id),
              failure_digest: structured.failure_digest,
            }
          : {}),
      };
      if (structured?.complete) failure.failure_class = 'unknown';
      failures.push(failure);
    }
    if (hit && passed && !flaky) {
      beforeCacheWrite?.();
      writeL1Cache(hit, {
        tag: artifactTag || env('TAG'),
        failure: null,
        pass: passed,
        exit: code,
        duration_ms: duration,
        stdout: p.stdout.toString(),
        stderr: p.stderr.toString(),
        structured,
        started_at: new Date(t0).toISOString(),
        ended_at: new Date().toISOString(),
        attempts,
        summary: { pass: 1, fail: 0, skip: 0, retry: 0 },
      });
      if (casCtx && code === 0 && isCleanSameTree(cwd, tree))
        casCtx.tg.recordCommandCas(casCtx.graph, c.cmd, duration, {
          casDir: casCtx.casDir,
          env: casEnv,
        });
    }
  }
  return failed;
}

/**
 * 存档将军输出供评审核对 deviations；控制状态仅消费交付判定。blocked 只在命中红线或 needs 非空时成立，
 * 否则按 partial 记（照常进入修复循环）。输出不是 JSON 时原样存档，不让验收因此失败。
 */
function saveCoder(tag: string, raw: string, errorClassIgnored = false): void {
  if (!raw) return;
  let out: Record<string, unknown>;
  try {
    const c = JSON.parse(raw) as Coder;
    const legit = c.error_class === 'redline' || (c.needs?.length ?? 0) > 0;
    out = { ...c, status: c.status === 'blocked' && !legit ? 'partial' : c.status };
  } catch {
    out = { raw };
  }
  writeFileSync(
    join(artifacts, `${tag}.coder.json`),
    JSON.stringify(
      {
        ...out,
        ...(errorClassIgnored ? { error_class_ignored: true } : {}),
        milestone: env('MILESTONE'),
      },
      null,
      2
    )
  );
}

function isScopeOnlyNeeds(needs: Coder['needs']): boolean {
  return !!needs?.length && needs.every(need => need.cap === 'scope_decision');
}

function isScopeBlockReport(coder: Coder | null | undefined): boolean {
  return (
    isScopeOnlyNeeds(coder?.needs) ||
    (coder?.error_class === 'scope_violation' && !coder.needs?.length)
  );
}

function classifyCoderReport(coder: Coder | null | undefined) {
  const reason = coder?.needs?.length
    ? 'coder_needs'
    : coder?.status === 'done'
      ? null
      : 'coder_partial';
  return { reason, errorClassIgnored: Boolean(coder?.error_class) };
}

function resolveDecision(): void {
  const coder = JSON.parse(env('CODER') || 'null') as Coder | null;
  const { reason, errorClassIgnored } = classifyCoderReport(coder);
  const decision: DeliveryDecision = {
    kind: reason ? 'block' : 'advance',
    reason,
    evidence: [],
    debt: [],
    blockers: coder?.blockers ?? [],
    needs: coder?.needs ?? [],
  };
  const disposition = nextDisposition(decision);
  const out = {
    decision,
    disposition,
    reason,
    ...(errorClassIgnored ? { error_class_ignored: true } : {}),
  };
  writeFileSync(join(artifacts, `${env('TAG')}.json`), JSON.stringify(out));
  emit(out);
  if (disposition === 'fail') process.exitCode = 1;
}

/** Route structured blocks without turning acceptance failures into human waits. */
export function nextDisposition(decision: DeliveryDecision): Disposition {
  const reason = reasons.find(r => r.code === decision.reason);
  if (
    decision.kind === 'block' &&
    ['coder_partial', 'coder_needs', 'no_change'].includes(decision.reason ?? '')
  )
    return 'fail';
  if (decision.kind === 'block') {
    if (decision.reason === 'acceptance_adjudication') return 'adjudicate';
    return reason?.hold === 'review_limit' || reason?.hold === 'redline' ? 'fail' : 'repair';
  }
  return decision.kind === 'repair' ? 'repair' : 'advance';
}

/** Compatibility wiring is a projection of the delivery decision, never a second policy. */
export function disposition(
  raw: string,
  ok: boolean,
  check?: Accept,
  permissions: string[] = [],
  selfReportPath?: string,
  reviewRounds?: number
) {
  const { decision: judged, audit } = deliveryDecision({
    rechecks: [check ?? { ok, diff_hash: '', same: false }],
    permissions,
    selfReport: raw,
    selfReportPath,
    reviewRounds: reviewRounds ?? null,
  });
  const decision = judged;
  return {
    ...audit,
    decision,
    disposition: nextDisposition(decision),
    reason: decision.reason,
  };
}

const RISKS = ['G0', 'G1', 'G2'] as const;
const maxRisk = (...rs: (string | null | undefined)[]): Plan['packages'][number]['risk'] =>
  RISKS[Math.max(0, ...rs.map(r => RISKS.findIndex(v => v === r)))];

/** Routing and the gate consume the same structured acceptance risks, never infer them twice. */
export const effectiveRisk = (
  declared: string,
  rechecks: (Pick<Accept, 'risk'> | null)[]
): Plan['packages'][number]['risk'] => maxRisk(declared, ...rechecks.map(c => c?.risk));

/** `git diff --raw -z -M` 的逐项：状态、两侧 mode、路径（重命名/复制为源与目标）。 */
function changes(base: string): { modes: string[]; paths: string[] }[] {
  const f = git(
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--raw',
    '-z',
    '-M',
    base,
    'HEAD',
    '--'
  ).split('\0');
  const out: { modes: string[]; paths: string[] }[] = [];
  for (let i = 0; i + 1 < f.length; ) {
    const [om, nm, , , st] = f[i].slice(1).split(' ');
    const n = /^[RC]/.test(st) ? 2 : 1;
    out.push({ modes: [om, nm], paths: f.slice(i + 1, i + 1 + n) });
    i += 1 + n;
  }
  return out;
}

/** Compare authored work with the newer combined tree, without turning history into scope. */
export function scopeBase(runStart: string, base: string): string {
  if (!runStart) return base;
  if (!/^[0-9a-f]{40,64}$/.test(runStart)) throw new Error('scope base must be a git object id');
  const common = git('merge-base', runStart, base).trim();
  if (common === runStart) return base;
  if (common === base) return runStart;
  const merged = auxiliary(['git', 'merge-tree', '--write-tree', runStart, base]);
  return merged.exitCode === 0 && !merged.signalCode ? merged.stdout.toString().trim() : base;
}

/** Keep scope cumulative across packages. */
function packageChangeBase(runStart: string, base: string): string {
  return scopeBase(runStart, env('TARGET_TIP') || base);
}

const LOCKFILES = new Set([
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'composer.lock',
  'Gemfile.lock',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'packages.lock.json',
  'Pipfile.lock',
  'pnpm-lock.yaml',
  'poetry.lock',
  'pubspec.lock',
  'uv.lock',
  'yarn.lock',
]);
interface NetLineExclusion {
  path: string;
  lines: number;
}

function isTestPath(path: string): boolean {
  const name = basename(path);
  return (
    /(?:^|\/)(?:tests|test|__tests__)\//.test(path) ||
    /(?:^|\/)(?:integrationTest|functionalTest|testFixtures|androidTest)\//.test(path) ||
    /(?:^|_|[a-z0-9])(?:Test|Tests|IT)\.(?:java|kt)$/.test(name) ||
    name.endsWith('_test.go') ||
    (name.endsWith('.py') &&
      (name.startsWith('test_') || name.endsWith('_test.py') || name === 'conftest.py')) ||
    /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/.test(name) ||
    name.endsWith('_spec.rb')
  );
}

/** Count only authored source growth; exclusions are structural or generator-declared. */
function netLineBudgetFromNumstat(raw: string, generated: readonly string[]) {
  const excluded = (path: string): boolean => {
    return (
      isTestPath(path) ||
      path.split('/').includes('golden') ||
      path.endsWith('.generated.ts') ||
      LOCKFILES.has(basename(path)) ||
      generated.some(output => path === output || path.startsWith(output.replace(/\/*$/, '/')))
    );
  };
  let net = 0;
  const exclusions: NetLineExclusion[] = [];
  for (const row of raw.split('\0').filter(Boolean)) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
    if (!match) throw new Error('budget numstat: malformed git output');
    // Binary files have no lines; the budget measures source lines, so they count as zero.
    const lines = match[1] === '-' || match[2] === '-' ? 0 : Number(match[1]) - Number(match[2]);
    if (excluded(match[3])) exclusions.push({ path: match[3], lines });
    else net += lines;
  }
  return { used: Math.max(0, net), excluded: exclusions };
}

export const netLinesFromNumstat = (raw: string, generated: readonly string[]): number =>
  netLineBudgetFromNumstat(raw, generated).used;

export const budgetExceeded = (limit: number | undefined, used: number): boolean =>
  limit !== undefined && used > limit;

const gitNetLineBudget = (base: string, generated: readonly string[], ...target: string[]) =>
  netLineBudgetFromNumstat(
    git('diff', '--numstat', '-z', '--no-renames', base, ...target, '--'),
    generated
  );

function lineBudget(
  pkgs: Pkg[],
  tag: string,
  base: string
): (NonNullable<Accept['net_lines']> & { excluded: NetLineExclusion[] }) | undefined {
  if (!tag.startsWith('verify-') || pkgs.length !== 1 || pkgs[0].max_net_lines === undefined)
    return undefined;
  const generated = json('GENERATED_PATHS');
  if (!Array.isArray(generated) || generated.some(path => typeof path !== 'string'))
    throw new Error('generated_paths must be a string array');
  const lines = gitNetLineBudget(base, generated as string[], 'HEAD');
  return { ...lines, limit: pkgs[0].max_net_lines };
}

/**
 * F-13 交付范围：同步后的 run tree 对照 scope.write 并记录越界路径。
 * gitlink/symlink 或 risk_paths 推断 G2；代码文件推断 G1。有效风险 = max(声明, 推断)。
 */
export function scopeRisk(
  ch: { modes: string[]; paths: string[] }[],
  write: string[],
  pol: Policy,
  declared: string
): { risk: string; review_required: boolean; out_of_scope: string[] } {
  const matchGlob = (g: string, p: string): boolean =>
    glob(g.toLowerCase(), (g.includes('/') ? p : basename(p)).toLowerCase());
  const isExempt = (p: string): boolean => pol.exempt_paths.some(g => matchGlob(g, p));
  const isRiskExempt = (p: string): boolean =>
    isTestPath(p) || /(?:^|\/)(?:docs|\.agents)\//.test(p);
  const inScope = (p: string): boolean =>
    isExempt(p) || write.some(w => p === w || p.startsWith(w.replace(/\/*$/, '/')) || glob(w, p));
  const out_of_scope = [...new Set(ch.flatMap(c => c.paths).filter(p => !inScope(p)))];
  const inferred = ch.map(c => {
    if (c.modes.some(m => m === '160000' || m === '120000')) return 'G2';
    const paths = c.paths.filter(p => !isExempt(p));
    return paths.some(p => !isRiskExempt(p) && pol.risk_paths.some(g => matchGlob(g, p)))
      ? 'G2'
      : paths.some(p => pol.code_extensions.some(e => p.endsWith(e)))
        ? 'G1'
        : 'G0';
  });
  return {
    risk: maxRisk(declared, ...inferred),
    review_required: inferred.includes('G2'),
    out_of_scope,
  };
}

const completeCommandResults = (prior: Accept | undefined, checks: readonly Check[]): boolean =>
  cacheJson(prior?.command_results?.map(r => r.check)) === cacheJson(checks) &&
  prior?.command_results?.every(
    r =>
      r.pass === true &&
      r.exit === 0 &&
      !!r.started_at &&
      !!r.ended_at &&
      !!r.attempts?.length &&
      !!r.summary &&
      !r.flaky
  ) === true;

// prettier-ignore
export function acceptanceContractHash(base = env('BASE'), targetTip = env('TARGET_TIP')): string {
  const p = plan(),
    ids = env('PKGS').split(',').filter(Boolean),
    checks = p.packages.filter(k => ids.includes(k.id)).flatMap(k => k.accept);
  return sha(cacheJson([p, ids, (env('SCOPE_PKGS') || env('PKGS')).split(','), base, targetTip, env('RISK'), environmentIdentity(projectEnvironment(process.env), checks), env('POLICY') ? readFileSync(env('POLICY'), 'utf8') : null]));
}
// prettier-ignore
export function reusableAcceptance(prior: Accept | undefined, head: string): boolean {
  const checks = plan().packages.filter(k => env('PKGS').split(',').includes(k.id)).flatMap(k => k.accept);
  return prior?.ok === true && prior.workspace_clean === true && prior.head === head && prior.contract_hash === acceptanceContractHash() && checks.every(c => c.cache !== false) && completeCommandResults(prior, checks);
}

function readAcceptance(path: string): Accept | undefined {
  if (!path) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Accept;
  } catch {
    return undefined;
  }
}

/** 一次验收：coder 处置 + 命令 + 干净工作区；有 BASE 时另存全量 patch、相对 DELTA_BASE 的增量 patch 与交付范围。 */
type AcceptResult = Accept;

export function checkpointMatches(
  candidate: { head: string; diff_hash: string; contract_hash: string },
  head: string,
  diff: string,
  contract: string
): boolean {
  return (
    !!head &&
    candidate.head === head &&
    candidate.diff_hash === diff &&
    candidate.contract_hash === contract
  );
}

export function reviewEligible(
  disposition: string,
  required: boolean,
  same: boolean,
  reviewed: boolean,
  carried: boolean,
  syncStatus = 'resolved'
): boolean {
  return (
    (syncStatus === 'resolved' || syncStatus === 'merged') &&
    disposition === 'advance' &&
    required &&
    !(same && reviewed) &&
    !carried
  );
}

async function acceptOnce(
  tag: string,
  coder: string
): Promise<Record<string, unknown> & AcceptResult & { patch: string; delta: string }> {
  const log = join(artifacts, `${tag}.log`);
  const deltaBaseInput = env('DELTA_BASE') || env('DELTA_BASE_FALLBACK');
  const previousDiffInput = env('PREV') || env('PREV_FALLBACK');
  const reviewedDiffInput = env('REVIEWED_DIFF_HASH') || env('REVIEWED_DIFF_HASH_FALLBACK');
  // retries may reuse this tag; cached failures still reference its original output.
  appendFileSync(log, '');
  const ids = env('PKGS').split(',').filter(Boolean);
  const p = plan();
  const pkgs = p.packages.filter(k => ids.includes(k.id));
  const ownership = checkoutOwnership();
  const dependency = await dependencyEnvironment(process.cwd(), ownership.owned);
  appendFileSync(log, `# dependency precheck: ${JSON.stringify(dependency)}\n`);
  // 后续里程碑的 BASE 是前序 land head；前序包的已批准写入范围对本次增量仍有效。
  const scopeIds = (env('SCOPE_PKGS') || env('PKGS')).split(',');
  const covered = p.packages.filter(k => scopeIds.includes(k.id));
  const checks = pkgs.flatMap(k => k.accept);
  const requirementContract = packageRequirementContract(pkgs);
  // 声明环境契约与实际传入环境分别绑定；缓存上下文只属于本 run 的 ARTIFACTS_DIR。
  const envKey = acceptanceEnvKey(p, pkgs);
  const dirty = git('status', '--porcelain').trim();
  const failures: CheckFailure[] = dependency.environment.failures.map(f => ({
    command: 'env-precheck',
    failure_class: f.failure_class,
    evidence: log,
  }));
  const commandResults: CommandResult[] = [];
  if (dirty)
    appendFileSync(
      log,
      `# uncommitted changes (commit them; land only merges commits):\n${dirty}\n`
    );
  const base = env('BASE');
  const save = (name: string, from: string): string => {
    if (!base) return '';
    writeFileSync(
      join(artifacts, name),
      git('diff', '--no-ext-diff', '--no-textconv', '--binary', from, 'HEAD', '--')
    );
    return join(artifacts, name);
  };
  const patch = save(`${tag}.patch`, base);
  const delta =
    env('DELTA_REMERGE') === '1'
      ? (() => {
          if (!base) return '';
          const path = join(artifacts, `${tag}.delta.patch`);
          writeFileSync(
            path,
            deltaBaseInput
              ? git(
                  'log',
                  '--reverse',
                  '--remerge-diff',
                  '--format=',
                  '--no-ext-diff',
                  '--no-textconv',
                  '--binary',
                  `${deltaBaseInput}..HEAD`,
                  '--'
                )
              : git(
                  'show',
                  '--remerge-diff',
                  '--format=',
                  '--no-ext-diff',
                  '--no-textconv',
                  '--binary',
                  'HEAD',
                  '--'
                )
          );
          return path;
        })()
      : deltaBaseInput
        ? save(`${tag}.delta.patch`, deltaBaseInput)
        : patch;
  const noChanges = delta ? readFileSync(delta, 'utf8').length === 0 : undefined;
  const hash = patch ? diffHash(readFileSync(patch)) : '';
  const head = git('rev-parse', 'HEAD').trim();
  const previous = readAcceptance(join(artifacts, `${tag}.json`));
  const retrying =
    previous?.ok === false &&
    previous.head === head &&
    previous.contract_hash === acceptanceContractHash();
  const scopeStart = env('SCOPE_BASE');
  const changeBase = base ? packageChangeBase(scopeStart, base) : '';
  const baseChanges = base ? changes(changeBase) : [];
  const fullScope =
    base && env('RISK')
      ? scopeRisk(
          baseChanges,
          covered.flatMap(k => k.scope.write),
          policy(),
          env('RISK')
        )
      : { risk: env('RISK') || null, review_required: false, out_of_scope: [] };
  const reviewScope =
    base && env('RISK') && env('REVIEW_BASE') && env('REVIEW_BASE') !== changeBase
      ? scopeRisk(
          changes(env('REVIEW_BASE')),
          covered.flatMap(k => k.scope.write),
          policy(),
          env('RISK')
        )
      : fullScope;
  const scope = { ...reviewScope, out_of_scope: fullScope.out_of_scope };
  const rerun =
    retrying && Array.isArray(previous.failures)
      ? previous.failures.map(failure => failure.command)
      : [];
  // prettier-ignore
  let resourceWaitTimedOut = false, failed: string[] = dependency.environment.ok ? [] : ['env-precheck'];
  // prettier-ignore
  let parsedCoder: Coder | undefined;
  try {
    parsedCoder = JSON.parse(coder) as Coder;
  } catch {
    parsedCoder = undefined;
  }
  const skipVerification =
    !failed.length &&
    !!parsedCoder &&
    !dirty &&
    !isScopeBlockReport(parsedCoder) &&
    parsedCoder.status !== 'done' &&
    (noChanges === true ||
      (parsedCoder.error_class === 'plan_invalid' &&
        classifyCoderReport(parsedCoder).reason === 'coder_needs'));
  if (!failed.length && !skipVerification)
    try {
      failed = await run(
        checks,
        log,
        undefined,
        dirty ? '' : envKey,
        failures,
        commandResults,
        true,
        tag,
        rerun,
        undefined,
        dirty ? undefined : {}
      );
    } catch (error) {
      if (!(error instanceof ResourceWaitTimeout)) throw error;
      resourceWaitTimedOut = true;
      failed = [error.command];
    }
  const ok = failed.length === 0 && !dirty;
  const reviewRounds = env('MILESTONE') || env('ARCHON') ? maxRounds() : undefined;
  // Generated diff artifact names are the engine's structured channel, not vendor prose.
  // On the final allowed round, unresolved acceptance must stop dispatching repairs.
  const reviewRound =
    Array.from(
      { length: reviewRounds ?? 0 },
      (_, i) => `diff-${env('MILESTONE')}-r${String(i + 1)}`
    ).indexOf(tag) + 1;
  const baseResults =
    base && failed.length && !resourceWaitTimedOut && !skipVerification
      ? await probe(
          base,
          covered.map(pkg => pkg.accept),
          failed,
          tag,
          commandResults
        )
      : [];
  if (resourceWaitTimeoutCommand) {
    resourceWaitTimedOut = true;
    failed = [resourceWaitTimeoutCommand];
  }
  const incomparable =
    base && failed.length && (!baseResults.length || baseResults.some(r => r.pass === null));
  const baseline = {
    base_pass: incomparable || !baseResults.length ? null : baseResults.some(r => r.pass),
    ...(base && failed.length
      ? {
          baseline: incomparable ? ('incomparable' as const) : ('comparable' as const),
          baseline_reason: incomparable
            ? baseResults
                .filter(r => r.pass === null)
                .map(r => r.reason)
                .join('; ') || 'baseline environment unavailable; see probe log'
            : '',
        }
      : {}),
  };
  if (baseResults.length) appendFileSync(log, `# base_results: ${JSON.stringify(baseResults)}\n`);
  else if (base && failed.length)
    appendFileSync(log, `# baseline unknown: see ${join(artifacts, `${tag}.probe.log`)}\n`);
  let adjudication: Adjudication | undefined;
  // prettier-ignore
  for (const failure of failures) {
    const candidate = commandResults.find(r => r.check.cmd === failure.command)?.structured;
    const baselineResult = baseResults.find(r => r.cmd === failure.command)?.structured;
    if (!candidate || !baselineResult || !candidate.complete || !baselineResult.complete) continue;
    if (candidate.skipped.some(id => !baselineResult.skipped.includes(id))) continue;
    const known = checks.find(c => c.cmd === failure.command)?.known_failures ?? [];
    const baseFailed = new Set(baselineResult.failures.map(f => f.id));
    const unexplained = candidate.failures.filter(
      f => !baseFailed.has(f.id) && !known.some(k => k.id === f.id)
    );
    if (unexplained.length) {
      failure.failure_class = 'product';
      continue;
    }
    if (p.mode === 'strict' || scope.risk === 'G2') continue;
    const pending: Adjudication = {
      diff_hash: hash,
      contract_hash: acceptanceContractHash(),
      command: failure.command,
      failed_tests: candidate.failures.map(f => f.id).sort(),
      failure_digest: candidate.failure_digest,
      report: candidate.report,
      counts: { candidate: candidate.tests, base: baselineResult.tests,
        expected: candidate.ids.length, expected_base: baselineResult.ids.length },
      known: known.filter(k => candidate.failures.some(f => f.id === k.id)),
      cases: candidate.failures.map(f => ({ id: f.id, message: f.message,
        base: baseFailed.has(f.id) ? 'failed' : 'passed' })),
    };
    const approvalPath = join(dirname(env('PLAN')), 'approvals', `${tag}.json`);
    let approvals: Partial<Adjudication>[] = [];
    try {
      const saved = JSON.parse(readFileSync(approvalPath, 'utf8')) as
        Partial<Adjudication> & { approvals?: Partial<Adjudication>[] };
      approvals = Array.isArray(saved.approvals) ? saved.approvals : [saved];
    } catch { /* not adjudicated */ }
    const identity = ['diff_hash', 'contract_hash', 'command', 'failure_digest'] as const;
    const approved = approvals.find(a => identity.every(k => a[k] === pending[k]) &&
      JSON.stringify(a.failed_tests) === JSON.stringify(pending.failed_tests));
    if (approved) {
      failure.failure_class = candidate.failures.some(f => known.some(k => k.id === f.id))
        ? 'test_env'
        : 'baseline';
      failure.adjudicated = true;
      failure.evidence = `${approvalPath}; ${candidate.report}`;
    } else adjudication ??= pending;
  }
  const result = disposition(
    coder,
    ok,
    {
      ok,
      requirement_contract: requirementContract,
      command_results: commandResults,
      diff_hash: hash,
      no_changes: noChanges,
      same: false,
      failed,
      failures,
      ...(adjudication ? { adjudication } : {}),
      workspace_clean: !dirty,
      log,
      ...baseline,
    },
    env('ARCHON') && reviewRounds !== undefined
      ? permissionEvidence(runEvents(), ids, env('MILESTONE'), reviewRounds)
      : [],
    join(artifacts, `${tag}.coder.json`),
    reviewRounds
  );
  const falseHandback =
    env('ARCHON') && reviewRounds !== undefined
      ? falseHandbackEvidence(runEvents(), coder)
      : undefined;
  if (falseHandback)
    Object.assign(result, {
      disposition: 'fail',
      reason: 'false_handback',
      decision: {
        ...result.decision,
        kind: 'block',
        reason: 'false_handback',
        evidence: [...result.decision.evidence, falseHandback],
      },
    });
  // prettier-ignore
  if (resourceWaitTimedOut)
    Object.assign(result, { disposition: 'fail', reason: 'resource_wait_timeout', decision: { ...result.decision, kind: 'block', reason: 'resource_wait_timeout' } });
  const lines = lineBudget(pkgs, tag, deltaBaseInput || changeBase);
  if (lines && budgetExceeded(lines.limit, lines.used) && result.disposition === 'advance')
    Object.assign(result, {
      net_lines_exceeded: true,
      decision: {
        ...result.decision,
        evidence: [
          ...result.decision.evidence,
          `net_lines advisory: ${String(lines.used)}/${String(lines.limit)}`,
        ],
      },
    });
  if (reviewRounds !== undefined && reviewRound >= reviewRounds && result.disposition === 'repair')
    Object.assign(result, {
      disposition: 'fail',
      reason: 'acceptance_failed+review_limit',
      decision: { ...result.decision, kind: 'block', reason: 'acceptance_failed+review_limit' },
    });
  saveCoder(tag, coder, result.error_class_ignored);
  const fingerprint = join(artifacts, `${tag}.fingerprint.json`);
  writeFileSync(
    fingerprint,
    checkoutFingerprint(args => auxiliary(['git', ...args]))
  );
  // 存档一份：supervise-tick 自动重试时据此写失败命令与日志尾的提示
  const dynamicRound = /-r(\d+)$/.exec(tag)?.[1]
    ? Number(/-r(\d+)$/.exec(tag)?.[1])
    : loopIteration();
  const contract = acceptanceContractHash();
  const carriedHit =
    (dynamicRound === 1 &&
      checkpointMatches(
        { head, diff_hash: hash, contract_hash: contract },
        env('CHECKPOINT_HEAD'),
        env('CHECKPOINT_DIFF'),
        env('CHECKPOINT_CONTRACT')
      )) ||
    env('CARRIED_HIT') === '1' ||
    env('CARRIED_HIT') === 'true';
  return {
    ok,
    requirement_contract: requirementContract,
    command_results: commandResults,
    milestone: env('MILESTONE'),
    ...result,
    failed,
    failures,
    ...(adjudication ? { adjudication } : {}),
    workspace_clean: !dirty,
    log,
    patch,
    delta,
    no_changes: noChanges,
    diff_hash: hash,
    contract_hash: contract,
    // 相同 diff 跳过新评审；gate 仍须核验候选、契约与既有独立评审证据。
    same: previousDiffInput !== '' && hash === previousDiffInput,
    reviewed: reviewedDiffInput !== '' && hash === reviewedDiffInput,
    base_results: baseResults,
    ...baseline,
    ...scope,
    ...(lines ? { net_lines: lines } : {}),
    head,
    checkout_fingerprint: fingerprint,
    ...(dynamicRound > 0 && tag.startsWith('diff-')
      ? {
          carried_hit: carriedHit,
          round: dynamicRound,
          artifact_path: join(artifacts, `${tag}.json`),
          active_diff: dynamicRound === 1 ? patch : delta,
          context_file: join(
            artifacts,
            `${(env('CONTEXT_POINTER') || 'review-' + env('MILESTONE')) + '-r' + String(dynamicRound)}.context.json`
          ),
          prior_ledger:
            dynamicRound === 1
              ? env('CONTEXT_LEDGER') || env('CONTEXT_LEDGER_FALLBACK') || ''
              : join(
                  artifacts,
                  `gate-${env('MILESTONE')}-r${tag.startsWith('diff-resync-') ? 'resync' : ''}${String(dynamicRound - 1)}.ledger.json`
                ),
          review_eligible: reviewEligible(
            result.disposition,
            scope.review_required || env('EXPLICIT_REVIEW') === '1',
            !!hash && hash === previousDiffInput,
            !!hash && hash === reviewedDiffInput,
            carriedHit,
            env('SYNC_STATUS') || 'resolved'
          ),
          artifact_round: /-r(\d+)$/.exec(dynamicArtifactTag(tag))?.[1]
            ? Number(/-r(\d+)$/.exec(dynamicArtifactTag(tag))?.[1])
            : dynamicRound,
        }
      : {}),
  };
}

/** 写 <tag>.json 并输出；失败 exit 1，run 终止在本节点，后续包与评审都不启动。 */
function finish(
  tag: string,
  out: Record<string, unknown> &
    AcceptResult &
    Partial<Pick<Awaited<ReturnType<typeof acceptOnce>>, 'patch' | 'delta'>>
): void {
  const scopeStart = env('SCOPE_BASE');
  if (scopeStart) writeFileSync(join(artifacts, `${tag}.scope-base`), scopeStart);
  const over = out.disposition === 'fail' ? null : budget();
  if (over) Object.assign(out, { budget_advisory: over });
  const gen = dirname(env('PLAN'));
  if (existsSync(join(gen, 'execution.json'))) {
    const reviewRound =
      Array.from(
        { length: maxRounds() },
        (_, i) => `diff-${env('MILESTONE')}-r${String(i + 1)}`
      ).indexOf(tag) + 1;
    const node =
      (tag.startsWith('diff-resync-') && out.round
        ? `review-${env('MILESTONE')}-r${String(Number(out.round))}`
        : env('CONTEXT_NODE')) ||
      (reviewRound
        ? `review-${env('MILESTONE')}-r${String(reviewRound)}`
        : tag === `verify-${env('PKGS')}`
          ? `repair-${env('PKGS')}`
          : '');
    if (node) {
      const baseContextValue = roleContext({
        gen,
        artifacts,
        node,
        cwd: process.cwd(),
        base: env('BASE'),
        head: out.head ?? '',
        deltaBase: env('DELTA_BASE') || env('DELTA_BASE_FALLBACK'),
        resync: tag.startsWith('diff-resync-'),
        scopeBase: env('SCOPE_BASE'),
        acceptance: out,
        patch: out.patch ?? '',
        delta: out.delta ?? '',
        environment: environmentIdentity(
          projectEnvironment(process.env),
          contextChecksFromGen(gen)
        ),
      });
      const blastRadius =
        baseContextValue.execution.role === 'review'
          ? prefetchCodegraphBlastRadius(baseContextValue.codegraph, baseContextValue.diff)
          : undefined;
      const contextValue = blastRadius
        ? { ...baseContextValue, codegraph_blast_radius: blastRadius }
        : baseContextValue;
      const contextLedgerInput = env('CONTEXT_LEDGER') || env('CONTEXT_LEDGER_FALLBACK');
      const contextLedger = artifactJsonPath(contextLedgerInput);
      if (contextLedgerInput && !contextLedger)
        throw new Error('context: invalid prior ledger path');
      if (contextLedger) {
        const prior = JSON.parse(readFileSync(contextLedger, 'utf8')) as Ledger;
        contextValue.carry_over = { blocking: prior.blocking, debt: prior.debt };
      }
      const context = freezeContext(artifacts, contextValue);
      writeFileSync(
        join(
          artifacts,
          `${tag.startsWith('diff-resync-') ? env('CONTEXT_POINTER') + '-r' + String(Number(out.round)) : env('CONTEXT_POINTER') || node}.context.json`
        ),
        JSON.stringify({
          path: context,
          attempt: readAttempt(env('CONTEXT_COUNTER') || attemptPath(gen, env('MILESTONE'))),
        })
      );
    }
  }
  const serialized = JSON.stringify(out, null, 2);
  writeFileSync(join(artifacts, `${tag}.json`), serialized);
  const emitted = { ...out, artifact_sha256: sha(serialized) };
  // Audit/control evidence stays in the artifact; downstream packages consume only delivered data.
  const delivered = { diff_hash: out.diff_hash, head: out.head };
  emit(
    env('KIND') === 'settle' && out.disposition !== 'fail' && env('FULL_OUTPUT') !== '1'
      ? delivered
      : emitted
  );
  if (out.disposition === 'fail' || out.disposition === 'adjudicate') {
    console.error(`${tag}: failed (${out.reason ?? ''})`);
    process.exit(1);
  }
}

async function accept(): Promise<void> {
  const tag = dynamicArtifactTag(env('TAG')),
    carried = env('CARRIED_EVIDENCE'),
    attempt = env('ATTEMPT');
  if (!carried || attempt !== '0') {
    if (tag.startsWith('diff-resync-') && loopIteration() > 1) {
      const currentMilestone = env('MILESTONE');
      const currentRound = loopIteration();
      const priorFiles = readdirSync(artifacts)
        .filter(file => {
          const match = new RegExp(`^gate-${currentMilestone}-rresync(\\d+)\\.json$`).exec(file);
          return Boolean(match && Number(match[1]) < currentRound);
        })
        .sort(
          (a, b) =>
            Number(/resync(\d+)/.exec(b)?.[1] ?? 0) - Number(/resync(\d+)/.exec(a)?.[1] ?? 0)
        );
      let reviewedHead = '';
      for (const file of priorFiles) {
        const value = JSON.parse(readFileSync(join(artifacts, file), 'utf8')) as {
          reviewed_head?: string;
        };
        if (value.reviewed_head) {
          reviewedHead = value.reviewed_head;
          break;
        }
      }
      process.env.INPUTS_DELTA_BASE =
        reviewedHead || env('DELTA_BASE_FALLBACK') || env('DELTA_BASE');
    }
    if (env('REPLAY') === 'true') {
      const bytes = readFileSync(join(artifacts, `${tag}.json`));
      emit({
        ...JSON.parse(bytes.toString()),
        review_eligible: false,
        artifact_sha256: sha(bytes.toString()),
      });
      return;
    }
    const out = await acceptOnce(tag, env('CODER') || env('PERSISTED_FIX') || env('RESOLUTION'));
    if (
      (env('TERMINAL') === '1' ||
        (env('TERMINAL') === 'unless_resolved' && env('SYNC_STATUS') !== 'resolved')) &&
      out.disposition === 'repair'
    )
      Object.assign(out, {
        disposition: 'fail',
        decision: { ...out.decision, kind: 'block' },
      });
    finish(tag, out);
    return;
  }
  const prior = JSON.parse(readFileSync(carried, 'utf8')) as Record<string, unknown> & Accept;
  const kind = prior.decision?.kind;
  if (kind !== 'advance' && kind !== 'debt')
    throw new Error(`carried evidence decision must be advance/debt, got ${String(kind)}`);
  if (typeof prior.head !== 'string') throw new Error('carried evidence head is missing');
  const ancestor = auxiliary(['git', 'merge-base', '--is-ancestor', '--', prior.head, 'HEAD']);
  if (ancestor.exitCode !== 0 || ancestor.signalCode)
    throw new Error(`carried evidence head is not an ancestor of HEAD: ${prior.head}`);
  const { artifact_sha256: _priorArtifactSha256, ...carriedEvidence } = prior;
  void _priorArtifactSha256;
  const out = { ...carriedEvidence, tag };
  const serialized = JSON.stringify(out, null, 2);
  writeFileSync(join(artifacts, `${tag}.json`), serialized);
  const latest = /^gate-(.+)-r(?:\d+|resync\d+)$/.exec(tag);
  if (latest) writeFileSync(join(artifacts, `gate-${latest[1]}.latest.json`), serialized);
  emit({ ...out, artifact_sha256: sha(serialized) });
}

function isMultiPackageMilestone(): boolean {
  const p = plan();
  const ids = env('PKGS').split(',').filter(Boolean);
  const milestone =
    env('MILESTONE') || (p.packages.find(pkg => ids.includes(pkg.id))?.milestone ?? 'm1');
  return p.packages.filter(pkg => (pkg.milestone ?? 'm1') === milestone).length > 1;
}

function checkpointSettle(tag: string, out: Record<string, unknown> & AcceptResult): void {
  if (out.disposition !== 'advance' || !isMultiPackageMilestone()) return;
  if (!git('status', '--porcelain').trim()) return;
  git('add', '-A');
  if (auxiliary(['git', 'diff', '--cached', '--quiet']).exitCode === 0) return;
  const identity = [
    ...(auxiliary(['git', 'config', 'user.name']).exitCode === 0
      ? []
      : ['-c', 'user.name=superagent']),
    ...(auxiliary(['git', 'config', 'user.email']).exitCode === 0
      ? []
      : ['-c', 'user.email=superagent@localhost']),
  ];
  git(...identity, 'commit', '--no-verify', '-m', `chore(sa): settle ${tag}`);
  out.head = git('rev-parse', 'HEAD').trim();
  const base = env('BASE');
  if (base)
    out.diff_hash = diffHash(
      Buffer.from(git('diff', '--no-ext-diff', '--no-textconv', '--binary', base, 'HEAD', '--'))
    );
}

/**
 * 包内修复后的结算：没有修复（verify 已 advance）就沿用 verify 的验收证据；修过则用修复输出重验，
 * 仍未 advance 即失败 repair_exhausted:<原因>——每包只有一次修复机会，不在包级循环烧调用。
 */
async function settle(): Promise<void> {
  const tag = env('TAG');
  const first = env('FIRST');
  const repaired = env('REPAIRED');
  if (!repaired || repaired === 'null') {
    if (first !== 'advance') throw new Error(`${tag}: repair skipped but verify did not advance`);
    const sourceTag = tag.startsWith('final-settle-')
      ? tag.replace(/^final-settle-/, 'final-accept-')
      : tag.replace(/^settle-/, 'verify-');
    const verifyArtifact = join(artifacts, `${sourceTag}.json`);
    const out = JSON.parse(readFileSync(verifyArtifact, 'utf8')) as Record<string, unknown> &
      Accept;
    checkpointSettle(tag, out);
    finish(tag, out);
    return;
  }
  const out = await acceptOnce(tag, repaired);
  if (out.disposition === 'repair') {
    const exhausted = `repair_exhausted:${out.reason ?? ''}`;
    const reason = reasons.some(r => r.code === exhausted)
      ? exhausted
      : 'acceptance_failed+review_limit';
    Object.assign(out, {
      disposition: 'fail',
      repair_reason: out.reason,
      reason,
      decision: { ...out.decision, kind: 'block', reason },
    });
  }
  checkpointSettle(tag, out);
  finish(tag, out);
}

/** 在 base 的临时 detached 工作树里准备同一环境后重跑失败命令；无法准备时不作基线结论。 */
// prettier-ignore
async function probe(base: string, checkGroups: Check[][], failed: string[], tag: string,
  candidates: CommandResult[]): Promise<NonNullable<Accept['base_results']>> {
  const log = join(artifacts, `${tag}.probe.log`),
    setup = environmentChecks(plan());
  writeFileSync(log, setup.length ? '' : '# baseline unknown: no environment commands declared\n');
  if (!setup.length) return [];
  const dir = mkdtempSync(join(artifacts, `probe-${tag}-`));
  try {
    git('worktree', 'add', '--detach', '-q', dir, base);
    if ((await run(setup, log, dir)).length) {
      appendFileSync(log, '# baseline unknown: environment preparation failed\n');
      return [];
    }
    const output: NonNullable<Accept['base_results']> = [];
    for (const group of checkGroups) for (const c of group.filter(check => failed.includes(check.cmd))) {
      const prerequisites = group.slice(0, group.indexOf(c)).filter(check =>
        !check.resource && candidates.some(result => result.check.cmd === check.cmd && result.pass === true));
      if ((await run(prerequisites, log, dir, '', [], [], false, `${tag}.probe-setup`)).length) {
        output.push({ cmd: c.cmd, pass: null, reason: 'baseline incomparable: prerequisite failed' });
        continue;
      }
      const candidate = candidates.find(result => result.check.cmd === c.cmd)?.structured;
      const caseFiles = candidate?.complete ? [...new Set(candidate.ids.map(id => id.split('::')[0]))] : [];
      const pytestFiles = caseFiles.filter(path => {
        const rel = relative(dir, resolve(dir, path));
        return path.endsWith('.py') && rel !== '..' && !rel.startsWith('../') && rel !== '';
      });
      const missingPytestFiles = pytestFiles.filter(path => !existsSync(resolve(dir, path)));
      if (candidate?.ids.length && pytestFiles.length === caseFiles.length &&
        missingPytestFiles.length === pytestFiles.length) {
        output.push({ cmd: c.cmd, pass: true });
        continue;
      }
      for (const path of missingPytestFiles) {
        const target = resolve(dir, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, '');
      }
      const failures: CheckFailure[] = [],
        results: CommandResult[] = [];
      let check = c;
      if (c.report) {
        const probeJunit = `${c.report.junit}.probe-${sha(JSON.stringify([tag, c.cmd])).slice(0, 12)}`;
        check = { ...c, cmd: c.cmd.replaceAll(c.report.junit, probeJunit), report: { ...c.report, junit: probeJunit } };
      }
      // prettier-ignore
      const passed = (await run([check], log, dir, sha(JSON.stringify(['probe', base])), failures, results, true, `${tag}.probe`)).length === 0;
      // Exit 1 alone cannot distinguish assertions from setup errors. Only a
      // structured non-environment failure proves the baseline actually ran.
      const comparable =
        passed ||
        (results[0]?.exit === 1 &&
          failures.every(f => f.failure_class !== 'unknown' && f.failure_class !== 'test_env'));
      output.push({
        cmd: c.cmd,
        pass: comparable ? passed : null,
        ...(results[0]?.structured ? { structured: results[0].structured } : {}),
        ...(!comparable
          ? {
              reason: `baseline incomparable: exit=${String(results[0]?.exit)}; failure_class=${
                failures[0]?.failure_class ?? 'unknown'
              }`,
            }
          : {}),
      });
    }
    return output;
  } catch (error) {
    appendFileSync(log, `# baseline unknown: ${String(error)}\n`);
    return [];
  } finally {
    let retained = dir;
    const warn = (e: unknown): void => {
      const message = `probe: kept worktree ${retained}: ${String(e)}`;
      console.error(message);
      try {
        appendFileSync(log, `${message}\n`);
      } catch {
        /* stderr retains the evidence. */
      }
    };
    try {
      const trash = join(artifacts, '.trash');
      mkdirSync(trash, { recursive: true });
      const target = join(trash, basename(dir));
      renameSync(dir, target);
      retained = target;
      try {
        git('worktree', 'prune', '--expire', 'now');
      } catch (e) {
        warn(e);
      }
      // Engine-owned probe output is disposable; deletion must not delay the node.
      spawn('rm', ['-rf', '--', target], { detached: true, stdio: 'ignore' })
        .on('error', warn)
        .on('exit', code => {
          if (code) warn(`background delete exit ${String(code)}`);
        })
        .unref();
    } catch (e) {
      warn(e);
    }
  }
}

export const environmentChecks = (p: Pick<Plan, 'environment' | 'packages'>): Check[] =>
  (p.environment ?? []).concat(p.packages.flatMap(k => k.environment ?? []));

async function ruler(): Promise<void> {
  const tag = env('TAG'),
    log = join(artifacts, `${tag}.log`);
  writeFileSync(log, '');
  if (env('SKIP')) {
    const out = { ok: true, skipped: env('SKIP'), log };
    writeFileSync(join(artifacts, `${tag}.json`), JSON.stringify(out));
    emit(out);
    return;
  }
  const ids = env('PKGS').split(',').filter(Boolean);
  const checks = plan()
    .packages.filter(p => ids.includes(p.id))
    .flatMap(p => p.accept)
    .filter(c => c.base_expect_fail?.length);
  const results: CommandResult[] = [];
  await run(checks, log, undefined, '', [], results, false);
  let invalid = false,
    vacuous = false;
  for (const result of results) {
    const targets = result.check.base_expect_fail ?? [];
    const cases = result.structured as ParsedCases | undefined;
    if (
      !cases ||
      cases.report_error ||
      result.exit !== 1 ||
      targets.some(
        id => !cases.ids.includes(id) || cases.skipped.includes(id) || cases.errors.includes(id)
      )
    ) {
      invalid = true;
      continue;
    }
    if (targets.some(id => !cases.failures.some(f => f.id === id))) vacuous = true;
  }
  const reason = invalid ? 'ruler_invalid' : vacuous ? 'vacuous_test' : null;
  const out = { ok: reason === null, reason, log, command_results: results };
  writeFileSync(join(artifacts, `${tag}.json`), JSON.stringify(out));
  emit(out);
  if (reason) process.exit(1);
}

const ownsCheckout = (run: AuthorRun, cwd: string): boolean => {
  const receipt = run.metadata?.owned_worktree;
  return (
    !!receipt?.envId &&
    !!receipt.creationId &&
    !!run.working_path &&
    realpathSync(run.working_path) === cwd
  );
};

function adoptedWorktreeSource(current: AuthorRun, source: string): string | undefined {
  const home = process.env.SUPERAGENT_HOME;
  if (!home) return;
  const ledgers = readdirSync(join(home, 'runs')).flatMap(file => {
    if (!file.endsWith('.json')) return [];
    try {
      const ledger = JSON.parse(readFileSync(join(home, 'runs', file), 'utf8')) as Pick<
        OperatorLedger,
        'run_id' | 'archon_run_id' | 'repo' | 'adoptions'
      >;
      const chain = ledger.adoptions ?? [];
      const valid =
        typeof ledger.run_id === 'string' &&
        typeof ledger.archon_run_id === 'string' &&
        typeof ledger.repo === 'string' &&
        chain.length > 0 &&
        chain.at(-1)?.to === ledger.archon_run_id &&
        chain.every(
          (adoption, index) =>
            !!adoption.from &&
            !!adoption.to &&
            (index === 0 || chain[index - 1]?.to === adoption.from)
        ) &&
        new Set(chain.flatMap(adoption => [adoption.from, adoption.to])).size ===
          chain.length + 1 &&
        realpathSync(ledger.repo) === realpathSync(source);
      if (!valid) return [];
      const matches = chain.filter(adoption => adoption.to === current.id);
      return matches.length === 1 ? [matches[0].from] : [];
    } catch {
      return [];
    }
  });
  return ledgers.length === 1 ? ledgers[0] : undefined;
}

// prettier-ignore
function checkoutOwnership(): { owned: boolean; error?: string } {
  try {
    const current = runEvidence(), source = plan().repo, cwd = realpathSync(process.cwd());
    const worktree = !!source && realpathSync(source) !== cwd &&
      realpathSync(git('rev-parse', '--git-dir').trim()) !== realpathSync(git('rev-parse', '--git-common-dir').trim());
    if (current.id !== process.env.WORKFLOW_ID || !worktree || !current.working_path || realpathSync(current.working_path) !== cwd)
      return { owned: false };
    if (ownsCheckout(current, cwd)) return { owned: true };
    const adoption = adoptedWorktreeSource(current, source);
    if (!adoption) return { owned: false };
    const prior = runEvidence(adoption);
    return { owned: prior.id === adoption && ownsCheckout(prior, cwd) };
  } catch (e) { return { owned: false, error: String(e) }; }
}
const staleDependencyRecordNote =
  'Dependency record is missing or stale, but this run does not own the checkout; automatic install skipped.';
// prettier-ignore
async function dependencyEnvironment(cwd: string, owned: boolean) {
  const result = owned ? await provisionEnvironment(cwd) :
    { environment: envPrecheck(cwd), provisioned: [] };
  if (owned) return { ...result, notes: [] };
  const failures = result.environment.failures.filter(f => f.reason !== 'dependency_record_stale');
  const ignored = failures.length !== result.environment.failures.length;
  return {
    ...result,
    environment: { ...result.environment, ok: failures.length === 0, failures },
    notes: ignored ? [staleDependencyRecordNote] : [],
  };
}
// prettier-ignore
async function environment(): Promise<void> {
  const log = join(artifacts, 'environment.log');
  const notes: string[] = [];
  const ownership = checkoutOwnership();
  if (ownership.error) notes.push(`worktree ownership unavailable: ${ownership.error}`);
  if (!ownership.owned) notes.push('Recovery skipped: current checkout is not proven to be created and owned by this run.');
  const prepared = await prepareEnvironment(process.cwd(), plan(), log, ownership.owned, env('STATIC_ACCEPTANCE') === '1');
  notes.push(...prepared.notes);
  const out = { ...prepared, notes, head: git('rev-parse', 'HEAD').trim() };
  writeFileSync(join(artifacts, 'environment.json'), JSON.stringify(out));
  emit(out);
  if (!out.ok) process.exit(1);
}
/** Recovery authorization belongs to the caller that established checkout ownership. */
// prettier-ignore
export async function prepareEnvironment(cwd: string, p: Parameters<typeof environmentChecks>[0], log: string, owned: boolean, checkAcceptance = false) {
  writeFileSync(log, '');
  const staticFailures = checkAcceptance ? staticAcceptanceFailures(cwd, p.packages) : [];
  const { environment: precheck, provisioned, notes } = staticFailures.length
    ? {
        environment: { ok: false, dependencies: 'unknown' as const, hooks: 'unknown' as const,
          failures: staticFailures.map(evidence => ({ failure_class: 'test_env' as const, evidence, recovery: [] })) },
        provisioned: [], notes: [],
      }
    : await dependencyEnvironment(cwd, owned);
  appendFileSync(log, `${JSON.stringify(precheck)}\n`);
  const failures: CheckFailure[] = precheck.failures.map(f => ({
    command: 'env-precheck', failure_class: f.failure_class, evidence: log,
  }));
  // prettier-ignore
  const failed = precheck.ok ? await run(environmentChecks(p), log, cwd, '', failures) : ['env-precheck'];
  return { ok: failed.length === 0, failed, failures, precheck, provisioned, notes, log };
}

const severities = (risk: string): string[] => {
  void risk;
  return ['blocker'];
};

/** 第 2 轮及以后的有效关闭：原 id、carry_over:true、status:closed 且附 evidence；同轮同 id 另有 open 条目则 open 胜出。 */
const closes = (r: Review, id: string): boolean =>
  r.findings.some(
    f => f.id === id && f.carry_over && f.status === 'closed' && f.evidence.trim() !== ''
  ) && !r.findings.some(f => f.id === id && f.status === 'open');

export interface Entry {
  id: string;
  severity: Finding['severity'];
  file: string;
  line: number;
  /** 首次出现的轮次（1 起）。 */
  round: number;
  evidence?: string;
  closed_round?: number;
  failure_class?: FailureClass;
  command?: string | null;
  repair_rounds?: number;
  debt_reason?: 'non_product' | 'repair_limit';
  /** 非阻塞期间仍可在重新分类为 product 后恢复阻塞。 */
  blocking_eligible?: true;
}
export interface Ledger {
  blocking: Entry[];
  debt: Entry[];
  closed: Entry[];
  review_rounds_used?: Record<string, number>;
}

/**
 * F-19/FC 累计台账，由评审与验证历史派生。全轮次仅 product 的 blocker 阻塞，其余记债。
 * 之后只有 closes() 成立的条目才关闭；缺失、改 id、carry_over:false 一律仍 open。不在台账里的 id 一律是新发现——
 * 自报 carry_over:true 也不扩大阻塞集合：只有 blocker 阻塞，其余记债；已在台账里的条目升为 blocker 时转为阻塞。
 */
export function ledgerOf(
  reviews: (Review | null)[],
  risk: string,
  options: {
    strict?: boolean;
    rechecks?: (Accept | null)[];
    initial?: Ledger;
    roundOffset?: number;
  } = {}
): Ledger {
  const sev = severities(risk);
  const open = new Map<string, Entry & { blocks: boolean; eligible: boolean }>();
  for (const entry of options.initial?.blocking ?? [])
    open.set(entry.id, { ...entry, blocks: true, eligible: true });
  for (const entry of options.initial?.debt ?? [])
    open.set(entry.id, {
      ...entry,
      blocks: false,
      eligible: entry.blocking_eligible === true,
    });
  const closed: Entry[] = [...(options.initial?.closed ?? [])];
  const roundOffset = options.roundOffset ?? 0;
  let base = open.size === 0 && closed.length === 0;
  reviews.forEach((r, i) => {
    for (const e of open.values()) if (e.blocks) e.repair_rounds = (e.repair_rounds ?? 0) + 1;
    const check = options.rechecks?.[i];
    // Commands are stable keys. Only validator or reviewer evidence may classify them.
    const checks: Finding[] = (check?.failed ?? []).map(command => {
      const reviewed = r?.findings.filter(f => f.command === command && f.status === 'open') ?? [];
      const classifications = reviewed.map(f =>
        failureClass(f.evidence.trim() ? f.failure_class : undefined)
      );
      const validated = check?.failures?.find(f => f.command === command);
      if (validated)
        classifications.push(
          failureClass(validated.evidence.trim() ? validated.failure_class : undefined)
        );
      return {
        id: `check:${sha(command).slice(0, 16)}`,
        severity: 'blocker',
        file: command,
        line: 0,
        status: 'open',
        carry_over: i > 0,
        command,
        // A non-product finding cannot hide a product or unclassified failure in the same command.
        failure_class: classifications.includes('unknown')
          ? 'unknown'
          : classifications.includes('product')
            ? 'product'
            : (classifications[0] ?? 'unknown'),
        evidence: validated?.evidence.length
          ? validated.evidence
          : reviewed.map(f => f.evidence).join('\n'),
      };
    });
    if (!r && !check) return;
    const current = r ?? { status: 'FAIL', findings: [], debt: [] };
    for (const [id, e] of open)
      if (
        closes(current, id) ||
        (e.command &&
          (check?.ok ||
            (check?.failed &&
              !check.failed.includes(e.command) &&
              check.workspace_clean !== false)))
      ) {
        open.delete(id);
        const { blocks: _, eligible: __, ...entry } = e;
        void _;
        void __;
        const ev = current.findings.find(f => f.id === id)?.evidence ?? '';
        closed.push({ ...entry, evidence: ev, closed_round: roundOffset + i + 1 });
      }
    for (const f of [...current.findings, ...checks]) {
      if (f.status !== 'open') continue;
      const known = open.get(f.id);
      const classification = failureClass(f.evidence.trim() ? f.failure_class : undefined);
      const nonProduct = ['test_env', 'fixture', 'baseline', 'test_data'].includes(classification);
      if (known) {
        known.eligible ||= f.severity === 'blocker';
        Object.assign(known, {
          failure_class: classification,
          evidence: f.evidence,
          blocks: !nonProduct && known.eligible,
          debt_reason: nonProduct ? 'non_product' : undefined,
        });
      } else
        open.set(f.id, {
          id: f.id,
          severity: f.severity,
          file: f.file,
          line: f.line,
          round: roundOffset + i + 1,
          evidence: f.evidence,
          failure_class: classification,
          command: f.command,
          repair_rounds: 0,
          ...(nonProduct ? { debt_reason: 'non_product' as const } : {}),
          blocks: !nonProduct && (base ? sev.includes(f.severity) : f.severity === 'blocker'),
          eligible: base ? sev.includes(f.severity) : f.severity === 'blocker',
        });
    }
    if (r) base = false;
  });
  const strip = (b: boolean): Entry[] =>
    [...open.values()]
      .filter(e => e.blocks === b)
      .map(({ blocks: _, eligible, blocking_eligible: __, ...e }) => {
        void _;
        void __;
        return !b && eligible ? { ...e, blocking_eligible: true } : e;
      });
  return {
    blocking: strip(true),
    debt: strip(false),
    closed,
    ...(options.initial?.review_rounds_used
      ? { review_rounds_used: options.initial.review_rounds_used }
      : {}),
  };
}

/** 评审债 = 末份评审员 debt[] ∪ 台账里 open 且不阻塞的条目（派生项始终并入，不信任评审员只登记部分）。 */
const debtOf = (reviews: (Review | null)[], l: Ledger): string[] => [
  ...new Set([
    ...(reviews.filter(r => r !== null).at(-1)?.debt ?? []),
    ...l.debt.map(
      e =>
        `${e.id} ${e.severity} ${e.file}:${String(e.line)}` +
        (e.debt_reason
          ? ` [${e.failure_class ?? 'product'} ${e.debt_reason}] ${e.evidence ?? ''}`
          : '')
    ),
  ]),
];

const maxRounds = (): number => reviewRoundLimit(policy());
type Verdict = 'pass' | 'fix' | 'escalate';
type DecisionCandidate = Pick<DeliveryDecision, 'kind' | 'reason'>;
interface DecisionFacts {
  candidate: DecisionCandidate;
  verified: boolean;
  unchanged: boolean;
}
const CONVERGENCE_REASONS = new Set([
  'acceptance_failed',
  'review_failed',
  'review_inconsistent',
  'no_change',
]);
const DECISION_RULES: {
  when: (facts: DecisionFacts) => boolean;
  decide: (facts: DecisionFacts) => DecisionCandidate;
}[] = [
  {
    when: facts => facts.verified && CONVERGENCE_REASONS.has(facts.candidate.reason ?? ''),
    decide: () => ({ kind: 'advance', reason: null }),
  },
  {
    when: facts =>
      facts.unchanged &&
      ['repair', 'block'].includes(facts.candidate.kind) &&
      CONVERGENCE_REASONS.has(facts.candidate.reason ?? ''),
    decide: () => ({ kind: 'block', reason: 'no_change' }),
  },
  { when: () => true, decide: facts => facts.candidate },
];

/** Ordered convergence policy: verified delivery wins; unchanged real failures stop repair. */
function convergenceDecision(facts: DecisionFacts): DecisionCandidate {
  const rule = DECISION_RULES.find(candidate => candidate.when(facts));
  return rule ? rule.decide(facts) : facts.candidate;
}

function rotatingFailures(rechecks: (Accept | null)[], reviews: (Review | null)[]): boolean {
  const recent = rechecks.slice(-3);
  if (
    recent.length !== 3 ||
    recent.some(c => !c?.head || !c.contract_hash) ||
    new Set(recent.map(c => c?.head)).size !== 1 ||
    new Set(recent.map(c => c?.contract_hash)).size !== 1
  )
    return false;
  const identities = recent.map(c => {
    const ids = new Set<string>();
    c?.failed?.forEach(command => ids.add(`command:${command}`));
    c?.failures?.forEach(failure => {
      failure.failed_tests?.forEach(id => ids.add(`test:${id}`));
      if (!failure.failed_tests?.length && failure.failure_digest)
        ids.add(`digest:${failure.failure_digest}`);
    });
    c?.command_results?.forEach(result =>
      result.structured?.failures.forEach(failure => ids.add(`test:${failure.id}`))
    );
    return JSON.stringify([...ids].sort());
  });
  if (identities.some(identity => identity === '[]') || new Set(identities).size !== 3)
    return false;
  const productIds = reviews
    .slice(-3)
    .map(
      review =>
        new Set(
          review?.findings
            .filter(f => f.status === 'open' && f.failure_class === 'product')
            .map(f => f.id) ?? []
        )
    );
  return ![...productIds[0]].some(id => productIds[1].has(id) && productIds[2].has(id));
}

/** reviews[i]/rechecks[i] 对应第 i+1 轮；权限拒绝优先，未完成自报只阻断已证实的空交付。 */
export function deliveryDecision(input: {
  approved?: { check?: Accept; decision?: DeliveryDecision };
  selfReport?: string;
  selfReportPath?: string;
  reviews?: (Review | null)[];
  permissions?: string[];
  reviewRequired?: boolean;
  rechecks: (Accept | null)[];
  risk?: string;
  expired?: boolean;
  qualifiedReview?: boolean;
  strict?: boolean;
  packages?: RequirementContract[];
  reviewRounds: number | null;
  initialLedger?: Ledger;
  reviewRoundOffset?: number;
}) {
  let coder: Coder | undefined;
  try {
    coder = JSON.parse(input.selfReport ?? '') as Coder;
  } catch {
    /* Self-report is diagnostic only. */
  }
  const report = classifyCoderReport(coder);
  const scopeBlock = isScopeBlockReport(coder);
  const adjudication =
    coder?.status !== 'done' &&
    coder?.error_class === 'plan_invalid' &&
    !scopeBlock &&
    report.reason === 'coder_needs';
  const audit = {
    ...(coder && (report.reason || report.errorClassIgnored)
      ? { self_report_conflict: true as const }
      : {}),
    ...(coder?.status === 'partial' ? { coder_partial: true as const } : {}),
    ...(report.errorClassIgnored && !adjudication ? { error_class_ignored: true as const } : {}),
  };
  const reviews = input.reviews ?? [];
  const rounds = reviews.length;
  const check = input.rechecks.at(-1);
  const packages = input.packages ?? check?.requirement_contract;
  let offset = 0;
  const items: Completion['items'] = [];
  const matching = JSON.stringify(packages) === JSON.stringify(check?.requirement_contract);
  for (const p of packages ?? []) {
    for (const r of p.requirements ?? []) {
      const results = r.verified_by.map(i => {
        const result = check?.command_results?.[offset + i];
        return matching &&
          result?.evidence.trim() &&
          JSON.stringify(result.check) === JSON.stringify(p.accept[i])
          ? result
          : undefined;
      });
      items.push({
        package: p.id,
        id: r.id,
        text: r.text,
        status: results.some(c => c?.pass === false)
          ? 'unmet'
          : results.length && results.every(c => c?.pass === true)
            ? 'verified'
            : 'unknown',
        evidence: results.flatMap(c => (c ? [c.evidence] : [])),
      });
    }
    offset += p.accept.length;
  }
  const completion: Completion = {
    items,
    status: !items.length
      ? 'legacy'
      : items.some(r => r.status === 'unmet')
        ? 'unmet'
        : items.some(r => r.status === 'unknown') || packages?.some(p => !p.requirements)
          ? 'unknown'
          : 'verified',
  };
  const ledger = ledgerOf(reviews.length ? reviews : [null], input.risk ?? 'G1', {
    strict: input.strict,
    rechecks: input.rechecks,
    initial: input.initialLedger,
    roundOffset: input.reviewRoundOffset,
  });
  if (ledger.blocking.length && completion.status === 'verified') completion.status = 'unmet';
  const evidence = [
    ...new Set([
      ...(input.permissions ?? []),
      ...input.rechecks.flatMap(c => [
        ...(c?.decision?.evidence ?? []),
        ...(c?.log ? [c.log] : []),
      ]),
      ...[...ledger.blocking, ...ledger.debt].flatMap(e => (e.evidence ? [e.evidence] : [])),
    ]),
  ];
  // Compare causal inputs, not round-specific log paths or diagnostic self-reports.
  // prettier-ignore
  const signature = (i: number) => { const c = input.rechecks.at(i); return JSON.stringify([c?.head, c?.diff_hash, c?.contract_hash, c?.ok, c?.workspace_clean, c?.failed, c?.failures, c?.decision?.evidence, reviews.at(i)]); };
  const repeated = !!check?.head && input.rechecks.length > 1 && signature(-1) === signature(-2);
  const unchanged = !!check && (check.same || repeated);
  const accepted = !!(
    completion.status !== 'unmet' &&
    check?.workspace_clean !== false &&
    ((check?.ok ?? false) ||
      ((check?.failed?.length ?? 0) > 0 &&
        check?.failed?.every(command =>
          ledger.debt.some(e => e.command === command && e.debt_reason === 'non_product')
        )))
  );
  const prior = reviews
    .map((review, i) => (review ? i : -1))
    .filter(i => i >= 0)
    .at(-1);
  const priorCheck = prior === undefined ? undefined : input.rechecks[prior];
  const priorReview = prior === undefined ? undefined : reviews[prior];
  const reusable =
    input.qualifiedReview === true &&
    reviews.at(-1) === null &&
    check?.ok === true &&
    check.decision?.kind === 'advance' &&
    ledger.blocking.length === 0 &&
    ledger.debt.length === 0 &&
    priorReview?.status === 'PASS' &&
    priorReview.debt.length === 0 &&
    !!check.head &&
    priorCheck?.head === check.head &&
    !!check.diff_hash &&
    priorCheck.diff_hash === check.diff_hash &&
    !!check.contract_hash &&
    priorCheck.contract_hash === check.contract_hash &&
    priorCheck.risk === check.risk &&
    check.risk === input.risk;
  const reviewSatisfied =
    !input.reviews ||
    reviews.at(-1)?.status === 'PASS' ||
    reusable ||
    input.reviewRequired === false;
  const verified =
    reusable ||
    (accepted &&
      completion.status === 'verified' &&
      ledger.blocking.length === 0 &&
      ledger.debt.length === 0 &&
      reviewSatisfied);
  const out = (kind: DeliveryDecision['kind'], reason: string | null, debt: string[] = []) => {
    const selected = convergenceDecision({ candidate: { kind, reason }, verified, unchanged });
    if (selected.reason === 'no_change')
      evidence.push('repair input unchanged: same diff or identical adjacent head and evidence');
    return {
      decision: {
        kind: selected.kind === 'advance' && debt.length ? 'debt' : selected.kind,
        reason: selected.reason,
        evidence,
        debt,
        requirements: completion,
      },
      rounds,
      ledger,
      audit,
    };
  };
  if (input.permissions?.length || check?.decision?.reason === 'coder_redline')
    return out('block', 'coder_redline');
  if (!check) return out('block', 'engine_suspect');
  if (check.decision?.reason === 'coder_needs' || adjudication) {
    if (input.selfReportPath) evidence.push(input.selfReportPath);
    const result = out('block', 'coder_needs');
    Object.assign(result.decision, {
      blockers: coder?.blockers ?? check.decision?.blockers ?? [],
      needs: coder?.needs ?? check.decision?.needs ?? [],
    });
    return result;
  }
  if (check.no_changes === true && coder && coder.status !== 'done' && !scopeBlock) {
    const result = out('block', report.reason);
    Object.assign(result.decision, { blockers: coder.blockers ?? [], needs: coder.needs ?? [] });
    return result;
  }
  if (check.decision?.reason === 'coder_partial') {
    const result = out('block', 'coder_partial');
    Object.assign(result.decision, check.decision);
    return result;
  }
  if (items.some(r => r.status === 'unknown')) return out('block', 'acceptance_failed');
  if (check.adjudication) return out('block', 'acceptance_adjudication');
  if (
    !check.ok &&
    Array.isArray(coder?.needs) &&
    coder.needs.some(n => typeof n === 'object' && 'cap' in n && n.cap === 'environment')
  ) {
    if (input.selfReportPath) evidence.push(input.selfReportPath);
    return out('block', 'environment');
  }
  if (rotatingFailures(input.rechecks, reviews)) {
    evidence.push('structured failures rotated across three checks at the same head and contract');
    return out('block', 'environment');
  }
  if (ledger.blocking.some(e => e.failure_class === 'unknown')) {
    evidence.push('diagnosis required: supply structured failure_class and evidence');
    return out('block', 'acceptance_failed');
  }
  const unknown = check.failures?.some(
    f =>
      !f.adjudicated &&
      (f.failure_class === 'test_env' ||
        (f.failure_class === 'baseline' &&
          (check.base_pass === null || check.baseline === 'incomparable')))
  );
  if (unknown) return out('block', 'environment');
  const approved = input.approved?.check;
  if (
    input.approved &&
    !check.ok &&
    (input.strict ||
      input.risk === 'G2' ||
      input.approved.decision?.kind !== 'debt' ||
      !approved ||
      !check.contract_hash ||
      check.contract_hash !== approved.contract_hash ||
      !check.diff_hash ||
      check.diff_hash !== approved.diff_hash ||
      !approved.failed?.every(command =>
        approved.failures?.some(
          f =>
            f.command === command &&
            f.evidence.trim() &&
            ['baseline', 'fixture', 'test_data', 'test_env'].includes(f.failure_class)
        )
      ) ||
      check.failed?.some(command => !approved.failed?.includes(command)))
  )
    return out('block', 'acceptance_failed');
  if (!input.reviews) {
    const debt = debtOf(reviews, ledger);
    return accepted ? out('advance', null, debt) : out('repair', 'acceptance_failed', debt);
  }
  if (input.expired) return out('block', 'deadline');
  // 同一份评审里 id 重复（含同 id 既 closed 又 open）：账本无法唯一解释，不放行也不降为债务
  if (reviews.some(r => r && new Set(r.findings.map(f => f.id)).size !== r.findings.length))
    return out('block', 'invalid_review');
  const stuck = reviews.length >= 3 ? ledger.blocking.filter(e => (e.repair_rounds ?? 0) >= 2) : [];
  if (stuck.length) {
    const first = reviews.length - 3;
    for (const entry of stuck)
      for (let i = first; i < reviews.length; i++) {
        const finding = reviews[i]?.findings.find(f => f.id === entry.id && f.status === 'open');
        evidence.push(
          `${entry.id} r${String((input.reviewRoundOffset ?? 0) + i + 1)}: ${finding?.evidence ?? 'omitted; remains open'}`
        );
      }
    return out('block', 'finding_stuck', debtOf(reviews, ledger));
  }
  if (accepted && input.reviewRequired === false && reviews.every(r => r === null))
    return out('advance', 'review_not_required', debtOf(reviews, ledger));
  const debt = debtOf(reviews, ledger);
  const last = reviews.at(-1);
  // Non-blocking findings remain debt even when the reviewer labels the review FAIL.
  const debtOnly =
    ledger.blocking.length === 0 &&
    ledger.debt.length > 0 &&
    (last?.status === 'PASS' || (last?.status === 'FAIL' && last.findings.length > 0));
  if (accepted && debtOnly) return out('advance', null, debt);
  let reason: string;
  if (!last) {
    if (accepted && unchanged) return out('block', 'review_failed', debt);
    if (accepted) throw new Error('gate: no review');
    reason = check.reason ?? 'acceptance_failed';
  } else {
    const ok = accepted;
    if (last.status === 'PASS' && ledger.blocking.length === 0 && ok)
      return out('advance', null, debt);
    reason = !ok
      ? 'acceptance_failed'
      : { PASS: 'review_inconsistent', FAIL: 'review_failed', INCOMPLETE: 'review_incomplete' }[
          last.status
        ];
  }
  if (input.reviewRounds !== null && rounds >= input.reviewRounds)
    return out('block', `${reason}+review_limit`, debt);
  return out(last?.status === 'INCOMPLETE' ? 'block' : 'repair', reason, debt);
}

export function decide(input: Parameters<typeof deliveryDecision>[0]) {
  const { decision, ...rest } = deliveryDecision(input);
  return {
    ...rest,
    decision,
    verdict: (decision.kind === 'block'
      ? 'escalate'
      : decision.kind === 'repair'
        ? 'fix'
        : 'pass') as Verdict,
    reason: decision.reason,
    debt: decision.debt,
  };
}

const expired = (): boolean => {
  const deadline = plan().deadline;
  return deadline !== undefined && Date.now() > Date.parse(deadline);
};

interface Binding {
  provider?: string;
  model?: { requested?: string; resolved?: { source: string; value?: string; reason?: string } };
}
interface RunEvent {
  event_type: string;
  step_name?: string;
  data?: {
    attemptId?: string;
    duration_ms?: number;
    attempt?: { id?: string };
    timing?: { durationMs?: number };
    structured_output?: { attempt?: string };
    node_output?: string;
    invocation?: { loopPath?: { iteration: number }[] };
    event?: import('@archon/provider-contract').ProviderEvent;
    hook_event?: string;
    exit_code?: number;
    binding?: Binding;
    spend?: {
      tokens?: { source: string; value?: { input: number; output: number; cacheRead?: number } };
    };
  };
}
const localStep = (name?: string | null) => name?.split('.').at(-1) ?? '';
const CODER_NODE = /^(code|repair|fix|resolve)-/;
/** Terminal node metadata and provider events are the only evidence used here. */
export function falseHandbackEvidence(events: RunEvent[], raw: string): string | undefined {
  let coder: Coder | null;
  try {
    coder = JSON.parse(raw) as Coder | null;
  } catch {
    return undefined;
  }
  if (!coder || classifyCoderReport(coder).reason === null || isScopeBlockReport(coder))
    return undefined;
  const terminals = events
    .map((event, index) => ({ event, index }))
    .filter(
      ({ event }) =>
        event.event_type === 'node_completed' && CODER_NODE.test(localStep(event.step_name))
    );
  const terminal = terminals.at(-1);
  if (!terminal) return undefined;
  const node = terminal.event.step_name ?? '';
  const attempt = terminal.event.data?.attempt?.id;
  const duration = terminal.event.data?.timing?.durationMs ?? terminal.event.data?.duration_ms;
  if (!attempt || typeof duration !== 'number' || duration >= 120_000) return undefined;
  const toolCalls = events.filter(
    event =>
      event.event_type === 'provider_event' &&
      event.step_name === node &&
      event.data?.attemptId === attempt &&
      (event.data.event?.type === 'tool_call' || event.data.event?.type === 'subtask')
  );
  return toolCalls.length === 0 ? `events:${node}:${String(terminal.index)}` : undefined;
}
/** Counter changes clear their scope; an unchanged always_run counter preserves denials. */
export function permissionEvidence(
  events: RunEvent[],
  pkgs: string[],
  m: string,
  reviewRounds: number
): string[] {
  const nodes = new Map<string, string>();
  for (const id of pkgs)
    for (const node of [`code-${id}`, `repair-${id}`]) nodes.set(node, `package-attempt-${id}`);
  const scope = `attempt-${m}`;
  for (let r = 1; r <= reviewRounds; r++) nodes.set(`fix-${m}-r${String(r)}`, scope);
  nodes.set(`fix-${m}`, scope);
  nodes.set(`fix-resync-${m}`, scope);
  const attempts = new Map<string, string>(),
    counters = new Map<string, string>(),
    denied = new Map<string, string>();
  events.forEach((e, i) => {
    const node = localStep(e.step_name);
    const count =
      e.event_type === 'node_completed' ? e.data?.structured_output?.attempt : undefined;
    if (typeof count === 'string' && counters.get(node) !== count) {
      for (const [member, owner] of nodes)
        if (node === owner || node === scope) denied.delete(member);
      counters.set(node, count);
    }
    if (!nodes.has(node)) return;
    const attempt = e.event_type === 'provider_event' ? e.data?.attemptId : undefined;
    if (e.event_type === 'node_started' || (attempt && attempts.get(node) !== attempt))
      denied.delete(node);
    if (attempt) attempts.set(node, attempt);
    const hook = e.event_type === 'provider_event' ? e.data?.event : undefined;
    // Only the boundary's machine category is redline evidence. Generic SDK denials
    // and legacy exit codes remain in the event ledger as diagnostics.
    const categories = [
      'destruction',
      'shared_history',
      'external',
      'privacy',
      'authorization',
      'delegation',
    ];
    if (
      hook?.type === 'warning' &&
      hook.permissionDenied === true &&
      categories.some(category => hook.code === `superagent.permission.${category}`)
    )
      denied.set(node, `events:${node}:${String(i)}`);
  });
  return [...denied.values()];
}
export interface AuthorRun {
  id: string;
  codebase_id?: string | null;
  adopted_from_run_id?: string | null;
  output_root?: string | null;
  events: RunEvent[];
  working_path?: string | null;
  metadata?: { owned_worktree?: OwnedWorktree };
}
let evidence: AuthorRun | undefined;
/**
 * 执行层台账（Archon 事件里的 spend/binding）。INPUTS_ARCHON 为空（fake 生成）时调用方不查：身份记 fake、
 * 预算不检查。输出前可能有日志行，取最后一个能整体解析的顶层 `{` 起点。
 */
function runEvidence(id = process.env.WORKFLOW_ID): AuthorRun {
  if (evidence && id === process.env.WORKFLOW_ID) return evidence;
  if (!id) throw new Error('sa-check: WORKFLOW_ID unset');
  if (env('EVENTS_FILE') && id === process.env.WORKFLOW_ID) {
    const saved = JSON.parse(readFileSync(env('EVENTS_FILE'), 'utf8')) as AuthorRun;
    if (saved.id !== id || !Array.isArray(saved.events))
      throw new Error('sa-check: invalid authoritative events');
    return (evidence = saved);
  }
  const command = [env('ARCHON'), 'workflow', 'get', id, '--verbose', '--events', '--json'];
  let p = auxiliary(command, CHECK_EVENT_QUERY_TIMEOUT_MS);
  const attempts = [p];
  if (p.exitCode === 124) {
    process.stderr.write(p.stderr);
    p = auxiliary(command, CHECK_EVENT_QUERY_TIMEOUT_MS);
    attempts.push(p);
  }
  if (p.exitCode !== 0 || p.signalCode)
    throw new Error(
      `archon workflow get ${id}: ${attempts
        .map(
          (attempt, index) =>
            `attempt ${String(index + 1)}: ${attempt.stderr.toString().slice(-300)}`
        )
        .join('\n')}${p.signalCode ? ` (signal ${p.signalCode})` : ''}`
    );
  const lines = p.stdout.toString().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const saved = JSON.parse(lines.slice(i).join('\n')) as AuthorRun;
      if (!Array.isArray(saved.events)) throw new Error('invalid events');
      if (id === process.env.WORKFLOW_ID) evidence = saved;
      return saved;
    } catch {
      // 该行只是日志里的 `{`，继续向前找真正的 JSON 起点
    }
  }
  throw new Error(`archon workflow get ${id}: no JSON in output`);
}
const runEvents = (): RunEvent[] => runEvidence().events;

/** A persisted completion belongs to one invocation, never to every round of the same fix. */
export function persistedFix(node: string, iteration: number): unknown {
  if (!env('ARCHON')) return null;
  const events = runEvents();
  const milestone = /^review-loop-(.+)\./.exec(node)?.[1];
  const latestAttempt = milestone
    ? events.reduce(
        (index, event, current) =>
          event.step_name === `attempt-${milestone}` && event.event_type === 'node_completed'
            ? current
            : index,
        -1
      )
    : -1;
  const terminal = events
    .slice(latestAttempt + 1)
    .reverse()
    .find(
      e =>
        e.step_name === node &&
        e.data?.invocation?.loopPath?.at(-1)?.iteration === iteration &&
        ['node_started', 'node_completed', 'node_failed'].includes(e.event_type)
    );
  if (!terminal) return null;
  if (terminal.event_type !== 'node_completed') return null;
  const output: unknown =
    terminal.data?.structured_output ?? JSON.parse(terminal.data?.node_output ?? '');
  if (!output || typeof output !== 'object' || !('status' in output) || !output.status)
    throw new Error('fix: missing durable coder output');
  return output;
}

const AI_NODE = /^(?:code-|repair-|fix-|resolve-(?!context-)|review-(?!loop-|context-))/;

/**
 * F-16：下一次模型调用前的预算检查。launch = AI 节点每次启动（含失败与重试）；token 按“除缓存读外”的
 * 已知用量（input − cacheRead + output，cacheRead 未报按 0 记，取上界）。缺回执的调用不当 0：
 * 每个按本 run 已知单次最大值（无已知时按 budget_floor.S）预留。超限返回稳定 reason。
 */
export function budgetUsage(
  events: RunEvent[],
  floor: number,
  attempts: PolicyAttempt[] = [],
  accounting: 'reserved' | 'reported' = 'reserved'
): { launches: number; weighted_tokens: number; reserve: number } {
  const owned = new Set(attempts.map(a => localStep(a.node)));
  const ev = events.filter(
    e => AI_NODE.test(localStep(e.step_name)) && !owned.has(localStep(e.step_name))
  );
  const used = ev
    .filter(e => e.event_type === 'node_completed' || e.event_type === 'node_failed')
    .map(e => e.data?.spend?.tokens)
    .map(t =>
      t?.source === 'provider' && t.value
        ? t.value.input - (t.value.cacheRead ?? 0) + t.value.output
        : null
    )
    .concat(
      attempts.map(a =>
        a.tokens ? a.tokens.input - (a.tokens.cacheRead ?? 0) + a.tokens.output : null
      )
    );
  const known = used.filter((n): n is number => n !== null);
  const reserve = Math.max(0, ...known) || floor;
  const starts = ev.filter(e => e.event_type === 'node_started').length;
  const balance = new Map<string, number>();
  for (const e of ev) {
    const delta =
      e.event_type === 'node_started'
        ? 1
        : e.event_type === 'node_completed' || e.event_type === 'node_failed'
          ? -1
          : 0;
    const node = e.step_name ?? '';
    balance.set(node, (balance.get(node) ?? 0) + delta);
  }
  const missing = [...balance.values()].reduce((sum, count) => sum + Math.max(0, count), 0);
  // Titles show reported spend; admission always includes reservations for missing receipts.
  const total =
    known.reduce((a, n) => a + n, 0) +
    (accounting === 'reserved' ? (used.length - known.length + missing) * reserve : 0);
  return {
    launches: starts + attempts.length,
    weighted_tokens: total,
    reserve,
  };
}
/** A leading dot cannot be a schema-valid milestone; legacy milestone paths stay intact. */
export const attemptPath = (dir: string, scope: string): string =>
  join(dir, 'attempts', ...(scope.startsWith('pkg/') ? ['.packages', scope.slice(4)] : [scope]));
export const netLineInputsPath = (counter: string): string => `${counter}.net-lines.json`;

/** Absent counters mean zero; malformed or unreadable counters must never become retry state. */
export function readAttempt(path: string): number {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 0)
    throw new Error(`invalid attempt counter: ${path}`);
  return n;
}
function budget(nextLaunch = true): string | null {
  if (!env('ARCHON')) return null;
  const b = plan().budget;
  const u = budgetUsage(runEvents(), policy().budget_floor.S, readPolicyAttempts(artifacts));
  const reason = budgetReason(b, u, nextLaunch);
  if (reason) {
    console.warn(
      JSON.stringify({ code: 'superagent.budget_observed', reason, used: u, limits: b })
    );
  }
  return reason;
}

interface Ident {
  model: string | null;
  strength: 'provider' | 'pinned' | 'unknown' | 'fake';
}
/**
 * 执行层记录的实际模型。provider 回执最强；Codex 不回报实际模型（resolved: unsupported），以钉死的请求模型
 * 记为 pinned（较弱证据，gate 输出里可见）；其余为 unknown。
 */
export const identityOf = (b: Binding | undefined): Ident => {
  const m = b?.model;
  if (m?.resolved?.source === 'provider' && m.resolved.value)
    return { model: m.resolved.value, strength: 'provider' };
  if (m?.resolved?.reason === 'unsupported' && m.requested)
    return { model: m.requested, strength: 'pinned' };
  return { model: null, strength: 'unknown' };
};

/** Author reservations survive interruption; reviewers still require a completed attempt. */
export function attemptIdentity(
  attempts: PolicyAttempt[],
  node: string,
  binding?: Binding,
  author = false
): Ident {
  const attempt = attempts.filter(a => a.node === node).at(-1);
  if (!attempt) return identityOf(binding);
  if (attempt.status !== 'completed' && !author) return { model: null, strength: 'unknown' };
  if (attempt.resolved) return { model: attempt.resolved, strength: 'provider' };
  // agy 仅在收到 provider 回执时才有实际模型，派发时已钉住作者候选。
  return (attempt.provider === 'agy' && author) ||
    (attempt.provider === 'codex' &&
      (attempt.status === 'completed' || attempt.rerouted_models !== undefined))
    ? { model: attempt.model, strength: 'pinned' }
    : { model: null, strength: 'unknown' };
}

/** Read each generation's own receipts; ancestry grants no access to its candidate or contract. */
export function readAuthorEvidence(
  run: AuthorRun,
  attempts: PolicyAttempt[],
  pkgs: string[],
  milestone: string | string[],
  _reviewRounds: number,
  load: (id: string) => AuthorRun,
  includeResync = false
): Ident[] {
  const authors: Ident[] = [],
    seen = new Set<string>(),
    covered = new Set<string>(),
    repo = run.codebase_id;
  const unknown: Ident = { model: null, strength: 'unknown' };
  const authored = (node: string): string => node.split('.').at(-1) ?? node;
  const owns = (node: string) => {
    const name = authored(node);
    return (
      pkgs.some(p => name === `code-${p}` || name === `repair-${p}`) ||
      [milestone].flat().some(m => {
        if (name === `fix-${m}` || (includeResync && name === `fix-resync-${m}`)) return true;
        const prefix =
            includeResync && name.startsWith('fix-resync-') ? `fix-resync-${m}-r` : `fix-${m}-r`,
          round = name.startsWith(prefix) ? name.slice(prefix.length) : '';
        return (
          round.length > 0 &&
          !round.startsWith('0') &&
          Array.from(round).every(c => c >= '0' && c <= '9')
        );
      })
    );
  };
  for (;;) {
    if (seen.has(run.id) || !Array.isArray(run.events)) return [...authors, unknown];
    seen.add(run.id);
    const receipts = attempts.filter(a => owns(a.node));
    authors.push(
      ...receipts
        .filter(a => !a.failed_before_tools || a.resolved)
        .flatMap(a =>
          a.provider === 'codex' && a.rerouted_models !== undefined
            ? [...new Set([a.resolved ?? a.model, a.model, ...a.rerouted_models])].map(model => ({
                model,
                strength: 'pinned' as const,
              }))
            : [attemptIdentity([a], a.node, undefined, true)]
        )
    );
    const nodes = new Set(
      run.events
        .filter(
          e =>
            owns(e.step_name ?? '') &&
            ['node_started', 'node_completed', 'node_failed'].includes(e.event_type)
        )
        .map(e => e.step_name ?? '')
    );
    // R1-2: evidence for one package cannot stand in for another carried package.
    for (const p of pkgs)
      if (
        [...receipts.map(a => a.node), ...nodes].some(
          n => authored(n) === `code-${p}` || authored(n) === `repair-${p}`
        )
      )
        covered.add(p);
    for (const node of nodes) {
      if (receipts.some(a => authored(a.node) === authored(node))) continue;
      const history = run.events.filter(
        e =>
          e.step_name === node &&
          ['node_started', 'node_completed', 'node_failed'].includes(e.event_type)
      );
      for (const e of history.filter(e => e.event_type !== 'node_started'))
        authors.push(attemptIdentity([], node, e.data?.binding));
      const interrupted = history.at(-1);
      if (interrupted?.event_type === 'node_started')
        authors.push(attemptIdentity([], node, interrupted.data?.binding));
    }
    const prior = run.adopted_from_run_id;
    if (!prior) return pkgs.every(p => covered.has(p)) ? authors : [...authors, unknown];
    try {
      run = load(prior);
      if (run.id !== prior || !repo || run.codebase_id !== repo || !run.output_root)
        return [...authors, unknown];
      attempts = readPolicyAttempts(join(run.output_root, 'artifacts', 'runs', run.id));
    } catch {
      return [...authors, unknown];
    }
  }
}

/** F-14：不合格的原因；null = 合格独立评审（双方身份已知、实际模型不同）。 */
export function independence(authors: Ident[], reviewer: Ident): string | null {
  if (reviewer.strength === 'unknown') return 'reviewer_unknown';
  if (!authors.length || authors.some(a => a.strength === 'unknown')) return 'author_unknown';
  if (authors.some(a => a.model === reviewer.model)) return 'same_model';
  return null;
}

interface RecoverySource {
  path: string;
  sha256: string;
}
interface RecoveryActor {
  job_id: string;
  job: RecoverySource;
  native: RecoverySource;
}
/** Present owner admission of the complete legacy roster, not historical launch evidence. */
export interface RecoveryAuthorCoverage {
  run_id: string;
  engine_run_id: string;
  base: string;
  candidate: string;
  rounds: { logical_round: number; freeze: RecoverySource; job_ids: string[] }[];
}
export interface RecoveryEvidence {
  run_id: string;
  engine_run_id: string;
  base: string;
  candidate: string;
  packages: string[];
  admission: { kind: 'owner_legacy_snapshot'; reason: string };
  plan: RecoverySource;
  policy: RecoverySource;
  contracts: RecoverySource;
  exception: RecoverySource;
  author_coverage: RecoverySource;
  rounds: {
    logical_round: number;
    descriptor_round: number;
    freeze: RecoverySource;
    source: RecoverySource;
    review: Review;
    reviewer: RecoveryActor;
    provider_result: RecoverySource & { json_offset: number | null; json_length: number | null };
    authors: RecoveryActor[];
    coverage: { base: string; head: string; files: string[] };
  }[];
}
export const recoveryHash = (path: string): string =>
  createHash('sha256').update(readFileSync(path)).digest('hex');
/** Owner interpretation is a present admission, not a claim of historical input immutability. */
export function validateRecovery(
  e: RecoveryEvidence,
  p: Plan,
  cwd: string,
  runId: string,
  engineId: string,
  load: (id: string) => AuthorRun,
  jobs = join(process.env.SUPERAGENT_HOME ?? '', 'jobs')
) {
  const require: (ok: unknown, why: string) => asserts ok = (ok, why) => {
    if (!ok) throw new Error(`recovery: ${why}`);
  };
  const bytes = (s: RecoverySource): string => {
    const text = readFileSync(s.path, 'utf8');
    require(sha(text) === s.sha256, 'source drift');
    return text;
  };
  const source = (s: RecoverySource): unknown => JSON.parse(bytes(s));
  const command = (...args: string[]): string => {
    const r = Bun.spawnSync(['git', ...args], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: CHECK_AUX_TIMEOUT_MS,
    });
    require(r.exitCode === 0, 'git evidence unavailable');
    return r.stdout.toString().trim();
  };
  const admission = e.admission as { kind: string; reason: string } | undefined;
  require(admission?.kind === 'owner_legacy_snapshot' &&
    admission.reason.trim(), 'owner admission required');
  require(e.run_id === runId && e.engine_run_id === engineId, 'run binding');
  require(/^[a-f0-9]{40}$/.test(e.base) && /^[a-f0-9]{40}$/.test(e.candidate), 'invalid refs');
  require(command('rev-parse', 'HEAD') === e.candidate &&
    !command('status', '--porcelain'), 'candidate drift');
  require(command('rev-parse', p.base_ref) === e.base &&
    command('merge-base', e.base, e.candidate) === e.base, 'base drift');
  require(JSON.stringify(source(e.plan)) === JSON.stringify(p), 'plan drift');
  const reviewRounds = reviewRoundLimit(source(e.policy) as ReviewEffortPolicy);
  source(e.contracts);
  require(JSON.stringify([...e.packages].sort()) ===
    JSON.stringify(p.packages.map(k => k.id).sort()), 'package coverage');
  const limit = e.rounds.at(-1)?.descriptor_round;
  require(typeof limit === 'number' &&
    Number.isInteger(limit) &&
    limit > 0 &&
    limit <= reviewRounds &&
    e.rounds.length === limit + 1, 'complete rounds through recorded limit + 1 required');
  require(e.author_coverage, 'support author coverage required');
  const roster = source(e.author_coverage) as Omit<RecoveryAuthorCoverage, 'rounds'> & {
    rounds?: RecoveryAuthorCoverage['rounds'];
  };
  require(roster.run_id === runId &&
    roster.engine_run_id === engineId &&
    roster.base === e.base &&
    roster.candidate === e.candidate &&
    roster.rounds?.length === e.rounds.length, 'support author coverage binding');
  const exception = source(e.exception) as {
    logical_review_round: number;
    cli_descriptor_round: number;
    user_exception?: { reply?: string; scope?: string };
  };
  require(e.exception.path === e.rounds[limit].freeze.path &&
    e.exception.sha256 === e.rounds[limit].freeze.sha256 &&
    exception.logical_review_round === limit + 1 &&
    exception.cli_descriptor_round === limit &&
    exception.user_exception?.reply?.trim() &&
    exception.user_exception.scope?.trim(), 'round beyond recorded limit exception');
  const original = load(engineId);
  require(original.id === engineId && original.output_root, 'original engine binding');
  const milestones = p.packages.map(k => k.milestone ?? 'm1');
  require(new Set(milestones).size === 1, 'single milestone required');
  const authors = readAuthorEvidence(
    original,
    readPolicyAttempts(join(original.output_root, 'artifacts', 'runs', engineId)),
    e.packages,
    milestones,
    reviewRounds,
    load
  );
  const permissions = [
    ...new Set(
      milestones.flatMap(m => permissionEvidence(original.events, e.packages, m, reviewRounds))
    ),
  ];
  const actor = (a: RecoveryActor, role: 'general' | 'strategist') => {
    require(a.job.path === join(jobs, `${a.job_id}.json`), 'job registry binding');
    const j = source(a.job) as import('../../../src/jobs').Job;
    require(j.id === a.job_id &&
      j.state === 'done' &&
      j.exit_code === 0 &&
      j.role === role &&
      j.session_id &&
      j.card, 'job not qualified');
    if (j.kind === 'agy')
      require(role === 'general' &&
        a.native.path === join(jobs, `${j.id}.agy.jsonl`), 'native registry binding');
    const n = nativeEvidence(bytes(a.native), j.kind);
    const inputBound =
      j.kind === 'agy'
        ? j.model === n.models[0] &&
          Boolean(j.agy_input_sha256 && recoveryHash(j.card) === j.agy_input_sha256)
        : n.inputs.includes(j.card);
    require(n.sessions.length === 1 &&
      n.sessions[0] === j.session_id &&
      n.models.length === 1 &&
      inputBound, 'native identity binding');
    return {
      native: n,
      job: j,
      identity: {
        model: n.models[0],
        strength: j.kind === 'codex' ? ('pinned' as const) : ('provider' as const),
      },
    };
  };
  let previous = e.base;
  const reviews: Review[] = [],
    reviewers: Ident[] = [],
    support_permissions: { round: number; denials: unknown[] }[] = [];
  for (const [i, r] of e.rounds.entries()) {
    require(r.logical_round === i + 1 &&
      r.descriptor_round === Math.min(i + 1, limit), 'round continuity');
    const f = source(r.freeze) as {
      run_id?: string;
      original_run?: string;
      base: string;
      head: string;
      previous?: string;
      worktree: string;
      files: Record<string, string> | { path: string; sha256: string }[];
    };
    require(/^[a-f0-9]{40}$/.test(f.head) &&
      (f.previous === undefined || /^[a-f0-9]{40}$/.test(f.previous)), 'invalid freeze refs');
    require((f.run_id ?? f.original_run) === runId &&
      f.base === e.base &&
      (i === 0 || f.previous === previous), 'freeze binding');
    // Actor selection must equal the separately frozen roster admitted by the owner.
    const expected = roster.rounds[i],
      selected = r.authors.map(a => a.job_id),
      jobIds = expected.job_ids as string[] | undefined;
    require(expected.logical_round === r.logical_round &&
      expected.freeze.path === r.freeze.path &&
      expected.freeze.sha256 === r.freeze.sha256 &&
      jobIds?.length &&
      new Set(jobIds).size === jobIds.length &&
      new Set(selected).size === selected.length &&
      JSON.stringify([...jobIds].sort()) ===
        JSON.stringify(selected.sort()), 'support author coverage');
    require(r.coverage.base === previous && r.coverage.head === f.head, 'incremental coverage');
    const files = Array.isArray(f.files)
      ? f.files
      : Object.entries(f.files).map(([path, sha256]) => ({ path, sha256 }));
    const changed = command('diff', '--name-only', '--end-of-options', previous, f.head)
      .split('\n')
      .filter(Boolean)
      .sort();
    require(JSON.stringify(changed) === JSON.stringify([...r.coverage.files].sort()) &&
      JSON.stringify(changed) ===
        JSON.stringify(files.map(x => x.path).sort()), 'missing coverage');
    for (const s of files)
      require(sha(
        Bun.spawnSync(['git', 'show', '--end-of-options', `${f.head}:${s.path}`], {
          cwd,
        }).stdout.toString()
      ) === s.sha256, 'blob drift');
    const raw = source(r.source) as {
      conclusion: string;
      findings: { id: string; severity: string; disposition?: string; evidence?: string }[];
      new_blockers?: unknown[];
    };
    const reviewer = actor(r.reviewer, 'strategist');
    require(reviewer.job.cwd === f.worktree, 'review worktree binding');
    const provider = source(r.provider_result) as {
      type: string;
      subtype: string;
      is_error: boolean;
      session_id: string;
      result: string;
      modelUsage: Record<string, unknown>;
      permission_denials?: unknown[];
    };
    require(provider.type === 'result' &&
      provider.subtype === 'success' &&
      !provider.is_error &&
      provider.session_id === reviewer.job.session_id &&
      provider.result === reviewer.native.final &&
      JSON.stringify(Object.keys(provider.modelUsage)) === JSON.stringify(reviewer.native.models) &&
      (i !== limit || !provider.permission_denials?.length), 'provider binding');
    support_permissions.push({ round: i + 1, denials: provider.permission_denials ?? [] });
    if (r.provider_result.json_offset !== null) {
      const { json_offset: offset, json_length: length } = r.provider_result;
      const isSafeInteger = (value: unknown): value is number => Number.isSafeInteger(value);
      require(isSafeInteger(offset) &&
        offset >= 0 &&
        isSafeInteger(length) &&
        length > 0, 'JSON boundary');
      require(JSON.stringify(
        JSON.parse(
          Buffer.from(provider.result)
            .subarray(offset, offset + length)
            .toString()
        )
      ) === JSON.stringify(raw), 'provider JSON drift');
    } else
      require(i === 0 &&
        r.provider_result.json_length === null, 'typed legacy interpretation only for R1');
    require(r.review.status === raw.conclusion &&
      !r.review.debt.length &&
      (i === limit
        ? raw.conclusion === 'PASS' && Array.isArray(raw.new_blockers) && !raw.new_blockers.length
        : raw.conclusion === 'FAIL'), 'non-PASS final');
    require(r.review.findings.length === raw.findings.length &&
      new Set(raw.findings.map(x => x.id)).size === raw.findings.length, 'finding coverage');
    for (const [n, finding] of r.review.findings.entries()) {
      const old = raw.findings[n],
        closed = ['CLOSED', 'NOT_A_DEFECT'].includes(old.disposition ?? '');
      require(finding.failure_class === 'product' &&
        finding.id === old.id &&
        finding.severity === old.severity &&
        ['blocker', 'high', 'medium', 'low'].includes(finding.severity) &&
        finding.status === (closed ? 'closed' : 'open') &&
        finding.carry_over === i > 0 &&
        finding.evidence.trim() &&
        (!old.evidence || finding.evidence === old.evidence), 'finding interpretation');
    }
    require(r.authors.length, 'support author coverage');
    authors.push(
      ...r.authors.map(a => {
        const author = actor(a, 'general');
        require(author.job.cwd === f.worktree, 'author worktree binding');
        return author.identity;
      })
    );
    reviewers.push(reviewer.identity);
    reviews.push(r.review);
    previous = f.head;
  }
  require(previous === e.candidate &&
    !ledgerOf(reviews, 'G2', { strict: p.mode === 'strict' }).blocking.length, 'unclosed findings');
  for (const reviewer of reviewers)
    require(independence(authors, reviewer) === null, 'review not independent');
  require(command('rev-parse', 'HEAD') === e.candidate &&
    !command('status', '--porcelain'), 'candidate drift');
  return {
    reviews,
    identity: { authors, reviewer: reviewers[reviewers.length - 1] },
    permissions,
    support_permissions,
    legacy_input_binding: e.admission,
  };
}

function gate(): void {
  const round = Number(env('ROUND')) || loopIteration();
  const dynamic = loopIteration() > 0 && !/-r(?:resync)?\d+$/.test(env('TAG'));
  const prefix = env('TAG').startsWith('gate-resync-') ? 'resync-' : '';
  const diffFile = (n: number) =>
    join(artifacts, `diff-${prefix}${env('MILESTONE')}-r${String(n)}.json`);
  const pick = (k: string): unknown[] =>
    Array.from({ length: round }, (_, i) => {
      if (!dynamic) return json(`${k}${String(i + 1)}`);
      if (i + 1 === round) return json(`${k}1`);
      const file = join(
        artifacts,
        `gate-${env('MILESTONE')}-r${prefix ? 'resync' : ''}${String(i + 1)}.review.json`
      );
      return JSON.parse(readFileSync(file, 'utf8')) as unknown;
    });
  if (env('RECOVERY_EVIDENCE') && recoveryHash(env('RECOVERY_EVIDENCE')) !== env('RECOVERY_SHA256'))
    throw new Error('recovery: admission drift');
  const recovery = env('RECOVERY_EVIDENCE')
    ? (JSON.parse(readFileSync(env('RECOVERY_EVIDENCE'), 'utf8')) as RecoveryEvidence)
    : null;
  if (recovery && runEvidence().adopted_from_run_id !== recovery.engine_run_id)
    throw new Error('recovery: execution adoption binding');
  const reused = recovery
    ? validateRecovery(
        recovery,
        plan(),
        process.cwd(),
        env('OPERATOR_ID'),
        recovery.engine_run_id,
        runEvidence
      )
    : null;
  const tag = dynamicArtifactTag(env('TAG'));
  if (env('REPLAY') === 'true') {
    const priorTag = dynamicArtifactTag(env('TAG'));
    const bytes = readFileSync(join(artifacts, `${priorTag}.json`));
    const previous = JSON.parse(bytes.toString()) as {
      verdict: string;
      rounds: number;
      reviewed_head: string;
      reviewed_diff_hash: string;
    };
    if (
      !dynamic ||
      previous.verdict !== 'fix' ||
      previous.rounds !== round ||
      (previous.reviewed_head && previous.reviewed_head !== env('C1_HEAD')) ||
      (previous.reviewed_diff_hash && previous.reviewed_diff_hash !== env('C1_DIFF_HASH')) ||
      sha(readFileSync(diffFile(round), 'utf8')) !== env('C1_SHA256')
    )
      throw new Error('gate: durable repair evidence mismatch');
    writeFileSync(join(artifacts, `${tag}.json`), bytes);
    if (/^gate-(.+)-r(?:\d+|resync\d+)$/.test(tag))
      writeFileSync(join(artifacts, `gate-${env('MILESTONE')}.latest.json`), bytes);
    emit({ ...previous, artifact_sha256: sha(bytes.toString()) });
    return;
  }
  const reviews = reused?.reviews ?? (pick('R') as (Review | null)[]);
  const bindingErrors: string[] = [];
  const rechecks = Array.from({ length: round }, (_, i) => {
    if (dynamic && i + 1 < round)
      return JSON.parse(readFileSync(diffFile(i + 1), 'utf8')) as Accept;
    const key = dynamic ? (env('CHECK') ? 'CHECK' : 'C1') : `C${String(i + 1)}`,
      value = env(key),
      path = artifactJsonPath(value);
    if (!path && dynamic) {
      bindingErrors.push(`${key}: invalid current artifact path`);
      return null;
    }
    if (!path) return json(key) as Accept | null;
    const bytes = readFileSync(path),
      actualSha256 = createHash('sha256').update(bytes).digest('hex'),
      expectedSha256 = env(`${key}_SHA256`);
    if (!expectedSha256 || actualSha256 !== expectedSha256) {
      bindingErrors.push(`${key}: artifact sha256 does not match captured node output`);
      return null;
    }
    const check = JSON.parse(bytes.toString('utf8')) as Accept;
    const expectedHead = env(`${key}_HEAD`),
      expectedDiffHash = env(`${key}_DIFF_HASH`);
    if (key !== 'CHECK' && (check.head !== expectedHead || check.diff_hash !== expectedDiffHash))
      bindingErrors.push(`${key}: artifact head/diff_hash does not match captured node output`);
    return check;
  });
  const currentCheck = env('CHECK');
  if (currentCheck) {
    const path = artifactJsonPath(currentCheck);
    const expected = env('CHECK_SHA256');
    if (
      !path ||
      !expected ||
      createHash('sha256').update(readFileSync(path)).digest('hex') !== expected
    )
      bindingErrors.push('CHECK: artifact sha256 does not match captured node output');
  }
  if (recovery && rechecks.at(-1)?.head !== recovery.candidate)
    throw new Error('recovery: acceptance candidate drift');
  if (
    dynamic &&
    round === 1 &&
    env('CHECKPOINT_FILE') &&
    (rechecks[0] as (Accept & { carried_hit?: boolean }) | null)?.carried_hit &&
    bindingErrors.length === 0 &&
    rechecks[0]?.disposition === 'advance' &&
    checkoutFingerprint(args => auxiliary(['git', ...args])) ===
      readCheckoutFingerprint(rechecks[0].checkout_fingerprint)
  ) {
    const bytes = readFileSync(env('CHECKPOINT_FILE'));
    const prior = JSON.parse(bytes.toString('utf8')) as {
      reviewed_head?: string;
      reviewed_diff_hash?: string;
      verdict?: string;
    };
    if (
      prior.reviewed_head !== rechecks[0].head ||
      prior.reviewed_diff_hash !== rechecks[0].diff_hash ||
      prior.verdict !== 'pass'
    )
      throw new Error('checkpoint: gate drift');
    writeFileSync(join(artifacts, `${tag}.json`), bytes);
    writeFileSync(join(artifacts, `gate-${env('MILESTONE')}.latest.json`), bytes);
    writeFileSync(join(artifacts, `accepted-${env('MILESTONE')}.json`), readFileSync(diffFile(1)));
    emit({ ...prior, artifact_sha256: sha(bytes.toString('utf8')) });
    return;
  }
  const reviewFile = join(artifacts, `${tag}.review.json`);
  writeFileSync(reviewFile, JSON.stringify(reviews.at(-1), null, 2));
  const risk = effectiveRisk(env('RISK'), rechecks);
  const m = env('MILESTONE');
  const gatePrefix = `gate-${m}-r`;
  const priorLedgerFiles = [
    ...readdirSync(artifacts)
      .filter(
        file => file.startsWith(gatePrefix) && /^\d+\.json$/.test(file.slice(gatePrefix.length))
      )
      .map(file => ({ dir: artifacts, file })),
    ...(existsSync(join(artifacts, 'attempts')) ? readdirSync(join(artifacts, 'attempts')) : [])
      .filter(file => /^stuck-a.+-gate-.+-r\d+\.json$/.test(file) && file.includes(`gate-${m}-r`))
      .map(file => ({ dir: join(artifacts, 'attempts'), file })),
  ];
  const priorLedgers = priorLedgerFiles
    .flatMap(({ dir, file }) => {
      const gate = JSON.parse(readFileSync(join(dir, file), 'utf8')) as {
        decision?: { reason?: unknown };
      };
      if (gate.decision?.reason !== 'finding_stuck') return [];
      const ledgerFile = file.replace(/\.json$/, '.ledger.json');
      if (!existsSync(join(dir, ledgerFile))) return [];
      const value = JSON.parse(readFileSync(join(dir, ledgerFile), 'utf8')) as Ledger;
      const used = value.review_rounds_used?.[m];
      return typeof used === 'number' && Number.isSafeInteger(used) && used > 0
        ? [{ value, used, file }]
        : [];
    })
    .sort((a, b) => b.used - a.used || b.file.localeCompare(a.file));
  const priorLedger = priorLedgers.length ? priorLedgers[0] : undefined;
  const reviewRounds = Math.max(0, maxRounds() - (priorLedger?.used ?? 0));
  const decision = {
    reviews,
    rechecks,
    packages: plan()
      .packages.filter(p => env('PKGS').split(',').includes(p.id))
      .map(({ id, accept, requirements }) => ({
        id,
        accept,
        ...(requirements ? { requirements } : {}),
      })),
    risk,
    strict: plan().mode === 'strict',
    expired: expired(),
    reviewRequired: !['0', 'false'].includes(env('REVIEW')),
    reviewRounds,
    initialLedger: priorLedger?.value,
    reviewRoundOffset: priorLedger?.used ?? 0,
    permissions:
      reused?.permissions ??
      (env('ARCHON') && !expired()
        ? permissionEvidence(runEvents(), env('PKGS').split(','), env('MILESTONE'), reviewRounds)
        : []),
  };
  let d = decide(decision);
  if (
    d.verdict === 'escalate' &&
    d.reason !== 'finding_stuck' &&
    !decision.expired &&
    nextDisposition(d.decision) === 'repair'
  )
    Object.assign(d, { verdict: d.rounds >= reviewRounds ? 'escalate' : 'fix' });
  const tested = d.reason === 'review_not_required';
  const reviewed = reviews
    .map((r, i) => (r ? i : -1))
    .filter(i => i >= 0)
    .at(-1);
  if (d.reason === 'finding_stuck')
    d.ledger.review_rounds_used = {
      ...(priorLedger?.value.review_rounds_used ?? {}),
      [m]: (priorLedger?.used ?? 0) + d.rounds,
    };
  const fake = { model: 'fake', strength: 'fake' } as const;
  let identity: { authors: Ident[]; reviewer: Ident } | null = null;
  if (
    reviewed !== undefined &&
    (d.verdict === 'pass' ||
      (d.reason === 'no_change' && rechecks.at(-1)?.ok && reviews.at(-1) === null))
  ) {
    const done = env('ARCHON') ? runEvents().filter(e => e.event_type === 'node_completed') : [];
    const reviewer = env('REVIEW_NODE') || `review-${m}-r${String(reviewed + 1)}`;
    const attempts = readPolicyAttempts(artifacts);
    const pkgs = (env('SCOPE_PKGS') || env('PKGS')).split(',');
    const milestones = plan()
      .packages.filter(p => pkgs.includes(p.id))
      .map(p => p.milestone ?? 'm1');
    identity =
      reused?.identity ??
      (env('ARCHON')
        ? {
            authors: readAuthorEvidence(
              runEvidence(),
              attempts,
              pkgs,
              milestones,
              reviewRounds,
              runEvidence,
              !!prefix
            ),
            reviewer: attemptIdentity(
              attempts,
              reviewer,
              done
                .filter(
                  e => e.step_name === reviewer || e.step_name?.endsWith(`.${reviewer}`) === true
                )
                .at(-1)?.data?.binding
            ),
          }
        : { authors: [fake], reviewer: { ...fake, model: 'fake-reviewer' } });
  }
  const why = identity ? independence(identity.authors, identity.reviewer) : 'reviewer_unknown';
  if (identity && rechecks.at(-1)?.same) d = decide({ ...decision, qualifiedReview: why === null });
  const ledgerFile = join(artifacts, `${tag}.ledger.json`);
  writeFileSync(ledgerFile, JSON.stringify(d.ledger, null, 2));
  let grade: string | null = tested ? 'TESTED' : null;
  if (d.verdict === 'pass' && !tested) {
    grade = why ? 'DEGRADED_PASS' : 'PASS';
    if (why)
      Object.assign(
        d,
        plan().mode === 'strict' || risk === 'G2'
          ? { verdict: 'escalate', reason: `review_not_independent:${why}` }
          : { reason: `review_not_independent:${why}` }
      );
  }
  try {
    if (
      !rechecks.at(-1)?.checkout_fingerprint ||
      checkoutFingerprint(args => auxiliary(['git', ...args])) !==
        readCheckoutFingerprint(rechecks.at(-1)?.checkout_fingerprint)
    )
      throw new Error('tracked checkout changed or review fingerprint missing');
  } catch (error) {
    Object.assign(d, { verdict: 'escalate', reason: 'review_modified_checkout' });
    d.decision.evidence.push(String(error));
  }
  if (bindingErrors.length) {
    Object.assign(d, { verdict: 'escalate', reason: 'acceptance_evidence_mismatch' });
    d.decision.evidence.push(...bindingErrors);
  }
  const over =
    d.verdict === 'fix' || d.verdict === 'pass'
      ? budget(d.verdict === 'fix' || Boolean(env('NEXT')))
      : null;
  if (over) Object.assign(d, { budget_advisory: over });
  if (d.verdict === 'pass' && rechecks.at(-1)?.same && reviewed !== undefined)
    writeFileSync(reviewFile, JSON.stringify(reviews[reviewed], null, 2));
  d.decision = {
    ...d.decision,
    kind:
      d.verdict === 'escalate'
        ? 'block'
        : d.verdict === 'fix'
          ? 'repair'
          : d.debt.length
            ? 'debt'
            : 'advance',
    reason: d.reason,
    debt: d.debt,
  };
  const { ledger: _, ...rest } = d;
  void _;
  const out = {
    ...rest,
    grade: d.verdict === 'pass' ? grade : null,
    risk,
    identity,
    ...(reused
      ? {
          legacy_input_binding: reused.legacy_input_binding,
          support_permissions: reused.support_permissions,
          recovery_evidence: env('RECOVERY_EVIDENCE'),
        }
      : {}),
    milestone: env('MILESTONE'),
    review_required: !['0', 'false'].includes(env('REVIEW')),
    review_file: reviewFile,
    ledger_file: ledgerFile,
    // 末份非空评审所见的 HEAD：下一轮 diff 以它为增量起点（F-20）。
    reviewed_head: reviewed === undefined ? '' : (rechecks[reviewed]?.head ?? ''),
    // 与 reviewed_head 分开记录：只有 hash 相同才能证明当前候选已经评审。
    reviewed_diff_hash: reviewed === undefined ? '' : (rechecks[reviewed]?.diff_hash ?? ''),
    head: git('rev-parse', 'HEAD').trim(),
    artifact_path: join(artifacts, `${tag}.json`),
    head_trusted:
      d.reason !== 'review_modified_checkout' && d.reason !== 'acceptance_evidence_mismatch',
  };
  Object.assign(out, { next_round: round + 1 });
  const serialized = JSON.stringify(out, null, 2);
  if (out.verdict === 'pass') {
    const accepted = dynamic ? diffFile(round) : artifactJsonPath(env(`C${String(round)}`));
    if (accepted) {
      const stable = join(artifacts, `accepted-${m}.json`);
      rmSync(stable, { force: true });
      linkSync(accepted, stable);
    }
  }
  writeFileSync(join(artifacts, `${tag}.json`), serialized);
  if (/^gate-(.+)-r(?:\d+|resync\d+)$/.test(tag))
    writeFileSync(join(artifacts, `gate-${m}.latest.json`), serialized);
  emit({ ...out, artifact_sha256: sha(serialized) });
  if (out.verdict === 'escalate') {
    console.error(
      `${tag}: escalate (${out.reason ?? ''}) after ${String(out.rounds)} review round(s)`
    );
    process.exit(1);
  }
}

// prettier-ignore
export function landTarget(repo: string, base: string, launch: () => string | undefined): string | undefined {
  const local = (name: string): boolean => {
    const p = auxiliary(['git', '-C', repo, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`]);
    if (p.exitCode !== 0 && p.exitCode !== 1) throw new Error(p.stderr.toString());
    return p.exitCode === 0;
  };
  const target = [base.replace(/^refs\/heads\//, ''), base.replace(/^origin\//, '')].find(local);
  const branch = !target && /^[a-f0-9]{7,64}$/i.test(base) ? launch() : undefined;
  return target ?? (typeof branch === 'string' && local(branch) ? branch : undefined);
}

/** 打印合入命令与各里程碑末轮 gate 的评审债；plan deadline 已过则拒绝（exit 1），不给出合入命令。 */
function land() {
  if (expired()) {
    console.error(
      `land: plan deadline ${String(plan().deadline)} passed; not producing merge commands`
    );
    process.exit(1);
  }
  const repo =
    env('TARGET_CHECKOUT') ||
    dirname(git('rev-parse', '--path-format=absolute', '--git-common-dir').trim());
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim();
  const base = env('BASE_REF');
  const target =
    env('TARGET_BRANCH') ||
    landTarget(repo, base, () => {
      const path = env('OPERATOR_LEDGER');
      const ledger =
        path && existsSync(path)
          ? (JSON.parse(readFileSync(path, 'utf8')) as Pick<OperatorLedger, 'launch_branch'>)
          : undefined;
      return ledger?.launch_branch;
    });
  const ff =
    target !== undefined &&
    Bun.spawnSync(['git', 'merge-base', '--is-ancestor', `refs/heads/${target}`, 'HEAD'])
      .exitCode === 0;
  const q = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;
  // 轮次 ≤ 3：文件名字典序即轮次序，同一里程碑后写的覆盖先写的
  const last = new Map<string, string[]>();
  for (const f of readdirSync(artifacts)
    .filter(x => /^gate-.+-r\d+\.json$/.test(x))
    .sort()) {
    const g = JSON.parse(readFileSync(join(artifacts, f), 'utf8')) as {
      debt: string[];
      grade?: string | null;
      reason?: string | null;
    };
    last.set(f.replace(/-r\d+\.json$/, ''), [
      ...g.debt,
      ...(g.grade === 'DEGRADED_PASS' ? [`DEGRADED_PASS ${g.reason ?? ''}`] : []),
    ]);
  }
  const head = git('rev-parse', 'HEAD').trim();
  const out = {
    branch,
    repo,
    target,
    ff,
    head,
    ...(!target
      ? {
          reason: 'land_target_unknown',
          error: `No existing local merge target for base_ref ${base}; no recorded launch branch applies.`,
          action:
            'Choose and verify a local branch with git show-ref --verify refs/heads/<branch>, then review and merge manually.',
        }
      : {}),
    commands: target
      ? [
          `git -C ${q(repo)} switch ${q(target)}`,
          `git -C ${q(repo)} merge ${ff ? '--ff-only' : '--no-ff'} ${q(
            env('MILESTONE') ? head : branch
          )}`,
        ]
      : [],
    debt: [...last.values()].flat(),
    ...(env('MILESTONE') ? { milestone: env('MILESTONE'), packages: env('PKGS').split(',') } : {}),
  };
  writeFileSync(join(artifacts, env('OUTPUT') || 'land.json'), JSON.stringify(out, null, 2));
  emit(out);
  if (!target) process.exit(1);
  return out;
}
export type Land = ReturnType<typeof land>;

async function warmAccept() {
  if (!artifacts || !env('PLAN'))
    throw new Error('warmAccept: ARTIFACTS_DIR or INPUTS_PLAN missing');
  const ids = [...new Set(env('PKGS').split(',').filter(Boolean))],
    p = plan(),
    pkgs = p.packages.filter(k => ids.includes(k.id));
  if (!ids.length || pkgs.length !== ids.length)
    throw new Error(`warmAccept: invalid PKGS ${env('PKGS')}`);
  const readCleanRevision = () => {
    if (git('status', '--porcelain').trim())
      throw new Error('warmAccept: uncommitted changes; run git commit first');
    return {
      head: git('rev-parse', '--verify', 'HEAD^{commit}').trim(),
      tree: git('rev-parse', '--verify', 'HEAD^{tree}').trim(),
    };
  };
  const assertUnchangedClean = (base: { head: string; tree: string }) => {
    const cur = readCleanRevision();
    if (cur.head !== base.head || cur.tree !== base.tree)
      throw new Error('warmAccept: HEAD or tree changed during warmAccept');
  };
  const base = readCleanRevision(),
    allChecks = pkgs.flatMap(k => k.accept),
    envKey = acceptanceEnvKey(p, pkgs);
  const projectEnv = projectEnvironment(process.env);
  const environmentFor = (check: Check) =>
    check.cache !== false ? environmentIdentity(projectEnv, [check]) : '';
  const conflictingResourcePaths = conflictingResourceCachePaths(
    allChecks,
    base.head,
    base.tree,
    envKey,
    environmentFor
  );
  const warmLog = join(artifacts, 'warm-accept.log'),
    failures: CheckFailure[] = [],
    results: CommandResult[] = [],
    globalCas: GlobalCasState = {};
  let priorSkipped = false,
    warmed = 0,
    skipped = 0;
  for (const c of allChecks) {
    const cachePath =
      c.cache !== false
        ? acceptanceCachePath(base.head, base.tree, c, envKey, environmentFor(c))
        : '';
    if (
      Boolean(c.resource) ||
      c.cache === false ||
      (cachePath && conflictingResourcePaths.has(cachePath))
    ) {
      priorSkipped = true;
      skipped++;
      continue;
    }
    if (c.requires_prior_pass && priorSkipped) {
      skipped++;
      continue;
    }
    assertUnchangedClean(base);
    const failed = await run(
      [c],
      warmLog,
      undefined,
      envKey,
      failures,
      results,
      true,
      'warm-accept',
      [],
      () => {
        assertUnchangedClean(base);
      },
      globalCas
    );
    if (failed.length) {
      emit({ ok: false, warmed, skipped, failed });
      process.exitCode = 1;
      return;
    }
    warmed++;
  }
  emit({ ok: true, warmed, skipped });
}

if (import.meta.main) {
  const kinds: Partial<Record<string, () => unknown>> = {
    env: environment,
    ruler,
    accept,
    warmAccept,
    settle,
    gate,
    land,
    resolveDecision,
  };
  const fn = kinds[env('KIND')];
  try {
    if (process.argv[2] === 'net-lines') {
      const [base, generated] = JSON.parse(readFileSync(process.argv[3], 'utf8')) as [
        string,
        string[],
      ];
      console.log(gitNetLineBudget(base, generated).used);
    } else {
      if (!fn) throw new Error(`sa-check: unknown INPUTS_KIND ${env('KIND')}`);
      await fn();
    }
  } catch (error) {
    const engine_error = error instanceof Error ? error.message : String(error);
    emit({ ok: false, disposition: 'fail', reason: 'engine_suspect', engine_error });
    console.error(engine_error);
    process.exitCode = 1;
  }
}

export {
  captureDelivery,
  captureRunDelivery,
  checkoutChanges,
  excludeCodegraph,
  integrationLockPath,
  integrationLockTimeout,
  integrationNodeTimeout,
  IntegrationError,
  LandError,
  publish,
  sync,
  targetCheckout,
  type DeliveryOutcome,
  type DeliveryReceipt,
  type DeliveryTarget,
  type PublishExpected,
  type PublishRun,
  type PublishReceipt,
  type PublishResult,
  type SyncResult,
} from './integration';

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { control, coord, same } from './coord';
import type { Controller, DeliveryReauthorization, Identity } from './coord';
import { home } from './config';
import { INTEGRATION_RECLAIM_TIMEOUT_MS, IntegrationError, publish, sync } from './integration';
import type { DeliveryReceipt } from './integration';
import { gateHashInput, type PublishReceipt, type SyncOutput } from './contract';
import type { RunView } from './archon';
import { artifactsOf, evidenceJson, loadLedger, readJson, type Ledger } from './ledger';
import { exactPatterns, HEURISTIC_RULES } from './secrets/scan';

export interface DeliveryAuthorization {
  run: Controller;
  repo: Controller;
}

// prettier-ignore
interface ReclaimWait { read: () => unknown; now: () => number; sleep: (ms: number) => void }
// prettier-ignore
const reclaimJournal = (): unknown => { const path = join(home().sa, 'reclaim', 'journal.json'); return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : []; }, reclaimWait = (): ReclaimWait => ({ read: reclaimJournal, now: Date.now, sleep: ms => { Bun.sleepSync(ms); } }), reclaimPending = (run: string, value: unknown): boolean => ['transferring', 'transferred'].includes((Object.values(value ?? {}) as { run?: string; state?: string }[]).filter(entry => entry.run === run).at(-1)?.state ?? '');
// prettier-ignore
export function waitForReclaim(run: string, d = reclaimWait(), deadline = d.now() + INTEGRATION_RECLAIM_TIMEOUT_MS): void {
  for (;;) {
    if (!reclaimPending(run, d.read())) return;
    if (d.now() >= deadline)
      throw new IntegrationError('reclaim_pending', 'reclaim authorization is still pending');
    d.sleep(Math.min(15_000, deadline - d.now()));
  }
}

// prettier-ignore
export function reclaimAdmission<T>(run: string, action: () => T, d = reclaimWait()): T {
  const deadline = d.now() + INTEGRATION_RECLAIM_TIMEOUT_MS, wait = (): void => { waitForReclaim(run, d, deadline); }; wait();
  try { return action(); } catch (error) { if (!(error instanceof IntegrationError && error.code === 'reclaim_pending')) throw error; wait(); return action(); }
}

// prettier-ignore
export function reclaimPublish<T>(run: string, action: () => T, fence: (result: T) => void, d = reclaimWait()): T {
  const result = reclaimAdmission(run, action, d), deadline = d.now() + INTEGRATION_RECLAIM_TIMEOUT_MS;
  try { fence(result); } catch (error) { if (!(error instanceof IntegrationError && error.code === 'reclaim_pending')) throw error; waitForReclaim(run, d, deadline); fence(result); }
  return result;
}

export function deliveryAuthorized(
  who: Identity,
  authorization: DeliveryAuthorization,
  archonRunId: string
): boolean {
  const valid = (controller: Controller): boolean =>
    typeof controller.client === 'string' &&
    controller.client.length > 0 &&
    Number.isSafeInteger(controller.pid) &&
    Number.isSafeInteger(controller.generation) &&
    controller.generation > 0;
  return (
    same(who, authorization.run) &&
    valid(authorization.run) &&
    valid(authorization.repo) &&
    process.env.WORKFLOW_ID === archonRunId
  );
}

export function landEvidence(
  run: Pick<RunView, 'nodes'> & Partial<Pick<RunView, 'status'>>,
  node?: string
): { node: string; file: string } | undefined {
  const selected =
    node ??
    run.nodes?.filter(n => n.state === 'completed' && /^land(?:-.+)?$/.test(n.nodeId)).at(-1)
      ?.nodeId ??
    (run.status === 'completed' && !run.nodes?.length ? 'land' : undefined);
  return selected && /^land(?:-.+)?$/.test(selected)
    ? { node: selected, file: selected === 'land' ? 'land.json' : `${selected}.json` }
    : undefined;
}

/** Historical delivery state is ledger-owned; reading it must never replay delivery. */
export function deliveryProjection(l: Ledger): DeliveryReceipt | undefined {
  const result = l.delivery_result;
  if (!result || !('integrated' in result)) return;
  return result.status === 'integrated'
    ? ({ ...result, status: 'manual_push' } as DeliveryReceipt)
    : result.status === 'manual_push'
      ? result
      : undefined;
}

export function runDeliveryEntry(action: () => void, env = process.env): boolean {
  try {
    action();
    return true;
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (
      error instanceof IntegrationError &&
      ['git_lock_held', 'lock_timeout', 'reclaim_pending'].includes(error.code) &&
      env.ARTIFACTS_DIR &&
      env.INPUTS_OUTPUT
    )
      writeFileSync(
        join(env.ARTIFACTS_DIR, `${env.INPUTS_OUTPUT}.json`),
        JSON.stringify({ status: 'rejected', reason: error.code, evidence: error.message }, null, 2)
      );
    console.error(`${failure.name}: ${failure.message}`);
    return false;
  }
}

/** Runtime events qualify loop body nodes as `<group>.<node>`; artifacts keep the authored id. */
export const authoredNodeId = (nodeId: string): string => nodeId.split('.').at(-1) ?? nodeId;

const isPublishNode = (nodeId: string): boolean => /^publish-.+$/.test(authoredNodeId(nodeId));

const evidencePath = (name: string): string =>
  join(process.env.ARTIFACTS_DIR ?? '', `${name}.json`);

export function publishEvidence(
  run: Pick<RunView, 'nodes'>,
  node?: string
): { node: string; file: string } | undefined {
  const selected =
    node ??
    run.nodes?.filter(n => n.state === 'completed' && isPublishNode(n.nodeId)).at(-1)?.nodeId;
  return selected && isPublishNode(selected)
    ? { node: selected, file: `${authoredNodeId(selected)}.json` }
    : undefined;
}

/** Read-only projection of a durable PUBLISH receipt. */
export function publishProjection(l: Ledger, run: RunView): PublishReceipt | undefined {
  const evidence = publishEvidence(run);
  return evidence && readPublishReceipt(l, artifactsOf(run), evidence.file);
}

/** A finalized receipt also survives a crash before the workflow records node completion. */
export function readPublishReceipt(
  l: Ledger,
  artifacts: string,
  file: string
): PublishReceipt | undefined {
  try {
    if (!l.delivery) return;
    const value = evidenceJson(l, artifacts, file) as Partial<PublishReceipt> | undefined;
    return value?.status === 'published' &&
      value.task === l.run_id &&
      value.target?.checkout === l.delivery.checkout &&
      value.target.branch === l.delivery.branch &&
      typeof value.integrated === 'string'
      ? (value as PublishReceipt)
      : undefined;
  } catch {
    return undefined;
  }
}

/** PUBLISH is retryable under its durable fencing, or already reconciled by its receipt. */
export function publishRecoverable(run: RunView): boolean {
  try {
    const ref = coord().resolveRun(run.id);
    if (!ref) return false;
    const ledger = loadLedger(ref.run_id);
    if (
      ledger.archon_run_id !== run.id ||
      !ledger.delivery ||
      !existsSync(join(ledger.gen_dir, 'delivery-authorization.json'))
    )
      return false;
    if (publishProjection(ledger, run)) return true;
    const active = run.nodes?.find(n => isPublishNode(n.nodeId) && n.state === 'running');
    if (!active || !run.working_path) return false;
    const receipt = join(artifactsOf(run), `${authoredNodeId(active.nodeId)}.json`);
    if (existsSync(receipt)) return false; // Invalid durable evidence must remain unknown.
    const rev = (cwd: string, ref: string): string | undefined => {
      const result = Bun.spawnSync(['git', '-C', cwd, 'rev-parse', '--verify', ref], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 3000,
      });
      return result.exitCode === 0 ? result.stdout.toString().trim() : undefined;
    };
    const target = rev(ledger.delivery.checkout, `refs/heads/${ledger.delivery.branch}`);
    const source = rev(run.working_path, 'HEAD');
    // Equal refs reconcile a lost receipt; unequal refs leave the fenced CAS safe to replay.
    return !!target && !!source;
  } catch {
    return false;
  }
}

const writeEvidence = (name: string, value: unknown): void => {
  writeFileSync(evidencePath(name), JSON.stringify(value, null, 2));
};

const emit = (name: string, value: unknown, write = true): void => {
  if (write) writeEvidence(name, value);
  process.stdout.write(JSON.stringify(value));
};

export const authorized = () => {
  const runId = process.env.INPUTS_RUN;
  if (!runId) throw new Error('integration: missing run id');
  const ledger = loadLedger(runId);
  const originalPath = join(ledger.gen_dir, 'delivery-authorization.json');
  const original = readJson(originalPath) as DeliveryAuthorization | undefined;
  const renewed = readJson(join(home().sa, 'coord', 'authorizations', `${runId}.json`)) as
    | Partial<DeliveryReauthorization>
    | undefined;
  const originalSha256 = existsSync(originalPath)
    ? createHash('sha256').update(readFileSync(originalPath)).digest('hex')
    : '';
  const authorization: DeliveryAuthorization | undefined =
    renewed?.run && renewed.repo && renewed.original_sha256 === originalSha256
      ? { run: renewed.run, repo: renewed.repo }
      : original;
  if (!authorization) throw new Error('integration: authorization/run mismatch');
  const who = authorization.run;
  if (!deliveryAuthorized(who, authorization, ledger.archon_run_id))
    throw new Error('integration: authorization/run mismatch');
  // prettier-ignore
  const fence = (): void => {
    if (reclaimPending(runId, reclaimJournal())) throw new IntegrationError('reclaim_pending', 'reclaim authorization is still pending');
    control(ledger, () => undefined, who, authorization.run.generation);
  };
  return { ledger, fence };
};

const nextCounter = (name: string): number => {
  const path = join(process.env.ARTIFACTS_DIR ?? '', `.${name}`);
  const current = existsSync(path) ? Number(readFileSync(path, 'utf8')) : 0;
  const next = Number.isSafeInteger(current) && current >= 0 ? current + 1 : 1;
  writeFileSync(path, String(next));
  return next;
};

const roundGateHashes = (round: string, env: NodeJS.ProcessEnv = process.env): string[] =>
  [false, true]
    .map(carried => env[gateHashInput(round, carried).env])
    .filter((value): value is string => Boolean(value));

export const gateHashes = (round: string, env: NodeJS.ProcessEnv = process.env): string[] => {
  const single =
    env[round.startsWith('resync') ? 'INPUTS_RESYNC_GATE_SHA256' : 'INPUTS_GATE_SHA256'];
  if (single) {
    const terminal = round.startsWith('resync') ? undefined : env[`INPUTS_GATE_${round}_SHA256`];
    return terminal && terminal !== single ? [] : [single];
  }
  return roundGateHashes(round, env);
};

// prettier-ignore
const integrationSync = (): void => { reclaimAdmission(process.env.INPUTS_RUN ?? '', () => {
    const { ledger, fence } = authorized();
    if (!ledger.delivery) throw new Error('integration: missing delivery target');
    fence();
    const generation = nextCounter(`sync-${process.env.INPUTS_MILESTONE ?? 'run'}`);
    const result: SyncOutput = {
      ...sync(process.cwd(), ledger.delivery),
      generation,
    };
    fence();
    writeEvidence(
      process.env.INPUTS_OUTPUT ?? `sync-${process.env.INPUTS_MILESTONE ?? 'run'}`,
      result
    );
    emit(`sync-${process.env.INPUTS_MILESTONE ?? 'run'}-${String(generation)}`, result);
    if (process.env.INPUTS_FAIL_CONFLICT === '1' && result.status === 'conflict')
      process.exitCode = 1;
}); };

export const lastGate = (milestone: string): Record<string, unknown> => {
  const artifacts = process.env.ARTIFACTS_DIR ?? '';
  const files = readdirSync(artifacts)
    .filter(name => new RegExp(`^gate-${milestone}-r(?:\\d+|resync\\d+)\\.json$`).test(name))
    .sort((a, b) => {
      const rank = (name: string): number =>
        name.includes('-rresync')
          ? 1_000_000 + Number(/rresync(\d+)/.exec(name)?.[1])
          : Number(/r(\d+)/.exec(name)?.[1]);
      return rank(a) - rank(b);
    });
  const record = (file: string, isLastInGroup: boolean): Record<string, unknown> | undefined => {
    const round = /-r(\d+|resync\d+)\.json$/.exec(file)?.[1];
    if (!round) throw new Error(`integration: invalid gate evidence name ${file}`);
    const specific = roundGateHashes(round);
    const expected = gateHashes(round);
    if (!expected.length) return undefined;
    const path = join(artifacts, file),
      bytes = readFileSync(path),
      actual = createHash('sha256').update(bytes).digest('hex');
    if (!expected.includes(actual)) {
      if (!specific.length && !isLastInGroup) return undefined;
      throw new Error(`integration: gate evidence mismatch ${file}`);
    }
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (value === null || typeof value !== 'object' || Array.isArray(value))
      throw new Error(`integration: invalid evidence ${path}`);
    return value as Record<string, unknown>;
  };
  const lastNormal = files.filter(f => !f.includes('-rresync')).at(-1);
  // A new target generation can pass in fewer rounds than the previous merge.
  const terminalRound = process.env.INPUTS_RESYNC_ROUND;
  const lastResync =
    terminalRound && terminalRound !== '0'
      ? `gate-${milestone}-rresync${terminalRound}.json`
      : files.filter(f => f.includes('-rresync')).at(-1);
  if (process.env.INPUTS_RESYNC_GATE_SHA256 && (!lastResync || !files.includes(lastResync)))
    throw new Error('integration: missing terminal resync evidence');
  const selected = files
    .map(file => ({ file, value: record(file, file === lastNormal || file === lastResync) }))
    .filter(
      (entry): entry is { file: string; value: Record<string, unknown> } =>
        entry.value?.verdict === 'pass'
    )
    .at(-1);
  if (!selected) throw new Error(`integration: missing passing gate for ${milestone}`);
  return selected.value;
};

export const secretInDiff = (worktree: string, base: string, scanner = 'gitleaks'): boolean => {
  const config = join(import.meta.dir, '../secrets/gitleaks.toml');
  const leaks = Bun.spawnSync(
    [
      scanner,
      'git',
      `--log-opts=${base}..HEAD --diff-merges=remerge`,
      '--config',
      config,
      '--ignore-gitleaks-allow',
      '--no-banner',
      '--report-format',
      'json',
      '--report-path',
      '-',
      '--redact=100',
    ],
    { cwd: worktree, stdout: 'pipe', stderr: 'pipe' }
  );
  if (![0, 1].includes(leaks.exitCode))
    throw new Error(`secret scan failed: ${leaks.stderr.toString().trim()}`);
  const ruleId = (finding: unknown): string =>
    String(typeof finding === 'object' && finding ? (Reflect.get(finding, 'RuleID') ?? '') : '');
  let leaked = false;
  try {
    const report: unknown = JSON.parse(leaks.stdout.toString() || '[]');
    if (!Array.isArray(report) || (leaks.exitCode === 1 && !report.length)) throw new Error();
    leaked = report.some(finding => !HEURISTIC_RULES.has(ruleId(finding)));
  } catch {
    throw new Error('secret scan failed: invalid report');
  }
  const history = '-p --format= --no-ext-diff --unified=0 --diff-merges=remerge'.split(' ');
  const commands = [
    ['diff', '--unified=0', base, 'HEAD'],
    ['log', ...history, `${base}..HEAD`],
  ];
  const added: string[] = [];
  const options = { stdout: 'pipe', stderr: 'pipe', timeout: 30_000 } as const;
  for (const command of commands) {
    const result = Bun.spawnSync(['git', '-C', worktree, ...command], options);
    if (result.exitCode !== 0)
      throw new Error(`secret diff failed: ${result.stderr.toString().trim()}`);
    let hunk = false;
    for (const line of result.stdout.toString().split('\n')) {
      if (line.startsWith('diff --git ')) hunk = false;
      else if (line.startsWith('@@ ')) hunk = true;
      else if (hunk && line.startsWith('+')) added.push(line.slice(1));
    }
  }
  return leaked || exactPatterns().some(({ value }) => added.some(line => line.includes(value)));
};

// prettier-ignore
const integrationPublish = (): void => { const run = process.env.INPUTS_RUN ?? '', result = reclaimPublish(run, () => {
    const { ledger, fence } = authorized();
    if (!ledger.delivery) throw new Error('integration: missing delivery target');
    const milestone = process.env.INPUTS_MILESTONE ?? 'run';
    const tag = process.env.INPUTS_OUTPUT ?? `publish-${milestone}`;
    const gate = lastGate(milestone);
    const stringField = (value: Record<string, unknown>, key: string): string =>
      typeof value[key] === 'string' ? value[key] : '';
    const reviewRequired = process.env.INPUTS_REVIEW_REQUIRED === '1';
    const receipt = evidencePath(tag);
    if (secretInDiff(process.cwd(), process.env.INPUTS_TARGET_TIP ?? ledger.delivery.head))
      return { status: 'rejected' as const, reason: 'secret_in_diff', evidence: 'publication range contains a secret' };
    return publish(
      {
        worktree: process.cwd(),
        target: ledger.delivery,
        task: ledger.run_id,
        contract: createHash('sha256')
          .update(readFileSync(join(ledger.gen_dir, 'accept-inputs.json')))
          .digest('hex'),
        evidence: process.env.ARTIFACTS_DIR ?? '',
        receipt,
        review: reviewRequired
          ? {
              required: true,
              reviewed_head: stringField(gate, 'reviewed_head'),
              reviewed_diff_hash: stringField(gate, 'reviewed_diff_hash'),
            }
          : { required: false },
        fence,
      },
      { target_tip: process.env.INPUTS_TARGET_TIP ?? '' }
    );
  }, published => { if (published.status === 'published') authorized().fence(); });
    const milestone = process.env.INPUTS_MILESTONE ?? 'run';
    const tag = process.env.INPUTS_OUTPUT ?? `publish-${milestone}`;
    if (result.status === 'advanced' && nextCounter(`advanced-${milestone}`) >= 3) {
      const exhausted = {
        status: 'rejected',
        reason: 'target_advanced',
        target_tip: result.target_tip,
      };
      emit(tag, exhausted);
      process.exitCode = 1;
      return;
    }
    if (result.status === 'dirty') {
      emit(tag, { ...result, reason: 'target_dirty' });
      process.exitCode = 1;
      return;
    }
    emit(tag, result, result.status !== 'published');
    if (result.status === 'rejected') process.exitCode = 1;
};

export function runIntegrationMain(action: string): void {
  queueMicrotask(() => {
    const ok = runDeliveryEntry(() => {
      if (action === 'sync') integrationSync();
      else if (action === 'publish') integrationPublish();
      else throw new Error(`integration: unknown action ${action}`);
    });
    if (!ok) process.exitCode = 1;
  });
}

if (import.meta.main) {
  const action = process.env.INPUTS_ACTION;
  if (action) runIntegrationMain(action);
  else
    queueMicrotask(() => {
      if (
        !runDeliveryEntry(() => {
          throw new Error('legacy delivery removed; run is terminal');
        })
      )
        process.exitCode = 1;
    });
}

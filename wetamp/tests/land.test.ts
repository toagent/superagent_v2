import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  authorized,
  deliveryProjection,
  gateHashes,
  landEvidence,
  lastGate,
  reclaimAdmission,
  reclaimPublish,
  runDeliveryEntry,
  waitForReclaim,
  type DeliveryReceipt,
} from '../src/land';
import { IntegrationError } from '../src/integration';
import { coord, repoScope, runScope, type Identity, type RunRef } from '../src/coord';
import { classifyRun, decisionQuestion, holdOf, type Ledger } from '../src/cli';
import { inputEnvVars, type ShellInputContext } from '@archon/workflows/dag-executor';
import { fixtureEnv, gitRepo, tmp } from './helpers';

test('1.0.0 gate hash bindings remain readable by publish', () => {
  const ctx: ShellInputContext = {
    workflowRun: { id: 'legacy', user_message: '', metadata: {} },
    artifactsDir: '/art',
    stateDir: '/state',
    baseBranch: 'dev',
    docsDir: '/docs',
    nodeOutputs: new Map(),
  };
  const env = inputEnvVars(
    {
      id: 'publish-m1',
      kind: 'exec',
      script: 'land',
      runtime: 'bun',
      with: { gate_1_sha256: 'legacy-sha', gate_1_carried_sha256: 'carried-sha' },
    },
    ctx
  );
  expect(gateHashes('1', env)).toEqual(['legacy-sha', 'carried-sha']);
  expect(gateHashes('2', env)).toEqual([]);
});

test('gateHashes accepts single loop_group terminal hashes without mixing resync', () => {
  expect(gateHashes('2', { INPUTS_GATE_SHA256: 'g2' })).toEqual(['g2']);
  expect(gateHashes('resync1', { INPUTS_RESYNC_GATE_SHA256: 'r1' })).toEqual(['r1']);
  expect(gateHashes('resync1', { INPUTS_GATE_SHA256: 'g2' })).toEqual([]);
  expect(gateHashes('1', { INPUTS_RESYNC_GATE_SHA256: 'r1' })).toEqual([]);
  expect(gateHashes('1', { INPUTS_GATE_1_SHA256: 'g1', INPUTS_GATE_SHA256: 'g1' })).toEqual(['g1']);
});

test('gateHashes uses only the terminal gate hash for a multi-round loop', () => {
  expect(
    gateHashes('2', {
      INPUTS_GATE_1_SHA256: 'old',
      INPUTS_GATE_2_SHA256: 'terminal',
      INPUTS_GATE_SHA256: 'terminal',
    })
  ).toEqual(['terminal']);
  expect(
    gateHashes('2', {
      INPUTS_GATE_SHA256: 'terminal',
      INPUTS_GATE_1_SHA256: 'old',
      INPUTS_GATE_2_SHA256: 'wrong',
    })
  ).toEqual([]);
  expect(
    gateHashes('2', { INPUTS_GATE_SHA256: 'wrong', INPUTS_GATE_2_SHA256: 'terminal' })
  ).toEqual([]);
});

// prettier-ignore
test('lastGate validates only the terminal multi-round gate hash', () => {
  const root = tmp(), artifacts = join(root, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  const first = JSON.stringify({ verdict: 'pass', round: 1 });
  const second = JSON.stringify({ verdict: 'pass', round: 2 });
  writeFileSync(join(artifacts, 'gate-m1-r1.json'), first);
  writeFileSync(join(artifacts, 'gate-m1-r2.json'), second);
  const saved = { ARTIFACTS_DIR: process.env.ARTIFACTS_DIR, INPUTS_GATE_SHA256: process.env.INPUTS_GATE_SHA256 };
  try {
    process.env.ARTIFACTS_DIR = artifacts;
    process.env.INPUTS_GATE_SHA256 = createHash('sha256').update(second).digest('hex');
    expect(lastGate('m1')).toMatchObject({ verdict: 'pass', round: 2 });
    process.env.INPUTS_GATE_SHA256 = createHash('sha256').update(first).digest('hex');
    expect(() => lastGate('m1')).toThrow('integration: gate evidence mismatch gate-m1-r2.json');
  } finally {
    if (saved.ARTIFACTS_DIR === undefined) delete process.env.ARTIFACTS_DIR;
    else process.env.ARTIFACTS_DIR = saved.ARTIFACTS_DIR;
    if (saved.INPUTS_GATE_SHA256 === undefined) delete process.env.INPUTS_GATE_SHA256;
    else process.env.INPUTS_GATE_SHA256 = saved.INPUTS_GATE_SHA256;
  }
});

test('reclaim admission waits through transfer, passes without a journal, and times out bounded', async () => {
  let now = 0,
    reads = 0,
    attempts = 0;
  const states = ['transferring', 'transferred', 'reauthorized'],
    read = () => [{ run: 'r', state: states[Math.min(reads++, states.length - 1)] }];
  const deps = {
    read,
    now: () => now,
    sleep: (ms: number) => {
      now += ms;
    },
  };
  expect(reclaimAdmission('r', () => ++attempts, deps)).toBe(1);
  expect([now, reads, attempts]).toEqual([30_000, 3, 1]);
  now = reads = attempts = 0;
  expect(
    reclaimAdmission(
      'r',
      () => {
        if (!attempts++) throw new IntegrationError('reclaim_pending', 'race');
        return 'renewed';
      },
      {
        ...deps,
        read: () =>
          reads++ ? [{ run: 'r', state: reads === 2 ? 'transferred' : 'reauthorized' }] : [],
      }
    )
  ).toBe('renewed');
  expect([now, attempts]).toEqual([15_000, 2]);
  now = 0;
  const artifacts = tmp();
  expect(() =>
    waitForReclaim('r', { ...deps, read: () => [{ run: 'r', state: 'transferred' }] })
  ).toThrow('reclaim authorization is still pending');
  expect(now).toBe(600_000);
  runDeliveryEntry(
    () => {
      throw new IntegrationError('reclaim_pending', 'pending');
    },
    fixtureEnv({ ARTIFACTS_DIR: artifacts, INPUTS_OUTPUT: 'publish-m1' })
  );
  expect(await Bun.file(join(artifacts, 'publish-m1.json')).json()).toMatchObject({
    reason: 'reclaim_pending',
  });
  runDeliveryEntry(
    () => {
      throw new IntegrationError('lock_timeout', 'locked');
    },
    fixtureEnv({ ARTIFACTS_DIR: artifacts, INPUTS_OUTPUT: 'publish-lock' })
  );
  expect(await Bun.file(join(artifacts, 'publish-lock.json')).json()).toMatchObject({
    status: 'rejected',
    reason: 'lock_timeout',
  });
});
test('reclaim pending is classified as auto-recoverable', () => {
  const root = tmp(),
    art = join(root, 'artifacts/runs/r');
  mkdirSync(art, { recursive: true });
  writeFileSync(join(root, 'plan.json'), JSON.stringify({ deadline: '2099-01-01T00:00:00Z' }));
  writeFileSync(join(art, 'publish-m1.json'), JSON.stringify({ reason: 'reclaim_pending' }));
  const ledger = {
      repo: root,
      gen_dir: root,
      run_id: 'r',
      started_at: '2026-01-01T00:00:00Z',
    } as Ledger,
    run = {
      id: 'r',
      status: 'failed' as const,
      output_root: root,
      nodes: [{ nodeId: 'publish-m1', state: 'failed' }],
    };
  const classified = classifyRun(ledger, run);
  expect(classified.state).toBe('held:reclaim_pending');
  expect(holdOf(ledger, run, classified)).toBe('auto_recover');
  expect(decisionQuestion(ledger, run, classified, 'auto_recover')).toContain('回收续授权尚未完成');
});

// Non-fake delivery authorization: identity is run-scoped; the repository snapshot is provenance.
// prettier-ignore
test('real delivery authorization follows run ownership while repository ownership changes', () => {
  const saved = { ...process.env }, root = tmp(), home = join(root, 'home'), repo = gitRepo(root), gen = join(root, 'gen'), run = { run_id: 'r', archon_run_id: 'engine', repo, gen_dir: gen } as RunRef;
  try {
    Object.assign(process.env, fixtureEnv({ SUPERAGENT_HOME: home, ARCHON_HOME: join(home, 'archon'), SUPERAGENT_ROLE: '', INPUTS_RUN: 'r', WORKFLOW_ID: 'engine' })); mkdirSync(join(home, 'runs'), { recursive: true }); mkdirSync(gen);
    const initiator: Identity = { client: 'codex', session_id: 'run', host: 'local', pid: 1, pid_start: '1' }, repoOwner = { ...initiator, client: 'claude', session_id: 'repo' }, next = { ...initiator, session_id: 'next' }, laterRepoOwner = { ...repoOwner, session_id: 'later-repo' }, c = coord(), repoController = c.claim(repoScope(repo), repoOwner).controller, runController = c.claim(runScope(run), initiator).controller, authorization = join(gen, 'delivery-authorization.json');
    writeFileSync(join(home, 'runs/r.json'), JSON.stringify({ ...run, plan: 'p', branch: 'b', workflow: 'w', console: 'c', started_at: 'now', transcript: 't', log: 'l' })); writeFileSync(authorization, JSON.stringify({ run: runController, repo: repoController }));
    const staleFence = authorized().fence; expect(staleFence).not.toThrow();
    writeFileSync(authorization, JSON.stringify({ run: repoController, repo: repoController })); expect(() => authorized().fence()).toThrow('fencing'); writeFileSync(authorization, JSON.stringify({ run: runController, repo: repoController }));
    c.claim(runScope(run), next, true, 'run takeover'); expect(staleFence).toThrow('fencing'); c.reauthorize(run, next); expect(() => authorized().fence()).not.toThrow();
    c.claim(repoScope(repo), laterRepoOwner, true, 'repository takeover'); expect(() => authorized().fence()).not.toThrow();
  } finally { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved); }
});

// prettier-ignore
test('post-publish reclaim retries only the fence and preserves published result', () => {
  let now = 0, actions = 0, fences = 0, reads = 0; const d = { now: () => now, sleep: (ms: number) => { now += ms; }, read: () => reads++ === 0 ? [] : [{ run: 'r', state: reads === 2 ? 'transferred' : 'reauthorized' }] };
  const result = reclaimPublish('r', () => { actions++; return { status: 'published' as const }; }, () => { if (fences++ === 0) throw new IntegrationError('reclaim_pending', 'race'); }, d);
  expect(result.status).toBe('published'); expect({ actions, fences, now }).toEqual({ actions: 1, fences: 2, now: 15_000 });
});

test('completed legacy land evidence remains readable', () => {
  expect(landEvidence({ status: 'completed', nodes: [] })).toEqual({
    node: 'land',
    file: 'land.json',
  });
  expect(
    landEvidence({
      nodes: [
        { nodeId: 'land-m1', state: 'completed' },
        { nodeId: 'land-m2', state: 'skipped' },
      ],
    })
  ).toEqual({ node: 'land-m1', file: 'land-m1.json' });
  expect(landEvidence({ nodes: [] })).toBeUndefined();
});

test('historical delivery projection reads only the persisted ledger receipt', () => {
  const persisted = {
    status: 'integrated' as const,
    task: 'old',
    source: 'a'.repeat(40),
    target: { checkout: '/gone', branch: 'target', head: 'b'.repeat(40) },
    contract: 'contract',
    evidence: '/gone/artifacts',
    accepted: 'c'.repeat(40),
    integrated: 'c'.repeat(40),
    target_tip: 'c'.repeat(40),
    push: 'git push',
  };
  const ledger = { delivery_result: persisted } as Ledger;
  expect(deliveryProjection(ledger)).toEqual({
    ...persisted,
    status: 'manual_push',
  } satisfies DeliveryReceipt);
  expect(deliveryProjection({} as Ledger)).toBeUndefined();
});

test('legacy delivery entry fails clearly without loading a run', () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/land.ts')], {
    env: fixtureEnv({ INPUTS_ACTION: '', INPUTS_RUN: '' }),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain('legacy delivery removed; run is terminal');
});

test('delivery entry reports failures without a stack trace', async () => {
  const error = spyOn(console, 'error').mockImplementation(() => {});
  const artifacts = tmp();
  try {
    runDeliveryEntry(
      () => {
        throw new IntegrationError('lock_timeout', 'holder unknown');
      },
      fixtureEnv({ ARTIFACTS_DIR: artifacts, INPUTS_OUTPUT: 'sync-m1' })
    );
    expect(error).toHaveBeenCalledWith('integration_lock_timeout: holder unknown');
    expect(await Bun.file(join(artifacts, 'sync-m1.json')).text()).toContain(
      '"reason": "lock_timeout"'
    );
  } finally {
    error.mockRestore();
  }
});

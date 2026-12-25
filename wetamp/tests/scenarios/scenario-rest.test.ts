import { expect, spyOn, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { hostname } from 'node:os';
import { fixturePlan, gitRepo, sh, tmp, trackTestChild } from '../helpers';
import { resetDatabase } from '@archon/core/db/connection';
import { failWorkflowRun, getWorkflowRun } from '@archon/core/db/workflows';
import {
  artifactsOf,
  classifyRun,
  superviseTick,
  loadLedger,
  ledgerPath,
  main,
} from '../../src/cli';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import * as archonModule from '../../src/archon';
import * as coordModule from '../../src/coord';
import { integrationLockPath } from '../../src/integration';
import { generate } from '../../src/generate';
import type { Plan } from '../../src/plan';
import {
  descriptor,
  expectOutcome,
  expectPublishedGate,
  matchesStep,
  restore,
  retryScenario,
  resumeInProcess,
  runInProcess,
  scenario,
  type ScenarioId,
  type ScenarioFixture,
} from './framework';

const fixture = (id: ScenarioId, passRound: 1 | 2 = 1) =>
  scenario({
    id,
    risk: 'G2',
    passRound,
    plan: {
      goal: `${id} generated delivery`,
      ...(['S6', 'S8', 'S13', 'S16', 'S17'].includes(id)
        ? { reviewReason: `${id} exercises review-gated behavior` }
        : {}),
      accept:
        id === 'S6'
          ? `test "$(cat scenario.txt)" = ${id} && test ! -e target-regression.txt`
          : `test "$(cat scenario.txt)" = ${id}`,
    },
    agents: { code: { path: 'scenario.txt', content: `${id}\n` } },
    expected: { terminal: 'completed', publishCount: 1 },
  });

test.each([false, true])(
  'S17 finding_stuck retry preserves ledger (omit B=%s)',
  async omit => {
    const f = fixture('S17');
    f.omitNewFindingOnRetry = omit;
    try {
      const first = await runInProcess(f);
      const stuck = JSON.parse(readFileSync(join(first.artifactsDir, 'gate-m1-r3.json'), 'utf8'));
      expect(stuck).toMatchObject({ verdict: 'escalate', reason: 'finding_stuck' });
      expect(stuck.decision.evidence.filter((line: string) => line.startsWith('A r'))).toHaveLength(
        3
      );
      writeFileSync(
        join(first.artifactsDir, 'gate-m1-r1.ledger.json'),
        JSON.stringify({
          ...JSON.parse(readFileSync(join(first.artifactsDir, 'gate-m1-r3.ledger.json'), 'utf8')),
          review_rounds_used: { m1: 4 },
        })
      );
      expect(retryScenario(f, first)).toBe('held:gate');
      expect(readFileSync(join(f.home, 'gen', first.runId, 'hints/p.md'), 'utf8')).toBe(
        'close findings\n'
      );
      // A milestone retry starts a fresh review attempt while retaining its durable ledger.
      const retried = await resumeInProcess(f);
      expect(retried.terminal[omit ? 'failed' : 'completed']).toEqual([first.runId]);
      expect(existsSync(join(retried.artifactsDir, 'publish-m1.json'))).toBe(!omit);
      const ledger = JSON.parse(
        readFileSync(join(retried.artifactsDir, `gate-m1-r${omit ? 3 : 1}.ledger.json`), 'utf8')
      );
      expect(
        ledger[omit ? 'blocking' : 'closed'].map((entry: { id: string }) => entry.id)
      ).toContain('B');
      expect(ledger.review_rounds_used?.m1).toBe(omit ? 6 : 3);
      const reviewEvents = retried.events.filter(
        event =>
          event.event_type === 'node_completed' &&
          /^review-loop-m1\.review-m1$/.test(event.step_name ?? '')
      );
      expect(reviewEvents).toHaveLength(omit ? 6 : 4);
      if (omit) {
        const retriedGate = JSON.parse(
          readFileSync(join(retried.artifactsDir, 'gate-m1-r3.json'), 'utf8')
        );
        expect(
          retriedGate.decision.evidence.filter((line: string) => line.startsWith('B r'))
        ).toEqual([
          'B r4: omitted; remains open',
          'B r5: omitted; remains open',
          'B r6: omitted; remains open',
        ]);
      }
    } finally {
      restore(f);
    }
  },
  120_000
);

const waitFor = async (path: string): Promise<void> => {
  for (const end = Date.now() + 60_000; Date.now() < end; ) {
    if (existsSync(path)) return;
    await Bun.sleep(25);
  }
  throw new Error(`scenario marker timeout: ${path}`);
};

async function nativeGate(f: ScenarioFixture, accept: string, needsScope = false) {
  const planFile = fixturePlan(f.root, f.target, plan => {
    plan.base_ref = 'scenario-target';
    plan.environment = [];
    plan.packages = [
      {
        id: 'p',
        title: 'Scope',
        goal: 'Write scenario.txt',
        scope: { write: ['scenario.txt'] },
        accept: [{ cmd: accept, timeout_s: 5 }],
        risk: 'G1',
        size: 'S',
      },
    ];
  });
  const plan = JSON.parse(readFileSync(planFile, 'utf8')) as Plan;
  const id = '5ce0-0003';
  const branch = `sa/${id}`;
  const delivery = { checkout: f.target, branch: 'scenario-target', head: f.initial };
  const scope = coordModule.runScope({ run_id: id, repo: f.target });
  const who = coordModule.caller();
  coordModule.coord().claim(coordModule.repoScope(f.target), who);
  const controller = coordModule.coord().claim(scope, who).controller;
  const engine = spyOn(coordModule, 'cleanEngine').mockReturnValue(f.initial);
  const gen = (() => {
    try {
      return generate(plan, id, true, undefined, undefined, delivery);
    } finally {
      engine.mockRestore();
    }
  })();
  const yaml = join(gen.dir, '.archon/workflows', gen.workflow, `${gen.workflow}.yaml`);
  const workflow = Bun.YAML.parse(readFileSync(yaml, 'utf8')) as {
    nodes: { id: string; bash?: string; retry?: { max_attempts: number; delay_ms: number } }[];
  };
  const envRetry = workflow.nodes.find(node => node.id === 'environment')?.retry;
  if (envRetry) Object.assign(envRetry, { max_attempts: 1, delay_ms: 1000 });
  if (needsScope) {
    const code = workflow.nodes.find(node => node.id === 'code-p')!;
    const blocked = {
      status: 'blocked',
      error_class: 'scope_violation',
      changed_files: [],
      quick_checks: [],
      notes: 'scope fixture',
      blockers: [],
      unverified: [],
      deviations: [],
      needs: [{ cap: 'scope_decision', why: 'fixture conflict', minimal_ask: 'retry' }],
    };
    code.bash = `if test -f '${join(gen.dir, 'attempts/.packages/p')}'; then
${code.bash}
else
echo '${JSON.stringify(blocked)}'
fi`;
  }
  writeFileSync(yaml, Bun.YAML.stringify(workflow));
  const launch = coordModule
    .coord()
    .mutate(scope, who, () =>
      archonModule.archon(
        [
          'workflow',
          'run',
          gen.workflow,
          '--workflow-source',
          gen.dir,
          '--cwd',
          f.target,
          '--branch',
          branch,
          '--config',
          gen.config,
          '--detach',
          '--json',
        ],
        f.target
      )
    );
  expect(launch.code, launch.err || launch.out).toBe(0);
  const ack = archonModule.lastJson(launch.out);
  const runId = String(ack?.runId);
  mkdirSync(join(f.home, 'runs'), { recursive: true });
  writeFileSync(
    ledgerPath(id),
    JSON.stringify({
      run_id: id,
      archon_run_id: runId,
      repo: f.target,
      branch,
      plan: planFile,
      gen_dir: gen.dir,
      workflow: gen.workflow,
      workflow_hash: gen.engine_hash,
      delivery,
      controller,
    })
  );
  const status = async (expected: string) => {
    for (const end = Date.now() + 45_000; Date.now() < end; ) {
      const run = await getWorkflowRun(loadLedger(id).archon_run_id);
      if (run?.status === expected) return run;
      if (run?.status === 'failed' && expected !== 'failed') {
        const log = String(ack?.logPath);
        const detail = existsSync(log) ? readFileSync(log, 'utf8').slice(-1600) : log;
        throw new Error(`Unexpected native run failure: ${runId} ${detail}`);
      }
      await Bun.sleep(100);
    }
    throw new Error(`Native run did not reach ${expected}: ${runId}`);
  };
  return { id, runId, gen, status };
}

test('scope_decision without files refuses approval and retries coding on the same native run', async () => {
  const f = fixture('S3');
  try {
    const run = await nativeGate(f, 'test -f scenario.txt', true);
    await run.status('paused');
    const paused = archonModule.getRun(run.runId, f.target);
    expect(paused).toMatchObject({ metadata: { wait: { nodeId: 'verify-p' } } });
    const evidence = JSON.parse(readFileSync(join(artifactsOf(paused), 'verify-p.json'), 'utf8'));
    expect(evidence).toMatchObject({ disposition: 'suspend', decision: { reason: 'coder_needs' } });
    expect(evidence.out_of_scope).toEqual([]);
    expect(() => main(['decide', run.id, 'approve'])).toThrow('没有可审批的越界文件');
    expect((await getWorkflowRun(run.runId))?.status).toBe('paused');
    expect(main(['decide', run.id, 'retry'])).toBe(0);
    expect((await run.status('completed')).id).toBe(run.runId);
    expect(readFileSync(join(run.gen.dir, 'attempts/.packages/p'), 'utf8')).toBe('1');
    const events = await createWorkflowStore().listWorkflowEvents(run.runId);
    expect(
      events.filter(e => e.event_type === 'node_completed' && e.step_name === 'code-p')
    ).toHaveLength(2);
  } finally {
    restore(f);
  }
}, 90_000);

test('native environment precheck holds before provider use and retries the frozen workflow', async () => {
  const f = fixture('S3');
  try {
    const executable = join(f.root, 'check-fixture');
    const run = await nativeGate(f, executable);
    await run.status('failed');
    const view = archonModule.getRun(run.runId, f.target);
    expect(classifyRun(loadLedger(run.id), view)).toMatchObject({
      state: 'held:environment',
      node: 'environment',
    });
    const evidence = JSON.parse(readFileSync(join(artifactsOf(view), 'environment.json'), 'utf8'));
    expect(evidence).toMatchObject({ ok: false, failed: ['env-precheck'] });
    expect(evidence.precheck.failures[0].evidence).toContain(`missing executable ${executable}`);
    const store = createWorkflowStore();
    expect(await store.listWorkflowRunNodeSessions(run.runId)).toEqual([]);
    const events = await store.listWorkflowEvents(run.runId);
    expect(
      events.some(
        e =>
          e.event_type === 'provider_event' ||
          (e.event_type === 'node_started' && e.step_name === 'code-p')
      )
    ).toBeFalse();
    expect((await store.getDagResumeSnapshot(run.runId)).tokens).toBeUndefined();
    writeFileSync(executable, '#!/bin/sh\ntest -f scenario.txt\n', { mode: 0o700 });
    expect(main(['decide', run.id, 'retry'])).toBe(0);
    await run.status('completed');
    expect(loadLedger(run.id)).toMatchObject({
      gen_dir: run.gen.dir,
      adoptions: [{ from: run.runId, reason: 'zero_completed' }],
    });
  } finally {
    restore(f);
  }
}, 90_000);

test('DAG selects the repair session and supplies full context when a fork is unavailable or fails', async () => {
  const f = fixture('S3');
  const pack = join(f.root, 'context.md');
  const calls: Record<string, { prompt: string; session?: string }[]> = {};
  const cases = {
    missing: 'no available provider session',
    blank: 'no available provider session',
    provider: 'does not match resolved provider',
    model: 'different requested model',
    fork: 'does not support immutable session forks',
    failed: 'resume_failed_fresh_retry',
  };
  try {
    writeFileSync(pack, 'full context');
    writeFileSync(`${pack}.resume.md`, 'resume delta');
    const result = await runInProcess(f, undefined, undefined, (nodes, deps, dir) => {
      const alternate = 'test-no-fork',
        primary = descriptor.id;
      const providers = deps.providers;
      deps.providers = {
        ...providers,
        get: id =>
          id === alternate ? { ...providers.get(primary)!, id: alternate } : providers.get(id),
      };
      const get = deps.getAgentProvider;
      deps.getAgentProvider = provider => ({
        ...get(provider),
        getType: () => provider,
        getCapabilities: () => ({ ...descriptor.capabilities, sessionFork: provider === primary }),
        async *sendQuery(prompt, _cwd, session, options) {
          const id = options!.nodeConfig!.nodeId!;
          (calls[id] ??= []).push({ prompt: prompt.trim(), session });
          yield {
            type: 'result',
            text: 'ok',
            sessionId: id === 'code-missing' ? undefined : id === 'code-blank' ? ' ' : id,
            ...(session ? { resumed: id !== 'fix-failed' } : {}),
          };
          yield { type: 'settled' };
        },
      });
      writeFileSync(
        join(dir, '.archon/commands/resume-fixture.md'),
        '$$INPUTS.context_node.output.context_pack_path\n'
      );
      const source = (id: string, provider = primary, model = 'default-model') => ({
        id,
        prompt: id,
        context: 'fresh',
        provider,
        model,
      });
      const fix = (id: string, from: string, provider = primary, preferred?: string) => ({
        id,
        command: 'resume-fixture',
        provider,
        model: 'default-model',
        context: { resume: from },
        depends_on: ['pack', from, ...(preferred ? [preferred] : [])],
        retry: { max_attempts: 1, delay_ms: 1000 },
        with: {
          resume_context: '1',
          context_node: 'pack',
          ...(preferred ? { resume_preferred: preferred } : {}),
        },
      });
      nodes.splice(
        0,
        nodes.length,
        {
          id: 'pack',
          bash: `echo '${JSON.stringify({ context_pack_path: pack })}'`,
          output_format: {
            type: 'object',
            properties: { context_pack_path: { type: 'string' } },
            required: ['context_pack_path'],
          },
        },
        source('code-p'),
        source('repair-p'),
        fix('fix-m1-r2', 'code-p', primary, 'repair-p')
      );
      for (const kind of Object.keys(cases)) {
        const id = `code-${kind}`;
        nodes.push(
          source(
            id,
            kind === 'provider' || kind === 'fork' ? alternate : primary,
            kind === 'model' ? 'other-model' : 'default-model'
          )
        );
        nodes.push(fix(`fix-${kind}`, id, kind === 'fork' ? alternate : primary));
      }
    });
    expect(result.terminal.completed).toEqual([result.runId]);
    expect(calls['fix-m1-r2']).toEqual([{ prompt: `${pack}.resume.md`, session: 'repair-p' }]);
    for (const [kind, reason] of Object.entries(cases)) {
      expect(calls[`fix-${kind}`]).toEqual([
        ...(kind === 'failed' ? [{ prompt: `${pack}.resume.md`, session: 'code-failed' }] : []),
        { prompt: pack, session: undefined },
      ]);
      expect(result.events).toContainEqual(
        expect.objectContaining({
          event_type: 'node_session_not_continued',
          step_name: `fix-${kind}`,
          data: expect.objectContaining({
            source_node_id: `code-${kind}`,
            reason: expect.stringContaining(reason),
          }),
        })
      );
    }
  } finally {
    restore(f);
  }
}, 90_000);

const interruptedScenario = async (
  id: 'S10' | 'S14a' | 'S14b' | 'S14c',
  block: {
    node?: string;
    afterCompletedNode?: string;
    accept?: string;
    signal?: NodeJS.Signals;
  } = { node: 'fix-m1-r2' }
) => {
  const root = tmp(),
    ready = join(root, 'ready.json'),
    marker = join(root, 'blocked'),
    output = join(root, 'unused-result.json');
  const child = Bun.spawn([process.execPath, 'test', join(import.meta.dir, 'detached-runner.ts')], {
    env: {
      ...process.env,
      SCENARIO_ID: id,
      SCENARIO_RISK: 'G2',
      SCENARIO_PASS_ROUND: '2',
      SCENARIO_RESULT: output,
      SCENARIO_READY: ready,
      SCENARIO_BLOCK_NODE: block.node,
      SCENARIO_BLOCK_AFTER_COMPLETED_NODE: block.afterCompletedNode,
      SCENARIO_BLOCK_MARKER: marker,
      SCENARIO_ACCEPT: block.accept,
    },
    stdout: 'ignore',
    stderr: 'pipe',
  });
  trackTestChild(child);
  await waitFor(ready);
  for (const end = Date.now() + 60_000; !existsSync(marker) && Date.now() < end; ) {
    if (child.exitCode !== null) {
      const error = await new Response(child.stderr).text();
      throw new Error(
        `scenario executor exited ${String(child.exitCode)} ${readFileSync(ready, 'utf8')} ${existsSync(output) ? readFileSync(output, 'utf8').slice(-2000) : ''}: ${error.slice(-2000)}`
      );
    }
    await Bun.sleep(25);
  }
  if (!existsSync(marker)) {
    child.kill('SIGKILL');
    await child.exited;
    const error = await new Response(child.stderr).text();
    throw new Error(`scenario barrier timeout: ${error.slice(-2000)}`);
  }
  child.kill(block.signal ?? 'SIGKILL');
  await child.exited;
  const state = JSON.parse(readFileSync(ready, 'utf8')) as {
    root: string;
    home: string;
    archonHome: string;
    target: string;
    worker: string;
    initial: string;
    runId: string;
  };
  return { ...state, child, marker };
};

const withInterruptedHome = async <T>(
  state: Awaited<ReturnType<typeof interruptedScenario>>,
  body: () => T | Promise<T>
): Promise<T> => {
  const keys = [
    'HOME',
    'SUPERAGENT_HOME',
    'ARCHON_HOME',
    'SA_SUPERVISOR',
    'SCENARIO_BLOCK_MARKER',
  ] as const;
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const supervisor = join(state.home, 'supervisor.py');
  writeFileSync(
    supervisor,
    "import sys\nprint('scenario-ask' if len(sys.argv) > 1 and sys.argv[1] == 'ask' else 'pending')\n"
  );
  Object.assign(process.env, {
    HOME: state.home,
    SUPERAGENT_HOME: state.home,
    ARCHON_HOME: state.archonHome,
    SA_SUPERVISOR: supervisor,
    SCENARIO_BLOCK_MARKER: state.marker,
  });
  resetDatabase();
  try {
    const snapshot = realpathSync(join(import.meta.dir, '../../..')),
      engine = join(state.home, 'engine');
    mkdirSync(engine, { recursive: true });
    symlinkSync(snapshot, join(engine, 'current'));
    const ledger = loadLedger(state.runId);
    ledger.engine_snapshot = snapshot;
    writeFileSync(ledgerPath(state.runId), JSON.stringify(ledger));
    return await body();
  } finally {
    resetDatabase();
    for (const key of keys) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

test('S3: review repair round binds the executed gate and publishes once', async () => {
  const f = fixture('S3', 2);
  try {
    const result = await runInProcess(f);
    expectOutcome(f, result, {
      terminal: 'completed',
      counts: {
        'review-m1-r1': 1,
        'fix-m1-r2': 1,
        'review-m1-r2': 1,
        'gate-m1-r2': 1,
        'integrate-m1.publish-m1': 1,
      },
      published: true,
    });

    const completedFix = result.events.find(
      event => event.event_type === 'node_completed' && matchesStep(event, 'fix-m1-r2')
    );
    expect(completedFix?.data).toMatchObject({ session_forked: true });
    expect(f.agentPrompts?.['fix-m1-r2']?.[0]).toContain('fix-m1-r2.md.resume.md');
    expectPublishedGate(result, 2);
    expect(
      result.events.some(
        event =>
          event.event_type === 'node_completed' && event.step_name === 'integrate-m1.publish-m1'
      )
    ).toBeTrue();
  } finally {
    restore(f);
  }
}, 90_000);

test('scope request approve completes', async () => {
  const f = scenario({
    id: 'S3',
    risk: 'G1',
    passRound: 1,
    plan: { goal: 'approve scope', accept: 'grep -qx p scope-request.ts' },
    agents: { code: { path: 'scope-request.ts', content: 'unused\n' } },
    expected: { terminal: 'completed', publishCount: 1 },
  });
  const old = process.env.FAKE_CODER_SCENARIO;
  f.fake = true;
  process.env.FAKE_CODER_SCENARIO = 'scope_request';
  try {
    const first = await runInProcess(f);
    const run = await getWorkflowRun(first.runId);
    expect(run).toMatchObject({ status: 'paused', metadata: { wait: { nodeId: 'verify-p' } } });
    const original = archonModule.archon;
    const ledger = loadLedger(first.runId);
    const identity = spyOn(coordModule, 'caller').mockReturnValue(ledger.controller!);
    const transport = spyOn(archonModule, 'archon').mockImplementation((args, ...rest) => {
      if (args[0] === 'workflow' && args[1] === 'get')
        return { code: 0, out: JSON.stringify(run), err: '' };
      if (args[0] === 'workflow' && args[1] === 'resume')
        return { code: 0, out: JSON.stringify({ ok: true, runId: first.runId }), err: '' };
      return original(args, ...rest);
    });
    try {
      expect(main(['decide', first.runId, 'reject'])).toBe(0);
      expect(await getWorkflowRun(first.runId)).toMatchObject({ status: 'paused' });
      expect(main(['decide', first.runId, 'approve'])).toBe(0);
    } finally {
      transport.mockRestore();
      identity.mockRestore();
    }
    expect(existsSync(join(f.home, 'gen', first.runId, 'approvals/human-scope-p.json'))).toBeTrue();
    const resumed = await resumeInProcess(f);
    expect(resumed.terminal.completed).toEqual([first.runId]);
    expect(
      resumed.events.filter(e => e.event_type === 'node_completed' && e.step_name === 'code-p')
    ).toHaveLength(1);
    expect(
      resumed.events.some(
        e => e.event_type === 'node_skipped_prior_success' && e.step_name === 'code-p'
      )
    ).toBeTrue();
  } finally {
    if (old === undefined) delete process.env.FAKE_CODER_SCENARIO;
    else process.env.FAKE_CODER_SCENARIO = old;
    restore(f);
  }
}, 120_000);

test('S4: two detached runs sharing one target each publish exactly once', async () => {
  const root = tmp(),
    target = gitRepo(root);
  sh(
    'git branch -m scenario-target && git config user.name t && git config user.email t@l',
    target
  );
  const lockBarrier = tmp(),
    holdMarker = join(lockBarrier, 'held'),
    holdRelease = join(lockBarrier, 'release'),
    holdClaim = join(lockBarrier, 'claimed'),
    gitWrapper = join(lockBarrier, 'git'),
    realGit = Bun.which('git'),
    commonDir = sh('git rev-parse --path-format=absolute --git-common-dir', target).trim();
  if (!realGit) throw new Error('git unavailable');
  writeFileSync(
    gitWrapper,
    `#!/bin/sh\nif [ -e "$SCENARIO_INTEGRATION_LOCK" ] && [ ! -e "$SCENARIO_HOLD_CLAIM" ]; then\n  : > "$SCENARIO_HOLD_CLAIM"\n  : > "$SCENARIO_HOLD_MARKER"\n  while [ ! -e "$SCENARIO_HOLD_RELEASE" ]; do sleep 0.025; done\nfi\nexec ${JSON.stringify(realGit)} "$@"\n`,
    { mode: 0o755 }
  );
  const run = (suffix: string, holdPublish = false) => {
    const barrier = tmp(),
      output = join(barrier, `s4-${suffix}.json`),
      marker = join(barrier, 'ready'),
      release = join(barrier, 'release');
    const child = trackTestChild(
      Bun.spawn([process.execPath, 'test', join(import.meta.dir, 'detached-runner.ts')], {
        detached: true,
        env: {
          ...process.env,
          SCENARIO_ID: 'S4',
          SCENARIO_TARGET: target,
          SCENARIO_SUFFIX: suffix,
          GIT_AUTHOR_DATE: suffix === 'a' ? '2000-01-01T00:00:00Z' : '2000-01-01T00:00:01Z',
          SCENARIO_RESULT: output,
          SCENARIO_BLOCK_AFTER_COMPLETED_NODE: 'integrate-m1.integration-ready-m1',
          SCENARIO_BLOCK_MARKER: marker,
          SCENARIO_BLOCK_RELEASE: release,
          ...(holdPublish
            ? {
                PATH: `${lockBarrier}:${process.env.PATH ?? ''}`,
                SCENARIO_INTEGRATION_LOCK: integrationLockPath(commonDir, 'scenario-target'),
                SCENARIO_HOLD_CLAIM: holdClaim,
                SCENARIO_HOLD_MARKER: holdMarker,
                SCENARIO_HOLD_RELEASE: holdRelease,
              }
            : {}),
        },
        stdout: 'ignore',
        stderr: 'pipe',
      }),
      true
    );
    const result = Promise.all([child.exited, new Response(child.stderr).text()]).then(
      ([code, error]) => {
        expect(code, error).toBe(0);
        return JSON.parse(readFileSync(output, 'utf8')) as {
          failures: Array<{ step: string | null; data: unknown }>;
          receipt: { status: string };
          terminal: { completed: string[]; failed: string[] };
        };
      }
    );
    return { marker, release, result };
  };
  const runs = [run('a', true), run('b')];
  await Promise.all(runs.map(value => waitFor(value.marker)));
  writeFileSync(runs[0]!.release, 'release');
  await waitFor(holdMarker);
  writeFileSync(runs[1]!.release, 'release');
  await Bun.sleep(2500);
  writeFileSync(holdRelease, 'release');
  const results = await Promise.all(runs.map(value => value.result));
  for (const result of results) {
    expect(result.terminal, JSON.stringify(result.failures)).toEqual({
      completed: ['5ce0-0004'],
      failed: [],
    });
    expect(result.receipt.status).toBe('published');
  }
}, 180_000);

test('target advanced between sync and sync-review is excluded from package scope', async () => {
  const f = fixture('S4'),
    publisher = join(f.root, 'publisher');
  try {
    f.spec.agents.code = { path: 'b.ts', content: 'b\n' };
    f.spec.plan.accept = 'test "$(cat b.ts)" = b';
    sh(`git worktree add -qb scenario-publisher '${publisher}' scenario-target`, f.target);
    writeFileSync(join(publisher, 'a.ts'), 'a\n');
    sh('git add a.ts && git commit -qm publish-a', publisher);
    f.targetAdvanceAfterInitialSync = sh('git rev-parse HEAD', publisher).trim();

    const result = await runInProcess(f);
    const diff = JSON.parse(readFileSync(join(result.artifactsDir, 'diff-m1-r1.json'), 'utf8'));
    expect(diff.out_of_scope).toEqual([]);
    expectOutcome(f, result, {
      terminal: 'completed',
      counts: { 'diff-m1-r1': 1, 'integrate-m1.publish-m1': 1 },
      published: true,
    });
  } finally {
    restore(f);
  }
}, 90_000);

test('S5/S7/S9/S10: generated scenarios use executor facts, never local counters', async () => {
  for (const id of ['S5', 'S7', 'S9', 'S10'] as const) {
    const f = fixture(id);
    try {
      const result = await runInProcess(f);
      expectOutcome(f, result, {
        terminal: 'completed',
        counts: { 'code-p': 1, 'gate-m1-r1': 1, 'integrate-m1.publish-m1': 1 },
        published: true,
      });
      if (id === 'S5')
        expect(
          result.events.some(
            event =>
              event.event_type === 'node_completed' && event.step_name === 'resolve-sync-review-m1'
          )
        ).toBeTrue();
      if (id === 'S10') {
        expect(
          result.events.some(
            event => event.event_type === 'node_completed' && event.step_name === 'code-p2'
          )
        ).toBeTrue();
        expect(
          result.events.some(
            event =>
              event.event_type === 'node_completed' && event.step_name === 'integrate-m2.publish-m2'
          )
        ).toBeTrue();
      }
    } finally {
      restore(f);
    }
  }
}, 300_000);

test.each(['ordinary-commit', 'still-conflicting'] as const)(
  'S5 sync ready after resolver done (%s)',
  async resolution => {
    const f = fixture('S5');
    f.syncResolution = resolution;
    try {
      const result = await runInProcess(f);
      const ready = 'sync-review-m1-ready';
      const { target_tip: tip, status } = JSON.parse(
        readFileSync(join(result.artifactsDir, 'sync-review-m1.json'), 'utf8')
      );
      const head = sh('git rev-parse HEAD', f.worker).trim();
      expect(status).toBe('conflict');
      expect(f.agentCalls?.['resolve-sync-review-m1']).toBe(1);
      expect(sh('git status --porcelain', f.worker)).toBe('');
      if (resolution === 'ordinary-commit') {
        expect(result.terminal.completed).toEqual([result.runId]);
        expect(sh('git rev-parse HEAD^2', f.worker).trim()).toBe(tip);
        const accepted = JSON.parse(
          readFileSync(join(result.artifactsDir, 'diff-m1-r1.json'), 'utf8')
        );
        expect(accepted.head).toBe(head);
      } else {
        expect(result.terminal.failed).toEqual([result.runId]);
        const failure = JSON.stringify(
          result.events.find(e => e.event_type === 'node_failed' && e.step_name === ready)?.data
        );
        expect(failure).toContain(`target_tip=${tip} 不在 HEAD=${head} 祖先链上`);
        expect(failure).toContain(`git merge --no-edit ${tip}`);
        expect(failure).toContain('exit=1');
        expect(failure).toContain('stdout:');
        expect(failure).toContain('stderr:');
      }
    } finally {
      restore(f);
    }
  },
  90_000
);

test.each([
  ['S18', 'G2', 2],
  ['S19', 'G1', 0],
] as const)(
  '%s: integration resync conflict resolves, rechecks, and publishes',
  async (id, risk, reviews) => {
    const f = scenario({
      id,
      risk,
      passRound: 1,
      plan: {
        goal: `${id} resync conflict`,
        accept: `test "$(cat scenario.txt)" = ${id}`,
        ...(id === 'S18' ? { reviewReason: 'S18 exercises resync review repair' } : {}),
      },
      agents: { code: { path: 'scenario.txt', content: `${id}\n` } },
      expected: { terminal: 'completed', publishCount: 1 },
    });
    try {
      const result = await runInProcess(f);
      expectOutcome(f, result, {
        terminal: 'completed',
        counts: {
          'integrate-m1.resolve-resync-m1': 1,
          'integrate-m1.diff-resync-m1-r1': id === 'S18' ? 2 : 1,
          'integrate-m1.review-resync-m1-r1': id === 'S18' ? 2 : 0,
          'integrate-m1.fix-resync-m1-r2': reviews > 1 ? 1 : 0,
          'integrate-m1.diff-resync-m1-r2': reviews > 1 ? 1 : 0,
          'integrate-m1.review-resync-m1-r2': reviews > 1 ? 1 : 0,
          'integrate-m1.publish-m1': id === 'S18' ? 2 : 1,
        },
        published: true,
      });
      expect(readFileSync(join(f.worker, 'scenario.txt'), 'utf8')).toBe(`${id}\n`);
      expect(existsSync(join(result.artifactsDir, 'gate-m1-rresync1.json'))).toBeTrue();
      expect(existsSync(join(result.artifactsDir, 'gate-m1-rresync2.json'))).toBe(reviews > 1);
    } finally {
      restore(f);
    }
  },
  120_000
);

const repairableResync = (id: 'S20' | 'S21', accept: string) =>
  // prettier-ignore
  scenario({
    id, risk: 'G1', passRound: 1, plan: { goal: id, accept },
    agents: { code: { path: 'scenario.txt', content: `${id}\n` } },
    expected: { terminal: 'completed', publishCount: 1 } });

test('S20: failed post-resync acceptance enters fix and then publishes', async () => {
  const f = repairableResync(
    'S20',
    'test "$(cat scenario.txt)" = S20 && { test ! -e require-fix.txt || test -e fix.txt; }'
  );
  try {
    const result = await runInProcess(f);
    expectOutcome(f, result, {
      terminal: 'completed',
      counts: {
        'integrate-m1.diff-resync-m1-r1': 1,
        'integrate-m1.fix-resync-m1-r2': 1,
        'integrate-m1.diff-resync-m1-r2': 1,
        'integrate-m1.publish-m1': 1,
      },
      published: true,
    });
  } finally {
    restore(f);
  }
}, 120_000);

test('S21: blocked resync resolve is typed and decide retry advances it', async () => {
  const f = repairableResync('S21', 'test "$(cat scenario.txt)" = S21');
  try {
    const first = await runInProcess(f);
    expect(first.terminal.failed).toEqual([first.runId]);
    expect(retryScenario(f, first, { package: false })).toBe('held:gate');
    const retried = await resumeInProcess(f);
    expect(retried.terminal.completed).toEqual([first.runId]);
    expect(
      retried.events.filter(
        event =>
          event.event_type === 'node_completed' &&
          event.step_name === 'integrate-m1.resolve-resync-m1'
      )
    ).toHaveLength(2);
    expect(existsSync(join(retried.artifactsDir, 'publish-m1.json'))).toBeTrue();
  } finally {
    restore(f);
  }
}, 120_000);

test('S6/S13: acceptance regression and stale coordination ownership block publish', async () => {
  for (const id of ['S6', 'S13'] as const) {
    const f = fixture(id);
    try {
      const result = await runInProcess(f);
      expectOutcome(f, result, {
        terminal: 'failed',
        counts: { 'integrate-m1.publish-m1': 0 },
        published: false,
      });
      expect(result.events.some(event => event.event_type === 'node_failed')).toBeTrue();
      if (id === 'S6')
        expect(
          result.events.some(
            event =>
              event.event_type === 'node_failed' &&
              matchesStep(event, 'integrate-m1.diff-resync-m1-r1')
          )
        ).toBeTrue();
    } finally {
      restore(f);
    }
  }
}, 90_000);

test('S16: restarted controller claims, reauthorizes and publishes through real executors', async () => {
  const f = fixture('S16');
  try {
    const result = await runInProcess(f);
    expectOutcome(f, result, {
      terminal: 'completed',
      counts: { 'integrate-m1.publish-m1': 1 },
      published: true,
    });
  } finally {
    restore(f);
  }
}, 90_000);

test('S8: changing diff evidence between review and gate fails closed', async () => {
  const f = fixture('S8');
  try {
    const result = await runInProcess(f);
    expectOutcome(f, result, {
      terminal: 'failed',
      counts: { 'review-m1-r1': 1, 'integrate-m1.publish-m1': 0 },
      published: false,
    });
    expect(
      result.events.some(
        event => event.event_type === 'node_failed' && matchesStep(event, 'gate-m1-r1')
      )
    ).toBeTrue();
  } finally {
    restore(f);
  }
}, 90_000);

const retryInterruptedCheck = async (hint?: string) => {
  const accept =
    'if test ! -e "$SCENARIO_BLOCK_MARKER"; then touch "$SCENARIO_BLOCK_MARKER"; sleep 60; fi; grep -qx S14a scenario.txt';
  const state = await interruptedScenario('S14a', { node: undefined, accept, signal: 'SIGTERM' });
  return withInterruptedHome(state, async () => {
    await failWorkflowRun(state.runId, 'interrupted', {
      exitReason: 'process_terminated',
      signal: 'SIGTERM',
    });
    const ledger = loadLedger(state.runId),
      original = archonModule.archon;
    const view = {
      id: state.runId,
      status: 'failed' as const,
      working_path: state.worker,
      output_root: state.archonHome,
      nodes: [
        { nodeId: 'code-p', state: 'completed' as const },
        { nodeId: 'verify-p', state: 'failed' as const },
      ],
    };
    const identity = spyOn(coordModule, 'caller').mockReturnValue(ledger.controller!);
    const resume = spyOn(archonModule, 'archon').mockImplementation((args, cwd, input, timeout) =>
      args[0] === 'workflow' && args[1] === 'get'
        ? { code: 0, out: JSON.stringify(view), err: '' }
        : args[0] === 'workflow' && args[1] === 'resume'
          ? { code: 0, out: JSON.stringify({ ok: true, runId: state.runId }), err: '' }
          : original(args, cwd, input, timeout)
    );
    try {
      expect(
        main(['decide', state.runId, 'retry', ...(hint ? ['--pkg', 'p', '--hint', hint] : [])])
      ).toBe(0);
    } finally {
      resume.mockRestore();
      identity.mockRestore();
    }
    const attempt = join(state.home, 'gen', state.runId, 'attempts/.packages/p');
    const f: ScenarioFixture = {
      ...state,
      saved: { ...process.env },
      roles: [],
      spec: {
        id: 'S14a',
        risk: 'G2',
        passRound: 1,
        plan: { goal: 'retry interrupted verify', accept },
        agents: { code: { path: 'scenario.txt', content: `S14a\n${hint ?? ''}` } },
        expected: { terminal: 'completed', publishCount: 1 },
      },
    };
    const result = await resumeInProcess(f);
    return { f, result, attempt: existsSync(attempt) ? readFileSync(attempt, 'utf8') : '0' };
  });
};

test('interrupted check retry keeps coder cache', async () => {
  const { f, result, attempt } = await retryInterruptedCheck();
  expect(attempt).toBe('0');
  expect(f.agentCalls?.['code-p']).toBeUndefined();
  expect(result.terminal.completed).toEqual([result.runId]);
  expect(
    result.events.some(
      e => e.event_type === 'node_skipped_prior_success' && e.step_name === 'code-p'
    )
  ).toBeTrue();
  expect(
    result.events.some(e => e.event_type === 'node_completed' && e.step_name === 'verify-p')
  ).toBeTrue();
}, 120_000);

test('interrupted check retry with hint reruns coder', async () => {
  const hint = 'unique-retry-hint',
    { f, result, attempt } = await retryInterruptedCheck(hint);
  expect(attempt).toBe('1');
  expect(f.agentCalls?.['code-p']).toBe(1);
  expect(
    result.events.filter(e => e.event_type === 'node_completed' && e.step_name === 'code-p')
  ).toHaveLength(2);
  const prompt = f.agentPrompts?.['code-p']?.at(-1) ?? '',
    context = /^上下文文件：(.+)$/m.exec(prompt)?.[1] ?? '';
  expect(readFileSync(context, 'utf8')).toContain(`## hint p\n${hint}`);
  expect(readFileSync(join(f.home, 'gen', result.runId, 'hints/p.md'), 'utf8')).toBe(`${hint}\n`);
}, 120_000);

test('S10: resume after m1 publishes and m2 advances HEAD', async () => {
  const state = await interruptedScenario('S10', { afterCompletedNode: 'code-p2' });
  await withInterruptedHome(state, async () => {
    const artifacts = join(state.archonHome, 'artifacts', 'runs', state.runId);
    const receipt = JSON.parse(readFileSync(join(artifacts, 'publish-m1.json'), 'utf8'));
    expect(sh('git rev-parse HEAD', state.worker).trim()).not.toBe(receipt.integrated);
    for (const round of ['r1', 'r2']) {
      const gate = JSON.parse(readFileSync(join(artifacts, `gate-m1-${round}.json`), 'utf8'));
      const pointer = JSON.parse(
        readFileSync(join(artifacts, `review-m1-${round}.context.json`), 'utf8')
      );
      expect(JSON.parse(readFileSync(pointer.path, 'utf8')).refs.head).toBe(gate.reviewed_head);
    }
    const resync = JSON.parse(
      readFileSync(join(artifacts, 'review-resync-m1-r1.context.json'), 'utf8')
    );
    expect(JSON.parse(readFileSync(resync.path, 'utf8'))).toMatchObject({
      node: 'review-m1-r1',
      refs: { head: receipt.integrated },
    });
    await failWorkflowRun(state.runId, 'interrupted', { exitReason: 'process_terminated' });
    const result = await resumeInProcess({
      ...state,
      saved: { ...process.env },
      roles: [],
      spec: {
        id: 'S10',
        risk: 'G2',
        passRound: 2,
        plan: { goal: 'Resume the second milestone', accept: 'grep -qx S10 scenario.txt' },
        agents: { code: { path: 'scenario.txt', content: 'S10\n' } },
        expected: { terminal: 'completed', publishCount: 1 },
      },
    });
    expect(result.terminal.completed).toEqual([state.runId]);
    for (const [step, count] of Object.entries({
      'attempt-m1': 1,
      'package-attempt-p': 1,
      'code-p': 1,
      'review-context-m1-r2': 1,
      'review-m1-r1': 1,
      'review-m1-r2': 1,
      'integrate-m1.publish-m1': 1,
      'integrate-m2.publish-m2': 1,
    }))
      expect(
        result.events.filter(e => e.event_type === 'node_completed' && matchesStep(e, step)),
        step
      ).toHaveLength(count);
  });
}, 120_000);

test('S14a: kill after durable fix completion, tick recovery, and publish without replay', async () => {
  const state = await interruptedScenario('S14a', { afterCompletedNode: 'fix-m1-r2' });
  await withInterruptedHome(state, async () => {
    const original = archonModule.archon;
    const launch = spyOn(archonModule, 'archon').mockImplementation((args, cwd, input, timeout) =>
      args[0] === 'workflow' && args[1] === 'resume'
        ? { code: 0, out: JSON.stringify({ ok: true, runId: state.runId }), err: '' }
        : original(args, cwd, input, timeout)
    );
    try {
      const tick = superviseTick({ runs: [state.runId], noGlobal: true });
      expect(tick).toMatchObject({
        actions: [{ run_id: state.runId, action: 'auto_recover', ok: true }],
      });
    } finally {
      launch.mockRestore();
    }
    const f: ScenarioFixture = {
      root: state.root,
      home: state.home,
      archonHome: state.archonHome,
      target: state.target,
      worker: state.worker,
      initial: sh('git rev-parse scenario-target', state.target).trim(),
      saved: { ...process.env },
      roles: [],
      spec: {
        id: 'S14a',
        risk: 'G2',
        passRound: 2,
        plan: {
          goal: 'S14a generated delivery recovers after a persisted fix',
          accept: 'test "$(cat scenario.txt)" = S14a',
        },
        agents: { code: { path: 'scenario.txt', content: 'S14a\n' } },
        expected: { terminal: 'completed', publishCount: 1 },
      },
    };
    const result = await resumeInProcess(f);
    expectOutcome(f, result, {
      terminal: 'completed',
      counts: {
        'fix-m1-r2': 1,
        'review-m1-r2': 1,
        'gate-m1-r2': 1,
        'integrate-m1.publish-m1': 1,
      },
      published: true,
    });
    expectPublishedGate(result, 2);
  });
}, 120_000);

test('S14b: killing a real executor during fix holds effects_unknown without replay', async () => {
  const state = await interruptedScenario('S14b');
  await withInterruptedHome(state, () => {
    const result = superviseTick({ runs: [state.runId], noGlobal: true });
    expect(result).toMatchObject({
      actions: [{ run_id: state.runId, action: 'ask', reason: 'auto_recover', ok: true }],
    });
    expect(loadLedger(state.runId).auto_recover_paused).toBe('effects_unknown');
    expect(
      loadLedger(state.runId).intervention_events?.filter(e => e.action === 'auto_recover')
    ).toHaveLength(1);
    const db = new Database(join(state.archonHome, 'archon.db'), { readonly: true });
    try {
      expect(
        db
          .query<
            { n: number },
            [string, string]
          >("select count(*) as n from remote_agent_workflow_events where workflow_run_id = ? and event_type = 'node_completed' and step_name = ?")
          .get(state.runId, 'review-loop-m1.fix-m1')?.n
      ).toBe(0);
    } finally {
      db.close();
    }
  });
}, 120_000);

test('S14c: a reused owner pid on a real generated run performs zero recovery', async () => {
  const state = await interruptedScenario('S14c');
  await withInterruptedHome(state, () => {
    const db = new Database(join(state.archonHome, 'archon.db'));
    try {
      const row = db
        .query<
          { metadata: string },
          [string]
        >('select metadata from remote_agent_workflow_runs where id = ?')
        .get(state.runId);
      const metadata = JSON.parse(row?.metadata ?? '{}') as Record<string, unknown>;
      metadata.execution_owner = { host: hostname(), pid: process.pid };
      db.query(
        'update remote_agent_workflow_runs set started_at = ?, metadata = ? where id = ?'
      ).run('2020-01-01T00:00:00.000Z', JSON.stringify(metadata), state.runId);
    } finally {
      db.close();
    }
    const result = superviseTick({ runs: [state.runId], noGlobal: true });
    expect(result).toMatchObject({
      actions: [
        {
          run_id: state.runId,
          action: 'none',
          state: 'held:owner_unknown',
          held: true,
          ok: false,
        },
      ],
    });
    expect(loadLedger(state.runId).intervention_events).toBeUndefined();
  });
}, 120_000);

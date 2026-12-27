import { expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixturePlan, gitRepo, sh, tmp, trackTestChild } from '../helpers';
import { getWorkflowRun } from '@archon/core/db/workflows';
import { artifactsOf, classifyRun, loadLedger, ledgerPath, main } from '../../src/cli';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import * as archonModule from '../../src/archon';
import * as coordModule from '../../src/coord';
import { integrationLockPath } from '../../src/integration';
import { generate } from '../../src/generate';
import type { Plan } from '../../src/plan';
import {
  descriptor,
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

const waitFor = async (path: string): Promise<void> => {
  for (const end = Date.now() + 60_000; Date.now() < end; ) {
    if (existsSync(path)) return;
    await Bun.sleep(25);
  }
  throw new Error(`scenario marker timeout: ${path}`);
};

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

test('scope_decision without files advances and completes on the same native run', async () => {
  const f = fixture('S3');
  try {
    const run = await nativeGate(f, 'test -f scenario.txt');
    const completed = await run.status('completed');
    const evidence = JSON.parse(
      readFileSync(
        join(artifactsOf(archonModule.getRun(completed.id, f.target)), 'verify-p.json'),
        'utf8'
      )
    );
    expect(evidence).toMatchObject({ disposition: 'advance' });
    expect(evidence.out_of_scope).toEqual([]);
    const events = await createWorkflowStore().listWorkflowEvents(run.runId);
    expect(
      events.filter(e => e.event_type === 'node_completed' && e.step_name === 'code-p')
    ).toHaveLength(1);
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
    expect(first.terminal.completed).toEqual([first.runId]);
    const audit = JSON.parse(readFileSync(join(first.artifactsDir, 'verify-p.json'), 'utf8'));
    expect(audit).toMatchObject({ out_of_scope: ['scope-request.test.ts'] });
    expect(
      first.events.filter(e => e.event_type === 'node_completed' && e.step_name === 'code-p')
    ).toHaveLength(1);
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

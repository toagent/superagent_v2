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
import { sh, tmp, trackTestChild } from '../helpers';
import { resetDatabase } from '@archon/core/db/connection';
import { failWorkflowRun } from '@archon/core/db/workflows';
import { superviseTick, loadLedger, ledgerPath, main } from '../../src/cli';
import * as archonModule from '../../src/archon';
import * as coordModule from '../../src/coord';
import {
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

const waitFor = async (path: string): Promise<void> => {
  for (const end = Date.now() + 60_000; Date.now() < end; ) {
    if (existsSync(path)) return;
    await Bun.sleep(25);
  }
  throw new Error(`scenario marker timeout: ${path}`);
};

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

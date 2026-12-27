import { expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sh } from '../helpers';
import {
  expectOutcome,
  expectPublishedGate,
  matchesStep,
  restore,
  runInProcess,
  scenario,
  type ScenarioId,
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

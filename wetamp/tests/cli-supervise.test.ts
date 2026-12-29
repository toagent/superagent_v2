import * as relayQuotaModule from '../src/relay-quota';
import type { RunView } from '../src/archon';

import { describe, expect, spyOn, test } from 'bun:test';

import * as coordModule from '../src/coord';

import * as saCheck from '../templates/.archon/scripts/sa-check';
import { Database } from 'bun:sqlite';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

import * as fs from 'node:fs';
import * as archonMod from '../src/archon';
import * as cliMod from '../src/cli';
import { lastActivity } from '../src/cli-classify';

import * as boardData from '../src/board/data';

import {
  classifyRun,
  EXIT,
  ledgerPath,
  loadLedger,
  maintenanceTick,
  main,
  superviseTickCli,
  type Hold,
  type Ledger,
} from '../src/cli';
import { loadTiers, WETAMP } from '../src/config';

import { generate } from '../src/generate';
import { type Plan } from '../src/plan';
import { detailOf } from '../src/board/detail';
import { rowOf, type Snapshot } from '../src/board/data';
import { fixturePlan, tmp } from './helpers';
import { fixtureOptions } from './fixtures/archon-stub';
import { nativeSpawnSync } from './preload';
import { continuationOnCurrent } from '../src/engine';
import { Reclaimer, reclaimTick } from '../src/reclaim';

import {
  BIN,
  activateEngineFixture,
  captured,
  eventually,
  fastGenerate,
  featureRepo,
  fixtureSpies,
  generatorModule,
  humanWait,
  LOST,
  revisionDb,
  run,
  runsDb,
  stub,
} from './cli-harness';

test('supervise tick wakes all four native due continuation classes', () => {
  const s = stub([run('running')]);
  const ids = ['timed', 'event', 'scheduled', 'retry'];
  for (const [index, id] of ids.entries())
    writeFileSync(
      ledgerPath(`sa${index + 1}`),
      JSON.stringify({ ...s.ledger, run_id: `sa${index + 1}`, archon_run_id: id })
    );
  s.due.mockReturnValue(ids);
  const snapshot = spyOn(archonMod, 'getRun').mockImplementation(id => ({ ...run('running'), id }));
  try {
    expect(captured(() => main(['supervise-tick'])).code).toBe(0);
    expect(s.calls().filter(call => call.startsWith('workflow wake'))).toHaveLength(4);
    expect(s.due).toHaveBeenCalledTimes(1);
  } finally {
    snapshot.mockRestore();
  }
});

test('supervise tick starts no wakes when native due query is empty', () => {
  const s = stub([run('running')]);
  s.due.mockReturnValue([]);
  expect(captured(() => main(['supervise-tick'])).code).toBe(0);
  expect(s.calls().filter(call => call.startsWith('workflow wake'))).toHaveLength(0);
});

test('supervise tick reports due query errors without waking', () => {
  const s = stub([run('running')]);
  s.due.mockImplementation(() => {
    throw new Error('due query unavailable');
  });
  const result = captured(() => main(['supervise-tick']));
  expect(result.code).toBe(1);
  expect(JSON.parse(result.out).actions).toContainEqual({
    run_id: 'continuations',
    action: 'error',
    ok: false,
    error: 'due query unavailable',
  });
  expect(s.calls().filter(call => call.startsWith('workflow wake'))).toHaveLength(0);
});

describe('supervise-tick (archon + supervisor stubs)', () => {
  const syncDecisions = async () => ({ accepted: 0, ignored: 0, failed: 0 });
  const publishDecisions = async () => undefined;
  const supervised = (
    refresh?: () => Promise<unknown>,
    sync?: (snapshot: Snapshot) => Promise<unknown>
  ): Promise<number> =>
    superviseTickCli(
      refresh,
      sync,
      {},
      undefined,
      undefined,
      undefined,
      syncDecisions,
      publishDecisions
    );
  test('fast tick excludes cleanup and maintenance retains cleanup tasks', () => {
    const s = stub([run('completed')]);
    s.gc.mockReturnValue([
      { run_id: 'old', object: 'run', action: 'skipped', reason: 'retained' },
      { run_id: 'gone', object: 'run', action: 'removed', reason: 'terminal' },
    ]);
    s.scratch.mockReturnValue([
      { path: '/tmp/kept', action: 'skipped', reason: 'live' },
      { path: '/tmp/gone', action: 'removed', reason: 'exited' },
    ]);
    const { code, out } = captured(() => main(['supervise-tick'])),
      result = JSON.parse(out);
    expect(code).toBe(0);
    expect(out.split('\n')).toHaveLength(1);
    expect(result).toMatchObject({
      actions: [],
      skipped_terminal: 0,
      gc: [],
      scratch: [],
      gc_skipped: 0,
      scratch_skipped: 0,
    });
    maintenanceTick(join(s.root, 'home'), {
      memory: () => undefined,
      gc: s.gc,
      scratch: s.scratch,
    });
    expect(s.gc).toHaveBeenCalledTimes(1);
    expect(s.scratch).toHaveBeenCalledTimes(1);
  });
  test('terminal cache skips unchanged runs and invalidates on ledger or revision changes', () => {
    const s = stub([run('completed')]),
      db = revisionDb();
    s.due.mockReturnValue([]);
    const gets = () => s.calls().filter(call => call.startsWith('workflow get r')).length;
    expect(cliMod.superviseTick()).toMatchObject({ skipped_terminal: 0 });
    expect(cliMod.superviseTick()).toMatchObject({ skipped_terminal: 1 });
    expect(gets()).toBe(1);
    writeFileSync(ledgerPath('sa1'), JSON.stringify({ ...s.ledger, transcript: 'changed' }));
    expect(cliMod.superviseTick()).toMatchObject({ skipped_terminal: 0 });
    expect(cliMod.superviseTick()).toMatchObject({ skipped_terminal: 1 });
    db.run("update remote_agent_workflow_runs set last_activity_at = 'changed' where id = 'r'");
    expect(cliMod.superviseTick()).toMatchObject({ skipped_terminal: 0 });
    expect(gets()).toBe(3);
    db.close();
  });
  test('gate episode uses node start, renders P24 fields, and sends the final result to its initiator', () => {
    const gate = (last: string, startedAt = '2026-11-01T01:00:00.000Z'): RunView =>
      run('paused', {
        last_activity_at: last,
        metadata: { approval: { nodeId: 'human-m2', pauseId: 'p1' } },
        nodes: [{ nodeId: 'human-m2', state: 'running', startedAt }],
      });
    const s = stub([gate('first'), gate('changed', '2026-11-01T02:00:00.000Z')]);
    s.due.mockReturnValue([]);
    s.ledger.launcher = {
      ...coordModule.caller(),
      client: 'codex',
      tty: null,
      cwd: s.root,
    };
    writeFileSync(ledgerPath('sa1'), JSON.stringify(s.ledger));
    writeFileSync(
      join(s.ledger.gen_dir, 'plan.json'),
      JSON.stringify({ packages: [{ id: 'core', title: '核心包', goal: '完成门禁' }] })
    );
    cliMod.superviseTick();
    const path = join(s.root, 'home', 'asks.json'),
      first = JSON.parse(readFileSync(path, 'utf8'));
    const key = Object.keys(first)[0],
      ask = first[key];
    expect(key).toBe(
      `sa1:signoff:${new Bun.CryptoHasher('sha256').update('human-m2@2026-11-01T01:00:00.000Z').digest('hex').slice(0, 16)}`
    );
    const ntfy = JSON.parse(readFileSync(join(s.root, 'home', 'ntfy/state.json'), 'utf8'));
    expect(ntfy.decisions[ask.id]).toMatchObject({
      project: s.root.split('/').at(-1),
      headline: '是否批准签收并续跑？',
      purpose: '核心包：完成门禁',
    });
    cliMod.superviseTick();
    const migrated = JSON.parse(readFileSync(path, 'utf8')),
      currentKey = Object.keys(migrated).find(candidate => candidate !== key)!;
    expect(migrated[currentKey]).toMatchObject({ id: ask.id, legacy_key: key });
    expect(
      Object.keys(
        JSON.parse(readFileSync(join(s.root, 'home', 'ntfy/state.json'), 'utf8')).decisions
      )
    ).toHaveLength(1);
    migrated[currentKey].status = 'yes';
    writeFileSync(path, JSON.stringify(migrated));
    const result = JSON.parse(captured(() => main(['supervise-tick'])).out);
    expect(result.actions[0]).toMatchObject({ action: 'approve', ok: true });
    const after = JSON.parse(readFileSync(path, 'utf8'));
    expect(after[currentKey]).not.toHaveProperty('stale_answer');
    const alert = JSON.parse(
      readFileSync(join(s.root, 'home', 'ntfy/state.json'), 'utf8')
    ).alerts.at(-1);
    expect(alert).toMatchObject({
      title: expect.stringContaining('已执行｜'),
      priority: 2,
      tags: ['green_circle'],
    });
    expect(alert.message).toContain('已批准签收，run继续（当前节点human-m2）');
    expect(
      coordModule
        .coord()
        .inbox(s.ledger.launcher!, true)
        .some(message => message.body.includes('已执行'))
    ).toBe(true);
  });
  // prettier-ignore
  test('a refused gate action does not publish or occupy the final initiator receipt', () => {
    const lost = run('running', { metadata: { execution_owner: LOST } }); const s = stub([lost]); s.due.mockReturnValue([]); runsDb(LOST); s.ledger.launcher = { ...coordModule.caller(), client: 'codex', tty: null, cwd: s.root }; writeFileSync(ledgerPath('sa1'), JSON.stringify({ ...s.ledger, auto_recover_paused: 'effects_unknown' })); fixtureOptions(s.dir, { resumeReply: { ok: false, error: 'resume changed' } });
    cliMod.superviseTick(); const path = join(s.root, 'home', 'asks.json'), asks = JSON.parse(readFileSync(path, 'utf8')), key = Object.keys(asks)[0]; asks[key].status = 'yes'; writeFileSync(path, JSON.stringify(asks));
    expect(JSON.parse(captured(() => main(['supervise-tick'])).out).actions[0]).toMatchObject({ action: 'resume', ok: false });
    expect(JSON.parse(readFileSync(path, 'utf8'))[key]).not.toHaveProperty('receipt'); expect(coordModule.coord().inbox(s.ledger.launcher!, true).some(message => message.source === asks[key].id)).toBe(false);
  });
  // prettier-ignore
  test('approval occurrences and owner-loss snapshots create stable ask episodes', () => {
    const approval = stub([run('paused', { metadata: { approval: { nodeId: 'review', pauseId: 'p1' } } })]); approval.due.mockReturnValue([]); const approvalTick = cliMod.superviseTick();
    expect('actions' in approvalTick ? approvalTick.actions[0] : approvalTick).toMatchObject({ action: 'ask', ok: true }); const lost = stub([run('running', { metadata: { execution_owner: LOST } })]);
    lost.due.mockReturnValue([]); runsDb(LOST); writeFileSync(ledgerPath('sa1'), JSON.stringify({ ...lost.ledger, auto_recover_paused: 'effects_unknown' }));
    const recoveryTick = cliMod.superviseTick();
    expect('actions' in recoveryTick ? recoveryTick.actions[0] : recoveryTick).toMatchObject({ action: 'ask', ok: true });
  });
  test('failed runs settle only without a future deadline', () => {
    const s = stub([run('failed')]),
      db = revisionDb();
    s.due.mockReturnValue([]);
    expect(cliMod.superviseTick()).toMatchObject({ skipped_terminal: 0 });
    expect(cliMod.superviseTick()).toMatchObject({ skipped_terminal: 1 });
    writeFileSync(
      join(s.ledger.gen_dir, 'plan.json'),
      JSON.stringify({ packages: [], deadline: '2099-01-01T00:00:00.000Z' })
    );
    writeFileSync(ledgerPath('sa1'), JSON.stringify({ ...s.ledger, transcript: 'changed' }));
    expect(cliMod.superviseTick()).toMatchObject({ skipped_terminal: 0 });
    expect(cliMod.superviseTick()).toMatchObject({ skipped_terminal: 0 });
    db.close();
  });
  test('unchanged permanent errors are counted until their ledger input changes', () => {
    const s = stub([run('completed')]),
      path = ledgerPath('sa1');
    writeFileSync(path, JSON.stringify({ ...s.ledger, controller: undefined }));
    expect(captured(() => main(['supervise-tick'])).code).toBe(1);
    const repeated = captured(() => main(['supervise-tick']));
    expect(repeated.code).toBe(0);
    expect(JSON.parse(repeated.out)).toMatchObject({ actions: [], repeated_errors: 1 });
    writeFileSync(
      path,
      JSON.stringify({ ...s.ledger, controller: undefined, transcript: 'changed' })
    );
    expect(captured(() => main(['supervise-tick']))).toMatchObject({ code: 1 });
    writeFileSync(path, JSON.stringify(s.ledger));
    expect(captured(() => main(['supervise-tick'])).code).toBe(0);
    expect(s.calls().some(call => call.startsWith('workflow get r '))).toBe(true);
  });
  test('snapshot executors merge terminal cache entries from other groups', () => {
    const s = stub([run('completed')]),
      snapshot = activateEngineFixture(s);
    for (const id of ['sa1', 'sa2'])
      writeFileSync(
        ledgerPath(id),
        JSON.stringify({
          ...s.ledger,
          run_id: id,
          engine_snapshot: snapshot,
          controller: undefined,
        })
      );
    expect(cliMod.superviseTick({ runs: ['sa1'], noGlobal: true })).toMatchObject({
      actions: [{ run_id: 'sa1', action: 'error' }],
    });
    expect(cliMod.superviseTick({ runs: ['sa2'], noGlobal: true })).toMatchObject({
      actions: [{ run_id: 'sa2', action: 'error' }],
    });
    expect(
      Object.keys(
        JSON.parse(readFileSync(join(s.root, 'home/supervise-terminal.json'), 'utf8'))
      ).sort()
    ).toEqual(['sa1', 'sa2']);
  });
  test('snapshot executor reads and queries revisions only for selected ledgers', () => {
    const s = stub([run('completed')]),
      snapshot = activateEngineFixture(s),
      db = revisionDb();
    writeFileSync(
      ledgerPath('sa2'),
      JSON.stringify({ ...s.ledger, run_id: 'sa2', archon_run_id: 'r2', engine_snapshot: snapshot })
    );
    db.run("insert into remote_agent_workflow_runs values ('r2', 'completed', 'a', 'b', '{}')");
    const read = spyOn(fs, 'readFileSync'),
      revisions = spyOn(archonMod, 'reportRunRevisions');
    fixtureSpies.push(read, revisions);
    cliMod.superviseTick({ runs: ['sa1'], noGlobal: true });
    expect(
      read.mock.calls.filter(([path]) => String(path).endsWith('/runs/sa1.json'))
    ).not.toHaveLength(0);
    expect(
      read.mock.calls.filter(([path]) => String(path).endsWith('/runs/sa2.json'))
    ).toHaveLength(0);
    expect(revisions).toHaveBeenCalledWith(['r']);
    db.close();
  });
  test('activated scheduler groups real ledgers without entering an executor', () => {
    const s = stub([run('completed')]),
      snapshot = activateEngineFixture(s);
    expect(cliMod.superviseTick({ schedule: true })).toMatchObject({
      groups: [{ snapshot, runs: ['sa1'] }],
      global: { actions: [] },
    });
    expect(s.calls().some(call => call.startsWith('workflow get'))).toBe(false);
  });
  test('supervise-tick settles confirmed historical runs and dispatches actionable ones', () => {
    const s = stub([run('completed')]),
      snapshot = activateEngineFixture(s),
      db = revisionDb(),
      cache = join(s.root, 'home/supervise-terminal.json');
    try {
      s.due.mockReturnValue(['r']);
      expect(cliMod.superviseTick()).toMatchObject({ groups: [{ snapshot, runs: ['sa1'] }] });
      s.due.mockReturnValue([]);
      const asks = join(s.root, 'home/asks.json');
      writeFileSync(asks, '{"sa1:hold":{"status":"pending"}}');
      expect(cliMod.superviseTick()).toMatchObject({ groups: [{ snapshot, runs: ['sa1'] }] });
      writeFileSync(asks, '{}');
      expect(cliMod.superviseTick()).toMatchObject({ groups: [{ snapshot, runs: ['sa1'] }] });
      const execute = () => cliMod.superviseTick({ noGlobal: true, runs: ['sa1'] });
      execute();
      expect(JSON.parse(readFileSync(cache, 'utf8')).sa1).toStartWith('[');
      const read = spyOn(fs, 'readFileSync');
      try {
        expect(cliMod.superviseTick()).toMatchObject({ groups: [] });
        expect(read.mock.calls.some(([path]) => path === ledgerPath('sa1'))).toBe(false);
      } finally {
        read.mockRestore();
      }
      s.due.mockReturnValue(['r']);
      expect(cliMod.superviseTick()).toMatchObject({ groups: [{ snapshot, runs: ['sa1'] }] });
      s.due.mockReturnValue([]);
      const repo = join(tmp(), 'deleted-repo'),
        gen = join(s.root, 'home');
      writeFileSync(ledgerPath('sa1'), JSON.stringify({ ...s.ledger, repo, gen_dir: gen }));
      expect(execute()).toMatchObject({
        actions: [{ error: 'coord: run repository unavailable' }],
      });
      expect(cliMod.superviseTick()).toMatchObject({ groups: [] });
      symlinkSync(s.root, repo);
      expect(cliMod.superviseTick()).toMatchObject({ groups: [{ snapshot, runs: ['sa1'] }] });
      unlinkSync(repo);
      db.run("update remote_agent_workflow_runs set status = 'failed' where id = 'r'");
      execute();
      expect(cliMod.superviseTick()).toMatchObject({ groups: [{ snapshot, runs: ['sa1'] }] });
      writeFileSync(join(gen, 'plan.json'), '{"deadline":""}');
      expect(cliMod.superviseTick()).toMatchObject({ groups: [{ snapshot, runs: ['sa1'] }] });
      writeFileSync(join(gen, 'plan.json'), '{}');
      expect(cliMod.superviseTick()).toMatchObject({ groups: [] });
    } finally {
      db.close();
    }
  });
  test('damaged engine snapshot missing bin/archon is excluded from dispatch and missing repo still queries', () => {
    const s = stub([run('failed')]);
    activateEngineFixture(s);
    const broken = join(s.root, 'broken-snapshot');
    mkdirSync(join(broken, 'wetamp', 'src'), { recursive: true });
    writeFileSync(join(broken, 'wetamp', 'src', 'cli.ts'), '// missing wetamp/bin/archon\n');
    s.ledger.engine_snapshot = broken;
    s.ledger.repo = join(s.root, 'deleted-repo');
    writeFileSync(ledgerPath(s.ledger.run_id), JSON.stringify(s.ledger));
    expect(cliMod.superviseTick({ schedule: true })).toMatchObject({
      groups: [],
      unavailable: { count: 1, runs: ['sa1'] },
    });
    expect(archonMod.getRun(s.ledger.archon_run_id, s.ledger.repo).status).toBe('failed');
  });
  test('scheduler grouping keeps actionable changes and classifies unavailable snapshots', () => {
    const s = stub([run('completed')]),
      stat = { mtimeMs: 1, size: 2 },
      revision = 'revision',
      cache = { sa1: JSON.stringify(['r', 1, 2, revision]) },
      input: Parameters<typeof cliMod.scheduleTickGroups>[0] = [[s.ledger, stat, s.root]],
      revisions = new Map([['r', revision]]);
    expect(cliMod.scheduleTickGroups(input, cache, revisions, {}, new Set()).groups).toEqual([]);
    for (const [asks, due, changed] of [
      [{ 'sa1:hold': { status: 'pending' } }, new Set<string>(), stat],
      [{}, new Set(['r']), stat],
      [{}, new Set<string>(), { mtimeMs: 2, size: 2 }],
    ] as const)
      expect(
        cliMod.scheduleTickGroups([[s.ledger, changed, s.root]], cache, revisions, asks, due).groups
      ).toEqual([{ snapshot: s.root, runs: ['sa1'] }]);
    const missing: Parameters<typeof cliMod.scheduleTickGroups>[0] = ['done', 'failed'].map(
      run_id => [
        { ...s.ledger, run_id, archon_run_id: run_id },
        stat,
        undefined,
        run_id === 'done' ? 'completed' : 'failed',
      ]
    );
    expect(cliMod.scheduleTickGroups(missing, {}, null, {}, new Set()).unavailable).toEqual({
      count: 1,
      runs: ['failed'],
    });
  });
  test('scheduler skips rejected runs only after pending asks are resolved', () => {
    const s = stub([run('cancelled')]),
      input: Parameters<typeof cliMod.scheduleTickGroups>[0] = [
        [{ ...s.ledger, rejected: s.ledger.archon_run_id }, { mtimeMs: 1, size: 2 }, s.root],
      ];
    expect(cliMod.scheduleTickGroups(input, {}, null, {}, undefined).groups).toEqual([]);
    expect(
      cliMod.scheduleTickGroups(input, {}, null, { 'sa1:hold': { status: 'pending' } }, undefined)
        .groups
    ).toEqual([{ snapshot: s.root, runs: ['sa1'] }]);
  });
  test('snapshot tick CLI leaves global console and Orca work to the scheduler', async () => {
    const s = stub([run('completed')]),
      calls = { refresh: 0, sync: 0 },
      out = spyOn(console, 'log').mockImplementation(() => undefined),
      refresh = async () => void calls.refresh++,
      sync = async () => void calls.sync++,
      snapshot = { at: new Date().toISOString(), summary: {}, rows: [] } as Snapshot;
    try {
      await superviseTickCli(refresh, sync, {}, async () => snapshot);
      expect(existsSync(join(s.root, 'home/heartbeat.json'))).toBe(true);
      expect(JSON.parse(readFileSync(join(s.root, 'home/tick.json'), 'utf8'))).toMatchObject({
        collect: { ok: true },
        publish: { ok: true },
        orca: { ok: true },
      });
      const globalTick = readFileSync(join(s.root, 'home/tick.json'), 'utf8');
      activateEngineFixture(s);
      await superviseTickCli(refresh, sync, { runs: ['sa1'], noGlobal: true });
      expect(calls).toEqual({ refresh: 1, sync: 1 });
      expect(readFileSync(join(s.root, 'home/tick.json'), 'utf8')).toBe(globalTick);
    } finally {
      out.mockRestore();
    }
  });
  test('tick completes and observes each minute, reclaims every 300 seconds, and isolates reclaim failure', async () => {
    const s = stub([run('completed')]),
      c = new coordModule.Coordination({ sa: join(s.root, 'home'), runs: () => [] });
    let now = 0;
    const r = new Reclaimer(c, () => now),
      complete = spyOn(r, 'complete'),
      observe = spyOn(r, 'observe'),
      reclaim = spyOn(r, 'reclaim');
    const out = spyOn(console, 'log').mockImplementation(() => undefined),
      snapshot = { at: new Date().toISOString(), summary: {}, rows: [] } as Snapshot;
    try {
      const tick = () =>
        superviseTickCli(
          async () => undefined,
          async () => undefined,
          {},
          async () => snapshot,
          () => reclaimTick(now, r)
        );
      await tick();
      now = 299_999;
      await tick();
      now = 300_000;
      await tick();
      expect([
        complete.mock.calls.length,
        observe.mock.calls.length,
        reclaim.mock.calls.length,
      ]).toEqual([3, 3, 2]);
      rmSync(join(s.root, 'home/heartbeat.json'));
      reclaim.mockImplementation(() => {
        throw new Error('fixture reclaim');
      });
      now = 600_000;
      await tick();
      const record = JSON.parse(readFileSync(join(s.root, 'home/tick.json'), 'utf8'));
      expect(record.reclaim).toMatchObject({ ok: false, error: 'fixture reclaim' });
      expect(record.reclaim.duration_ms).toBeNumber();
      expect(existsSync(join(s.root, 'home/heartbeat.json'))).toBe(true);
    } finally {
      complete.mockRestore();
      observe.mockRestore();
      reclaim.mockRestore();
      out.mockRestore();
    }
  }, 20_000);
  test('heartbeat exposes non-empty scheduler groups and unavailable runs', async () => {
    const s = stub([run('completed')]),
      out = spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await superviseTickCli(
        async () => undefined,
        async () => undefined,
        { schedule: true }
      );
      expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).not.toHaveProperty('groups');
      const snapshot = activateEngineFixture(s);
      await superviseTickCli(
        async () => undefined,
        async () => undefined,
        { schedule: true }
      );
      expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toMatchObject({
        groups: [{ snapshot, runs: ['sa1'] }],
      });
      expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).not.toHaveProperty('unavailable');
      for (const run_id of ['sa1', 'sa2'])
        writeFileSync(
          ledgerPath(run_id),
          JSON.stringify({
            ...s.ledger,
            run_id,
            archon_run_id: run_id,
            engine_snapshot: join(s.root, 'missing'),
          })
        );
      await superviseTickCli(
        async () => undefined,
        async () => undefined,
        { schedule: true }
      );
      expect(JSON.parse(String(out.mock.calls.at(-1)?.[0])).unavailable).toEqual({
        count: 2,
        runs: ['sa1', 'sa2'],
      });
    } finally {
      out.mockRestore();
    }
  }, 20_000);
  test('heartbeat CLI hides cleaned job waits before the snapshot is refreshed', () => {
    const root = tmp(),
      beat = join(root, 'heartbeat.json');
    process.env.SUPERAGENT_HOME = root;
    process.env.ARCHON_HOME = join(root, 'archon');
    mkdirSync(join(root, 'jobs'));
    const at = new Date().toISOString();
    const waiting = ['cleaned', 'pending'].map(id => ({
      id,
      kind: 'job',
      waiting_for: `wait-${id}`,
      waited_s: 1,
    }));
    const stale = JSON.stringify({
      at,
      reclaim_pending: 0,
      marshals: [{ project: 'repo', running: [], waiting }],
    });
    writeFileSync(beat, stale);
    writeFileSync(
      join(root, 'jobs', 'cleaned.json'),
      JSON.stringify({ state: 'lost', ended_at: at })
    );
    writeFileSync(join(root, 'jobs', 'pending.json'), '{');
    const result = nativeSpawnSync([BIN, 'heartbeat', '--all'], { env: process.env });
    expect(result.exitCode).toBe(0);
    const panel = result.stdout.toString();
    expect(panel).toContain('wait-pending');
    expect(panel).not.toContain('wait-cleaned');
    expect(readFileSync(beat, 'utf8')).toBe(stale);
  });
  test('heartbeat records every fast-stage duration before launching maintenance', async () => {
    const s = stub([run('completed')]);
    const out = spyOn(console, 'log').mockImplementation(() => undefined),
      createLoader = spyOn(boardData, 'createLoader');
    let launched = 0;
    try {
      await superviseTickCli(
        async () => undefined,
        async () => undefined,
        {},
        undefined,
        undefined,
        () => launched++
      );
      const record = JSON.parse(readFileSync(join(s.root, 'home/tick.json'), 'utf8'));
      expect(
        [
          'reclaim',
          'collect',
          'publish',
          'console',
          'ntfy_sync',
          'actions',
          'ntfy_publish',
          'failover',
          'orca',
        ].every(stage => typeof record[stage]?.duration_ms === 'number')
      ).toBe(true);
      expect(launched).toBe(1);
      expect(createLoader).toHaveBeenCalledTimes(1);
    } finally {
      createLoader.mockRestore();
      out.mockRestore();
    }
  });
  test('an unresolved ask prevents terminal skipping and remains live', () => {
    const s = stub([run('cancelled')]),
      db = revisionDb();
    s.due.mockReturnValue([]);
    cliMod.superviseTick();
    const path = join(s.root, 'home', 'asks.json');
    writeFileSync(path, JSON.stringify({ 'sa1:fixture': { status: 'pending' } }));
    expect(cliMod.superviseTick()).toMatchObject({ skipped_terminal: 0 });
    expect(s.calls().filter(call => call.startsWith('workflow get r'))).toHaveLength(2);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toHaveProperty('sa1:fixture');
    db.close();
  });
  test('ORCA1 sync runs after tick and its failure preserves both tick exit codes', async () => {
    for (const failed of [false, true]) {
      const s = stub([humanWait()]);
      if (failed) writeFileSync(join(s.root, 'home', 'asks.json'), '{');
      const out = spyOn(console, 'log').mockImplementation(() => undefined);
      const err = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const baseline = await supervised(
          async () => undefined,
          async () => undefined
        );
        expect(baseline).toBe(failed ? 1 : 0);
        for (const returned of [false, true]) {
          const printed = out.mock.calls.length;
          const exit = await supervised(
            async () => undefined,
            async () => {
              expect(out.mock.calls.length).toBe(printed);
              if (!failed)
                expect(readFileSync(join(s.root, 'home', 'asks.json'), 'utf8')).toContain(
                  'pending'
                );
              if (returned) return { error: 'injected\nreason' };
              throw new Error('injected\nreason');
            }
          );
          expect(exit).toBe(0);
          expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toMatchObject({
            error_count: failed ? 2 : 1,
            errors: failed
              ? [
                  expect.stringContaining('commander failover failed: asks '),
                  expect.stringContaining('orca sync failed: injected'),
                ]
              : [expect.stringContaining('orca sync failed: injected')],
          });
          expect(err).not.toHaveBeenCalled();
        }
        expect(await eventually(s.calls, 'workflow wake r --json')).toBeDefined();
      } finally {
        out.mockRestore();
        err.mockRestore();
      }
      expect(s.calls()).not.toContain('workflow wake --json');
    }
  }, 20_000);
  for (const failed of [false, true]) {
    test(`HF8 injected console failure preserves tick exit ${failed ? 1 : 0}`, async () => {
      const s = stub([humanWait()]);
      if (failed) writeFileSync(join(s.root, 'home', 'asks.json'), '{');
      const out = spyOn(console, 'log').mockImplementation(() => undefined);
      const err = spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const message = 'refresh injected\noriginal error';
        expect(
          await supervised(() => {
            throw new Error(message);
          })
        ).toBe(failed ? 1 : 0);
        const result = JSON.parse(String(out.mock.calls[0]?.[0]));
        expect(result).toMatchObject({ action_count: 1, error_count: failed ? 3 : 1 });
        expect(result.errors).toEqual([
          `console refresh failed: ${message}`,
          ...(failed ? [expect.stringContaining('commander failover failed: asks ')] : []),
        ]);
        expect(result.details[0]).toMatchObject({ action: failed ? 'error' : 'ask', ok: !failed });
        expect(err).not.toHaveBeenCalled();
        expect(await eventually(s.calls, 'workflow wake r --json')).toBeDefined();
      } finally {
        out.mockRestore();
        err.mockRestore();
      }
      expect(s.calls()).not.toContain('workflow wake --json');
    }, 20_000);
  }
  test('supervise tick rotates three generations and refuses a symlink log', async () => {
    const s = stub([humanWait()]),
      log = join(s.root, 'home/supervise-tick.log'),
      target = join(s.root, 'large.log');
    writeFileSync(`${log}.1`, 'one');
    writeFileSync(`${log}.2`, 'two');
    writeFileSync(`${log}.3`, 'old');
    writeFileSync(log, '');
    fs.truncateSync(log, 10 * 1024 * 1024 + 1);
    await superviseTickCli(
      async () => undefined,
      async () => undefined
    );
    expect(statSync(`${log}.1`).size).toBe(10 * 1024 * 1024 + 1);
    expect(readFileSync(`${log}.2`, 'utf8')).toBe('one');
    expect(readFileSync(`${log}.3`, 'utf8')).toBe('two');
    writeFileSync(target, '');
    fs.truncateSync(target, 10 * 1024 * 1024 + 1);
    symlinkSync(target, log);
    await superviseTickCli(
      async () => undefined,
      async () => undefined
    );
    expect(fs.lstatSync(log).isSymbolicLink()).toBe(true);
  });
  test('HF8 CLI still ticks when refreshConsole rejects a console restart', async () => {
    const s = stub([humanWait()]);
    // Parent spies do not cross the CLI process boundary. Keep real cleanup confined
    // to this fixture, as scratch.test.ts does, rather than scanning operator sessions.
    const preload = join(s.root, 'scratch-preload.cjs');
    writeFileSync(
      preload,
      `const scratch = require(${JSON.stringify(join(WETAMP, 'hooks/scratch.cjs'))});
scratch.LEGACY_ROOT = ${JSON.stringify(join(s.root, 'scratch'))};\n`
    );
    writeFileSync(
      join(s.root, 'home', 'web.json'),
      JSON.stringify({
        pid: process.pid,
        port: 0,
        token: 'synthetic',
        started_at: new Date().toISOString(),
        engine_hash: 'stale',
        socket: join(s.root, 'home', 'console', 'archon.sock'),
        label: process.env.SA_CONSOLE_LABEL ?? 'com.wetamp.superagent.console',
      })
    );
    const p = Bun.spawn([BIN, 'supervise-tick', '--json'], {
      env: {
        ...process.env,
        BUN_OPTIONS: `${process.env.BUN_OPTIONS ?? ''} --preload=${preload}`.trim(),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(p.stdout).text();
    const err = await new Response(p.stderr).text();
    expect(await p.exited).toBe(0);
    const result = JSON.parse(out);
    expect(result.errors).toEqual([
      expect.stringContaining('console refresh failed: launchd mutation refused:'),
    ]);
    expect(result).toMatchObject({ action_count: 1, error_count: 1 });
    expect(result.details[0]).toMatchObject({ action: 'ask', ok: true });
    expect(err).toBe('');
    expect(await eventually(s.calls, 'workflow wake r --json')).toBeDefined();
    expect(s.calls()).not.toContain('workflow wake --json');
  }, 20_000);
  test('maintenance is nonblocking and never owns supervise.lock', () => {
    const sa = join(tmp(), 'home');
    mkdirSync(sa, { recursive: true });
    const held = archonMod.lock(join(sa, 'maintenance.lock'));
    if (!held.ok) throw new Error('maintenance lock not taken');
    expect(maintenanceTick(sa)).toMatchObject({
      maintenance: { skipped: 'maintenance_running', duration_ms: 0 },
    });
    held.release();
    const calls: string[] = [];
    const result = maintenanceTick(sa, {
      memory: () => {
        const heartbeat = archonMod.lock(join(sa, 'supervise.lock'));
        expect(heartbeat.ok).toBe(true);
        if (heartbeat.ok) heartbeat.release();
        calls.push('memory');
      },
      gc: () => {
        calls.push('gc');
        return [];
      },
      scratch: () => {
        calls.push('scratch');
        return [];
      },
    });
    expect(calls).toEqual(['memory', 'gc', 'scratch']);
    expect(result).toMatchObject({ maintenance: { ok: true } });
  });
  test('maintenance collects memory without starting reflection for a completed episode', () => {
    const s = stub([]),
      sa = join(s.root, 'home'),
      episodes = join(sa, 'memory/episodes');
    process.env.SUPERAGENT_MEMORY = 'on';
    mkdirSync(episodes, { recursive: true });
    writeFileSync(
      join(episodes, 'eligible.json'),
      JSON.stringify({
        id: 'eligible',
        at: new Date().toISOString(),
        status: 'completed',
        category: 'project',
        project: s.root,
        tag: 'ts-cli',
        signature: 'completed',
        fake: false,
      })
    );
    const result = maintenanceTick();
    expect(existsSync(join(sa, 'memory/reflect-workspace'))).toBeFalse();
    expect(existsSync(join(sa, 'memory/fold-index.json'))).toBeTrue();
    expect(
      Object.keys(result)
        .filter(key => key !== 'nightly')
        .sort()
    ).toEqual(['at', 'gc', 'maintenance', 'memory', 'scratch']);
    expect(JSON.parse(readFileSync(join(sa, 'maintenance.json'), 'utf8'))).toEqual(result);
  });
});

describe('RCPT consumed decision receipts', () => {
  test('RCPT brief/status select the latest answer for this run, including out-of-order asks', () => {
    const s = stub([run('completed')]);
    const receipt = (body: string, at?: string) => ({ key: body, body, ...(at ? { at } : {}) });
    const saved = {
      'sa1:latest': {
        status: 'approved',
        receipt: receipt('最新答复', '2026-10-11T12:00:00.000Z'),
      },
      'other:signoff': {
        status: 'approved',
        receipt: receipt('其他run', '2026-10-12T12:00:00.000Z'),
      },
      'sa1:older': { status: 'approved', receipt: receipt('较早答复', '2026-10-11T11:00:00.000Z') },
      'sa1:legacy': { status: 'approved', receipt: receipt('旧版答复') },
      'sa1:pending': { status: 'pending' },
    };
    writeFileSync(join(s.root, 'home', 'asks.json'), JSON.stringify(saved));
    const lines = captured(() => main(['brief', 'sa1'])).out.split('\n');
    expect(lines).toContain('receipt: 最新答复');
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(JSON.parse(captured(() => main(['status', 'sa1', '--json'])).out).receipt).toBe(
      '最新答复'
    );
  });
});

describe('explicit continuation (supervise-tick, archon stub)', () => {
  /** 失败在 failedNode 的 run；gen 带 attempt-m1 节点；artifacts 按 files 写入。 */
  const held = (failedNode: string, files: Record<string, unknown> = {}, attempt = true) => {
    const s = stub([]);
    const art = join(s.root, 'out', 'artifacts', 'runs', 'r');
    mkdirSync(art, { recursive: true });
    for (const [f, v] of Object.entries(files)) writeFileSync(join(art, f), JSON.stringify(v));
    writeFileSync(
      join(s.dir, 'get-000.json'),
      JSON.stringify(
        run('failed', {
          output_root: join(s.root, 'out'),
          nodes: [{ nodeId: failedNode, state: 'failed' }],
        })
      )
    );
    const pkg = { accept: [], risk: 'G1', milestone: 'm1' };
    writeFileSync(
      join(s.root, 'gen', 'plan.json'),
      JSON.stringify({
        deadline: '2099-01-01T00:00:00Z',
        packages: [
          { ...pkg, id: 'core' },
          { ...pkg, id: 'api' },
        ],
      })
    );
    const wf = join(s.root, 'gen', '.archon', 'workflows', 'sa-sa1');
    mkdirSync(wf, { recursive: true });
    writeFileSync(
      join(wf, 'sa-sa1.yaml'),
      attempt ? 'nodes:\n  - id: attempt-m1\n' : 'nodes: []\n'
    );
    return { ...s, art };
  };
  const tick = (expectedCode = 0): Record<string, unknown>[] => {
    const { code, out } = captured(() => main(['supervise-tick']));
    expect(code).toBe(expectedCode);
    return JSON.parse(out).actions as Record<string, unknown>[];
  };
  const resumes = (calls: string[]): number =>
    calls.filter(c => c.startsWith('workflow resume')).length;
  const gate = (reason: string) => ({
    verdict: 'escalate',
    reason,
    milestone: 'm1',
    debt: [],
    decision: { kind: 'block', reason, evidence: ['events:code-core:0'], debt: [] },
  });

  test('false handback auto-retries once with correction, then remains held', () => {
    const s = held('verify-core', { 'verify-core.json': gate('false_handback') });
    const workflow = join(s.root, 'gen', '.archon', 'workflows', 'sa-sa1', 'sa-sa1.yaml');
    writeFileSync(workflow, 'nodes:\n  - id: attempt-m1\n  - id: package-attempt-core\n');
    expect(tick()[0]).toMatchObject({ action: 'auto_retry', ok: true, reason: 'false_handback' });
    expect(readFileSync(join(s.root, 'gen', 'hints', 'core.md'), 'utf8')).toContain(
      '最后一条回复才输出 JSON'
    );
    expect(loadLedger('sa1').auto_retries).toHaveLength(1);
    expect(tick(EXIT.failed)[0]).toMatchObject({
      action: 'none',
      held: true,
      state: 'held:recovery_admission_unknown',
    });
    expect(resumes(s.calls())).toBe(0);
    expect(s.calls().filter(call => call.startsWith('workflow run '))).toHaveLength(1);
    expect(s.calls().find(call => call.startsWith('workflow run '))).toContain('--supersedes r');
    expect(loadLedger('sa1').auto_retries).toHaveLength(1);
  });

  test('stale continuation guards reject non-owner, status races, and rejected runs without ledger writes', () => {
    const stale = (responses: RunView[], edit: (ledger: Ledger) => void = () => {}) => {
      const s = stub(responses),
        engine = join(s.root, 'home/engine');
      mkdirSync(engine, { recursive: true });
      symlinkSync(realpathSync(join(WETAMP, '..')), join(engine, 'current'));
      s.ledger.engine_snapshot = join(s.root, 'missing-engine');
      edit(s.ledger);
      writeFileSync(ledgerPath('sa1'), JSON.stringify(s.ledger));
      return s;
    };
    const unchanged = (args: string[], throws = false) => {
      const before = readFileSync(ledgerPath('sa1'), 'utf8');
      if (throws) expect(() => main(args)).toThrow();
      else expect(captured(() => main(args)).code).toBe(1);
      expect(readFileSync(ledgerPath('sa1'), 'utf8')).toBe(before);
    };
    stale([run('failed')], ledger => ledger.controller!.pid++);
    unchanged(['resume', 'sa1'], true);

    stale([run('failed'), run('paused')]);
    expect(continuationOnCurrent('sa1').current).toBe(true);
    unchanged(['resume', 'sa1']);

    stale([run('failed')], ledger => (ledger.rejected = 'r'));
    unchanged(['recover', 'sa1']);

    const served = stale([run('failed')]),
      current = join(served.root, 'home/engine/current');
    unlinkSync(current);
    mkdirSync(join(served.root, 'other-engine'));
    symlinkSync(join(served.root, 'other-engine'), current);
    unchanged(['resume', 'sa1']);
  });

  test('stale held-gate retry carries attempts, hints, and approvals but rejects stale review checkpoints', () => {
    const s = held('verify-core', {
        'verify-core.json': { decision: gate('coder_needs').decision },
      }),
      plan = JSON.parse(readFileSync(fixturePlan(s.root, s.root), 'utf8')) as Plan;
    fixtureSpies.push(spyOn(generatorModule, 'generate').mockImplementation(fastGenerate));
    const gen = generate(plan, 'sa1', true);
    mkdirSync(join(gen.dir, 'hints'), { recursive: true });
    mkdirSync(join(gen.dir, 'approvals'), { recursive: true });
    writeFileSync(join(gen.dir, 'approvals/verify-core.json'), '{"approved":true}\n');
    mkdirSync(join(gen.dir, 'review-checkpoints'), { recursive: true });
    writeFileSync(join(gen.dir, 'review-checkpoints/m1.json'), '{"stale":true}\n');
    activateEngineFixture(s);
    s.ledger.gen_dir = gen.dir;
    s.ledger.engine_snapshot = join(s.root, 'missing-engine');
    writeFileSync(ledgerPath('sa1'), JSON.stringify(s.ledger));
    expect(
      captured(() => main(['decide', 'sa1', 'retry', '--pkg', 'core', '--hint', 'retry hint'])).code
    ).toBe(0);
    const adopted = loadLedger('sa1');
    expect(adopted).toMatchObject({
      archon_run_id: 'r2',
      adoptions: [expect.objectContaining({ from: 'r', to: 'r2' })],
    });
    for (const [path, value] of [
      ['attempts/.packages/core', '1'],
      ['hints/core.md', 'retry hint\n'],
      ['approvals/verify-core.json', '{"approved":true}\n'],
    ])
      expect(readFileSync(join(adopted.gen_dir, path), 'utf8')).toBe(value);
    expect(existsSync(join(adopted.gen_dir, 'review-checkpoints/m1.json'))).toBe(false);
  });

  test('empty unfinished delivery stays held with original blockers and needs in status and wait', () => {
    const blockers = ['需求尚未明确'];
    const needs = [{ cap: 'requirement_decision', why: '缺少输入', minimal_ask: '补充需求' }];
    const result = saCheck.disposition(
      JSON.stringify({ status: 'partial', blockers, needs }),
      true,
      {
        ok: true,
        diff_hash: 'empty',
        same: false,
        no_changes: true,
      }
    );
    held('verify-core', { 'verify-core.json': { ...result, ok: true, milestone: 'm1' } });
    for (const command of ['status', 'wait']) {
      const response = captured(() => main([command, 'sa1', '--json', '--timeout', '1']));
      const out = JSON.parse(response.out);
      expect(out.state).toBe('held:gate');
      expect(out.reason).toStartWith('needs:');
      expect(out.delivery).toContainEqual({ tag: 'verify-core', decision: result.decision });
      expect(out.delivery[0].decision).toMatchObject({ reason: 'coder_needs', blockers, needs });
    }
  });
  test('later scope needs outrank an earlier failure and retry the package', () => {
    const blockers = ['scope conflict'];
    const needs = [{ cap: 'scope_decision', why: 'conflict', minimal_ask: 'choose scope' }];
    const result = gate('coder_needs');
    Object.assign(result.decision, { blockers, needs });
    const s = held('code-core', { 'verify-core.json': { ...result, milestone: 'm1' } });
    const view = JSON.parse(readFileSync(join(s.dir, 'get-000.json'), 'utf8')) as RunView;
    view.nodes!.push({ nodeId: 'verify-core', state: 'failed' });
    writeFileSync(join(s.dir, 'get-000.json'), JSON.stringify(view));
    appendFileSync(
      join(s.root, 'gen/.archon/workflows/sa-sa1/sa-sa1.yaml'),
      '  - id: package-attempt-core\n'
    );
    const status = JSON.parse(captured(() => main(['status', 'sa1', '--json'])).out);
    expect(status).toMatchObject({ state: 'held:scope', node: 'verify-core' });
    expect(status.delivery).toContainEqual({ tag: 'verify-core', decision: result.decision });
    view.status = 'cancelled';
    expect(classifyRun(s.ledger, view)).toMatchObject({ state: 'cancelled', exit: EXIT.cancelled });
    writeFileSync(
      ledgerPath('sa1'),
      JSON.stringify({
        ...s.ledger,
        rejected: 'r',
        intervention_events: [{ at: '', action: 'abandon', source: 'cli', ok: true }],
      })
    );
    expect(captured(() => main(['brief', 'sa1'])).out).toContain('→ none');
    writeFileSync(ledgerPath('sa1'), JSON.stringify(s.ledger));
    expect(captured(() => main(['brief', 'sa1'])).out).toContain('superagent decide sa1 retry');
    expect(captured(() => main(['decide', 'sa1', 'retry'])).code).toBe(0);
    expect(readFileSync(join(s.root, 'gen/attempts/.packages/core'), 'utf8')).toBe('1');
    expect(existsSync(join(s.root, 'gen/attempts/m1'))).toBe(false);
  });
  test('scope retry with a hint re-enters the package gate instead of reusing the held node', () => {
    const blockers = ['scope conflict'];
    const needs = [{ cap: 'scope_decision', why: 'conflict', minimal_ask: 'choose scope' }];
    const result = gate('coder_needs');
    Object.assign(result.decision, { blockers, needs });
    const s = held('code-core', { 'code-core.json': { ...result, milestone: 'm1' } });
    appendFileSync(
      join(s.root, 'gen/.archon/workflows/sa-sa1/sa-sa1.yaml'),
      '  - id: package-attempt-core\n'
    );
    const status = JSON.parse(captured(() => main(['status', 'sa1', '--json'])).out);
    expect(status.state).toBe('held:scope');
    expect(
      captured(() => main(['decide', 'sa1', 'retry', '--pkg', 'core', '--hint', 'narrow scope']))
        .code
    ).toBe(0);
    expect(readFileSync(join(s.root, 'gen/hints/core.md'), 'utf8')).toBe('narrow scope\n');
    expect(readFileSync(join(s.root, 'gen/attempts/.packages/core'), 'utf8')).toBe('1');
  });
  test('decide stays refused when an earlier failure has no structured control artifact', () => {
    held('package-attempt-core');
    const status = JSON.parse(captured(() => main(['status', 'sa1', '--json'])).out);
    expect(status).toMatchObject({ state: 'failed', node: 'package-attempt-core' });
    expect(captured(() => main(['decide', 'sa1', 'retry'])).code).toBe(1);
  });
  test('single delivery decision: green redline self-report has identical status, brief and board projections', () => {
    const s = held('gate-m1-r1', {
      'verify-core.coder.json': {
        status: 'blocked',
        error_class: 'redline',
        needs: [{ cap: 'network' }],
        milestone: 'm1',
      },
      'gate-m1-r1.json': {
        ...gate('coder_redline'),
        decision: saCheck.deliveryDecision({
          rechecks: [{ ok: true, diff_hash: '', same: false }],
          reviewRounds: saCheck.reviewRoundLimit(loadTiers().policy),
        }).decision,
      },
    });
    const status = JSON.parse(captured(() => main(['status', 'sa1', '--json'])).out);
    const brief = captured(() => main(['brief', 'sa1'])).out;
    const view = JSON.parse(readFileSync(join(s.dir, 'get-000.json'), 'utf8')) as RunView;
    const board = detailOf(s.ledger, rowOf(s.ledger, view, { now: Date.now() }));
    expect(status.needs).toBeUndefined();
    expect(brief).not.toContain('need ');
    expect(brief).toContain('gate-m1-r1: pass debt=0');
    expect(board.needs).toEqual([]);
    expect(board.gates[0]).toMatchObject({ verdict: 'pass', reason: null });
  });
  test('M2-05 repair-p failed without green evidence enters an existing hold and accepts retry', () => {
    const s = held('repair-p');
    const r = JSON.parse(readFileSync(join(s.dir, 'get-000.json'), 'utf8')) as RunView;
    r.nodes = [{ nodeId: 'start-m1', state: 'completed' }, ...(r.nodes ?? [])];
    setGet(s.root, r);
    const planFile = join(s.root, 'gen', 'plan.json');
    const plan = JSON.parse(readFileSync(planFile, 'utf8')) as { packages: { id: string }[] };
    plan.packages[0].id = 'p';
    writeFileSync(planFile, JSON.stringify(plan));
    patchLedger(s.root, {
      auto_retries: [{ milestone: 'm1', reason: 'coder:repair-p', at: '2026-10-10T10:00:00Z' }],
    });
    expect(tick()[0]).toMatchObject({
      action: 'none',
      held: true,
      reason: expect.stringContaining('coder'),
    });
    expect(captured(() => main(['decide', 'sa1', 'retry'])).code).toBe(0);
    expect(s.calls()).toContain('workflow resume r --detach --json');
  });
  test('I5 latest settle red evidence does not inherit first verify green; unknown reasons are suspect', () => {
    const s = held('settle-core', {
      'verify-core.json': { ok: true },
      'settle-core.json': {
        ok: false,
        decision: gate('repair_exhausted:acceptance_failed').decision,
      },
    });
    expect(tick()).toEqual([]);
    expect(
      classifyRun(
        s.ledger,
        run('failed', {
          output_root: join(s.root, 'out'),
          nodes: [{ nodeId: 'settle-core', state: 'failed' }],
        })
      ).state
    ).toBe('failed');
    expect(resumes(s.calls())).toBe(0);
    const u = held('gate-m1-r1', { 'gate-m1-r1.json': { reason: 'new_failure' } });
    expect(tick()[0]).toMatchObject({
      action: 'none',
      held: true,
      reason: expect.stringContaining('engine_suspect'),
    });
    expect(existsSync(join(u.root, 'home/incidents/sa1/sample.json'))).toBe(true);
  });
  test('only a recorded permission decision surfaces a current need', () => {
    const s = held('gate-m1-r1', { 'gate-m1-r1.json': gate('coder_redline') });
    expect(tick()).toEqual([]);
    const status = JSON.parse(captured(() => main(['status', 'sa1', '--json'])).out);
    expect(status.needs).toMatchObject([{ tag: 'gate-m1-r1', cap: 'permission' }]);
    expect(captured(() => main(['brief', 'sa1'])).out).toContain('need permission');
    expect(resumes(s.calls())).toBe(0);
  });
  test('terminal gate decisions refuse retry without changing attempts', () => {
    const terminal = held('gate-m1-r6', {
      'gate-m1-r6.json': gate('review_failed+review_limit'),
    });
    expect(captured(() => main(['decide', 'sa1', 'retry'])).code).toBe(1);
    expect(existsSync(join(terminal.root, 'gen', 'attempts', 'm1'))).toBe(false);
    expect(resumes(terminal.calls())).toBe(0);
    for (const sample of [
      { files: { 'gate-m1-r3.json': gate('finding_stuck') }, error: 'evidence missing' },
      {
        files: {
          'gate-m1-r3.json': gate('finding_stuck'),
          'gate-m1-r3.ledger.json': { review_rounds_used: { m1: 6 } },
        },
        error: 'exhausted review rounds',
      },
    ]) {
      const s = held('gate-m1-r3', sample.files);
      writeFileSync(join(s.root, 'gen', 'policy.json'), JSON.stringify(loadTiers().policy));
      expect(() => captured(() => main(['decide', 'sa1', 'retry']))).toThrow(sample.error);
      expect(existsSync(join(s.root, 'gen', 'attempts', 'm1'))).toBe(false);
      expect(resumes(s.calls())).toBe(0);
    }
  });

  test.each(['gate-m1-rresync1', 'fix-resync-m1-r2', 'resync-m1'])(
    'resync node %s retries the owning milestone',
    node => {
      const s = held(node, { [`${node}.json`]: gate('coder_partial') });
      const result = captured(() => main(['decide', 'sa1', 'retry']));
      expect(result.code, result.out).toBe(0);
      expect(readFileSync(join(s.root, 'gen', 'attempts', 'm1'), 'utf8')).toBe('1');
    }
  );

  /** 每个挂起原因一个场景：类型 Record<Hold, …> 让 HOLD_POLICY 新增一行而没有场景时编译失败。 */
  const patchLedger = (root: string, patch: Partial<Ledger>): void =>
    writeFileSync(
      join(root, 'home', 'runs', 'sa1.json'),
      JSON.stringify({ ...loadLedger('sa1'), ...patch })
    );
  const setGet = (root: string, r: RunView): void =>
    writeFileSync(join(root, 'stub', 'get-000.json'), JSON.stringify(r));
  const scenes: Record<Hold, () => { s: ReturnType<typeof held>; first: object }> = {
    signoff: () => {
      const s = held('x');
      setGet(s.root, humanWait());
      return { s, first: { action: 'ask', event: 'sa.human.m2', ask: 'ask-1' } };
    },
    deadline: () => {
      const s = held('environment');
      const plan = JSON.parse(readFileSync(join(s.root, 'gen', 'plan.json'), 'utf8')) as object;
      writeFileSync(
        join(s.root, 'gen', 'plan.json'),
        JSON.stringify({ ...plan, deadline: '2020-01-01T00:00:00Z' })
      );
      return { s, first: { action: 'cancel', reason: 'deadline', ok: true } };
    },
    gate: () => {
      const s = held('gate-m1-r1', { 'gate-m1-r1.json': gate('invalid_review') });
      return { s, first: { action: 'none', held: true, ok: true } };
    },
    coder: () => ({
      s: held('code-api'),
      first: { action: 'none', held: true, ok: true },
    }),
    coder_budget: () => {
      const s = held('code-core');
      setGet(
        s.root,
        run('failed', {
          working_path: '/preserved/worktree',
          nodes: [
            {
              nodeId: 'code-core',
              state: 'failed',
              execution: {
                lifecycle: {
                  status: 'failed',
                  error: 'typed failure',
                  providerFailure: { class: 'budget_exceeded', evidence: 'typed' },
                },
              },
            },
          ],
        } as unknown as Partial<RunView>)
      );
      return { s, first: { action: 'none', held: true, ok: true } };
    },
    environment: () => ({
      s: held('environment'),
      first: { action: 'none', held: true, ok: true },
    }),
    paused: () => ({ s: held('x'), first: {} }),
    no_change: () => {
      const s = held('gate-m1-r2', { 'gate-m1-r2.json': gate('no_change') });
      return { s, first: {} };
    },
    needs: () => ({
      s: held('gate-m1-r1', {
        'gate-m1-r1.json': gate('coder_needs'),
        'verify-core.coder.json': {
          status: 'blocked',
          error_class: 'env',
          needs: [{ cap: 'net', why: 'w', minimal_ask: 'm' }],
          milestone: 'm1',
        },
      }),
      first: {},
    }),
    redline: () => ({
      s: held('verify-api', {
        'verify-api.json': { milestone: 'm1', decision: gate('coder_redline').decision },
        'code-api.coder.json': {
          status: 'blocked',
          error_class: 'redline',
          needs: [],
          milestone: 'm1',
        },
      }),
      first: {},
    }),
    coder_blocked: () => ({
      s: held('verify-core', {
        'verify-core.json': { decision: gate('coder_error:sandbox_denied').decision },
      }),
      first: {},
    }),
    review_limit: () => ({
      s: held('gate-m1-r3', { 'gate-m1-r3.json': gate('review_failed+review_limit') }),
      first: {},
    }),
    review_not_independent: () => {
      const s = held('gate-m1-r1', {
        'gate-m1-r1.json': gate('review_not_independent:same_model'),
      });
      appendFileSync(
        join(s.root, 'gen', '.archon', 'workflows', 'sa-sa1', 'sa-sa1.yaml'),
        '  - id: attempt-review-m1-r1\n'
      );
      return { s, first: {} };
    },
    engine_suspect: () => ({ s: held('settle-core'), first: {} }),
    target_switched: () => ({
      s: held('publish-m1', {
        'publish-m1.json': { status: 'rejected', reason: 'target_switched' },
      }),
      first: { action: 'none', held: true, ok: true },
    }),
    approval: () => {
      const s = held('x');
      setGet(
        s.root,
        run('paused', { metadata: { approval: { nodeId: 'review', pauseId: 'p1' } } })
      );
      return { s, first: {} };
    },
    stalled: () => {
      const s = held('x');
      setGet(
        s.root,
        run('running', {
          metadata: {
            execution_owner: { host: hostname(), pid: process.pid },
            tool_call_attention: [
              {
                streamId: 'stream-1',
                nodeId: 'code-core',
                provider: 'codex',
                kind: 'progress',
                toolCallId: 'call-1',
                name: 'exec',
                startedAt: '2026-10-18T00:00:00.000Z',
                lastProgressAt: '2026-10-18T00:01:00.000Z',
                raisedAt: '2026-10-18T00:02:00.000Z',
                thresholdMs: 60_000,
              },
            ],
          },
        } as unknown as Partial<RunView>)
      );
      return { s, first: {} };
    },
    auto_recover: () => {
      const lost = run('running', { metadata: { execution_owner: LOST } });
      const s = held('x');
      setGet(s.root, lost);
      runsDb(LOST);
      patchLedger(s.root, { auto_recover_paused: 'effects_unknown' });
      return { s, first: {} };
    },
    acceptance_adjudication: () => ({
      s: held('verify-core', {
        'verify-core.json': {
          decision: gate('acceptance_adjudication').decision,
          adjudication: {
            diff_hash: 'diff',
            contract_hash: 'contract',
            command: 'bun test',
            failed_tests: ['suite::case'],
            failure_digest: 'digest',
          },
        },
      }),
      first: {},
    }),
  };
  test('P2 approval of diff milestone retries that milestone and preserves prior approvals', () => {
    const artifact = (command: string) => ({
      decision: gate('acceptance_adjudication').decision,
      adjudication: {
        diff_hash: 'diff',
        contract_hash: 'contract',
        command,
        failed_tests: [`${command}::case`],
        failure_digest: `digest-${command}`,
      },
    });
    const s = held('diff-m1-r1', { 'diff-m1-r1.json': artifact('bun test b') });
    const prior = artifact('bun test a').adjudication;
    mkdirSync(join(s.ledger.gen_dir, 'approvals'), { recursive: true });
    writeFileSync(
      join(s.ledger.gen_dir, 'approvals/diff-m1-r1.json'),
      JSON.stringify({ ...prior, approvals: [prior] })
    );
    expect(captured(() => main(['brief', 'sa1'])).out).toContain('superagent decide sa1 approve');
    expect(captured(() => main(['decide', 'sa1', 'approve'])).code).toBe(0);
    expect(readFileSync(join(s.ledger.gen_dir, 'attempts/m1'), 'utf8')).toBe('1');
    expect(s.calls().some(call => call.startsWith('workflow run sa-sa1 '))).toBe(true);
    const saved = JSON.parse(
      readFileSync(join(s.ledger.gen_dir, 'approvals/diff-m1-r1.json'), 'utf8')
    );
    expect(saved.approvals.map((a: { command: string }) => a.command)).toEqual([
      'bun test a',
      'bun test b',
    ]);
  });

  test.each(['approve', 'reject', 'retry', 'resume', 'recover'])(
    'intervene leaves the ledger untouched when completed run refuses %s',
    action => {
      const s = stub([run('completed')]);
      const before = readFileSync(ledgerPath('sa1'), 'utf8');
      const args = ['resume', 'recover'].includes(action)
        ? [action, 'sa1']
        : ['decide', 'sa1', action];
      expect(captured(() => main(args)).code).toBe(1);
      expect(readFileSync(ledgerPath('sa1'), 'utf8')).toBe(before);
      expect(s.calls().some(c => /workflow (resume|run|cancel|abandon|signal)/.test(c))).toBe(
        false
      );
    }
  );

  test('intervene refuses approve past deadline without recording an event', () => {
    const { s } = scenes.signoff();
    writeFileSync(
      join(s.root, 'gen', 'plan.json'),
      JSON.stringify({ deadline: '2020-01-01T00:00:00Z' })
    );
    const before = readFileSync(ledgerPath('sa1'), 'utf8');
    expect(captured(() => main(['decide', 'sa1', 'approve'])).code).toBe(1);
    expect(readFileSync(ledgerPath('sa1'), 'utf8')).toBe(before);
  });

  test('intervene records failed decide only after execution and excludes private error contents', () => {
    const { s } = scenes.signoff();
    patchLedger(s.root, { intervention_events: [] });
    const signal = spyOn(archonMod, 'signalHuman').mockImplementation(() => {
      expect(loadLedger('sa1').intervention_events).toEqual([]);
      return { ok: false, reason: 'token=synthetic-private-message' };
    });
    try {
      expect(captured(() => main(['decide', 'sa1', 'approve'])).code).toBe(1);
      const events = loadLedger('sa1').intervention_events!;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ action: 'decide', ok: false, error: 'exit:1' });
      expect(['cli', 'commander']).toContain(events[0].source);
      expect(JSON.stringify(events)).not.toContain('synthetic-private-message');
    } finally {
      signal.mockRestore();
    }
  });

  for (const node of ['verify-core', 'settle-core']) {
    for (const reason of ['coder_redline', 'future_reason', '']) {
      test(`${node} ${reason || 'missing'} asks without model launch`, () => {
        const s = held(
          node,
          reason ? { [`${node}.json`]: { milestone: 'm1', decision: gate(reason).decision } } : {}
        );

        const expected =
          reason === 'coder_redline'
            ? 'redline'
            : reason === 'coder_needs'
              ? 'needs'
              : reason.startsWith('coder_error:')
                ? 'coder_blocked'
                : 'engine_suspect';
        if (reason) expect(tick()).toEqual([]);
        else
          expect(tick()[0]).toMatchObject({
            action: 'none',
            reason: expect.stringContaining(expected),
          });
        expect(resumes(s.calls())).toBe(0);
      });
    }
  }
  for (const reason of [
    'invalid_review+review_limit',
    'review_not_independent:reviewer_unknown',
    'review_not_independent:author_unknown',
  ]) {
    test(`gate ${reason} cannot silently auto retry`, () => {
      const s = held('gate-m1-r3', { 'gate-m1-r3.json': gate(reason) });

      expect(tick()).toEqual([]);
      expect(resumes(s.calls())).toBe(0);
    });
  }
});

test('last_activity aggregates adopted runs and exposes missing history honestly', () => {
  const ledger = {
    archon_run_id: 'new',
    repo: '/repo',
    adoptions: [{ from: 'old', to: 'new', at: '', engine_from: null, engine_to: '', reason: '' }],
  };
  const row = (id: string, type: string, at: string) => ({
    id: 'e',
    workflow_run_id: id,
    event_type: type,
    step_name: 'code',
    step_index: null,
    created_at: at,
    data: {},
  });
  const old = row('old', 'tool_called', '2026-10-16 01:00:00');
  const query = (args: string[]) => ({ events: args[2] === 'old' ? [old] : [] });
  expect(lastActivity(ledger, query)).toEqual({
    latest: { run_id: 'old', node: 'code', at: old.created_at, type: 'tool_called' },
    complete: true,
    missing: [],
  });
  const current = {
    ...row('new', 'provider_event', '2026-10-16T02:00:01Z'),
    data: {
      attemptId: 'a',
      seq: 1,
      observedAt: '2026-10-16T02:00:00Z',
      event: { type: 'agent_message_chunk', text: 'PRIVATE' },
    },
  };
  const activity = lastActivity(ledger, args => ({
    events: args[2] === 'new' ? [current] : [old],
  }));
  expect(activity.latest?.run_id).toBe('new');
  expect(activity.latest?.type).toBe('agent_message_chunk');
  expect(JSON.stringify(activity)).not.toContain('PRIVATE');
  expect(
    lastActivity(ledger, () => {
      throw new Error('offline');
    })
  ).toEqual({ latest: null, complete: false, missing: ['old', 'new'] });
});

// prettier-ignore
test('E2BIG preflight gate failure is engine evidence, never a review verdict', () => {
  const failed = run('failed', { nodes: [{ nodeId: 'gate-m1', state: 'failed', error: 'engine_execution_boundary: oversized INPUTS_C1' }] });
  const s = stub([failed]);
  expect(classifyRun(s.ledger, failed).state).toBe('held:engine_suspect');
});

// prettier-ignore
test('reclaim command prints the structured one-shot result', () => {
  stub([]);
  const result = captured(() => main(['reclaim', '--json']));
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toEqual({
    transferred: [],
    unclaimed: [],
    skipped: [],
    skip_reasons: {},
    pending: [],
    historical: [],
  });
});

describe('run auto-shard parallel', () => {
  const setupSharded = (secondAcceptCmd = 'test -f b.txt') => {
    const s = stub([]),
      repo = featureRepo(s.root);
    fixtureSpies.push(spyOn(generatorModule, 'generate').mockImplementation(fastGenerate));
    process.env.SUPERAGENT_WRITE_ROOTS = s.root;
    const db = new Database(join(process.env.ARCHON_HOME!, 'archon.db'));
    db.exec('create table remote_agent_workflow_runs (id text, status text)');
    db.query('insert into remote_agent_workflow_runs values (?, ?)').run('r', 'running');
    db.close();
    const pkg = (id: string, file: string, cmd: string) => ({
      id,
      title: id,
      goal: `Write ${file}`,
      scope: { write: [file] },
      accept: [{ cmd, timeout_s: 30 }],
      risk: 'G0',
      size: 'L',
    });
    const plan = fixturePlan(s.root, repo, p => {
      p.packages = [pkg('pkg-a', 'a.txt', 'test -f a.txt'), pkg('pkg-b', 'b.txt', secondAcceptCmd)];
    });
    return { s, plan };
  };

  test('shares preflight and quota across a sharded run', () => {
    const { plan } = setupSharded();
    const quota = spyOn(relayQuotaModule, 'relayQuota').mockReturnValue({ quota: 'batch' });
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = captured(() => main(['run', plan]));
      expect(res.code, res.out).toBe(0);
      expect(JSON.parse(res.out)).toMatchObject({ sharded: true, quota: 'batch' });
      expect(quota).toHaveBeenCalledTimes(1);
      expect(
        warn.mock.calls.filter(args => String(args[0]).includes('superagent.disk_observed'))
      ).toHaveLength(1);
    } finally {
      quota.mockRestore();
      warn.mockRestore();
    }
  });

  test('shards independent non-overlapping packages into separate worktrees and honors bypass', () => {
    const { s, plan } = setupSharded();
    const res = captured(() => main(['run', plan]));
    expect(res.code, res.out).toBe(0);
    const body = JSON.parse(res.out);
    expect(body).toMatchObject({
      sharded: true,
      shard_count: 2,
      mode: 'controller',
      overlap_warnings: [],
    });
    expect(new Set(body.run_ids).size).toBe(2);
    expect(body.run_id).toBe(body.run_ids[0]);
    expect(body.shards[0]).toEqual({
      run_id: body.run_id,
      archon_run_id: body.archon_run_id,
      branch: body.branch,
    });
    expect(
      readdirSync(join(s.root, 'home/plans')).filter(f => f.startsWith('shard-'))
    ).toHaveLength(2);
    expect(s.calls().filter(c => c.startsWith('workflow run'))).toHaveLength(2);
    for (const id of body.run_ids as string[]) expect(loadLedger(id).run_id).toBe(id);

    process.env.SA_NO_AUTO_SHARD = '1';
    const noShard = captured(() => main(['run', plan, '--allow-overlap', 'bypass']));
    expect(noShard.code, noShard.out).toBe(0);
    expect(JSON.parse(noShard.out).sharded).toBeUndefined();
    delete process.env.SA_NO_AUTO_SHARD;
    const fakeRes = captured(() => main(['run', plan, '--fake', '--allow-overlap', 'bypass']));
    expect(fakeRes.code, fakeRes.out).toBe(0);
    expect(JSON.parse(fakeRes.out).sharded).toBeUndefined();
    expect(s.calls().filter(c => c.startsWith('workflow run'))).toHaveLength(4);
  });

  test('reports launched_run_ids and non-zero exit when shard k>0 fails', () => {
    const { s, plan } = setupSharded('if true; then');
    const res = captured(() => main(['run', plan]));
    expect(res.code).toBe(1);
    const body = JSON.parse(res.out);
    expect(body).toMatchObject({ ok: false, phase: 'preflight' });
    expect(body.launched_run_ids).toHaveLength(1);
    expect(loadLedger(body.launched_run_ids[0]).run_id).toBe(body.launched_run_ids[0]);
    expect(s.calls().filter(c => c.startsWith('workflow run'))).toHaveLength(1);
  });
});

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './helpers';
import { expect, spyOn, test } from 'bun:test';
import * as transport from '../src/archon';

test('事件清理在归档触发器和唯一序号下保留近期运行与核心事件', () => {
  const root = tmp(),
    saved = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = root;
  const db = new Database(join(root, 'archon.db'));
  try {
    db.exec(`
      CREATE TABLE remote_agent_workflow_runs (id TEXT PRIMARY KEY, status TEXT, completed_at TEXT);
      INSERT INTO remote_agent_workflow_runs VALUES ('old','failed','2001-01-01'),('new','completed',datetime('now')),('busy','running','2001-01-01');
      CREATE TABLE remote_agent_workflow_events (id TEXT PRIMARY KEY, workflow_run_id TEXT, event_order INTEGER, event_type TEXT, data TEXT);
      CREATE TABLE remote_agent_workflow_event_archive AS SELECT * FROM remote_agent_workflow_events;
      CREATE UNIQUE INDEX idx_workflow_event_archive_order ON remote_agent_workflow_event_archive(event_order);
      CREATE TRIGGER remote_agent_workflow_events_archive BEFORE DELETE ON remote_agent_workflow_events BEGIN
        INSERT INTO remote_agent_workflow_event_archive SELECT * FROM remote_agent_workflow_events WHERE rowid = OLD.rowid;
      END;
      INSERT INTO remote_agent_workflow_events VALUES ('a','old',1,'provider_event','{}'),('b','new',2,'provider_event','{}'),('c','busy',3,'provider_event','{}');
      INSERT INTO remote_agent_workflow_event_archive VALUES ('copy','old',1,'provider_event','{}'),('d','old',4,'provider_event','{}');
    `);
    const data = JSON.stringify({ reason: 'failed', details: ['中'.repeat(2000)] });
    db.run(
      "INSERT INTO remote_agent_workflow_events VALUES ('e','old',5,'workflow_failed',?),('f','old',6,'node_failed',?)",
      [data, data]
    );
    db.run(
      "INSERT INTO remote_agent_workflow_event_archive VALUES ('g','old',7,'workflow_parse_warnings',?)",
      [data]
    );
    const providers = () =>
      db
        .query(
          `SELECT id FROM remote_agent_workflow_events WHERE event_type='provider_event'
      UNION ALL SELECT id FROM remote_agent_workflow_event_archive WHERE event_type='provider_event' ORDER BY id`
        )
        .values()
        .flat();
    expect(transport.compactWorkflowEvents(true)).toMatchObject({ deleted: 3, compacted: 2 });
    expect(providers()).toEqual(['a', 'b', 'c', 'copy', 'd']);
    expect(transport.compactWorkflowEvents()).toMatchObject({
      action: 'compacted',
      deleted: 3,
      compacted: 2,
    });
    expect(providers()).toEqual(['b', 'c']);
    expect(db.query("SELECT data FROM remote_agent_workflow_events WHERE id='f'").get()).toEqual({
      data,
    });
    for (const table of ['remote_agent_workflow_events', 'remote_agent_workflow_event_archive']) {
      const row = db
        .query<{ data: string }, []>(`SELECT data FROM ${table} WHERE id IN ('e','g')`)
        .get()!;
      expect(JSON.parse(row.data)).toEqual({
        reason: 'failed',
        claim_check: { original_bytes: Buffer.byteLength(data) },
      });
    }
    expect(transport.compactWorkflowEvents()).toMatchObject({ deleted: 0, compacted: 0 });
  } finally {
    db.close();
    if (saved === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = saved;
  }
});

// prettier-ignore
test('compactWorkflowEvents 按事件类型重置 cursor，避免漏扫早于末尾 provider_event 的大事件', () => {
  const root = tmp(), saved = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = root;
  const db = new Database(join(root, 'archon.db'));
  try {
    db.exec(`
      CREATE TABLE remote_agent_workflow_runs (id TEXT PRIMARY KEY, status TEXT, completed_at TEXT);
      INSERT INTO remote_agent_workflow_runs VALUES ('old','failed','2001-01-01');
      CREATE TABLE remote_agent_workflow_events (id TEXT PRIMARY KEY, workflow_run_id TEXT, event_order INTEGER, event_type TEXT, data TEXT);
    `);
    const payload = JSON.stringify({ reason: 'large', details: ['中'.repeat(2000)] });
    db.run(
      "INSERT INTO remote_agent_workflow_events VALUES ('f1','old',1,'workflow_failed',?),('w1','old',2,'workflow_parse_warnings',?),('p1','old',3,'provider_event','{}')",
      [payload, payload]
    );
    const readRows = () =>
      db.query<{ id: string; data: string }, []>('SELECT id, data FROM remote_agent_workflow_events ORDER BY rowid').all();
    expect(transport.compactWorkflowEvents(true)).toMatchObject({ action: 'dry-run', deleted: 1, compacted: 2 });
    expect(readRows()).toEqual([{ id: 'f1', data: payload }, { id: 'w1', data: payload }, { id: 'p1', data: '{}' }]);
    expect(transport.compactWorkflowEvents(false)).toMatchObject({ action: 'compacted', deleted: 1, compacted: 2 });
    const remaining = readRows();
    expect(remaining.map(r => r.id)).toEqual(['f1', 'w1']);
    for (const row of remaining)
      expect(JSON.parse(row.data)).toEqual({ reason: 'large', claim_check: { original_bytes: Buffer.byteLength(payload) } });
    expect(transport.compactWorkflowEvents(false)).toMatchObject({ deleted: 0, compacted: 0 });
  } finally {
    db.close();
    if (saved === undefined) delete process.env.ARCHON_HOME; else process.env.ARCHON_HOME = saved;
  }
});

test('targeted batch query reads only requested database runs', async () => {
  const root = tmp(),
    savedBin = process.env.SA_ARCHON_BIN,
    savedHome = process.env.ARCHON_HOME;
  delete process.env.SA_ARCHON_BIN;
  process.env.ARCHON_HOME = root;
  const db = new Database(join(root, 'archon.db'));
  db.exec(`
    CREATE TABLE remote_agent_workflow_runs (
      id TEXT PRIMARY KEY, workflow_name TEXT, conversation_id TEXT, codebase_id TEXT,
      status TEXT, outcome TEXT, user_message TEXT, metadata TEXT, parent_conversation_id TEXT,
      parent_run_id TEXT, adopted_from_run_id TEXT, started_at TEXT, completed_at TEXT,
      last_activity_at TEXT, working_path TEXT, user_id TEXT, output_root TEXT,
      checkout_baseline TEXT, origin TEXT
    );
    CREATE TABLE remote_agent_workflow_events (
      id TEXT PRIMARY KEY, workflow_run_id TEXT, event_type TEXT, step_index INTEGER,
      step_name TEXT, data TEXT, created_at TEXT, event_order INTEGER
    );
  `);
  const insert = db.query(`INSERT INTO remote_agent_workflow_runs VALUES
    (?, 'targeted', NULL, NULL, 'completed', NULL, '', '{}', NULL, NULL, NULL,
     '2026-10-30T00:00:00.000Z', '2026-10-30T00:00:01.000Z',
     '2026-10-30T00:00:01.000Z', NULL, NULL, NULL, NULL, '{}')`);
  for (const id of ['r-1', 'r-2', 'extra']) insert.run(id);
  db.close();
  try {
    const runs = await transport.getRunsAsync(['r-2', 'missing'], root, { timeoutMs: 1000 });
    expect([...runs.keys()]).toEqual(['r-2']);
    expect(runs.get('r-2')).toMatchObject({ id: 'r-2', status: 'completed', nodes: [] });
    const projections = transport.runProjections(['r-1', 'r-2', 'missing']);
    expect([...projections!.keys()]).toEqual(['r-1', 'r-2']);
    expect(projections!.get('r-1')).toMatchObject({ id: 'r-1', status: 'completed' });
  } finally {
    const { closeDatabase } = await import('@archon/core/db/connection');
    await closeDatabase();
    if (savedBin === undefined) delete process.env.SA_ARCHON_BIN;
    else process.env.SA_ARCHON_BIN = savedBin;
    if (savedHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = savedHome;
  }
});

test('worker launches clear CLI routing identity while queries preserve it', async () => {
  const root = tmp(),
    bin = join(root, 'wetamp', 'bin', 'archon'),
    launch = join(root, 'launch'),
    query = join(root, 'query'),
    detached = join(root, 'detached'),
    saved = { ...process.env };
  mkdirSync(join(root, 'wetamp', 'bin'), { recursive: true });
  writeFileSync(
    bin,
    `#!/bin/sh\nprintf '%s|%s' "\${SA_SERVED_RUN-x}" "\${SA_HISTORICAL_RUN-x}" > "$3"\n`,
    { mode: 0o755 }
  );
  Object.assign(process.env, {
    SA_ARCHON_BIN: bin,
    SA_SERVED_RUN: 'served',
    SA_HISTORICAL_RUN: 'historical',
    SUPERAGENT_HOME: join(root, 'sa'),
  });
  try {
    transport.archon(['workflow', 'run', launch, '--detach']);
    transport.archon(['workflow', 'status', query]);
    transport.archonDetached(
      ['workflow', 'wake', detached],
      join(root, 'detached.log'),
      undefined,
      false,
      root
    );
    for (let i = 0; i < 100 && !existsSync(detached); i++) await Bun.sleep(20);
    expect(readFileSync(launch, 'utf8')).toBe('|');
    expect(readFileSync(detached, 'utf8')).toBe('|');
    expect(readFileSync(query, 'utf8')).toBe('served|historical');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('error excerpts preserve the first line and stack tail within the limit', () => {
  const first =
    'TypeError: require() async module "/workspace/wetamp/src/cli.ts" is unsupported. use "await import()" instead.';
  const error =
    first + '\n' + '    at main (/workspace/wetamp/src/cli.ts:530:12)\n'.repeat(30) + 'Bun v1.4.3';
  for (const limit of [200, 400]) {
    const excerpt = transport.errorExcerpt(error, limit);
    expect(excerpt).toStartWith(first);
    expect(excerpt).toEndWith('Bun v1.4.3');
    expect(excerpt).toContain('…');
    expect(excerpt.length).toBeLessThanOrEqual(limit);
  }
  expect(transport.errorExcerpt('  short error\n')).toBe('short error');
  expect(transport.errorExcerpt('')).toBe('');
  expect(transport.errorExcerpt('x'.repeat(200), 200)).toBe('x'.repeat(200));
  expect(transport.errorExcerpt('x'.repeat(500), 200).length).toBe(200);
  expect(transport.tail('abcdef', 3)).toBe('def');
});

test('native wait enforces bounded transport and rejects broken notifications', () => {
  const spawn = spyOn(Bun, 'spawnSync').mockReturnValue({
    exitCode: 3,
    stdout: Buffer.from(
      JSON.stringify({
        ok: true,
        action: 'wait',
        runId: 'r',
        result: 'deadline',
        observedStatus: 'running',
      })
    ),
    stderr: Buffer.from('attached'),
  } as ReturnType<typeof Bun.spawnSync>);
  try {
    expect(transport.waitNotification('r', '/tmp', 60)).toMatchObject({ kind: 'deadline' });
    expect(spawn.mock.calls[0]?.[1]).toMatchObject({
      timeout: 60_000 + transport.QUERY_TIMEOUT_MS,
    });
    expect(spawn.mock.calls[0]?.[0]).toEqual(expect.arrayContaining(['wait', '--timeout', '60']));
    expect(transport.waitNotification('r', '/tmp', 0.1251)).toMatchObject({ kind: 'deadline' });
    expect(spawn.mock.calls[1]?.[1]).toMatchObject({ timeout: 126 + transport.QUERY_TIMEOUT_MS });
    expect(spawn.mock.calls[1]?.[0]).toEqual(expect.arrayContaining(['--timeout', '0.1251']));
    for (const seconds of [0, -1, NaN, Infinity, Number.MAX_VALUE])
      expect(() => transport.waitNotification('r', '/tmp', seconds)).toThrow('positive finite');
    expect(spawn).toHaveBeenCalledTimes(2);
    for (const result of ['attention', 'owner_lost', 'aborted', 'not_found'] as const) {
      spawn.mockReturnValue({
        exitCode: 0,
        stdout: Buffer.from(
          JSON.stringify({
            ok: true,
            action: 'wait',
            runId: 'r',
            result,
            ...(result === 'attention'
              ? {
                  attention: {
                    kind: 'stalled_tool_calls',
                    runId: 'r',
                    status: 'running',
                    calls: [],
                  },
                }
              : { observedStatus: 'running' }),
          })
        ),
        stderr: Buffer.alloc(0),
      } as ReturnType<typeof Bun.spawnSync>);
      if (result === 'aborted' || result === 'not_found')
        expect(() => transport.waitNotification('r', '/tmp', 60)).toThrow(result);
      else expect(transport.waitNotification('r', '/tmp', 60)).toMatchObject({ kind: result });
    }
    spawn.mockReturnValue({
      exitCode: -1,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    } as ReturnType<typeof Bun.spawnSync>);
    expect(() => transport.waitNotification('r', '/tmp', 60)).toThrow('timed out after 180s');
    spawn.mockReturnValue({
      exitCode: 1,
      stdout: Buffer.from('{"ok":false,"error":"not_found"}'),
      stderr: Buffer.alloc(0),
    } as ReturnType<typeof Bun.spawnSync>);
    expect(() => transport.waitNotification('r', '/tmp', 1)).toThrow('not_found');
  } finally {
    spawn.mockRestore();
  }
});

test('wait transport allows cold startup and shutdown beyond the former one-second margin', () => {
  const spawn = spyOn(Bun, 'spawnSync').mockImplementation(function <
    const In extends Bun.SpawnOptions.Writable = 'ignore',
    const Out extends Bun.SpawnOptions.Readable = 'pipe',
    const Err extends Bun.SpawnOptions.Readable = 'pipe',
  >(
    command:
      | string[]
      | (Bun.SpawnOptions.SpawnSyncOptions<In, Out, Err> & { cmd: string[]; onExit?: never }),
    options?: Bun.SpawnOptions.SpawnSyncOptions<In, Out, Err>
  ): Bun.SyncSubprocess<Out, Err> {
    const args = Array.isArray(command) ? command : command.cmd;
    const config = Array.isArray(command) ? options : command;
    const nativeMs = Number(args[args.indexOf('--timeout') + 1]) * 1000;
    // Deterministic lifecycle simulation: no real sleep or run mutation.
    const requiredMs = 2500 + nativeMs + 2500;
    const timedOut = Number(config?.timeout) < requiredMs;
    return {
      exitCode: timedOut ? -1 : 3,
      stdout: Buffer.from(
        timedOut
          ? ''
          : JSON.stringify({
              ok: true,
              action: 'wait',
              runId: 'r',
              result: 'deadline',
              observedStatus: 'running',
            })
      ),
      stderr: Buffer.alloc(0),
    } as Bun.SyncSubprocess<Out, Err>;
  });
  try {
    expect(transport.waitNotification('r', '/tmp', 60)).toMatchObject({ kind: 'deadline' });
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    spawn.mockRestore();
  }
});

test('BYPASS_CAPACITY run counts are observed and launch reservations remain exclusive', () => {
  const savedSa = process.env.SUPERAGENT_HOME;
  const saved = process.env.ARCHON_HOME,
    root = tmp();
  process.env.ARCHON_HOME = root;
  process.env.SUPERAGENT_HOME = root;
  const db = new Database(join(root, 'archon.db'));
  db.exec('create table remote_agent_workflow_runs (status text)');
  try {
    for (const status of [
      'paused',
      'completed',
      'failed',
      'cancelled',
      'pending',
      'running',
      'unknown',
    ]) {
      db.exec('delete from remote_agent_workflow_runs');
      db.query('insert into remote_agent_workflow_runs values (?)').run(status);
      const admission = transport.admitRun();
      expect(admission.ok).toBe(true);
      if (admission.ok) admission.release();
    }
    db.exec('delete from remote_agent_workflow_runs');
    writeFileSync(join(root, 'run-admission.json'), '{}');
    expect(transport.admitRun()).toMatchObject({ ok: false, reason: 'launch_reserved' });
  } finally {
    db.close();
    if (savedSa === undefined) delete process.env.SUPERAGENT_HOME;
    else process.env.SUPERAGENT_HOME = savedSa;
    if (saved === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = saved;
  }
});

// prettier-ignore
test('reportRuns filters workflow_parse_warnings by default and provider_event when opted out', () => {
  const root = tmp(), saved = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = root;
  const db = new Database(join(root, 'archon.db'));
  db.run('CREATE TABLE remote_agent_workflow_runs (id TEXT, workflow_name TEXT, status TEXT, started_at TEXT, completed_at TEXT, metadata TEXT)');
  db.run('CREATE TABLE remote_agent_workflow_events (workflow_run_id TEXT, event_type TEXT, step_name TEXT, created_at TEXT, event_order INTEGER, data TEXT)');
  db.run("INSERT INTO remote_agent_workflow_runs VALUES ('old', 'sa', 'completed', '2026-10-09T00:00:00Z', '2026-10-09T00:01:00Z', '{}'), ('cur', 'sa', 'completed', '2026-10-10T00:00:00Z', '2026-10-10T00:01:00Z', '{}')");
  const ev = db.prepare("INSERT INTO remote_agent_workflow_events VALUES (?, ?, 'code-a', '2026-10-10T00:00:00Z', ?, ?)");
  ev.run('old', 'node_completed', 1, '{}'); ev.run('old', 'provider_event', 2, 'not-json'); ev.run('old', 'workflow_parse_warnings', 3, 'not-json');
  ev.run('cur', 'node_completed', 1, '{}'); ev.run('cur', 'provider_event', 2, '{"attemptId":"a","seq":0}'); ev.run('cur', 'workflow_parse_warnings', 3, 'not-json');
  db.close();
  try {
    const cur = transport.reportRuns('2026-10-10T00:00:00Z', '2026-10-11T00:00:00Z');
    expect(cur.has('old')).toBe(false);
    expect(cur.get('cur')?.events.map(e => e.event_type)).toEqual(['node_completed', 'provider_event']);
    const older = transport.reportRuns('', '2026-10-10T00:00:00Z', { includeProviderEvents: false });
    expect(older.has('cur')).toBe(false);
    expect(older.get('old')?.events.map(e => e.event_type)).toEqual(['node_completed']);
    expect(transport.reportRuns('2026-10-12T00:00:00Z', '2026-10-13T00:00:00Z').size).toBe(0);
  } finally {
    if (saved === undefined) delete process.env.ARCHON_HOME; else process.env.ARCHON_HOME = saved;
  }
});

// prettier-ignore
test('reportRuns preserves same-table keyless events and deduplicates cross-table archive copies', () => {
  const root = tmp(), saved = process.env.ARCHON_HOME;
  process.env.ARCHON_HOME = root;
  const db = new Database(join(root, 'archon.db'));
  try {
    db.run('CREATE TABLE remote_agent_workflow_runs (id TEXT, workflow_name TEXT, status TEXT, started_at TEXT, completed_at TEXT, metadata TEXT)');
    db.run('CREATE TABLE remote_agent_workflow_events (workflow_run_id TEXT, event_type TEXT, step_name TEXT, created_at TEXT, event_order INTEGER, data TEXT)');
    db.run("INSERT INTO remote_agent_workflow_runs VALUES ('r1', 'sa', 'failed', '2026-10-10T00:00:00Z', '2026-10-10T00:01:00Z', '{}')");
    const ins = db.prepare("INSERT INTO remote_agent_workflow_events VALUES ('r1', ?, ?, '2026-10-10T00:00:00Z', 0, ?)");
    ins.run('provider_event', 'code-a', '{"seq":0}'); ins.run('provider_event', 'code-a', '{"seq":0}');
    ins.run('provider_event', 'code-a', '{"seq":1}'); ins.run('node_failed', null, '{"seq":2}');
    const single = transport.reportRuns('2026-10-10T00:00:00Z', '2026-10-11T00:00:00Z').get('r1')!.events;
    expect(single.map(e => [e.event_type, (e.data as { seq: number }).seq])).toEqual([
      ['provider_event', 0], ['provider_event', 0], ['provider_event', 1], ['node_failed', 2],
    ]);
    db.run('CREATE TABLE remote_agent_workflow_event_archive AS SELECT * FROM remote_agent_workflow_events WHERE 0');
    db.run("INSERT INTO remote_agent_workflow_event_archive VALUES ('r1', 'provider_event', 'code-a', '2026-10-10T00:00:00Z', 0, '{\"seq\":0}'), ('r1', 'node_failed', NULL, '2026-10-10T00:00:00Z', 0, '{\"seq\":2}'), ('r1', 'node_completed', 'code-a', '2026-10-10T00:00:00Z', 0, '{\"seq\":3}')");
    const dual = transport.reportRuns('2026-10-10T00:00:00Z', '2026-10-11T00:00:00Z').get('r1')!.events;
    expect(dual.map(e => [e.event_type, (e.data as { seq: number }).seq])).toEqual([
      ['provider_event', 0], ['provider_event', 0], ['provider_event', 1], ['node_failed', 2], ['node_completed', 3],
    ]);
  } finally {
    db.close();
    if (saved === undefined) delete process.env.ARCHON_HOME; else process.env.ARCHON_HOME = saved;
  }
});

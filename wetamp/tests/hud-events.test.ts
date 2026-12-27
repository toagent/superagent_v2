import { cockpit } from '../src/board/cockpit';
import { engineDay } from '../src/config';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { handler } from '../src/web/server';
import { observedUsage, hudEvents, toolKind } from '../src/web/events';
import { tmp } from './helpers';

function fixture() {
  const root = tmp(),
    archon = join(root, 'archon'),
    gen = join(root, 'gen');
  mkdirSync(join(root, 'runs'), { recursive: true });
  mkdirSync(join(gen, '.archon/workflows/sa-test'), { recursive: true });
  mkdirSync(archon);
  process.env.SUPERAGENT_HOME = root;
  process.env.ARCHON_HOME = archon;
  delete process.env.DATABASE_URL;
  writeFileSync(
    join(gen, '.archon/workflows/sa-test/sa-test.yaml'),
    'nodes:\n  - id: code-one\n    model: "@sa-coder"\n  - id: verify-one\n'
  );
  const db = new Database(join(archon, 'archon.db'));
  db.exec(
    'CREATE TABLE remote_agent_workflow_runs (id TEXT PRIMARY KEY, workflow_name TEXT); CREATE TABLE remote_agent_workflow_events (event_order INTEGER, workflow_run_id TEXT, event_type TEXT, step_name TEXT, data TEXT, created_at TEXT);'
  );
  const register = (run_id = 'delivery', archon_run_id = 'engine') => {
    writeFileSync(
      join(root, `runs/${run_id}.json`),
      JSON.stringify({
        run_id,
        archon_run_id,
        repo: process.cwd(),
        gen_dir: gen,
        branch: 'sa/test',
        workflow: 'sa-test',
      })
    );
    db.query('INSERT INTO remote_agent_workflow_runs VALUES (?, ?)').run(
      archon_run_id,
      `sa-${run_id}`
    );
  };
  register();
  db.query('INSERT INTO remote_agent_workflow_runs VALUES (?, ?)').run(
    'unregistered',
    'sa-missing'
  );
  const add = (seq: number, type: string, step: string | null, data: object = {}, run = 'engine') =>
    db
      .query('INSERT INTO remote_agent_workflow_events VALUES (?, ?, ?, ?, ?, ?)')
      .run(seq, run, type, step, JSON.stringify(data), new Date().toISOString());
  return { db, add, register };
}

test('event_order pagination is lossless and projects only delivery lifecycle events', () => {
  const { db, add } = fixture();
  try {
    add(1, 'node_started', 'code-one');
    add(2, 'node_skipped', 'code-one');
    add(3, 'node_completed', 'code-one', { tokens: { input: 12 }, duration_ms: 34 });
    add(4, 'node_failed', 'verify-one', {}, 'unregistered');
    add(5, 'workflow_completed', null);
    const first = hudEvents('0', '2'),
      second = hudEvents(first.cursor, '2');
    expect(first).toMatchObject({
      cursor: '3',
      more: true,
      events: [
        { seq: 1, kind: 'node_start', role: 'coder' },
        { seq: 3, kind: 'node_done', tokens: 12, ms: 34 },
      ],
    });
    expect(second).toMatchObject({
      cursor: '5',
      more: false,
      events: [{ seq: 5, kind: 'run_done', role: null }],
    });
    expect([...first.events, ...second.events].map(event => event.seq)).toEqual([1, 3, 5]);
  } finally {
    db.close();
  }
});

test('a run registered after the first page remains reachable', () => {
  const { db, add, register } = fixture();
  try {
    add(1, 'node_started', 'code-one');
    const first = hudEvents('0', '1');
    register('later', 'later-engine');
    add(2, 'workflow_completed', null, {}, 'later-engine');
    expect(hudEvents(first.cursor, '1')).toMatchObject({
      cursor: '2',
      events: [{ seq: 2, run: 'later', kind: 'run_done' }],
    });
  } finally {
    db.close();
  }
});

test('excluded rows still advance the scan cursor', () => {
  const { db, add } = fixture();
  try {
    add(1, 'node_failed', 'verify-one', {}, 'unregistered');
    const page = hudEvents('0', '1');
    expect(page).toMatchObject({ cursor: '1', more: false, events: [] });
    expect(hudEvents(page.cursor, '1').events).toEqual([]);
  } finally {
    db.close();
  }
});

test('tool projection classifies machine names and never serializes tool input', () => {
  const { db, add } = fixture(),
    fake = 'tok' + '_fixture_value',
    path = '/Users/x/secret/file.ts';
  try {
    add(1, 'provider_event', 'code-one', {
      event: { type: 'tool_call', name: 'Edit', rawInput: { path, command: fake } },
    });
    const page = hudEvents('0', '10'),
      serialized = JSON.stringify(page);
    expect(page.events).toEqual([expect.objectContaining({ kind: 'tool', tool: 'edit' })]);
    expect(serialized).not.toContain(path);
    expect(serialized).not.toContain(fake);
    expect(
      ['exec_command', 'Read', 'mcp__x', 'StructuredOutput', 'spawn_agent', 'unknown'].map(toolKind)
    ).toEqual(['exec', 'read', 'mcp', 'structured', 'subagent', 'other']);
  } finally {
    db.close();
  }
});

test('/sa/events shares authentication, avoids snapshot refresh, and rejects Postgres', async () => {
  process.env.DATABASE_URL = 'postgres://fixture';
  let updates = 0;
  const update = async () => {
    updates++;
  };
  const get = handler(
    39890,
    'fixture',
    () => ({}),
    'http://unused',
    fetch,
    undefined,
    undefined,
    update
  );
  const request = (path: string) =>
    new Request(`http://127.0.0.1:39890${path}`, { headers: { host: '127.0.0.1:39890' } });
  expect((await get(request('/sa/events'))).status).toBe(401);
  const response = await get(request('/sa/events?t=fixture'));
  expect(response.status).toBe(501);
  expect(await response.text()).toContain('Postgres');
  expect(updates).toBe(0);
});

test('observed receipts survive adoption, exclude historical days and consume cached sessions once', () => {
  const { db, add } = fixture();
  const root = process.env.SUPERAGENT_HOME!;
  const state = new Database(join(root, 'state.db'));
  try {
    const file = join(root, 'runs/delivery.json');
    const record = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...record, adoptions: [{ from: 'old', to: 'engine' }] }));
    state.exec(`CREATE TABLE policy_attempts(run_id,node,attempt_id,model,provider,tokens_json,updated_at);
      INSERT INTO policy_attempts VALUES ('old','code-one','a','demo','codex','{"input":9,"output":1}',datetime('now')),
      ('engine','code-one','b','demo','codex','{"input":10,"output":2}',datetime('now')),
      ('engine','code-one','b','demo','codex','{"input":10,"output":2}',datetime('now'))`);
    add(1, 'node_completed', 'code-one', { attempt: { id: 'a' } }, 'old');
    db.exec("UPDATE remote_agent_workflow_events SET created_at='2020-01-01T00:00:00Z'");
    add(2, 'node_completed', 'code-one', { attempt: { id: 'b' }, session_id: 'same' });
    const snap = {
      at: new Date().toISOString(),
      rows: [{ run_id: 'delivery' }],
      summary: {},
    } as import('../src/board/data').Snapshot;
    const live = observedUsage(snap);
    expect(live.runs.get('delivery')).toBe(22);
    expect(live.today).toMatchObject([{ total: 12, owner: { role: 'coder' } }]);
    const x = { client: 'codex', id: 'same', total: 12, owner: { run_id: 'delivery' } };
    snap.usage = {
      sessions: [x],
      today: { day: engineDay(Date.now()), sessions: [x] },
    } as typeof snap.usage;
    expect(observedUsage(snap).today).toEqual([]);
    expect(observedUsage(snap).runs.get('delivery')).toBe(10);
    const other = { ...x, id: 'distinct', total: 7, model: 'demo' };
    Object.assign(snap.usage!, {
      status: 'unavailable',
      daily: [],
      sessions: [x, other],
      today: { day: engineDay(Date.now()), status: 'unavailable', sessions: [x, other] },
    });
    const partial = observedUsage(snap);
    const view = cockpit({ ...snap, rows: [] }, Date.parse(snap.at), partial);
    expect(view.tokenRows?.reduce((n, r) => n + r.total, 0)).toBe(19);
  } finally {
    state.close();
    db.close();
  }
});

test('snapshot stream shares refresh and releases both cancel and abort subscriptions', async () => {
  const { db } = fixture();
  db.close();
  let loads = 0;
  const handle = handler(
    39890,
    'fixture',
    () => ({ running: loads }),
    'http://unused',
    fetch,
    undefined,
    undefined,
    async () => {
      loads++;
    }
  );
  const controller = new AbortController();
  const request = (path: string, accept = '') =>
    new Request('http://localhost:39890/sa/events' + path, {
      signal: controller.signal,
      headers: { host: 'localhost:39890', accept },
    });
  expect((await handle(request('?stream=1'))).status).toBe(401);
  const first = await handle(request('?t=fixture', 'text/event-stream'));
  const reader = first.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('"running":1');
  const second = await handle(request('?t=fixture&stream=1'));
  const other = second.body!.getReader();
  await other.read();
  await reader.read();
  writeFileSync(join(process.env.SUPERAGENT_HOME!, 'heartbeat.json'), '{}');
  await Promise.all([reader.read(), other.read()]);
  expect(loads).toBe(3);
  await reader.cancel();
  controller.abort();
  expect((await other.read()).done).toBe(true);
});

test('toolKind 对齐三端 cgm-code MCP、Codex mcpToolCall 与 agy 原生工具分类', () => {
  expect(toolKind('mcp__cgm-code__search_code')).toBe('read');
  expect(toolKind('mcp_cgm-code_query_repository')).toBe('read');
  expect(toolKind('mcp__github__list_issues')).toBe('mcp');
  expect(toolKind('mcp_demo_tool')).toBe('mcp');
  expect(
    toolKind('call_mcp_tool', { rawInput: { ServerName: 'cgm-code', ToolName: 'search_code' } })
  ).toBe('read');
  expect(
    toolKind('call_mcp_tool', { rawInput: { ServerName: 'github', ToolName: 'list_issues' } })
  ).toBe('mcp');
  expect(toolKind('mcpToolCall', { title: 'cgm-code/search_code' })).toBe('read');
  expect(toolKind('mcpToolCall', { title: 'github/list_issues' })).toBe('mcp');
  expect(toolKind('search_code', { title: 'cgm-code/search_code' })).toBe('read');
  expect(toolKind('list_issues', { title: 'github/list_issues' })).toBe('mcp');
  expect(toolKind('run_command')).toBe('exec');
  expect(toolKind('command_execution')).toBe('exec');
  for (const name of ['read_file', 'view_file', 'list_dir', 'find_by_name', 'grep_search'])
    expect(toolKind(name), name).toBe('read');
  for (const name of ['edit_file', 'write_file']) expect(toolKind(name), name).toBe('edit');
  expect(toolKind('Read', { title: 'cgm-code/Read' })).toBe('read');
  expect(toolKind('Bash', { title: 'cgm-code/build.sh' })).toBe('exec');
});

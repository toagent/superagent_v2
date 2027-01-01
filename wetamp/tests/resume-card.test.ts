import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { engineDateTime } from '../src/config';
import { Coordination, type RunRef } from '../src/coord';
import { cleanJob } from '../src/jobs';
import { responsibilityList, resumeCard, waitingAsks, waitingRuns } from '../src/resume-card';
process.env.TZ = 'Asia/Taipei';
const trackTempRoot = trackTempRoots();
const tmp = (): string => trackTempRoot(mkdtempSync(join(tmpdir(), 'resume-card-')));
const lines = (path: string, rows: unknown[]): void =>
  writeFileSync(path, rows.map(x => JSON.stringify(x)).join('\n'));
const ledger = (run_id: string, session_id: string): RunRef => ({
  run_id,
  archon_run_id: run_id,
  repo: '/r',
  controller: { client: 'codex', pid: 1, generation: 1, session_id },
});
describe('resume card', () => {
  test('responsibilities are rechecked against live run states in one batch', () => {
    const home = tmp(),
      // prettier-ignore
      waiting = (id: string, code = 'gate') => ({ id, kind: 'run' as const, what: code, code, waiting_for: code, waited_s: 0 });
    process.env.SUPERAGENT_HOME = home;
    // prettier-ignore
    writeFileSync(join(home, 'heartbeat.json'), JSON.stringify({ marshals: [{ owner: { client: 'claude', session_id: 's' }, waiting: [waiting('done'), waiting('resumed'), waiting('held'), waiting('unknown')] }] }));
    let reads = 0;
    const result = responsibilityList('s', items => {
      reads++;
      expect(items.map(item => item.id)).toEqual(['done', 'resumed', 'held', 'unknown']);
      // prettier-ignore
      return new Map<string, string | Error>([['done', 'cancelled'], ['resumed', 'running'], ['held', 'paused'], ['unknown', new Error('unreadable')]]);
    });
    expect(reads).toBe(1);
    expect(result.map(item => item.id)).toEqual(['held', 'unknown']);
    expect(result[1]?.waiting_for).toContain('状态未确认');
  });

  test('wait bridge returns only running and pending runs', () => {
    expect(
      waitingRuns(
        's',
        ['running', 'pending', 'held', 'completed'].map(status => ({ run_id: status, status }))
      ).map(run => run.status)
    ).toEqual(['running', 'pending']);
  });
  test('Stop and coordination recheck stale jobs against the persisted cleanup', () => {
    const home = tmp(),
      previous = process.env.SUPERAGENT_HOME,
      archon = process.env.ARCHON_HOME;
    const require = createRequire(import.meta.url);
    const { waiterGate } = require('../hooks/stop-gate.cjs');
    const { unread } = require('../hooks/coord.cjs');
    const owner = { client: 'claude', session_id: 's' };
    const payload = { session_id: 's', hook_event_name: 'Stop' };
    const job = {
      id: 'lost',
      kind: 'codex',
      state: 'lost',
      started_at: new Date(0).toISOString(),
      wrapper_pid: 99999999,
      pid: 0,
    };
    const waiting = (id: string) => ({ id, kind: 'job', waited_s: 600, waiting_for: id });
    const beat = join(home, 'heartbeat.json'),
      file = join(home, 'jobs', 'lost.json');
    process.env.SUPERAGENT_HOME = home;
    process.env.ARCHON_HOME = join(home, 'archon');
    try {
      mkdirSync(join(home, 'jobs'));
      lines(file, [{ ...job, worktree: { path: '/unremoved' } }]);
      const stale = JSON.stringify({ marshals: [{ owner, waiting: [waiting(job.id)] }] });
      writeFileSync(beat, stale);
      for (const client of ['claude', 'agy'])
        expect(waiterGate(payload, client)).toMatchObject({ decision: 'block' });
      expect(unread(home, owner)).toHaveLength(1);
      lines(file, [job]);
      cleanJob(job.id);
      expect(readFileSync(beat, 'utf8')).toBe(stale);
      for (const client of ['claude', 'agy']) expect(waiterGate(payload, client)).toBeNull();
      expect(unread(home, owner)).toEqual([]);
      lines(join(home, 'escape.json'), [{ ...job, ended_at: job.started_at }]);
      lines(join(home, 'jobs', 'empty.json'), [{ ...job, ended_at: '' }]);
      writeFileSync(join(home, 'jobs', 'broken.json'), '{');
      lines(join(home, 'jobs', 'worktree.json'), [
        { ...job, ended_at: job.started_at, worktree: { path: '/unremoved' } },
      ]);
      const ids = ['missing', 'empty', 'broken', '../escape', 'worktree'];
      lines(beat, [{ marshals: [{ owner, waiting: [waiting(job.id), ...ids.map(waiting)] }] }]);
      expect(responsibilityList('s').map(item => item.id)).toEqual(ids);
      expect(unread(home, owner)).toHaveLength(ids.length);
      expect(waiterGate(payload, 'claude')).toMatchObject({ decision: 'block' });
    } finally {
      if (previous === undefined) delete process.env.SUPERAGENT_HOME;
      else process.env.SUPERAGENT_HOME = previous;
      if (archon === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = archon;
    }
  });
  test('waiting asks returns only live pending asks for the originating session', () => {
    const state = join(tmp(), 'state.json'),
      decision = (id: string, status: string, session_id: string, expires_at: string) => ({
        id,
        status,
        title: `title-${id}`,
        expires_at,
        created_at: '2026-11-02T04:45:00Z',
        originator: { identity: { session_id } },
      });
    writeFileSync(
      state,
      JSON.stringify({
        decisions: {
          live: decision('live', 'pending', 's', '2026-11-02T06:00:00Z'),
          answered: decision('answered', 'answered', 's', '2026-11-02T06:00:00Z'),
          expired: decision('expired', 'pending', 's', '2026-11-02T04:00:00Z'),
          other: decision('other', 'pending', 'other', '2026-11-02T06:00:00Z'),
        },
      })
    );
    expect(waitingAsks('s', Date.parse('2026-11-02T05:00:00Z'), state)).toEqual([
      { id: 'live', title: 'title-live', waited_ms: 900_000 },
    ]);
  });
  test('Claude facts preserve quotes, replies, compression count, and owned unfinished runs', async () => {
    const home = tmp(),
      dir = join(home, 'projects', 'repo'),
      id = 'session-a',
      file = join(dir, `${id}.jsonl`);
    mkdirSync(dir, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = home;
    process.env.SUPERAGENT_HOME = home;
    mkdirSync(join(home, 'ntfy'), { recursive: true });
    // prettier-ignore
    writeFileSync(join(home, 'ntfy/state.json'), JSON.stringify({ decisions: { ask: { id: 'ask-1', status: 'pending', title: '是否继续', created_at: '2026-10-21T00:52:00Z', expires_at: '2026-10-21T02:00:00Z', originator: { identity: { session_id: id } } } } }));
    lines(file, [
      { type: 'system', subtype: 'compact_boundary', timestamp: '2026-10-21T01:01:30Z' },
      { type: 'user', timestamp: '2026-10-21T01:02:00Z', message: { content: 'first request' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'previous proposal' }] } },
      { type: 'user', timestamp: '2026-10-21T01:03:00Z', message: { content: 'do it' } },
      { type: 'user', message: { content: '<system-reminder>ignore</system-reminder>' } },
      { type: 'user', isMeta: true, message: { content: 'meta' } },
      { type: 'user', message: { content: 'x'.repeat(400) } },
    ]);
    const ledgers = [ledger('mine', id), ledger('done', id), ledger('other', 'other')];
    const now = new Date('2026-10-21T01:02:00Z').valueOf();
    const active = new Coordination({
      sa: home,
      runs: () => ledgers,
      status: l => (l.run_id === 'done' ? 'completed' : 'running'),
    }).unfinishedRuns(id);
    const card = await resumeCard(
      { session_id: id, transcript_path: file },
      'claude',
      active,
      now,
      {}
    );
    expect(card).toMatch(
      /【复位卡·第 1 次压缩】[\s\S]*tasks\.sh list[\s\S]*adopt[\s\S]*mine running[\s\S]*ask-1 是否继续（已等 10 分钟）[\s\S]*inbox --wait --timeout 7000[\s\S]*↳ 回应：previous proposal/
    );
    for (const text of ['done completed', 'other', 'system-reminder'])
      expect(card).not.toContain(text);
    expect(card!.indexOf('first request')).toBeLessThan(card!.indexOf('do it'));
    expect(card).not.toContain('x'.repeat(301));
    expect(card).toContain(
      `${engineDateTime(Date.parse('2026-10-21T01:02:00Z')).slice(5, 16)} first request`
    );
    for (const env of [{ ORCA_AGENT_SESSION_ID: 'o' }, { ORCA_STRUCTURED_SESSION: '1' }]) {
      const orca = await resumeCard(
        { session_id: id, transcript_path: file },
        'claude',
        active,
        now,
        env
      );
      expect(orca).toContain('superagent rollover start');
    }
  });
  test('counts the in-flight compact only when no recent marker is on disk', async () => {
    const home = tmp(),
      dir = join(home, 'projects', 'repo'),
      id = 'session-count',
      file = join(dir, `${id}.jsonl`),
      now = new Date('2026-10-21T01:05:00Z').valueOf();
    mkdirSync(dir, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = home;
    const count = async (timestamp?: string): Promise<number> => {
      lines(file, timestamp ? [{ type: 'system', subtype: 'compact_boundary', timestamp }] : []);
      const card = await resumeCard({ session_id: id, transcript_path: file }, 'claude', [], now);
      return Number(card!.match(/第 (\d+) 次压缩/)![1]);
    };
    expect(await count()).toBe(1);
    expect(await count('2026-10-21T01:02:59Z')).toBe(2);
    expect(await count('2026-10-21T01:03:00Z')).toBe(1);
  });
  test('Codex records keep earliest three and latest messages within the quote budget', async () => {
    const home = tmp(),
      dir = join(home, 'sessions', '2026', '10'),
      id = 'thread-b',
      file = join(dir, `rollout-${id}.jsonl`);
    mkdirSync(dir, { recursive: true });
    process.env.CODEX_HOME = home;
    const item = (type: string, text: string) => ({
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type, content: [{ type: 'text', text }] } },
    });
    lines(file, [
      { type: 'compacted' },
      item('AgentMessage', 'answer context'),
      ...Array.from({ length: 20 }, (_, i) =>
        item('UserMessage', `${String(i).padStart(2, '0')}-${'z'.repeat(390)}`)
      ),
    ]);
    const card = await resumeCard({ session_id: id, transcript_path: file }, 'codex', []);
    for (const text of ['00-', '01-', '02-', '19-']) expect(card).toContain(text);
    expect(card).toMatch(/省略 \d+ 条/);
    expect(Buffer.byteLength(card!)).toBeLessThanOrEqual(6144);
  });
  test('rejects paths outside the configured root, symlink escapes, and mismatched names', async () => {
    const base = tmp(),
      root = join(base, 'claude'),
      project = join(root, 'projects'),
      outside = join(base, 's.jsonl');
    mkdirSync(project, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = root;
    lines(outside, []);
    const link = join(project, 's.jsonl');
    symlinkSync(outside, link);
    const wrong = join(project, 'wrong.jsonl');
    lines(wrong, []);
    for (const transcript_path of [outside, link, wrong])
      expect(await resumeCard({ session_id: 's', transcript_path }, 'claude', [])).toBeNull();
  });
  test('hook is silent for non-compact and derived sessions', () => {
    const hook = join(import.meta.dir, '..', 'hooks', 'resume-card.cjs');
    const run = (payload: object, role = '') =>
      Bun.spawnSync(['node', hook, 'codex'], {
        stdin: new Blob([JSON.stringify(payload)]),
        env: { ...process.env, SUPERAGENT_ROLE: role },
        stdout: 'pipe',
      }).stdout.toString();
    expect(run({ hook_event_name: 'SessionStart', source: 'startup' })).toBe('');
    expect(run({ hook_event_name: 'SessionStart', source: 'compact' }, 'general')).toBe('');
  });
  test('hook supplies default homes when its environment omits them', () => {
    const home = tmp(),
      config = join(home, '.claude'),
      dir = join(config, 'projects', 'repo'),
      id = 'session-default-home',
      file = join(dir, `${id}.jsonl`),
      hook = join(import.meta.dir, '..', 'hooks', 'resume-card.cjs');
    mkdirSync(dir, { recursive: true });
    lines(file, [{ type: 'system', subtype: 'compact_boundary' }]);
    const result = Bun.spawnSync(['node', hook, 'claude'], {
      stdin: new Blob([
        JSON.stringify({
          hook_event_name: 'SessionStart',
          source: 'compact',
          session_id: id,
          transcript_path: file,
        }),
      ]),
      env: {
        ...process.env,
        HOME: home,
        CLAUDE_CONFIG_DIR: config,
        SUPERAGENT_HOME: '',
        ARCHON_HOME: '',
      },
      stdout: 'pipe',
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain('【复位卡');
    expect(result.stdout.toString()).not.toContain('advisory');
  });
  // prettier-ignore
  test('grok transcript extracts quotes and skips missing transcript without advisory', async () => {
    const home = tmp(), grokHome = join(home, '.grok'), dir = join(grokHome, 'sessions'), id = 'grok-s1', file = join(dir, `${id}.jsonl`);
    mkdirSync(dir, { recursive: true });
    lines(file, [
      { role: 'assistant', message: { content: [{ type: 'text', text: '已确认方案' }] }, timestamp: '2026-11-02T04:00:10Z' },
      { role: 'user', message: { content: [{ type: 'text', text: '继续执行' }] }, timestamp: '2026-11-02T04:00:20Z' },
      { type: 'system', subtype: 'compact_boundary', timestamp: '2026-11-02T04:01:00Z' },
    ]);
    const prev = process.env.GROK_HOME;
    process.env.GROK_HOME = grokHome;
    try {
      const card = await resumeCard({ session_id: id, transcript_path: file }, 'grok', [], Date.parse('2026-11-02T04:01:30Z'));
      expect(card).toContain('【复位卡·第 1 次压缩】');
      expect(card).toContain('继续执行');
      expect(card).toContain('已确认方案');
      expect(await resumeCard({ session_id: id }, 'grok', [])).toBeNull();
      const hook = join(import.meta.dir, '..', 'hooks', 'resume-card.cjs');
      const skip = Bun.spawnSync(['node', hook, 'grok'], { stdin: new Blob([JSON.stringify({ hook_event_name: 'SessionStart', source: 'compact', session_id: id })]), env: { ...process.env, HOME: home, GROK_HOME: grokHome, SUPERAGENT_ROLE: '' }, stdout: 'pipe' });
      expect(skip.exitCode).toBe(0);
      expect(skip.stdout.toString()).toBe('');
    } finally {
      if (prev === undefined) delete process.env.GROK_HOME; else process.env.GROK_HOME = prev;
    }
  });
  test('responsibilityList skips fake runs while keeping normal retro_required runs', () => {
    const previous = process.env.SUPERAGENT_HOME;
    const home = tmp(),
      fakeGen = join(home, 'gen', 'fake-run'),
      realGen = join(home, 'gen', 'real-run');
    mkdirSync(join(home, 'runs'), { recursive: true });
    mkdirSync(fakeGen, { recursive: true });
    mkdirSync(realGen, { recursive: true });
    writeFileSync(join(fakeGen, 'engine.json'), JSON.stringify({ fake: true }));
    writeFileSync(join(realGen, 'engine.json'), JSON.stringify({ fake: false }));
    writeFileSync(
      join(home, 'heartbeat.json'),
      JSON.stringify({ marshals: [{ owner: { client: 'shell', session_id: 's' }, waiting: [] }] })
    );
    const writeRun = (id: string, gen_dir: string) =>
      writeFileSync(
        join(home, 'runs', `${id}.json`),
        JSON.stringify({
          run_id: id,
          archon_run_id: id,
          gen_dir,
          started_at: '2026-11-06T00:00:00Z',
          controller: { client: 'shell', session_id: 's' },
          retro_required: true,
        })
      );
    writeRun('fake-run', fakeGen);
    writeRun('real-run', realGen);
    writeRun('no-engine', join(home, 'gen', 'missing'));
    process.env.SUPERAGENT_HOME = home;
    try {
      const states = () =>
        new Map([
          ['fake-run', 'completed'],
          ['real-run', 'completed'],
          ['no-engine', 'completed'],
        ]);
      expect(
        responsibilityList('s', states)
          .map(item => item.id)
          .sort()
      ).toEqual(['no-engine', 'real-run']);
    } finally {
      if (previous === undefined) delete process.env.SUPERAGENT_HOME;
      else process.env.SUPERAGENT_HOME = previous;
    }
  });
});

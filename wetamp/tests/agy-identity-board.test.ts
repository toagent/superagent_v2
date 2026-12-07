import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { attach, ownership, parsePs, psRows } from '../src/board/activity';
import { findSessions, readLive, settle } from '../src/board/terminals';
import { Coordination, type Identity } from '../src/coord';
import { Rollover } from '../src/rollover';
import { tmp } from './helpers';

const now = Date.parse('2026-10-10T12:00:00Z');
const start = 'Sat Oct 10 11:00:00 2026';
const identity: Identity = {
  client: 'agy',
  pid: 42,
  pid_start: start,
  host: hostname(),
  session_id: 'alpha',
};

function boardFixture(beats: { id?: string; cwd: string; start?: string; age?: number }[]) {
  const live = tmp();
  for (const [i, beat] of beats.entries())
    writeFileSync(
      join(live, `${i}.json`),
      JSON.stringify({
        ...identity,
        session_id: beat.id,
        pid_start: beat.start ?? start,
        cwd: beat.cwd,
        event: 'Stop',
        at: new Date(now - (beat.age ?? 0)).toISOString(),
      })
    );
  const rows = psRows(`42 1 ?? 20.0 01:00:00 ${start} /bin/agy acp`);
  const sessions = findSessions(rows);
  const processes = parsePs(rows, now, new Set());
  expect(processes).toEqual([]);
  const attached = attach(rows, sessions, [], processes, readLive(live, now, true), null);
  const terms = settle(
    attached.sessions,
    attached.bound,
    new Map([[42, '/shared']]),
    new Map(),
    now
  );
  const owner = (cwd: string, controller?: Identity) =>
    ownership({ run_id: 'r', cwd, controller }, rows, sessions, terms, [42], () => ({
      state: 'online',
      activity: 'idle',
    }));
  return { terms, owner };
}

test('board projects and attributes ACP conversations even when both PID and cwd coincide', () => {
  const { terms, owner } = boardFixture([
    { id: 'alpha', cwd: '/same', age: 300_000 },
    { id: 'beta', cwd: '/same' },
    { id: 'gamma', cwd: '/different' },
    { id: 'alpha', cwd: '/outdated', age: 400_000 },
    { id: 'old-process', cwd: '/different', start: 'old lifetime' },
  ]);
  expect(terms.map(t => [t.session_id, t.cwd, t.pid]).sort()).toEqual([
    ['alpha', '/same', 42],
    ['beta', '/same', 42],
    ['gamma', '/different', 42],
  ]);
  for (const id of ['alpha', 'beta', 'gamma'])
    expect(owner('/same', { ...identity, session_id: id })).toEqual({
      owner: 42,
      owner_session_id: id,
      inferred: false,
    });
  expect(owner('/same', { ...identity, session_id: 'missing' }).owner).toBeNull();
  expect(owner('/same').owner).toBeNull();
  expect(owner('/different')).toEqual({ owner: 42, owner_session_id: 'gamma', inferred: true });
});

test('ACP with missing or empty conversation identity remains unknown', () => {
  const { terms, owner } = boardFixture([{ cwd: '/missing' }, { id: '', cwd: '/empty' }]);
  expect(terms).toMatchObject([{ pid: 42, session_id: null, cwd: null, state: 'unknown' }]);
  expect(owner('/shared').owner).toBeNull();
});

test('structured agy enters rollover and rejects legacy DB without Orca session identity', async () => {
  const sa = tmp();
  mkdirSync(join(sa, 'live'));
  const r = new Rollover({
    env: { ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: '', SA_ORCA_BIN: '/orca' },
    coord: new Coordination({ sa }),
    who: () => identity,
    exists: path => path === '/orca',
    tasks: () => {
      throw new Error('unexpected task mutation');
    },
  });
  for (const orca_session_id of [undefined, '']) {
    writeFileSync(
      join(sa, 'live/alpha.json'),
      JSON.stringify({
        ...identity,
        orca_session_id,
        transcript_path: join(sa, 'legacy.db'),
      })
    );
    await expect(r.start(undefined, '请换会话')).rejects.toThrow('缺少 Orca 会话 ID');
  }
  r.d.env.ORCA_STRUCTURED_SESSION = '0';
  await expect(r.start(undefined, '请换会话')).rejects.toThrow('仅 Orca 内支持自动交接');
});

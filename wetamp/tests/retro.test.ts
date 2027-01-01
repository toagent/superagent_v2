import { afterAll, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { applyRetro, main, retroHints, validateRetro, type Ledger } from '../src/cli';
import {
  caller,
  controlRetro,
  coord,
  runScope,
  type Controller,
  type Identity,
} from '../src/coord';
import { responsibilityList } from '../src/resume-card';
import { retroCoverage } from '../src/report';
import { gitRepo } from './helpers';

const roots = trackTempRoots(),
  savedHome = process.env.SUPERAGENT_HOME,
  by = { client: 'codex', pid: 1, generation: 1, session_id: 's' } as Controller;
let home: string;
const tmp = (): string => roots(mkdtempSync(join(tmpdir(), 'retro-')));
beforeEach(() => {
  home = tmp();
  process.env.SUPERAGENT_HOME = home;
  mkdirSync(join(home, 'runs'), { recursive: true });
});
afterAll(() => {
  if (savedHome === undefined) delete process.env.SUPERAGENT_HOME;
  else process.env.SUPERAGENT_HOME = savedHome;
});
const ledger = (id = 'r'): Ledger => ({
  run_id: id,
  archon_run_id: id,
  repo: home,
  controller: by,
  gen_dir: join(home, 'gen', id),
  plan: join(home, 'plan.json'),
  branch: `sa/${id}`,
  workflow: `sa-${id}`,
  console: 'codex',
  started_at: '2026-11-06T00:00:00Z',
  transcript: '',
  log: '',
});

test('retro validates entry count, empty values, and Unicode code-point limit', () => {
  expect(validateRetro([' a ', 'b', 'c'], ['好'])).toEqual({
    effect: ['a', 'b', 'c'],
    improve: ['好'],
  });
  expect(() => validateRetro(['a', 'b', 'c', 'd'], ['x'])).toThrow('1-3');
  expect(() => validateRetro([''], ['x'])).toThrow('must not be empty');
  expect(validateRetro(['你'.repeat(200)], ['好'.repeat(200)]).effect[0]).toHaveLength(200);
  expect(() => validateRetro(['你'.repeat(201)], ['好'])).toThrow(
    '--effect exceeds 200 characters by 1'
  );
  expect(() => validateRetro(['你'], ['好'.repeat(100), '好'.repeat(101)])).toThrow(
    '--improve exceeds 200 characters by 1'
  );
});

test('retro revision keeps five prior versions and derived roles cannot write', () => {
  const value = ledger();
  expect(() => applyRetro(value, { effect: ['x'], improve: ['y'] }, by, false)).toThrow(
    'not terminal'
  );
  for (let revision = 1; revision <= 7; revision++)
    applyRetro(
      value,
      { effect: [`e${revision}`], improve: [`i${revision}`] },
      by,
      true,
      `2026-11-06T00:00:0${revision}Z`
    );
  expect(value.retro?.revision).toBe(7);
  expect(value.retro_history?.map(item => item.revision)).toEqual([2, 3, 4, 5, 6]);
  writeFileSync(join(home, 'runs', 'r.json'), JSON.stringify(value));
  process.env.SUPERAGENT_ROLE = 'general';
  try {
    expect(() => main(['retro', 'r', '--effect', 'x', '--improve', 'y'])).toThrow('派生会话');
  } finally {
    delete process.env.SUPERAGENT_ROLE;
  }
});

test('retro hints use the canonical repository, five recent runs, deduplication, and limit', () => {
  const repo = gitRepo(tmp());
  for (let i = 0; i < 6; i++) {
    const value = {
      ...ledger(`r${i}`),
      repo,
      retro: {
        at: `2026-11-06T00:00:0${i}Z`,
        by,
        effect: ['ok'],
        improve: i > 3 ? ['same', `i${i}`] : [`i${i}`],
        revision: 1,
      },
    };
    writeFileSync(join(home, 'runs', `r${i}.json`), JSON.stringify(value));
  }
  expect(retroHints(repo)).toEqual([
    { run_id: 'r5', improve: 'same' },
    { run_id: 'r5', improve: 'i5' },
    { run_id: 'r4', improve: 'i4' },
  ]);
});

test('terminal missing retro is a controller responsibility and report coverage counts it', () => {
  writeFileSync(
    join(home, 'heartbeat.json'),
    JSON.stringify({ marshals: [{ owner: by, waiting: [] }] })
  );
  const pending: Ledger = { ...ledger(), retro_required: true };
  writeFileSync(join(home, 'runs', 'r.json'), JSON.stringify(pending));
  const terminal = () => new Map([['r', 'completed']]);
  expect(responsibilityList('s', terminal)).toMatchObject([{ id: 'r', waiting_for: '待复盘' }]);
  pending.retro = { at: '', by, effect: ['ok'], improve: ['next'], revision: 1 };
  writeFileSync(join(home, 'runs', 'r.json'), JSON.stringify(pending));
  expect(responsibilityList('s', terminal)).toEqual([]);
  expect(
    retroCoverage([
      { ledger: pending, run: { id: 'r', status: 'completed' } },
      { ledger: ledger('active'), run: { id: 'active', status: 'running' } },
    ])
  ).toEqual({ with_retro: 1, terminal: 1 });
});

test('deleted-repo terminal run allows valid retro and brief while fencing others', () => {
  const prevArchon = process.env.ARCHON_HOME,
    prevBin = process.env.SA_ARCHON_BIN,
    prevDb = process.env.DATABASE_URL,
    prevRole = process.env.SUPERAGENT_ROLE,
    prevCwd = process.cwd(),
    prevLog = console.log;
  const archonHome = join(home, 'archon');
  mkdirSync(archonHome, { recursive: true });
  process.env.ARCHON_HOME = archonHome;
  delete process.env.SA_ARCHON_BIN;
  delete process.env.DATABASE_URL;
  delete process.env.SUPERAGENT_ROLE;
  const db = new Database(join(archonHome, 'archon.db'));
  db.exec('create table remote_agent_workflow_runs (id text, status text)');
  for (const [id, status] of [
    ['r-done', 'completed'],
    ['r-claimed', 'completed'],
    ['r-run', 'running'],
  ])
    db.query('insert into remote_agent_workflow_runs values (?, ?)').run(id, status);
  db.close();
  const me = caller(),
    meCtrl: Controller = { ...me, generation: 1 },
    oldOwner: Controller = {
      client: 'shell',
      host: me.host,
      pid: 2 ** 22 + 1,
      pid_start: 'old',
      session_id: 'old-s',
      generation: 1,
    },
    stranger: Identity = {
      client: 'shell',
      host: me.host,
      pid: 2 ** 22 + 2,
      pid_start: 'other',
      session_id: 'other-s',
    };
  const save = (l: Ledger): Ledger => {
    writeFileSync(join(home, 'runs', `${l.run_id}.json`), JSON.stringify(l));
    return l;
  };
  const repo1 = gitRepo(tmp()),
    lDone = save({ ...ledger('r-done'), repo: repo1, controller: meCtrl });
  mkdirSync(lDone.gen_dir, { recursive: true });
  writeFileSync(
    join(lDone.gen_dir, 'plan.json'),
    JSON.stringify({ version: 1, title: 't', repo: repo1, base_ref: 'main', packages: [] })
  );
  save({ ...ledger('r-run'), repo: repo1, controller: meCtrl });
  rmSync(repo1, { recursive: true, force: true });
  const repo2 = gitRepo(tmp()),
    lClaimed = save({ ...ledger('r-claimed'), repo: repo2, controller: oldOwner });
  coord().claim(runScope(lClaimed), me, true, 'takeover');
  rmSync(repo2, { recursive: true, force: true });
  const repo3 = gitRepo(tmp()),
    lReleased = save({ ...ledger('r-released'), repo: repo3, controller: oldOwner });
  coord().claim(runScope(lReleased), me, true, 'claim');
  coord().release(runScope(lReleased), me);
  rmSync(repo3, { recursive: true, force: true });
  const lRenew: Ledger = {
    ...ledger('r-renew'),
    repo: repo1,
    controller: {
      ...me,
      session_id: 'renew-s',
      pid: 2 ** 22 + 3,
      pid_start: 'stale',
      generation: 1,
    },
  };
  const out: string[] = [];
  console.log = (...args: unknown[]) => out.push(args.map(String).join(' '));
  try {
    process.chdir(tmp());
    expect(() => runScope(lDone)).toThrow('coord: run repository unavailable');
    expect(main(['retro', 'r-done', '--effect', '已修', '--improve', '补测'])).toBe(0);
    expect(JSON.parse(readFileSync(join(home, 'runs', 'r-done.json'), 'utf8')).retro).toMatchObject(
      {
        effect: ['已修'],
        improve: ['补测'],
        revision: 1,
      }
    );
    expect(main(['retro', 'r-claimed', '--effect', '接管', '--improve', '续跑'])).toBe(0);
    expect(() => controlRetro(lClaimed, () => 0, oldOwner)).toThrow('已拒绝');
    expect(() => controlRetro(lDone, () => 0, stranger)).toThrow('已拒绝');
    expect(coord().archivedRunOwner(lReleased).owner).toBeNull();
    expect(controlRetro(lReleased, c => c.generation, stranger)).toBeGreaterThanOrEqual(2);
    expect(controlRetro(lRenew, c => c.session_id, { ...me, session_id: 'renew-s' })).toBe(
      'renew-s'
    );
    process.env.SUPERAGENT_ROLE = 'general';
    expect(() => main(['retro', 'r-done', '--effect', 'a', '--improve', 'b'])).toThrow('派生会话');
    delete process.env.SUPERAGENT_ROLE;
    expect(() => main(['retro', 'r-run', '--effect', 'a', '--improve', 'b'])).toThrow(
      'not terminal'
    );
    const bin = join(tmp(), 'archon-stub');
    writeFileSync(
      bin,
      `#!/usr/bin/env bash\nprintf '%s\\n' '{"id":"r-done","status":"completed","workflow_name":"sa-r-done","nodes":[]}'\n`
    );
    chmodSync(bin, 0o755);
    process.env.SA_ARCHON_BIN = bin;
    out.length = 0;
    expect(main(['brief', 'r-done'])).toBe(0);
    expect(out.join('\n')).toContain('controller:');
    expect(out.join('\n')).toContain('retro: 已修 / 补测 (r1)');
  } finally {
    console.log = prevLog;
    process.chdir(prevCwd);
    if (prevArchon === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = prevArchon;
    if (prevBin === undefined) delete process.env.SA_ARCHON_BIN;
    else process.env.SA_ARCHON_BIN = prevBin;
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
    if (prevRole === undefined) delete process.env.SUPERAGENT_ROLE;
    else process.env.SUPERAGENT_ROLE = prevRole;
  }
});

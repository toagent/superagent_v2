import { afterEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { serializeNodeStateRecord } from '../../packages/workflows/src/node-record-serialization';
import { lock } from '../src/archon';
import { main, maintenanceTick } from '../src/cli';
import { analyze, collect, evolve, type Sample } from '../src/nightly-evolve';
import { buildReport } from '../src/report';
import type { Ledger } from '../src/ledger';
import {
  capNightlyOperations,
  decodeNightlyOutput,
  nightlyPrompt,
  nightlyReflection,
} from '../src/memory-reflect';
import { maintainLessons, memoryState, memoryWrite, type Lesson } from '../src/memory';

const homes: string[] = [];
const originalHome = process.env.SUPERAGENT_HOME;
const originalArchon = process.env.ARCHON_HOME;
afterEach(() => {
  if (originalHome === undefined) delete process.env.SUPERAGENT_HOME;
  else process.env.SUPERAGENT_HOME = originalHome;
  if (originalArchon === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchon;
  for (const path of homes.splice(0)) removeTempTree(path);
});
const home = () => {
  const path = mkdtempSync(join(tmpdir(), 'nightly-'));
  homes.push(path);
  process.env.SUPERAGENT_HOME = path;
  process.env.ARCHON_HOME = join(path, 'archon');
  return path;
};
const at = (day: number, hour = 2, minute = 0) => Date.UTC(2026, 10, day, hour - 8, minute);
const sample = (id: string, repo: string, first: number): Sample => ({
  id,
  at: at(18, 1),
  repo,
  first,
  packages: 1,
  groups: [],
  reasons: [],
  tokens: null,
  tokenPackages: 0,
  measuredTokenPackages: 0,
  elapsed: null,
  elapsedPackages: 0,
});

test('local 02:00, same-day claim, restart, following day, and explicit entry share the lock', () => {
  const sa = home(),
    days: number[] = [];
  const task = (now: number) =>
    evolve(sa, now, () => {
      days.push(now);
      return [];
    });
  const tasks = { memory: () => {}, gc: () => [], scratch: () => [], nightly: task };
  expect(
    evolve(sa, at(18, 1, 59), () => {
      throw Error('early');
    })
  ).toBe('not-due');
  const held = lock(join(sa, 'maintenance.lock'));
  if (!held.ok) throw Error('lock');
  try {
    expect(maintenanceTick(sa, tasks, true)).toMatchObject({
      maintenance: { skipped: 'maintenance_running' },
    });
  } finally {
    held.release();
  }
  task(at(18, 10));
  task(at(18, 12));
  task(at(19));
  evolve(
    sa,
    at(20, 1),
    () => {
      days.push(at(20, 1));
      return [];
    },
    true
  );
  expect(days).toEqual([at(18, 10), at(19), at(20, 1)]);
});

test('explicit nightly entry refreshes a claimed report and returns its path', () => {
  const sa = home();
  const path = evolve(sa, Date.now(), () => [], true);
  if (path === 'not-due' || path === 'already-claimed') throw Error(path);
  writeFileSync(path, '{}');
  const env = { ...process.env, HOME: sa, SUPERAGENT_HOME: sa, ARCHON_HOME: join(sa, 'archon') };
  const output = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, '../src/cli.ts'), 'nightly-evolve'],
    { env: { ...env, TZ: Intl.DateTimeFormat().resolvedOptions().timeZone } }
  );
  expect(output.exitCode, output.stderr.toString()).toBe(0);
  expect(readFileSync(path, 'utf8')).not.toBe('{}');
  expect(JSON.parse(output.stdout.toString())).toMatchObject({ nightly: { ok: true, path } });
});

test('Archon launch and query failures retain their stage and available evidence', () => {
  const sa = home(),
    calls: string[] = [];
  writeEpisode(sa, 'bad0');
  const rows = nightlyRows('bad');
  const tasks = {
    memory: () => calls.push('memory'),
    gc: () => {
      calls.push('gc');
      return [];
    },
    scratch: () => {
      calls.push('scratch');
      return [];
    },
    nightly: () =>
      evolve(
        sa,
        at(18),
        () => rows,
        false,
        (input, source) =>
          nightlyReflection(
            input,
            args => {
              calls.push(source + ':' + args.slice(0, 3).join(' '));
              if (source === 'local' && args[1] === 'run')
                return { ok: true, runId: 'local', logPath: join(sa, 'launch.log') };
              throw Error('offline');
            },
            source,
            () => {}
          )
      ),
  };
  maintenanceTick(sa, tasks);
  maintenanceTick(sa, tasks);
  const path = join(sa, 'evolution', '2026-11-18.json');
  expect(existsSync(path)).toBe(true);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
    model: { called: true, status: 'failed' },
    models: {
      local: {
        status: 'failed',
        reason: '查询提炼工作流失败',
        run_id: 'local',
        evidence_path: join(sa, 'launch.log'),
      },
      remote: { status: 'failed', reason: '启动提炼工作流失败', run_id: null },
    },
    candidates: [],
  });
  expect(calls).toEqual([
    'memory',
    'gc',
    'scratch',
    'remote:workflow run memory-reflect',
    'local:workflow run memory-reflect',
    'local:workflow get local',
    'memory',
    'scratch',
  ]);
});

test('small groups are excluded and missing receipts stay unknown', () => {
  const rows = [
    ...Array.from({ length: 4 }, (_, i) => sample('small' + i, 'small', 0)),
    ...Array.from({ length: 5 }, (_, i) => ({
      ...sample('bad' + i, 'bad', 0),
      reasons: ['review_inconsistent'],
    })),
    ...Array.from({ length: 30 }, (_, i) => sample('good' + i, 'good', 1)),
    { ...sample('missing', 'bad', 0), first: null, tokenPackages: 1 },
  ];
  const result = analyze(rows, at(18));
  expect(result.attribution.map(r => r.group)).toEqual(['repo:bad']);
  expect(result.failure_reasons).toMatchObject({
    denominator: 9,
    reasons: { review_inconsistent: { count: 5, share: 5 / 9 } },
  });
  expect(result.last_24h.first).toMatchObject({ numerator: 30, denominator: 39, eligible: 40 });
  expect(result.last_24h.tokens).toMatchObject({ value: null, denominator: 0, eligible: 1 });
});

// prettier-ignore
test('nightly windows use report receipts and separate operator and superseded cancellations', () => {
  const sa = home(), archon = process.env.ARCHON_HOME!;
  mkdirSync(archon);
  const db = new Database(join(archon, 'archon.db'));
  db.run('CREATE TABLE remote_agent_workflow_runs (id TEXT, status TEXT, started_at TEXT, completed_at TEXT, output_root TEXT, metadata TEXT)');
  db.run('CREATE TABLE remote_agent_workflow_events (workflow_run_id TEXT, event_type TEXT, step_name TEXT, created_at TEXT, event_order INTEGER, data TEXT)');
  const plan = join(sa, 'plan.json'), started_at = new Date(at(18, 1)).toISOString();
  const completed_at = new Date(at(18, 1, 10)).toISOString();
  const packages = ['core', 'missing'].map(id => ({ id, size: 'M', risk: 'G1', scope: { write: ['src/a.ts'] }, accept: [] }));
  const repo = '/repos/nightly-fixture';
  writeFileSync(plan, JSON.stringify({ repo, packages }));
  const dispatch = join(sa, 'gen/pass');
  mkdirSync(dispatch, { recursive: true });
  writeFileSync(join(dispatch, 'plan.json'), JSON.stringify({ packages: [{ ...packages[0], max_net_lines: 0 }] }));
  writeFileSync(join(dispatch, 'run-config.yaml'), JSON.stringify({ aliases: { '@sa-coder': { model: 'dispatch-model' } } }));
  const ledgers: Ledger[] = ['pass', 'fail', 'operator', 'superseded', 'replaced', 'successor'].map(id => ({
    run_id: id, archon_run_id: id, plan, gen_dir: sa, repo, workflow: 'fixture', started_at,
    ...(id === 'pass' ? { delivery_result: { status: 'integrated', integrated: 'head' } } : {}),
    ...(['operator', 'superseded'].includes(id) ? { intervention_events: [{ action: 'cancel', ok: true, reason: id, at: completed_at, source: 'cli' }] } : {}),
    ...(id === 'successor' ? { adoptions: [{ from: 'replaced', to: id, reason: 'plan_replacement', at: completed_at }] } : {}),
  }) as Ledger);
  const statuses = ['completed', 'failed', 'cancelled', 'cancelled', 'failed', 'running'] as const;
  for (const [i, l] of ledgers.entries()) db.run('INSERT INTO remote_agent_workflow_runs VALUES (?, ?, ?, ?, ?, ?)', [l.run_id, statuses[i], started_at, completed_at, sa, '{}']);
  const event = serializeNodeStateRecord({
    runId: 'pass', path: 'code-core', node: { id: 'code-core', kind: 'agent', source: { kind: 'inline' } },
    invocation: { id: 'i', startedAt: started_at, loopPath: [] }, attempt: { id: 'a', startedAt: started_at },
    binding: { provider: 'codex', model: { requested: 'm', resolved: { source: 'unavailable', reason: 'not_reported' } } },
    timing: { startedAt: started_at, durationMs: 1 }, accounting: 'node', lifecycle: { status: 'completed' },
    spend: { tokens: { source: 'provider', value: { input: 30, cacheRead: 10, output: 4 } },
      costUsd: { source: 'unavailable', reason: 'not_reported' }, stopReason: { source: 'unavailable', reason: 'not_reported' }, numTurns: { source: 'unavailable', reason: 'not_reported' } },
  });
  db.run('INSERT INTO remote_agent_workflow_events VALUES (?, ?, ?, ?, ?, ?)', ['pass', event.event_type, event.step_name, completed_at, 1, JSON.stringify(event.data)]);
  db.run('INSERT INTO remote_agent_workflow_events VALUES (?, ?, ?, ?, ?, ?)', ['successor', event.event_type, event.step_name, completed_at, 1, JSON.stringify({
    ...event.data, spend: { ...event.data.spend, tokens: { source: 'provider', value: { input: 0, output: 0 } } },
  })]);
  db.close();
  const art = join(sa, 'artifacts/runs/pass');
  const activeArt = join(sa, 'artifacts/runs/successor');
  const decision = JSON.stringify({ decision: { kind: 'advance', reason: null, debt: [], evidence: [] } });
  for (const dir of [art, activeArt]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(art, 'gate-m1-r1.json'), decision);
  writeFileSync(join(activeArt, 'verify-core.json'), decision);
  const report = buildReport(ledgers);
  const first = (report.consolidation as { first_pass_rate: unknown }).first_pass_rate;
  const rows = collect(ledgers, at(18));
  expect(rows.find(row => row.id === 'pass')?.groups).toEqual(['size:M', 'risk:G1', 'accept_count:0', 'max_net_lines:yes', 'tag:ts-cli', 'write_globs:1-3', 'model:dispatch-model']);
  const weekly = analyze(rows, at(18)).last_7d;
  expect(first).toMatchObject({ passed: 1, known: 2, ratio: 0.5, excluded: { operator: 1, superseded: 2 } });
  expect(weekly.first).toMatchObject({ numerator: 1, denominator: 2, value: 0.5, excluded: { operator: 1, superseded: 2 } });
  const tokens = (report.token_value as { packages: { tokens: unknown }[] }).packages.map(p => p.tokens);
  expect(tokens).toEqual([24, 'unknown', 0]);
  expect(weekly.tokens).toMatchObject({ eligible: 3, denominator: 2, value: (Number(tokens[0]) + Number(tokens[2])) / 2 });
  const elapsed = (report.measurement as Record<string, { wall_clock_ms: number }>)['pass/pass'].wall_clock_ms;
  expect(weekly.elapsed.value).toBe(elapsed / 2);
  expect(collect([{ ...ledgers[0], repo: sa }], at(18))).toEqual([]);
  expect(collect([{ ...ledgers[0], repo: join(process.env.SUPERAGENT_HOME!, 'scratch', 'probe') }], at(18))).toEqual([]);
  writeFileSync(join(sa, 'engine.json'), '{"fake":true}');
  expect(collect([ledgers[0]], at(18))).toEqual([]);
});

// prettier-ignore
test('empty, invalid and filtered reflection output retains diagnostics and survives a repeat claim', () => {
  const sa = home();
  writeEpisode(sa, 'bad1');
  const rows = nightlyRows(sa);
  const query = (args: string[]) => {
    if (args[1] === 'run') return { ok: true, runId: args.at(-1)!.includes('local') ? 'local' : 'remote' };
    const local = args[2] === 'local';
    const detail = local ? { failure_kind: 'output_contract', error: "Node 'reflect': output_format declared but the provider's structured output failed schema validation: invalid type" } :
      { structured_output: { operations: [add(sa, 'no matching episode')] } };
    return { id: args[2], output_root: sa, status: local ? 'failed' : 'completed', events: [{ event_type: local ? 'node_failed' : 'node_completed', step_name: 'reflect',
      data: { ...detail, binding: { model: { resolved: { source: 'provider', value: 'fixture-model' } } }, spend: { tokens: { source: 'provider', value: { input: 12, output: 3 } } } } }] };
  };
  const path = evolve(sa, at(18), () => rows, false, (input, source) => nightlyReflection(input, query, source, () => {}));
  expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
    candidates: [], models: {
      remote: { status: 'all_filtered', proposed: 1, produced: 0, filtered: { evidence_missing: 1 },
        model: 'fixture-model', tokens: 15, evidence_path: join(sa, 'artifacts/runs/remote') },
      local: { status: 'schema_invalid', proposed: 0, produced: 0, run_id: 'local',
        evidence_path: join(sa, 'artifacts/runs/local'), reason: '工作流拒绝了输出结构（output_contract）' },
    },
  });
  const empty = evolve(sa, at(19), () => rows, false, () => ({ output: { operations: [], reason: '无可复用经验' } }));
  expect(JSON.parse(readFileSync(empty, 'utf8'))).toMatchObject({ model: { status: 'no_output' }, models: { remote: { reason: '无可复用经验' } } });
  expect(evolve(sa, at(19), () => { throw Error('已认领'); })).toBe('already-claimed');
  const missing = evolve(sa, at(20), () => rows, false, (_input, source) => source === 'remote' ? {} : { output: null });
  expect(JSON.parse(readFileSync(missing, 'utf8'))).toMatchObject({
    models: { remote: { status: 'no_output', tokens: null }, local: { status: 'schema_invalid', tokens: null } },
  });
  mkdirSync(join(sa, 'memory'), { recursive: true });
  const held = lock(join(sa, 'memory/store.lock'));
  if (!held.ok) throw Error('lock');
  try {
    const busy = evolve(sa, at(21), () => rows, false, () => ({ output: { operations: [add(sa, 'blocked')] } }));
    expect(JSON.parse(readFileSync(busy, 'utf8'))).toMatchObject({
      model: { status: 'failed' }, models: { remote: { status: 'failed', reason: '经验写入失败', produced: 0 } },
    });
  } finally { held.release(); }
});

test('both workflow aliases contribute distinct trial candidates, alternating up to three', () => {
  expect(capNightlyOperations({ operations: [1, 2, 3, 4], reason: null })).toEqual({
    operations: [1, 2, 3],
    reason: null,
  });
  expect(capNightlyOperations({ operations: null })).toEqual({ operations: null });
  const sa = home(),
    dir = join(sa, 'memory', 'episodes');
  mkdirSync(dir, { recursive: true });
  const evidence = ['bad3', 'bad2', 'bad1', 'bad0'];
  for (const id of [...evidence, 'bad4', 'good0']) {
    const foreign = id === 'bad4';
    writeFileSync(
      join(dir, id + '.json'),
      JSON.stringify({
        id,
        project: foreign ? join(sa, 'foreign') : sa,
        tag: foreign || id === 'bad3' ? 'docs' : 'cli',
        category: id === 'bad0' ? 'project' : 'role',
        reasons: [],
      })
    );
  }
  const rows = nightlyRows(sa);
  const query = (args: string[]) => {
    if (args[1] === 'run') {
      const alias = JSON.parse(readFileSync(args.at(-1)!, 'utf8')).aliases['@sa-coder'];
      if (alias.provider === 'pi') expect(alias.model).toBe('splash/qwen4-35b-a3b');
      return { ok: true, runId: alias.provider === 'pi' ? 'local' : 'remote' };
    }
    const ids = args[2] === 'local' ? [1, 4, 5, 6] : [1, 2, 3, 4];
    const operations = ids.map(i => add(sa, 'action ' + i, evidence));
    if (args[2] === 'local') operations[1] = add('cli', 'action 4', evidence.slice(1), 'type');
    const data = { structured_output: { operations } };
    const event = { event_type: 'node_completed', step_name: 'reflect', data };
    return { status: 'completed', events: [event] };
  };
  evolve(
    sa,
    at(18),
    () => rows,
    false,
    (input, source) => nightlyReflection(input, query, source, () => {})
  );
  const lessons = memoryState().lessons;
  expect(lessons.map(l => [l.do, l.source])).toEqual([
    ['action 1', 'remote'],
    ['action 4', 'local'],
    ['action 2', 'remote'],
  ]);
  expect(lessons.every(l => l.status === 'trial' && l.curated_at)).toBe(true);
  expect(lessons.map(l => [l.tier, l.evidence, l.category])).toEqual([
    ['project', evidence, 'project'],
    ['type', evidence.slice(1), 'project'],
    ['project', evidence, 'project'],
  ]);
  const local = memoryState().lessons.find(l => l.source === 'local')!;
  const scope = { project: sa, tag: 'cli' };
  const packages = [
    { ...scope, ids: [local.id], passed: true, control: false },
    { ...scope, ids: [], passed: false, control: true },
  ];
  maintainLessons({ id: 'trial', packages }, at(18, 3));
  writeEpisode(sa, 'fresh');
  const invalid = ['good0', 'bad4'].map(id => add(sa, id, ['fresh', id]));
  const reflect = (_input: string, source: string) => {
    const operations =
      source === 'local'
        ? [...invalid, add('general', 'role', ['fresh'], 'role')]
        : [add(sa, 'remaining', ['fresh']), add('cli', 'different tag', ['fresh', 'bad4'], 'type')];
    return { output: { operations } };
  };
  const next = evolve(sa, at(19), () => [...rows, sample('fresh', sa, 0)], false, reflect);
  expect(JSON.parse(readFileSync(next, 'utf8'))).toMatchObject({
    models: { local: { status: 'all_filtered' }, remote: { status: 'produced' } },
    candidates: [{ do: 'remaining', source: 'remote' }],
    sources: {
      local: { selected: 1, pass_rate_delta: 1 },
      remote: { selected: 3, pass_rate_delta: null },
    },
  });
  expect(memoryState().lessons).toHaveLength(4);
});

const add = (
  scope: string,
  action: string,
  evidence = ['bad0'],
  tier: Lesson['tier'] = 'project'
) => {
  const lesson = {
    tier,
    scope,
    when: 'trigger',
    do: action,
    dont: '',
    why: '',
    evidence,
    mechanizable: false,
  };
  return { op: 'ADD', lesson };
};
const stored = (scope: string, id: string): Lesson => ({
  ...add(scope, 'old').lesson,
  id,
  tag: 'cli',
  category: 'project',
  reasons: [],
  status: 'trial',
  helpful: 0,
  harmful: 0,
  created_at: '2026-11-17',
  last_hit: '2026-11-17',
});
const writeEpisode = (sa: string, id: string) => {
  const dir = join(sa, 'memory', 'episodes');
  const episode = { id, project: sa, category: 'project', tag: 'cli', reasons: [] };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, id + '.json'), JSON.stringify(episode));
};
const nightlyRows = (sa: string, ids = Array.from({ length: 5 }, (_, i) => 'bad' + i)) => [
  ...ids.map(id => sample(id, sa, 0)),
  ...Array.from({ length: 30 }, (_, i) => sample('good' + i, 'good', 1)),
];

test('nightly excludes retired lesson evidence and fills quotas beyond missing episodes', () => {
  const sa = home();
  for (const id of ['bad0', 'fresh']) writeEpisode(sa, id);
  memoryWrite(() => ({
    lessons: [{ ...stored('cli', 'retired'), status: 'retired', tier: 'type', source: 'local' }],
  }));
  const offered: unknown[] = [];
  const reflect = (input: string) => {
    const { episodes } = JSON.parse(input.split('\n').at(-1)!);
    offered.push(episodes.map((e: { id: string }) => e.id));
    return {};
  };
  const missing = ['m1', 'm2', 'm3', 'm4'];
  evolve(sa, at(18), () => nightlyRows(sa, ['bad0', 'fresh', ...missing]), true, reflect);
  evolve(sa, at(18), () => nightlyRows(sa, ['bad0', ...missing, 'fresh']), true, reflect);
  expect(offered).toEqual([['fresh'], ['fresh'], ['fresh'], ['fresh']]);
});

test('nightly writes statistics and skips both models when all episodes are used', () => {
  const sa = home();
  writeEpisode(sa, 'bad0');
  memoryWrite(() => ({ lessons: [stored(sa, 'used')] }));
  const rows = nightlyRows(sa);
  const reflect = mock(() => ({}));
  const path = evolve(sa, at(18), () => rows, false, reflect);
  expect(reflect).not.toHaveBeenCalled();
  const report = JSON.parse(readFileSync(path, 'utf8'));
  expect(report).toMatchObject(analyze(rows, at(18)));
  expect(report.model).toMatchObject({ called: false, status: 'skipped' });
  const skipped = { called: false, status: 'skipped', reason: expect.stringMatching(/样例/) };
  expect(report.models).toMatchObject({ local: skipped, remote: skipped });
});

const importFixture = () => {
  const sa = home(),
    dir = join(sa, 'memory');
  return { sa, log: join(dir, 'lessons.jsonl'), file: join(sa, 'import.json'), dir };
};

test('memory import backs up the original bytes, records merge evidence and is idempotent', () => {
  const { sa, dir, log, file } = importFixture();
  memoryWrite(() => ({ lessons: [stored(sa, 'rep'), stored(sa, 'merged')] }));
  const original = readFileSync(log, 'utf8');
  const row = { id: 'rep', merged_ids: ['merged'], content: 'rewritten' };
  writeFileSync(file, JSON.stringify([row]));
  expect(main(['memory', 'import', file])).toBe(0);
  const backups = () => readdirSync(dir).filter(name => name.endsWith('.bak'));
  expect(backups()).toHaveLength(1);
  expect(readFileSync(join(dir, backups()[0]), 'utf8')).toBe(original);
  const [rep, merged] = memoryState().lessons;
  expect(rep.do).toBe(row.content);
  expect(rep.source).toBe('curated');
  expect(rep.curated_at).toBeTruthy();
  expect(rep.evidence).toEqual(['bad0', 'merged']);
  expect(merged.status).toBe('retired');
  const imported = readFileSync(log, 'utf8');
  expect(main(['memory', 'import', file])).toBe(0);
  expect(readFileSync(log, 'utf8')).toBe(imported);
  expect(backups()).toHaveLength(1);
  maintainLessons({
    id: 'scored',
    packages: [{ project: sa, tag: 'cli', ids: ['rep'], passed: true, control: false }],
  });
  const [scored] = memoryState().lessons;
  const beforeScopeUpdate = readFileSync(log, 'utf8');
  writeFileSync(file, JSON.stringify([{ ...row, applicability: ['python', 'docs'] }]));
  expect(main(['memory', 'import', file])).toBe(0);
  expect(memoryState().lessons[0]).toEqual({ ...scored, applicability: ['docs', 'python'] });
  expect(backups().map(name => readFileSync(join(dir, name), 'utf8'))).toContain(beforeScopeUpdate);
  writeFileSync(file, JSON.stringify([{ ...row, applicability: ['docs', 'python', 'docs'] }]));
  expect(main(['memory', 'import', file])).toBe(0);
  expect(backups()).toHaveLength(2);
  writeFileSync(file, JSON.stringify([row]));
  expect(main(['memory', 'import', file])).toBe(0);
  expect(memoryState().lessons[0]).toEqual({ ...scored, applicability: ['docs', 'python'] });
  expect(backups()).toHaveLength(2);
});

test('memory import rejects overflow before changing the store', () => {
  const { sa, log, file } = importFixture();
  const lessons = Array.from({ length: 31 }, (_, i) => stored(sa, 'l' + i));
  memoryWrite(() => ({ lessons }));
  const original = readFileSync(log, 'utf8');
  const rows = lessons.map(({ id }) => ({ id, merged_ids: [], content: 'new' }));
  writeFileSync(file, JSON.stringify(rows));
  expect(main(['memory', 'import', file])).toBe(1);
  expect(readFileSync(log, 'utf8')).toBe(original);
});

test('failure_reasons excludes review_not_required and nightly schema/prompt restricts ops to ADD', () => {
  const rows = [
    {
      ...sample('a', 'r', 0),
      reasons: ['review_not_required', 'acceptance_failed', 'unclassified'],
    },
    { ...sample('b', 'r', 0), reasons: ['review_not_required'] },
    { ...sample('c', 'r', 0), reasons: [] },
  ];
  expect(analyze(rows, at(18)).failure_reasons).toEqual({
    denominator: 3,
    reasons: {
      acceptance_failed: { count: 1, share: 1 / 3 },
      unclassified: { count: 2, share: 2 / 3 },
    },
  });
  expect(
    decodeNightlyOutput({ operations: [{ op: 'UPVOTE', id: 'l-1', lesson: null }], reason: null })
      .success
  ).toBe(false);
  expect(
    decodeNightlyOutput({
      operations: [{ op: 'EDIT', id: 'l-1', lesson: add('r', 'x').lesson }],
      reason: null,
    }).success
  ).toBe(false);
  expect(
    decodeNightlyOutput({
      operations: [{ op: 'ADD', id: null, lesson: add('r', 'x').lesson }],
      reason: null,
    }).success
  ).toBe(true);
  expect(nightlyPrompt('{}')).toContain('仅允许 op="ADD"');
  expect(nightlyPrompt('{}')).not.toContain('重复条目用 EDIT 或 UPVOTE');
});

test('local model enters 7-day cooldown after 3 zero-yield days and resumes on probe or force', () => {
  const sa = home(),
    dir = join(sa, 'evolution');
  writeEpisode(sa, 'bad0');
  mkdirSync(dir, { recursive: true });
  const rows = (day: number) => nightlyRows(sa).map(row => ({ ...row, at: at(day, 1) }));
  for (const [day, status] of [
    ['2026-11-15', 'all_filtered'],
    ['2026-11-16', 'failed'],
    ['2026-11-17', 'failed'],
  ])
    writeFileSync(
      join(dir, `${day}.json`),
      JSON.stringify({ models: { local: { status, produced: 0 } } })
    );
  const called: string[] = [];
  const reflect = (_: string, source: string) => {
    called.push(source);
    return { output: { operations: [], reason: 'ok' } };
  };
  const skipped = evolve(sa, at(18), () => rows(18), false, reflect);
  expect(called).toEqual(['remote']);
  expect(JSON.parse(readFileSync(skipped, 'utf8')).models.local).toMatchObject({
    called: false,
    status: 'skipped',
  });
  expect(JSON.parse(readFileSync(skipped, 'utf8')).models.local.reason).toContain('冷却跳过');
  evolve(sa, at(23), () => rows(23), false, reflect);
  expect(called).toEqual(['remote', 'remote']);
  evolve(sa, at(24), () => rows(24), false, reflect);
  expect(called).toEqual(['remote', 'remote', 'remote', 'local']);
  writeFileSync(
    join(dir, '2026-11-24.json'),
    JSON.stringify({ models: { local: { status: 'failed', produced: 0 } } })
  );
  evolve(sa, at(25), () => rows(25), true, reflect);
  expect(called).toEqual(['remote', 'remote', 'remote', 'local', 'remote', 'local']);
});

test('remote reflection alias honors the user routing file and offline vendors', () => {
  const sa = home();
  writeFileSync(
    join(sa, 'model-routing.json'),
    JSON.stringify({
      offline: ['codex'],
      coder: { models: ['gpt-6.2-sol', 'claude-opus-5-5'] },
      reviewer: {
        by_console: {
          claude: ['claude-opus-5-5'],
          codex: ['gpt-5.6-sol', 'claude-fable-5-2'],
          gemini: ['claude-opus-5-5'],
        },
      },
    })
  );
  const result = nightlyReflection(
    'input',
    () => {
      throw Error('offline');
    },
    'remote',
    () => {}
  );
  expect(result.evidence?.model).toBe('claude-fable-5-2');
  const config = readFileSync(
    join(sa, 'memory/reflect-workspace/nightly-remote-config.yaml'),
    'utf8'
  );
  expect(JSON.parse(config).aliases['@sa-coder'].model).toBe('claude-fable-5-2');
});

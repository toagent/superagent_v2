import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
// prettier-ignore
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  etimeS,
  loadActivity,
  parseLsof,
  parsePs,
  parseQueue,
  psRows,
} from '../src/board/activity';
import {
  cleanJob,
  kindOf,
  lastOutputPath,
  modelOf,
  projectJob,
  readJobs,
  recent,
  RECENT_MS,
  roleOf,
  SIMPLIFIED_CHINESE_REQUIREMENT,
  type Job,
} from '../src/jobs';
import { loadTiers } from '../src/config';
import { caller } from '../src/coord';
import { readGrokHealth } from '../src/claude-health';
import { agyGuardCommand, grokGuardCommand, grokHooksFile } from '../src/install-hooks';
import { codexFixtureEnv, gitRepo, hookFixtureEnv, sh, tmp } from './helpers';

test('shell fixtures suppress inherited role/job and dotenv values, preserving explicit overrides', () => {
  const root = tmp();
  writeFileSync(join(root, '.env'), 'SUPERAGENT_ROLE=reviewer\nSA_JOB_ID=dotenv-job\n');
  const command = `bun -e 'console.log(JSON.stringify([process.env.SUPERAGENT_ROLE, process.env.SA_JOB_ID]))'`;
  expect(JSON.parse(sh(command, root))).toEqual(['', '']);
  expect(
    JSON.parse(sh(command, root, { SUPERAGENT_ROLE: 'worker', SA_JOB_ID: 'fixture' }))
  ).toEqual(['worker', 'fixture']);
});

test.each(['general', 'strategist', 'reviewer', 'worker'])('caller refusal identifies %s', role => {
  const saved = process.env.SUPERAGENT_ROLE;
  try {
    process.env.SUPERAGENT_ROLE = role;
    expect(() => caller()).toThrow(`当前角色：${role}`);
  } finally {
    if (saved === undefined) delete process.env.SUPERAGENT_ROLE;
    else process.env.SUPERAGENT_ROLE = saved;
  }
});

const WETAMP = join(import.meta.dir, '..');
// prettier-ignore
const ENV_KEYS = ['SUPERAGENT_HOME', 'ARCHON_HOME', 'SUPERAGENT_RELAY_QUOTA_URL', 'SUPERAGENT_RELAY_QUOTA'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});
let jobsDir = '';
beforeEach(() => {
  const root = tmp();
  Object.assign(process.env, {
    SUPERAGENT_HOME: join(root, 'home'),
    ARCHON_HOME: join(root, 'home', 'archon'),
    SUPERAGENT_RELAY_QUOTA_URL: '',
    SUPERAGENT_RELAY_QUOTA: '',
  });
  jobsDir = join(root, 'home', 'jobs');
});

const SECRET = 'PROMPT-SECRET-do-not-leak';

describe('ps parsing', () => {
  const NOW = Date.parse('2026-10-10T12:00:00Z');
  // pid ppid tty %cpu etime command
  const PS = [
    '    1     0 ??       0.0 10-02:00:00 /sbin/launchd',
    '  100     1 ttys001  0.0    01:00:00 -zsh',
    `  200   100 ttys001  0.0       05:00 claude -p --model claude-opus-5-5 ${SECRET}`,
    '  300   100 ttys001  0.0       02:00 bun /x/superagent_v2/packages/cli/src/cli.ts workflow run wf',
    `  301   300 ttys001  0.0       01:59 claude --print ${SECRET}`,
    `  400   100 ttys001  0.0       00:30 node /opt/bin/codex exec -m gpt-6.1-sol ${SECRET}`,
    `  401   400 ttys001  0.0       00:29 /opt/lib/codex/codex exec -m gpt-6.1-sol ${SECRET}`,
    '  500   100 ttys001  0.0       00:10 bun /w/wetamp/src/cli.ts job exec --title t -- claude -p x',
    `  501   500 ttys001  0.0       00:09 claude -p ${SECRET}`,
    `  600   100 ttys001  0.0       00:05 opencode run --model=qwen ${SECRET}`,
    '  700   100 ttys001  0.0       00:04 claude --model claude-opus-5-5', // 交互式，不算
    '  800   100 ??       0.0       00:03 codex -c x', // archon 的 codex 不带 exec
    'garbage line',
  ].join('\n');

  test('finds supported headless jobs and skips retired clients, owned children and launcher dups', () => {
    const rows = psRows(PS);
    expect(rows.size).toBe(12);
    expect(rows.get(400)).toMatchObject({ ppid: 100, tty: 'ttys001', cpu: 0, etime: 30 });
    const procs = parsePs(rows, NOW, new Set([500]));
    expect(procs.map(p => [p.pid, p.kind, p.model])).toEqual([
      [400, 'codex', 'gpt-6.1-sol'],
      [200, 'claude', 'claude-opus-5-5'],
    ]);
    expect(procs[1].started_ms).toBe(NOW - 300_000);
    expect(JSON.stringify(procs)).not.toContain(SECRET);
  });

  test('etime, lsof and queue formats', () => {
    expect(etimeS('05')).toBe(5);
    expect(etimeS('01:02')).toBe(62);
    expect(etimeS('01:00:00')).toBe(3600);
    expect(etimeS('2-00:00:01')).toBe(172_801);
    expect(parseLsof('p200\nfcwd\nn/Users/y/wt-caps\nf3\nn/dev/null\np400\nfcwd\nn/tmp\n')).toEqual(
      new Map([
        [200, '/Users/y/wt-caps'],
        [400, '/tmp'],
      ])
    );
    const q = [
      'job-aaaaaaaaaaaa\trunning\tdev codex read_only isolated /Users/y/repo',
      'job-bbbb\tfinished\tdev claude read_only isolated /r',
      'job-cccc\tqueued',
      'job-dddd\tabandoned\tdev codex x y /r',
      '',
    ].join('\n');
    expect(parseQueue(q)).toEqual([
      { id: 'job-aaaaaaaaaaaa', state: 'running', host: 'dev', agent: 'codex' },
      { id: 'job-cccc', state: 'queued', host: '?', agent: '?' },
    ]);
  });

  test('model is read only from --model/-m', () => {
    expect(modelOf(['-p', 'hello -m x'])).toBeNull();
    expect(modelOf(['exec', '-m', 'sol', 'p'])).toBe('sol');
    expect(modelOf(['--model=a'])).toBe('a');
  });

  test('classifies supported job clients and treats other commands as generic', () => {
    expect(
      ['claude', 'codex', 'agy', 'grok', 'opencode', ''].map(name => kindOf(`/bin/${name}`))
    ).toEqual(['claude', 'codex', 'agy', 'grok', 'other', 'other']);
  });
});

describe('job registry', () => {
  const deadPid = async (): Promise<number> => {
    const p = Bun.spawn(['true']);
    await p.exited;
    return p.pid;
  };
  const put = (j: Partial<Job> & { id: string }): string => {
    mkdirSync(jobsDir, { recursive: true });
    const f = join(jobsDir, `${j.id}.json`);
    writeFileSync(
      f,
      JSON.stringify({
        title: 't',
        card: null,
        log: null,
        cwd: '/',
        kind: 'other',
        model: null,
        wrapper_pid: process.pid,
        pid: process.pid,
        started_at: '2026-10-10T10:00:00.000Z',
        state: 'running',
        ...j,
      })
    );
    return f;
  };
  const NOW = Date.parse('2026-10-10T12:00:00Z');

  test('board and jobs share the one-hour visibility window', async () => {
    put({ id: 'queued', state: 'queued' });
    put({ id: 'running' });
    put({ id: 'lost', state: 'lost' });
    for (const state of ['done', 'failed', 'lost'] as const) {
      for (const age of [45 * 60_000, RECENT_MS, RECENT_MS + 1]) {
        put({ id: `${state}-${age}`, state, ended_at: new Date(NOW - age).toISOString() });
      }
    }
    const expected = readJobs()
      .jobs.filter(j => recent(j, NOW))
      .map(j => j.id);
    expect(expected).toHaveLength(9);
    const activity = await loadActivity(NOW, AbortSignal.abort());
    expect(activity.jobs.map(j => j.id)).toEqual(expected);
    expect(activity.jobHistory).toHaveLength(12);
  });

  test.each(['queued', 'running', 'lost'] as const)(
    'clean retires a dead %s job without a worktree and preserves its history',
    async state => {
      const file = put({
        id: 'retire',
        state,
        wrapper_pid: 99999999,
        pid: state === 'queued' ? 0 : 99999999,
      });
      const before = readFileSync(file, 'utf8');
      expect(readJobs().jobs[0].state).toBe('lost');
      expect(readFileSync(file, 'utf8')).toBe(before);
      const start = Date.now();
      cleanJob('retire');
      const retired = JSON.parse(readFileSync(file, 'utf8')) as Job;
      expect(retired.state).toBe('lost');
      const ended = Date.parse(retired.ended_at!);
      expect(ended).toBeGreaterThanOrEqual(start);
      expect(ended).toBeLessThanOrEqual(Date.now());
      expect(recent(retired, ended + RECENT_MS)).toBe(true);
      expect(recent(retired, ended + RECENT_MS + 1)).toBe(false);
      const activity = await loadActivity(ended + RECENT_MS + 1, AbortSignal.abort());
      expect(activity.jobs).toEqual([]);
      expect(activity.jobHistory).toEqual([retired]);
      cleanJob('retire');
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(retired);
    }
  );

  test.each(['queued', 'running', 'lost'] as const)(
    'clean refuses a %s job with a live wrapper or child without writing',
    state => {
      for (const live of ['wrapper_pid', 'pid'] as const) {
        const file = put({
          id: 'active',
          state,
          wrapper_pid: 99999999,
          pid: 0,
          [live]: process.pid,
        });
        const before = readFileSync(file, 'utf8');
        expect(() => cleanJob('active')).toThrow('owner is still active');
        expect(readFileSync(file, 'utf8')).toBe(before);
      }
    }
  );

  test('clean does not retire completed jobs without a worktree', () => {
    for (const state of ['done', 'failed'] as const) {
      const file = put({ id: state, state, wrapper_pid: 99999999, pid: 99999999 });
      const before = readFileSync(file, 'utf8');
      expect(() => cleanJob(state)).toThrow('no registered worktree');
      expect(readFileSync(file, 'utf8')).toBe(before);
    }
    expect(() => cleanJob('missing')).toThrow('no registered worktree');
  });

  // prettier-ignore
  test('stalled and ETA are read-only projections using role and kind history', () => {
    const log = join(tmp(), 'output'); writeFileSync(log, ''); utimesSync(log, NOW / 1000 - 601, NOW / 1000 - 601);
    const file = put({ id: 'live', log, role: 'general', started_at: new Date(NOW - 700_000).toISOString() });
    const bytes = readFileSync(file, 'utf8'), j = { ...readJobs().jobs[0], pid: 99999999, wrapper_pid: 99999999 };
    const history = [100, 300, 900].map(s => ({ ...j, log: null, state: 'done' as const, ended_at: new Date(Date.parse(j.started_at) + s * 1000).toISOString() }));
    expect(projectJob(j, [...history, { ...history[2], kind: 'codex' }], NOW)).toMatchObject({ state: 'running', stalled: true, eta: new Date(NOW - 400_000).toISOString() });
    history.forEach((job, i) => put({ ...job, id: `history-${String(i)}` }));
    expect(sh('TZ=UTC bun src/cli.ts jobs --all', WETAMP)).toContain('eta 10-10 19:53(+08:00)');
    utimesSync(log, NOW / 1000, NOW / 1000);
    expect(projectJob(j, [], NOW)).toMatchObject({ stalled: false });
    expect(projectJob(j, [], NOW).eta).toBeUndefined(); expect(readFileSync(file, 'utf8')).toBe(bytes);
  });

  // Dispatch/output paths are not registered; the owning process is the activity signal.
  // prettier-ignore
  test('fresh dispatch or a live child/wrapper prevents stalled despite an old log', () => {
    const root = tmp(), log = join(root, 'log'), dispatch = join(root, 'dispatch');
    writeFileSync(log, ''); utimesSync(log, NOW / 1000 - 601, NOW / 1000 - 601);
    writeFileSync(dispatch, '{}'); utimesSync(dispatch, NOW / 1000, NOW / 1000);
    const file = put({ id: 'dispatch', log, started_at: new Date(NOW - 700_000).toISOString() });
    const j = JSON.parse(readFileSync(file, 'utf8')) as Job;
    expect(projectJob({ ...j, wrapper_pid: 99999999 }, [], NOW).stalled).toBe(false);
    utimesSync(dispatch, NOW / 1000 - 601, NOW / 1000 - 601);
    expect(projectJob({ ...j, wrapper_pid: 99999999 }, [], NOW).stalled).toBe(false);
    expect(projectJob({ ...j, pid: 99999999 }, [], NOW).stalled).toBe(false);
    expect(projectJob({ ...j, pid: 99999999, wrapper_pid: 99999999 }, [], NOW)).toMatchObject({ state: 'running', stalled: true });
    for (const state of ['queued', 'done', 'failed', 'lost'] as const) {
      const terminal = { ...j, state }; expect(projectJob(terminal, [], NOW)).toBe(terminal);
    }
    const legacy = { ...j, pid: undefined, wrapper_pid: undefined } as unknown as Job;
    expect(projectJob(legacy, [], NOW).stalled).toBe(true);
    expect(projectJob({ ...legacy, log: join(root, 'missing') }, [], NOW).stalled).toBe(true);
    expect(() => projectJob({ ...legacy, log: join(log, 'invalid') }, [], NOW)).toThrow();
  });

  test('CLI and board retain history and show lost projections without an end time', async () => {
    put({ id: 'old-readonly', state: 'done', ended_at: '2026-10-09T11:00:00Z' });
    put({ id: 'old-lost', state: 'lost', ended_at: '2026-10-09T11:00:00Z' });
    put({ id: 'lost-readonly', pid: 99999999, wrapper_pid: 99999999 });
    const snapshot = () =>
      readdirSync(jobsDir)
        .sort()
        .map(name => {
          const file = join(jobsDir, name);
          return {
            name,
            hash: createHash('sha256').update(readFileSync(file)).digest('hex'),
            mtime: statSync(file).mtimeMs,
          };
        });
    for (const name of readdirSync(jobsDir)) utimesSync(join(jobsDir, name), 1, 1);
    const before = snapshot();
    for (const flags of ['', '--all']) {
      const output = JSON.parse(
        sh(`SA_JOB_ID=lost-readonly bun src/cli.ts jobs --json ${flags}`, WETAMP)
      );
      expect(snapshot()).toEqual(before);
      if (flags) {
        expect(output.jobs.map((j: Job) => j.state).sort()).toEqual(['done', 'lost', 'lost']);
        expect(output.jobs.find((j: Job) => j.id === 'lost-readonly').ended_at).toBeUndefined();
      } else {
        expect(output.jobs.map((j: Job) => j.id)).toEqual(['lost-readonly']);
        expect(output.jobs[0].state).toBe('lost');
        expect(output.jobs[0].ended_at).toBeUndefined();
        expect(output.jobs[0].self).toBeTrue();
      }
    }
    expect(sh('SA_JOB_ID=lost-readonly bun src/cli.ts jobs', WETAMP)).toContain(
      'lost-readonly (本作业)'
    );
    // Abort process/remote discovery; exercise the real board job filter without host I/O.
    const activity = await loadActivity(Date.now(), AbortSignal.abort());
    expect(activity.jobs.map(j => j.id)).toEqual(['lost-readonly']);
    expect(activity.jobs[0].state).toBe('lost');
    expect(activity.jobs[0].ended_at).toBeUndefined();
    expect(snapshot()).toEqual(before);
    expect(JSON.parse(readFileSync(join(jobsDir, 'lost-readonly.json'), 'utf8')).state).toBe(
      'running'
    );
  });

  test('reads retain old jobs and project lost state; bad files are reported', async () => {
    expect(readJobs()).toEqual({ jobs: [], bad: [] }); // 目录还不存在
    const dead = await deadPid();
    const old = put({ id: 'a-old', state: 'done', exit_code: 0, ended_at: '2026-10-09T11:00:00Z' });
    const oldBytes = readFileSync(old, 'utf8').replace('"kind":"other"', '"kind":"opencode"');
    writeFileSync(old, oldBytes);
    put({ id: 'b-live', started_at: '2026-10-10T11:00:00.000Z' });
    const lost = put({ id: 'c-lost', pid: dead, wrapper_pid: dead });
    writeFileSync(join(jobsDir, 'd-bad.json'), '{');
    const r = readJobs();
    expect(r.jobs.find(j => j.id === 'a-old')?.kind).toBe('other');
    const activity = await loadActivity(Date.parse('2026-10-09T11:30:00Z'), AbortSignal.abort());
    expect(activity.jobs.find(j => j.id === 'a-old')?.kind).toBe('other');
    expect(activity.jobHistory?.find(j => j.id === 'a-old')?.kind).toBe('other');
    expect(readFileSync(old, 'utf8')).toBe(oldBytes);
    expect(r.jobs.map(j => [j.id, j.state])).toEqual([
      ['b-live', 'running'],
      ['a-old', 'done'],
      ['c-lost', 'lost'],
    ]);
    expect((JSON.parse(readFileSync(lost, 'utf8')) as Job).state).toBe('running');
    expect(r.bad).toHaveLength(1);
    expect(r.bad[0]).toStartWith('d-bad.json');
  });

  test('queued remains active while its wrapper lives; only a dead owner becomes lost', () => {
    put({ id: 'queued', state: 'queued', pid: 0, reason: 'environment' });
    put({ id: 'orphan', state: 'queued', pid: 0, wrapper_pid: 99999999 });
    const jobs = readJobs().jobs;
    expect(jobs.find(j => j.id === 'queued')?.state).toBe('queued');
    expect(recent(jobs.find(j => j.id === 'queued')!, NOW)).toBe(true);
    expect(jobs.find(j => j.id === 'orphan')?.state).toBe('lost');
  });
});

describe('job exec', () => {
  const launcherEnv = codexFixtureEnv();
  test.each([
    ['general', '', 'general'],
    ['strategist', '', 'reviewer'],
    ['general', 'reviewer', 'reviewer'],
    ['general', 'worker', 'worker'],
    ['general', 'commander', 'general'],
    ['strategist', 'commander', 'reviewer'],
    [undefined, 'general', 'general'],
    [undefined, 'reviewer', 'reviewer'],
    [undefined, 'worker', 'worker'],
    [undefined, '', ''],
  ] as const)('child launch role %s from parent %s becomes %s', async (flag, parent, expected) => {
    const root = tmp(),
      codex = join(root, 'codex');
    writeFileSync(
      codex,
      `#!/usr/bin/env bun
if (process.argv[2] === 'app-server') {
  for await (const line of console) {
    const r = JSON.parse(line);
    if (r.id !== undefined) console.log(JSON.stringify({ id: r.id, result: r.method === 'config/read' ? { config: {} } : {} }));
  }
} else console.log(JSON.stringify({ role: process.env.SUPERAGENT_ROLE, args: process.argv.slice(2) }));
`
    );
    chmodSync(codex, 0o755);
    const p = run(
      [
        'job',
        'exec',
        '--title',
        'native-role',
        ...(flag ? ['--role', flag] : []),
        '--',
        codex,
        'exec',
        'prompt',
      ],
      parent
    );
    const err = await new Response(p.stderr as ReadableStream).text();
    expect(await p.exited, err).toBe(0);
    const child = JSON.parse(await new Response(p.stdout as ReadableStream).text());
    expect(child.role).toBe(expected);
    if (flag === 'strategist') expect(child.args).toContain('sandbox_mode="danger-full-access"');
  });

  test.each(['ignored', 'untracked', 'tracked', 'staged', 'already-dirty', 'commit'] as const)(
    'strategist checkout integrity: %s',
    async mode => {
      const root = tmp(),
        repo = gitRepo(root),
        codex = join(root, 'codex');
      writeFileSync(join(repo, '.gitignore'), 'test-output/\n');
      sh('git add .gitignore && git commit -qm ignore', repo);
      if (mode === 'already-dirty') writeFileSync(join(repo, 'README.md'), 'before');
      writeFileSync(
        codex,
        `#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from 'node:fs';
const mode = ${JSON.stringify(mode)};
if (mode === 'ignored') { mkdirSync('test-output'); writeFileSync('test-output/cache', 'ok'); }
else if (mode === 'untracked') writeFileSync('new-file', 'ok');
else {
  writeFileSync('README.md', 'review edit');
  if (mode === 'staged' || mode === 'commit') Bun.spawnSync(['git', 'add', 'README.md']);
  if (mode === 'commit') Bun.spawnSync(['git', 'commit', '-qm', 'review commit']);
}
`
      );
      chmodSync(codex, 0o755);
      const p = run(
        [
          'job',
          'exec',
          '--title',
          'integrity',
          '--role',
          'strategist',
          '--',
          codex,
          'exec',
          'test',
        ],
        '',
        repo
      );
      const err = await new Response(p.stderr as ReadableStream).text();
      const invalid = !['ignored', 'untracked'].includes(mode);
      expect(await p.exited, err).toBe(invalid ? 1 : 0);
      const job = readJobs().jobs.find(j => j.title === 'integrity');
      expect(job?.state).toBe(invalid ? 'failed' : 'done');
      expect(job?.reason).toBe(invalid ? 'review_modified_checkout' : undefined);
      if (invalid) {
        expect(err).toContain('review invalid');
        expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('review edit');
      }
    }
  );

  test.each(['no-repo', 'unborn'])('strategist launches in %s cwd', async mode => {
    const root = tmp(),
      codex = join(tmp(), 'codex');
    if (mode === 'unborn') sh('git init -q', root);
    writeFileSync(codex, '#!/bin/sh\nprintf reviewer-started');
    chmodSync(codex, 0o755);
    const p = run(
      ['job', 'exec', '--title', mode, '--role', 'strategist', '--', codex, 'exec', 'test'],
      '',
      root
    );
    const err = await new Response(p.stderr as ReadableStream).text();
    expect(await p.exited, err).toBe(0);
    expect(await new Response(p.stdout as ReadableStream).text()).toBe('reviewer-started');
    expect(readJobs().jobs.find(j => j.title === mode)?.state).toBe('done');
  });

  // prettier-ignore
  test('unset parent and no requested role explicitly suppress child .env role', async () => {
    const root = tmp(), child = join(tmp(), 'child');
    writeFileSync(join(root, '.env'), 'SUPERAGENT_ROLE=commander\n');
    writeFileSync(child, 'console.log(JSON.stringify({ present: "SUPERAGENT_ROLE" in process.env, role: process.env.SUPERAGENT_ROLE, job: process.env.SA_JOB_ID }));');
    const script = `import { jobCli } from ${JSON.stringify(join(WETAMP, 'src/jobs.ts'))};
delete process.env.SUPERAGENT_ROLE;
process.chdir(${JSON.stringify(root)});
process.exit(await jobCli(['job', 'exec', '--title', 'empty-role', '--', 'bun', ${JSON.stringify(child)}]));`;
    const p = Bun.spawn(['bun', '-e', script], {
      cwd: WETAMP, env: { ...process.env, SA_ADMIT: 'off' }, stdout: 'pipe', stderr: 'pipe',
    });
    const err = await new Response(p.stderr as ReadableStream).text();
    expect(await p.exited, err).toBe(0);
    const output = JSON.parse(await new Response(p.stdout as ReadableStream).text());
    expect(output).toEqual({ present: true, role: '', job: readJobs().jobs[0].id });
  });
  // prettier-ignore
  const run = (args: string[], role = '', cwd = WETAMP, extraEnv = {}) =>
    Bun.spawn([process.execPath, join(WETAMP, 'src/cli.ts'), ...args], {
      cwd,
      env: { ...process.env, ...launcherEnv, SUPERAGENT_ROLE: role, SA_ADMIT: 'off', SA_JOB_REQUEST_REF: '', ...extraEnv },
      stdout: 'pipe',
      stderr: 'pipe',
    });
  const only = (): Job => {
    const files = readdirSync(jobsDir).filter(f => f.endsWith('.json'));
    expect(files).toHaveLength(1);
    return JSON.parse(readFileSync(join(jobsDir, files[0]), 'utf8')) as Job;
  };
  const promptArgs = (title: string, role: string, prompt: string, ...extra: string[]) => [
    'job',
    'exec',
    '--title',
    title,
    '--role',
    role,
    '--prompt-file',
    prompt,
    ...extra,
  ];
  // prettier-ignore
  test('role jobs use the updated first model and reject an invalid route before recording', async () => {
    const root = tmp(), prompt = join(root, 'prompt.md');
    const path = join(process.env.SUPERAGENT_HOME!, 'model-routing.json');
    mkdirSync(process.env.SUPERAGENT_HOME!, { recursive: true });
    writeFileSync(prompt, 'fixture prompt');
    writeFileSync(join(root, 'codex'), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
    const dispatch = (title: string) =>
      run(promptArgs(title, 'general', prompt, '--mode', 'single:chatgpt'), '', root, {
        PATH: `${root}:${process.env.PATH!}`,
      });
    for (const [first, second] of [['gpt-local-a', 'gpt-local-b'], ['gpt-local-b', 'gpt-local-a']]) {
      writeFileSync(path, JSON.stringify({ coder: { models: [first, second] } }));
      const child = dispatch(first);
      const [exit, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(exit, error).toBe(0);
      expect(readJobs().jobs.find(job => job.title === first)?.model).toBe(first);
    }
    writeFileSync(path, '{"coder":{"models":[]}}');
    const child = dispatch('invalid');
    const [exit, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(exit).not.toBe(0);
    expect(error).toContain(path);
    expect(error).toContain('/coder/models');
    expect(readJobs().jobs).toHaveLength(2);
  });
  // prettier-ignore
  test('auto role jobs use configured share and exclude offline vendors', async () => {
    const root = tmp(), prompt = join(root, 'prompt.md');
    const models = ['gpt-shared', 'claude-shared'];
    mkdirSync(process.env.SUPERAGENT_HOME!, { recursive: true });
    writeFileSync(prompt, 'fixture prompt');
    writeFileSync(join(root, 'codex'), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
    writeFileSync(join(root, 'claude'), '#!/bin/sh\ncat >/dev/null\necho \'{"type":"result","is_error":false,"result":"ok"}\'\n', { mode: 0o755 });
    for (const offline of [[], ['claude']]) {
      const title = offline.length ? 'offline' : 'shared';
      writeFileSync(join(process.env.SUPERAGENT_HOME!, 'model-routing.json'), JSON.stringify({
        coder: { models, share: { claude: offline.length ? 99 : 100, codex: offline.length } }, offline,
      }));
      const p = run(promptArgs(title, 'general', prompt), '', root, { PATH: `${root}:${process.env.PATH!}` });
      const [exit, stderr] = await Promise.all([p.exited, new Response(p.stderr).text()]);
      expect(exit, stderr).toBe(0);
      expect(readJobs().jobs.find(j => j.title === title)?.model).toBe(models[1 - offline.length]);
    }
  });
  // prettier-ignore
  test('review jobs require a reason and reject duplicate card rounds', async () => {
    const card = join(tmp(), 'review.md');
    writeFileSync(card, 'review target');
    const args = ['job', 'exec', '--title', 'review', '--card', card, '--round', '2', '--author-model', 'author', '--', 'true'];
    const missing = run(args);
    expect(await missing.exited).toBe(1);
    expect(await new Response(missing.stderr as ReadableStream).text()).toContain('--review-reason');
    const first = run([...args.slice(0, -2), '--review-reason', '命中 **/*token*', '--', 'true']);
    expect(await first.exited).toBe(0);
    const duplicate = run([...args.slice(0, -2), '--review-reason', '用户要求', '--', 'true']);
    expect(await duplicate.exited).toBe(1);
    expect(await new Response(duplicate.stderr as ReadableStream).text()).toContain('already has a review');
    expect(readJobs().jobs.filter(j => j.card === card)).toHaveLength(1);
  });
  const setClaudeDown = (): void => {
    const now = new Date();
    mkdirSync(process.env.SUPERAGENT_HOME!, { recursive: true });
    writeFileSync(
      join(process.env.SUPERAGENT_HOME!, 'claude-health.json'),
      JSON.stringify({
        state: 'down',
        observed_at: now.toISOString(),
        changed_at: now.toISOString(),
        cause: { source: 'dispatch', class: 'overloaded', retries: 10 },
        next_probe_at: new Date(now.getTime() + 300_000).toISOString(),
        probe_failures: 0,
      })
    );
  };
  test.each([
    [undefined, '', 'plan-external'],
    [undefined, '   ', 'plan-external'],
    [undefined, 'request/current', 'request/current'],
    ['request/explicit', 'request/current', 'request/explicit'],
  ])('request reference %s with current %s resolves to %s', async (explicit, current, expected) => {
    const p = run(
      [
        'job',
        'exec',
        '--title',
        'attribution',
        ...(explicit ? ['--request-ref', explicit] : []),
        '--',
        'true',
      ],
      '',
      WETAMP,
      { SA_JOB_REQUEST_REF: current }
    );
    expect(await p.exited).toBe(0);
    expect(only().request_ref).toBe(expected);
  });
  const recoveryStub = (root: string, body: string): { PATH: string } => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'bun'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return { PATH: `${bin}:${process.env.PATH}` };
  };
  test.each(['dependencies', 'hook'])(
    'ENV_PRECHECK worktree missing %s blocks before worker spawn',
    async missing => {
      const root = tmp(),
        repo = gitRepo(root),
        marker = join(root, 'worker');
      writeFileSync(
        join(repo, 'package.json'),
        JSON.stringify({
          packageManager: 'bun@1.4.3',
          ...(missing === 'dependencies' ? { dependencies: { example: '1' } } : {}),
          scripts: { prepare: 'setup-hooks' },
        })
      );
      if (missing === 'dependencies') writeFileSync(join(repo, 'bun.lock'), 'declared');
      else {
        mkdirSync(join(repo, '.hooks'));
        writeFileSync(join(repo, '.hooks/pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      }
      sh('git add package.json . && git -c user.name=t -c user.email=t@l commit -qm fixture', repo);
      if (missing === 'hook') sh('git config core.hooksPath .hooks/_', repo);
      const p = run(
        [
          'job',
          'exec',
          '--title',
          'precheck',
          '--worktree',
          'task/env',
          '--base',
          'main',
          '--',
          'sh',
          '-c',
          `touch '${marker}'`,
        ],
        '',
        repo,
        recoveryStub(root, 'exit 0')
      );
      expect(await p.exited).toBe(78);
      const j = only();
      expect(j).toMatchObject({
        state: 'failed',
        reason: 'environment',
        environment: { ok: false, failures: [{ failure_class: 'test_env' }] },
      });
      expect(j.receipt?.spawned_at).toBeUndefined();
      expect(existsSync(marker)).toBe(false);
      expect(j.environment?.failures[0]?.recovery).toEqual([
        missing === 'dependencies' ? 'bun install --frozen-lockfile' : 'bun run prepare',
      ]);
    }
  );
  test.each([0, 9])(
    'JOB_PROVISION recovery exit %s records evidence and gates worker',
    async status => {
      const root = tmp(),
        repo = gitRepo(root),
        marker = join(root, 'worker');
      writeFileSync(
        join(repo, 'package.json'),
        JSON.stringify({
          packageManager: 'bun@1.4.3',
          dependencies: { example: '1' },
          scripts: { prepare: 'setup-hooks' },
        })
      );
      writeFileSync(join(repo, 'bun.lock'), 'declared');
      mkdirSync(join(repo, '.hooks'));
      writeFileSync(join(repo, '.hooks/pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      sh('git add . && git -c user.name=t -c user.email=t@l commit -qm fixture', repo);
      sh('git config core.hooksPath .hooks/_', repo);
      const env = recoveryStub(
        root,
        status
          ? `echo recovery-failed >&2\nexit ${status}`
          : `
test -z "$(cat)" || exit 20
case "$*" in
  'install --frozen-lockfile') mkdir node_modules ;;
  'run prepare') test -d node_modules || exit 21
    mkdir .hooks/_; cp .hooks/pre-commit .hooks/_/pre-commit ;;
  *) exit 22 ;;
esac`
      );
      const p = run(
        [
          'job',
          'exec',
          '--title',
          'provision',
          '--worktree',
          'task/provision',
          '--base',
          'main',
          '--',
          'sh',
          '-c',
          `touch '${marker}'`,
        ],
        '',
        repo,
        env
      );
      expect(await p.exited).toBe(status ? 78 : 0);
      const stderr = await new Response(p.stderr).text(),
        j = only();
      expect(j.provisioned?.[0]).toMatchObject({
        cmd: 'bun install --frozen-lockfile',
        exit: status,
      });
      expect(j.provisioned?.[0]?.ms).toBeGreaterThanOrEqual(0);
      expect(existsSync(join(repo, 'node_modules'))).toBe(false);
      expect(existsSync(join(repo, '.hooks/_'))).toBe(false);
      expect(existsSync(marker)).toBe(!status);
      if (status) {
        expect(j).toMatchObject({ state: 'failed', reason: 'environment', exit_code: 78 });
        expect(j.receipt?.spawned_at).toBeUndefined();
        expect(j.provisioned).toHaveLength(1);
        expect(JSON.stringify(j.environment)).toContain(
          'recovery bun install --frozen-lockfile; exit=9'
        );
        expect(stderr).toContain('recovery-failed');
        expect(stderr).toContain('exit=9');
      } else {
        expect(j.environment?.ok).toBe(true);
        expect(j.receipt?.spawned_at).toBeString();
        expect(j.provisioned?.map(p => p.cmd)).toEqual([
          'bun install --frozen-lockfile',
          'bun run prepare',
        ]);
      }
    }
  );
  test('JOB_PROVISION missing recovery leaves the new checkout untouched', async () => {
    const root = tmp(),
      repo = gitRepo(root),
      marker = join(root, 'recovery');
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({
        packageManager: 'sh',
        dependencies: { example: '1' },
        scripts: { prepare: 'setup-hooks' },
      })
    );
    writeFileSync(join(repo, 'bun.lock'), 'declared');
    mkdirSync(join(repo, '.hooks'));
    writeFileSync(join(repo, '.hooks/pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    sh('git add . && git -c user.name=t -c user.email=t@l commit -qm fixture', repo);
    sh('git config core.hooksPath .hooks/_', repo);
    const p = run(
      [
        'job',
        'exec',
        '--title',
        'no recovery',
        '--worktree',
        'task/unknown',
        '--base',
        'main',
        '--',
        'true',
      ],
      '',
      repo,
      recoveryStub(root, `touch '${marker}'`)
    );
    expect(await p.exited).toBe(78);
    expect(only().environment?.failures[0]?.recovery).toEqual([]);
    expect(only().provisioned).toBeUndefined();
    expect(only().receipt?.spawned_at).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  });
  // prettier-ignore
  test.each(['new', 'branch', 'checkout'])('worktree %s creates or reuses without changing existing state', async mode => {
    const root = tmp(), repo = gitRepo(root), path = join(root, 'sa-task-reuse');
    const head = sh('git rev-parse HEAD', repo).trim();
    if (mode !== 'new') {
      sh('git branch task/reuse', repo);
      sh('git -c user.name=t -c user.email=t@l commit --allow-empty -qm advance', repo);
    }
    if (mode === 'checkout') {
      sh(`git worktree add '${path}' task/reuse`, repo);
      writeFileSync(join(path, 'dirty'), 'keep');
    }
    const p = run(['job', 'exec', '--title', 'reuse', '--worktree', 'task/reuse', '--base', 'main', '--', 'pwd'], '', repo);
    const err = await new Response(p.stderr as ReadableStream).text();
    expect(await p.exited, err).toBe(0);
    expect((await new Response(p.stdout as ReadableStream).text()).trim()).toBe(path);
    expect(only().worktree).toMatchObject({ path, base: mode === 'new' ? 'main' : head, created: mode !== 'checkout', branchCreated: mode === 'new' });
    expect(sh('git rev-parse HEAD', path).trim()).toBe(head);
    if (mode !== 'new') expect(err).toContain('differs from existing branch');
    if (mode === 'checkout') {
      expect(readFileSync(join(path, 'dirty'), 'utf8')).toBe('keep');
      unlinkSync(join(path, 'dirty'));
      expect(await run(['job', 'clean', only().id]).exited).not.toBe(0);
      expect(existsSync(path)).toBe(true);
    } else if (mode === 'branch') {
      expect(await run(['job', 'clean', only().id]).exited).toBe(0);
      expect(sh('git rev-parse task/reuse', repo).trim()).toBe(head);
    }
  });
  // prettier-ignore
  test('worktree branch checked out elsewhere fails with the owning path', async () => {
    const root = tmp(), repo = gitRepo(root), path = join(root, 'other');
    sh(`git worktree add -b task/reuse '${path}' main`, repo);
    const p = run(['job', 'exec', '--title', 'conflict', '--worktree', 'task/reuse', '--base', 'main', '--', 'true'], '', repo);
    expect(await p.exited).not.toBe(0);
    expect(await new Response(p.stderr as ReadableStream).text()).toContain(`checked out at ${path}`);
    expect(only().receipt?.spawned_at).toBeUndefined(); expect(existsSync(join(root, 'sa-task-reuse'))).toBe(false);
  });
  test('JOB_PROVISION existing checkout is never provisioned', async () => {
    const root = tmp(),
      repo = gitRepo(root),
      marker = join(root, 'recovery');
    const checkout = join(root, 'sa-task-existing');
    sh(`git worktree add -b task/existing '${checkout}' main`, repo);
    writeFileSync(join(checkout, 'package.json'), '{"dependencies":{"example":"1"}}');
    writeFileSync(join(checkout, 'bun.lock'), 'declared');
    const p = run(
      [
        'job',
        'exec',
        '--title',
        'existing',
        '--worktree',
        'task/existing',
        '--base',
        'main',
        '--',
        'true',
      ],
      '',
      repo,
      recoveryStub(root, `touch '${marker}'`)
    );
    expect(await p.exited).toBe(78);
    expect(only().worktree?.created).toBe(false);
    expect(only().provisioned).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(checkout, 'package.json'), 'utf8')).toBe(
      '{"dependencies":{"example":"1"}}'
    );
  });
  test('ENV_PRECHECK worktree without dependencies or configured hooks starts worker', async () => {
    const root = tmp(),
      repo = gitRepo(root),
      marker = join(root, 'worker');
    sh("git config core.hooksPath ''", repo);
    const p = run(
      [
        'job',
        'exec',
        '--title',
        'ready',
        '--worktree',
        'task/ready',
        '--base',
        'main',
        '--',
        'sh',
        '-c',
        `touch '${marker}'`,
      ],
      '',
      repo
    );
    expect(await p.exited).toBe(0);
    expect(only()).toMatchObject({
      state: 'done',
      environment: { ok: true, dependencies: 'not_required' },
    });
    expect(only().receipt?.spawned_at).toBeString();
    expect(existsSync(marker)).toBe(true);
  });
  const running = async (): Promise<Job | undefined> => {
    let j: Job | undefined;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (existsSync(jobsDir) && readdirSync(jobsDir).some(f => f.endsWith('.json'))) {
        j = only();
        if (j.state === 'running') return j;
      }
      await Bun.sleep(50);
    }
    return j;
  };
  // prettier-ignore
  test('job resets only its launcher budget on spawn, with no reset on exit or failed dispatch', async () => {
    const root = tmp(), release = join(root, 'release'), preload = join(root, 'launcher.cjs');
    const hooks = join(process.env.SUPERAGENT_HOME!, 'hooks');
    const stateFile = (id: string) => join(hooks, `${createHash('sha256').update(id).digest('hex')}.json`);
    const state = stateFile('dispatcher'), other = stateFile('other');
    const exhausted = { investigate_calls: 22, investigate_warned: true };
    const budget = () => JSON.parse(readFileSync(state, 'utf8'));
    mkdirSync(hooks, { recursive: true });
    for (const file of [state, other]) writeFileSync(file, JSON.stringify(exhausted));
    writeFileSync(preload, `require(${JSON.stringify(join(WETAMP, 'hooks/live.cjs'))}).launcher = () => ({ client: 'codex', pid: process.pid, tty: null, cwd: process.cwd(), session_id: 'dispatcher' });`);
    const env = { BUN_OPTIONS: `--preload=${preload}` };
    const args = ['job', 'exec', '--title'];
    const p = run([...args, 'live', '--', '/bin/sh', '-c', 'until test -f "$1"; do sleep 0.05; done', 'sh', release], '', root, env);
    const afterSpawn = { investigate_calls: 3, investigate_warned: true };
    try {
      expect(await running()).toMatchObject({ state: 'running', launcher: { session_id: 'dispatcher' }, receipt: { spawned_at: expect.any(String) } });
      const deadline = Date.now() + 2000;
      while (budget().investigate_calls && Date.now() < deadline) await Bun.sleep(25);
      expect(p.exitCode).toBeNull();
      expect(budget()).toEqual({ investigate_calls: 0 });
      expect(JSON.parse(readFileSync(other, 'utf8'))).toEqual(exhausted);
      writeFileSync(state, JSON.stringify(afterSpawn));
    } finally {
      writeFileSync(release, '');
      await p.exited;
    }
    expect(p.exitCode).toBe(0);
    expect(only().state).toBe('done');
    expect(budget()).toEqual(afterSpawn);
    const missing = join(root, 'missing');
    for (const flags of [['--', missing], ['--card', missing, '--', '/bin/true']]) {
      const title = flags.length === 2 ? 'spawn-failure' : 'queued-failure';
      expect(await run([...args, title, ...flags], '', root, env).exited).toBe(1);
      const failed = readJobs().jobs.find(j => j.title === title);
      expect(failed?.state).toBe('failed');
      expect(failed?.receipt?.spawned_at).toBeUndefined();
      expect(budget()).toEqual(afterSpawn);
    }
  }, 10_000);
  // prettier-ignore
  test('budget-refresh: stale jobs and missing models cache refresh; failures do not block dispatch', async () => {
    const root = tmp(), cache = join(process.env.SUPERAGENT_HOME!, 'relay-quota.json'); let calls = 0, status = 200;
    const codex = join(root, 'codex'); writeFileSync(codex, `#!/usr/bin/env bun
if (process.argv[2] === 'app-server') {
  for await (const line of console) {
    const r = JSON.parse(line);
    if (r.id !== undefined) console.log(JSON.stringify({ id: r.id, result: r.method === 'config/read' ? { config: {} } : {} }));
  }
} else process.stdout.write('dispatched');
`); chmodSync(codex, 0o755);
    const server = Bun.serve({ port: 0, fetch() { calls++; return Response.json({ platforms: { anthropic: { today: { cost: loadTiers().routing.budget.claude_daily_usd } } } }, { status }); } });
    // Stub only token lookup in the child; keep real HTTP refresh and dispatch.
    const preload = join(root, 'quota-token.ts');
    writeFileSync(preload, `import { mock } from 'bun:test'; import * as cp from 'node:child_process'; const real = cp.spawnSync; mock.module('node:child_process', () => ({ ...cp, spawnSync: (cmd, ...args) => cmd === 'security' ? { status: 0, output: [null, Buffer.from('synthetic'), null] } : real(cmd, ...args) }));`);
    const env = { BUN_OPTIONS: `--preload=${preload}`, PATH: `${root}:${process.env.PATH!}`, SUPERAGENT_RELAY_QUOTA_URL: server.url.origin, SUPERAGENT_RELAY_QUOTA: '' }; mkdirSync(process.env.SUPERAGENT_HOME!, { recursive: true });
    try {
      writeFileSync(cache, JSON.stringify({ at: Date.now() - 3600e3 - 1, claude_daily_usd: 0 }));
      const job = run(['job', 'exec', '--title', 'refresh', '--role', 'general', '--', join(root, 'codex'), 'exec'], '', WETAMP, env); const exit = await job.exited; const err = await new Response(job.stderr as ReadableStream).text(); expect(exit, err).toBe(0); expect(await new Response(job.stdout as ReadableStream).text()).toBe('dispatched'); expect(calls, err).toBe(1);
      unlinkSync(cache); const models = run(['models', '--json'], '', WETAMP, env); expect(await models.exited).toBe(0); expect(JSON.parse(await new Response(models.stdout as ReadableStream).text()).budget.degraded).toBe(true); expect(calls).toBe(2);
      expect(await run(['models', '--json'], '', WETAMP, env).exited).toBe(0); expect(calls).toBe(2);
      status = 503; unlinkSync(cache); const failed = run(['job', 'exec', '--title', 'advisory', '--', 'true'], '', WETAMP, env); expect(await failed.exited).toBe(0); expect(await new Response(failed.stderr as ReadableStream).text()).toContain('预算状态未知'); expect(calls).toBe(3);
    } finally { server.stop(true); }
  });
  // prettier-ignore
  test('explicit role injects the models route and rejects mismatched or empty vendor routes', async () => {
    const root = tmp(), codex = join(root, 'codex'), claude = join(root, 'claude');
    for (const path of [codex, claude]) {
      writeFileSync(path, `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === 'app-server') {
  for await (const line of console) {
    const request = JSON.parse(line);
    if (request.id !== undefined) console.log(JSON.stringify({ id: request.id, result:
      request.method === 'config/read' ? { config: { mcp_servers: { ambient: {} } } } : {} }));
  }
} else if (args[0] === 'plugin') console.log('[]');
else if (process.argv[1].endsWith('/claude')) {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', plugins: [] }));
  console.log(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(args) }));
} else console.log(JSON.stringify({ args, cwd: process.cwd() }));
`);
      chmodSync(path, 0o755);
    }
    const models = run(['models', '--json']); expect(await models.exited).toBe(0);
    const routes = JSON.parse(await new Response(models.stdout as ReadableStream).text());
    await Promise.all((['general', 'strategist'] as const).map(async role => {
      const p = run(['job', 'exec', '--title', role, '--role', role, '--', codex, 'exec', 'prompt']);
      expect(await p.exited).toBe(0); const { args } = JSON.parse(await new Response(p.stdout as ReadableStream).text());
      expect(args[args.indexOf('--model') + 1]).toBe(routes.claude[role].find((m: string) => m.startsWith('gpt-')));
      expect(routes.codex[role]).toContain(args[args.indexOf('--model') + 1]);
      expect(readJobs().jobs.find(j => j.title === role)?.execution).toMatchObject({ policy: { effort: 'medium' } });
      expect(args.some((a: string) => a.startsWith('mcp_servers='))).toBe(false);
    }));
    const changedCwd = run(['job', 'exec', '--title', 'cwd', '--role', 'general', '--', codex, 'exec', '-C', root, 'prompt']);
    expect(await changedCwd.exited).toBe(0); const launched = JSON.parse(await new Response(changedCwd.stdout as ReadableStream).text());
    expect(launched).toMatchObject({ cwd: root }); expect(launched.args).not.toContain('-C'); expect(readJobs().jobs.find(j => j.title === 'cwd')?.cwd).toBe(root);
    const rejected = run(['job', 'exec', '--title', 'sandbox', '--role', 'general', '--', codex, 'exec', '-s', 'read-only', 'prompt']);
    expect(await rejected.exited).not.toBe(0); expect(await new Response(rejected.stderr as ReadableStream).text()).toContain('allowed options: -m, --model, -C');
    await Promise.all([[codex, 'exec', '-m', 'unconfigured'], [claude, '-p']].map(async cmd => {
      const p = run(['job', 'exec', '--title', 'bad', '--role', 'general', '--', ...cmd]);
      expect(await p.exited).not.toBe(0); expect(await new Response(p.stderr as ReadableStream).text()).toContain('candidates:');
    }));
    const p = run(['job', 'exec', '--title', 'explicit', '--role', 'general', '--mode', 'single:claude', '--', claude, '-p']);
    expect(await p.exited).toBe(0); expect(await new Response(p.stdout as ReadableStream).text()).toContain(loadTiers().routing.coder.models.find(m => m.startsWith('claude-'))!);
    const jobsBefore = readJobs().jobs.length;
    setClaudeDown();
    writeFileSync(join(process.env.SUPERAGENT_HOME!, 'relay-quota.json'), JSON.stringify({ at: Date.now(), claude_daily_usd: loadTiers().routing.budget.claude_daily_usd }));
    const unavailable = run(['job', 'exec', '--title', 'down', '--role', 'general', '--mode', 'single:claude', '--', claude, '-p']);
    const downgraded = run(['job', 'exec', '--title', 'budget', '--role', 'strategist', '--', claude, '-p']);
    const unavailableExit = await unavailable.exited;
    const downgradedExit = await downgraded.exited;
    expect(unavailableExit).not.toBe(0); const unavailableError = await new Response(unavailable.stderr as ReadableStream).text(); expect(unavailableError).toContain('claude_unavailable'); expect(unavailableError).toContain('--prompt-file'); expect(readJobs().jobs).toHaveLength(jobsBefore);
    expect(downgradedExit).not.toBe(0); expect(await new Response(downgraded.stderr as ReadableStream).text()).toContain('claude_unavailable');
  });
  // prettier-ignore
  test('automatic agy generals start on Codex even without a Neon gateway', async () => {
    const root = tmp(), preload = join(root, 'launcher.cjs'), prompt = join(root, 'prompt.md');
    writeFileSync(preload, `require(${JSON.stringify(join(WETAMP, 'hooks/live.cjs'))}).launcher = () => ({ client: process.env.FIXTURE_CLIENT, pid: process.pid, tty: null, cwd: process.cwd() });\n`);
    writeFileSync(prompt, 'fixture prompt');
    for (const name of ['codex', 'claude']) {
      const bin = join(root, name);
      writeFileSync(bin, '#!/bin/sh\ncase "$1" in plugin) echo "[]";; *) cat >/dev/null; echo \'{"type":"result","is_error":false,"result":"ok"}\';; esac\n', { mode: 0o755 });
    }
    const cases = [
      ['claude', 'strategist', 'gpt-5.6-sol', false],
      ['codex', 'strategist', 'gpt-5.6-sol', false],
      ['agy', 'strategist', 'claude-opus-5-6', false],
      ['agy', 'general', loadTiers().routing.coder.models[0], false],
    ] as const;
    const selected = [];
    for (const [client, role] of cases) {
      const title = `${client}-${role}`, p = run(promptArgs(title, role, prompt, '--risk', 'G0'), '', root, {
        BUN_OPTIONS: `--preload=${preload}`, PATH: `${root}:${process.env.PATH!}`, FIXTURE_CLIENT: client, AGY_LLM_GATEWAY_URL: '',
      });
      const [stderr, exit] = await Promise.all([new Response(p.stderr as ReadableStream).text(), p.exited]);
      expect(exit, stderr).toBe(0);
      selected.push([readJobs().jobs.find(j => j.title === title)?.model, stderr.includes('Neon 不可用')]);
    }
    expect(selected).toEqual(cases.map(([, , model, skipped]) => [model, skipped]));
    const neon = run(promptArgs('single-neon', 'general', prompt, '--mode', 'single:gemini'), '', root, { ...hookFixtureEnv(root), XDG_STATE_HOME: root, AGY_LLM_GATEWAY_URL: '' });
    expect(await neon.exited).not.toBe(0);
    expect(await new Response(neon.stderr as ReadableStream).text()).toContain('Neon 不可用：agy hooks.json');
    expect(readJobs().jobs).toHaveLength(cases.length);
  });
  // prettier-ignore
  test('Neon uses native launch flags and persists the returned session and spend', async () => {
    const root = tmp(), preload = join(root, 'launcher.cjs'), prompt = join(root, 'prompt.md');
    const hooks = join(root, '.gemini/config');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, 'hooks.json'), JSON.stringify({ superagent: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: agyGuardCommand() }] }],
    } }));
    writeFileSync(preload, `require(${JSON.stringify(join(WETAMP, 'hooks/live.cjs'))}).launcher = () => ({ client: 'agy', pid: process.pid, tty: null, cwd: process.cwd() });`);
    writeFileSync(prompt, 'fixture prompt');
    writeFileSync(join(root, 'agy'), `#!/usr/bin/env bun
const args = process.argv.slice(2);
await Bun.write('args.json', JSON.stringify(args));
await Bun.write('stdin.txt', await Bun.stdin.text());
const path = ${JSON.stringify(join(WETAMP, 'tests/fixtures/agy'))};
const fixture = process.env.FIXTURE_AGY_RESULT;
if (fixture !== 'missing') console.log((await Bun.file(path + '/' + (fixture || 'success') + '.ndjson').text())
  .replaceAll('gemini-4-neon-xhigh', args[args.indexOf('--model') + 1]));
if (fixture) process.exit(3);
`, { mode: 0o755 });
    writeFileSync(join(root, 'codex'), '#!/bin/sh\ncat > /dev/null\n', { mode: 0o755 });
    const env = {
      BUN_OPTIONS: `--preload=${preload}`, PATH: `${root}:${process.env.PATH!}`,
      ...hookFixtureEnv(root), XDG_STATE_HOME: root, AGY_ROUTE: 'toagent', AGY_LLM_GATEWAY_URL: '',
      AGY_LLM_GATEWAY_API_KEY: '', ANTIGRAVITY_API_KEY: '',
    };
    const p = run([...promptArgs('neon', 'general', prompt, '--mode', 'single:gemini'), '--card', prompt], '', root, env);
    const [stderr, exit] = await Promise.all([new Response(p.stderr as ReadableStream).text(), p.exited]);
    expect(exit, stderr).toBe(0);
    const model = loadTiers().routing.gemini!.code![0];
    expect(JSON.parse(readFileSync(join(root, 'args.json'), 'utf8'))).toEqual([
      '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--model', model, '--dangerously-skip-permissions',
    ]);
    expect(JSON.parse(readFileSync(join(root, 'stdin.txt'), 'utf8')).message.content).toContain('fixture prompt');
    expect(only()).toMatchObject({ kind: 'agy', model, execution: { provider: 'agy' },
      session_id: 'fixture-session', agy_input_sha256: new Bun.CryptoHasher('sha256').update('fixture prompt').digest('hex'),
      receipt: { tokens: { input: 18531, output: 589 } } });
    const mismatched = join(root, 'other-card.md');
    writeFileSync(mismatched, 'different card');
    const mismatch = run([...promptArgs('mismatched-card', 'general', prompt, '--mode', 'single:gemini'), '--card', mismatched], '', root, env);
    const [mismatchErr, mismatchExit] = await Promise.all([new Response(mismatch.stderr as ReadableStream).text(), mismatch.exited]);
    expect(mismatchExit).toBe(0);
    expect(mismatchErr).toContain('prompt-file 与 --card 内容不一致');
    expect(readJobs().jobs.find(j => j.title === 'mismatched-card')?.agy_input_sha256).toBeUndefined();
    const explicit = run(['job', 'exec', '--title', 'explicit-neon', '--role', 'general', '--mode', 'single:gemini', '--',
      join(root, 'agy'), '--print', 'fixture prompt', '--output-format', 'stream-json',
      '--model', model, '--dangerously-skip-permissions'], '', root, env);
    expect(await explicit.exited).toBe(0);
    const explicitCard = run(['job', 'exec', '--title', 'explicit-neon-card', '--role', 'general', '--mode', 'single:gemini',
      '--card', prompt, '--', join(root, 'agy'), '--model', model], '', root, env);
    expect(await explicitCard.exited).toBe(0);
    expect(JSON.stringify(JSON.parse(readFileSync(join(root, 'args.json'), 'utf8')))).not.toContain('fixture prompt');
    expect(JSON.parse(readFileSync(join(root, 'stdin.txt'), 'utf8')).message.content).toContain('fixture prompt');
    expect(readJobs().jobs.find(j => j.title === 'explicit-neon-card')?.agy_input_sha256).toBe(
      new Bun.CryptoHasher('sha256').update('fixture prompt').digest('hex')
    );
    for (const fixture of ['outage', 'missing']) {
      const p = run(promptArgs(fixture, 'general', prompt, '--mode', 'single:gemini'), '', root, { ...env, FIXTURE_AGY_RESULT: fixture });
      expect(await p.exited, await new Response(p.stderr as ReadableStream).text()).toBe(1);
      expect(readJobs().jobs.find(j => j.title === fixture)?.execution?.provider).toBe('agy');
    }
  });
  // prettier-ignore
  test('Grok uses native launch flags, records outcome and persists native evidence', async () => {
    const root = tmp(), prompt = join(root, 'prompt.md'), hooks = grokHooksFile(root, { GROK_HOME: '' });
    mkdirSync(join(root, '.grok/hooks'), { recursive: true });
    writeFileSync(hooks, JSON.stringify({ superagent: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: grokGuardCommand() }] }] } }));
    writeFileSync(prompt, 'fixture grok prompt');
    writeFileSync(join(root, 'grok'), `#!/usr/bin/env bun
const args = process.argv.slice(2);
await Bun.write('args.json', JSON.stringify(args));
await Bun.write('stdin.txt', await Bun.stdin.text());
if (process.env.FIXTURE_GROK_FAIL) { console.error('quota_exceeded'); process.exit(2); }
console.log((await Bun.file(${JSON.stringify(join(WETAMP, 'tests/fixtures/grok/success.ndjson'))}).text())
  .replaceAll('grok-4', args[args.indexOf('--model') + 1]));
`, { mode: 0o755 });
    const env = { PATH: `${root}:${process.env.PATH!}`, ...hookFixtureEnv(root), XDG_STATE_HOME: root, GROK_HOME: '' };
    const model = loadTiers().routing.grok!.code![0];
    const auto = run([...promptArgs('grok-auto', 'general', prompt, '--mode', 'single:grok'), '--card', prompt], '', root, env);
    expect(await auto.exited, await new Response(auto.stderr as ReadableStream).text()).toBe(0);
    expect(JSON.parse(readFileSync(join(root, 'args.json'), 'utf8'))).toContain('--model');
    expect(readFileSync(join(root, 'stdin.txt'), 'utf8')).toContain('fixture grok prompt');
    const rec = readJobs().jobs.find(j => j.title === 'grok-auto')!;
    const digest = createHash('sha256').update('fixture grok prompt').digest('hex');
    expect(rec).toMatchObject({ kind: 'grok', model, execution: { provider: 'grok' }, session_id: 's1', grok_input_sha256: digest, receipt: { tokens: { input: 7, output: 3, cacheRead: 4, cacheWrite: 1 } } });
    expect(existsSync(join(jobsDir, `${rec.id}.grok.jsonl`))).toBe(true);
    const explicit = run(['job', 'exec', '--title', 'grok-explicit', '--role', 'general', '--mode', 'single:grok', '--', join(root, 'grok'), '-p', 'fixture grok prompt', '--output-format', 'stream-json', '--model', model], '', root, env);
    expect(await explicit.exited, await new Response(explicit.stderr as ReadableStream).text()).toBe(0);
    const bad = run(['job', 'exec', '--title', 'grok-bad', '--role', 'general', '--mode', 'single:grok', '--', join(root, 'grok'), '--unknown'], '', root, env);
    expect(await bad.exited).not.toBe(0);
    const failed = run(promptArgs('grok-fail', 'general', prompt, '--mode', 'single:grok'), '', root, { ...env, FIXTURE_GROK_FAIL: '1' });
    expect(await failed.exited).toBe(1);
    expect(readGrokHealth().state).toBe('down');
  });
  test('automatic roles route to Codex while down and keep prompt bytes out of argv', async () => {
    const root = tmp(),
      codex = join(root, 'codex'),
      prompt = join(root, 'prompt.md');
    const contents = 'PROMPT-SECRET auto route\nlast byte';
    writeFileSync(prompt, contents);
    writeFileSync(
      codex,
      `#!/usr/bin/env bun
const input = await Bun.stdin.text(); console.log(JSON.stringify({ args: process.argv.slice(2), input }));
`
    );
    chmodSync(codex, 0o755);
    setClaudeDown();
    for (const role of ['strategist', 'general']) {
      const output = join(root, `${role}.out`),
        p = run(promptArgs(`auto-${role}`, role, prompt, '--output', output), '', WETAMP, {
          PATH: `${root}:${process.env.PATH!}`,
        });
      const [stdout, stderr, exit] = await Promise.all([
        new Response(p.stdout as ReadableStream).text(),
        new Response(p.stderr as ReadableStream).text(),
        p.exited,
      ]);
      expect(exit, stderr).toBe(0);
      const received = JSON.parse(stdout);
      const id = readJobs().jobs.find(j => j.title === `auto-${role}`)!.id;
      const rule =
        role === 'strategist'
          ? '军师反膨胀铁律：禁要求卡片外新功能、说明文案和假想兜底，多余实现记 finding，判删减而非增补。'
          : '将军执行铁律：只解卡片单点，锁定验收与明确不做项，优先复用，冒烟达标即停。';
      expect(received.input).toBe(
        `${SIMPLIFIED_CHINESE_REQUIREMENT}\n\n${rule}\n\njobs 列表中 ${id} 即你本身。\n\n${contents}`
      );
      expect(readFileSync(join(WETAMP, 'templates/.archon/principles.md'), 'utf8')).toContain(
        `6. ${SIMPLIFIED_CHINESE_REQUIREMENT}`
      );
      expect(received.args).toContain('-');
      expect(received.args).toContain('--skip-git-repo-check');
      expect(lastOutputPath(output)).toBe(`${output}.last.md`);
      expect(received.args[received.args.indexOf('-o') + 1]).toBe(lastOutputPath(output));
      expect(received.args).not.toContain(output);
      expect(JSON.stringify(received.args)).not.toContain(contents);
      expect(stderr).toContain('selected codex/');
      expect(stderr).toContain('全 Codex 模式');
      expect(readJobs().jobs.find(j => j.title === `auto-${role}`)?.execution?.provider).toBe(
        'codex'
      );
    }
  });
  // prettier-ignore
  test('Codex preserves a new report and backfills missing, empty or unchanged reports', async () => {
    const root = tmp(), prompt = join(root, 'prompt.md'), output = join(root, 'report.md');
    writeFileSync(prompt, 'fixture prompt');
    writeFileSync(join(root, 'codex'), `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (process.env.WRITE_REPORT === 'yes') writeFileSync('report.md', 'full report');
writeFileSync(args[args.indexOf('-o') + 1], 'last reply');
`, { mode: 0o755 });
    setClaudeDown();
    for (const initial of [undefined, '', 'stale report', 'rewrite']) {
      if (existsSync(output)) unlinkSync(output);
      if (initial !== undefined) writeFileSync(output, initial);
      const p = run(promptArgs('codex-report', 'general', prompt, '--output', 'report.md'), '', root, {
        PATH: `${root}:${process.env.PATH!}`, WRITE_REPORT: initial === 'rewrite' ? 'yes' : 'no',
      });
      const [stderr, exit] = await Promise.all([new Response(p.stderr).text(), p.exited]);
      expect(exit, stderr).toBe(0);
      expect(readFileSync(output, 'utf8')).toBe(initial === 'rewrite' ? 'full report' : 'last reply');
      expect(readFileSync(join(root, 'report.last.md'), 'utf8')).toBe('last reply');
    }
  });
  test('Codex does not backfill a stale last report after an early exit', async () => {
    const root = tmp(),
      prompt = join(root, 'prompt.md'),
      output = join(root, 'report.md');
    writeFileSync(prompt, 'fixture prompt');
    writeFileSync(join(root, 'report.last.md'), 'stale report');
    writeFileSync(join(root, 'codex'), '#!/bin/sh\ncat >/dev/null\nexit 3\n', { mode: 0o755 });
    setClaudeDown();
    const p = run(promptArgs('codex-stale-last', 'general', prompt, '--output', output), '', root, {
      PATH: `${root}:${process.env.PATH!}`,
    });
    expect(await p.exited).toBe(3);
    expect(existsSync(output)).toBe(false);
  });
  // prettier-ignore
  test('Claude keeps the full report and saves the stdout reply separately', async () => {
    const root = tmp(), prompt = join(root, 'prompt.md'), output = join(root, 'report.md');
    writeFileSync(prompt, 'fixture prompt');
    writeFileSync(join(root, 'claude'), `#!/bin/sh
case "$1" in plugin) echo '[]';; *) cat >/dev/null; printf 'full report' >report.md; echo '{"type":"result","is_error":false,"result":"last reply"}';; esac
`, { mode: 0o755 });
    const p = run(promptArgs('claude-report', 'general', prompt, '--output', output, '--mode', 'single:claude'),
      '', root, { PATH: `${root}:${process.env.PATH!}` });
    const [stderr, exit] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    expect(exit, stderr).toBe(0);
    expect(readFileSync(output, 'utf8')).toBe('full report');
    expect(readFileSync(join(root, 'report.last.md'), 'utf8')).toBe('last reply\n');
  });
  test('automatic Claude records typed failure while a missing outcome preserves health and exit', async () => {
    const root = tmp(),
      claude = join(root, 'claude'),
      prompt = join(root, 'prompt.md'),
      capture = join(root, 'capture.json'),
      output = join(root, 'claude.out'),
      preload = join(root, 'launcher.cjs');
    writeFileSync(prompt, 'claude prompt');
    writeFileSync(
      preload,
      `require(${JSON.stringify(join(WETAMP, 'hooks/live.cjs'))}).launcher = () => ({ client: 'claude', pid: process.pid, tty: null, cwd: process.cwd() });\n`
    );
    writeFileSync(
      claude,
      `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs'; const input = await Bun.stdin.text(); writeFileSync(process.env.CAPTURE, JSON.stringify({ args: process.argv.slice(2), input }));
for (let i = 1; i <= 10; i++) console.log(JSON.stringify({ type: 'system', subtype: 'api_retry', attempt: i, max_retries: 10, retry_delay_ms: 1, error_status: 529, error: 'overloaded' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 529, terminal_reason: 'api_error', stop_reason: 'stop_sequence', result: 'overloaded' })); process.exitCode = 1;
`
    );
    chmodSync(claude, 0o755);
    const env = {
      BUN_OPTIONS: `--preload=${preload}`,
      PATH: `${root}:${process.env.PATH!}`,
      CAPTURE: capture,
    };
    const failed = run(
      promptArgs('auto-claude', 'general', prompt, '--output', output, '--mode', 'single:claude'),
      '',
      WETAMP,
      env
    );
    const failedError = await new Response(failed.stderr as ReadableStream).text();
    expect(await failed.exited, failedError).toBe(1);
    const captured = JSON.parse(readFileSync(capture, 'utf8'));
    const id = readJobs().jobs.find(j => j.title === 'auto-claude')!.id;
    expect(captured.input).toBe(
      `${SIMPLIFIED_CHINESE_REQUIREMENT}\n\n将军执行铁律：只解卡片单点，锁定验收与明确不做项，优先复用，冒烟达标即停。\n\njobs 列表中 ${id} 即你本身。\n\nclaude prompt`
    );
    expect(JSON.stringify(captured.args)).not.toContain('claude prompt');
    expect(readFileSync(output, 'utf8')).toBe('overloaded\n');
    const healthPath = join(process.env.SUPERAGENT_HOME!, 'claude-health.json'),
      health = JSON.parse(readFileSync(healthPath, 'utf8'));
    expect(health).toMatchObject({
      state: 'down',
      cause: { source: 'job', class: 'transient', retries: 10 },
    });
    unlinkSync(healthPath);
    writeFileSync(
      claude,
      `#!/usr/bin/env bun\nprocess.kill(process.ppid, 'SIGKILL'); await Bun.sleep(20);\n`
    );
    chmodSync(claude, 0o755);
    const missingArgs =
      'job exec --title missing-outcome --role general --mode single:claude --'.split(' ');
    const missing = run([...missingArgs, claude, '-p'], '', WETAMP, env);
    const missingError = await new Response(missing.stderr as ReadableStream).text(),
      missingExit = await missing.exited;
    expect(missingExit).not.toBe(0);
    expect(missingError).toContain('Claude outcome unavailable');
    expect(existsSync(healthPath)).toBe(false);
  });
  // prettier-ignore
  test('explicit role rejects unsupported providers before registration or spawn', async () => {
    const root = tmp(), launched = join(root, 'launched');
    for (const name of ['opencode', 'unknown-agent']) {
      const executable = join(root, name);
      writeFileSync(executable, `#!/bin/sh\ntouch '${launched}'\n`);
      chmodSync(executable, 0o755);
      const p = run(['job', 'exec', '--title', 'unsupported', '--role', 'strategist',
        '--risk', 'G2', '--', executable, 'run', 'prompt']);
      expect(await p.exited).not.toBe(0);
      expect(await new Response(p.stderr as ReadableStream).text()).toContain('unsupported role provider');
      expect(existsSync(launched)).toBe(false);
      expect(readJobs().jobs).toEqual([]);
    }
    const p = run(['job', 'exec', '--title', 'ordinary', '--', join(root, 'unknown-agent')]);
    expect(await p.exited).toBe(0);
    expect(existsSync(launched)).toBe(true);
  });
  // prettier-ignore
  test('clean refuses dirty or unintegrated worktrees and removes only integrated registered work', async () => {
    const repo = gitRepo(tmp()); expect(await run(['job', 'exec', '--title', 'tree', '--worktree', 'task/entry', '--base', 'main', '--', 'pwd'], '', repo).exited).toBe(0);
    const j = only(), w = j.worktree!, clean = () => run(['job', 'clean', j.id]); expect(j.cwd).toBe(w.path); expect(existsSync(w.path)).toBe(true);
    writeFileSync(join(w.path, 'new'), 'patch'); expect(await clean().exited).not.toBe(0);
    sh('git add new && git -c user.name=t -c user.email=t@l commit -qm patch', w.path);
    expect(await clean().exited).not.toBe(0); expect(existsSync(w.path)).toBe(true);
    writeFileSync(join(repo, 'other'), 'base'); sh('git add other && git -c user.name=t -c user.email=t@l commit -qm base && git -c user.name=t -c user.email=t@l cherry-pick task/entry', repo);
    writeFileSync(join(w.path, 'dirty'), 'dirty'); expect(await clean().exited).not.toBe(0); unlinkSync(join(w.path, 'dirty'));
    sh('git -c user.name=t -c user.email=t@l merge --no-ff --no-edit task/entry', repo); sh('git -c user.name=t -c user.email=t@l merge --no-ff --no-commit main', w.path); writeFileSync(join(w.path, 'merge-only'), 'unique'); sh('git add merge-only && git -c user.name=t -c user.email=t@l commit -qm merge', w.path); // R1-1
    expect(sh('git cherry main task/entry', repo).trim()).toBe(''); expect(await clean().exited).not.toBe(0); expect(existsSync(w.path)).toBe(true); expect(only().worktree).toEqual(w);
    sh('git merge --ff-only task/entry', repo);
    expect(await clean().exited).toBe(0); expect(existsSync(w.path)).toBe(false);
    expect(sh('git branch --list task/entry', repo).trim()).toBe(''); expect(only().worktree).toBeUndefined();
  });

  test('passes the child exit code through and records it without argv', async () => {
    const p = run(['job', 'exec', '--title', 'three', '--', 'sh', '-c', `exit 3 # ${SECRET}`]);
    expect(await p.exited).toBe(3);
    const j = only();
    expect(j.id).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
    expect([j.state, j.exit_code, j.kind, j.title, j.role]).toEqual([
      'failed',
      3,
      'other',
      'three',
      null,
    ]);
    expect(JSON.stringify(j)).not.toContain(SECRET);
    const ls = run(['jobs', '--json']);
    expect(await ls.exited).toBe(0);
    const out = JSON.parse(await new Response(ls.stdout as ReadableStream).text()) as {
      jobs: Job[];
    };
    expect(out.jobs.map(x => x.id)).toEqual([j.id]);
  });

  // prettier-ignore
  test.each([true, false])('arbitrary commands receive EOF with card=%s and never inherit stdin', async withCard => {
    const card = join(tmp(), 'input.md');
    writeFileSync(card, 'registered input');
    const p = Bun.spawn(['bun', 'src/cli.ts', 'job', 'exec', '--title', 'stdin',
      ...(withCard ? ['--card', card] : []), '--', 'cat'], {
      cwd: WETAMP,
      env: { ...process.env, SA_ADMIT: 'off' },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(await p.exited).toBe(0);
    expect(await new Response(p.stdout).text()).toBe('');
  });

  // prettier-ignore
  test.each(['codex', 'claude'])('registered input reaches native %s with EOF despite cleared job env', async provider => {
    const root = tmp(), executable = join(root, provider), card = join(root, 'input.md');
    const contents = '精确 registered input\r\n\u0000last byte without newline';
    writeFileSync(card, contents);
    writeFileSync(executable, `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === 'app-server') {
  for await (const line of console) {
    const r = JSON.parse(line);
    if (r.id !== undefined) console.log(JSON.stringify({ id: r.id, result: r.method === 'config/read' ? { config: {} } : {} }));
  }
} else if (args[0] === 'plugin') console.log('[]');
else {
  for (const key of Object.keys(process.env)) if (key.startsWith('SA_JOB_')) delete process.env[key];
  const input = await Bun.stdin.text();
  const again = await Bun.stdin.text();
  const result = JSON.stringify({ input, again, args, role: process.env.SUPERAGENT_ROLE });
  if (${JSON.stringify(provider)} === 'claude') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', plugins: [] }));
    console.log(JSON.stringify({ type: 'result', is_error: false, result }));
  } else console.log(result);
}
`);
    chmodSync(executable, 0o755);
    for (const withCard of [true, false]) {
      const p = run(['job', 'exec', '--title', `input-${withCard}`, '--role', 'general',
        ...(provider === 'claude' ? ['--mode', 'single:claude'] : []),
        ...(withCard ? ['--card', card, '--request-ref', 'request-123'] : []),
        '--', executable, provider === 'codex' ? 'exec' : '-p', 'requested instruction'], 'reviewer');
      const [stdout, stderr, exit] = await Promise.all([
        new Response(p.stdout as ReadableStream).text(),
        new Response(p.stderr as ReadableStream).text(), p.exited,
      ]);
      expect(exit, stderr).toBe(0);
      const received = JSON.parse(stdout);
      const job = readJobs().jobs.find(j => j.title === `input-${withCard}`)!;
      expect(received.input).toBe(withCard
        ? `Registered job input: ${JSON.stringify({ id: job.id, card, request_ref: 'request-123' })}\n\n${contents}` : '');
      expect(received.again).toBe('');
      expect(received.args.at(-1)).toBe('requested instruction');
      expect(received.args).toContain('--model');
      expect(received.args).toContain(provider === 'codex' ? 'sandbox_mode="danger-full-access"' : '--permission-mode');
      expect(received.role).toBe('reviewer');
    }
  });

  test('launch binds the registered card and clears inherited job identity', async () => {
    const root = tmp(),
      card = join(root, 'input.md');
    writeFileSync(card, 'bound input');
    const p = run(
      [
        'job',
        'exec',
        '--title',
        'input',
        '--card',
        'input.md',
        '--request-ref',
        'request/1',
        '--',
        'bun',
        '-e',
        'console.log(JSON.stringify([process.env.SA_JOB_ID, process.env.SA_JOB_CARD, process.env.SA_JOB_REQUEST_REF, await Bun.file(process.env.SA_JOB_CARD).text()]))',
      ],
      '',
      root,
      {
        SA_JOB_ID: 'parent',
        SA_JOB_CARD: '/missing-parent-card',
        SA_JOB_REQUEST_REF: 'parent-request',
      }
    );
    expect(await p.exited).toBe(0);
    if (!p.stdout || typeof p.stdout === 'number') throw new Error('missing child stdout');
    expect(JSON.parse(await new Response(p.stdout).text())).toEqual([
      only().id,
      card,
      'request/1',
      'bound input',
    ]);
    const q = run(
      [
        'job',
        'exec',
        '--title',
        'unbound',
        '--',
        'bun',
        '-e',
        'console.log(JSON.stringify([process.env.SA_JOB_CARD, process.env.SA_JOB_REQUEST_REF]))',
      ],
      '',
      root,
      { SA_JOB_CARD: card, SA_JOB_REQUEST_REF: 'parent-request' }
    );
    expect(await q.exited).toBe(0);
    if (!q.stdout || typeof q.stdout === 'number') throw new Error('missing child stdout');
    expect(JSON.parse(await new Response(q.stdout).text())).toEqual(['', 'parent-request']);
  });

  test('missing card fails before checkout creation and child launch', async () => {
    const repo = gitRepo(tmp()),
      marker = join(repo, 'launched');
    const p = run(
      [
        'job',
        'exec',
        '--title',
        'missing input',
        '--card',
        'missing.md',
        '--worktree',
        'task/missing-input',
        '--',
        'touch',
        marker,
      ],
      '',
      repo
    );
    expect(await p.exited).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(sh('git branch --list task/missing-input', repo).trim()).toBe('');
    expect(only()).toMatchObject({ state: 'failed', pid: 0 });
    expect(only().receipt?.spawned_at).toBeUndefined();
  });

  test('forwards SIGTERM to the child and exits 128+15', async () => {
    const p = run(['job', 'exec', '--title', 'sleepy', '--', 'sleep', '20']);
    try {
      expect((await running())?.state).toBe('running');
      p.kill('SIGTERM');
      expect(await p.exited).toBe(143);
      const end = only();
      expect([end.state, end.signal, end.exit_code]).toEqual(['failed', 'SIGTERM', undefined]);
      expect(() => process.kill(end.pid, 0)).toThrow();
    } finally {
      if (p.exitCode === null) {
        p.kill('SIGTERM');
        await p.exited;
      }
    }
  });

  for (const [signal, code] of [
    ['SIGTERM', 143],
    ['SIGHUP', 129],
    ['SIGINT', 130],
  ] as const) {
    test(`wrapper ${signal} is failed even when the child traps it and exits 0`, async () => {
      const ready = join(jobsDir, '..', 'ready');
      const p = run([
        'job',
        'exec',
        '--title',
        'trap',
        '--',
        'bash',
        '-c',
        'trap \'kill "$worker"; wait "$worker"; exit 0\' TERM HUP INT; sleep 30 & worker=$!; touch "$1"; wait "$worker"',
        '_',
        ready,
      ]);
      try {
        expect((await running())?.state).toBe('running');
        for (const deadline = Date.now() + 5000; !existsSync(ready) && Date.now() < deadline; )
          await Bun.sleep(25);
        expect(existsSync(ready)).toBe(true); // The trap is installed before signalling the wrapper.
        p.kill(signal);
        expect(await p.exited).toBe(code);
        expect(only()).toMatchObject({ state: 'failed', signal, exit_code: code });
        expect(only().ended_at).toBeDefined();
        expect(() => process.kill(only().pid, 0)).toThrow();
      } finally {
        if (p.exitCode === null) {
          p.kill('SIGTERM');
          await p.exited;
        }
      }
    });
  }

  test('a signal sent only to the child preserves its existing signal exit semantics', async () => {
    const p = run(['job', 'exec', '--title', 'child-only', '--', 'sleep', '20']);
    try {
      const j = await running();
      expect(j?.state).toBe('running');
      process.kill(j!.pid, 'SIGTERM');
      expect(await p.exited).toBe(143);
      expect([only().state, only().signal, only().exit_code]).toEqual([
        'failed',
        'SIGTERM',
        undefined,
      ]);
    } finally {
      if (p.exitCode === null) {
        p.kill('SIGTERM');
        await p.exited;
      }
    }
  });

  for (const [signal, code] of [
    ['SIGTERM', 143],
    ['SIGHUP', 129],
    ['SIGINT', 130],
  ] as const) {
    for (const window of ['spawn-return', 'child-exited'] as const) {
      test(`HF8b short child: pending ${signal} during ${window} fails before terminal save`, async () => {
        // A separate wrapper receives real OS signals while synchronous work prevents delivery.
        const script = `
          import { jobCli } from './src/jobs';
          const spawn = Bun.spawn;
          let delivered = false;
          process.on('${signal}', () => { delivered = true; });
          const interrupt = () => {
            process.kill(process.pid, '${signal}');
            // Hold delivery until the 30ms child has surely exited; at 80ms a loaded host still had it running,
            // so the forwarded signal killed it and the run took the (correct) signal-only path instead.
            const until = Date.now() + 500;
            while (Date.now() < until) {}
          };
          Bun.spawn = (...args) => {
            const child = spawn(...args);
            if (args[0][0] !== '/bin/sleep') return child;
            if ('${window}' === 'spawn-return') { interrupt(); return child; }
            const exited = child.exited.then(code => { interrupt(); return code; });
            return new Proxy(child, { get(target, key) {
              if (key === 'exited') return exited;
              const value = Reflect.get(target, key, target);
              return typeof value === 'function' ? value.bind(target) : value;
            }});
          };
          const code = await jobCli(['job', 'exec', '--title', 'short', '--', '/bin/sleep', '0.03']);
          console.log(JSON.stringify({ delivered }));
          process.exit(code);
        `;
        const p = Bun.spawn(['bun', '-e', script], {
          cwd: WETAMP,
          env: { ...process.env, SA_ADMIT: 'off' },
          stdout: 'pipe',
          stderr: 'pipe',
        });
        try {
          expect(await p.exited).toBe(code);
          expect(JSON.parse(await new Response(p.stdout).text())).toEqual({ delivered: true });
          expect(only()).toMatchObject({ state: 'failed', signal, exit_code: code });
          expect(only().ended_at).toBeDefined();
          expect(() => process.kill(only().pid, 0)).toThrow();
        } finally {
          if (p.exitCode === null) {
            p.kill('SIGTERM');
            await p.exited;
          }
        }
      });
    }
  }

  test('HF8b signals delivered after the commit boundary leave done/0 unchanged', async () => {
    const p = Bun.spawn(
      [
        'bun',
        '-e',
        `
      import { readFileSync, readdirSync } from 'node:fs';
      import { join } from 'node:path';
      import { jobCli } from './src/jobs';
      const code = await jobCli(['job', 'exec', '--title', 'normal', '--', '/bin/sleep', '0.03']);
      const dir = join(process.env.SUPERAGENT_HOME, 'jobs');
      const file = join(dir, readdirSync(dir)[0]);
      const before = readFileSync(file, 'utf8');
      const listeners = process.listenerCount('SIGTERM');
      process.on('SIGTERM', () => {});
      process.kill(process.pid, 'SIGTERM');
      await Bun.sleep(25);
      console.log(JSON.stringify({ code, listeners, unchanged: before === readFileSync(file, 'utf8') }));
    `,
      ],
      { cwd: WETAMP, env: { ...process.env, SA_ADMIT: 'off' }, stdout: 'pipe', stderr: 'pipe' }
    );
    try {
      expect(await p.exited).toBe(0);
      expect(JSON.parse(await new Response(p.stdout).text())).toEqual({
        code: 0,
        listeners: 0,
        unchanged: true,
      });
      expect(only()).toMatchObject({ state: 'done', exit_code: 0 });
      expect(only().signal).toBeUndefined();
    } finally {
      if (p.exitCode === null) {
        p.kill('SIGTERM');
        await p.exited;
      }
    }
  });

  for (const outcome of ['done', 'catch'] as const) {
    for (const [signal, code] of [
      ['SIGTERM', 143],
      ['SIGINT', 130],
      ['SIGHUP', 129],
    ] as const) {
      for (const phase of ['before-write', 'before-rename', 'after-rename'] as const) {
        test(`HF8c commit boundary: ${outcome} ${phase} ${signal}`, async () => {
          // Mock fs only in this subprocess; every write/rename and OS signal remains real.
          const p = Bun.spawn(
            [
              'bun',
              '-e',
              `
            import { mock } from 'bun:test';
            import * as fs from 'node:fs';
            const original = { ...fs };
            let injected = false, delivered = false, terminalPath = '', stateAtSignal = '';
            process.on('${signal}', () => { delivered = true; });
            function interrupt() {
              injected = true;
              stateAtSignal = JSON.parse(original.readFileSync(terminalPath, 'utf8')).state;
              process.kill(process.pid, '${signal}');
              const until = Date.now() + 80;
              while (Date.now() < until) {}
            }
            mock.module('node:fs', () => ({ ...original,
              writeFileSync: (...args) => {
                if (!injected && typeof args[1] === 'string' && JSON.parse(args[1]).ended_at) {
                  terminalPath = String(args[0]).replace(/\\.\\d+\\.tmp$/, '');
                  if ('${phase}' === 'before-write') interrupt();
                }
                return original.writeFileSync(...args);
              },
              renameSync: (from, to) => {
                const terminal = terminalPath === String(to);
                if (terminal && !injected && '${phase}' === 'before-rename') interrupt();
                const result = original.renameSync(from, to);
                if (terminal && !injected && '${phase}' === 'after-rename') interrupt();
                return result;
              }
            }));
            const { jobCli } = await import('./src/jobs');
            const code = await jobCli(['job', 'exec', '--title', 'commit-window', '--', '/bin/sleep', '0.03'], () => { if (${JSON.stringify(outcome)} === 'catch') throw new Error('probe failure'); return { pressure: 1, free: 50, source: 'sysctl' }; });
            console.log(JSON.stringify({ code, injected, delivered, stateAtSignal,
              listeners: ['SIGINT', 'SIGTERM', 'SIGHUP'].map(s => process.listenerCount(s)) }));
            process.exit(code);
          `,
            ],
            {
              cwd: WETAMP,
              env: {
                ...process.env,
                SA_ADMIT: outcome === 'catch' ? 'on' : 'off',
                SA_ADMIT_MIN_FREE: outcome === 'catch' ? 'invalid' : '',
              },
              stdout: 'pipe',
              stderr: 'pipe',
            }
          );
          try {
            expect(await p.exited).toBe(code);
            expect(JSON.parse(await new Response(p.stdout).text())).toEqual({
              code,
              injected: true,
              delivered: true,
              stateAtSignal:
                phase === 'after-rename'
                  ? outcome === 'catch'
                    ? 'failed'
                    : 'done'
                  : outcome === 'catch'
                    ? 'queued'
                    : 'running',
              listeners:
                signal === 'SIGINT' ? [1, 0, 0] : signal === 'SIGTERM' ? [0, 1, 0] : [0, 0, 1],
            });
            expect(only()).toMatchObject({ state: 'failed', signal, exit_code: code });
            expect(only().ended_at).toBeDefined();
            if (outcome === 'catch') expect(only().pid).toBe(0);
            else expect(() => process.kill(only().pid, 0)).toThrow();
          } finally {
            if (p.exitCode === null) {
              p.kill('SIGTERM');
              await p.exited;
            }
          }
        });
      }
    }
  }

  test('HF8c commit boundary: no signal keeps a short child done/0', async () => {
    expect(await run(['job', 'exec', '--title', 'short', '--', '/bin/sleep', '0.03']).exited).toBe(
      0
    );
    expect(only()).toMatchObject({ state: 'done', exit_code: 0 });
    expect(only().signal).toBeUndefined();
  });

  test('HF8c commit boundary: post-return SIGTERM uses default termination and preserves done/0', async () => {
    const p = Bun.spawn(
      [
        'bun',
        '-e',
        `
      import { readFileSync, readdirSync } from 'node:fs';
      import { join } from 'node:path';
      import { jobCli } from './src/jobs';
      const code = await jobCli(['job', 'exec', '--title', 'short', '--', '/bin/sleep', '0.03']);
      const dir = join(process.env.SUPERAGENT_HOME, 'jobs');
      const bytes = readFileSync(join(dir, readdirSync(dir)[0]), 'utf8');
      console.log(JSON.stringify({ code, bytes,
        listeners: ['SIGINT', 'SIGTERM', 'SIGHUP'].map(s => process.listenerCount(s)) }));
      process.kill(process.pid, 'SIGTERM');
      await Bun.sleep(5000);
      process.exit(99);
    `,
      ],
      { cwd: WETAMP, env: { ...process.env, SA_ADMIT: 'off' }, stdout: 'pipe', stderr: 'pipe' }
    );
    try {
      expect(await p.exited).toBe(143);
      expect(p.signalCode).toBe('SIGTERM');
      const result = JSON.parse(await new Response(p.stdout).text()) as {
        code: number;
        bytes: string;
        listeners: number[];
      };
      expect(result.code).toBe(0);
      expect(result.listeners).toEqual([0, 0, 0]);
      expect(readFileSync(join(jobsDir, `${only().id}.json`), 'utf8')).toBe(result.bytes);
      expect(only()).toMatchObject({ state: 'done', exit_code: 0 });
      expect(only().signal).toBeUndefined();
    } finally {
      if (p.exitCode === null) {
        p.kill('SIGTERM');
        await p.exited;
      }
    }
  });

  test('role: --role wins, else SUPERAGENT_ROLE general/reviewer; shown in `jobs`; old records without it still list', async () => {
    expect(roleOf(undefined, { SUPERAGENT_ROLE: 'general' })).toBe('general');
    expect(roleOf(undefined, { SUPERAGENT_ROLE: 'reviewer' })).toBe('strategist');
    expect(roleOf(undefined, { SUPERAGENT_ROLE: 'coder' })).toBeNull();
    expect(roleOf('commander', { SUPERAGENT_ROLE: 'reviewer' })).toBe('commander');
    expect(await run(['job', 'exec', '--title', 'r', '--', 'true'], 'reviewer').exited).toBe(0);
    expect(only().role).toBe('strategist');
    const old = { ...only(), id: '20261010-000000-0000', role: undefined };
    writeFileSync(join(jobsDir, `${old.id}.json`), JSON.stringify(old));
    const ls = run(['jobs', '--all']);
    expect(await ls.exited).toBe(0);
    const lines = (await new Response(ls.stdout as ReadableStream).text()).trim().split('\n');
    expect(lines.find(l => l.includes(old.id))).toMatch(/ other - - r$/);
    expect(lines.find(l => !l.includes(old.id))).toMatch(/ other - strategist r$/);
    expect(await run(['job', 'exec', '--title', 't', '--role', 'admin', '--', 'true']).exited).toBe(
      64
    );
  });

  test('usage errors exit 64', async () => {
    expect(await run(['job', 'exec', '--', 'true']).exited).toBe(64); // 缺 --title
    expect(await run(['job', 'exec', '--title', 't']).exited).toBe(64); // 缺命令
    const retired = run(['job', 'exec', '--title', 't', '--role', 'commander', '--', 'true']);
    expect(await retired.exited).toBe(64);
    expect(await new Response(retired.stderr as ReadableStream).text()).toContain(
      'use -- codex exec -m <model>'
    );
  });
});

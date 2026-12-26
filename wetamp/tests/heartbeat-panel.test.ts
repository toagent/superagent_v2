import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { defaultHeartbeatAllRoots, heartbeatCli } from '../src/cli-subcommands';
import { repoScope } from '../src/coord';
import { WETAMP } from '../src/config';
import { gitRepo, tmp } from './helpers';

const modulePath = join(import.meta.dir, '../hooks/heartbeat-panel.cjs');
const panel = createRequire(import.meta.url)(modulePath) as {
  ensurePanel: (payload: object, env: Record<string, string>) => boolean;
};

function fixture(
  mode:
    | 'restored'
    | 'lateConnect'
    | 'latePinned'
    | 'lateDuplicate'
    | 'connecting'
    | 'live'
    | 'unknown'
    | 'unknownFresh'
    | 'empty'
    | 'codeFail' = 'empty'
) {
  const root = tmp(),
    repo = join(root, 'repo'),
    home = join(root, 'home'),
    bin = join(root, 'bin'),
    calls = join(root, 'calls.jsonl');
  const gitDir = join(root, 'superagent_v2/.git/worktrees/repo');
  mkdirSync(repo, { recursive: true });
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(repo, '.git'), `gitdir: ${gitDir}\n`);
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'orca'),
    `#!/usr/bin/env node
const fs=require('node:fs'),a=process.argv.slice(2),mode=process.env.FAKE_MODE;
fs.appendFileSync(process.env.FAKE_CALLS,JSON.stringify(a)+'\\n');
if(a[1]==='close'&&(((mode==='restored'||mode==='lateConnect')&&a[3]==='restored')||(mode==='latePinned'&&a[3]==='late'))){console.log(JSON.stringify({ok:false,error:{code:'terminal_tab_pinned'}}));process.exit(1)}
if(a[1]==='close'&&mode==='codeFail'){console.log(JSON.stringify({ok:false,error:{code:'terminal_close_failed'}}));process.exit(2)}
if(a[1]==='list'){
 const calls=fs.readFileSync(process.env.FAKE_CALLS,'utf8').trim().split('\\n').map(JSON.parse),n=calls.filter(x=>x[1]==='list').length;
 const handles=mode==='live'?(n===1?['saved','duplicate','other']:['saved','other']):mode==='lateDuplicate'?(n===1?['saved','other']:['saved','duplicate','other']):mode==='unknown'?['saved']:mode==='unknownFresh'?(n===1?[]:['created']):(mode==='restored'||mode==='lateConnect')?['restored']:mode==='latePinned'?(n===1?[]:n===2?['created']:['created','late']):mode==='connecting'?(n===1?[]:n===2?['created']:['created','late']):mode==='codeFail'?['duplicate']:(n===1?[]:['created']);
 const incarnationId=h=>h==='saved'?'current':h==='restored'?'old':h+'-incarnation';
 const terminals=handles.map(handle=>({handle,incarnationId:incarnationId(handle),connected:(mode!=='connecting'||handle!=='created')&&(mode!=='lateConnect'||n>1),orphaned:mode.startsWith('unknown')}));
 const visualLayouts=[{root:{groups:[{tabs:handles.map(handle=>({title:handle==='other'?'心跳·other':'心跳·superagent_v2',panes:[{handle}]}))}]}}];
 console.log(JSON.stringify({result:{terminals,visualLayouts:mode.startsWith('unknown')?null:visualLayouts}}));
}else console.log(JSON.stringify({result:{terminal:{handle:'created'}}}));
`,
    { mode: 0o755 }
  );
  const env = {
    ...process.env,
    SUPERAGENT_HOME: home,
    ORCA_CLI_BIN_DIR: bin,
    FAKE_CALLS: calls,
    FAKE_MODE: mode,
  } as Record<string, string>;
  return { repo, home, calls, env };
}

const run = (f: ReturnType<typeof fixture>) =>
  Bun.spawnSync([process.execPath, modulePath, 'ensure', f.repo, '0'], {
    env: f.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
const invocations = (file: string): string[][] =>
  readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
const record = (home: string, repo: string) =>
  join(home, 'panels', `${createHash('sha256').update(repo).digest('hex')}.json`);

test('ensurePanel only detaches inside Orca and a git worktree', async () => {
  const root = tmp();
  const home = join(root, 'home');
  const env = { SUPERAGENT_HOME: home, ORCA_CLI_BIN_DIR: join(root, 'missing-bin') };
  expect(panel.ensurePanel({ cwd: root }, {})).toBe(false);
  expect(panel.ensurePanel({ cwd: root }, { ...env, ORCA_AGENT_SESSION_ID: 's' })).toBe(false);
  expect(panel.ensurePanel({ cwd: root }, { ...env, ORCA_STRUCTURED_SESSION: '1' })).toBe(false);

  const payload = { cwd: gitRepo(root) };
  expect(panel.ensurePanel(payload, {})).toBe(false);
  expect(panel.ensurePanel(payload, { ...env, ORCA_STRUCTURED_SESSION: '0' })).toBe(false);
  expect(panel.ensurePanel(payload, { ...env, ORCA_STRUCTURED_SESSION: '1' })).toBe(true);

  const log = join(home, 'logs', 'heartbeat-panel.log');
  let logged = '';
  for (let i = 0; i < 100 && !logged; i++) {
    await Bun.sleep(30);
    if (existsSync(log)) logged = readFileSync(log, 'utf8');
  }
  expect(logged).toContain('ENOENT');
});

test('首个 Neon 元帅 hook 通过真实面板模块恢复 Orca 心跳', async () => {
  const f = fixture('restored');
  mkdirSync(join(f.home, 'panels'), { recursive: true });
  const saved = record(f.home, f.repo);
  writeFileSync(saved, JSON.stringify({ handle: 'restored', incarnationId: 'previous' }));
  const env: Record<string, string> = {
    ...f.env,
    HOME: f.home,
    ORCA_STRUCTURED_SESSION: '1',
    SUPERAGENT_ROLE: 'commander',
    AI_DISPATCH_ROLE: '',
    TWIN_AGENT_REMOTE: '',
    SA_SECRET_SCAN_MODULE: '',
  };
  delete env.ORCA_AGENT_SESSION_ID;
  const hook = () =>
    Bun.spawnSync(['node', join(import.meta.dir, '../hooks/guard.cjs'), 'agy'], {
      env,
      cwd: f.repo,
      stdin: Buffer.from(
        JSON.stringify({
          conversationId: 'neon-panel',
          toolCall: { name: 'finish' },
        })
      ),
    });
  expect(hook().exitCode).toBe(0);
  for (let i = 0; i < 100 && !readFileSync(saved, 'utf8').includes('"old"'); i++)
    await Bun.sleep(30);
  expect(JSON.parse(readFileSync(saved, 'utf8')).incarnationId).toBe('old');
  expect(hook().exitCode).toBe(0);
  expect(invocations(f.calls).map(call => call[1])).toEqual(['list', 'close', 'send']);
});

test('pinned restored panel is re-armed in place', () => {
  const restored = fixture('restored');
  mkdirSync(join(restored.home, 'panels'), { recursive: true });
  writeFileSync(
    record(restored.home, restored.repo),
    JSON.stringify({ handle: 'restored', incarnationId: 'previous' })
  );
  expect(run(restored).exitCode).toBe(0);
  const calls = invocations(restored.calls);
  expect(calls.map(call => call[1])).toEqual(['list', 'close', 'send']);
  expect(calls[2]).toContain('--enter');
  expect(JSON.parse(readFileSync(record(restored.home, restored.repo), 'utf8'))).toEqual({
    handle: 'restored',
    incarnationId: 'old',
  });
});

test('pinned panel that connects late is re-armed after waiting', () => {
  const restored = fixture('lateConnect');
  expect(run(restored).exitCode).toBe(0);
  const calls = invocations(restored.calls);
  expect(calls.map(call => call[1])).toEqual(['list', 'close', 'list', 'close', 'send']);
  expect(calls.some(call => call[1] === 'create')).toBe(false);
  const saved = JSON.parse(readFileSync(record(restored.home, restored.repo), 'utf8'));
  expect(saved).toEqual({ handle: 'restored', incarnationId: 'old' });
});

test('late pinned panel replaces the created one on rescan', () => {
  const restored = fixture('latePinned');
  expect(run(restored).exitCode).toBe(0);
  const calls = invocations(restored.calls);
  expect(calls.map(call => call[1])).toEqual([
    'list',
    'create',
    'list',
    'list',
    'close',
    'send',
    'close',
  ]);
  expect(calls[5]).toContain('--enter');
  expect(calls[6]).toContain('created');
  expect(JSON.parse(readFileSync(record(restored.home, restored.repo), 'utf8'))).toEqual({
    handle: 'late',
    incarnationId: 'late-incarnation',
  });
});

test('live recorded panel closes duplicates without creating', () => {
  const current = fixture('live');
  mkdirSync(join(current.home, 'panels'), { recursive: true });
  writeFileSync(
    record(current.home, current.repo),
    JSON.stringify({ handle: 'saved', incarnationId: 'current' })
  );
  expect(run(current).exitCode).toBe(0);
  const calls = invocations(current.calls);
  expect(calls.map(call => call[1])).toEqual(['list', 'close', 'list']);
  expect(calls[1]).toContain('duplicate');
  expect(calls[1]).toContain('--tab');
});

test('live recorded panel closes a duplicate that appears on rescan', () => {
  const current = fixture('lateDuplicate');
  mkdirSync(join(current.home, 'panels'), { recursive: true });
  writeFileSync(
    record(current.home, current.repo),
    JSON.stringify({ handle: 'saved', incarnationId: 'current' })
  );
  expect(run(current).exitCode).toBe(0);
  const calls = invocations(current.calls);
  expect(calls.map(call => call[1])).toEqual(['list', 'list', 'close']);
  expect(calls.some(call => call[1] === 'create')).toBe(false);
  expect(JSON.parse(readFileSync(record(current.home, current.repo), 'utf8'))).toEqual({
    handle: 'saved',
    incarnationId: 'current',
  });
});

test('unknown topology trusts a connected recorded terminal', () => {
  const current = fixture('unknown');
  mkdirSync(join(current.home, 'panels'), { recursive: true });
  writeFileSync(
    record(current.home, current.repo),
    JSON.stringify({ handle: 'saved', incarnationId: 'current' })
  );
  expect(run(current).exitCode).toBe(0);
  expect(run(current).exitCode).toBe(0);
  expect(invocations(current.calls).some(call => call[1] === 'create')).toBe(false);
});

test('unknown topology without a record creates only once', () => {
  const current = fixture('unknownFresh');
  expect(run(current).exitCode).toBe(0);
  expect(run(current).exitCode).toBe(0);
  expect(invocations(current.calls).filter(call => call[1] === 'create')).toHaveLength(1);
});

test('rescan keeps the created panel even before it connects', () => {
  const connecting = fixture('connecting');
  expect(run(connecting).exitCode).toBe(0);
  const closes = invocations(connecting.calls).filter(call => call[1] === 'close');
  expect(closes.map(call => call[3])).toEqual(['late']);
  expect(JSON.parse(readFileSync(record(connecting.home, connecting.repo), 'utf8'))).toEqual({
    handle: 'created',
    incarnationId: 'created-incarnation',
  });
});

test('concurrent ensures create once with the right command and failures stay contained', async () => {
  const fresh = fixture();
  const children = [0, 1].map(() =>
    Bun.spawn([process.execPath, modulePath, 'ensure', fresh.repo, '0'], {
      env: fresh.env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
  );
  expect(await Promise.all(children.map(child => child.exited))).toEqual([0, 0]);
  const calls = invocations(fresh.calls),
    creates = calls.filter(call => call[1] === 'create');
  expect(creates).toHaveLength(1);
  expect(creates[0]).toContain(`path:${fresh.repo}`);
  expect(creates[0]).toContain(`心跳·superagent_v2`);
  expect(creates[0].join(' ')).toContain(`'heartbeat' '--watch' '--cwd' '${fresh.repo}'`);
  expect(creates[0].join(' ')).toContain(`bin/superagent-shim' 'heartbeat'`);
  const generated = creates[0][creates[0].indexOf('--command') + 1]!;
  expect(generated).toContain('case $? in 75) continue;; esac');
  expect(generated).toContain("echo '心跳面板暂不可用，60 秒后重试'; sleep 60");
  const fake = join(fresh.home, 'fake'),
    marker = join(fresh.home, 'restarted');
  writeFileSync(
    fake,
    `#!/bin/sh\nprintf x >> '${marker}'\n[ "$(wc -c < '${marker}')" -eq 1 ] && exit 75\nexit 0\n`,
    { mode: 0o755 }
  );
  const proof = generated
    .replace(/'[^']*superagent-shim'/, `'${fake}'`)
    .replace('sleep 60', 'break');
  const shells = ['/bin/sh', 'bash', ...(existsSync('/bin/zsh') ? ['/bin/zsh'] : [])];
  for (const shell of shells) {
    writeFileSync(marker, '');
    const args = shell === '/bin/zsh' ? [shell, '-f', '-i', '-c', proof] : [shell, '-c', proof],
      result = Bun.spawnSync(args, { stdout: 'pipe', stderr: 'pipe' });
    expect(result.exitCode).toBe(0);
    expect(readFileSync(marker, 'utf8')).toBe('xx');
    expect(result.stderr.toString()).not.toMatch(/read-only/i);
  }

  const failed = fixture('codeFail');
  expect(run(failed).exitCode).toBe(0);
  expect(readFileSync(join(failed.home, 'logs/heartbeat-panel.log'), 'utf8')).toContain(
    'terminal_close_failed'
  );
});

test('orca-board 与引擎主检出默认启用 --all，显式 --cwd 保持单仓过滤', async () => {
  const f = fixture(),
    board = join(f.home, 'orca-board'),
    alias = join(f.home, 'board-link');
  mkdirSync(board, { recursive: true });
  symlinkSync(board, alias);
  expect(
    Bun.spawnSync([process.execPath, modulePath, 'ensure', alias, '0'], {
      env: f.env,
      stdout: 'pipe',
      stderr: 'pipe',
    }).exitCode
  ).toBe(0);
  expect(
    invocations(f.calls)
      .find(call => call[1] === 'create')!
      .join(' ')
  ).toContain(`'heartbeat' '--watch' '--all'`);
  const savedHome = process.env.SUPERAGENT_HOME,
    savedCwd = process.cwd(),
    logs: string[] = [],
    origLog = console.log;
  const repoA = gitRepo(tmp()),
    repoB = gitRepo(tmp());
  writeFileSync(
    join(f.home, 'heartbeat.json'),
    JSON.stringify({
      at: new Date().toISOString(),
      reclaim_pending: 0,
      unowned: 0,
      unreadable: 0,
      marshals: [
        {
          owner: 'unknown',
          owner_key: 'unknown',
          cwd: repoA,
          repo_path: repoA,
          project: 'projA',
          running: [],
          waiting: [],
          line: '',
        },
        {
          owner: 'unknown',
          owner_key: 'unknown',
          cwd: repoB,
          repo_path: repoB,
          project: 'projB',
          running: [],
          waiting: [],
          line: '',
        },
      ],
    })
  );
  try {
    process.env.SUPERAGENT_HOME = f.home;
    console.log = (s: unknown) => logs.push(String(s));
    for (const dir of [board, dirname(repoScope(WETAMP).id)]) {
      process.chdir(dir);
      logs.length = 0;
      expect(await heartbeatCli(['heartbeat'])).toBe(0);
      expect(logs.join('\n')).toContain('projA、projB');
    }
    logs.length = 0;
    expect(await heartbeatCli(['heartbeat', '--cwd', repoA])).toBe(0);
    expect(logs.join('\n')).toContain('projA');
    expect(logs.join('\n')).not.toContain('projB');
    expect(defaultHeartbeatAllRoots(f.home, join(tmp(), 'wetamp'))).toHaveLength(2);
  } finally {
    console.log = origLog;
    process.chdir(savedCwd);
    if (savedHome === undefined) delete process.env.SUPERAGENT_HOME;
    else process.env.SUPERAGENT_HOME = savedHome;
  }
});

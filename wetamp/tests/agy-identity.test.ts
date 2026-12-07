import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { existsSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import * as coordination from '../src/coord';
import { gitRepo, tmp } from './helpers';

const req = createRequire(import.meta.url);
const live = join(import.meta.dir, '../hooks/live.cjs');
const resume = join(import.meta.dir, '../src/coord/resume.ts');

// prettier-ignore
function acp(root: string, script: string, conversation = '') {
  const server = join(root, 'agy_acp_server.par');
  writeFileSync(server, `
    const fs = require('node:fs'), path = require('node:path');
    const live = ${JSON.stringify(live)}, home = process.env.SUPERAGENT_HOME;
    const { start } = require(path.join(live, '../identity.cjs')).inspect(process.pid);
    fs.mkdirSync(path.join(home, 'live'));
    const beat = (id, cwd, age = 0) => fs.writeFileSync(path.join(home, 'live', id + '.json'),
      JSON.stringify({ client: 'agy', host: require('node:os').hostname(),
        pid: process.pid, pid_start: start, session_id: id, cwd,
        at: new Date(Date.now() - age).toISOString() }));
    const exec = (cmd, args, opts) => require('node:child_process').execFileSync(cmd, args, opts);
    beat('alpha', '/w/same', 300000);
    beat('beta', '/w/same');
    beat('gamma', '/w/different');
    ${script}
  `);
  const result = Bun.spawnSync(['node', server], {
    cwd: root,
    env: { ...process.env, HOME: root, SUPERAGENT_HOME: root, ARCHON_HOME: join(root, 'archon'),
      DATABASE_URL: '', SUPERAGENT_ROLE: '', ORCA_AGENT_SESSION_ID: '',
      ORCA_STRUCTURED_SESSION: '1', ANTIGRAVITY_CONVERSATION_ID: conversation },
  });
  expect(result.stderr.toString()).toBe('');
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout.toString());
}
// prettier-ignore
test('launcher uses the exact agy conversation across shared workspaces and heartbeat ages', () => {
  const caller = `import { caller } from ${JSON.stringify(join(import.meta.dir, '../src/coord/index.ts'))};
    try { console.log(caller(true).session_id); } catch (error) { console.log(error.message); }`;
  const probe = acp(tmp(), `
    const code = 'console.log(JSON.stringify(require(process.argv[1]).launcher(process.env.SUPERAGENT_HOME, process.env, "/w/same/sub") ?? null))';
    const results = ['alpha', 'gamma', 'missing', ''].map(id =>
      JSON.parse(exec(process.execPath, ['-e', code, live], {
        env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: id },
      })));
    results.push(...['gamma', 'missing'].map(id => exec(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(caller)}],
      { env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: id } }).toString().trim()));
    console.log(JSON.stringify(results));
  `);
  expect(probe[0]).toMatchObject({ session_id: 'alpha', cwd: '/w/same' });
  expect(probe[1]).toMatchObject({ session_id: 'gamma', cwd: '/w/different' });
  expect(probe.slice(2, 4).map((result: object) => Object.hasOwn(result, 'session_id'))).toEqual([false, false]);
  expect(probe.slice(2, 4)).toEqual([
    expect.objectContaining({ session_unknown: true }), expect.objectContaining({ session_unknown: true }),
  ]);
  expect(probe.slice(4)).toEqual(['gamma', expect.stringContaining('agy 对话身份未知')]);
});
// prettier-ignore
test('agy resume renews the persisted claim using the hook conversation', () => {
  const root = tmp(), scope = coordination.repoScope(gitRepo(root));
  const c = new coordination.Coordination({ sa: root });
  c.claim(scope, { client: 'agy', session_id: 'alpha', host: hostname(),
    pid: process.pid, pid_start: 'old-lifetime' });
  const pid = acp(root, `
    for (const id of ['missing', 'alpha', 'alpha'])
      exec(${JSON.stringify(process.execPath)}, [${JSON.stringify(resume)}, 'agy'], { input: id });
    console.log(process.pid);
  `, 'beta');
  expect(c.owner(scope)).toMatchObject({ generation: 2, owner: { session_id: 'alpha', pid } });
});
// prettier-ignore
test('shared agy Stop counts only its live registered waiters and continues once', () => {
  const home = tmp(), { waiterGate } = req('../hooks/stop-gate.cjs');
  const payload = { session_id: 'alpha', hook_event_name: 'Stop', agy_shared: true };
  const check = (continued = false, asks = false) =>
    waiterGate({ ...payload, stop_hook_active: continued }, 'agy', {
      env: { SUPERAGENT_HOME: home },
      responsibilities: () => [], runs: () => [{ run_id: 'run-a', status: 'running' }],
      asks: () => asks ? [{ id: 'ask-a', title: '确认' }] : [],
      rootPid: 10, processes: () => '10 1 agy\n11 10 superagent wait run-a',
    });
  const who = { client: 'agy', session_id: 'alpha', pid: process.pid };
  const register = coordination.withAgyWaiter;
  expect(check()?.decision).toBe('block');
  expect(check(true)?.decision).toBeUndefined();
  expect(check(true)?.systemMessage).toContain('run-a');
  register({ ...who, session_id: 'beta' }, ['run-a'], () => {
    expect(check()?.decision).toBe('block');
  }, home);
  expect(() => register(who, ['run-a'], () => {
    expect(check()).toBeNull();
    throw new Error('wait failed');
  }, home)).toThrow('wait failed');
  expect(check()?.decision).toBe('block');
  register(who, null, () => {
    expect(check(false, true)?.reason).toContain('superagent wait run-a');
  }, home);
  expect(check(false, true)?.reason).toContain('superagent inbox --wait');
  const dir = req('../hooks/identity.cjs').agyWaiterDir(home, 'alpha');
  const stale = join(dir, 'stale.json');
  writeFileSync(stale, JSON.stringify({ ...who, pid_start: 'old-lifetime', runs: ['run-a'] }));
  expect(check()?.decision).toBe('block');
  expect(existsSync(stale)).toBe(false);
});
// prettier-ignore
test('Orca context advisory recognizes both native Orca launch markers', () => {
  const { advise } = req('../hooks/context-advisory.cjs');
  const message = (env: NodeJS.ProcessEnv) => advise({}, 11, {}, false, 1, 10, env).messages[0];
  for (const env of [{ ORCA_AGENT_SESSION_ID: 'orca' }, { ORCA_STRUCTURED_SESSION: '1' }])
    expect(message(env)).toContain('superagent rollover start');
  expect(message({ ORCA_AGENT_SESSION_ID: '', ORCA_STRUCTURED_SESSION: '0' })).toContain('tasks.sh adopt');
});

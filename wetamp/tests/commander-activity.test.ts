import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { HeartbeatFrame } from '../src/board/HeartbeatView';
import { commanderActivity } from '../src/heartbeat';
import { inspectProcess } from '../src/launcher';
import { cwdFilter, panelModel, renderPanel } from '../src/panel';
import { tmp } from './helpers';

const { beat } = require('../hooks/live.cjs');
const ids = ['12345678-aaaa', '87654321-bbbb'];

function fixture() {
  const root = tmp(),
    repo = tmp(),
    cwd = join(repo, 'nested'),
    dir = join(root, 'live');
  mkdirSync(join(repo, '.git'));
  mkdirSync(cwd);
  mkdirSync(dir);
  const clientRecord = (session_id: string, client = 'agy', extra = {}) => {
    const key = createHash('sha256').update(session_id).digest('hex').slice(0, 16);
    const file = join(dir, `${client}-${key}.json`);
    // prettier-ignore
    writeFileSync(file, JSON.stringify({
      client, session_id, cwd, host: hostname(),
      pid: process.pid, pid_start: inspectProcess(process.pid).start,
      role: 'commander', at: new Date(Date.now() - 150_000).toISOString(),
      event: 'PreToolUse', ...extra,
    }));
    return file;
  };
  return {
    repo,
    clientRecord,
    activity: (now = Date.now()) => commanderActivity(root, now),
    event: (session_id: string, hook_event_name: string, tool_name?: string) => {
      // prettier-ignore
      beat('agy', {
        session_id, cwd, hook_event_name, tool_name,
        tool_input: { command: 'tool-args-fixture' }, prompt: 'user-message-fixture',
      }, () => 'commander', { SUPERAGENT_HOME: root });
    },
  };
}

test('无 run 时显示本作用域在线的 agy、Claude 和 Codex 元帅', () => {
  const f = fixture(),
    now = Date.now();
  f.clientRecord(ids[0], 'agy', { tool: 'run_command' });
  f.clientRecord(ids[0], 'claude', { event: 'PostToolUse', tool: 'Read' });
  f.clientRecord(ids[0], 'codex', { event: 'PostToolUse', tool: 'exec_command' });
  f.clientRecord('old-process', 'agy', { pid_start: 'previous-start' });
  f.clientRecord('general', 'agy', { role: 'general' });
  f.clientRecord('missing-session', 'agy', { session_id: '' });
  const activity = f.activity(),
    filter = cwdFilter(f.repo);
  const model = panelModel(undefined, undefined, now, filter, undefined, undefined, activity);
  expect(model.runs).toEqual([]);
  expect(activity.map(row => row.client).sort()).toEqual(['agy', 'claude', 'codex']);
  const text = renderPanel(undefined, undefined, now, filter, 120, false, undefined, activity);
  expect(text).toContain('最近请求工具 run_command');
  expect(text).toContain('最近工具 exec_command');
  expect(text).toContain('2m 前');
  expect(
    renderPanel(undefined, undefined, now, cwdFilter(tmp()), 120, false, undefined, activity)
  ).not.toContain('元帅活动');
  for (const width of [55, 120]) {
    const frame = renderToString(createElement(HeartbeatFrame, { model, now, width, rows: 20 }));
    expect(frame).toContain('元帅活动');
    expect(frame).toContain('agy｜12345678');
  }
});

test('同一 agy 进程和目录的对话各自保留最近工具', () => {
  const f = fixture();
  for (const id of ids) f.clientRecord(id);
  f.event(ids[0], 'PreToolUse', 'run_command');
  f.event(ids[1], 'PreToolUse', 'read_file');
  const tools = f.activity().map(row => [row.session_id, row.tool?.name]);
  expect(tools.sort()).toEqual([
    [ids[0], 'run_command'],
    [ids[1], 'read_file'],
  ]);
});

test('连续调用前事件刷新最新工具，空事件保留它并且不存参数或用户消息', () => {
  const f = fixture(),
    file = f.clientRecord(ids[0], 'agy', { tool: 'previous' });
  f.event(ids[0], 'PreToolUse', 'run_command');
  f.event(ids[0], 'PreToolUse', 'read_file');
  const tool = f.activity()[0]?.tool;
  expect(tool).toMatchObject({ name: 'read_file', requested: true, at: expect.any(String) });
  f.event(ids[0], 'PreInvocation', '');
  expect(f.activity()[0]?.tool).toEqual(tool ?? null);
  expect(readFileSync(file, 'utf8')).not.toMatch(/tool-args-fixture|user-message-fixture/);
});

test('Stop 保留最近工具并标记回合结束，下一次请求恢复进行中', () => {
  const f = fixture(),
    now = Date.now(),
    file = f.clientRecord(ids[0], 'agy', { at: new Date(now - 3_600_000).toISOString() });
  const activity = f.activity(now);
  expect(activity).toHaveLength(1);
  expect(f.activity(now + 1)).toEqual([]);
  expect(
    panelModel(undefined, undefined, now + 1, undefined, undefined, undefined, activity)
      .commanderActivity
  ).toEqual([]);
  expect(JSON.parse(readFileSync(file, 'utf8')).session_id).toBe(ids[0]);
  expect(activity[0]?.tool).toBeNull();
  f.event(ids[0], 'PostToolUse', 'read_file');
  f.event(ids[0], 'Stop');
  const text = () =>
    renderPanel(undefined, undefined, Date.now(), undefined, 120, false, undefined, f.activity());
  expect(text()).toContain('回合已结束');
  expect(text()).toContain('最近工具 read_file');
  f.event(ids[0], 'PreToolUse', 'run_command');
  expect(text()).toContain('回合进行中');
  expect(text()).toContain('最近请求工具 run_command');
});

import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitRepo, sh, tmp } from './helpers';

type Result = { hookSpecificOutput?: { permissionDecisionReason?: string } } | null;
const requireHook = createRequire(import.meta.url);
const { decide } = requireHook('../hooks/guard.cjs') as {
  decide: (payload: object, client: string, env: object) => Result;
};
const { init } = requireHook('../hooks/redline.cjs') as { init: () => Promise<unknown> };
const { sessionStateFile } = requireHook('../hooks/hook-state.cjs') as {
  sessionStateFile: (home: string, session: string) => string;
};
await init();

function fixture() {
  const home = tmp();
  const repo = gitRepo(home);
  const code = join(repo, 'tracked.ts');
  const env = { HOME: home, SUPERAGENT_HOME: home };
  writeFileSync(code, 'original\n');
  sh('git add tracked.ts && git commit -qm fixture', repo);
  const call = (command?: string, id?: string) =>
    decide(
      {
        cwd: repo,
        session_id: 'outcome',
        hook_event_name: 'PreToolUse',
        tool_use_id: id,
        tool_name: command === undefined ? 'OtherTool' : 'Bash',
        tool_input: command === undefined ? {} : { command },
      },
      'claude',
      env
    )?.hookSpecificOutput?.permissionDecisionReason;
  const state = () => JSON.parse(readFileSync(sessionStateFile(home, 'outcome'), 'utf8'));
  return { repo, code, call, state };
}

test('已超微改只放行派单、等待、交接和 Git 查看，恢复工作树后解锁', () => {
  const { repo, code, call } = fixture();
  expect(call()).toBeUndefined(); // 未分类的首次调用也建立基线。
  writeFileSync(code, 'new\n'.repeat(31));
  expect(call()).toContain('微改超限');
  expect(call('bun test')).toContain('微改超限');
  for (const command of [
    'superagent run plan.json',
    'superagent job exec --title t',
    'superagent wait r | head -1',
    'superagent inbox',
    'superagent handoff r',
    'git status',
  ])
    expect(call(command), command).toBeUndefined();
  sh('git restore tracked.ts', repo);
  expect(call()).toBeUndefined();
  writeFileSync(code, 'staged\n'.repeat(31));
  sh('git add tracked.ts && git restore --source=HEAD --worktree tracked.ts', repo);
  expect(call()).toContain('微改超限');
});

test('既有改动与快进后的未提交改动进入基线，新 staged 代码仍会被拦', () => {
  const { repo, code, call } = fixture();
  writeFileSync(code, 'existing\n'.repeat(40));
  writeFileSync(join(repo, 'already.ts'), '');
  expect(call('pwd')).toBeUndefined();
  expect(call()).toBeUndefined();
  const upstream = sh('git commit-tree HEAD^{tree} -p HEAD -m upstream', repo).trim();
  sh(`git merge --ff-only ${upstream}`, repo);
  writeFileSync(code, 'after upstream\n'.repeat(75));
  expect(call()).toBeUndefined();
  writeFileSync(join(repo, 'fresh\tname.ts'), '');
  sh('git add -N -- "fresh\tname.ts"', repo);
  expect(call()).toContain('禁止新建代码文件');
  sh('git add -- "fresh\tname.ts"', repo);
  expect(call()).toContain('禁止新建代码文件');
});

test('内联脚本计入排查，执行造成的写入在下一次调用判定', () => {
  const { repo, call, state } = fixture();
  const command = `node -e 'require("fs").writeFileSync("new.ts", "")'`;
  expect(call(command)).toBeUndefined();
  expect(state().investigate_calls).toBe(1);
  sh(command, repo);
  expect(call('pwd')).toContain('禁止新建代码文件');
});

test('混合调用越过排查预算且去重，耗尽后拒绝纯排查', () => {
  const { call, state } = fixture();
  const limit: number = requireHook('../tiers.json').policy.commander_gate.investigate_calls;
  for (let i = 0; i < limit; i++) expect(call('git status')).toBeUndefined();
  expect(call('git status && superagent land r', 'land')).toBeUndefined();
  expect(call('git status && bun test | tail -1', 'test')).toBeUndefined();
  expect(call('git status && bun test | tail -1', 'test')).toBeUndefined();
  expect(state().investigate_calls).toBe(limit + 2);
  expect(call('git status')).toContain('排查预算');
});

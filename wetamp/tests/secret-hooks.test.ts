import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmp } from './helpers';
const require = createRequire(import.meta.url);
test('Grok 凭据文件受保护，配置文件保持可用', async () => {
  await require('../hooks/redline.cjs').init();
  const home = tmp(),
    env = { HOME: home, SUPERAGENT_HOME: home, GROK_HOME: `${home}/.grok` };
  for (const name of ['Read', 'read_file', 'StrReplace', 'search_replace', 'Delete']) {
    const check = (file: string) =>
      guard.decide(
        {
          hook_event_name: 'PreToolUse',
          cwd: home,
          tool_name: name,
          tool_input: { file_path: `${home}/.grok/${file}` },
        },
        'grok',
        env
      );
    for (const file of ['auth.json', 'mcp_credentials.json'])
      expect(check(file)?.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(check('config.toml')?.hookSpecificOutput?.permissionDecision).toBeUndefined();
  }
});
const guard = require('../hooks/guard.cjs') as {
  decide: (payload: Record<string, unknown>, client: string, env: NodeJS.ProcessEnv) => any;
};
// prettier-ignore
const scanner = () => { const file = `${tmp()}/scan.cjs`; writeFileSync(file, `exports.scanText = (text, options) => { if (options?.keyValues !== false) throw new Error('keyValues enabled'); let result = text.replaceAll('synthetic-secret-value', '[REDACTED:test]'); if (options?.heuristics !== false) result = result.replaceAll('synthetic-heuristic-value', '[REDACTED:heuristic]'); return result; };`); return file; };
test('ACP 在整回合拦截最新含凭据的 USER_INPUT，空的新输入解除拦截', () => {
  const home = tmp(),
    logs = `${home}/brain/fixture/.system_generated/logs`;
  mkdirSync(logs, { recursive: true });
  const file = `${logs}/transcript_full.jsonl`;
  const input = (content: string) => ({ type: 'USER_INPUT', content });
  const save = (...events: object[]) =>
    writeFileSync(file, events.map(event => JSON.stringify(event)).join('\n'));
  const env = {
    ...process.env,
    HOME: home,
    SUPERAGENT_HOME: home,
    SA_SECRET_SCAN_MODULE: scanner(),
  };
  const call = (name: string) => {
    const payload = { transcriptPath: `${home}/conversations/fixture.db`, toolCall: { name } };
    const result = Bun.spawnSync(['node', 'hooks/guard.cjs', 'agy'], {
      stdin: Buffer.from(JSON.stringify(payload)),
      cwd: process.cwd(),
      env,
    });
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString());
  };
  expect(call('finish')).toEqual({ decision: 'allow' });
  const old = input('synthetic-secret-value');
  save(old, { type: 'TOOL_RESPONSE', content: 'x'.repeat(300_000) });
  for (const name of ['finish', 'invoke_subagent'])
    expect(call(name)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('轮换') });
  save(old, input(''));
  expect(call('finish')).toEqual({ decision: 'allow' });
});
test('shell commands are wrapped once for Claude and Codex', async () => {
  await require('../hooks/redline.cjs').init();
  const env = { ...process.env, SA_SECRET_SCAN_MODULE: scanner() };
  // prettier-ignore
  const payload = (command: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: process.cwd() });
  const claude = guard.decide(payload('echo ok'), 'claude', env);
  expect(claude.hookSpecificOutput.updatedInput.command).toStartWith(
    '. ~/.wetamp/jail/sa-redact.sh;'
  );
  const wrapped = claude.hookSpecificOutput.updatedInput.command;
  expect(
    guard.decide(payload(wrapped), 'codex', env)?.hookSpecificOutput?.updatedInput
  ).toBeUndefined();
  const codex = guard.decide(payload('echo ok'), 'codex', env);
  expect(codex.hookSpecificOutput).toMatchObject({ permissionDecision: 'allow' });
  expect(codex.hookSpecificOutput.updatedInput.command).toStartWith(
    '. ~/.wetamp/jail/sa-redact.sh;'
  );
  // A prefix that is not leading (comment, string) must not opt the command out.
  const comment = `# . ~/.wetamp/jail/sa-redact.sh;\necho ok`;
  expect(
    guard.decide(payload(comment), 'claude', env).hookSpecificOutput.updatedInput.command
  ).toStartWith('. ~/.wetamp/jail/sa-redact.sh;');
});
test('an uninstalled firewall stays inert instead of hiding output or blocking prompts', async () => {
  await require('../hooks/redline.cjs').init();
  const env = { ...process.env, HOME: tmp(), SA_SECRET_SCAN_MODULE: '' };
  // prettier-ignore
  const pre = guard.decide({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo ok' }, cwd: process.cwd() }, 'claude', env);
  expect(pre?.hookSpecificOutput?.updatedInput).toBeUndefined();
  expect(
    guard.decide({ hook_event_name: 'UserPromptSubmit', prompt: 'hello' }, 'claude', env)
  ).toBeNull();
});
test('prompt skips heuristics while tool output redacts them and managed prompts still block', () => {
  const env = { ...process.env, SUPERAGENT_ROLE: 'general', SA_SECRET_SCAN_MODULE: scanner() };
  // prettier-ignore
  const post = guard.decide({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: { data: ['synthetic-heuristic-value'] } }, 'claude', env);
  expect(post.hookSpecificOutput.updatedToolOutput).toEqual({ data: ['[REDACTED:heuristic]'] });
  expect(
    guard.decide(
      { hook_event_name: 'UserPromptSubmit', prompt: 'synthetic-heuristic-value' },
      'claude',
      env
    )
  ).toBeNull();
  const prompt = guard.decide(
    { hook_event_name: 'UserPromptSubmit', prompt: 'synthetic-secret-value' },
    'claude',
    env
  );
  expect(prompt).toMatchObject({
    decision: 'block',
    reason: '检测到凭据；请按 ai-secret-sync 录入 1Password AI-Agents 后用 $NAME 引用',
    hookSpecificOutput: { suppressOriginalPrompt: true },
  });
});

test.each([undefined, '', 'general'])('agy 防火墙按会话角色限制工具输出（%p）', role => {
  const cwd = tmp(),
    scan = scanner();
  const env: NodeJS.ProcessEnv = { ...process.env, AI_DISPATCH_ROLE: '', TWIN_AGENT_REMOTE: '' };
  if (role === undefined) delete env.SUPERAGENT_ROLE;
  else env.SUPERAGENT_ROLE = role;
  const hook = (payload: object, active = true) => {
    const result = Bun.spawnSync(['node', 'hooks/guard.cjs', 'agy'], {
      stdin: Buffer.from(JSON.stringify({ cwd, ...payload })),
      env: { ...env, HOME: cwd, SUPERAGENT_HOME: cwd, SA_SECRET_SCAN_MODULE: active ? scan : '' },
    });
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString()) as {
      decision?: string;
      reason?: string;
      overwrite?: { CommandLine: string };
    };
  };
  const prompt = (lastUserInput?: string, active = true) =>
    hook({ hookEventName: 'PreInvocation', lastUserInput }, active);
  const tool = (name: string, args: object = {}, active = true) =>
    hook({ hookEventName: 'PreToolUse', toolCall: { name, args } }, active);
  expect(prompt('synthetic-secret-value')).toMatchObject({ terminationBehavior: 'terminate' });
  for (const input of [undefined, '', 'synthetic-heuristic-value'])
    expect(prompt(input)).toEqual({});
  expect(prompt('synthetic-secret-value', false)).toEqual({});
  const allow = { decision: 'allow' };
  const wrapped = tool('run_command', { CommandLine: 'echo ok', Cwd: cwd });
  expect(wrapped).toEqual({
    decision: 'allow',
    overwrite: { CommandLine: '. ~/.wetamp/jail/sa-redact.sh; echo ok' },
  });
  expect(tool('run_command', wrapped.overwrite)).toEqual(allow);
  expect(tool('run_command', { CommandLine: 'echo ok' }, false)).toEqual(allow);
  writeFileSync(`${cwd}/plain.txt`, 'hello');
  writeFileSync(`${cwd}/fixture.txt`, 'synthetic-heuristic-value');
  for (const [name, field] of [
    ['read_file', 'Path'],
    ['view_file', 'AbsolutePath'],
  ] as const) {
    expect(tool(name, { [field]: 'plain.txt' })).toEqual(allow);
    for (const file of ['fixture.txt', '', 'missing.txt'])
      expect(tool(name, { [field]: file })).toMatchObject({ decision: 'deny' });
  }
  expect([
    tool('edit_file', { Path: `${cwd}/plain.txt` }),
    tool('edit_file', { Path: `${cwd}/fixture.txt` }),
    tool('finish'),
    hook({ hookEventName: 'PreToolUse', toolCall: { name: 'finish' } }),
  ]).toEqual([allow, allow, allow, allow]);
  expect(tool('write_file', { Path: 'new.txt', Content: '~/.netrc' })).toEqual(allow);
  for (const name of ['grep_search', 'mcp__fixture__read']) {
    const result = tool(name, name === 'grep_search' ? { SearchPath: '.', Query: 'hello' } : {});
    if (role)
      expect(result).toEqual({
        decision: 'deny',
        reason:
          '已拦截：执行工具。原因：无法预扫或遮蔽工具输出。可以：改用终端命令，输出会经过秘密遮蔽。',
      });
    else expect(result).toEqual(allow);
  }
  for (const [result, reason] of [
    [tool('write_file', { Path: '_private', Content: '' }), '（_private）'],
    [tool('edit_file', { Path: `${cwd}/work/a/_private/b/a` }), '（_private）'],
    [tool('read_file', { Path: '~/.ssh/id_ed25519' }), 'ssh 私钥'],
    [tool('run_command', { CommandLine: 'git push --force' }), 'git force push'],
    [tool('run_command'), '无法识别终端命令参数'],
  ] as const)
    expect(result).toMatchObject({ decision: 'deny', reason: expect.stringContaining(reason) });
  for (const Path of [undefined, ''])
    expect(tool('write_file', { Path, Content: '' })).toEqual(allow);
  for (const active of [false, true]) {
    for (const name of ['run_workflow', 'swarm', 'define_subagent'])
      expect(tool(name, {}, active)).toMatchObject({
        decision: 'deny',
        reason: expect.stringContaining('superagent run'),
      });
    for (const name of ['manage_subagents', 'send_message'])
      expect(tool(name, {}, active)).toMatchObject({ decision: role ? 'deny' : 'allow' });
    for (const TypeName of [undefined, '', 'custom', ' SeLf '])
      expect(tool('invoke_subagent', { TypeName }, active)).toMatchObject({ decision: 'deny' });
    expect(tool('invoke_subagent', { TypeName: 'research' }, active)).toMatchObject({
      decision: role ? 'deny' : 'allow',
    });
  }
});

test('mcp-code 凭据仅入 hook 层，agy 派生会话拒 cgm-code MCP 时提示改调 CLI', () => {
  const paths = require('../hooks/secret-paths.json') as { os: string[]; hook: string[] };
  for (const entry of ['.config/mcp-code', '.config/environment.d/mcp-code.conf']) {
    expect(paths.hook).toContain(entry);
    expect(paths.os).not.toContain(entry);
  }
  const cwd = tmp(),
    scan = scanner();
  const tool = (name: string, args: object = {}) => {
    const result = Bun.spawnSync(['node', 'hooks/guard.cjs', 'agy'], {
      stdin: Buffer.from(
        JSON.stringify({ cwd, hookEventName: 'PreToolUse', toolCall: { name, args } })
      ),
      env: {
        ...process.env,
        HOME: cwd,
        SUPERAGENT_HOME: cwd,
        SUPERAGENT_ROLE: 'general',
        AI_DISPATCH_ROLE: '',
        TWIN_AGENT_REMOTE: '',
        SA_SECRET_SCAN_MODULE: scan,
      },
    });
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout.toString()) as { decision?: string; reason?: string };
  };
  for (const call of [
    tool('read_file', { Path: '~/.config/mcp-code/credentials.env' }),
    tool('read_file', { Path: '~/.config/environment.d/mcp-code.conf' }),
    tool('run_command', { CommandLine: 'cat ~/.config/mcp-code/credentials.env' }),
    tool('run_command', { CommandLine: 'cat ~/.config/environment.d/mcp-code.conf' }),
  ])
    expect(call).toMatchObject({ decision: 'deny', reason: expect.stringContaining('凭据文件') });
  for (const [name, args] of [
    ['call_mcp_tool', { ServerName: 'cgm-code', ToolName: 'search_code' }],
    ['call_mcp_tool', { server_name: 'cgm_code', tool_name: 'query_repository' }],
    ['mcp__cgm-code__search_code', {}],
    ['mcp_cgm_code_list_repositories', {}],
  ] as const) {
    const res = tool(name, args);
    expect(res).toMatchObject({ decision: 'deny', reason: expect.stringContaining('run_command') });
    expect(res.reason).toContain('mcp-code search');
  }
  const other = tool('call_mcp_tool', { ServerName: 'github', ToolName: 'list_issues' });
  expect(other).toMatchObject({
    decision: 'deny',
    reason: expect.stringContaining('改用终端命令'),
  });
  expect(other.reason).not.toContain('mcp-code search');
});

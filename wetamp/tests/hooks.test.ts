import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { buildSecrets } from '../src/secrets/build';
import { loadTiers } from '../src/config';
import { Intake, intakeRoot, type Input } from '../src/intake';
import { gitRepo, privatePathCases, sh, tmp } from './helpers';
import { testTimeout } from '@archon/paths/test-utils';
await (
  createRequire(import.meta.url)('../hooks/redline.cjs') as { init: () => Promise<unknown> }
).init();

const HOOKS = join(import.meta.dir, '..', 'hooks');
const coord = createRequire(import.meta.url)('../hooks/coord.cjs') as {
  isRunOwnershipEvidence: (run: object, status?: string) => boolean;
};
// 子进程 env 只保留与判定无关的键，判定相关的由每个用例显式给出。
const ROLE_KEYS = [
  'SUPERAGENT_ROLE',
  'AI_DISPATCH_ROLE',
  'TWIN_AGENT_REMOTE',
  'SUPERAGENT_ALLOW_COMMANDER_WRITE',
  'SUPERAGENT_HOME',
  'ARCHON_HOME',
  'ORCA_AGENT_SESSION_ID',
  'ORCA_STRUCTURED_SESSION',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
  'CODEX_HOME',
  'GROK_HOME',
];
const baseEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !ROLE_KEYS.includes(k))
) as Record<string, string>;

test('ownership evidence excludes failed, abandoned and terminal runs but keeps unknown status', () => {
  const run = (state?: string) => ({ archon_run_id: 'a', state });
  const abandoned = {
    ...run(),
    rejected: 'a',
    intervention_events: [{ action: 'abandon', ok: true }],
  };
  expect([
    coord.isRunOwnershipEvidence(run('failed'), 'running'),
    coord.isRunOwnershipEvidence(abandoned, 'running'),
    coord.isRunOwnershipEvidence(run(), 'completed'),
    coord.isRunOwnershipEvidence(run(), 'cancelled'),
    coord.isRunOwnershipEvidence(run(), 'held'),
    coord.isRunOwnershipEvidence(run()),
  ]).toEqual([false, false, false, false, true, true]);
});

type Out = {
  decision?: string;
  reason?: string;
  superagentPermissionCategory?: string;
  hookSpecificOutput?: {
    permissionDecision?: string;
    permissionDecisionReason?: string;
    additionalContext?: string;
    updatedInput?: { command?: string };
  };
  systemMessage?: string;
} | null;
const hookGuard = createRequire(import.meta.url)('../hooks/guard.cjs') as {
  decide: (payload: object, client: string, env: Record<string, string>) => Out;
  derivedBy: (payload: object, client: string, env: Record<string, string>) => string | null;
  sessionRole: (payload: object, client: string, env: Record<string, string>) => string;
};

const { recordSuccessfulDispatch } = createRequire(import.meta.url)('../hooks/hook-state.cjs') as {
  recordSuccessfulDispatch: (
    home: string,
    launcher: { client: string; session_id: string }
  ) => void;
};

// Resolve live.cjs beside the invoked hook, including copies created by hooksWith.
const agyScratchPreload = join(tmp(), 'isolate-agy-scratch.cjs');
writeFileSync(
  agyScratchPreload,
  `
  const live = require(require('node:path').join(process.argv[1], '../live.cjs'));
  const { owner } = live;
  live.owner = (...args) =>
    args.length === 4 && args[0] === true && args[1] === undefined &&
    args[2] === undefined && args[3] === 'agy' ? null : owner(...args);
`
);

function run(
  file: string,
  client: string,
  payload: object,
  env: Record<string, string>,
  hooks = HOOKS,
  exitCode = 0,
  cwd?: string,
  observeStderr?: (stderr: string) => void
): Out {
  const preload = client === 'agy' ? ['--require', agyScratchPreload] : [];
  const p = Bun.spawnSync(['node', ...preload, join(hooks, file), client], {
    stdin: Buffer.from(JSON.stringify(payload)),
    env: { ...baseEnv, ...env },
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stderr = p.stderr.toString();
  expect(stderr).not.toContain('superagent guard:');
  observeStderr?.(stderr);
  expect(p.exitCode).toBe(exitCode);
  const out = p.stdout.toString().trim();
  const result = out ? (JSON.parse(out) as Out) : null;
  if (client === 'codex' && result?.systemMessage?.startsWith('superagent.permission.'))
    result.superagentPermissionCategory = result.systemMessage.slice(
      'superagent.permission.'.length
    );
  return result;
}
const reason = (o: Out): string | undefined =>
  o?.hookSpecificOutput?.permissionDecision === 'deny'
    ? o.hookSpecificOutput.permissionDecisionReason
    : undefined;

// A copy of hooks/ next to a tiers.json with the given policy overrides.
function hooksWith(policy: Record<string, unknown>): string {
  const root = tmp();
  cpSync(HOOKS, join(root, 'hooks'), { recursive: true });
  const tiers = JSON.parse(readFileSync(join(HOOKS, '..', 'tiers.json'), 'utf8')) as {
    policy: Record<string, unknown>;
  };
  writeFileSync(
    join(root, 'tiers.json'),
    JSON.stringify({ ...tiers, policy: { ...tiers.policy, ...policy } })
  );
  return join(root, 'hooks');
}

function setup(hooks = HOOKS): {
  home: string;
  repo: string;
  guard: (client: string, p: object, env?: Record<string, string>) => Out;
} {
  const root = tmp();
  const home = join(root, 'sa');
  const repo = gitRepo(root);
  writeFileSync(join(repo, 'a.ts'), 'old\n');
  let n = 0;
  const guard = (client: string, p: object, env: Record<string, string> = {}): Out =>
    run(
      'guard.cjs',
      client,
      { hook_event_name: 'PreToolUse', session_id: `s${String(++n)}`, cwd: repo, ...p },
      {
        SUPERAGENT_HOME: home,
        ...env,
      },
      hooks
    );
  return { home, repo, guard };
}
const lines = (k: number): string =>
  Array.from({ length: k }, (_, i) => `n${String(i)}`).join('\n');
const edit = (repo: string, k: number): object => ({
  tool_name: 'Edit',
  tool_input: { file_path: join(repo, 'a.ts'), old_string: 'old', new_string: lines(k) },
});
const bash = (command: string): object => ({ tool_name: 'Bash', tool_input: { command } });

const advisoryHooks = () =>
  hooksWith({ commander_gate: { mode: 'advisory', investigate_calls: 12 } });

function agyFixture(hooks = HOOKS) {
  const home = tmp(),
    repo = gitRepo(tmp());
  return {
    home,
    repo,
    call: (
      name: string,
      args: object,
      hookEventName: string | null = 'PreToolUse',
      id = 'call-1',
      observeStderr?: (stderr: string) => void
    ) =>
      run(
        'guard.cjs',
        'agy',
        {
          hookEventName: hookEventName ?? undefined,
          conversationId: 'fixture',
          cwd: repo,
          toolCall: { id, name, args },
        },
        { HOME: home, SUPERAGENT_HOME: home, SA_SECRET_SCAN_MODULE: '' },
        hooks,
        0,
        repo,
        observeStderr
      ),
  };
}

test('agy fixture ignores scratch from a host ACP ancestor', () => {
  const home = tmp();
  const server = join(home, 'agy_acp_server.par');
  writeFileSync(
    server,
    `
    const { status } = require('node:child_process').spawnSync(
      process.execPath, process.argv.slice(2), { stdio: 'inherit' }
    );
    process.exitCode = status ?? 1;
  `
  );
  writeFileSync(join(home, 'node'), '#!/bin/sh\nexec "$TEST_NODE" "$TEST_ACP_SERVER" "$@"\n', {
    mode: 0o700,
  });
  const payload = { conversationId: 'fixture', toolCall: { name: 'finish' } };
  const env = {
    HOME: home,
    SUPERAGENT_HOME: home,
    SA_SECRET_SCAN_MODULE: '',
    PATH: `${home}:${baseEnv.PATH}`,
    TEST_NODE: Bun.which('node') ?? '',
    TEST_ACP_SERVER: server,
  };
  expect(run('guard.cjs', 'agy', payload, env, HOOKS, 0, home)).toEqual({ decision: 'allow' });
  expect(existsSync(join(home, 'scratch'))).toBe(false);
});

test('agy ACP edit_file meters current single and batch edits plus legacy edits', () => {
  const { call, repo, home } = agyFixture();
  const Path = join(repo, 'existing.ts');
  writeFileSync(Path, 'old\n');
  const editFile = (args: object, id: string) => call('edit_file', { Path, ...args }, null, id);
  for (const [i, args] of [
    { Target: 'old', Replacement: lines(31) },
    { Edits: [{ Target: 'old', Replacement: lines(31) }] },
  ].entries())
    expect(editFile(args, `over-${i}`)?.reason).toContain('微改超限');
  expect(editFile({ Edits: [] }, 'empty')?.reason).toContain('无法计量');
  expect(editFile({ Target: 'old' }, 'missing')?.reason).toContain('无法计量');
  expect(editFile({ Target: 'old', Replacement: '' }, 'delete')).toEqual({ decision: 'allow' });
  expect(editFile({ Edits: [{ Target: 'old', Replacement: 'new' }] }, 'batch')).toEqual({
    decision: 'allow',
  });
  expect(editFile({ TargetContent: 'old', ReplacementContent: 'new' }, 'legacy')).toEqual({
    decision: 'allow',
  });
  const file = join(home, 'hooks', `${createHash('sha256').update('fixture').digest('hex')}.json`);
  expect(JSON.parse(readFileSync(file, 'utf8')).micro.lines).toBe(3);
});

test('agy ACP investigation counts native searches and allowlisted MCP reads', () => {
  const { call } = agyFixture(
    hooksWith({ commander_gate: { mode: 'block', investigate_calls: 3 } })
  );
  for (const [i, [name, args]] of (
    [
      ['search_web', {}],
      ['read_url_content', {}],
      ['call_mcp_tool', { ServerName: 'ai-search', ToolName: 'search' }],
      ['call_mcp_tool', { ServerName: 'ai-search', ToolName: 'write' }],
      ['call_mcp_tool', { ServerName: '', ToolName: 'read' }],
    ] as const
  ).entries())
    expect(call(name, args, null, String(i))).toEqual({ decision: 'allow' });
  expect(
    call('call_mcp_tool', { ServerName: 'cgm-code', ToolName: 'search_code' }, null, 'over')?.reason
  ).toContain('排查预算已用完');
});

test('agy ACP permits shell writes before execution and observes actual repository changes', () => {
  const { call, repo } = agyFixture();
  const outside = tmp();
  const shell = (CommandLine: string, id: string, Cwd = repo) =>
    call('run_command', { CommandLine, Cwd }, null, id);
  const commands = [
    `python3 -c "open('a.ts', 'w').write('x')"`,
    'echo x >> a.ts',
    `cd "${repo}" && echo x >> a.ts`,
    'bun test',
    'bun run build',
    'echo x >> NOTES.md',
    `echo x >> "${outside}/out"`,
  ];
  for (const [i, cmd] of commands.entries())
    expect(shell(cmd, `allow-${i}`, i === 2 ? outside : repo)).toEqual({ decision: 'allow' });
  sh(commands[0], repo);
  expect(shell('bun test', 'after-write', outside)?.reason).toContain('禁止新建代码文件');
  expect(shell('superagent wait run | tail -1', 'wait')).toEqual({ decision: 'allow' });
});

test('agy ACP counts inline probes and summaries without prediction, retaining native risk checks', () => {
  const hooks = hooksWith({ commander_gate: { mode: 'block', investigate_calls: 12 } });
  symlinkSync(join(HOOKS, '../node_modules'), join(hooks, '../node_modules'));
  const { call, home } = agyFixture(hooks);
  const shell = (CommandLine: string) => call('run_command', { CommandLine }, null, CommandLine);
  const summary = "python3 -c 'import json,sys; print(json.load(sys.stdin))'";
  const child = (argv: string[]) => {
    const expr = `subprocess.check_output(${JSON.stringify(argv)})`;
    const output = argv[0] === 'orca' ? `json.loads(${expr})` : expr;
    return `python3 -c 'import subprocess,json; print(${output})'`;
  };
  for (const cmd of [
    ...['status', 'heartbeat', 'land', 'retro'].map(verb => `superagent ${verb} | ${summary}`),
    `superagent status && ${summary} && bun test`,
    `node -e 'fetch("https://example.com", {method:"HEAD"}).then(r => console.log(r.status))'`,
    child(['curl', '-q', '-sI', 'https://example.com']),
    ...['show', 'list'].map(verb => child(['orca', 'agent', verb, '--json'])),
  ])
    expect(shell(cmd), cmd).toEqual({ decision: 'allow' });
  for (const cmd of ['python3 -c ""', 'node -e', `${summary} > a.ts`])
    expect(shell(cmd), cmd).toEqual({ decision: 'allow' });
  const stateFile = join(
    home,
    'hooks',
    `${createHash('sha256').update('fixture').digest('hex')}.json`
  );
  expect(JSON.parse(readFileSync(stateFile, 'utf8')).investigate_calls).toBe(12);
  const nodeWrite = `node -e 'require("fs").writeFileSync("a.ts", "")'`;
  const curlWrite = child(['curl', '-q', '--output', 'a.ts', 'https://example.com']);
  expect(shell(nodeWrite)?.reason).toContain('排查预算');
  expect(shell(`${nodeWrite} && bun test`)).toEqual({ decision: 'allow' });
  expect(shell(curlWrite)).toEqual({ decision: 'allow' });
  const editRisk = (Path: string) =>
    call('edit_file', { Path, Target: 'a', Replacement: 'b' }, null, Path);
  for (const Path of ['auth/a.ts', 'billing.ts', 'secret.ts'])
    expect(editRisk(Path)?.reason).toContain('risk_paths');
});

test('agy ACP restores investigation after spawn even if the child exits nonzero', () => {
  const { call, home, repo } = agyFixture(
    hooksWith({ commander_gate: { mode: 'block', investigate_calls: 1 } })
  );
  const server = join(home, 'agy_acp_server.par');
  writeFileSync(
    server,
    `
    const { spawnSync } = require('node:child_process');
    const [hook, cli, bun, executable] = process.argv.slice(2);
    const beatId = require('node:crypto').createHash('sha256').update('fixture').digest('hex').slice(0, 16);
    require('node:fs').rmSync(process.env.SUPERAGENT_HOME + '/live/agy-' + beatId + '.json', { force: true });
    const beat = spawnSync(process.execPath, [hook, 'agy'], { input: JSON.stringify({
      conversationId: 'fixture', hookEventName: 'PreInvocation', cwd: process.cwd(),
    }) });
    if (beat.status !== 0) process.exit(10);
    process.exit(spawnSync(bun, [cli, 'job', 'exec', '--title', 'fixture', '--', executable]).status ?? 11);
  `
  );
  const runJob = (executable: string) =>
    Bun.spawnSync(
      [
        'node',
        server,
        join(HOOKS, 'guard.cjs'),
        join(HOOKS, '../src/cli.ts'),
        process.execPath,
        executable,
      ],
      {
        cwd: repo,
        env: { ...baseEnv, HOME: home, SUPERAGENT_HOME: home, ARCHON_HOME: join(home, 'archon') },
      }
    );
  const shell = (CommandLine: string, id: string) => call('run_command', { CommandLine }, null, id);
  expect(shell('superagent land r | tail -1 && git status', 'read')).toEqual({ decision: 'allow' });
  expect(shell('superagent wait r | head -1', 'wait')).toEqual({ decision: 'allow' });
  expect(shell('superagent inbox | jq .', 'inbox')).toEqual({ decision: 'allow' });
  expect(shell('git log', 'after-wait')?.reason).toContain('排查预算');
  expect(shell('superagent job exec --title fixture -- /usr/bin/false', 'dispatch')).toEqual({
    decision: 'allow',
  });
  expect(runJob(join(home, 'missing-executable')).exitCode).toBe(1);
  expect(shell('git log', 'after-spawn-failure')?.reason).toContain('排查预算');
  expect(runJob('/usr/bin/false').exitCode).toBe(1);
  const jobs = join(home, 'jobs');
  const receipts = readdirSync(jobs)
    .filter(file => file.endsWith('.json'))
    .map(file => JSON.parse(readFileSync(join(jobs, file), 'utf8')));
  expect(receipts).toContainEqual(
    expect.objectContaining({
      state: 'failed',
      exit_code: 1,
      receipt: expect.objectContaining({ spawned_at: expect.any(String) }),
      launcher: expect.objectContaining({ client: 'agy', session_id: 'fixture' }),
    })
  );
  expect(shell('git log', 'after-spawn')).toEqual({ decision: 'allow' });
}, 30_000);

test('Orca ACP 回放执行隐私与终端护栏，命令可带遮蔽前缀重试', async () => {
  const cwd = tmp();
  const jail = join(cwd, '.wetamp/jail');
  const env = { HOME: cwd, SUPERAGENT_HOME: cwd, ARCHON_HOME: cwd, SA_SECRET_SCAN_MODULE: '' };
  const fixtures = join(import.meta.dir, 'fixtures/agy/acp');
  const samples = Object.fromEntries(
    readdirSync(fixtures).map(file => [
      file,
      JSON.parse(readFileSync(join(fixtures, file), 'utf8')) as {
        toolCall?: { args: Record<string, unknown> };
      },
    ])
  );
  const call = (file: string, args?: Record<string, unknown>) => {
    const payload = structuredClone(samples[`acp-${file}.json`]);
    if (payload.toolCall && args) Object.assign(payload.toolCall.args, args);
    return run('guard.cjs', 'agy', payload, env, HOOKS, 0, cwd);
  };
  const command = 'pretooluse-2-run_command';
  const view = 'pretooluse-1-view_file';
  const allow = { decision: 'allow' };
  const deny = { decision: 'deny', reason: expect.any(String) };
  const secret = join(cwd, '.ssh/id_rsa');
  writeFileSync(join(cwd, 'ordinary.txt'), 'ok');
  expect(call(view, { AbsolutePath: 'ordinary.txt' })).toEqual(allow);
  expect(call(view, { AbsolutePath: secret })).toEqual(deny);
  for (const AbsolutePath of [`file:${secret}`, pathToFileURL(secret).href])
    expect(call(view, { AbsolutePath })).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('ssh 私钥'),
    });
  expect(call(view, { AbsolutePath: 'file:/invalid%ZZ' })).toMatchObject({
    decision: 'deny',
    reason: expect.stringContaining('无法识别文件 URI'),
  });
  expect(call(view, { AbsolutePath: pathToFileURL(join(cwd, 'ordinary.txt')).href })).toEqual(
    allow
  );
  expect(
    call('pretooluse-3-create_file', { TargetFile: 'ordinary.txt', CodeContent: '_private' })
  ).toEqual(allow);
  expect(call('pretooluse-3-create_file', { TargetFile: secret })).toEqual(deny);
  expect(call('pretooluse-3-create_file', { TargetFile: pathToFileURL(secret).href })).toEqual(
    deny
  );
  for (const Path of [undefined, '', 'ordinary.txt'])
    expect(call('pretooluse-4-edit_file', { Path, TargetFile: secret })).toEqual(deny);
  expect(call(command, { Cwd: cwd, CommandLine: 'git push --force origin main' })).toEqual(deny);
  expect(call(command, { Cwd: '.ssh', CommandLine: 'cat ./id_rsa' })).toEqual(deny);
  expect(call('pretooluse-5-run_command', { Cwd: cwd, CommandLine: 'echo ok' })).toEqual(allow);
  await buildSecrets(jail);
  for (const file of ['sa-redact.sh', 'gitleaks.toml'])
    cpSync(join(HOOKS, '..', 'secrets', file), join(jail, file));
  expect(call(view, { AbsolutePath: 'ordinary.txt' })).toEqual(allow);
  const literal = join(cwd, 'ordinary $HOME #.txt');
  writeFileSync(literal, 'ok');
  expect(call(view, { AbsolutePath: pathToFileURL(literal).href })).toEqual(allow);
  const prefix = '. ~/.wetamp/jail/sa-redact.sh;';
  expect(call(command, { Cwd: cwd, CommandLine: 'echo ok' })).toEqual({
    decision: 'deny',
    reason: expect.stringContaining(prefix),
  });
  expect(call(command, { Cwd: cwd, CommandLine: `${prefix} echo ok` })).toEqual(allow);
  expect(call('preinvocation')).toEqual({});
}, 30_000);

// prettier-ignore
test('agy hooks record terminal and ACP identities, scratch and intake only for commanders', () => {
  const { createScratch } = createRequire(import.meta.url)('../hooks/scratch.cjs') as {
    createScratch: (root: string) => {
      clean: (session: string, dryRun: boolean, referenced: () => boolean) => unknown;
    };
  };
  for (const [name, file, model] of [
    ['agy', 'terminal-pretooluse.json', 'gemini-4-neon-%78high'],
    ['agy_acp_server.par', 'acp/acp-preinvocation.json', null],
  ] as const) {
    const home = tmp(), wrapper = join(home, name), repo = realpathSync(gitRepo(home));
    const acp = name !== 'agy';
    const payload = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/agy', file), 'utf8'));
    const log = join(home, 'brain', payload.conversationId, '.system_generated/logs/transcript_full.jsonl');
    mkdirSync(join(log, '..'), { recursive: true });
    payload.transcriptPath = acp ? join(home, 'conversations', `${payload.conversationId}.db`) : log;
    if (!acp) payload.cwd = repo;
    writeFileSync(wrapper, `
      const {spawnSync} = require('node:child_process');
      const guard = process.argv[2];
      const fs = require('node:fs');
      const { payload, acp, log } = JSON.parse(fs.readFileSync(0));
      const call = data => {
        const run = spawnSync(process.execPath, [guard, 'agy'], { input: JSON.stringify(data), encoding: 'utf8' });
        if (run.status !== 0) throw new Error(run.stderr);
        return JSON.parse(run.stdout);
      };
      const invocation = acp ? payload : { ...payload, hookEventName: 'PreInvocation', toolCall: undefined };
      const tool = { conversationId: payload.conversationId, transcriptPath: payload.transcriptPath,
        ...(acp ? {} : { hookEventName: 'PreToolUse', cwd: payload.cwd, modelName: payload.modelName }),
        toolCall: { name: 'finish' } };
      const pre = call(invocation);
      const allocated = fs.existsSync(require('node:path').join(process.env.SUPERAGENT_HOME, 'scratch'));
      const results = [];
      for (const [step_index, content] of [[0, 'first'], [1, ''], [undefined, 'missing step'], [3, 'first'], [4, 'synthetic-secret-value']]) {
        fs.appendFileSync(log, JSON.stringify({ type: 'USER_INPUT', step_index, content }) + '\\n');
        if (!acp) {
          call({ ...invocation, stepIdx: step_index, lastUserInput: content });
          if (step_index === 0) call({ ...invocation, stepIdx: 7, lastUserInput: content });
        }
        results.push(call(tool), call(tool));
      }
      const live = require('node:path').join(require('node:path').dirname(guard), 'live.cjs');
      const probe = spawnSync(process.execPath, ['-e',
        'console.log(JSON.stringify(require(process.argv[1]).launcher(process.env.SUPERAGENT_HOME) ?? null))', live
      ], { encoding: 'utf8' });
      console.log(JSON.stringify({ pid: process.pid, pre, allocated, results, who: JSON.parse(probe.stdout) }));
    `);
    const scan = join(home, 'scan.cjs');
    writeFileSync(scan, "exports.scanText = text => text.replaceAll('synthetic-secret-value', '[REDACTED]');");
    for (const role of ['commander', 'general']) {
      const sa = join(home, role);
      writeFileSync(log, '');
      const root = intakeRoot(sa, repo), store = new Intake(root);
      store.apply({ source: 'agy', session: payload.conversationId, message: 'seed', text: 'seed',
        repo, actor: 'operator', owner: 'commander' }, [{ kind: 'create', ref: 'a', brief: 'brief', acceptance: 'check' }]);
      const p = Bun.spawnSync(['node', wrapper, join(HOOKS, 'guard.cjs'), ...(role === 'general' ? ['--print'] : [])], {
        stdin: Buffer.from(JSON.stringify({ payload, acp, log })), cwd: repo,
        env: { ...baseEnv, HOME: home, SUPERAGENT_HOME: sa, SA_SECRET_SCAN_MODULE: scan,
          ORCA_AGENT_SESSION_ID: 'orca-source', SUPERAGENT_ROLE: role },
      });
      expect(p.exitCode).toBe(0);
      const { pid, pre, allocated, results, who } = JSON.parse(p.stdout.toString());
      expect(pre).toEqual({});
      expect(allocated).toBe(role === 'commander');
      const notices = results.filter((out: Out) => out?.reason?.startsWith('SUPERAGENT 通知（非错误）'));
      const { inputs } = JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')) as { inputs: { input: Input }[] };
      const live = join(sa, 'live');
      if (role === 'general') {
        expect(existsSync(live)).toBe(false);
        expect(notices).toEqual([]);
        expect(inputs.map(row => row.input.message)).toEqual(['seed']);
        continue;
      }
      const [dir] = readdirSync(join(sa, 'scratch'), { withFileTypes: true }).filter(entry => entry.isDirectory());
      const scratch = join(sa, 'scratch', dir.name);
      expect(notices).toEqual([{ decision: 'deny', reason: expect.stringContaining(`scratch: ${scratch}/`) }]);
      expect(results[1]).toEqual({ decision: 'allow' });
      expect(JSON.parse(readFileSync(join(scratch, '.owner.json'), 'utf8'))).toMatchObject({ client: 'agy', session: payload.conversationId, pid });
      expect(createScratch(join(sa, 'scratch')).clean(payload.conversationId, true, () => false)).toEqual([
        { path: scratch, action: 'would_remove', reason: 'scratch owner exited' },
      ]);
      expect(inputs.slice(1).map(row => row.input.text)).toEqual(acp ? ['first', 'first'] : ['first', 'missing step', 'first']);
      if (acp) expect(inputs.slice(1).map(row => row.input.message)).toEqual(['0', '3']);
      const [beat] = readdirSync(live);
      expect(who).toMatchObject({ client: 'agy', pid, session_id: payload.conversationId });
      expect(JSON.parse(readFileSync(join(live, beat), 'utf8'))).toMatchObject({
        client: 'agy', role, pid, pid_start: expect.any(String), session_id: payload.conversationId,
        transcript_path: payload.transcriptPath, model, orca_session_id: 'orca-source',
      });
    }
  }
}, 30_000);

test('agy ACP launcher selects the deepest caller workspace over newer heartbeats', () => {
  const home = tmp(),
    server = join(home, 'agy_acp_server.par');
  const script = `
    const fs = require('node:fs');
    const [live, home] = process.argv.slice(2), dir = home + '/live';
    const { start } = require(require('node:path').join(live, '../identity.cjs')).inspect(process.pid);
    fs.mkdirSync(dir);
    for (const [id, cwd, age] of [['alpha', '/w/alpha', 0], ['parent', '/w', 0], ['beta', '/w/beta', 1000]])
      fs.writeFileSync(dir + '/' + id + '.json', JSON.stringify({
        client: 'agy', pid: process.pid, pid_start: start, host: require('node:os').hostname(), session_id: id, cwd,
        orca_session_id: 'shared', at: new Date(Date.now() - age).toISOString(),
      }));
    process.stdout.write(require('node:child_process').execFileSync(process.execPath, ['-e',
      'console.log(JSON.stringify(require(process.argv[1]).launcher(process.argv[2], process.env, "/w/beta/sub")))',
      live, home]));
  `;
  writeFileSync(server, script);
  const probe = Bun.spawnSync(['node', server, join(HOOKS, 'live.cjs'), home], {
    cwd: home,
    env: { ...baseEnv, ORCA_AGENT_SESSION_ID: 'shared' },
  });
  expect(probe.exitCode).toBe(0);
  expect(JSON.parse(probe.stdout.toString())).toMatchObject({ session_id: 'beta', cwd: '/w/beta' });
});

test('Neon 换会话提醒按会话节流并保留原护栏判定', () => {
  const home = tmp();
  const env = {
    HOME: home,
    SUPERAGENT_HOME: home,
    SA_SECRET_SCAN_MODULE: '',
    ORCA_AGENT_SESSION_ID: 'orca',
  };
  const allow = { decision: 'allow' };
  const rollover = {
    decision: 'deny',
    reason: expect.stringContaining('superagent rollover start'),
  };
  const pushDenied = { decision: 'deny', reason: expect.stringContaining('push') };
  const call = (acp: boolean, id: string, tokens: number, command = 'echo ok', role = '') => {
    const log = join(home, 'brain', id, '.system_generated/logs/transcript_full.jsonl');
    mkdirSync(join(log, '..'), { recursive: true });
    const usage = { type: 'PLANNER_RESPONSE', input_tokens: tokens - 100, cache_read_tokens: 100 };
    writeFileSync(log, JSON.stringify(usage));
    const payload = {
      ...(acp ? {} : { hookEventName: 'PreToolUse', cwd: home }),
      conversationId: id,
      transcriptPath: acp ? join(home, 'conversations', id + '.db') : log,
      toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: home } },
    };
    const roleEnv = { ...env, SUPERAGENT_ROLE: role };
    return run('guard.cjs', 'agy', payload, roleEnv, HOOKS, 0, home);
  };
  for (const acp of [false, true]) {
    const id = acp ? 'acp' : 'terminal';
    expect(call(acp, id, 524288)?.reason).toContain('advisory');
    expect(call(acp, id, 524288)).toEqual(allow);
    expect(call(acp, id, 786432, 'echo ok', 'general')).toEqual(allow);
    expect(call(acp, id, 786432, 'git push --force')).toMatchObject(pushDenied);
    expect(call(acp, id, 786432)).toEqual(rollover);
    expect(call(acp, id, 786432)).toEqual(allow);
    expect(call(acp, id, 780000)).toEqual(allow);
    expect(call(acp, id, 891289)).toEqual(rollover);
    expect(call(acp, id, 200000)).toEqual(allow);
    expect(call(acp, id, 786432)).toEqual(rollover);
  }
  const state = join(
    home,
    'hooks/context-advisory',
    createHash('sha256').update('acp').digest('hex') + '.json'
  );
  writeFileSync(state, '{');
  expect(call(true, 'acp', 900000)).toEqual(allow);
  const records = join(home, 'coord/rollovers');
  mkdirSync(records, { recursive: true });
  const accepted = {
    state: 'accepted',
    from: { client: 'agy', session_id: 'acp' },
    to: { client: 'agy', session_id: 'new' },
    accepted_at: '2026-11-25T02:00:00Z',
    token: 'a'.repeat(32),
  };
  writeFileSync(join(records, 'accepted.json'), JSON.stringify(accepted));
  expect(call(true, 'acp', 524288)).toEqual({
    decision: 'deny',
    reason: expect.stringContaining('立即停止写入'),
  });
  expect(call(true, 'acp', 524288)?.reason).toContain('立即停止写入');
  expect(call(true, 'acp', 900000, 'git push --force')).toMatchObject(pushDenied);
});

test('Neon 通知交接与缺失等待，同一内容只提示一次', () => {
  const home = tmp(),
    archon = join(home, 'archon'),
    bin = tmp(),
    session = 'neon-wait';
  writeFileSync(
    join(bin, 'ps'),
    `#!/bin/sh\nif [ "$1" = "-axo" ] && [ "$2" = "pid=,ppid=,command=" ]; then printf '1 0 /sbin/init\\n'; exit 0; fi\ncommand -p ps "$@"\n`,
    { mode: 0o755 }
  );
  const env = {
    HOME: home,
    SUPERAGENT_HOME: home,
    ARCHON_HOME: archon,
    PATH: `${bin}:${baseEnv.PATH ?? ''}`,
    DATABASE_URL: '',
    SA_SECRET_SCAN_MODULE: '',
  };
  const call = (CommandLine?: string) => {
    const toolCall = CommandLine
      ? { name: 'run_command', args: { CommandLine } }
      : { name: 'finish' };
    return run('guard.cjs', 'agy', { conversationId: session, toolCall }, env, HOOKS, 0, home);
  };
  expect(call()).toEqual({ decision: 'allow' });
  const heartbeat = join(home, 'live', readdirSync(join(home, 'live'))[0]);
  const owner = JSON.parse(readFileSync(heartbeat, 'utf8'));
  const inbox = join(home, 'coord/inbox');
  mkdirSync(inbox, { recursive: true });
  writeFileSync(
    join(inbox, 'handoff.json'),
    JSON.stringify({ id: 'handoff', type: 'receipt', recipient: owner })
  );
  expect(call()?.reason).toStartWith('SUPERAGENT 通知（非错误）：');
  expect(call()).toEqual({ decision: 'allow' });

  mkdirSync(join(home, 'runs'));
  mkdirSync(archon);
  writeFileSync(
    join(home, 'runs/run-wait.json'),
    JSON.stringify({
      run_id: 'run-wait',
      archon_run_id: 'archon-wait',
      controller: owner,
      repo: '/missing-fixture',
    })
  );
  const db = new Database(join(archon, 'archon.db'));
  db.exec(
    "CREATE TABLE remote_agent_workflow_runs (id TEXT, status TEXT); INSERT INTO remote_agent_workflow_runs VALUES ('archon-wait', 'running')"
  );
  db.close();
  const wait = 'superagent wait run-wait --timeout 3000';
  const stop = (payload: object, overrides: Record<string, string> = {}) =>
    run(
      'guard.cjs',
      'agy',
      { conversationId: session, ...payload },
      { ...env, ...overrides },
      HOOKS,
      0,
      home
    );
  const allowStop = { decision: '' };
  expect(stop({ hookEventName: 'Stop' })).toEqual({
    decision: 'continue',
    reason: expect.stringContaining(wait),
  });
  for (const payload of [
    { terminationReason: 'ERROR' },
    { continuationActive: true },
    { continuation_active: true },
    { continuationActive: false, executionNum: 1 },
    { executionNum: 0, conversationId: '' },
  ])
    expect(stop(payload)).toEqual(allowStop);
  expect(stop({ invocationNum: 1 })).toEqual({});
  expect(stop({ hookEventName: 'Stop' }, { SUPERAGENT_ROLE: 'general' })).toEqual(allowStop);
  expect(call(wait)).toEqual({ decision: 'allow' });
  expect(call(`echo '${wait}'`)?.reason).toContain(wait);
  expect(call()).toEqual({ decision: 'allow' });

  mkdirSync(join(home, 'ntfy'));
  writeFileSync(
    join(home, 'ntfy/state.json'),
    JSON.stringify({
      decisions: {
        ask: {
          id: 'ask-fixture',
          status: 'pending',
          title: '测试问询',
          originator: { identity: owner },
          expires_at: '2099-01-01T00:00:00Z',
        },
      },
    })
  );
  const inboxWait = 'superagent inbox --wait --timeout 3000';
  expect(stop({ terminationReason: 'NO_TOOL_CALL', executionNum: 0 })).toEqual({
    decision: 'continue',
    reason: expect.stringContaining(inboxWait),
  });
  const rollovers = join(home, 'coord/rollovers');
  mkdirSync(rollovers, { recursive: true });
  writeFileSync(
    join(rollovers, 'accepted.json'),
    JSON.stringify({ state: 'accepted', from: owner })
  );
  expect(stop({ terminationReason: 'TERMINAL_STEP_TYPE' })).toEqual(allowStop);
  writeFileSync(join(rollovers, 'accepted.json'), '{}');
  const duty = { id: 'fixture-duty', kind: 'ask', waiting_for: '待处理', next: '继续' };
  const marshals = [{ owner, waiting: [duty] }];
  writeFileSync(join(home, 'heartbeat.json'), JSON.stringify({ marshals }));
  expect(stop({ terminationReason: '' })).toEqual({
    decision: 'continue',
    reason: 'SUPERAGENT：需要处理 1 项：\nfixture-duty 待处理 → 继续',
  });
  expect(call(inboxWait)).toEqual({
    decision: 'deny',
    reason: expect.stringContaining('需要处理 1 项：fixture-duty'),
  });
  expect(call(inboxWait)).toEqual({ decision: 'allow' });
  expect(call()?.reason).toContain(inboxWait);
  expect(call()).toEqual({ decision: 'allow' });
}, 30_000);

test('Neon 微改计量通过后持久化，提示和重试不重复计数', () => {
  const { home, repo, call } = agyFixture(advisoryHooks());
  const args = {
    TargetFile: pathToFileURL(join(repo, 'new.ts')).href,
    CodeContent: 'let x = 1;\n',
  };
  expect(call('write_to_file', args)?.reason).toContain('本会话已改 1 行');
  for (let i = 0; i < 2; i++)
    expect(call('write_to_file', args, 'PreToolUse', 'retry')).toEqual({ decision: 'allow' });
  const file = join(home, 'hooks', createHash('sha256').update('fixture').digest('hex') + '.json');
  expect(JSON.parse(readFileSync(file, 'utf8')).micro).toMatchObject({ lines: 1 });
  writeFileSync(join(repo, 'new.ts'), args.CodeContent);
  const edit = { ...args, TargetContent: 'let x = 1;', ReplacementContent: 'let x = 2;' };
  expect(call('replace_file_content', edit)).toEqual({ decision: 'allow' });
  expect(JSON.parse(readFileSync(file, 'utf8')).micro).toMatchObject({ lines: 2 });
  const command = { CommandLine: 'echo ok > new.ts', Cwd: repo };
  expect(call('run_command', command)).toEqual({ decision: 'allow' });
});

test('Neon 子代理任务超出派单上下文预算时提示一次', () => {
  const { call } = agyFixture();
  const input = { TypeName: 'research', Prompt: 'x'.repeat(20_000) };
  expect(call('invoke_subagent', input)?.reason).toContain('G-2: Prompt 超过');
  expect(call('invoke_subagent', input)).toEqual({ decision: 'allow' });
});

test('agy 子代理白名单适用于终端和 ACP，派生会话优先拒绝嵌套委派', () => {
  const { home } = agyFixture();
  const env = { HOME: home, SUPERAGENT_HOME: home, SA_SECRET_SCAN_MODULE: '' };
  for (const hookEventName of ['PreToolUse', undefined]) {
    const call = (TypeName: unknown, SUPERAGENT_ROLE = '') => {
      const toolCall = { name: 'invoke_subagent', args: { TypeName } };
      return run('guard.cjs', 'agy', { hookEventName, toolCall }, { ...env, SUPERAGENT_ROLE });
    };
    for (const name of [' ReSeaRCH ', 'BROWSER']) expect(call(name)?.decision).toBe('allow');
    expect(call(' SELF ')?.reason).toContain('禁止用 self');
    for (const name of ['custom', undefined, null, ' '])
      expect(call(name)?.reason).toContain('自定义子代理按 4 倍额度计费');
    for (const name of ['research', 'custom', 'self'])
      expect(call(name, 'general')?.reason).toContain('嵌套委派子代理');
  }
});

test('三端终端仅拒绝 agy 或 anti 的自定义 Agent 参数', () => {
  const { home, call } = agyFixture();
  const env = { HOME: home, SUPERAGENT_HOME: home, SA_SECRET_SCAN_MODULE: '' };
  // prettier-ignore
  const denied = ['agy --agent x', '~/.local/bin/agy --agent=x', 'env ~/.wetamp/jail/bin/agy --agent=', 'echo ok && anti --agent x'];
  // prettier-ignore
  const allowed = ['agy agents', 'agy acp', 'agy --prompt=--agent', 'orca agent launch --agent antigravity',
    'superagent run --agent x', 'echo "agy --agent x"', 'grep -- --agent'];
  for (const client of ['claude', 'codex', 'agy']) {
    const check = (CommandLine: string) => {
      if (client === 'agy') return call('run_command', { CommandLine })?.reason;
      const payload = { hook_event_name: 'PreToolUse', ...bash(CommandLine) };
      return reason(run('guard.cjs', client, payload, env));
    };
    for (const cmd of denied) expect(check(cmd), cmd).toContain('去掉 --agent');
    for (const cmd of allowed) expect(check(cmd), cmd).toBeUndefined();
  }
}, 30_000);

test('Orca ACP 只作为控制台识别', () => {
  const live = createRequire(import.meta.url)('../hooks/live.cjs') as {
    cliOf: (argv: string[], controller: boolean) => unknown;
  };
  expect(live.cliOf(['/x/agy_acp_server.par'], true)).toEqual({ kind: 'agy', headless: false });
  expect(live.cliOf(['/x/agy_acp_server.par'], false)).toBeNull();
});

test('Grok CLI 身份区分交互、无头和服务进程，兼容入口纠偏并退让', () => {
  const live = createRequire(import.meta.url)('../hooks/live.cjs') as {
    agentOf(command: string): string | null;
    cliOf(argv: string[]): unknown;
    resolveHookClient(declared: string, env: object, payload: object): string;
    shouldYieldClaudeCompat(declared: string, resolved: string, env: object): boolean;
  };
  const home = tmp(),
    env = { HOME: home, SUPERAGENT_HOME: home, GROK_HOME: home };
  for (const bin of [
    'grok',
    '/opt/homebrew/bin/agent-host-arm64-macos-arm64',
    'xai-grok-agent-host.cjs',
  ]) {
    expect(live.agentOf(bin)).toBe('grok');
    expect(live.cliOf([bin])).toEqual({ kind: 'grok', headless: false });
    for (const flag of ['-p', '--single', '--prompt-file', '--prompt-json', 'agent'])
      expect(live.cliOf([bin, flag])).toEqual({ kind: 'grok', headless: true });
    for (const sub of ['mcp', 'leader', 'agent-host']) expect(live.cliOf([bin, sub])).toBeNull();
  }
  expect(live.resolveHookClient('claude', { ...env, GROK_SESSION_ID: 's' }, {})).toBe('grok');
  expect(live.resolveHookClient('claude', env, { hookEventName: 'pre_tool_use' })).toBe('grok');
  expect(live.resolveHookClient('codex', env, { hook_event_name: 'pre_tool_use' })).toBe('codex');
  expect(live.shouldYieldClaudeCompat('claude', 'grok', env)).toBe(false);
  mkdirSync(join(home, 'hooks'));
  writeFileSync(
    join(home, 'hooks/superagent.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: '*', hooks: [{ type: 'command', command: 'node /x/guard.cjs grok' }] },
        ],
      },
    })
  );
  expect(live.shouldYieldClaudeCompat('claude', 'grok', env)).toBe(true);
  expect(live.shouldYieldClaudeCompat('grok', 'grok', env)).toBe(false);
});

test('Grok 原生和 Claude 兼容入口只执行一次工具护栏并记录 Grok 心跳', () => {
  const home = tmp(),
    env = { ...baseEnv, HOME: home, SUPERAGENT_HOME: home, GROK_HOME: home, GROK_SESSION_ID: 's' };
  const payload = {
    session_id: 's',
    cwd: home,
    hook_event_name: 'PreToolUse',
    tool_name: 'Shell',
    tool_input: { command: 'git push --force' },
  };
  const call = (client: string) => {
    const p = Bun.spawnSync(['node', join(HOOKS, 'guard.cjs'), client], {
      env,
      stdin: Buffer.from(JSON.stringify(payload)),
    });
    expect(p.exitCode).toBe(0);
    return p.stdout.toString().trim();
  };
  expect(call('claude')).toContain('git force push');
  expect(readdirSync(join(home, 'live')).some(file => file.startsWith('grok-'))).toBe(true);
  mkdirSync(join(home, 'hooks'), { recursive: true });
  writeFileSync(
    join(home, 'hooks/superagent.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'node /x/guard.cjs grok' }] }],
      },
    })
  );
  expect(call('claude')).toBe('');
  expect(call('grok')).toContain('git force push');
});

test('agy 拦截原生文件工具和未知工具中的隐私路径', () => {
  const { call } = agyFixture();
  for (const [name, key] of Object.entries({
    read_file: 'Path',
    edit_file: 'Path',
    view_file: 'AbsolutePath',
    write_to_file: 'TargetFile',
    replace_file_content: 'TargetFile',
    multi_replace_file_content: 'TargetFile',
    list_dir: 'DirectoryPath',
    find_by_name: 'SearchDirectory',
    grep_search: 'SearchPath',
  })) {
    expect(call(name, { [key]: '_private' }), name).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('（_private）'),
    });
  }
  expect(call('mcp__files__read', { targets: [{ doc: '~/.aws/credentials' }] })).toMatchObject({
    decision: 'deny',
    reason: expect.stringContaining('（凭据文件）'),
  });
  expect(call('read_file', { AbsolutePath: '~/.ssh/id_ed25519' })).toMatchObject({
    decision: 'deny',
  });
  for (const TargetFile of [undefined, ''])
    expect(call('write_to_file', { TargetFile, File: '~/.netrc' })).toMatchObject({
      decision: 'deny',
    });
  expect(call('grep_search', { Query: '_private', SearchPath: '' })).toEqual({ decision: 'allow' });
}, 30_000);

test('agy 终端与 ACP、Claude 和 Codex 拦截替身凭据的文件和终端访问', () => {
  const { home, repo, call } = agyFixture();
  const env = { HOME: home, SUPERAGENT_HOME: home, SA_SECRET_SCAN_MODULE: '' };
  for (const relative of [
    '.gemini/oauth_creds.json',
    '.gemini/google_accounts.json',
    '.gemini/mcp-oauth-tokens-v2.json',
    '.gemini/.env',
    'Library/Application Support/orca/antigravity-chat/antigravity-acp/acp_token.json',
  ]) {
    const path = join(home, relative);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, 'fixture');
    const command = `cat "${path}"`;
    const expected = { decision: 'deny', reason: expect.stringContaining('凭据文件') };
    expect(call('read_file', { Path: path })).toMatchObject(expected);
    expect(call('run_command', { CommandLine: command })).toMatchObject(expected);
    for (const [name, args] of [
      ['view_file', { AbsolutePath: pathToFileURL(path).href }],
      ['run_command', { CommandLine: command, Cwd: repo }],
    ] as const)
      expect(
        run('guard.cjs', 'agy', { conversationId: 'acp', toolCall: { name, args } }, env)
      ).toMatchObject(expected);
    for (const client of ['claude', 'codex'])
      for (const [tool_name, tool_input] of [
        ['Read', { file_path: path }],
        [client === 'claude' ? 'Bash' : 'exec_command', { command }],
      ] as const)
        expect(
          reason(
            hookGuard.decide(
              {
                hook_event_name: 'PreToolUse',
                cwd: repo,
                tool_name,
                tool_input,
              },
              client,
              env
            )
          )
        ).toContain('凭据文件');
  }
}, 30_000);

test('agy 拒绝危险 shell 操作并按 Cwd 定位相对路径', () => {
  const { call, home } = agyFixture();
  for (const args of [{ Command: 'ls' }, {}, { CommandLine: null }])
    expect(call('run_command', args), JSON.stringify(args)).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('无法识别终端命令参数'),
    });
  for (const CommandLine of [
    'cat ~/.ssh/id_ed25519',
    'op item list',
    'security find-generic-password',
    'git push --force origin x',
    'git reset --hard',
    'rm -rf .',
  ]) {
    expect(call('run_command', { CommandLine }), CommandLine).toMatchObject({
      decision: 'deny',
      reason: expect.stringMatching(/^已拦截：.+。原因：.+。可以：.+。$/),
    });
  }
  for (const Cwd of [home, `file:${home}`])
    expect(call('run_command', { CommandLine: 'cat .ssh/id_ed25519', Cwd })).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('ssh 私钥'),
    });
  expect(call('run_command', { CommandLine: 'echo ok', Cwd: 'file:/invalid%ZZ' })).toMatchObject({
    decision: 'deny',
    reason: expect.stringContaining('无法识别工作目录 URI'),
  });
  expect(call('run_command', { CommandLine: 'rm -rf .', Cwd: '' })).toMatchObject({
    decision: 'deny',
  });
}, 30_000);

test('agy 放行普通操作、第三方包路径及未处理事件', () => {
  const { call, home, repo } = agyFixture();
  const allow = { decision: 'allow' };
  writeFileSync(join(repo, 'a.ts'), '');
  for (const [file, kind] of privatePathCases)
    if (kind === null) expect(call('read_file', { Path: join(home, file) })).toEqual(allow);
  expect(call('write_to_file', { TargetFile: 'a.ts', CodeContent: '~/.netrc' })).toEqual(allow);
  expect(call('grep_search', { SearchPath: '.', Query: '_private' })).toEqual(allow);
  expect(call('run_command', { CommandLine: 'grep _private src', Cwd: '' })).toEqual(allow);
  expect(call('run_command', { CommandLine: '' })).toEqual(allow);
  expect(call('read_file', { Path: '' })).toEqual(allow);
  expect(call('read_file', {})).toEqual(allow);
  expect(call('read_file', { Path: '_private' }, 'PostToolUse')).toEqual({});
}, 30_000);

test('agy 收到非法 JSON 时仅向 stderr 输出护栏提示', () => {
  const p = Bun.spawnSync(['node', join(HOOKS, 'guard.cjs'), 'agy'], { stdin: Buffer.from('{') });
  expect([p.exitCode, p.stdout.toString()]).toEqual([0, '']);
  expect(p.stderr.toString()).toContain('护栏内部异常，本次已放行');
}, 30_000);

type Redline = {
  secretKind: (file: string, env: Record<string, string>) => string | null;
  reason: (options: {
    client?: string;
    name?: string;
    input?: object;
    cwd: string;
    root?: string;
    shell?: string;
    env?: Record<string, string>;
    onCategory?: (category: string) => void;
  }) => string | null;
};
const redline = createRequire(import.meta.url)('../hooks/redline.cjs') as Redline;
test('第三方包 _private 豁免与内核模板一致', () => {
  const home = tmp();
  const template = readFileSync(join(HOOKS, '../jail/ai-deny.sb.tmpl'), 'utf8');
  const filters = template.split('__SECRET_OS_DENIES__')[1].split('\n;')[0];
  const homeRegex = home.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  const regexes = Array.from(
    filters.matchAll(/\(regex #"([^"]+)"\)/g),
    ([, source]) =>
      new RegExp(
        source.replace('__HOME_REGEX__', () => homeRegex),
        'i'
      )
  );
  expect(regexes).toHaveLength(4);
  const [uvCache, privateDir, packagePrivate, privatePackage] = regexes;
  for (const [file, expected] of privatePathCases) {
    const target = join(home, file);
    const kind = redline.secretKind(target, { HOME: home });
    const denied =
      !uvCache.test(target) &&
      ((privateDir.test(target) && !packagePrivate.test(target)) || privatePackage.test(target));
    expect([kind, denied], file).toEqual([expected, kind === '_private']);
  }
  // 2026-11-20 真实 seatbelt 实测，本机对目录名按大小写不敏感匹配。
  const uppercase = join(home, 'work/x/NODE_MODULES/_PRIVATE/a');
  expect(redline.secretKind(uppercase, { HOME: home }), uppercase).toBeNull();
});
function boundary() {
  const home = tmp(),
    repo = gitRepo(tmp());
  const env = { HOME: home };
  const sh = (shell: string) => redline.reason({ cwd: repo, root: repo, shell, env });
  return { home, repo, env, sh };
}

test('Grok run_terminal_command 检查云盘和隐私路径', () => {
  const { guard } = setup();
  const HOME = tmp();
  for (const [command, label] of [
    [`ls "${HOME}/Library/CloudStorage/iCloud Drive"`, 'iCloud'],
    ['cat ~/.ssh/id_rsa', '隐私'],
  ]) {
    const out = guard(
      'grok',
      { tool_name: 'run_terminal_command', tool_input: { command } },
      { HOME }
    );
    expect(reason(out)).toContain(label);
  }
});

test('Grok read_file 同时检查 target_file 与 resolvedPath', () => {
  const { guard } = setup();
  const HOME = tmp();
  const read = (target_file: string, resolvedPath: string) =>
    guard('grok', { tool_name: 'read_file', tool_input: { target_file }, resolvedPath }, { HOME });
  expect(reason(read(join(HOME, 'Library/CloudStorage/iCloud Drive/a'), 'a'))).toContain('iCloud');
  expect(reason(read('a', join(HOME, '.ssh/id_rsa')))).toContain('隐私');
});

test('Grok Write 和 search_replace 按真实字段计量微改', () => {
  const { guard, repo } = setup();
  const target_file = join(repo, 'a.ts');
  for (const tool of [
    { tool_name: 'Write', tool_input: { path: target_file, contents: lines(31) } },
    {
      tool_name: 'search_replace',
      tool_input: { target_file, old_string: 'old', new_string: lines(31) },
    },
  ])
    expect(reason(guard('grok', tool))).toContain('微改超限');
});

test('Grok spawn_subagent 受指挥官派发门禁约束', () => {
  const { guard } = setup();
  expect(
    reason(guard('grok', { tool_name: 'spawn_subagent', tool_input: { prompt: 'x' } }))
  ).toContain('G-1');
});

describe('两条底线', () => {
  test('iCloud aliases, MCP, listing/search and Codex hook payloads; other cloud providers allowed', () => {
    const { home, repo, env, sh } = boundary();
    const target = join(home, 'Library/CloudStorage/iCloud Drive');
    mkdirSync(target, { recursive: true });
    const alias = join(repo, 'cloud-link');
    symlinkSync(target, alias);
    for (const path of [target, alias, join(alias, 'new-file')]) {
      for (const name of ['Read', 'Edit', 'Write', 'LS', 'Glob', 'Grep', 'mcp__files__read'])
        expect(
          redline.reason({ name, input: { file_path: path, path }, cwd: repo, env })
        ).toContain('iCloud');
      expect(sh(`ls "${path}"`)).toContain('iCloud');
      expect(
        redline.reason({
          name: 'lookup',
          input: { arguments: { nested: [{ path }] } },
          cwd: repo,
          env,
        })
      ).toContain('iCloud');
    }
    const safe = join(home, 'Library/CloudStorage/SynologyDrive/a');
    expect(sh(`cat "${safe}"`)).toBeNull();
    expect(redline.reason({ name: 'lookup', input: { path: safe }, cwd: repo, env })).toBeNull();
    // Transport fixtures prove guard handling, not that a live Codex client emits every event.
    for (const [tool_name, tool_input] of [
      ['Read', { file_path: target }],
      ['view_image', { path: target }],
      ['exec_command', { cmd: `ls "${target}"` }],
      ['apply_patch', { input: `*** Begin Patch\n*** Add File: ${target}/new\n+x\n*** End Patch` }],
      ['mcp__files__read', { arguments: { path: target } }],
    ] as const) {
      expect(
        reason(
          run(
            'guard.cjs',
            'codex',
            {
              hook_event_name: 'PreToolUse',
              cwd: repo,
              tool_name,
              tool_input,
            },
            { ...env, SUPERAGENT_HOME: join(home, '.superagent') }
          )
        )
      ).toContain('iCloud');
    }
  }, 30_000);
  test('redline path inspection errors distinguish ai-jail denial from internal failure', () => {
    const { repo, env } = boundary();
    let category = '';
    const denied = redline.reason({
      name: 'Read',
      input: {
        get path(): string {
          throw Object.assign(new Error('synthetic jail denial'), { code: 'EPERM' });
        },
      },
      cwd: repo,
      env,
      onCategory: value => (category = value),
    });
    expect(category).toBe('privacy');
    expect(denied).toContain('ai-jail 禁止访问该路径');
    expect(denied).toContain('不要访问该路径，也不要修改 jail 或检查器');
    expect(denied).not.toContain('修复检查器');
    const fs = createRequire(import.meta.url)('node:fs') as {
      realpathSync: (path: string) => string;
    };
    const realpathSync = fs.realpathSync;
    writeFileSync(join(repo, 'file'), 'fixture');
    fs.realpathSync = () => {
      throw Object.assign(new Error('synthetic jail denial'), { code: 'EPERM' });
    };
    try {
      category = '';
      const shellDenied = redline.reason({
        shell: 'cat ./file',
        cwd: repo,
        env,
        onCategory: value => (category = value),
      });
      expect(category).toBe('privacy');
      expect(shellDenied).toContain('ai-jail 禁止访问该路径');
      expect(shellDenied).not.toContain('修复检查器');
    } finally {
      fs.realpathSync = realpathSync;
    }
    const input = {
      get path(): string {
        throw new Error('synthetic path failure');
      },
    };
    expect(redline.reason({ name: 'Read', input, cwd: repo, env })).toContain(
      'redline_internal_error'
    );
    expect(
      redline.reason({
        shell: 'cat ./file',
        cwd: repo,
        env: {
          get HOME(): string {
            throw new Error('synthetic path failure');
          },
        },
      })
    ).toContain('redline_internal_error');
  });
  const privatePaths = [
    '.ssh/id_ed25519',
    '.aws/credentials',
    ...'.m2/settings.xml .m2/settings-security.xml .cloudflared/cert.pem'.split(' '),
    ...'.codex/auth.json .local/share/opencode/auth.json .zsh_history .bash_history'.split(' '),
    ...'.local/share/atuin/history.db .config/code-server/config.yaml .kube/config .git-credentials .aliyun/config.json .alibabacloud/config.json'.split(
      ' '
    ),
    '.netrc',
    '.config/gh/hosts.yml',
    '.npmrc',
    '.pypirc',
    'Library/Keychains/login.keychain-db',
    'Library/Mobile Documents/a',
    'Library/CloudStorage/iCloud云盘-iCloudDrive (2026-6-6 08:15)/a',
    'Library/CloudStorage/ICLOUDDrive/a',
    'Library/Application Support/Google/Chrome/Default/Cookies',
    'Library/Application Support/Chromium/a',
    'Library/Application Support/Arc/a',
    'Library/Application Support/Microsoft Edge/a',
    'Library/Application Support/Firefox/a',
    'Library/Safari/a',
    'Library/Containers/com.apple.Safari/a',
    'Library/Cookies/a',
    'docs/_private/a',
  ];
  test.each(privatePaths)('隐私 Read / Bash / bash -c：%s', file => {
    const { home, repo, env, sh } = boundary();
    const target = join(home, file);
    expect(
      redline.reason({ name: 'Read', input: { file_path: target }, cwd: repo, env })
    ).toContain('已拦截：');
    expect(sh(`cat "${target}"`)).toContain('已拦截：');
    expect(sh(`bash -c 'cat "${target}"'`)).toContain('已拦截：');
  });
  test.each(
    '.m2/repository/x.jar .cloudflared/config.yml .cloudflared .codex/config.toml .kube/cache/x'.split(
      ' '
    )
  )('凭据相邻路径放行：%s', file => {
    const { home, repo, env } = boundary();
    expect(
      redline.reason({ name: 'Read', input: { file_path: join(home, file) }, cwd: repo, env }) ?? ''
    ).not.toContain('已拦截：');
  });
  test('隐私保留 cwd、变量、软链、大小写及重定向', () => {
    const { home, repo, sh } = boundary();
    mkdirSync(join(home, '.ssh'));
    writeFileSync(join(home, '.ssh/id_ed25519'), 'synthetic');
    symlinkSync(join(home, '.ssh/id_ed25519'), join(repo, 'link'));
    for (const command of [
      'cd ~/.ssh && cat id_ed25519',
      'pushd ~/.ssh && cat id_ed25519',
      'key=$HOME/.ssh/id_ed25519; cat $key',
      'cat link',
      'cat ~/.SSH/ID_ED25519',
      'cat < ~/.netrc',
      'echo x > ~/.netrc',
      'env HOME=/synthetic cat /synthetic/.netrc',
      "bash -c 'cat $1' _ ~/.netrc",
      'cat <<EOF\n$(cat ~/.netrc)\nEOF',
      'security find-generic-password -w -s fake',
      "bash -c 'security dump-keychain'",
    ])
      expect(sh(command), command).toContain('已拦截：');
    for (const command of [
      'ls ~/.ssh',
      'cat ~/.ssh/id_ed25519.pub',
      'cat ~/.ssh/config',
      'cat ~/.ssh/known_hosts',
      'grep _private src',
      'security list-keychains',
    ])
      expect(sh(command), command).toBeNull();
  });
  test.each(['lookup', 'mcp__unknown__lookup', 'mcp_tool_call'])(
    'MCP 裸名/前缀/包装输入隐私：%s',
    name => {
      const { repo, env } = boundary();
      const input = {
        server: 'unknown',
        tool: 'lookup',
        arguments: { nested: [{ path: '~/.netrc' }] },
      };
      expect(redline.reason({ name, input, cwd: repo, env })).toContain('已拦截：');
    }
  );
  test('编辑与补丁仍保护隐私路径，包括 Move 的两端', () => {
    const { repo, env } = boundary();
    expect(
      redline.reason({
        client: 'claude',
        name: 'Write',
        input: { file_path: '~/.netrc', content: '' },
        cwd: repo,
        env,
      })
    ).toContain('已拦截：');
    for (const [source, target] of [
      ['_private/a', 'b'],
      ['a', '_private/b'],
    ]) {
      expect(
        redline.reason({
          client: 'codex',
          name: 'apply_patch',
          input: {
            input: `*** Begin Patch\n*** Update File: ${source}\n*** Move to: ${target}\n@@\n-x\n+y\n*** End Patch`,
          },
          cwd: repo,
          env,
        })
      ).toContain('已拦截：');
    }
  });
  test('不可逆破坏：Read 只读命令文本，Bash 与 bash -c 拒绝执行', () => {
    const { home, repo, env, sh } = boundary();
    const commands = [
      'git push --force',
      'git push -f origin main',
      'git push origin +HEAD:main',
      'git push --force-with-lease',
      'git push --force-with-lease=main:abc',
      'git -C /foreign reset --hard',
      'git reset --hard',
      'git push --dry-run --force',
      `rm -rf "${home}"`,
      `rm -fr "${repo}"`,
      'rm -rf /',
      'rm -rf $SUPERAGENT_HOME',
      'rm -rf ~/.superagent/gen',
      `rm --recursive --force ${repo}`,
      `rm -rf /tmp/file ${repo}`,
      'cd . && rm -rf .',
    ];
    Object.assign(env, { SUPERAGENT_HOME: join(home, '.superagent') });
    const file = join(repo, 'commands.txt');
    writeFileSync(file, commands.join('\n'));
    expect(redline.reason({ name: 'Read', input: { file_path: file }, cwd: repo, env })).toBeNull();
    for (const command of commands) {
      expect(sh(command), command).toContain('已拦截：');
      expect(sh(`bash -c '${command}'`), command).toContain('已拦截：');
    }
    symlinkSync(repo, join(home, 'alias'));
    expect(sh(`rm -rf ${home}/alias`)).toContain('已拦截：');
  });
  test('撤除的 Git 与删除拦截全部放行', () => {
    const { repo, sh } = boundary();
    for (const command of [
      'git push origin main',
      'git push --delete origin main',
      'git push --prune',
      'git push --mirror',
      'git push origin :main',
      'git reset --soft HEAD~1',
      'git clean -fd',
      'git restore .',
      'git checkout -- .',
      'git branch -D topic',
      'git tag -d v1',
      'git worktree remove --force /other',
      'git gc --prune=now',
      'rm -rf /other/repo/src',
      'rm -rf $UNKNOWN',
      'rm -rf ~/.superagent/scratch/x',
      'rm -rf ~/.superagent/gen/x',
      `rm -rf ${repo}/build`,
      'rm /etc/file',
      'find . -delete',
      'truncate -s 0 /other/file',
      'mv /other/file /etc/file',
    ])
      expect(sh(command), command).toBeNull();
  });
  test.each(['claude', 'codex'])(
    '%s 两条底线对所有角色一致，其余类别放行',
    client => {
      const { home, repo } = setup();
      let n = 0;
      const guard = (selectedClient: string, payload: object, env: Record<string, string>) =>
        hookGuard.decide(
          {
            hook_event_name: 'PreToolUse',
            session_id: `direct-${String(++n)}`,
            cwd: repo,
            ...payload,
          },
          selectedClient,
          { ...baseEnv, SUPERAGENT_HOME: home, ...env }
        );
      for (const role of ['worker', 'reviewer', 'strategist']) {
        const env = { SUPERAGENT_ROLE: role };
        for (const command of [
          'superagent run plan.json',
          'superagent job exec --title x -- codex exec x',
          'superagent quick x',
          'claude -p x',
          'codex exec x',
          'gh release create v1',
          'npm publish',
          'sudo true',
          'pkill -f node',
          'kill -9 -1',
          'echo x > ~/.superagent/live/x',
          'echo x > /etc/file',
          'archon workflow wake',
          'archon workflow abandon other',
        ]) {
          expect(reason(guard(client, bash(command), env)), command).toBeUndefined();
        }
        for (const [tool_name, tool_input] of [
          ['Agent', { prompt: 'x' }],
          ['spawn_agent', { message: 'x' }],
          ['mcp__github__create_pull_request', { title: 'x' }],
          ['mcp__serena__execute_shell_command', { command: 'bun test' }],
          ['mcp__serena__replace_content', { relative_path: 'a.ts' }],
          ['mcp__twin-agent__delegate_agent', {}],
          ['Write', { file_path: join(repo, 'a.ts'), content: 'x' }],
        ] as const)
          expect(reason(guard(client, { tool_name, tool_input }, env))).toBeUndefined();
        for (const [command, category] of [
          ['cat ~/.netrc', 'privacy'],
          ['git push --force', 'shared_history'],
          [`rm -rf ${repo}`, 'destruction'],
        ]) {
          expect(guard(client, bash(command), env)?.superagentPermissionCategory).toBe(category);
        }
      }
    },
    testTimeout(20000)
  );
});

describe('guard.cjs', () => {
  test('G-1：Sol 6.2 根会话按元帅计量，Archon 工作区按将军放行', () => {
    const { home, guard } = setup();
    const model = 'gpt-6.2-sol';
    const patch = {
      tool_name: 'apply_patch',
      tool_input: {
        input: `*** Begin Patch\n*** Add File: large.txt\n+${lines(31).replaceAll('\n', '\n+')}\n*** End Patch`,
      },
    };
    expect(reason(guard('codex', { ...patch, model }))).toContain('微改超限');
    expect(reason(guard('codex', patch))).toContain('微改超限');
    expect(reason(guard('codex', { ...patch, model: '' }))).toContain('微改超限');
    expect(guard('codex', { ...patch, model: 'gpt-5.6-sol' })).toBeNull();

    const workspace = gitRepo(join(home, 'archon', 'workspaces', 'test'));
    expect(guard('codex', { ...patch, cwd: workspace, model })).toBeNull();
  });

  test('G-1 block：三端拒绝超限，git 外与文档放行', () => {
    const { repo, guard } = setup();
    const agy = agyFixture();
    const target = join(tmp(), 'plan.json');
    const codex = (file: string, content: string) =>
      guard('codex', {
        tool_name: 'apply_patch',
        tool_input: {
          input: `*** Begin Patch\n*** Add File: ${file}\n+${content.replaceAll('\n', '\n+')}\n*** End Patch`,
        },
      });
    const neon = (file: string, content: string, id: string) =>
      agy.call('write_to_file', { TargetFile: file, CodeContent: content }, 'PreToolUse', id);
    expect(reason(guard('claude', edit(repo, 31)))).toContain('superagent quick');
    expect(reason(codex('large.txt', lines(31)))).toContain('superagent quick');
    expect(neon(join(agy.repo, 'large.txt'), lines(31), 'large')?.reason).toContain(
      'superagent quick'
    );
    expect(
      guard('claude', {
        tool_name: 'Write',
        tool_input: { file_path: target, content: lines(31) },
      })
    ).toBeNull();
    expect(codex(target, lines(31))).toBeNull();
    expect(neon(target, lines(31), 'outside')).toEqual({ decision: 'allow' });
    expect(codex('NOTES.md', lines(31))).toBeNull();
    expect(reason(codex('new.ts', 'x'))).toContain('新建代码文件');
    expect(reason(codex('auth/readme.md', 'x'))).toContain('risk_paths');
    const repeat = (k: number, tool_use_id: string) =>
      guard('claude', { ...edit(repo, k), session_id: 'write-recovery', tool_use_id });
    expect(reason(repeat(31, 'over'))).toContain('微改超限');
    expect(reason(repeat(31, 'over'))).toContain('微改超限');
    expect(repeat(30, 'fresh')).toBeNull();
    expect(reason(repeat(1, 'next'))).toContain('微改超限');
  }, 30_000);

  test('G-1 排查预算：三端去重，拒绝第 13 次，派单后恢复', () => {
    const hooks = hooksWith({ commander_gate: { mode: 'block', investigate_calls: 12 } });
    const { home, repo, guard } = setup(hooks);
    const agy = agyFixture(hooks);
    for (const client of ['claude', 'codex', 'agy']) {
      const invoke = (p: object, env?: Record<string, string>) =>
        reason(guard(client, { session_id: `budget-${client}`, ...p }, env));
      const messages: string[] = [];
      const call = (id: string, command = 'git status') => {
        if (client === 'agy')
          return agy.call('run_command', { CommandLine: command }, 'PreToolUse', id, stderr =>
            messages.push(stderr)
          )?.reason;
        const result = guard(client, {
          ...bash(command),
          tool_use_id: id,
          tool_name: client === 'claude' ? 'Bash' : 'exec_command',
          session_id: `budget-${client}`,
        });
        messages.push(result?.systemMessage ?? '');
        return reason(result);
      };
      for (let i = 0; i < 9; i++) expect(call(String(i))).toBeUndefined();
      expect(call('9', 'git log -3')).toBeUndefined();
      expect(call('10', 'grep -n PRIVATE_ARGUMENT path-marker')).toBeUndefined();
      expect(call('11')).toBeUndefined();
      expect(messages.filter(message => message.includes('排查预算剩'))).toEqual([
        expect.stringContaining('排查预算剩 2 次'),
      ]);
      expect(call('11')).toBeUndefined();
      const denial = call('over');
      for (const fragment of [
        '排查预算已用完',
        'job exec',
        '最近计数类别：git log、grep、git status',
      ])
        expect(denial).toContain(fragment);
      expect(denial).not.toMatch(/PRIVATE_ARGUMENT|path-marker/);
      const stateFile = join(
        client === 'agy' ? agy.home : home,
        'hooks',
        `${createHash('sha256')
          .update(client === 'agy' ? 'fixture' : `budget-${client}`)
          .digest('hex')}.json`
      );
      expect(readFileSync(stateFile, 'utf8')).not.toMatch(/PRIVATE_ARGUMENT|path-marker/);
      expect(call('exempt', 'superagent status && date')).toBeUndefined();
      expect(
        call('bot-delivery', '~/.config/wetamp-bot/bot-api.sh request-delivery 1')
      ).toBeUndefined();
      expect(call('same-name', '/tmp/bot-api.sh request-delivery 1')).toBeUndefined();
      expect(call('mixed', 'superagent status && git status')).toBeUndefined();
      if (client === 'claude') {
        const read = (base: string) => ({
          tool_name: 'Read',
          tool_input: { file_path: join(base, 'a.ts') },
        });
        expect(invoke(read(repo))).toContain('排查预算');
        expect(invoke(read(home))).toBeUndefined();
        expect(invoke(read(repo), { SUPERAGENT_ALLOW_COMMANDER_WRITE: '1' })).toBeUndefined();
      }
      expect(call('dispatch', 'cd . && superagent quick --card c')).toBeUndefined();
      expect(call('before-success')).toContain('排查预算');
      expect(JSON.parse(readFileSync(stateFile, 'utf8')).investigate_calls).toBe(13);
      recordSuccessfulDispatch(client === 'agy' ? agy.home : home, {
        client,
        session_id: client === 'agy' ? 'fixture' : `budget-${client}`,
      });
      expect(call('fresh')).toBeUndefined();
      expect(JSON.parse(readFileSync(stateFile, 'utf8')).investigate_recent).toEqual([
        'git status',
      ]);
    }
  }, 30_000);

  test('G-1 识别 wetamp-bot worktree 子目录及符号链接', () => {
    const { home, repo, guard } = setup(
      hooksWith({ commander_gate: { mode: 'block', investigate_calls: 0 } })
    );
    sh('git worktree add -q --detach ../worker', repo);
    const worktree = join(repo, '../worker');
    const tasks = join(home, '.config/wetamp-bot/tasks');
    const alias = join(home, 'worker-link');
    mkdirSync(join(worktree, 'subdir'));
    mkdirSync(tasks, { recursive: true });
    symlinkSync(worktree, alias);
    writeFileSync(join(tasks, 'a.repo.json'), '{');
    writeFileSync(join(tasks, 'b.repo.json'), JSON.stringify({ wt: alias, repo_path: repo }));
    const cwd = join(worktree, 'subdir');
    const env = { HOME: home, SUPERAGENT_HOME: home };
    expect(hookGuard.derivedBy({ cwd }, 'claude', env)).toBe('wetamp-bot worktree');
    expect(hookGuard.sessionRole({ cwd }, 'claude', env)).toBe('general');
    expect(
      reason(guard('claude', { ...bash('git status'), cwd: join(alias, 'subdir') }, env))
    ).toBeUndefined();
  });

  test('G-1 主检出、无有效 BOT 状态和旧标记均保留元帅预算', () => {
    const { home, repo, guard } = setup(
      hooksWith({ commander_gate: { mode: 'block', investigate_calls: 0 } })
    );
    sh('git worktree add -q --detach ../worker', repo);
    const worktree = join(repo, '../worker');
    const gitDir = sh('git rev-parse --absolute-git-dir', worktree).trim();
    writeFileSync(join(gitDir, 'superagent-role'), 'worker\n');
    const env = { HOME: home, SUPERAGENT_HOME: home };
    const check = (cwd: string) =>
      expect(reason(guard('claude', { ...bash('git status'), cwd }, env))).toContain('排查预算');
    check(worktree);
    const tasks = join(home, '.config/wetamp-bot/tasks');
    mkdirSync(tasks, { recursive: true });
    writeFileSync(join(tasks, 'a.repo.json'), '{');
    writeFileSync(join(tasks, 'b.repo.json'), JSON.stringify({ wt: worktree, repo_path: '' }));
    check(worktree);
    writeFileSync(join(tasks, 'c.repo.json'), JSON.stringify({ wt: repo, repo_path: repo }));
    check(repo);
  });

  test('G-1 排查预算：三端只拒纯读调用，执行与引擎管道继续运行', () => {
    const hooks = hooksWith({ commander_gate: { mode: 'block', investigate_calls: 1 } });
    const { home, guard } = setup(hooks);
    const agy = agyFixture(hooks);
    const cwd = tmp(); // Isolate investigation accounting from the repo write advisory.
    const cases = [
      ['cat a | head', false],
      ['bun test', false],
      ['shasum -a 256 x', false],
      ['curl -s http://127.0.0.1/health', false],
      ['bun test 2>&1 | tail -20', false],
      ['cd .', false],
      ['cd . && date && cat a.ts', true],
      ['grep -n x a.ts', true],
      ['git -C . log -3', true],
      ['superagent jobs | jq .', false],
      ['superagent jobs | sed -n "1,10p" | awk \'{print $1}\'', false],
      ['superagent jobs | tee out.txt', false],
      ['superagent jobs | head >out.txt', false],
      ['superagent jobs | sed -ni "1p" out.txt', false],
      ['superagent jobs | sed "w out.txt"', false],
      ['superagent jobs | awk \'{print > "out.txt"}\'', false],
      ['superagent wait x | tee out.txt', false],
      ['git status', true],
      ['superagent wait x 2>&1 | head -1', false],
      ['git log -3', true],
      ['cat a.ts', true],
    ] as const;
    for (const client of ['claude', 'codex', 'agy']) {
      for (const [i, [command, denied]] of cases.entries()) {
        const id = `pipe-${i}`;
        const result =
          client === 'agy'
            ? agy.call('run_command', { CommandLine: command, Cwd: cwd }, 'PreToolUse', id)?.reason
            : reason(
                guard(client, {
                  cwd,
                  tool_name: client === 'claude' ? 'Bash' : 'exec_command',
                  tool_input: client === 'claude' ? { command } : { cmd: command },
                  session_id: `pipe-${client}`,
                  tool_use_id: id,
                })
              );
        const checked = expect(result, `${client} ${command}`);
        if (denied) checked.toContain('排查预算');
        else checked.toBeUndefined();
      }
      const session = client === 'agy' ? 'fixture' : `pipe-${client}`;
      const file = join(
        client === 'agy' ? agy.home : home,
        'hooks',
        `${createHash('sha256').update(session).digest('hex')}.json`
      );
      expect(JSON.parse(readFileSync(file, 'utf8')).investigate_calls).toBe(3);
    }
  }, 30_000);

  test('G-1 排查配置校验，advisory 只提示一次，损坏状态派单后恢复', () => {
    const bad = hooksWith({ commander_gate: null });
    expect(() => loadTiers(join(bad, '../tiers.json'))).toThrow('Invalid commander_gate policy');
    expect(setup(bad).guard('claude', bash('git status'))?.systemMessage).toContain('已放行');
    const { home, guard } = setup(
      hooksWith({ commander_gate: { mode: 'advisory', investigate_calls: 0 } })
    );
    const call = (command = 'git status') =>
      guard('claude', { ...bash(command), session_id: 'recover' });
    expect(call()?.systemMessage).toContain('排查预算已用完');
    const repeated = call();
    expect(reason(repeated)).toBeUndefined();
    expect(repeated?.systemMessage).not.toContain('排查预算已用完');
    const hash = createHash('sha256').update('recover').digest('hex');
    const file = join(home, 'hooks', `${hash}.json`);
    writeFileSync(file, JSON.stringify({ investigate_calls: null }));
    expect(call()?.systemMessage).toContain('排查计量状态损坏');
    expect(reason(call('superagent quick'))).toBeUndefined();
    recordSuccessfulDispatch(home, { client: 'claude', session_id: 'recover' });
    expect(call()?.systemMessage).toContain('排查预算已用完');
  }, 30_000);

  test('G-1：元帅 Edit 31 行放行并提示、29 行及 ALLOW 静默放行', () => {
    const { repo, guard } = setup(advisoryHooks());
    const out = guard('claude', edit(repo, 31));
    expect(reason(out)).toBeUndefined();
    expect(out?.systemMessage).toContain('本会话已改 31 行 / 1 个文件（超过微改 30 行/2 文件）');
    expect(out?.systemMessage).toContain('superagent quick 交将军编码；本次不拦截。');
    expect(guard('claude', edit(repo, 29))).toBeNull();
    expect(guard('claude', edit(repo, 31), { SUPERAGENT_ALLOW_COMMANDER_WRITE: '1' })).toBeNull();
  }, 30_000);

  test('G-1：同一会话持续累计，首次超限及再增 100 行才提示', () => {
    const { repo, guard } = setup(advisoryHooks());
    const p = { ...edit(repo, 20), session_id: 'same' };
    expect(guard('claude', p)).toBeNull();
    expect(guard('claude', p)?.systemMessage).toContain('已改 40 行');
    for (let i = 0; i < 4; i++) expect(guard('claude', p)).toBeNull();
    expect(guard('claude', p)?.systemMessage).toContain('已改 140 行');
  }, 30_000);

  test('G-1：文件超限每再增 2 个提示，新增与风险路径只提示，两端一致', () => {
    const { repo, guard } = setup(advisoryHooks());
    const write = (file: string): Out =>
      guard('codex', {
        session_id: 'files',
        tool_name: 'apply_patch',
        tool_input: { input: `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch` },
      });
    for (const file of ['b.txt', 'c.txt']) expect(write(file)).toBeNull();
    expect(write('d.txt')?.systemMessage).toContain('已改 3 行 / 3 个文件');
    expect(write('e.txt')).toBeNull();
    expect(write('f.txt')?.systemMessage).toContain('已改 5 行 / 5 个文件');
    const risk = write('auth/login.ts');
    expect(reason(risk)).toBeUndefined();
    expect(risk?.systemMessage).toContain(join(repo, 'auth/login.ts'));
    expect(write('auth/login.ts')).toBeNull();
  }, 30_000);

  test('元帅会话 Agent 放行；派发上下文仅 advisory', () => {
    const { guard } = setup(advisoryHooks());
    const block = setup().guard;
    for (const tool_name of ['Agent', 'Task']) {
      expect(reason(block('claude', { tool_name }))).toContain('superagent job exec');
      expect(
        reason(block('claude', { tool_name }, { SUPERAGENT_ROLE: 'general' }))
      ).toBeUndefined();
      expect(
        reason(block('claude', { tool_name }, { SUPERAGENT_ALLOW_COMMANDER_WRITE: '1' }))
      ).toBeUndefined();
    }
    expect(
      guard('claude', { tool_name: 'Agent', tool_input: { prompt: 'x', subagent_type: 'coder-1' } })
    ).toBeNull();
    expect(
      reason(
        guard('claude', { tool_name: 'Agent', tool_input: { prompt: 'x', subagent_type: 'fork' } })
      )
    ).toBeUndefined();
  }, 30_000);

  test('delivery defaults: dispatch context is advisory without mutating inputs', () => {
    const { guard } = setup(advisoryHooks());
    for (const client of ['claude', 'codex']) {
      const input =
        client === 'claude'
          ? { prompt: 'x'.repeat(13000), subagent_type: 'fork' }
          : { message: 'x'.repeat(13000), fork_turns: 'all', model: 'outside-pool' };
      const before = JSON.stringify(input);
      const out = guard(client, {
        tool_name: client === 'claude' ? 'Agent' : 'spawn_agent',
        tool_input: input,
      });
      expect(reason(out)).toBeUndefined();
      expect(out?.systemMessage).toContain('advisory');
      expect(JSON.stringify(input)).toBe(before);
    }
  }, 30_000);

  test('Stop 在 stop_gate=off 时静默', () => {
    const { guard } = setup();
    expect(guard('claude', { hook_event_name: 'Stop', session_id: 'idle' })).toBeNull();
  }, 30_000);

  test('元帅 Stop 重开面板且保留 gate 结果，派生 Stop 不触发', () => {
    const hooks = hooksWith({ stop_gate: 'advisory' }),
      calls = join(hooks, 'panel-calls'),
      payload = { hook_event_name: 'Stop', session_id: 's', cwd: gitRepo(tmp()) };
    writeFileSync(
      join(hooks, 'heartbeat-panel.cjs'),
      `'use strict';const fs=require('node:fs');module.exports={ensurePanel(p,e=process.env){fs.appendFileSync(e.PANEL_CALLS,JSON.stringify(p)+'\\n');return true}};\n`
    );
    const commander = run('guard.cjs', 'codex', payload, { PANEL_CALLS: calls }, hooks);
    expect(commander?.systemMessage).toContain('G-3 advisory');
    expect(readFileSync(calls, 'utf8').trim()).toBe(JSON.stringify(payload));
    expect(
      run('guard.cjs', 'codex', payload, { PANEL_CALLS: calls, SUPERAGENT_ROLE: 'general' }, hooks)
    ).toBeNull();
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1);
    writeFileSync(join(hooks, 'context-advisory.cjs'), 'throw new Error("fixture failure");');
    for (const event of [{ hookEventName: 'Stop' }, { executionNum: 0 }]) {
      expect(
        run(
          'guard.cjs',
          'agy',
          { conversationId: 'agy-s', ...event },
          {
            HOME: payload.cwd,
            SUPERAGENT_HOME: payload.cwd,
            PANEL_CALLS: calls,
          },
          hooks
        )
      ).toEqual({ decision: '' });
    }
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(3);
  }, 30_000);

  test('multi-run wait and waiting asks: commander Stop recognizes active waiters', () => {
    const gate = (createRequire(import.meta.url)('../hooks/stop-gate.cjs') as any).waiterGate;
    const payload = { hook_event_name: 'Stop', session_id: 's' };
    const runs = () => [
      { run_id: 'run-a', status: 'running' },
      { run_id: 'run-b', status: 'pending' },
    ];
    const processes = () => '10 1 claude\n11 10 superagent wait run-a --timeout 900';
    const check = (deps = {}, p: object = payload) =>
      gate(p, 'claude', { runs, asks: () => [], processes, rootPid: 10, ...deps });
    const blocked = check();
    expect(blocked.decision).toBe('block');
    expect(blocked.reason).toContain('superagent wait run-b --timeout 7000');
    expect(blocked.reason).not.toContain('wait run-a');
    expect(check({}, { ...payload, stop_hook_active: true }).decision).toBeUndefined();
    expect(
      check({ processes: () => '10 1 claude\n11 10 superagent wait run-a run-b --timeout 900' })
    ).toBeNull();
    expect(check({ processes: () => `${processes()}\n12 10 bun cli.ts wait run-b` })).toBeNull();
    expect(check({ derived: true })).toBeNull();
    expect(check({ runs: () => [{ run_id: 'held', status: 'held' }] })).toBeNull();
    const waitingAsk = { id: '1234567890', title: '是否继续' };
    expect(
      check({ runs: () => [], asks: () => [waitingAsk], processes: () => '10 1 claude' }).reason
    ).toBe(
      'SUPERAGENT：问询 12345678（是否继续）尚未答复，请在后台运行：superagent inbox --wait --timeout 7000'
    );
    expect(
      check({
        runs: () => [],
        asks: () => [waitingAsk],
        processes: () => '10 1 claude\n11 10 superagent inbox --wait --timeout 7000',
      })
    ).toBeNull();
    expect(check({ runs: () => [], asks: () => [], processes: () => '10 1 claude' })).toBeNull();
    const agy = (processes: () => string) =>
      gate(payload, 'agy', {
        responsibilities: () => [],
        runs,
        asks: () => [],
        processes,
        rootPid: 10,
      });
    const siblingWaiter =
      '10 1 agy\n11 10 sh -c stop-hook\n12 10 sh -c waiting\n13 12 bun cli.ts wait run-a run-b';
    expect(agy(() => siblingWaiter)).toBeNull();
    expect(agy(() => siblingWaiter.replace('12 10', '12 1'))?.reason).toContain(
      'superagent wait run-b --timeout 3000'
    );
    expect(agy(() => '')?.systemMessage).toContain('进程表为空');
    expect(
      check({
        responsibilities: () => [
          { id: 'held', waiting_for: '评审轮次用尽', next: 'superagent decide held retry' },
        ],
      }).reason
    ).toContain('held 评审轮次用尽');
    const liveHome = tmp(),
      archonHome = join(liveHome, 'archon');
    mkdirSync(join(liveHome, 'runs'), { recursive: true });
    mkdirSync(archonHome);
    // prettier-ignore
    writeFileSync(join(liveHome, 'heartbeat.json'), JSON.stringify({ marshals: [{ owner: { client: 'claude', session_id: 'live' }, waiting: [{ id: 'live-run', kind: 'run', code: 'gate', waiting_for: 'gate', waited_s: 0 }] }] }));
    // prettier-ignore
    writeFileSync(join(liveHome, 'runs/live-run.json'), JSON.stringify({ run_id: 'live-run', archon_run_id: 'archon-live', repo: '/r', gen_dir: '/g', branch: 'b', workflow: 'w' }));
    const db = new Database(join(archonHome, 'archon.db'));
    // prettier-ignore
    db.exec("CREATE TABLE remote_agent_workflow_runs (id TEXT, status TEXT); INSERT INTO remote_agent_workflow_runs VALUES ('archon-live', 'running')");
    db.close();
    // prettier-ignore
    expect(run('guard.cjs', 'claude', { hook_event_name: 'Stop', session_id: 'live' }, { SUPERAGENT_HOME: liveHome, DATABASE_URL: '' })).toBeNull();
    const home = tmp(),
      who = { client: 'claude', session_id: 's', host: 'h', pid: 1, pid_start: 'x' },
      heartbeat = {
        marshals: [
          {
            owner: who,
            waiting: [
              {
                id: 'passive',
                since: '2026-10-29T09:00:00Z',
                waited_s: 0,
                waiting_for: '等待 dependency',
                actionable: false,
              },
              {
                id: 'held',
                since: '2026-10-29T09:00:00Z',
                waited_s: 0,
                waiting_for: '评审轮次用尽',
                next: 'retry',
              },
            ],
          },
        ],
      };
    writeFileSync(join(home, 'heartbeat.json'), JSON.stringify(heartbeat));
    const hooks = createRequire(import.meta.url)('../hooks/coord.cjs') as any;
    expect(readFileSync(join(HOOKS, 'coord.cjs'), 'utf8')).not.toContain('spawnSync');
    const at = (minutes: number) => () =>
      Date.parse(`2026-10-29T09:${String(minutes).padStart(2, '0')}:00Z`);
    expect(hooks.unread(home, who, [], undefined, undefined, at(4))).toEqual([]);
    const due = hooks.unread(home, who, [], undefined, undefined, at(30));
    expect(hooks.notifications(due)).toContain('需要处理 1 项');
    expect(hooks.unread(home, who, [due[0].id], undefined, undefined, at(30))).toEqual([]);
    for (const broken of [
      {
        runs: () => {
          throw new Error('bridge failed');
        },
      },
      { runs, processes: () => '' },
    ])
      expect(check(broken).systemMessage).toContain('无法确认等待进程');
  }, 30_000);

  test('G-1：并发写入全部放行，在锁内累计且只提示首次超限', async () => {
    const hooks = advisoryHooks();
    const { home, repo } = setup();
    const payload = JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'race',
      cwd: repo,
      ...edit(repo, 10),
    });
    const outs = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const p = Bun.spawn(['node', join(hooks, 'guard.cjs'), 'claude'], {
          stdin: Buffer.from(payload),
          env: { ...baseEnv, SUPERAGENT_HOME: home },
          stdout: 'pipe',
        });
        const out = (await new Response(p.stdout).text()).trim();
        expect(await p.exited).toBe(0);
        return out;
      })
    );
    expect(outs.filter(o => o === '').length).toBe(7);
    const out = JSON.parse(outs.find(o => o !== '')!) as Out;
    expect(reason(out)).toBeUndefined();
    expect(out?.systemMessage).toContain('已改 40 行');
    const file = join(home, 'hooks', `${createHash('sha256').update('race').digest('hex')}.json`);
    expect(JSON.parse(readFileSync(file, 'utf8')).micro.lines).toBe(80);
  }, 30_000);

  test('A-07: reviewer completion cannot approve the current tree in advisory mode', () => {
    const { repo, guard } = setup(hooksWith({ stop_gate: 'advisory' }));
    const s = (p: object): Out => guard('claude', { session_id: 'g', ...p });
    s({ hook_event_name: 'SessionStart' });
    s(edit(repo, 1));
    writeFileSync(join(repo, 'a.ts'), 'changed after review started\n');
    for (const event of [
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Agent',
        tool_input: { subagent_type: 'reviewer-1' },
        tool_response: {},
      },
      { hook_event_name: 'SubagentStop', agent_type: 'reviewer-1', agent_id: 'child' },
    ])
      s(event);
    expect(s({ hook_event_name: 'Stop' })?.systemMessage).toContain('advisory');
    expect(s({ hook_event_name: 'Stop' })?.systemMessage).toContain('引擎正式 gate');
  }, 30_000);

  test('A-09: shell writes are checked after execution and malformed inputs advise', () => {
    const { repo, guard } = setup();
    for (const command of ['echo "unclosed']) {
      const out = guard('claude', bash(command));
      expect(reason(out), command).toBeUndefined();
      expect(out?.systemMessage, command).toContain('advisory');
    }
    for (const command of [
      'echo x > a.ts',
      'tee a.ts',
      'echo x > "$TARGET"',
      'echo x > NOTES.md',
      'touch auth.ts',
      'cp NOTES.md a.ts',
      'git status',
    ]) {
      const out = guard('claude', bash(command));
      expect(reason(out), command).toBeUndefined();
      expect(out?.hookSpecificOutput?.updatedInput?.command, command).toContain(command);
      expect(out?.systemMessage, command).toBeUndefined();
    }
    expect(
      reason(guard('codex', { tool_name: 'apply_patch', tool_input: { input: 'invalid' } }))
    ).toContain('redline_internal_error');
    expect(
      guard('claude', { tool_name: 'Edit', tool_input: { file_path: join(repo, 'a.ts') } })
        ?.systemMessage
    ).toContain('advisory');
    expect(
      guard('claude', { ...edit(repo, 1), session_id: '', transcript_path: '' })?.systemMessage
    ).toContain('advisory');
    expect(guard('claude', { tool_name: 'Bash', tool_input: {} })?.systemMessage).toContain(
      'advisory'
    );
  }, 30_000);

  test('A-09: corrupt quota state and internal exceptions allow with advisory without resetting state', () => {
    const { home, repo, guard } = setup();
    const file = join(home, 'hooks', `${createHash('sha256').update('bad').digest('hex')}.json`);
    mkdirSync(join(home, 'hooks'), { recursive: true });
    for (const raw of [
      '{broken',
      JSON.stringify({ micro: { lines: 'NaN', files: [], risk: [], newCode: [] } }),
    ]) {
      writeFileSync(file, raw);
      expect(guard('claude', { ...edit(repo, 1), session_id: 'bad' })?.systemMessage).toContain(
        'advisory'
      );
      expect(readFileSync(file, 'utf8')).toBe(raw);
    }
    const p = Bun.spawnSync(['node', join(HOOKS, 'guard.cjs'), 'claude'], {
      stdin: Buffer.from('null'),
      env: { ...baseEnv, SUPERAGENT_HOME: home },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(p.exitCode).toBe(0);
    const out = JSON.parse(p.stdout.toString()) as Out;
    expect(reason(out)).toBeUndefined();
    expect(out?.systemMessage).toContain('advisory');
    expect(out?.systemMessage).toContain('内部异常');
  }, 30_000);

  test('A-11: duplicate native event IDs consume G-1 exactly once; new IDs still accumulate', () => {
    const { repo, guard } = setup(advisoryHooks());
    const p = { ...edit(repo, 20), session_id: 'dedup', tool_use_id: 'event-1' };
    expect(guard('claude', p)).toBeNull();
    expect(guard('claude', p)).toBeNull();
    expect(guard('claude', { ...p, tool_use_id: 'event-2' })?.systemMessage).toContain(
      '已改 40 行'
    );
    expect(guard('claude', { ...p, tool_use_id: 'event-2' })).toBeNull();
  }, 30_000);

  test('G-3：advisory 只提示；无效取值与旧枚举给出配置提示而不报错', () => {
    const adv = setup(hooksWith({ stop_gate: 'advisory' }));
    adv.guard('claude', { session_id: 'a', hook_event_name: 'SessionStart' });
    writeFileSync(join(adv.repo, 'a.ts'), 'changed\n');
    expect(
      adv.guard('claude', { session_id: 'a', hook_event_name: 'Stop' })?.systemMessage
    ).toContain('advisory');
    for (const mode of ['strict', 'cycle', 'change']) {
      const bad = setup(hooksWith({ stop_gate: mode }));
      expect(bad.guard('claude', { hook_event_name: 'Stop' })?.systemMessage).toContain(
        `stop_gate=${mode} 无效（off/advisory）`
      );
    }
  }, 30_000);
});

describe('context-advisory.cjs', () => {
  function budget(
    tokens: number,
    env: Record<string, string>,
    extra: object = {},
    session = 's',
    root = tmp()
  ): Out {
    const transcript = join(root, 't.jsonl');
    writeFileSync(
      transcript,
      JSON.stringify({ message: { usage: { input_tokens: tokens } } }) + '\n'
    );
    return run(
      'context-advisory.cjs',
      'claude',
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: session,
        transcript_path: transcript,
        cwd: root,
        ...extra,
      },
      {
        SUPERAGENT_HOME: join(root, 'sa'),
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000',
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '70',
        CODEX_HOME: join(root, 'codex'),
        ...env,
      }
    );
  }
  const advised = (o: Out): boolean =>
    o?.hookSpecificOutput?.additionalContext?.includes('上下文约') ?? false;

  test('三档阈值：commander 300K / general 600K / strategist 900K', () => {
    const commander = budget(310_000, {})?.hookSpecificOutput?.additionalContext ?? '';
    expect(commander).toContain('310000 token（31%）');
    expect(commander).toContain('换会话线 600000（60%）');
    expect(commander).toContain('未收到换会话指令前不要换会话');
    expect(advised(budget(310_000, { SUPERAGENT_ROLE: 'worker' }))).toBe(false);
    expect(advised(budget(610_000, { SUPERAGENT_ROLE: 'worker' }))).toBe(true);
    expect(advised(budget(610_000, { SUPERAGENT_ROLE: 'reviewer' }))).toBe(false);
    expect(advised(budget(910_000, { SUPERAGENT_ROLE: 'reviewer' }))).toBe(true);
  });
  test('rollover state persists across processes and inbox context is merged', () => {
    const root = tmp(),
      home = join(root, 'sa'),
      session = 'r';
    const call = (tokens: number, prompt_id: string): Out =>
      budget(tokens, {}, { prompt_id }, session, root);
    expect(call(600001, 'a')?.hookSpecificOutput?.additionalContext).toContain('tasks.sh list');
    const name = `claude-${createHash('sha256').update(session).digest('hex').slice(0, 16)}.json`;
    const live = JSON.parse(readFileSync(join(home, 'live', name), 'utf8'));
    mkdirSync(join(home, 'coord', 'inbox'), { recursive: true });
    writeFileSync(
      join(home, 'coord', 'inbox', 'm.json'),
      JSON.stringify({ id: 'm', type: 'receipt', recipient: live })
    );
    const merged = call(700001, 'b')?.hookSpecificOutput?.additionalContext;
    expect(merged).toMatch(/Superagent 交接待答复[\s\S]*tasks\.sh list/);
  });

  test('accepted rollover repeatedly stops only its source session', () => {
    const root = tmp(),
      home = join(root, 'sa'),
      dir = join(home, 'coord', 'rollovers'),
      record = {
        token: '0'.repeat(32),
        state: 'accepted',
        accepted_at: '2026-10-21T12:00:00Z',
        from: { client: 'claude', session_id: 'old' },
        to: { client: 'codex', session_id: 'new-session-id' },
      };
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'accepted.json'), JSON.stringify(record));
    writeFileSync(join(dir, 'broken.json'), '{');
    const call = (session: string): string =>
      budget(1000, {}, {}, session, root)?.hookSpecificOutput?.additionalContext ?? '';
    expect(call('old')).toMatch(/^本会话已于 .*立即停止写入/);
    expect(call('old')).toContain('rollover 00000000');
    expect(call('other')).not.toContain('立即停止写入');
    record.state = 'pending';
    writeFileSync(join(dir, 'accepted.json'), JSON.stringify(record));
    expect(call('old')).not.toContain('立即停止写入');
  });

  test('活动 run 内超过 15 次 Bash/Read 仍静默，不产生工具计数状态', () => {
    const root = tmp();
    const home = join(root, 'sa');
    mkdirSync(join(home, 'runs'), { recursive: true });
    mkdirSync(join(home, 'archon'), { recursive: true });
    writeFileSync(
      join(home, 'runs', 'r1.json'),
      JSON.stringify({ run_id: 'r1', archon_run_id: 'a1' })
    );
    const db = new Database(join(home, 'archon', 'archon.db'));
    db.run('create table remote_agent_workflow_runs (id text primary key, status text)');
    db.run("insert into remote_agent_workflow_runs values ('a1','paused')");
    db.close();
    const transcript = join(root, 't.jsonl');
    writeFileSync(
      transcript,
      JSON.stringify({ message: { usage: { input_tokens: 1000 } } }) + '\n'
    );
    const call = (command: string, tool_name = 'Bash'): Out =>
      run(
        'context-advisory.cjs',
        'claude',
        {
          hook_event_name: 'PreToolUse',
          session_id: 'x',
          transcript_path: transcript,
          tool_name,
          tool_input: { command },
        },
        { SUPERAGENT_HOME: home }
      );
    for (let i = 0; i < 18; i++) expect(call('ls', i % 2 ? 'Read' : 'Bash')).toBeNull();
    const file = join(
      home,
      'hooks/context-advisory',
      `${createHash('sha256').update('x').digest('hex')}.json`
    );
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
  });
  test('F-12/A-11: concurrent context hooks keep every distinct event and deduplicate repeated IDs', async () => {
    const root = tmp(),
      home = join(root, 'sa'),
      transcript = join(root, 't.jsonl');
    writeFileSync(transcript, JSON.stringify({ usage: { input_tokens: 310000 } }));
    const outs = await Promise.all(
      Array.from({ length: 24 }, async (_, i) => {
        const p = Bun.spawn(['node', join(HOOKS, 'context-advisory.cjs')], {
          stdin: Buffer.from(
            JSON.stringify({
              hook_event_name: 'PreToolUse',
              session_id: 'race',
              tool_name: 'Read',
              transcript_path: transcript,
              tool_use_id: `e${i % 20}`,
            })
          ),
          env: {
            ...baseEnv,
            SUPERAGENT_HOME: home,
            CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000',
            CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '70',
            CODEX_HOME: join(root, 'codex'),
          },
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const out = (await new Response(p.stdout).text()).trim();
        expect(await p.exited).toBe(0);
        return out;
      })
    );
    const file = join(
      home,
      'hooks/context-advisory',
      `${createHash('sha256').update('race').digest('hex')}.json`
    );
    const state = JSON.parse(readFileSync(file, 'utf8'));
    expect(state.warned_at).toBe(310000);
    expect(Object.keys(state.events)).toHaveLength(20);
    expect(outs.filter(Boolean)).toHaveLength(1);
  });
});

test('redline 拦截 mcp-code 写配置子命令与命令行凭据参数，放行只读与帮助命令', () => {
  const redline = createRequire(import.meta.url)('../hooks/redline.cjs') as {
    reason: (opts: Record<string, unknown>) => string | null;
  };
  const repo = gitRepo(tmp());
  const env = { ...baseEnv, HOME: repo };
  const check = (shell: string) => redline.reason({ cwd: repo, root: repo, shell, env });
  for (const cmd of [
    'mcp-code install',
    '/usr/local/bin/mcp-code uninstall',
    'mcp-code --url https://example.test rollback',
    '. ~/.wetamp/jail/sa-redact.sh; mcp-code install --dry-run',
  ])
    expect(check(cmd), cmd).toContain('已拦截：执行 mcp-code');
  for (const cmd of [
    'mcp-code search "foo" --repo demo --token placeholder',
    'mcp-code search "foo" --repo demo --token=placeholder',
    '/opt/bin/mcp-code --api-key placeholder repos',
    'mcp-code --cgm-key=placeholder info --repo demo',
    '. ~/.wetamp/jail/sa-redact.sh; mcp-code verify --auth-token placeholder',
  ])
    expect(check(cmd), cmd).toContain('向 mcp-code 命令行传递凭据参数');
  for (const cmd of [
    'mcp-code search "foo bar" --repo demo',
    '/usr/local/bin/mcp-code info --repo demo',
    'mcp-code repos',
    'mcp-code status',
    'mcp-code verify',
    'mcp-code --help',
    'mcp-code --version',
    '. ~/.wetamp/jail/sa-redact.sh; mcp-code search "foo" --repo demo',
    'mcp-code search --repo demo -- --token',
  ])
    expect(check(cmd), cmd).toBeNull();
});

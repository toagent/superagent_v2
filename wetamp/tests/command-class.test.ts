import { beforeAll, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import type { loadTiers } from '../src/config';

type Gate = ReturnType<typeof loadTiers>['policy']['commander_gate'];
type Classification = 'read' | 'exec' | 'exempt';
const requireHook = createRequire(import.meta.url);
// parse() needs the shared tree-sitter loader; production awaits redline.init() before parsing.
beforeAll(async () => {
  await (requireHook('../hooks/shell-ast.cjs') as { init: () => Promise<unknown> }).init();
});
const { parse } = requireHook('../hooks/shell.cjs') as { parse: (line: string) => unknown };
const { validateCommanderGate } = requireHook('../hooks/micro-edit.cjs') as {
  validateCommanderGate: (gate: unknown) => void;
};

test('G-1 classifies parsed segments, wrapper bodies and writes', () => {
  const { classifyShell } = requireHook('../hooks/command-class.cjs') as {
    classifyShell: (parsed: unknown, ctx: { home: string }) => Classification;
  };
  const commands = {
    read: [
      'cat a',
      'grep -n x a | head',
      'git -C d log -3',
      'cd d && rg x',
      'sed -n 1,5p a',
      'find . -name x',
      'bash -lc "cat a | wc -l"',
      'timeout 60 env K=V rtk proxy cat a',
      "node -e 'console.log(1)'",
      'python3 -c ""',
      'git status 2>&1',
    ],
    exec: [
      'bun test',
      'bun test 2>&1 | tail -20',
      'timeout 60 bun test',
      'shasum -a 256 f',
      'curl -s http://127.0.0.1/health',
      'ssh h ql status',
      'find . -delete',
      'find . -exec cat {} \\;',
      'find . -fprint out',
      'rg --pre x y',
      'rg -iz x y',
      'rg --search-zip x y',
      'git -c core.pager=x log',
      'git diff --output=out',
      'sed -i s/a/b/ f',
      'cat a > b',
      'unknown-command',
      'superagent wait r && bun test',
      'bash -lc "cat a | bun test"',
      '/tmp/bot-api.sh request-delivery 1',
      'superagent wait r > out',
      'bash script -c "superagent wait r"',
    ],
    exempt: [
      'superagent status | head',
      'superagent quick --card c',
      'cd d && superagent quick --card c',
      'env K=V superagent wait r | tail -5',
      'git status && superagent job exec',
      'superagent status',
      'date',
      'cd d && superagent status',
      '~/.config/wetamp-bot/bot-api.sh request-delivery 1',
      '/home/example/.wetamp/bin/tasks.sh status',
    ],
  } as const;
  for (const [kind, lines] of Object.entries(commands))
    for (const line of lines)
      expect<string>(classifyShell(parse(line), { home: '/home/example' }), line).toBe(kind);
});

test('三端区分独立读取、引擎及其管道格式化', () => {
  const { classifyShellCall } = requireHook('../hooks/command-class.cjs') as {
    classifyShellCall: (parsed: unknown, ctx: object) => { kind: string; labels?: string[] };
  };
  const classify = (line: string) => classifyShellCall(parse(line), {});
  expect(classify('superagent status |\nhead -n 1 | tail | jq . | grep ok').kind).toBe('exempt');
  for (const cmd of ['superagent status | head ./a.ts', 'superagent status && head']) {
    expect(classify(cmd).kind).toBe('exempt');
    expect(classify(cmd).labels).toEqual(['head']);
  }
  const mixed = 'superagent retro | head && git log && git show && git status';
  expect(classify(mixed).labels).toEqual(['git log', 'git show', 'git status']);
});

test('G-1 custom rules choose the longest prefix and custom tools replace defaults', () => {
  const { classifyShell, classifyTool } = requireHook('../hooks/command-class.cjs') as {
    classifyShell: (parsed: unknown, ctx: Pick<Gate, 'rules'>) => Classification;
    classifyTool: (name: string, tools?: string[]) => 'read' | null;
  };
  const rules: Gate['rules'] = [
    { prefix: ['git'], class: 'read' },
    { prefix: ['sqlite3'], class: 'read' },
    { prefix: ['git', 'log'], class: 'exec' },
    { prefix: ['git', 'log', '-1'], class: 'neutral' },
  ];
  for (const [line, kind] of [
    ["sqlite3 db 'select 1'", 'read'],
    ['git log', 'exec'],
    ['git log -1', 'exempt'],
    ['sqlite3 db > out', 'exec'],
    ['timeout 60 sqlite3 db', 'read'],
  ] as const)
    expect(classifyShell(parse(line), { rules }), line).toBe(kind);
  expect(classifyTool('Read')).toBe('read');
  expect(classifyTool('Read', [])).toBeNull();
  expect(classifyTool('Read', ['mcp__demo__*'])).toBeNull();
  expect(classifyTool('Search', ['Search'])).toBe('read');
  expect(classifyTool('mcp__demo__inspect', ['mcp__demo__*'])).toBe('read');

  const gate = { mode: 'block', investigate_calls: 2 };
  expect(() => validateCommanderGate({ ...gate, rules, read_tools: [] })).not.toThrow();
  for (const invalid of [
    { rules: null },
    { rules: [{ prefix: [], class: 'read' }] },
    { rules: [{ prefix: [''], class: 'read' }] },
    { rules: [{ prefix: ['cat'], class: 'reset' }] },
    { read_tools: null },
    { read_tools: [''] },
    { read_tools: ['*'] },
    { read_tools: ['a*b'] },
  ])
    expect(() => validateCommanderGate({ ...gate, ...invalid })).toThrow(
      'Invalid commander_gate policy'
    );
});

test('command-class 跳过前置 sa-redact.sh source 并按子命令拆分 mcp-code 读写', () => {
  const { classifyShellCall } = requireHook('../hooks/command-class.cjs') as {
    classifyShellCall: (
      parsed: unknown,
      ctx?: object
    ) => { kind: Classification; labels: string[] };
  };
  const run = (line: string) => classifyShellCall(parse(line), { home: '/Users/u' });
  expect(run('. ~/.wetamp/jail/sa-redact.sh; rg foo | head -n 5')).toMatchObject({
    kind: 'read',
    labels: ['rg'],
  });
  expect(run('source "/Users/u/.wetamp/jail/sa-redact.sh" && git status')).toMatchObject({
    kind: 'read',
    labels: ['git status'],
  });
  expect(run('. ~/.wetamp/jail/sa-redact.sh; bun test')).toMatchObject({ kind: 'exec' });
  expect(run('. ~/.wetamp/jail/sa-redact.sh')).toMatchObject({ kind: 'exec' });
  for (const [cmd, verb] of [
    ['mcp-code search "foo" --repo demo', 'search'],
    ['/usr/local/bin/mcp-code --url https://x info --repo demo', 'info'],
    ['. ~/.wetamp/jail/sa-redact.sh; mcp-code repos', 'repos'],
    ['mcp-code status', 'status'],
    ['mcp-code verify', 'verify'],
  ] as const)
    expect(run(cmd), cmd).toMatchObject({ kind: 'read', labels: [`mcp-code ${verb}`] });
  for (const cmd of [
    'mcp-code install',
    '/usr/local/bin/mcp-code uninstall',
    '. ~/.wetamp/jail/sa-redact.sh; mcp-code rollback',
  ])
    expect(run(cmd), cmd).toMatchObject({ kind: 'exec' });
});

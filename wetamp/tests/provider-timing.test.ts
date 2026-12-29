import { expect, test } from 'bun:test';
import { providerTiming, slowNodes } from '../src/provider-timing';
import type { ProviderEventEnvelope } from '@archon/workflows/schemas/provider-event';

const at = (ms: number) => new Date(Date.UTC(2026, 9, 14) + ms).toISOString();
const row = (
  seq: number,
  ms: number,
  event: ProviderEventEnvelope['event'],
  attemptId = 'a',
  run = 'r'
) => ({
  workflow_run_id: run,
  event_type: 'provider_event',
  step_name: 'code-p',
  data: { attemptId, seq, observedAt: at(ms), event },
});
const start = (id: string): ProviderEventEnvelope['event'] => ({
  type: 'tool_call',
  toolCallId: id,
  name: 'shell',
});
const end = (id: string): ProviderEventEnvelope['event'] => ({
  type: 'tool_call_update',
  toolCallId: id,
  status: 'completed',
});
const message: ProviderEventEnvelope['event'] = { type: 'agent_message_chunk', text: 'content' };
const terminal = (type = 'node_completed', attempt = 'a') => ({
  workflow_run_id: 'r',
  step_name: 'code-p',
  event_type: type,
  created_at: at(100),
  data: { attempt: { id: attempt } },
});
test('task tools stay neutral before the first edit', () => {
  const names = [
    'TodoWrite',
    'TodoRead',
    'TaskCreate',
    'TaskUpdate',
    'TaskList',
    'TaskGet',
    'ToolSearch',
    'Skill',
    'Think',
    'Edit',
  ];
  const rows = names.map((name, i) => row(i, i * 5, { type: 'tool_call', name, toolCallId: name }));
  expect(providerTiming('r', [...rows, terminal()])[0]).toMatchObject({
    first_edit_ms: 45,
    unrecognized_actions: 0,
    unrecognized_by_name: {},
  });
});

const fixture = () => [
  row(0, 0, message),
  row(1, 10, start('x')),
  row(2, 20, start('y')),
  row(3, 40, end('x')),
  row(4, 50, end('y')),
  row(5, 60, message),
];
test('PROVIDER_TIMING explicit scripts are n/a; AI or absent types and contradictory receipts stay unknown', () => {
  const script = {
    ...terminal(),
    data: { ...terminal().data, node: { id: 'p', kind: 'exec', runtime: 'bun' } },
  };
  expect(providerTiming('r', [script])[0]).toMatchObject({
    cmds: 'n/a',
    explore_ratio: 'n/a',
    mcp_calls: 'n/a',
    model_turns: 'n/a',
    think_gap_ms: 'n/a',
    window: 'n/a',
    first_token_ms: 'n/a',
    tool_union_ms: 'n/a',
  });
  for (const data of [
    {
      ...terminal().data,
      node: { id: 'p', kind: 'agent', source: { kind: 'inline' } },
      type: 'script',
    },
    { ...script.data, binding: { provider: 'codex' } },
    terminal().data,
  ])
    expect(providerTiming('r', [{ ...terminal(), data }])[0]?.explore_ratio).toBe('unknown');
  expect(
    providerTiming('r', [{ ...terminal(), data: { ...terminal().data, type: 'bash' } }])[0]
      ?.explore_ratio
  ).toBe('n/a');
  expect(providerTiming('r', [script, row(1, 10, message)])[0]?.explore_ratio).toBe('unknown');
});
const command = (
  id: string,
  status: 'started' | 'completed' | 'failed'
): ProviderEventEnvelope['event'] => ({
  type: 'subtask',
  taskId: id,
  taskType: 'command_execution',
  status,
});

test.each(['completed', 'failed'] as const)(
  'PROVIDER_TIMING Codex command %s merges overlap with distinct tool IDs',
  status => {
    const rows = [
      row(0, 0, message),
      row(1, 10, command('x', 'started')),
      row(2, 20, start('x')),
      row(3, 40, command('x', status)),
      row(4, 50, end('x')),
      row(5, 60, message),
      terminal(),
    ];
    expect(providerTiming('r', rows)[0]).toMatchObject({
      tool_union_ms: 40,
      known_tool_union_ms: 40,
      non_tool_gap_ms: 20,
      tool_intervals: [{ start: at(10), end: at(50) }],
      final_answer_at: at(60),
    });
  }
);

test('PROVIDER_TIMING Codex command pairs retain the same completeness rules', () => {
  const valid = [row(0, 0, command('x', 'started')), row(1, 10, command('x', 'failed'))];
  const invalid = row(3, 30, command('y', 'completed'));
  invalid.data.observedAt = 'invalid';
  for (const damaged of [
    [...valid, row(2, 20, command('y', 'started'))],
    [...valid, row(2, 20, command('x', 'started'))],
    [valid[0]!, valid[1]!, valid[1]!],
    [valid[0]!, row(2, 10, command('x', 'completed'))],
    [...valid, row(2, 20, command('y', 'started')), invalid],
    [...valid, row(2, 20, command('y', 'started')), row(3, 15, command('y', 'completed'))],
    [row(0, 0, command('x', 'completed')), row(1, 10, command('x', 'started'))],
  ]) {
    expect(providerTiming('r', damaged)[0]).toMatchObject({
      tool_union_ms: 'unknown',
      non_tool_gap_ms: 'unknown',
    });
  }
  expect(
    providerTiming('r', [...valid, row(2, 20, command('y', 'started'))])[0]?.known_tool_union_ms
  ).toBe(10);
  const rows = [
    ...valid,
    row(0, 20, command('x', 'started'), 'b'),
    row(1, 50, command('x', 'completed'), 'b'),
  ];
  expect(providerTiming('r', rows).map(p => p.tool_union_ms)).toEqual([10, 30]);
  expect(
    providerTiming('r', [
      row(0, 0, { type: 'subtask', taskId: 'agent', taskType: 'local_agent', status: 'started' }),
    ])[0]?.tool_union_ms
  ).toBe(0);
});

test('PROVIDER_TIMING parallel tool union and client content clocks, never inferred request', () => {
  const projection = providerTiming('r', [...fixture().reverse(), terminal()])[0];
  expect(projection).toMatchObject({
    window: { start: at(0), end: at(60), duration_ms: 60 },
    tool_union_ms: 40,
    known_tool_union_ms: 40,
    non_tool_gap_ms: 20,
    first_content_at: at(0),
    final_answer_at: at(60),
    node_settled_at: at(100),
    request_at: 'unknown',
    first_token_ms: 'unknown',
    tool_intervals: [{ start: at(10), end: at(50) }],
  });
});

test('PROVIDER_TIMING duplicates and seq gaps make totals unknown but preserve other proven pairs', () => {
  const rows = [row(0, 0, start('x')), row(1, 10, end('x')), row(2, 20, message)];
  for (const damaged of [
    [...rows, rows[2]!],
    [...rows, row(4, 30, message)],
  ]) {
    expect(providerTiming('r', damaged)[0]).toMatchObject({
      tool_union_ms: 'unknown',
      non_tool_gap_ms: 'unknown',
      window: 'unknown',
      longest_silence_ms: 'unknown',
      longest_silence_at: 'unknown',
      longest_silence_closed_by: 'unknown',
      provider_warnings: 'unknown',
      known_tool_union_ms: 10,
      tool_intervals: [{ start: at(0), end: at(10) }],
    });
  }
  expect(providerTiming('r', [rows[0]!, rows[1]!, rows[1]!])[0]?.known_tool_union_ms).toBe(0);
  expect(providerTiming('r', [row(0, 0, start('x')), row(2, 10, end('x'))])[0]?.tool_union_ms).toBe(
    'unknown'
  );
});

test('PROVIDER_TIMING identical tool IDs stay isolated across attempts, nodes and runs', () => {
  const rows = [
    row(0, 0, start('x')),
    row(1, 10, end('x')),
    row(0, 20, start('x'), 'b'),
    row(1, 50, end('x'), 'b'),
    row(0, 0, start('x'), 'a', 'other'),
    row(1, 40, end('x'), 'a', 'other'),
    { ...row(0, 0, start('x')), step_name: 'code-other' },
    { ...row(1, 70, end('x')), step_name: 'code-other' },
  ];
  expect(providerTiming('r', rows).map(p => p.tool_union_ms)).toEqual([10, 30, 40, 70]);
});

test('PROVIDER_TIMING unclosed and reused tools preserve known intervals without invented totals', () => {
  const rows = [row(0, 0, start('x')), row(1, 10, end('x')), row(2, 20, start('y'))];
  expect(providerTiming('r', [...rows, terminal()])[0]).toMatchObject({
    known_tool_union_ms: 10,
    tool_union_ms: 'unknown',
    non_tool_gap_ms: 'unknown',
    final_answer_at: 'unknown',
  });
  expect(providerTiming('r', [...rows, row(3, 30, start('x'))])[0]?.known_tool_union_ms).toBe(0);
});

test('PROVIDER_TIMING invalid and regressing clocks invalidate affected pairs only', () => {
  const rows = [row(0, 0, start('x')), row(1, 10, end('x')), row(2, 20, start('y'))];
  const invalid = row(3, 30, end('y'));
  invalid.data.observedAt = 'invalid';
  for (const bad of [invalid, row(3, 15, end('y'))]) {
    expect(providerTiming('r', [...rows, bad])[0]).toMatchObject({
      tool_union_ms: 'unknown',
      known_tool_union_ms: 10,
      non_tool_gap_ms: 'unknown',
    });
  }
});

test('PROVIDER_TIMING failed or absent terminal cannot claim final answer; no events stay unknown', () => {
  for (const terminals of [[], [terminal('node_failed')]]) {
    expect(providerTiming('r', [...fixture(), ...terminals])[0]).toMatchObject({
      first_content_at: at(0),
      final_answer_at: 'unknown',
      tool_union_ms: 40,
    });
  }
  expect(providerTiming('r', [terminal()])[0]).toMatchObject({
    window: 'unknown',
    tool_union_ms: 'unknown',
    request_at: 'unknown',
    final_answer_at: 'unknown',
  });
});

test('EFFICIENCY_BUDGET parallel batches, edit clock and longest gap include window edges', () => {
  const read = (id: string): ProviderEventEnvelope['event'] => ({
    type: 'tool_call',
    toolCallId: id,
    name: 'shell',
    rawInput: { command: 'ls' },
  });
  const rows = [
    row(0, 0, message),
    row(1, 10, read('x')),
    row(2, 10, read('y')),
    row(3, 20, end('x')),
    row(4, 30, end('y')),
    row(5, 200031, { type: 'tool_call', toolCallId: 'edit', name: 'file_change' }),
    row(6, 200041, end('edit')),
    row(7, 200051, message),
  ];
  expect(providerTiming('r', rows)[0]).toMatchObject({
    model_turns: 1,
    first_edit_ms: 200031,
    longest_gap_ms: 200001,
    longest_gap_at: at(30),
    budget: { over: true, reasons: ['longest_gap_ms 200001 > 180000'] },
    request_at: 'unknown',
    first_token_ms: 'unknown',
  });
  expect(providerTiming('r', [row(0, 0, read('x')), row(1, 10, end('x'))])[0]).toMatchObject({
    model_turns: 0,
    first_edit_ms: 'n/a',
  });
  expect(providerTiming('r', [row(0, 0, message), row(1, 180000, message)])[0]).toMatchObject({
    longest_gap_ms: 180000,
    model_turns: 'unknown',
    budget: { over: false, reasons: [] },
  });
});

test('PROVIDER_TIMING silence closes on structured warnings without exposing messages', () => {
  const warning = {
    type: 'warning',
    code: 'codex.will_retry',
    message: 'private error text',
  } as const;
  const rows = [row(0, 0, warning), row(1, 100, message), row(2, 200101, warning)];
  const timing = providerTiming('r', [...rows].reverse())[0]!;
  const warnings = [0, 200101].map(ms => ({ code: warning.code, at: at(ms) }));
  expect(timing).toMatchObject({
    longest_gap_ms: 200101,
    longest_silence_ms: 200001,
    longest_silence_at: at(100),
    longest_silence_closed_by: { type: 'warning', code: warning.code },
    provider_warnings: warnings,
  });
  expect(slowNodes([timing])[0]).toMatchObject({
    longest_silence_ms: 200001,
    longest_silence_closed_by: { type: 'warning', code: warning.code },
    provider_warnings: warnings,
  });
  expect(JSON.stringify([timing, slowNodes([timing])])).not.toContain(warning.message);
  expect(providerTiming('r', [row(0, 0, message), row(1, 10, message)])[0]).toMatchObject({
    longest_silence_ms: 10,
    longest_silence_closed_by: { type: 'agent_message_chunk' },
    provider_warnings: [],
  });
  for (const sparse of [[terminal()], [rows[0]!]])
    expect(providerTiming('r', sparse)[0]).toMatchObject({
      longest_silence_ms: 'unknown',
      longest_silence_at: 'unknown',
      longest_silence_closed_by: 'unknown',
    });
});

test.each(['codex.will_retry', 'codex.stall_interrupt'])(
  'PROVIDER_TIMING progress snapshots preserve silence attribution to %s',
  code => {
    const snapshot: ProviderEventEnvelope['event'] = {
      type: 'state_update',
      state: 'running',
      progress: {
        since: at(0),
        at: at(600000),
        reasoning: { count: 0, lastAt: null },
        message: { count: 0, lastAt: null },
        activeTools: 0,
        activeTasks: 0,
      },
    };
    const warning = { type: 'warning', code, message: 'private error' } as const;
    const original = providerTiming('r', [row(0, 0, message), row(1, 600001, warning)])[0];
    const timing = providerTiming('r', [
      row(0, 0, message),
      row(1, 600000, snapshot),
      row(2, 600001, warning),
    ])[0];
    expect(timing).toMatchObject({
      longest_silence_ms: original.longest_silence_ms,
      longest_silence_at: original.longest_silence_at,
      longest_silence_closed_by: { type: 'warning', code },
      long_gaps: [{ start: at(0), end: at(600000), ms: 600000, classification: 'silent' }],
      unclassified_gap_ratio: 0,
    });
    expect(slowNodes([timing])[0].longest_silence_closed_by).toEqual({ type: 'warning', code });
    // Real state transitions still close silence; only progress summaries are transparent.
    expect(
      providerTiming('r', [
        row(0, 0, message),
        row(1, 600000, { type: 'state_update', state: 'running' }),
        row(2, 600001, warning),
      ])[0].longest_silence_closed_by
    ).toEqual({ type: 'state_update' });
  }
);

const editTools: Pick<
  Extract<ProviderEventEnvelope['event'], { type: 'tool_call' }>,
  'name' | 'rawInput'
>[] = [
  { name: 'apply_patch' },
  { name: 'fileChange' },
  { name: 'command_execution', rawInput: { command: "printf 'x' > source.ts" } },
  { name: 'shell', rawInput: { cmd: 'sed -i s/x/y/ source.ts' } },
];
test.each(editTools)('EFFICIENCY_BUDGET recognizes edit tool or command %j', tool => {
  expect(
    providerTiming('r', [
      row(0, 0, message),
      row(1, 10, { type: 'tool_call', toolCallId: 'x', ...tool }),
      row(2, 20, end('x')),
    ])[0]
  ).toMatchObject({ first_edit_ms: 10 });
});

test('EFFICIENCY_BUDGET missing or unclosed events do not invent metrics', () => {
  for (const rows of [
    [terminal()],
    [row(0, 0, start('x'))],
    [row(0, 0, message), row(2, 100, message)],
  ]) {
    expect(providerTiming('r', rows)[0]).toMatchObject({
      model_turns: 'unknown',
      longest_gap_ms: 'unknown',
      longest_gap_at: 'unknown',
    });
  }
  expect(providerTiming('r', [terminal()])[0]?.first_edit_ms).toBe('unknown');
  expect(
    providerTiming('r', [
      row(0, 0, {
        type: 'tool_call',
        toolCallId: 'x',
        name: 'shell',
        rawInput: { command: "printf 'unterminated" },
      }),
      row(1, 10, end('x')),
    ])[0]?.first_edit_ms
  ).toBe('unknown');
});

test.each([
  ['code', 1092000, 63],
  ['repair', 156000, 19],
  ['fix', 498000, 46],
  ['review', 444000, 43],
] as const)('EFFICIENCY_BUDGET %s p90 thresholds are strict', (role, wall, turns) => {
  const rows = Array.from({ length: turns + 2 }, (_, i) => [
    row(i * 2, i * 2, start(String(i))),
    row(i * 2 + 1, i * 2 + 1, end(String(i))),
  ])
    .flat()
    .map(r => ({ ...r, step_name: `${role}-p` }));
  const timing = providerTiming('r', rows)[0]!;
  expect(timing.model_turns).toBe(turns + 1);
  expect(timing.budget.reasons).toContain(`model_turns ${turns + 1} > p90 ${turns}`);
  const clockRows = [row(0, 0, start('x')), row(1, wall, end('x'))].map(r => ({
    ...r,
    step_name: `${role}-p`,
  }));
  expect(providerTiming('r', clockRows)[0]?.budget.over).toBe(false);
  clockRows[1]!.data.observedAt = at(wall + 1);
  expect(providerTiming('r', clockRows)[0]?.budget.reasons).toEqual([
    `wall_clock_ms ${wall + 1} > p90 ${wall}`,
  ]);
});

test('explore ratio keeps parse failures and unfamiliar tools in the denominator', () => {
  const events = [
    row(0, 0, { type: 'tool_call', toolCallId: 'r', name: 'Read' }),
    row(1, 10, {
      type: 'tool_call',
      toolCallId: 'x',
      name: 'shell',
      rawInput: { command: "printf 'unterminated" },
    }),
    row(2, 20, { type: 'tool_call', toolCallId: 'u', name: 'other' }),
    row(3, 30, end('r')),
    row(4, 40, end('x')),
    row(5, 50, end('u')),
    terminal(),
  ];
  expect(providerTiming('r', events)[0]).toMatchObject({
    explore_ratio: 1 / 3,
    unrecognized_actions: 2,
    unrecognized_by_name: { shell: 1, other: 1 },
  });
  expect(providerTiming('r', [terminal()])[0]?.explore_ratio).toBe('unknown');
});

test('PROVIDER_TIMING long gaps require explicit activity evidence, including historical unknowns', () => {
  const progress = (kind: string): ProviderEventEnvelope['event'] => ({
    type: 'state_update',
    state: 'running',
    progress: {
      since: at(0),
      at: at(180000),
      reasoning: {
        count: Number(kind === 'model_progress'),
        lastAt: kind === 'model_progress' ? at(120000) : null,
      },
      message: { count: 0, lastAt: null },
      activeTools: Number(kind === 'tool_active'),
      activeTasks: 0,
    },
  });
  for (const kind of ['model_progress', 'tool_active', 'silent', 'unclassified']) {
    const event = kind === 'unclassified' ? message : progress(kind);
    const timing = providerTiming('r', [row(0, 0, message), row(1, 180000, event)])[0];
    expect(timing.long_gaps).toEqual([
      { start: at(0), end: at(180000), ms: 180000, classification: kind },
    ]);
    expect(timing.unclassified_gap_ratio).toBe(Number(kind === 'unclassified'));
  }
  const stale = progress('silent');
  if (stale.type === 'state_update' && stale.progress) stale.progress.since = at(1);
  expect(
    providerTiming('r', [row(0, 0, message), row(1, 180000, stale)])[0].unclassified_gap_ratio
  ).toBe(1);
  expect(
    providerTiming('r', [row(0, 0, message), row(2, 180000, progress('silent'))])[0].long_gaps
  ).toBe('unknown');
  const mixed = providerTiming('r', [
    row(0, 0, message),
    row(1, 180000, progress('silent')),
    row(2, 360000, message),
  ])[0];
  expect(mixed.unclassified_gap_ratio).toBe(0.5);
});

test('PROVIDER_TIMING 剥离防火墙前缀、识别三端图谱与 agy 原生工具且不误判未识别动作', () => {
  const events: ProviderEventEnvelope['event'][] = [
    {
      type: 'tool_call',
      toolCallId: 's1',
      name: 'run_command',
      rawInput: {
        CommandLine: '. ~/.wetamp/jail/sa-redact.sh; /usr/local/bin/mcp-code search "foo" --repo r',
      },
    },
    {
      type: 'tool_call',
      toolCallId: 's2',
      name: 'Bash',
      rawInput: {
        command:
          'source "/u/.wetamp/jail/sa-redact.sh" && mcp-code info --repo r && mcp-code repos',
      },
    },
    {
      type: 'tool_call',
      toolCallId: 's3',
      name: 'shell',
      rawInput: { cmd: '. ~/.wetamp/jail/sa-redact.sh; mcp-code status' },
    },
    {
      type: 'tool_call',
      toolCallId: 's4',
      name: 'exec_command',
      rawInput: { command: '. ~/.wetamp/jail/sa-redact.sh; mcp-code install' },
    },
    {
      type: 'tool_call',
      toolCallId: 's5',
      name: 'run_command',
      rawInput: { CommandLine: '. ~/.wetamp/jail/sa-redact.sh; /usr/bin/rg foo | head -n 5' },
    },
    {
      type: 'tool_call',
      toolCallId: 's6',
      name: 'Bash',
      rawInput: { command: '. ~/.wetamp/jail/sa-redact.sh; bun test' },
    },
    { type: 'tool_call', toolCallId: 'm1', name: 'mcp__cgm-code__search_code' },
    { type: 'tool_call', toolCallId: 'm2', name: 'mcp__github__list_issues' },
    { type: 'tool_call', toolCallId: 'm3', name: 'search_code', title: 'cgm-code/search_code' },
    {
      type: 'tool_call',
      toolCallId: 'm4',
      name: 'mcpToolCall',
      title: 'cgm-code/query_repository',
    },
    { type: 'tool_call', toolCallId: 'm5', name: 'list_issues', title: 'github/list_issues' },
    { type: 'tool_call', toolCallId: 'a1', name: 'read_file', rawInput: { Path: 'a.ts' } },
    {
      type: 'tool_call',
      toolCallId: 'a2',
      name: 'view_file',
      rawInput: { AbsolutePath: '/repo/b.ts' },
    },
    { type: 'tool_call', toolCallId: 'a3', name: 'list_dir' },
    { type: 'tool_call', toolCallId: 'a4', name: 'find_by_name' },
    { type: 'tool_call', toolCallId: 'a5', name: 'grep_search' },
    { type: 'tool_call', toolCallId: 'a6', name: 'edit_file' },
    { type: 'tool_call', toolCallId: 'a7', name: 'write_file' },
    {
      type: 'tool_call',
      toolCallId: 'a8',
      name: 'call_mcp_tool',
      rawInput: { ServerName: 'cgm-code', ToolName: 'repos' },
    },
    { type: 'tool_call', toolCallId: 'a9', name: 'mcp_demo_lookup' },
  ];
  const rows = [...events.map((ev, i) => row(i, i * 10, ev)), terminal()];
  const timing = providerTiming('r', rows, ['bun test'])[0];
  expect(timing).toMatchObject({
    cmds: 6,
    mcp_calls: 7,
    codegraph_calls: 7,
    rg_glob_calls: 3,
    post_graph_rereads: 0,
    unrecognized_actions: 0,
    agent_ran_acceptance: 1,
    explore_ratio: 13 / 20,
  });
});

test('PROVIDER_TIMING 按同 attempt 精准统计 post_graph_rereads 并在无正文或跨 attempt 时记 0', () => {
  const rows = [
    row(
      0,
      0,
      {
        type: 'tool_call',
        toolCallId: 'pre',
        name: 'Read',
        rawInput: { file_path: '/repo/wetamp/src/report.ts' },
      },
      'a1'
    ),
    row(1, 10, { type: 'tool_call', toolCallId: 'g1', name: 'mcp__cgm-code__search_code' }, 'a1'),
    row(
      2,
      20,
      {
        type: 'tool_call_update',
        toolCallId: 'g1',
        status: 'completed',
        output: JSON.stringify([
          { text: '命中 wetamp/src/report.ts:12 与 wetamp/src/web/events.ts' },
        ]),
      },
      'a1'
    ),
    row(
      3,
      30,
      {
        type: 'tool_call',
        toolCallId: 'g2',
        name: 'run_command',
        rawInput: { CommandLine: '. ~/.wetamp/jail/sa-redact.sh; mcp-code search "foo" --repo r' },
      },
      'a1'
    ),
    row(
      4,
      40,
      {
        type: 'tool_call_update',
        toolCallId: 'g2',
        status: 'completed',
        output: 'wetamp/hooks/guard.cjs:768',
      },
      'a1'
    ),
    row(
      5,
      50,
      {
        type: 'tool_call',
        toolCallId: 'r1',
        name: 'Read',
        rawInput: { file_path: '/repo/wetamp/src/report.ts' },
      },
      'a1'
    ),
    row(
      6,
      60,
      {
        type: 'tool_call',
        toolCallId: 'r2',
        name: 'read_file',
        rawInput: { Path: './wetamp/hooks/guard.cjs' },
      },
      'a1'
    ),
    row(
      7,
      70,
      {
        type: 'tool_call',
        toolCallId: 'r3',
        name: 'view_file',
        rawInput: { AbsolutePath: 'file:///repo/wetamp/src/web/events.ts' },
      },
      'a1'
    ),
    row(
      8,
      80,
      {
        type: 'tool_call',
        toolCallId: 'r4',
        name: 'Read',
        rawInput: { file_path: '/repo/wetamp/src/other.ts' },
      },
      'a1'
    ),
    terminal('node_completed', 'a1'),
    row(0, 0, { type: 'tool_call', toolCallId: 'g3', name: 'mcp__cgm-code__search_code' }, 'a2'),
    row(1, 10, { type: 'tool_call_update', toolCallId: 'g3', status: 'completed' }, 'a2'),
    row(
      2,
      20,
      {
        type: 'tool_call',
        toolCallId: 'r5',
        name: 'Read',
        rawInput: { file_path: '/repo/wetamp/src/report.ts' },
      },
      'a2'
    ),
    terminal('node_completed', 'a2'),
  ];
  const [a1, a2] = providerTiming('r', rows);
  expect(a1).toMatchObject({ attempt_id: 'a1', codegraph_calls: 2, post_graph_rereads: 3 });
  expect(a2).toMatchObject({ attempt_id: 'a2', codegraph_calls: 1, post_graph_rereads: 0 });
});

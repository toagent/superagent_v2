import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs as parse } from 'node:util';
import { archonRunIds, getRun, type RunView } from './archon';
import { openTerminalScreen } from './board/screen';
import { confined } from './board/workflow';
import type { Asks } from './cli';
import { classifyRun, EXIT_USAGE, ledgers, loadAsks, print, saveAsk } from './cli-classify';
import { home, WETAMP } from './config';
import { INTAKE_USAGE } from './intake';
import { ENGINE_ACTION_USAGE } from './engine';
import { caller, coord, HANDOFF_KINDS, repoScope, same } from './coord';
import { COORD_OPTIONS } from './coord/commands';
import type { answerNtfyDecision } from './decisions';
import { assertEngineAccess, currentEngineSnapshot } from './engine';
import type { Heartbeat, TickRecord, TickStage } from './heartbeat';
import { installMode } from './install-mode';
import { inspectProcess, launcher } from './launcher';
import { artifactsOf, readJson } from './ledger';
import { mergeTask } from './merge';
import {
  answerNtfyLocally,
  askNtfy,
  ntfyControl,
  ntfyDecisionStatus,
  ntfyDeliveryStatus,
  ntfyPauseInfo,
  parseNtfyAskSpec,
  publishPendingNtfy,
  queueNtfyAlert,
  type syncNtfy,
  type NtfyConfig,
  type NtfyOption,
} from './ntfy';
import type { answerHeldOwnerAsk } from './reclaim';
import { relayQuota } from './relay-quota';

import { createLoader, type Snapshot } from './board/data';
import type { TickMode } from './cli';
import {
  claudeCommanderFailover,
  collectGenerals,
  cockpit,
  heartbeat,
  shouldWriteHeartbeat,
  presence,
  syncDecisionChannel,
  loadCurrentDecisions,
  reclaimTick,
  launchMaintenance,
  refreshClaudeHealth,
  syncOrcaDeliveries,
  writeAtomic,
  tickOutput,
} from './cli';
// The board and decision handlers consume CLI projections themselves. Load them on demand.
const load = createRequire(import.meta.url);

export const OPTIONS = {
  ...COORD_OPTIONS,
  wait: { type: 'boolean' },
  timeout: { type: 'string' },
  user: { type: 'string' },
  pkg: { type: 'string' },
  hint: { type: 'string' },
  fake: { type: 'boolean' },
  apply: { type: 'boolean' },
  'lint-override': { type: 'string' },
  'allow-overlap': { type: 'string' },
  adopt: { type: 'string' },
  fresh: { type: 'boolean' },
  goal: { type: 'string' },
  'accept-timeout': { type: 'string' },
  environment: { type: 'string', multiple: true },
  console: { type: 'string' },
  accept: { type: 'string', multiple: true },
  scope: { type: 'string', multiple: true },
  risk: { type: 'string' },
  size: { type: 'string', metavar: 'S|M|L' },
  bump: { type: 'string', metavar: 'level' },
  'review-reason': { type: 'string' },
  'review-whitelist': { type: 'boolean' },
  'no-cache': { type: 'boolean' },
  base: { type: 'string' },
  worktree: { type: 'string' },
  mode: { type: 'string' },
  repo: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  cwd: { type: 'string' },
  verbose: { type: 'boolean' },
  days: { type: 'string' },
  once: { type: 'boolean' },
  interval: { type: 'string' },
  watch: { type: 'boolean' },
  limit: { type: 'string' },
  'terms-json': { type: 'string' },
  json: { type: 'boolean' }, // board/models/status/brief/wait 等命令的机器可读输出开关
  diagnose: { type: 'boolean' },
  full: { type: 'boolean' },
  'by-engine': { type: 'string' },
  'baseline-days': { type: 'string' },
  'all-held': { type: 'boolean' },
  mine: { type: 'boolean' },
  status: { type: 'string' },
  before: { type: 'string' },
  title: { type: 'string' },
  'request-ref': { type: 'string' },
  card: { type: 'string' },
  'prompt-file': { type: 'string' },
  output: { type: 'string' },
  log: { type: 'string' },
  role: { type: 'string' },
  round: { type: 'string' },
  'author-model': { type: 'string', multiple: true },
  all: { type: 'boolean' },
  since: { type: 'string' },
  refresh: { type: 'boolean' },
  reconciled: { type: 'string' }, // explicit external-effect reconciliation, bound to a run snapshot
  session: { type: 'string' },
  'dry-run': { type: 'boolean' },
  'message-file': { type: 'string' },
  into: { type: 'string' },
  vault: { type: 'string' },
  host: { type: 'string', multiple: true },
  prune: { type: 'boolean' },
  open: { type: 'boolean' },
  schedule: { type: 'boolean' },
  runs: { type: 'string', multiple: true },
  'no-global': { type: 'boolean' },
  'bootstrap-evidence': { type: 'string' },
  scenario: { type: 'string' },
  matrix: { type: 'boolean' },
  parallel: { type: 'string' },
  source: { type: 'string' },
  spec: { type: 'string' },
  body: { type: 'string' },
  option: { type: 'string', multiple: true },
  'expires-at': { type: 'string' },
  'default-on-expiry': { type: 'string' },
  callback: { type: 'string' },
  id: { type: 'string' },
  recommend: { type: 'string' },
  why: { type: 'string' },
  priority: { type: 'string' },
  effect: { type: 'string', multiple: true },
  improve: { type: 'string', multiple: true },
  ttl: { type: 'string' },
  list: { type: 'boolean' },
  clear: { type: 'boolean' },
} as const;

type OptionName = keyof typeof OPTIONS;
interface CommandUsage {
  command: string;
  audience: 'agent' | 'operator';
  positionals?: string;
  flags: readonly OptionName[];
  operatorFlags?: readonly OptionName[];
}

export const CLI_COMMAND_USAGE: readonly CommandUsage[] = [
  {
    command: 'quick',
    audience: 'agent',
    flags: [
      'goal',
      'card',
      'accept',
      'accept-timeout',
      'environment',
      'console',
      'scope',
      'risk',
      'kind',
      'size',
      'bump',
      'review-reason',
      'no-cache',
      'base',
      'repo',
      'request-ref',
      'allow-overlap',
    ],
  },
  {
    command: 'run',
    audience: 'agent',
    positionals: '<plan.json>',
    flags: ['allow-overlap', 'adopt', 'fresh'],
    operatorFlags: ['fake', 'lint-override'],
  },
  { command: 'grant', audience: 'agent', positionals: '<calls>', flags: ['reason'] },
  { command: 'retro', audience: 'agent', positionals: '<run>', flags: ['effect', 'improve'] },
  {
    command: 'plan',
    audience: 'agent',
    positionals: 'check <file> | draft <brief> <output>',
    flags: [],
    operatorFlags: ['lint-override'],
  },
  {
    command: 'debt',
    audience: 'agent',
    positionals: 'list|close <id>...',
    flags: ['repo', 'open', 'reason', 'diagnose'],
  },
  { command: 'wait', audience: 'agent', positionals: '<run>...', flags: ['timeout'] },
  { command: 'status', audience: 'agent', positionals: '<run>', flags: [] },
  { command: 'brief', audience: 'agent', positionals: '<run>', flags: [] },
  { command: 'work find', audience: 'agent', flags: ['terms-json', 'limit', 'json'] },
  { command: 'work queue', audience: 'agent', flags: ['json'] },
  { command: 'land', audience: 'agent', positionals: '<run>', flags: ['apply'] },
  {
    command: 'merge',
    audience: 'agent',
    positionals: '<task-worktree>',
    flags: ['dry-run', 'message-file', 'accept', 'into'],
  },
  { command: 'resume', audience: 'agent', positionals: '<run>', flags: ['reconciled'] },
  {
    command: 'recover',
    audience: 'agent',
    positionals: '<run>',
    flags: ['evidence', 'reconciled'],
  },
  { command: 'cancel', audience: 'agent', positionals: '<run>', flags: ['reason'] },
  {
    command: 'abandon',
    audience: 'agent',
    positionals: '<run>...',
    flags: ['mine', 'status', 'before', 'reason'],
  },
  {
    command: 'decide',
    audience: 'agent',
    positionals: '<run> approve|reject|retry',
    flags: ['pkg', 'hint', 'all-held'],
  },
  { command: 'owner', audience: 'agent', positionals: '[path|run]', flags: [] },
  { command: 'claim', audience: 'agent', positionals: '[path|run]', flags: ['takeover', 'reason'] },
  { command: 'release', audience: 'agent', positionals: '[path|run]', flags: [] },
  {
    command: 'handoff',
    audience: 'agent',
    flags: ['to', 'kind', 'title', 'body-file', 'evidence', 'severity'],
  },
  {
    command: 'broadcast',
    audience: 'agent',
    positionals: '[message] [id]',
    flags: ['ttl', 'list', 'clear'],
  },
  {
    command: 'inbox',
    audience: 'agent',
    positionals: '[accepted|rejected|done]',
    flags: ['all', 'ack', 'note', 'wait', 'timeout'],
  },
  {
    command: 'ask',
    audience: 'agent',
    positionals: '[status <id>|answer <id> <option>]',
    flags: [
      'source',
      'spec',
      'title',
      'body',
      'option',
      'risk',
      'expires-at',
      'default-on-expiry',
      'callback',
      'recommend',
      'why',
    ],
  },
  { command: 'notify', audience: 'agent', flags: ['id', 'title', 'body', 'priority'] },
  {
    command: 'job exec',
    audience: 'agent',
    flags: [
      'title',
      'request-ref',
      'card',
      'prompt-file',
      'output',
      'log',
      'role',
      'mode',
      'risk',
      'round',
      'author-model',
      'review-reason',
      'worktree',
      'base',
    ],
  },
  { command: 'jobs', audience: 'agent', flags: ['all'] },
  {
    command: 'models',
    audience: 'agent',
    positionals: '[init|offline|online|share]',
    flags: ['mode', 'kind'],
  },
  {
    command: 'report',
    audience: 'agent',
    flags: ['full', 'since'],
    operatorFlags: ['by-engine', 'baseline-days', 'review-whitelist'],
  },
  { command: 'quota', audience: 'agent', flags: [] },
  { command: 'health', audience: 'agent', flags: ['cwd', 'verbose', 'days'] },
  {
    command: 'secret',
    audience: 'operator',
    positionals: 'set|list|rm <NAME>|sync|init-op',
    flags: ['vault', 'dry-run', 'prune', 'host'],
  },
  {
    command: 'rollover',
    audience: 'agent',
    positionals: '<start|accept|wait|cancel|status|context> [token]',
    flags: ['reason', 'user', 'timeout'],
  },
  {
    command: 'intake',
    audience: 'agent',
    positionals: INTAKE_USAGE.slice('intake '.length),
    flags: ['repo'],
  },
  { command: 'reclaim', audience: 'operator', flags: ['json'] },
  { command: 'reauthorize', audience: 'operator', positionals: '<run>', flags: [] },
  { command: 'ntfy', audience: 'operator', positionals: 'pause|resume|status', flags: [] },
  {
    command: 'memory',
    audience: 'operator',
    positionals: 'propose|publish|import <file>',
    flags: [],
  },
  { command: 'usage', audience: 'operator', flags: ['since', 'repo', 'refresh'] },
  {
    command: 'console',
    audience: 'operator',
    positionals: 'start|stop|status|url',
    flags: ['open'],
  },
  { command: 'gc', audience: 'operator', flags: ['dry-run'] },
  { command: 'scratch-clean', audience: 'operator', flags: ['session', 'dry-run'] },
  { command: 'supervise-tick', audience: 'operator', flags: ['schedule', 'runs', 'no-global'] },
  { command: 'maintenance-tick', audience: 'operator', flags: [] },
  { command: 'nightly-evolve', audience: 'operator', flags: [] },
  {
    command: 'engine',
    audience: 'operator',
    positionals: ENGINE_ACTION_USAGE,
    flags: ['bootstrap-evidence', 'base', 'all', 'console', 'scenario', 'matrix', 'parallel'],
  },
  { command: 'heartbeat', audience: 'operator', flags: ['watch', 'cwd', 'all'] },
  {
    command: 'board',
    audience: 'operator',
    positionals: '[run]',
    flags: ['once', 'interval', 'limit'],
  },
  { command: 'job clean', audience: 'operator', positionals: '<id>', flags: [] },
  { command: 'export', audience: 'operator', flags: [] },
];

const optionUsage = (name: OptionName): string => {
  const option = OPTIONS[name];
  const metavar = 'metavar' in option ? option.metavar : 'v';
  const value = option.type === 'string' ? ` <${metavar}>${'multiple' in option ? '...' : ''}` : '';
  return ` [--${name}${value}]`;
};
const loadExport = createRequire(import.meta.url);
const usageLine = (entry: CommandUsage, all: boolean): string => {
  if (entry.command === 'export') {
    const { EXPORT_USAGE } = loadExport('./export') as typeof import('./export');
    return `  ${EXPORT_USAGE.replace(/^usage: superagent /, '')}`;
  }
  const flags = all ? [...entry.flags, ...(entry.operatorFlags ?? [])] : entry.flags;
  return `  ${entry.command}${entry.positionals ? ` ${entry.positionals}` : ''}${flags.map(optionUsage).join('')}`;
};
const renderUsage = (all: boolean): string =>
  [
    'usage: superagent <command> [options]',
    ...CLI_COMMAND_USAGE.filter(command => all || command.audience === 'agent').map(command =>
      usageLine(command, all)
    ),
    '  exit: 0完成 1失败 2取消 3待决 4运行 5漂移 64用法 75暂拒',
    '  --help --all',
    `  文档：${join(WETAMP, 'docs/agent.md')}`,
  ].join('\n');
export const USAGE = renderUsage(false);
export const allUsage = (): string => renderUsage(true);

export interface Args {
  _: string[];
  flags: ReturnType<typeof parse<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];
}

export const quickSize = (size = 'S') => {
  if (size !== 'S' && size !== 'M' && size !== 'L') throw new Error('quick --size must be S|M|L');
  return size;
};

/** 严格模式：未知参数直接报错，不静默忽略。 */
export function parseArgs(argv: string[]): Args {
  const { values, positionals } = parse({ args: argv, options: OPTIONS, allowPositionals: true });
  if (values.kind !== undefined) {
    const [command, subcommand] = positionals;
    if (command === 'handoff') {
      if (!(HANDOFF_KINDS as readonly string[]).includes(values.kind))
        throw new Error(`handoff --kind must be ${HANDOFF_KINDS.join('|')}`);
    } else if (command === 'quick' || (command === 'models' && subcommand === 'share')) {
      if (values.kind !== 'frontend') throw new Error('--kind must be frontend');
    } else {
      throw new Error('--kind is only supported by quick, models share, and handoff');
    }
  }
  if (positionals[0] === 'quick') quickSize(values.size);
  return { _: positionals, flags: values };
}

export function grantCommand({ _: args, flags }: Args): number {
  const raw = args[1];
  const calls = Number(raw);
  const { reason } = flags;
  if (
    args.length !== 2 ||
    Object.keys(flags).some(flag => flag !== 'reason' && flag !== 'json') ||
    !/^\d+$/.test(raw) ||
    !Number.isSafeInteger(calls) ||
    calls < 1 ||
    !reason?.trim()
  ) {
    console.error('用法：superagent grant <正安全整数> --reason "<用户原话>"');
    return EXIT_USAGE;
  }
  const sa = home().sa;
  const who = launcher(sa);
  const { derivedBy } = load('../hooks/guard.cjs') as {
    derivedBy: (
      payload: { cwd: string },
      client: NonNullable<typeof who>['client']
    ) => string | null;
  };
  if (!who?.session_id?.trim() || derivedBy({ cwd: process.cwd() }, who.client)) {
    console.error('无法确定当前元帅会话，请在自己的元帅会话中运行 superagent grant。');
    return EXIT_USAGE;
  }
  const session = who.session_id;
  const { recordInvestigationGrant } = load('../hooks/hook-state.cjs') as {
    recordInvestigationGrant: (
      home: string,
      session: string,
      calls: number,
      reason: string
    ) => number;
  };
  const used = recordInvestigationGrant(sa, session, calls, reason);
  console.log(JSON.stringify({ session, calls, used, remaining: calls - used }));
  return 0;
}

interface Broadcast {
  id: string;
  message: string;
  created_at: string;
  expires_at: string;
  cleared_at?: string;
}

export function broadcastCommand(a: Args): number {
  const file = join(home().sa, 'broadcasts.jsonl');
  const records = (): Broadcast[] => {
    try {
      return readFileSync(file, 'utf8')
        .split('\n')
        .flatMap(line => {
          try {
            const value = JSON.parse(line) as Partial<Broadcast>;
            return typeof value.id === 'string' && typeof value.message === 'string'
              ? [value as Broadcast]
              : [];
          } catch {
            return [];
          }
        });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  };
  const active = (value: Broadcast, now = Date.now()) =>
    !value.cleared_at && Date.parse(value.expires_at) > now;
  if (a.flags.list) {
    print(records().filter(value => active(value)));
    return 0;
  }
  if (a.flags.clear) {
    const id = a._[1],
      now = Date.now(),
      current = records();
    let count = 0;
    const next = current.map(value => {
      if (active(value, now) && (!id || value.id === id)) {
        count++;
        return { ...value, cleared_at: new Date(now).toISOString() };
      }
      return value;
    });
    writeFileSync(
      file,
      next.map(value => JSON.stringify(value)).join('\n') + (next.length ? '\n' : '')
    );
    print({ cleared: count, id: id || null });
    return 0;
  }
  const message = a._[1]?.trim();
  if (!message) throw new Error('broadcast <消息> | --list | --clear [id]');
  const ttl = Number(a.flags.ttl ?? 120);
  if (!Number.isFinite(ttl) || ttl <= 0)
    throw new Error('broadcast --ttl must be a positive number');
  const created = new Date(),
    value: Broadcast = {
      id: randomUUID(),
      message,
      created_at: created.toISOString(),
      expires_at: new Date(created.getTime() + ttl * 60_000).toISOString(),
    };
  appendFileSync(file, `${JSON.stringify(value)}\n`);
  print(value);
  return 0;
}

export type NtfyTickRecord = TickRecord &
  Partial<Record<'ntfy_sync' | 'ntfy_publish' | 'orca_delivery', TickStage>>;

export const superviseOwnerPath = (sa = home().sa): string => join(sa, 'supervise-owner.json');

export function superviseTickRunning(
  owner: unknown,
  now = Date.now(),
  alive = (pid: number, start: string): boolean => {
    const state = inspectProcess(pid);
    return state.state === 'online' && state.start === start;
  }
): boolean {
  if (!owner || typeof owner !== 'object') return false;
  const value = owner as Record<string, unknown>,
    age = now - (typeof value.started_at === 'string' ? Date.parse(value.started_at) : NaN);
  return (
    Number.isInteger(value.pid) &&
    typeof value.pid_start === 'string' &&
    age >= 0 &&
    age <= 600_000 &&
    alive(value.pid as number, value.pid_start)
  );
}

export const optional = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

// prettier-ignore
export const liveCallbackAsk = (asks: Asks, key: string, id: string): [string, NonNullable<Asks[string]>] | undefined => Object.entries(asks).find((entry): entry is [string, NonNullable<Asks[string]>] => !!entry[1] && entry[1].id === id && ['pending', 'unknown'].includes(entry[1].status) && (entry[0] === key || entry[1].legacy_key === key));

// prettier-ignore
export const ntfyExpiryCallback = (decision: Parameters<NonNullable<Parameters<typeof syncNtfy>[2]>>[0]): void => {
  if (decision.callback.kind !== 'ask') return;
  const asks = loadAsks(), entry = liveCallbackAsk(asks, decision.callback.key, decision.id);
  if (!entry) return;
  const [currentKey, current] = entry; current.status = 'expired'; saveAsk(asks, currentKey);
};

export const ntfyAnswerCallback =
  (
    answer: typeof answerNtfyDecision = (load('./decisions') as typeof import('./decisions'))
      .answerNtfyDecision,
    answerHeld: typeof answerHeldOwnerAsk = (load('./reclaim') as typeof import('./reclaim'))
      .answerHeldOwnerAsk
  ) =>
  async (
    decision: Parameters<Parameters<typeof syncNtfy>[0]>[0],
    option: string,
    source?: 'ntfy' | 'local'
  ) => {
    if (decision.callback.kind === 'decision') {
      await answer(decision.callback.id, option);
      return;
    }
    if (decision.callback.kind === 'external') {
      if (decision.originator)
        coord().receipt(
          decision.originator.scope,
          caller(true),
          decision.originator.identity,
          decision.id,
          `${decision.headline ?? decision.title}：${decision.options.find(item => item.id === option)?.label ?? option}${source === 'local' ? '（本地答复）' : ''}`
        );
      return;
    }
    if (decision.callback.kind === 'held') {
      const results = answerHeld(decision.callback.ref, decision.id, option),
        result = results.length ? results.join('；') : '无匹配 run',
        executed = results.some(item => item.includes(':ok:'));
      if (decision.originator)
        coord().receipt(
          decision.originator.scope,
          caller(true),
          decision.originator.identity,
          decision.id,
          `${decision.headline ?? decision.title}：${decision.options.find(item => item.id === option)?.label ?? option}${source === 'local' ? '（本地答复）' : ''}；${result}`
        );
      return { result, executed };
    }
    const callbackKey = decision.callback.key,
      asks = loadAsks(),
      entry = liveCallbackAsk(asks, callbackKey, decision.id);
    if (!entry) throw new Error('ntfy decision changed');
    const [currentKey, current] = entry;
    current.status = option;
    saveAsk(asks, currentKey);
    return undefined;
  };

export function need<T>(v: T | undefined, usage: string): T {
  if (v === undefined) throw new Error(`usage: superagent ${usage}`);
  return v;
}

export async function askCli(
  argv: string[],
  supplied: Partial<NtfyConfig> = {},
  emit: (value: unknown) => void = print
): Promise<number> {
  const a = parseArgs(argv);
  if (a._[1] === 'answer') {
    if (a._.length !== 4) throw new Error('usage: superagent ask answer <id> <option>');
    // prettier-ignore
    const result = await answerNtfyLocally(a._[2], a._[3], ntfyAnswerCallback(), supplied, ntfyExpiryCallback);
    emit({ id: a._[2], option: a._[3], source: 'local', ...result });
    return 0;
  }
  if (a._[1] === 'status') {
    if (a._.length !== 3) throw new Error('usage: superagent ask status <id>');
    const status = ntfyDecisionStatus(a._[2], supplied);
    if (!status) throw new Error('ask: unknown decision');
    emit(status);
    return 0;
  }
  if (a._.length !== 1) throw new Error('usage: superagent ask [structured flags]');
  const parseOption = (value: string): NtfyOption => {
    const [id, label, ...consequence] = value.split('=');
    if (!id || !label) throw new Error('--option must be id=label[=consequence]');
    return { id, label, ...(consequence.length ? { consequence: consequence.join('=') } : {}) };
  };
  const specPath = a.flags.spec;
  if (specPath) {
    const conflicting = [
      'source',
      'title',
      'body',
      'option',
      'expires-at',
      'default-on-expiry',
      'callback',
      'recommend',
      'why',
      'risk',
    ].find(flag => Reflect.get(a.flags, flag) !== undefined);
    if (conflicting) throw new Error(`--spec cannot be combined with --${conflicting}`);
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(specPath, 'utf8'));
    } catch (error) {
      throw new Error(`ask spec: ${(error as Error).message}`);
    }
    const id = askNtfy(
      { ...parseNtfyAskSpec(value), originator: { identity: caller(), scope: coord().scope() } },
      supplied
    );
    return publishAsk(id, supplied, emit);
  }
  const source = need(a.flags.source, 'ask --source <source>'),
    title = need(a.flags.title, 'ask --title <title>'),
    body = need(a.flags.body, 'ask --body <body>'),
    callback = need(a.flags.callback, 'ask --callback <ref>'),
    expiresAt = need(a.flags['expires-at'], 'ask --expires-at <ISO time>'),
    risk = a.flags.risk ?? 'normal';
  if (risk !== 'normal' && risk !== 'red') throw new Error('--risk must be normal or red');
  const id = askNtfy(
    {
      source,
      title,
      body,
      options: (a.flags.option ?? []).map(parseOption),
      risk,
      expires_at: expiresAt,
      default_on_expiry: a.flags['default-on-expiry'],
      callback: { kind: 'external', ref: callback },
      dedupe_key: `external:${callback}`,
      originator: { identity: caller(), scope: coord().scope() },
      ...(a.flags.recommend
        ? {
            project: source,
            headline: title,
            purpose: body,
            why: a.flags.why,
            recommend: { option: a.flags.recommend, reason: a.flags.why ?? '' },
            source: { ref: callback, initiator: source, queued_at: new Date().toISOString() },
          }
        : {}),
    },
    supplied
  );
  return publishAsk(id, supplied, emit);
}

// prettier-ignore
export function askWaitHealth(
  ids: string[],
  supplied: Partial<NtfyConfig> = {},
  tick = readJson(join(home().sa, 'tick.json')) as NtfyTickRecord | undefined,
  now = Date.now(),
  superviseRunning = superviseTickRunning(optional(() => readJson(superviseOwnerPath())), now)
): { event: string; id: string; reason: string; next: string } | undefined {
  if (!ids.length) return undefined; for (const id of ids) {
    const decision = ntfyDecisionStatus(id, supplied);
    if (!decision || decision.status === 'superseded')
      return { event: 'withdrawn', id, reason: '问询已撤回', next: `在当前对话确认选择后运行 superagent ask answer ${id} <option>` };
    if (decision.status === 'expired' || Date.parse(decision.expires_at) <= now)
      return { event: 'expired', id, reason: '问询已过期', next: '重发问询或按到期默认值继续' };
  }
  if (ntfyPauseInfo(supplied))
    return { event: 'paused', id: ids[0], reason: 'ntfy 已暂停', next: '在当前对话确认选择后运行 superagent ask answer <id> <option>' };
  if (tick?.ntfy_publish && !tick.ntfy_publish.ok && ids.some(id => ntfyDecisionStatus(id, supplied)?.delivery === 'pending'))
    return { event: 'delivery_failed', id: ids[0], reason: `问询推送失败：${tick.ntfy_publish.error ?? 'unknown'}`, next: '在当前对话确认选择后运行 superagent ask answer <id> <option>' };
  const tickAt = Date.parse(tick?.at ?? '');
  if ((!Number.isFinite(tickAt) || now - tickAt > 180_000) && !superviseRunning)
    return { event: 'tick_stale', id: ids[0], reason: 'supervise-tick 超过 3 分钟未更新', next: '改走本地答复，并恢复 supervise-tick' };
  return undefined;
}

async function publishAsk(
  id: string,
  supplied: Partial<NtfyConfig>,
  emit: (value: unknown) => void
): Promise<number> {
  let delivery: 'sent' | 'pending';
  try {
    await publishPendingNtfy(supplied);
    delivery = ntfyDeliveryStatus('decision', id, supplied);
  } catch {
    delivery = 'pending';
  }
  emit({
    id,
    status: 'pending',
    delivery,
    next: '后台运行 superagent inbox --wait --timeout 7000 等待答复（答复约 60 秒内送达）',
  });
  return 0;
}

export async function notifyCli(
  argv: string[],
  supplied: Partial<NtfyConfig> = {},
  emit: (value: unknown) => void = print
): Promise<number> {
  const a = parseArgs(argv),
    usage = 'usage: superagent notify --id <id> --title <title> --body <body>';
  if (a._.length !== 1) throw new Error(usage);
  const required = (value: string | undefined): string => {
    if (!value?.trim()) throw new Error(usage);
    return value;
  };
  const id = required(a.flags.id),
    title = required(a.flags.title),
    body = required(a.flags.body);
  const priority = Number(a.flags.priority ?? 3);
  if (!Number.isInteger(priority) || priority < 1 || priority > 5)
    throw new Error('--priority must be 1-5');
  const worker = installMode() === 'worker';
  if (worker && ntfyDeliveryStatus('alert', id, supplied) === 'sent') {
    emit({ id, delivery: 'sent' });
    return 0;
  }
  queueNtfyAlert(id, body, supplied, title, { priority, tags: ['large_blue_circle'] });
  let failure: Error | undefined;
  try {
    await publishPendingNtfy(supplied, worker);
  } catch (error) {
    failure = error instanceof Error ? error : new Error('ntfy publish failed');
  }
  const delivery = !worker && failure ? 'pending' : ntfyDeliveryStatus('alert', id, supplied);
  if (worker && delivery !== 'sent')
    throw failure ?? new Error('ntfy alert delivery pending; retry with the same --id');
  emit({ id, delivery });
  return 0;
}

export function ntfyCli(
  argv: string[],
  supplied: Partial<NtfyConfig> = {},
  emit: (value: unknown) => void = print
): number {
  const a = parseArgs(argv),
    action = a._[1];
  if (a._.length !== 2 || !['pause', 'resume', 'status'].includes(action))
    throw new Error('usage: superagent ntfy pause|resume|status');
  emit(ntfyControl(action as 'pause' | 'resume' | 'status', supplied));
  return 0;
}

const WATCHED_ROOT_FILES = new Set([
  'heartbeat.json',
  'tick.json',
  'state.db',
  'state.db-wal',
  'state.db-shm',
  'ntfy-pause.json',
  'asks.json',
]);
const IGNORED_WATCH_RE = /(?:^|\.)(?:tmp|lock|log)(?:\.|$)/;

export function watchHeartbeatDir(
  root: string,
  onChange: () => void,
  debounceMs = 180
): { close: () => void; watching: boolean } {
  const watchers: FSWatcher[] = [];
  let liveWatcher: FSWatcher | undefined,
    timer: ReturnType<typeof setTimeout> | undefined,
    closed = false,
    watching = false;
  const trigger = (): void => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (!closed) onChange();
    }, debounceMs);
  };
  const attachLive = (): boolean => {
    const liveDir = join(root, 'live');
    if (closed || liveWatcher || !existsSync(liveDir)) return false;
    try {
      liveWatcher = watch(liveDir, { persistent: false }, (_event, filename) => {
        const name = filename ?? '';
        if (!name || !IGNORED_WATCH_RE.test(name)) trigger();
      });
      liveWatcher.on('error', () => undefined);
      watchers.push(liveWatcher);
      return true;
    } catch {
      return false;
    }
  };
  try {
    const rootWatcher = watch(root, { persistent: false }, (_event, filename) => {
      const name = filename ?? '';
      if (name === 'live') {
        if (!liveWatcher && attachLive()) trigger();
        return;
      }
      if (!name || (!IGNORED_WATCH_RE.test(name) && WATCHED_ROOT_FILES.has(name))) trigger();
    });
    rootWatcher.on('error', () => undefined);
    watchers.push(rootWatcher);
    watching = true;
  } catch {
    /* Fall back safely to 60s timer when fs.watch is unavailable. */
  }
  attachLive();
  return {
    watching,
    close: () => {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const item of watchers)
        try {
          item.close();
        } catch {
          /* ignore */
        }
      watchers.length = 0;
      liveWatcher = undefined;
    },
  };
}

const canonicalPath = (value: string): string => {
  try {
    return realpathSync(value);
  } catch {
    return resolve(value);
  }
};
export function defaultHeartbeatAllRoots(saHome = home().sa, wetampDir = WETAMP): string[] {
  let engineRoot = join(wetampDir, '..');
  try {
    engineRoot = dirname(repoScope(wetampDir).id);
  } catch {
    /* non-git fallback */
  }
  return [canonicalPath(engineRoot), canonicalPath(join(saHome, 'orca-board'))];
}

export async function heartbeatCli(argv: string[]): Promise<number> {
  const a = parseArgs(argv);
  if (a._.length !== 1 || (a.flags.all && a.flags.cwd))
    throw new Error('usage: superagent heartbeat [--watch] [--cwd <absolute-path>|--all]');
  const { allMarshals, cwdFilter, panelModel, renderPanel } = load(
    './panel'
  ) as typeof import('./panel');
  const { commanderActivity, filterCleanedLostJobWaiting, queueTickStaleAlert } = load(
    './heartbeat'
  ) as typeof import('./heartbeat');
  let filter = allMarshals;
  let scopeLabel = '全部项目';
  if (!a.flags.all) {
    let cwd = a.flags.cwd;
    if (!cwd) {
      const allRoots = defaultHeartbeatAllRoots();
      if (!allRoots.includes(canonicalPath(process.cwd()))) {
        const git = Bun.spawnSync(['git', 'rev-parse', '--show-toplevel'], {
          cwd: process.cwd(),
          stdout: 'pipe',
          stderr: 'pipe',
        });
        if (git.exitCode !== 0)
          throw new Error('heartbeat: current directory is not inside a git repository');
        const top = git.stdout.toString().trim();
        if (!allRoots.includes(canonicalPath(top))) cwd = top;
      }
    }
    if (cwd) {
      filter = cwdFilter(cwd);
      scopeLabel = basename(cwd);
    }
  }
  const readActivity = () => commanderActivity(home().sa, Date.now());
  const readHeartbeat = (): Heartbeat | undefined => {
    const root = home().sa;
    const value = readJson(join(root, 'heartbeat.json')) as Heartbeat | undefined;
    if (!value) return;
    value.marshals = value.marshals.map(marshal => ({
      ...marshal,
      waiting: filterCleanedLostJobWaiting(root, marshal.waiting),
    }));
    return value;
  };
  const readModel = (activity = readActivity()) => {
    const pause = ntfyPauseInfo(),
      pauseCwd =
        pause?.by && 'cwd' in pause.by && typeof pause.by.cwd === 'string'
          ? basename(pause.by.cwd)
          : undefined;
    return panelModel(
      readHeartbeat(),
      readJson(join(home().sa, 'tick.json')) as TickRecord | undefined,
      Date.now(),
      filter,
      scopeLabel,
      pause
        ? { at: pause.at, by: pause.by && pauseCwd ? `${pause.by.client} ${pauseCwd}` : null }
        : undefined,
      activity
    );
  };
  const draw = (activity = readActivity()): string =>
    renderPanel(
      readHeartbeat(),
      readJson(join(home().sa, 'tick.json')) as TickRecord | undefined,
      Date.now(),
      filter,
      process.stdout.columns || 100,
      process.stdout.isTTY,
      scopeLabel,
      activity
    );
  if (!a.flags.watch) {
    console.log(draw());
    return 0;
  }
  const startedEngine = currentEngineSnapshot();
  let queuedTickAlert: string | undefined;
  const notifyTickStale = async (model: ReturnType<typeof readModel>): Promise<void> => {
    const previous = queuedTickAlert;
    queuedTickAlert = queueTickStaleAlert(model.health.stale, previous, alert => {
      queueNtfyAlert(
        alert.id,
        `${'━'.repeat(14)}\n要你做：重启 supervise-tick\n${'━'.repeat(14)}\n▍发生了什么\n引擎巡检已停 ${String(alert.minutes)} 分钟\n${'─'.repeat(14)}\n▍影响\nrun 状态、回收与通知无法持续更新\n${'─'.repeat(14)}\n▍已自动尝试\n已由 heartbeat 检测并发出告警\n${'─'.repeat(14)}\n▍怎么处理\n${alert.message}\n${'─'.repeat(14)}\n▍证据\n${join(home().sa, 'tick.json')}`,
        {},
        `引擎巡检停摆 ${String(alert.minutes)} 分钟`,
        { priority: 4, tags: ['red_circle'] }
      );
    });
    if (queuedTickAlert && ntfyDeliveryStatus('alert', queuedTickAlert) === 'pending')
      await publishPendingNtfy();
  };
  if (process.stdout.isTTY) {
    const [{ createElement }, { renderToString }, { HeartbeatFrame }] = await Promise.all([
      import('react'),
      import('ink'),
      import('./board/HeartbeatView'),
    ]);
    const quota = (): string | undefined => relayQuota().quota;
    let resolveExit: (code: number) => void = () => undefined;
    const exited = new Promise<number>(resolve => {
      resolveExit = resolve;
    });
    let model = readModel();
    await notifyTickStale(model);
    let fingerprint = JSON.stringify(model);
    let quotaValue = quota();
    const screen = openTerminalScreen({
      input: process.stdin,
      output: process.stdout,
      signals: process,
      onExit: resolveExit,
    });
    const render = (): void => {
      const width = process.stdout.columns || 100;
      screen.render(
        renderToString(
          createElement(HeartbeatFrame, {
            model,
            quota: quotaValue,
            now: Date.now(),
            width,
            rows: process.stdout.rows || 30,
          }),
          { columns: width }
        )
      );
    };
    const refresh = (): void => {
      const next = readModel();
      void notifyTickStale(next).catch((error: unknown) => {
        console.error(
          `heartbeat tick alert failed: ${error instanceof Error ? error.message : String(error)}`
        );
      });
      const serialized = JSON.stringify(next);
      if (serialized === fingerprint) return;
      model = next;
      fingerprint = serialized;
      render();
    };
    const refreshQuota = (): void => {
      const next = quota();
      if (next === quotaValue) return;
      quotaValue = next;
      render();
    };
    const resize = (): void => {
      render();
    };
    process.stdout.on('resize', resize);
    render();
    const watcher = watchHeartbeatDir(home().sa, refresh);
    const dataTimer = setInterval(refresh, 60_000);
    const clockTimer = setInterval(render, 500);
    const quotaTimer = setInterval(refreshQuota, 300_000);
    const promotionTimer = setInterval(() => {
      const code = heartbeatEngineExitCode(startedEngine);
      if (code) resolveExit(code);
    }, 15_000);
    try {
      return await exited;
    } finally {
      watcher.close();
      clearInterval(dataTimer);
      clearInterval(clockTimer);
      clearInterval(quotaTimer);
      clearInterval(promotionTimer);
      process.stdout.off('resize', resize);
      screen.close();
    }
  }
  let resolveStop: (value: 'stop') => void = () => undefined;
  const interrupted = new Promise<'stop'>(resolve => {
    resolveStop = resolve;
  });
  const stop = (): void => {
    resolveStop('stop');
  };
  process.once('SIGINT', stop);
  let wake: (() => void) | undefined;
  const watcher = watchHeartbeatDir(home().sa, () => {
    wake?.();
  });
  try {
    for (;;) {
      const activity = readActivity();
      await notifyTickStale(readModel(activity));
      process.stdout.write(`\x1b[2J\x1b[H${draw(activity)}\n`);
      let fallback: ReturnType<typeof setTimeout> | undefined;
      const nextTick = new Promise<'tick'>(resolve => {
        wake = () => {
          resolve('tick');
        };
        fallback = setTimeout(() => {
          resolve('tick');
        }, 60_000);
      });
      const outcome = await Promise.race([nextTick, interrupted]);
      wake = undefined;
      if (fallback) clearTimeout(fallback);
      if (outcome === 'stop') break;
      const exit = heartbeatEngineExitCode(startedEngine);
      if (exit) return exit;
    }
  } finally {
    watcher.close();
    process.removeListener('SIGINT', stop);
  }
  return 0;
}

export function heartbeatEngineExitCode(
  started: string | undefined,
  current: () => string | undefined = currentEngineSnapshot
): number {
  if (!started) return 0;
  const resolved = current();
  if (!resolved || resolved === started) return 0;
  return (load('./board/App') as typeof import('./board/App')).ENGINE_CHANGED;
}

const drain = (stream: NodeJS.WriteStream): Promise<void> =>
  new Promise((resolve, reject) => {
    const failed = (error: Error): void => {
      reject(error);
    };
    stream.once('error', failed);
    stream.end(() => {
      stream.off('error', failed);
      resolve();
    });
  });

export async function exitCli(code: number): Promise<never> {
  await Promise.allSettled([drain(process.stdout), drain(process.stderr)]);
  process.exit(code);
}

// prettier-ignore
export async function mergeCli(argv: string[]): Promise<number> {
  const { _: [, source, ...extra], flags } = parseArgs(argv);
  const allowed = ['dry-run', 'message-file', 'accept', 'into', 'json'];
  if (!source || extra.length || Object.keys(flags).some(flag => !allowed.includes(flag))) {
    print({ status: 'rejected', reason: 'usage', next_action: 'superagent merge <task-worktree> --dry-run' });
    return EXIT_USAGE;
  }
  assertEngineAccess(argv);
  const who = caller();
  const native = new Map<string, RunView>();
  const result = await mergeTask(source, {
    dryRun: flags['dry-run'], messageFile: flags['message-file'], into: flags.into, accept: flags.accept,
  }, {
    home: home().sa,
    ledgers,
    canMerge: path => {
      const owner = coord().owner(repoScope(path));
      return owner.conflicts.length === 0 && (!owner.owner || same(owner.owner, who));
    },
    state: l => {
      const run = getRun(l.archon_run_id, l.repo);
      native.set(run.id, run);
      return ['pending', 'running', 'paused'].includes(run.status) ? run.status : classifyRun(l, run).state;
    },
    receipts: l => archonRunIds(l).flatMap(id => {
      let run: RunView;
      try { run = native.get(id) ?? getRun(id, l.repo); } catch { return []; }
      const dir = run.output_root && confined(l, artifactsOf(run));
      return dir ? [...new Bun.Glob('publish-*.json').scanSync({ cwd: dir })]
        .flatMap(file => confined(l, join(dir, file)) ?? []) : [];
    }),
    plan: l => confined(l, join(l.gen_dir, 'plan.json')),
    orca: (load('./orca') as typeof import('./orca')).syncOrcaMerge,
  });
  print(result.value);
  return result.exit;
}

export async function runSuperviseTickCli(
  refresh = async (): Promise<unknown> => (await import('./web/server')).refreshConsole(),
  sync = async (snapshot: Snapshot): Promise<unknown> =>
    (await import('./orca')).syncOrca(snapshot),
  mode: TickMode = {},
  load?: () => Promise<Snapshot>,
  reclaimTask = reclaimTick,
  startMaintenance: () => unknown = Bun.main === join(import.meta.dir, 'cli.ts')
    ? launchMaintenance
    : () => undefined,
  syncDecisions?: () => ReturnType<typeof syncDecisionChannel>,
  publishDecisions = publishPendingNtfy,
  refreshHealth = refreshClaudeHealth,
  runActions = tickOutput
): Promise<number> {
  let tickLoader: ReturnType<typeof createLoader> | undefined;
  const loadTick = (limit: number) => (tickLoader ??= createLoader())(limit);
  load ??= () => loadTick(20);
  syncDecisions ??= () => syncDecisionChannel({}, () => loadCurrentDecisions(loadTick));
  const errors: string[] = [];
  const stages = {} as Omit<NtfyTickRecord, 'at'>;
  const result = async (
    stage: keyof typeof stages,
    run: () => unknown,
    errorLabel: string = stage
  ): Promise<unknown> => {
    const started = Date.now();
    try {
      const value = await run();
      stages[stage] = {
        ok: true,
        duration_ms: Date.now() - started,
        ...(value && typeof value === 'object' && 'skipped' in value
          ? { skipped: String(value.skipped) }
          : {}),
      };
      return value;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      stages[stage] = { ok: false, duration_ms: Date.now() - started, error };
      errors.push(`${errorLabel} failed: ${error}`);
      return undefined;
    }
  };
  if (!mode.noGlobal) await result('reclaim', reclaimTask);
  else stages.reclaim = { ok: true, duration_ms: 0, skipped: 'no-global' };
  await result(
    'console',
    () => (mode.noGlobal ? { skipped: 'no-global' } : refresh()),
    'console refresh'
  );
  let output: Record<string, unknown> = {};
  await result('ntfy_sync', async () => {
    if (mode.noGlobal) return { skipped: 'no-global' };
    const synced = await syncDecisions();
    if (synced.failed) throw new Error(`ntfy callback failures: ${String(synced.failed)}`);
    return synced;
  });
  const exit =
    ((await result('actions', () => runActions(mode, value => (output = value)))) as
      | number
      | undefined) ?? 1;
  await result(
    'failover',
    () => {
      if (mode.noGlobal) return { skipped: 'no-global' };
      refreshHealth();
      return claudeCommanderFailover();
    },
    'commander failover'
  );
  let snapshot: Snapshot | undefined;
  if (!mode.noGlobal)
    snapshot = (await result('collect', async () => {
      const value = await load();
      value.general = collectGenerals(value);
      return value;
    })) as Snapshot | undefined;
  else stages.collect = { ok: true, duration_ms: 0, skipped: 'no-global' };
  if (snapshot)
    await result('publish', () => {
      const path = join(home().sa, 'heartbeat.json'),
        now = Date.now();
      const next = Object.assign(
        heartbeat(snapshot, cockpit(snapshot, now), now, who => presence(who, home().sa)),
        {
          held_runs: snapshot.rows
            .filter(row => row.state.startsWith('held:'))
            .map(row => row.run_id),
        }
      );
      let previous: Heartbeat | undefined;
      try {
        previous = readJson(path) as Heartbeat | undefined;
      } catch {
        /* corrupt cache is replaced */
      }
      const changed = shouldWriteHeartbeat(previous, next, now);
      if (changed) writeAtomic(path, JSON.stringify(next, null, 2) + '\n');
      return changed ? undefined : { skipped: 'unchanged' };
    });
  else
    stages.publish = {
      ok: true,
      duration_ms: 0,
      skipped: mode.noGlobal ? 'no-global' : 'collect-failed',
    };
  await result('ntfy_publish', () =>
    mode.noGlobal ? { skipped: 'no-global' } : publishDecisions()
  );
  if (exit)
    stages.actions = {
      ok: false,
      duration_ms: stages.actions?.duration_ms ?? 0,
      error: 'tick actions failed',
    };
  await result(
    'orca',
    async () => {
      if (mode.noGlobal) return { skipped: 'no-global' };
      const synced = snapshot ? await sync(snapshot) : { skipped: 'collect-failed' };
      if (synced && typeof synced === 'object' && 'error' in synced)
        throw new Error(String(synced.error));
      return synced;
    },
    'orca sync'
  );
  await result('orca_delivery', () =>
    mode.noGlobal ? { skipped: 'no-global' } : syncOrcaDeliveries()
  );
  const details = ['actions', 'gc', 'scratch'].flatMap(key =>
    Array.isArray(output[key])
      ? (output[key] as Record<string, unknown>[]).filter(item => item.action !== 'none')
      : []
  );
  const global = output.global as { gc_ms?: unknown } | undefined;
  const unavailable = output.unavailable as { count?: number } | undefined;
  const gcMs =
    typeof output.gc_ms === 'number'
      ? output.gc_ms
      : typeof global?.gc_ms === 'number'
        ? global.gc_ms
        : undefined;
  if (!mode.noGlobal)
    writeAtomic(
      join(home().sa, 'tick.json'),
      JSON.stringify({ at: new Date().toISOString(), ...stages }, null, 2) + '\n'
    );
  if (!mode.noGlobal)
    try {
      startMaintenance();
    } catch (e) {
      const record = {
        at: new Date().toISOString(),
        maintenance: {
          ok: false,
          duration_ms: 0,
          error: e instanceof Error ? e.message : String(e),
        },
      };
      writeAtomic(join(home().sa, 'maintenance.json'), JSON.stringify(record, null, 2) + '\n');
    }
  console.log(
    JSON.stringify({
      heartbeat: new Date().toISOString(),
      action_count: details.length,
      error_count: details.filter(item => item.ok === false).length + errors.length,
      ...(gcMs === undefined ? {} : { gc_ms: gcMs }),
      ...(Array.isArray(output.groups) ? { groups: output.groups } : {}),
      ...(typeof unavailable?.count === 'number' && unavailable.count > 0 ? { unavailable } : {}),
      ...(details.length ? { details } : {}),
      ...(errors.length ? { errors } : {}),
    })
  );
  return exit;
}

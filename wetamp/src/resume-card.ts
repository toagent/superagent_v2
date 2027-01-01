import { engineDateTime } from './config';
import {
  createReadStream,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { runStatuses } from './archon';
import { coord } from './coord';
import {
  filterCleanedLostJobWaiting,
  responsibilities,
  type Heartbeat,
  type Responsibility,
} from './heartbeat';
import { loadLedger } from './ledger';
type Client = 'claude' | 'codex' | 'grok';
type Payload = Partial<Record<'session_id' | 'transcript_path', string>>;
type Quote = Record<'at' | 'text', string> & Partial<Record<'reply', string>>;
type Run = Record<'run_id' | 'status', string>;
type Json = Record<string, unknown>;
const { isOrca } = createRequire(import.meta.url)('../hooks/orca-env.cjs') as {
  isOrca: (env: NodeJS.ProcessEnv) => boolean;
};
export const waitingRuns = (sessionId: string, runs = coord().unfinishedRuns(sessionId)): Run[] =>
  runs.filter(run => run.status === 'running' || run.status === 'pending');
// prettier-ignore
export function waitingAsks(
  sessionId: string,
  now = Date.now(),
  statePath = join(process.env.SUPERAGENT_HOME ?? join(homedir(), '.superagent'), 'ntfy/state.json')
): { id: string; title: string; waited_ms: number | null }[] {
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      decisions?: Record<string, Record<string, unknown>>;
    };
    return Object.values(state.decisions ?? {}).flatMap(decision => {
      const originator = objectOf(objectOf(decision.originator).identity),
        title = decision.headline ?? decision.title,
        started = timestampOf(decision.created_at ?? objectOf(decision.source).queued_at);
      return decision.status === 'pending' &&
        typeof decision.expires_at === 'string' &&
        Date.parse(decision.expires_at) > now &&
        originator.session_id === sessionId &&
        typeof decision.id === 'string' &&
        typeof title === 'string'
        ? [{ id: decision.id, title, waited_ms: started === null ? null : Math.max(0, now - started) }]
        : [];
    });
  } catch {
    return [];
  }
}
type LiveStates = (items: Responsibility[]) => Map<string, string | Error>;
const liveStates: LiveStates = items => {
  const statuses = runStatuses();
  if (!statuses) throw new Error('live run statuses unavailable');
  return new Map(
    items.map(item => {
      try {
        const ledger = loadLedger(item.id);
        // prettier-ignore
        return [item.id, ledger.rejected ? 'abandoned' : (statuses.get(ledger.archon_run_id) ?? new Error('run status missing'))];
      } catch (error) {
        return [item.id, error as Error];
      }
    })
  );
};
export function responsibilityList(
  sessionId: string,
  readStates: LiveStates = liveStates
): Responsibility[] {
  try {
    const root = process.env.SUPERAGENT_HOME ?? join(homedir(), '.superagent');
    const heartbeat = JSON.parse(readFileSync(join(root, 'heartbeat.json'), 'utf8')) as Heartbeat;
    const items = filterCleanedLostJobWaiting(
      root,
      heartbeat.marshals.flatMap(m =>
        m.owner !== 'unknown' && m.owner.session_id === sessionId
          ? responsibilities(heartbeat, m.owner)
          : []
      )
    );
    const retro = existsSync(join(root, 'runs'))
      ? readdirSync(join(root, 'runs')).flatMap(file => {
          try {
            const ledger = JSON.parse(readFileSync(join(root, 'runs', file), 'utf8')) as {
              run_id?: string;
              gen_dir?: string;
              started_at?: string;
              controller?: { session_id?: string };
              retro_required?: boolean;
              retro?: unknown;
            };
            if (
              !ledger.retro_required ||
              ledger.retro ||
              ledger.controller?.session_id !== sessionId ||
              !ledger.run_id
            )
              return [];
            if (typeof ledger.gen_dir === 'string' && ledger.gen_dir) {
              try {
                const engine = JSON.parse(
                  readFileSync(join(ledger.gen_dir, 'engine.json'), 'utf8')
                ) as { fake?: unknown } | null;
                if (engine?.fake === true) return [];
              } catch {
                // 缺少或损坏的 engine.json 不影响普通待复盘账本
              }
            }
            return [
              {
                id: ledger.run_id,
                kind: 'run' as const,
                since: ledger.started_at,
                what: 'run 终态',
                code: 'retro_pending',
                waiting_for: '待复盘',
                waited_s: 0,
                next: `superagent retro ${ledger.run_id} --effect … --improve …`,
              },
            ];
          } catch {
            return [];
          }
        })
      : [];
    let states: Map<string, string | Error>;
    try {
      states = readStates([...items.filter(item => item.kind === 'run'), ...retro]);
    } catch (error) {
      states = new Map(items.map(item => [item.id, error as Error]));
    }
    return [
      ...items.flatMap(item => {
        if (item.kind !== 'run') return [item];
        const state = states.get(item.id) ?? new Error('run status missing');
        if (state instanceof Error)
          return [{ ...item, waiting_for: `${item.waiting_for}（状态未确认）` }];
        if (['completed', 'cancelled', 'abandoned'].includes(state)) return [];
        return ['running', 'pending'].includes(state) && item.code !== 'coordination_pending'
          ? []
          : [item];
      }),
      ...retro.filter(item => {
        const state = states.get(item.id);
        return (
          typeof state === 'string' &&
          ['completed', 'cancelled', 'abandoned', 'failed'].includes(state)
        );
      }),
    ];
  } catch {
    return [];
  }
}
const bytes = (s: string): number => Buffer.byteLength(s);
const chars = (s: string): string[] =>
  Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s), x => x.segment);
const fitBytes = (s: string, limit: number): string => {
  const parts = chars(s);
  while (bytes(parts.join('')) > limit) parts.pop();
  return parts.join('');
};
const head = (s: string, limit: number): string => chars(s).slice(0, limit).join('');
const tail = (s: string, limit: number): string => chars(s).slice(-limit).join('');
const objectOf = (v: unknown): Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {};
const textOf = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v)) return '';
  return v
    .flatMap(value => {
      const x = objectOf(value);
      return x.type === 'text' && typeof x.text === 'string' ? [x.text] : [];
    })
    .join('');
};
const envOr = (key: string, fallback: string): string => {
  const value = process.env[key];
  return value !== undefined && value !== '' ? value : fallback;
};
const timestampOf = (v: unknown): number | null => {
  const value = typeof v === 'string' ? new Date(v).valueOf() : NaN;
  return Number.isNaN(value) ? null : value;
};
const timeOf = (v: unknown): string => {
  const value = timestampOf(v);
  if (value === null) return '-- --:--';
  return engineDateTime(value).slice(5, 16);
};
function safePath(payload: Payload, client: Client): string | null {
  try {
    if (!payload.session_id || !payload.transcript_path) return null;
    const base = envOr(
        client === 'claude' ? 'CLAUDE_CONFIG_DIR' : client === 'grok' ? 'GROK_HOME' : 'CODEX_HOME',
        join(homedir(), client === 'claude' ? '.claude' : client === 'grok' ? '.grok' : '.codex')
      ),
      roots =
        client === 'grok'
          ? [join(base, 'sessions'), join(base, 'agent-host', 'sessions')]
          : [join(base, client === 'claude' ? 'projects' : 'sessions')];
    const file = realpathSync(payload.transcript_path),
      suffix = client === 'codex' ? `-${payload.session_id}.jsonl` : `${payload.session_id}.jsonl`;
    const inside = roots.some(candidate => {
        try {
          const rel = relative(realpathSync(candidate), file);
          return rel !== '..' && !rel.startsWith(`..${sep}`);
        } catch {
          return false;
        }
      }),
      named =
        file.endsWith(`${client === 'codex' ? '' : sep}${suffix}`) ||
        (client === 'grok' && file.endsWith(`${sep}${payload.session_id}${sep}transcript.jsonl`));
    return statSync(file).isFile() && inside && named ? file : null;
  } catch {
    return null;
  }
}
async function facts(path: string, client: Client): Promise<[number, number | null, Quote[]]> {
  let count = 0,
    lastCompactAt: number | null = null,
    assistant = '';
  const quotes: Quote[] = [];
  const mark = (at: unknown): void => {
    count++;
    lastCompactAt = timestampOf(at);
  };
  const add = (text: string, at: unknown): void => {
    quotes.push({
      at: timeOf(at),
      text,
      ...(chars(text).length < 20 && assistant ? { reply: tail(assistant, 200) } : {}),
    });
  };
  const input = createReadStream(path);
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!/(?:user|assistant|UserMessage|AgentMessage|compact)/.test(line)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    const x = objectOf(parsed);
    let kind: unknown,
      content = '',
      allowed = true;
    if (client === 'claude' || client === 'grok') {
      if (x.type === 'system' && x.subtype === 'compact_boundary') mark(x.timestamp);
      kind = client === 'grok' ? (x.role ?? x.type) : x.type;
      content = textOf(objectOf(x.message).content ?? (client === 'grok' ? x.content : undefined));
      allowed =
        !('toolUseResult' in x) &&
        x.isMeta !== true &&
        x.isCompactSummary !== true &&
        !/^<[^>]+>/.test(content);
    } else {
      if (x.type === 'compacted') mark(x.timestamp);
      const payload = objectOf(x.payload),
        item =
          x.type === 'event_msg' && payload.type === 'item_completed' ? objectOf(payload.item) : {};
      kind = item.type;
      content = textOf(item.content);
    }
    if (kind === 'assistant' || kind === 'AgentMessage') assistant = content || assistant;
    if ((kind === 'user' || kind === 'UserMessage') && allowed && content)
      add(content, x.timestamp);
  }
  return [count, lastCompactAt, quotes];
}
function quoteLines(quotes: Quote[], path: string): string[] {
  const render = (q: Quote): string =>
    `${q.at} ${head(q.text, 300)}${q.reply ? `\n  ↳ 回应：${q.reply}` : ''}`;
  const all = quotes.map(render);
  if (bytes(all.join('\n')) <= 4096) return all;
  const first = all.slice(0, 3),
    latest = all.slice(3);
  const result = (): string[] => [
    ...first,
    `省略 ${String(all.length - first.length - latest.length)} 条，见 ${path}`,
    ...latest,
  ];
  while (latest.length && bytes(result().join('\n')) > 4096) latest.shift();
  return result();
}
export async function resumeCard(
  p: Payload,
  client: Client,
  runs?: Run[],
  now = Date.now(),
  env = process.env
): Promise<string | null> {
  const path = safePath(p, client);
  if (!path || !p.session_id) return null;
  const [onDisk, lastCompactAt, quotes] = await facts(path, client),
    count = onDisk + Number(lastCompactAt === null || Math.abs(now - lastCompactAt) > 120_000),
    lines = [`【复位卡·第 ${String(count)} 次压缩】以下为磁盘事实，与压缩摘要冲突时以此为准`];
  if (count >= 1)
    lines.push(
      isOrca(env)
        ? '建议换会话：在任务栈写好断点并补齐「接手必读」「在途」「已核实与更正」三节（无内容写「无」），然后执行 superagent rollover start，按输出在后台运行 superagent rollover wait 后结束本轮。'
        : '建议换会话：在任务栈写好断点并把状态改为「被中断」（没有任务栈先 tasks.sh new <slug>），然后新开会话执行 tasks.sh list，再 tasks.sh adopt <列表中的会话目录名> 接手。'
    );
  const active = runs ?? coord().unfinishedRuns(p.session_id);
  const asks = waitingAsks(p.session_id, now);
  // prettier-ignore
  lines.push(
    '未结束 run：',
    ...(active.length ? active.map(r => `${r.run_id} ${r.status}`) : ['（无）']),
    '待答复问询：',
    ...(asks.length ? [...asks.map(ask => `${ask.id} ${ask.title}（已等 ${ask.waited_ms === null ? '时长未知' : `${String(Math.floor(ask.waited_ms / 60_000))} 分钟`}）`), '继续等待：superagent inbox --wait --timeout 7000'] : ['（无）']),
    '用户原话：',
    ...quoteLines(quotes, path)
  );
  return fitBytes(lines.join('\n'), 6144);
}
if (import.meta.main) {
  const payload = JSON.parse(await Bun.stdin.text()) as Payload,
    mode = process.argv[2];
  if (mode === 'waiting') {
    const session = payload.session_id ?? '';
    process.stdout.write(
      `${JSON.stringify({
        responsibilities: responsibilityList(session),
        runs: waitingRuns(session),
        asks: waitingAsks(session),
      })}\n`
    );
    process.exit(0);
  }
  if (mode === 'waiting-runs') {
    process.stdout.write(`${JSON.stringify(waitingRuns(payload.session_id ?? ''))}\n`);
    process.exit(0);
  }
  if (mode === 'waiting-asks') {
    process.stdout.write(`${JSON.stringify(waitingAsks(payload.session_id ?? ''))}\n`);
    process.exit(0);
  }
  if (mode === 'responsibilities') {
    process.stdout.write(`${JSON.stringify(responsibilityList(payload.session_id ?? ''))}\n`);
    process.exit(0);
  }
  const context = await resumeCard(payload, mode as Client);
  if (context) {
    const output = {
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
  }
}

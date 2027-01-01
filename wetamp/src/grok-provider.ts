import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import {
  collectCredentialValues,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import { terminateTree } from '@archon/paths/plugin-process';
import {
  buildProviderSubprocessEnv,
  toolCallSchema,
  truncateToolOutput,
  type IAgentProvider,
  type MessageChunk,
  type ProviderCapabilities,
  type ResultChunk,
} from '@archon/provider-contract';
import { grokGuardCommand, grokGuardPath, grokHooksFile } from './install-hooks';

export const grokCapabilities: ProviderCapabilities = {
  backgroundWork: 'unobserved',
  sessionResume: false,
  containerExec: false,
  mcp: false,
  hooks: true,
  skills: false,
  plugins: false,
  agents: false,
  nativeTools: false,
  toolRestrictions: false,
  envInjection: true,
  sandbox: false,
  settingSources: false,
  costControl: false,
  costReporting: false,
  tokenReporting: true,
  resolvedModelReporting: true,
  turnCountReporting: false,
  effortControl: true,
  fallbackModel: false,
  structuredOutput: 'enforced',
  requiresAllPropertiesRequired: false,
};

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;
const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

function managedHook(path: string, env: NodeJS.ProcessEnv, home: string): boolean {
  try {
    const stateHome = env.XDG_STATE_HOME === '' ? undefined : env.XDG_STATE_HOME;
    const ledger = join(stateHome ?? join(home, '.local/state'), 'superagent/install.json');
    let wetamp: string | undefined;
    try {
      const installed = object(JSON.parse(readFileSync(ledger, 'utf8')));
      wetamp = text(installed?.wetamp);
      if (installed?.installer !== 'superagent_v2' || !wetamp || !isAbsolute(wetamp)) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    if (!statSync(grokGuardPath(wetamp), { throwIfNoEntry: false })?.isFile()) return false;
    const doc = object(JSON.parse(readFileSync(path, 'utf8')));
    const group = object(doc?.superagent) ?? object(doc?.hooks);
    if (group?.enabled !== undefined && group.enabled !== true) return false;
    const entries = group?.PreToolUse;
    return (
      Array.isArray(entries) &&
      entries.some(raw => {
        const entry = object(raw);
        if (!entry || entry.enabled === false) return false;
        const { matcher } = entry;
        return (
          (matcher === undefined || matcher === '' || matcher === '*' || matcher === '.*') &&
          Array.isArray(entry.hooks) &&
          entry.hooks.some(rawHook => {
            const hook = object(rawHook);
            return (
              hook?.enabled !== false &&
              hook?.type === 'command' &&
              hook.command === grokGuardCommand(wetamp)
            );
          })
        );
      })
    );
  } catch {
    return false;
  }
}

export function grokLaunch(
  cwd: string,
  env: NodeJS.ProcessEnv,
  config: { executable?: string; hooksPath?: string } = {}
) {
  const home = (env.HOME === '' ? undefined : env.HOME) ?? homedir();
  const hooksPath = config.hooksPath ?? grokHooksFile(home, env);
  const executable = Bun.which(config.executable ?? 'grok', { PATH: env.PATH ?? '', cwd });
  if (!executable) return { problem: '找不到 grok 可执行文件' } as const;
  if (!isAbsolute(hooksPath) || !managedHook(hooksPath, env, home))
    return { problem: 'grok hooks.json 缺少匹配且启用的 superagent PreToolUse 命令' } as const;
  return { executable, env } as const;
}

export function grokArgs(
  model: string,
  extra: string[] = [],
  options?: { effort?: string; jsonSchema?: unknown }
): string[] {
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--model',
    model,
    '--permission-mode',
    'bypassPermissions',
    '--no-subagents',
    '--no-memory',
  ];
  if (options?.effort) args.push('--reasoning-effort', options.effort);
  if (options?.jsonSchema !== undefined)
    args.push('--json-schema', JSON.stringify(options.jsonSchema));
  return [...args, ...extra];
}

export const grokInput = (prompt: string): string => `${prompt}\n`;

function usage(value: unknown): ResultChunk['tokens'] {
  const u = object(value);
  const input = count(u?.input_tokens ?? u?.inputTokens) ?? 0;
  const output = count(u?.output_tokens ?? u?.outputTokens) ?? 0;
  const read = count(u?.cache_read_input_tokens ?? u?.cacheReadInputTokens);
  const write = count(u?.cache_creation_input_tokens ?? u?.cacheCreationInputTokens);
  return {
    input: input + (read ?? 0) + (write ?? 0),
    output,
    ...(read === undefined ? {} : { cacheRead: read }),
    ...(write === undefined ? {} : { cacheWrite: write }),
  };
}

const failure = (
  classification: NonNullable<ResultChunk['failure']>['class'],
  evidence: string,
  retries?: number
): ResultChunk => ({
  type: 'result',
  isError: true,
  failure: { class: classification, evidence, ...(retries === undefined ? {} : { retries }) },
});

function retryClass(message: string): NonNullable<ResultChunk['failure']>['class'] {
  if (/quota|rate.?limit|credit|billing|exhausted/i.test(message)) return 'quota_exhausted';
  if (/auth|login|config|model|parameter|invalid/i.test(message)) return 'misconfigured';
  if (/503|timeout|temporar|unavailable|network|overload/i.test(message)) return 'transient';
  return 'unknown';
}

export async function* runGrok(
  executable: string,
  args: string[],
  prompt: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: Parameters<IAgentProvider['sendQuery']>[3],
  job?: {
    spawned: (pid: number) => void;
    init?: (id: string, model: string) => void;
  }
): AsyncGenerator<MessageChunk> {
  const signal = options?.abortSignal;
  signal?.throwIfAborted();
  const redact = (value: string) =>
    redactCredentialValues(value, collectCredentialValues(env, options?.protectedEnvKeys));
  let child;
  try {
    child = Bun.spawn([executable, ...args], {
      cwd,
      env,
      detached: true,
      stdin: new Blob([grokInput(prompt)]),
      stderr: 'pipe',
    });
  } catch {
    yield failure('misconfigured', '无法启动 grok');
    yield { type: 'settled' };
    return;
  }
  const lines = createInterface({ input: Readable.from(child.stdout), crlfDelay: Infinity });
  const diagnostics = createInterface({ input: Readable.from(child.stderr), crlfDelay: Infinity });
  const stderr: string[] = [];
  const readStderr = (async () => {
    for await (const line of diagnostics) stderr.push(redact(line));
  })().catch(() => undefined);
  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= terminateTree(child.pid);
    void stopping.catch(() => undefined);
  };
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });
  let result: ResultChunk | undefined;
  let terminal = false;
  let sawTool = false;
  let retryCount = 0;
  let retryEvidence = '';
  const worktree = () => {
    try {
      return Bun.spawnSync(['git', '-C', cwd, 'status', '--porcelain'], {
        stdout: 'pipe',
        stderr: 'ignore',
      }).stdout.toString();
    } catch {
      return '';
    }
  };
  const initialWorktree = worktree();
  let initModel: string | undefined;
  let initSession: string | undefined;
  const tools = new Set<string>();
  try {
    job?.spawned(child.pid);
    for await (const line of lines) {
      signal?.throwIfAborted();
      if (!line.trim()) continue;
      let event: Record<string, unknown> | undefined;
      try {
        event = object(JSON.parse(line));
      } catch {
        continue;
      }
      if (!event) continue;
      const kind = text(event.type ?? event.event);
      const body = object(event.message) ?? object(event.data) ?? event;
      if (kind === 'system' || kind === 'init') {
        if (kind === 'init' || text(event.subtype ?? body.subtype) === 'init') {
          const id = text(event.session_id ?? body.session_id);
          const m = text(event.model ?? body.model);
          if (id) initSession = id;
          if (m) initModel = m;
          if (id || m) job?.init?.(id ?? '', m ?? '');
        }
        continue;
      }
      if (kind === 'retry') {
        retryCount += 1;
        retryEvidence =
          text(event.error ?? body.error ?? event.message ?? body.message) ?? retryEvidence;
        continue;
      }
      if (kind === 'assistant' || kind === 'thinking') {
        const content = Array.isArray(body.content) ? body.content : [body];
        for (const raw of content) {
          const block = object(raw);
          if (!block) continue;
          const blockType = text(block.type);
          if (blockType === 'tool_use' || blockType === 'tool_call') {
            const id = text(block.id ?? block.tool_call_id) ?? String(tools.size + 1);
            const call = toolCallSchema.safeParse({
              type: 'tool_call',
              toolCallId: id,
              name: text(block.name) ?? '',
              rawInput: block.input ?? block.arguments,
            });
            if (call.success) {
              tools.add(id);
              sawTool = true;
              yield call.data;
            }
          } else if (blockType === 'text') {
            const blockText = text(block.text);
            if (blockText)
              yield {
                type: kind === 'thinking' ? 'agent_thought_chunk' : 'agent_message_chunk',
                text: redact(blockText),
              };
          }
        }
        if (!Array.isArray(body.content)) {
          const bodyText = text(body.text ?? body.delta);
          if (bodyText)
            yield {
              type: kind === 'thinking' ? 'agent_thought_chunk' : 'agent_message_chunk',
              text: redact(bodyText),
            };
        }
        continue;
      }
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        const id = text(event.id ?? event.tool_call_id ?? body.id) ?? String(tools.size + 1);
        if (kind === 'tool_call') {
          const call = toolCallSchema.safeParse({
            type: 'tool_call',
            toolCallId: id,
            name: text(event.name ?? body.name) ?? '',
            rawInput: event.input ?? event.arguments ?? body.input,
          });
          if (call.success) {
            tools.add(id);
            sawTool = true;
            yield call.data;
          }
        } else {
          const output =
            event.output === undefined
              ? undefined
              : typeof event.output === 'string'
                ? event.output
                : JSON.stringify(event.output);
          yield {
            type: 'tool_call_update',
            toolCallId: id,
            status: text(event.status ?? body.status) === 'failed' ? 'failed' : 'completed',
            ...(output === undefined ? {} : truncateToolOutput(redact(output))),
          };
        }
        continue;
      }
      if (kind === 'result') {
        terminal = true;
        const subtype = text(event.subtype ?? body.subtype);
        const isError =
          event.is_error === true ||
          body.is_error === true ||
          subtype === 'error_max_structured_output_retries';
        const evidence =
          text(event.error ?? body.error ?? event.result ?? body.result) ?? 'grok 结果失败';
        const model = text(event.model ?? body.model) ?? initModel;
        const sessionId = text(event.session_id ?? body.session_id) ?? initSession;
        result = isError
          ? failure('unknown', redact(evidence), retryCount)
          : {
              type: 'result',
              text: text(event.result ?? body.result),
              structuredOutput: event.structured_output ?? body.structured_output,
              tokens: usage(event.usage ?? body.usage),
              sessionId,
              resolvedModel: model ? { id: model } : undefined,
            };
      }
    }
    const code = await child.exited;
    await readStderr;
    signal?.throwIfAborted();
    if (!result) {
      const evidence = stderr.join('\n').slice(0, 1000) || retryEvidence || 'grok 未收到结果';
      result = failure(
        sawTool ? 'unknown' : retryClass(evidence),
        evidence,
        retryCount || undefined
      );
    }
    if (code !== 0) {
      const evidence = stderr.join('\n').slice(0, 1000) || `grok 进程异常退出（${String(code)}）`;
      result = failure(
        sawTool ? 'unknown' : retryClass(evidence),
        evidence,
        retryCount || undefined
      );
    }
    if (result.failure && (sawTool || worktree() !== initialWorktree))
      result.failure.class = 'unknown';
  } finally {
    signal?.removeEventListener('abort', stop);
    lines.close();
    if (!terminal) stop();
    await stopping;
    await child.exited;
    await readStderr;
  }
  const finalResult = result;
  if (finalResult.isError) yield { ...finalResult, text: undefined, structuredOutput: undefined };
  else yield finalResult;
  yield { type: 'settled' };
}

export function createGrokProvider(
  config: { executable?: string; hooksPath?: string } = {}
): IAgentProvider {
  return {
    getType: () => 'grok',
    getCapabilities: () => grokCapabilities,
    checkCredential: () => Promise.resolve({ state: 'not_checked', source: 'native' }),
    async *sendQuery(prompt, cwd, resume, options) {
      options?.abortSignal?.throwIfAborted();
      const env = buildProviderSubprocessEnv(options);
      const launch = grokLaunch(cwd, env, config);
      const model = options?.model;
      const modelText = model ?? '';
      const launchProblem = 'problem' in launch ? launch.problem : undefined;
      if ('problem' in launch || resume !== undefined || !modelText.trim()) {
        yield failure('misconfigured', launchProblem ?? 'grok 仅支持主机上的新会话或缺少模型标识');
        yield { type: 'settled' };
        return;
      }
      const schema = options?.outputFormat?.schema;
      yield* runGrok(
        launch.executable,
        grokArgs(modelText, [], { effort: options?.nodeConfig?.effort, jsonSchema: schema }),
        prompt,
        cwd,
        launch.env,
        options
      );
    },
  };
}

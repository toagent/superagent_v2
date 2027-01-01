#!/usr/bin/env node
'use strict';
// Advisory only: malformed input, missing usage and unavailable state are no-ops.
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto');
const { isOrca } = require('./orca-env.cjs');
const { LIMIT, agyTranscript, latestAgyInput, recentUsage, roleLimit, contextLimits } = require('./context-usage.cjs');
function advise(
  _input,
  tokens,
  prior = {},
  _active = false,
  threshold = roleLimit('commander'),
  rollover = contextLimits('commander', 'codex', null).rollover,
  env = process.env,
  advisoryStep = 40000,
  rolloverStep = 100000,
  window = null
) {
  if (tokens === null) return { state: prior, messages: [] };
  const state = { ...prior },
    messages = [];
  if (Number.isFinite(state.warned_at) && tokens < state.warned_at) delete state.warned_at;
  if (Number.isFinite(state.rollover_at) && tokens < state.rollover_at) delete state.rollover_at;
  const usage =
      Number.isSafeInteger(window) && window > 0
        ? `（${Math.round((tokens / window) * 100)}%）`
        : '',
    line =
      Number.isSafeInteger(window) && window > 0 && rollover !== null
        ? `（${Math.round((rollover / window) * 100)}%）`
        : '';
  if (
    rollover !== null &&
    tokens > rollover &&
    (!Number.isFinite(state.rollover_at) || tokens >= state.rollover_at + rolloverStep)
  ) {
    messages.push(
      isOrca(env)
        ? `上下文约 ${tokens} token${usage}，已过换会话线 ${rollover}${line}：在任务栈写好断点并补齐「接手必读」「在途」「已核实与更正」三节（无内容写「无」），然后执行 superagent rollover start，按输出在后台运行 superagent rollover wait 后结束本轮。`
        : `上下文约 ${tokens} token${usage}，已过换会话线 ${rollover}${line}：在任务栈写好断点并把状态改为「被中断」（没有任务栈先 tasks.sh new <slug>），然后新开会话执行 tasks.sh list，再 tasks.sh adopt <列表中的会话目录名> 接手。`
    );
    state.rollover_at = state.warned_at = tokens;
  } else if (rollover !== null && tokens > rollover) {
    return { state, messages };
  } else if (
    tokens > threshold &&
    (!Number.isFinite(state.warned_at) || tokens >= state.warned_at + advisoryStep)
  ) {
    messages.push(
      `上下文约 ${tokens} token${usage}（advisory），换会话线 ${rollover ?? 'unknown'}${line}；advisory 只是提醒，未收到换会话指令前不要换会话。把读文件、跑测试、长输出交给 superagent 或将军，只读 ≤20 行结果。`
    );
    state.warned_at = tokens;
  }
  return { state, messages };
}
function rolloverNotice(input, client, env = process.env) {
  try {
    const home = env.SUPERAGENT_HOME || path.join(require('node:os').homedir(), '.superagent'),
      dir = path.join(home, 'coord', 'rollovers');
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      let record;
      try {
        record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      } catch {
        continue;
      }
      if (
        record?.state === 'accepted' &&
        record.from?.session_id === input?.session_id &&
        record.from?.client === client
      )
        return `本会话已于 ${record.accepted_at} 交接给 ${record.to?.client} ${String(record.to?.session_id).slice(0, 8)}（rollover ${String(record.token).slice(0, 8)}）：立即停止写入，不再改文件、派单或提交；用户在此发言时请其到新标签继续。`;
    }
  } catch {}
  return null;
}
function advisoryFile(input, env) {
  const home = env.SUPERAGENT_HOME || path.join(require('node:os').homedir(), '.superagent'),
    key = crypto
      .createHash('sha256')
      .update(String(input.session_id || input.transcript_path))
      .digest('hex');
  return path.join(home, 'hooks', 'context-advisory', `${key}.json`);
}
function agyAdvisory(input, env) {
  const usage = recentUsage(input.transcript_path, 'agy');
  if (!usage) return null;
  const { threshold, rollover, advisoryStep, rolloverStep, window } =
    contextLimits('commander', 'agy', usage.window, env);
  return require('./hook-state.cjs').withState(advisoryFile(input, env), state => {
    const { tokens } = usage;
    if (rollover !== null && tokens <= rollover) delete state.rollover_at;
    if (tokens <= threshold) delete state.warned_at;
    // Keep cooldown state while usage fluctuates above either threshold.
    if (tokens > (rollover ?? Infinity) ? tokens < state.rollover_at : tokens < state.warned_at)
      return null;
    const result = advise(input, tokens, state, false, threshold, rollover, env, advisoryStep, rolloverStep, window);
    Object.assign(state, result.state);
    return result.messages[0] ?? null;
  });
}
function main(input, client = 'claude') {
  const live = require('./live.cjs');
  const resolved = live.resolveHookClient(client, process.env, input);
  if (live.shouldYieldClaudeCompat(client, resolved, process.env)) return null;
  client = resolved;
  let inbox = [];
  try {
    inbox =
      require('./live.cjs').beat(client, input, () =>
        require('./guard.cjs').sessionRole(input, client)
      ) || [];
  } catch {}
  const context = require('./coord.cjs').notifications(inbox),
    rollover = ['UserPromptSubmit', 'PreToolUse'].includes(input?.hook_event_name)
      ? rolloverNotice(input, client)
      : null;
  let advisory = null;
  if (['UserPromptSubmit', 'PreToolUse'].includes(input?.hook_event_name))
    try {
      const usageSource = client === 'grok'
        ? (typeof input.transcript_path === 'string' && input.transcript_path.endsWith('/usage.json')
            ? input.transcript_path
            : input.session_id || process.env.GROK_SESSION_ID || input.transcript_path)
        : input.transcript_path;
      const usage = recentUsage(usageSource, client),
        file = advisoryFile(input, process.env),
        role = require('./guard.cjs').sessionRole(input, client);
      if (usage !== null)
        advisory = require('./hook-state.cjs').withState(file, state =>
          require('./hook-state.cjs').once(
            state,
            'context',
            input,
            () => {
              const limits = contextLimits(role, client, usage.window),
                result = advise(
                  input,
                  usage.tokens,
                  state,
                  false,
                  limits.threshold,
                  limits.rollover,
                  process.env,
                  limits.advisoryStep,
                  limits.rolloverStep,
                  limits.window
                );
              Object.assign(state, result.state);
              return result.messages.join('\n') || null;
            },
            false
          )
        );
    } catch {} // Advisory cannot deny; failed transactions never reset usage state.
  let route = null;
  if (client === 'codex' && input?.hook_event_name === 'UserPromptSubmit') {
    try {
      const script = path.join(require('node:os').homedir(), '.ai-agent-shared/skills/agent-contract/scripts/kernel-route.py');
      const { stdout, status } = require('node:child_process').spawnSync('python3', [script, client], {
        input: JSON.stringify({ hook_event_name: input.hook_event_name, prompt: input.prompt, session_id: input.session_id }),
        encoding: 'utf8',
        timeout: 1000,
        maxBuffer: 4096,
      });
      if (status === 0 && stdout)
        route = JSON.parse(stdout).hookSpecificOutput?.additionalContext;
    } catch {} // 路由失败时保留原有通知。
  }
  const additionalContext = [rollover, context, advisory, route].filter(Boolean).join('\n');
  return additionalContext
    ? { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext } }
    : null;
}
if (require.main === module) {
  try {
    const result = main(JSON.parse(fs.readFileSync(0, 'utf8')), process.argv[2] || 'claude');
    if (result) process.stdout.write(JSON.stringify(result) + '\n');
  } catch {}
  // Never emit a denial or a nonzero status, even if state/transcript I/O fails.
}
module.exports = { agyTranscript, recentUsage, latestAgyInput, advise, main, roleLimit, contextLimits, rolloverNotice, agyAdvisory, LIMIT };

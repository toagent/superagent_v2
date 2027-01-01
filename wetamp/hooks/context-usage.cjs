'use strict';
// Pure leaf module: context transcript usage & threshold calculation without hook dependencies.
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const LIMIT = 256 * 1024;
// Neon agy statusLine reports context_window.context_window_size:
// https://antigravity.google/docs/cli/statusline
const AGY_WINDOW = 1048576;
const GROK_WINDOW = 256000;
function agyTranscript(file) {
  if (!file || path.extname(file) !== '.db') return file;
  const conversations = path.dirname(file), id = path.basename(file, '.db');
  if (path.basename(conversations) !== 'conversations' || !id || id === '.' || id === '..') return null;
  return path.join(path.dirname(conversations), 'brain', id, '.system_generated/logs/transcript_full.jsonl');
}
function latestAgyInput(file) {
  let fd;
  try {
    fd = fs.openSync(agyTranscript(file), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    let tail = Buffer.alloc(0);
    for (let end = stat.size; end > 0;) {
      const start = Math.max(0, end - LIMIT), chunk = Buffer.alloc(end - start);
      const read = fs.readSync(fd, chunk, 0, chunk.length, start);
      const bytes = Buffer.concat([chunk.subarray(0, read), tail]);
      let right = bytes.length;
      for (let left; right > 0; right = left) {
        left = bytes.lastIndexOf(10, right - 1);
        if (left < 0 && start) break;
        try {
          const event = JSON.parse(bytes.toString('utf8', left + 1, right));
          if (event?.type === 'USER_INPUT')
            return { content: typeof event.content === 'string' ? event.content : null, step_index: event.step_index };
        } catch {}
      }
      tail = bytes.subarray(0, right);
      end = start;
    }
  } catch {} finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}
function recentUsage(file, client = 'claude') {
  let fd;
  try {
    if (client === 'grok') {
      const raw = typeof file === 'string' ? file.trim() : '';
      const isUsageFile = raw.endsWith('/usage.json');
      const session = isUsageFile ? path.basename(path.dirname(raw)) : path.basename(raw);
      if (!session || session === '.' || session === '..' || (!isUsageFile && raw !== session))
        return null;
      const home = process.env.GROK_HOME || path.join(os.homedir(), '.grok');
      const usageFile = isUsageFile
        ? raw
        : path.join(home, 'agent-host/sessions', session, 'usage.json');
      const usage = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
      const values = [usage.inputTokens, usage.cachedReadTokens ?? 0, usage.cacheCreationTokens ?? 0];
      const window = [usage.contextWindow, usage.contextWindowTokens, usage.modelContextWindow]
        .find(value => Number.isSafeInteger(value) && value > 0) || GROK_WINDOW;
      return values.every(value => Number.isSafeInteger(value) && value >= 0)
        ? { tokens: values.reduce((a, b) => a + b, 0), window }
        : null;
    }
    if (client === 'agy') file = agyTranscript(file);
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size,
      start = Math.max(0, size - LIMIT);
    const buffer = Buffer.alloc(Math.min(size, LIMIT));
    fs.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start) lines.shift();
    for (let i = lines.length - 1; i >= 0; i--) {
      let event;
      try {
        event = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (client === 'agy') {
        if (event?.type !== 'PLANNER_RESPONSE') continue;
        const { input_tokens, cache_read_tokens } = event;
        const tokens = input_tokens + cache_read_tokens;
        return [input_tokens, cache_read_tokens, tokens].every(n => Number.isSafeInteger(n) && n >= 0)
          ? { tokens, window: AGY_WINDOW }
          : null;
      }
      if (client === 'codex') {
        const info = event.payload?.type === 'token_count' ? event.payload.info : null,
          u = info?.last_token_usage;
        // Codex input_tokens already includes cached_input_tokens.
        if (Number.isSafeInteger(u?.input_tokens) && u.input_tokens >= 0)
          return {
            tokens: u.input_tokens,
            window:
              Number.isSafeInteger(info.model_context_window) && info.model_context_window > 0
                ? info.model_context_window
                : null,
          };
        continue;
      }
      const u = event.message?.usage || event.usage;
      if (!u || typeof u !== 'object') continue;
      const values = [
        u.input_tokens,
        u.cache_read_input_tokens ?? 0,
        u.cache_creation_input_tokens ?? 0,
      ];
      if (values.every(v => Number.isSafeInteger(v) && v >= 0))
        return { tokens: values.reduce((a, b) => a + b, 0), window: null };
    }
  } catch {
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}
// role: commander | general | strategist (guard.sessionRole); advisory thresholds from policy.context.
function contextPolicy(policy) {
  if (policy === undefined) {
    try {
      policy = require('../tiers.json').policy;
    } catch {}
  }
  return policy?.context || {};
}
function roleLimit(role, policy) {
  const value = contextPolicy(policy).advisory_tokens?.[role];
  return Number.isSafeInteger(value) && value > 0 ? value : 160000;
}
function contextLimits(role, client, reportedWindow, env = process.env, policy) {
  const context = contextPolicy(policy),
    oldRollover = context.rollover_tokens?.[role],
    fallback = {
      threshold: roleLimit(role, policy),
      rollover: Number.isSafeInteger(oldRollover) && oldRollover > 0 ? oldRollover : null,
      window: null,
    };
  let window = client === 'agy' ? AGY_WINDOW : client === 'grok' ? (reportedWindow || GROK_WINDOW) : reportedWindow;
  if (client === 'claude') window = Number(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || 200000);
  if (!Number.isSafeInteger(window) || window <= 0)
    return { ...fallback, advisoryStep: 40000, rolloverStep: 100000 };
  let compact = window * 0.7;
  if (client === 'agy') {
    compact = window;
  } else if (client === 'claude') {
    const percent = Number(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || 95);
    compact = window * (Number.isFinite(percent) && percent > 0 ? percent / 100 : 0.95);
  } else if (client === 'codex')
    try {
      const home = env.CODEX_HOME || path.join(os.homedir(), '.codex'),
        root = fs.readFileSync(path.join(home, 'config.toml'), 'utf8').split(/^\s*\[/m, 1)[0],
        match = root.match(/^\s*model_auto_compact_token_limit\s*=\s*(\d+)\s*(?:#.*)?$/m);
      if (match) compact = Number(match[1]);
    } catch {}
  const ratio = context.advisory_ratio?.[role],
    rolloverRatio = context.rollover_ratio?.[role];
  return {
    threshold:
      Number.isFinite(ratio) && ratio > 0 ? Math.floor(window * ratio) : fallback.threshold,
    rollover:
      Number.isFinite(rolloverRatio) && rolloverRatio > 0
        ? Math.max(1, Math.floor(Math.min(window * rolloverRatio, compact - window * 0.1)))
        : fallback.rollover,
    window,
    advisoryStep: Math.floor(window * 0.05),
    rolloverStep: Math.floor(window * 0.1),
  };
}
module.exports = { LIMIT, AGY_WINDOW, GROK_WINDOW, agyTranscript, latestAgyInput, recentUsage, contextPolicy, roleLimit, contextLimits };

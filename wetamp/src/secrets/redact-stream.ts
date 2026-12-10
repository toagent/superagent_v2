import { writeFileSync } from 'node:fs';
import { exactPatterns, scanText } from './scan';

const STREAM_GITLEAKS_TIMEOUT_MS = 3_000;
const sentinel = process.env.SA_REDACT_SENTINEL ? `${process.env.SA_REDACT_SENTINEL}\n` : '';
const patterns = [...exactPatterns(), ...(sentinel ? [{ name: 'sentinel', value: sentinel }] : [])];
const acknowledge = (): void => {
  if (process.env.SA_REDACT_ACK) writeFileSync(process.env.SA_REDACT_ACK, '');
};
let buffer = '',
  failed = false,
  failedTail = '',
  timer: ReturnType<typeof setTimeout> | undefined;

function drainFailed(chunk: string): void {
  if (!sentinel) return;
  const limit = sentinel.length - 1;
  if (chunk.includes(sentinel) || (failedTail + chunk.slice(0, limit)).includes(sentinel))
    acknowledge();
  // Keep only a possible marker prefix, without retaining discarded input.
  let tail = (failedTail + chunk.slice(-limit)).slice(-limit);
  while (!sentinel.startsWith(tail)) tail = tail.slice(1);
  failedTail = sentinel.slice(0, tail.length);
}

function fail(): void {
  if (failed) return;
  failed = true;
  clearTimeout(timer);
  process.stdout.write('[REDACTED:scan_failed]');
  drainFailed(buffer);
  buffer = '';
}
// prettier-ignore
const safeLength = (): number => {
  let held = 0;
  for (const { value } of patterns) for (let n = Math.min(value.length - 1, buffer.length); n > held; n--) if (value.startsWith(buffer.slice(-n))) { held = n; break; }
  return buffer.length - held;
};
// prettier-ignore
const flush = (all = false): boolean => {
  if (failed || !buffer) return !failed;
  const length = all ? buffer.length : safeLength(); if (!length) return true;
  const value = buffer.slice(0, length); buffer = buffer.slice(length);
  try {
    process.stdout.write(scanText(value, { keyValues: false, timeoutMs: STREAM_GITLEAKS_TIMEOUT_MS }));
  } catch {
    fail();
    return false;
  }
  return true;
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  if (failed) {
    drainFailed(chunk);
    return;
  }
  buffer += chunk;
  if (sentinel) {
    let marker;
    while ((marker = buffer.indexOf(sentinel)) >= 0) {
      const rest = buffer.slice(marker + sentinel.length);
      buffer = buffer.slice(0, marker);
      const flushed = flush(true);
      acknowledge();
      if (!flushed) {
        drainFailed(rest);
        return;
      }
      buffer = rest;
    }
  }
  const newline = buffer.lastIndexOf('\n');
  if (newline >= 0) {
    const rest = buffer.slice(newline + 1);
    buffer = buffer.slice(0, newline + 1);
    if (!flush(true)) {
      drainFailed(rest);
      return;
    }
    buffer = rest;
  }
  clearTimeout(timer);
  timer = setTimeout(() => {
    flush(false);
  }, 50);
});
process.stdin.on('end', () => {
  clearTimeout(timer);
  flush(true);
});
process.stdin.on('error', fail);

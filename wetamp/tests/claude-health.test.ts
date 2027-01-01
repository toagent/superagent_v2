import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lock } from '../src/archon';
import {
  CLAUDE_PROBE_BUDGET_USD,
  PROBE_BACKOFF_MS,
  TRIP_RETRIES,
  claudeProbeModel,
  grokOutcomeImmediateTrip,
  isAgyAvailable,
  isGrokAvailable,
  readAgyHealth,
  readClaudeHealth,
  readGrokHealth,
  recordAgyOutcome,
  recordClaudeOutcome,
  recordGrokOutcome,
  refreshClaudeHealth,
  claudeHealthNotice,
} from '../src/claude-health';
import { loadTiers } from '../src/config';
import { tmp } from './helpers';

const saved = process.env.SUPERAGENT_HOME,
  savedTz = process.env.TZ;
afterEach(() => {
  if (saved === undefined) delete process.env.SUPERAGENT_HOME;
  else process.env.SUPERAGENT_HOME = saved;
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});
const useHome = (): string => {
  const home = tmp();
  mkdirSync(home, { recursive: true });
  process.env.SUPERAGENT_HOME = home;
  return home;
};
const failure = (patch: Record<string, unknown> = {}) => ({
  provider: 'claude',
  ok: false,
  class: 'overloaded',
  retries: 10,
  source: 'dispatch' as const,
  ...patch,
});

test('Neon 熔断只接受达到阈值的未服务失败，冷却到期重新准入', () => {
  useHome();
  const now = Date.parse('2026-10-27T01:00:00Z');
  const outage = failure({ provider: 'agy', class: 'transient', retries: 99 });
  expect(recordAgyOutcome(outage, now).health.unserved_failures).toBe(1);
  expect(recordAgyOutcome({ ...outage, class: 'unknown' }, now).health.unserved_failures).toBe(1);
  const success = { provider: 'agy', ok: true, source: 'dispatch' } as const;
  expect(recordAgyOutcome(success, now).health.unserved_failures).toBeUndefined();
  for (let i = 1; i < TRIP_RETRIES; i++)
    expect(recordAgyOutcome(outage, now).health.state).toBe('up');
  expect(recordAgyOutcome(outage, now).persisted).toBeTrue();
  const down = readAgyHealth(now);
  const due = now + PROBE_BACKOFF_MS[0];
  expect(down.next_probe_at).toBe(new Date(due).toISOString());
  expect(isAgyAvailable(down, due - 1)).toBeFalse();
  expect(isAgyAvailable(down, due)).toBeTrue();
  expect(recordAgyOutcome(outage, due).health.next_probe_at).toBe(
    new Date(due + PROBE_BACKOFF_MS[0]).toISOString()
  );
});

test('Neon 账号耗尽或网关拒连立即熔断', () => {
  const now = Date.parse('2026-10-27T01:00:00Z');
  for (const patch of [
    { class: 'quota_exhausted', retries: 0 },
    {
      class: 'unknown',
      retries: 0,
      evidence: 'agy 结果状态 ERROR：No available Gemini accounts: no available accounts',
    },
    {
      class: 'transient',
      retries: 0,
      evidence: 'dial tcp 127.0.0.1:1: connect: connection refused',
    },
  ]) {
    useHome();
    const res = recordAgyOutcome(failure({ provider: 'agy', ...patch }), now);
    expect(res.health.state).toBe('down');
    expect(isAgyAvailable(res.health, now + 1)).toBeFalse();
  }
});

test('Grok 熔断状态独立持久化、覆盖阈值/立即熔断/损坏自愈且不串状态', () => {
  const home = useHome(),
    now = Date.parse('2026-10-27T01:00:00Z'),
    outage = failure({ provider: 'grok', class: 'transient', retries: 0 }),
    success = { provider: 'grok', ok: true, source: 'dispatch' } as const;
  expect(readGrokHealth(now).state).toBe('up');
  expect(isGrokAvailable(readGrokHealth(now), now)).toBeTrue();
  expect(
    recordGrokOutcome(failure({ provider: 'agy', class: 'transient' }), now).health.state
  ).toBe('up');
  expect(
    recordGrokOutcome({ ...outage, class: 'unknown' }, now).health.unserved_failures
  ).toBeUndefined();
  expect(recordGrokOutcome(outage, now).health.unserved_failures).toBe(1);
  expect(recordGrokOutcome(success, now).health.unserved_failures).toBeUndefined();
  for (let i = 1; i < TRIP_RETRIES; i++)
    expect(recordGrokOutcome(outage, now).health.state).toBe('up');
  expect(recordGrokOutcome(outage, now).persisted).toBeTrue();
  const down = readGrokHealth(now),
    due = now + PROBE_BACKOFF_MS[0];
  expect(JSON.parse(readFileSync(join(home, 'grok-health.json'), 'utf8')).state).toBe('down');
  expect(readClaudeHealth(now).state).toBe('up');
  expect(readAgyHealth(now).state).toBe('up');
  expect(isGrokAvailable(down, due - 1)).toBeFalse();
  expect(isGrokAvailable(down, due)).toBeTrue();
  expect(recordGrokOutcome(outage, due).health.next_probe_at).toBe(
    new Date(due + PROBE_BACKOFF_MS[0]).toISOString()
  );
  expect(recordGrokOutcome(success, due + 1).health.state).toBe('up');
  expect(grokOutcomeImmediateTrip({ ...success, class: 'quota_exhausted' })).toBeFalse();
  for (const patch of [
    { class: 'quota_exhausted', retries: 0 },
    { class: 'unknown', retries: 0, evidence: 'RESOURCE_EXHAUSTED: insufficient credits' },
    {
      class: 'transient',
      retries: 0,
      evidence: 'dial tcp 127.0.0.1:1: connect: connection refused',
    },
  ]) {
    useHome();
    const res = recordGrokOutcome(failure({ provider: 'grok', ...patch }), now);
    expect(grokOutcomeImmediateTrip(failure({ provider: 'grok', ...patch }))).toBeTrue();
    expect(res.health.state).toBe('down');
    expect(isGrokAvailable(res.health, now + 1)).toBeFalse();
  }
  const corruptHome = useHome();
  writeFileSync(
    join(corruptHome, 'grok-health.json'),
    JSON.stringify({ state: 'up', probe_failures: 0, unserved_failures: -1 })
  );
  expect(readGrokHealth(now).state).toBe('unknown');
  expect(recordGrokOutcome(success, now).health.state).toBe('up');
});

test('health trips on typed retry/quota boundaries, honors resetAt, and closes on success', () => {
  const home = useHome(),
    now = Date.parse('2026-10-27T01:00:00Z');
  expect(readClaudeHealth(now).state).toBe('up');
  expect(recordClaudeOutcome(failure({ class: 'auth' }), now).health.state).toBe('up');
  expect(recordClaudeOutcome(failure({ retries: 9 }), now).health.state).toBe('up');
  const resetAt = new Date(now + 20 * 60_000).toISOString();
  const down = recordClaudeOutcome(failure({ class: 'quota_exhausted', retries: 0, resetAt }), now);
  expect(down.health).toMatchObject({ state: 'down', next_probe_at: resetAt });
  expect(JSON.parse(readFileSync(join(home, 'claude-health.json'), 'utf8')).state).toBe('down');
  expect(
    recordClaudeOutcome({ provider: 'claude', ok: true, source: 'dispatch' }, now + 1).health.state
  ).toBe('up');
});

test('corruption becomes unknown and a due injected probe self-heals with bounded backoff', () => {
  const home = useHome(),
    now = Date.parse('2026-10-27T02:00:00Z'),
    path = join(home, 'claude-health.json');
  const tiers = loadTiers('./tests/fixtures/tiers.json');
  tiers.routing.commander.by_console.claude = ['claude-commander-only'];
  expect(claudeProbeModel(tiers)).toBe('claude-opus-5-5');
  expect(claudeProbeModel(tiers)).not.toBe(tiers.routing.commander.by_console.claude[0]);
  tiers.routing.reviewer.by_console.claude = ['gpt-6-astra'];
  expect(claudeProbeModel(tiers)).toBeUndefined();
  writeFileSync(path, '{');
  expect(readClaudeHealth(now).state).toBe('unknown');
  expect(refreshClaudeHealth(now, () => ({ ok: true, model: 'claude-test' })).health.state).toBe(
    'up'
  );
  writeFileSync(path, '{');
  const failed = refreshClaudeHealth(now + 1, () => ({
    ok: false,
    class: 'overloaded',
    evidence: `token=secret ${'x'.repeat(310)}`,
  })).health;
  expect(failed).toMatchObject({
    state: 'down',
    probe_failures: 1,
    cause: { class: 'overloaded', evidence: 'x'.repeat(300) },
  });
  if (failed.state === 'down')
    expect(Date.parse(failed.next_probe_at!)).toBe(now + 1 + PROBE_BACKOFF_MS[0]);
  process.env.TZ = 'Asia/Shanghai';
  expect(claudeHealthNotice(failed)).toContain('自 10-27 10:00(+08:00)');
  expect(CLAUDE_PROBE_BUDGET_USD).toBe(0.25);
});

test('newer observations beat stale probes, probe is single-flight, and persistence failures do not throw', () => {
  const home = useHome(),
    now = Date.parse('2026-10-27T03:00:00Z'),
    path = join(home, 'claude-health.json');
  writeFileSync(
    path,
    JSON.stringify({
      state: 'down',
      observed_at: new Date(now - 2).toISOString(),
      changed_at: new Date(now - 2).toISOString(),
      cause: { source: 'dispatch', class: 'overloaded', retries: 10 },
      next_probe_at: new Date(now - 1).toISOString(),
      probe_failures: 0,
    })
  );
  const raced = refreshClaudeHealth(now, () => {
    recordClaudeOutcome(failure(), now + 1);
    return { ok: true };
  });
  expect(raced.health).toMatchObject({
    state: 'down',
    observed_at: new Date(now + 1).toISOString(),
  });
  writeFileSync(
    path,
    JSON.stringify({
      state: 'down',
      observed_at: new Date(now).toISOString(),
      changed_at: new Date(now).toISOString(),
      cause: { source: 'dispatch', class: 'overloaded', retries: 10 },
      next_probe_at: new Date(now - 1).toISOString(),
      probe_failures: 0,
    })
  );
  const probeLease = lock(path + '.probe.lock');
  let calls = 0;
  expect(probeLease.ok).toBeTrue();
  try {
    refreshClaudeHealth(now, () => {
      calls++;
      return { ok: true };
    });
  } finally {
    if (probeLease.ok) probeLease.release();
  }
  expect(calls).toBe(0);
  process.env.SUPERAGENT_HOME = join(home, 'missing', 'child');
  expect(recordClaudeOutcome(failure(), now)).toMatchObject({
    persisted: false,
    error: expect.any(String),
  });
});

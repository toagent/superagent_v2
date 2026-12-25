import { stateAsks, syncAsks } from './state-import';
import { withStateTransaction } from './state-db';
// tick 中未提交的回答优先于持久化状态。
export function persistedSignals(pending: Asks): Asks {
  return withStateTransaction(db => {
    syncAsks(db);
    return { ...stateAsks<Ask>(db), ...pending };
  });
}
import { parseDbTimestamp } from '@archon/workflows/duration';
import { createHash } from 'node:crypto';
import { HOLD_POLICY } from './reasons';
export interface Ask {
  legacy_key?: string;
  id?: string;
  status: string;
  stale_answer?: boolean;
  context?: { target?: string };
}
export type Asks = Partial<Record<string, Ask>>;
export interface HoldSignal {
  run_id: string;
  hold?: string;
  since: string;
  disposed: boolean;
}
export const askKey = (run: string, hold: string, episode?: string): string =>
  `${run}:${hold}${episode ? ':' + createHash('sha256').update(episode).digest('hex').slice(0, 16) : ''}`;
export const unresolved = (a: Ask): boolean =>
  ['pending', 'unknown', 'yes', 'no'].includes(a.status);
export function cockpitSignals(
  holds: HoldSignal[],
  asks: Asks,
  now = Date.now()
): { orphan_hold: number; dup_ask: number; engine_suspect: number; stale_answer: number } {
  const counts = new Map<string, number>();
  for (const [key, a] of Object.entries(asks))
    if (a && unresolved(a)) {
      const k = key.split(':').slice(0, 2).join(':');
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  return {
    orphan_hold: holds.filter(
      h =>
        h.hold &&
        now - parseDbTimestamp(h.since) > 600_000 &&
        !h.disposed &&
        !counts.has(askKey(h.run_id, h.hold))
    ).length,
    dup_ask: [...counts.values()].reduce((sum, n) => sum + Math.max(0, n - 1), 0),
    engine_suspect: holds.filter(h => h.hold === 'engine_suspect').length,
    stale_answer: new Set(
      Object.entries(asks)
        .filter(([, a]) => a?.stale_answer)
        .map(([key, a]) => a?.id ?? key)
    ).size,
  };
}
/** 保留旧键的历史；只迁移一个当前提问，其余作废，不创建新的提醒。 */
export function supersedeAsks(asks: Asks, run: string, hold?: string, episode?: string): void {
  const current = hold && askKey(run, hold, episode);
  const node = episode?.split('@', 1)[0];
  for (const [key, a] of Object.entries(asks)) {
    if (!key.startsWith(`${run}:`) || !a || !unresolved(a)) continue;
    const category = key.split(':')[1];
    if (
      current &&
      key !== current &&
      (category === hold || (hold === 'signoff' && !(category in HOLD_POLICY))) &&
      (!node || a.context?.target?.endsWith(`:${node}`)) &&
      !asks[current]
    ) {
      asks[current] = { ...a, legacy_key: a.legacy_key ?? key };
    }
    if (key !== current) {
      if (['yes', 'no'].includes(a.status) && asks[current ?? '']?.id !== a.id)
        a.stale_answer = true;
      a.status = 'superseded';
    }
  }
}

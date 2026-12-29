// board 详情：选中 run 的 plan 包、gate 各轮结论、transcript 末尾事件、待决签收与下一步命令。只读，任何一项读不到只影响该项。
import { readFileSync } from 'node:fs';
import { planFileOf } from '../ledger-metrics';
import { join } from 'node:path';
import { milestones, type Plan } from '../plan';
import {
  asksOf,
  gatesOf,
  needsOf,
  decisionOf,
  decisionVerdict,
  readJson,
  type Asks,
  type Disposition,
  type Gate,
  type Ledger,
} from '../cli';
import { redact } from '../redact';
import { tail } from '../archon';
import { confined, type BoardRow } from './data';

export interface Detail {
  run_id: string;
  plan: string | null;
  packages: { id: string; milestone: string; risk: string; signoff: string }[];
  milestones: { id: string; risk: string; human: boolean }[];
  gates: {
    milestone: string;
    round: number;
    verdict: string;
    reason: string | null;
    debt: number;
  }[];
  events: { type: string; node: string | null; ts: string | null; out?: string }[];
  asks: Asks;
  /** supervise-tick 最近的自动处置（ledger.dispositions 末 5 条）。 */
  dispositions: Disposition[];
  needs: { tag: string; cap: string; minimal_ask: string }[];
  next: string[];
  errors: string[];
}

// 流式 token 与看门狗心跳占 transcript 绝大多数行，留着末 8 条就只剩噪声
const NOISE = new Set(['provider_event', 'watchdog_reset']);
const EVENTS = 8;
const OUT_TAIL = 120;

function events(file: string): Detail['events'] {
  const out: Detail['events'] = [];
  const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0 && out.length < EVENTS; i--) {
    let e: { type?: string; step?: string | null; ts?: string; stdout_tail?: string };
    try {
      e = JSON.parse(lines[i]) as typeof e;
    } catch {
      continue; // 写到一半的末行
    }
    if (!e.type || NOISE.has(e.type)) continue;
    out.unshift({
      type: e.type,
      node: e.step ?? null,
      ts: e.ts ?? null,
      ...(e.type === 'exec_output' ? { out: tail(redact(e.stdout_tail ?? ''), OUT_TAIL) } : {}),
    });
  }
  return out;
}

export function detailOf(l: Ledger, row: BoardRow): Detail {
  const d: Detail = {
    run_id: l.run_id,
    plan: null,
    packages: [],
    milestones: [],
    gates: [],
    events: [],
    asks: {},
    dispositions: [],
    needs: [],
    next: [],
    errors: [],
  };
  const part = (name: string, f: () => void): void => {
    try {
      f();
    } catch (e) {
      d.errors.push(`${name}: ${tail((e as Error).message, 200)}`);
    }
  };
  part('plan', () => {
    d.plan = planFileOf(l);
    if (!d.plan) throw new Error('plan unavailable');
    const plan = JSON.parse(readFileSync(d.plan, 'utf8')) as Plan;
    d.packages = plan.packages.map(p => ({
      id: p.id,
      milestone: p.milestone ?? 'm1',
      risk: p.risk,
      signoff: p.signoff ?? 'auto',
    }));
    d.milestones = milestones(plan).map(m => ({ id: m.id, risk: m.risk, human: m.human }));
  });
  part('gates', () => {
    const art = confined(l, row.evidence);
    for (const f of art ? gatesOf(art) : []) {
      const [, milestone, round] = /^gate-(.+)-r(\d+)\.json$/.exec(f) ?? [];
      const file = confined(l, join(art ?? '', f)); // 证据目录里的软链也可能指向外面
      if (!file) continue;
      const g = readJson(file) as Gate;
      const decision = decisionOf(g);
      d.gates.push({
        milestone,
        round: Number(round),
        verdict: decisionVerdict(decision),
        reason: decision?.reason ?? null,
        debt: decision?.debt.length ?? 0,
      });
    }
  });
  part('transcript', () => {
    const t = confined(l, l.transcript);
    if (t) d.events = events(t);
  });
  part('needs', () => {
    const art = confined(l, row.evidence);
    d.needs = art
      ? needsOf(art, undefined, l).map(n => ({
          tag: n.tag,
          cap: n.cap,
          minimal_ask: n.minimal_ask,
        }))
      : [];
  });
  part('asks', () => {
    d.asks = asksOf(l.run_id);
  });
  part('dispositions', () => {
    d.dispositions = (l.dispositions ?? []).slice(-5);
  });
  if (row.state.startsWith('held:'))
    d.next = [
      `superagent decide ${l.run_id} approve|reject|retry [--pkg id]`,
      `superagent recover ${l.run_id}`,
    ];
  return d;
}

import { parseDbTimestamp } from '@archon/workflows/duration';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunView } from '../archon';
import type { Ledger } from '../cli';
import { home, writeAtomic } from '../config';
import { authoredNodeId } from '../land';
import { workflowRoles } from './workflow';
import type { Job } from '../jobs';
import { buildRunNodeStates, type TerminalRecordEvent } from '@archon/workflows/terminal-record';
import { readNodeRecordEvent } from '@archon/workflows/node-record-reader';

export interface Progress {
  pct: number | null;
  eta_s: number | null;
  overrun_s: number;
  basis: 'history' | 'linear' | 'unknown';
}
export interface Estimate {
  nodes?: Record<string, Progress>;
  progress: Progress;
  weight: number;
}
export const unknownProgress = (): Progress => ({
  pct: null,
  eta_s: null,
  overrun_s: 0,
  basis: 'unknown',
});
type Nodes = NonNullable<RunView['nodes']>;
export interface EtaInput {
  ledger: Ledger;
  run: RunView;
  samples: { id: string; seconds: number }[];
}
/** Raw-event CLI mode omits nodes. Engine folding owns lifecycle; project only measured timing here. */
export function etaInput(
  ledger: Ledger,
  run: RunView,
  events: (TerminalRecordEvent & { created_at?: string })[]
): EtaInput {
  const timing = new Map<string, { startedAt?: string; durationMs?: number }>(),
    samples: EtaInput['samples'] = [];
  for (const e of events) {
    const record = readNodeRecordEvent({ ...e, workflow_run_id: run.id });
    if (!record) continue;
    const id = record.path,
      d = record.data;
    if (['node_always_run_reset', 'node_prior_cache_invalidated'].includes(record.eventType))
      timing.delete(id);
    else if (record.eventType === 'node_started')
      timing.set(id, { startedAt: d.timing?.startedAt ?? e.created_at });
    else if (record.eventType !== 'node_skipped_prior_success')
      timing.set(id, {
        startedAt: d.timing?.startedAt ?? timing.get(id)?.startedAt,
        durationMs: d.timing?.durationMs ?? d.duration_ms,
      });
    const ms = d.timing?.durationMs ?? d.duration_ms;
    if (
      record.eventType === 'node_completed' &&
      typeof ms === 'number' &&
      Number.isFinite(ms) &&
      ms > 0
    )
      samples.push({ id, seconds: ms / 1000 });
  }
  const nodes =
    run.nodes ??
    buildRunNodeStates({ id: run.id, metadata: {} }, events).map(n => ({
      nodeId: n.node_id,
      state: n.state,
      ...timing.get(n.node_id),
    }));
  const last = events
    .map(e => e.created_at)
    .filter((at): at is string => !!at && Number.isFinite(parseDbTimestamp(at)))
    .sort((a, b) => parseDbTimestamp(a) - parseDbTimestamp(b))
    .at(-1);
  return {
    ledger,
    run: { ...run, last_activity_at: run.last_activity_at ?? last, nodes },
    samples,
  };
}
const kind = (id: string): string => {
  const local = authoredNodeId(id);
  if (local.startsWith('review-loop-') || local.startsWith('resync-review-')) return 'other';
  return (
    /^(code|verify|repair|settle|diff|review|fix|gate|land)(?:-|$)/.exec(local)?.[1] ?? 'other'
  );
};
const median = (xs: number[]): number => {
  const sorted = [...xs].sort((a, b) => a - b),
    i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
};
// prettier-ignore
export function jobDuration(job: Job, history: Job[]): number | null {
  if (!job.role) return null;
  const samples = history
    .filter(j => j.pid !== 0 && j.role === job.role && j.kind === job.kind && ['done', 'failed'].includes(j.state))
    .map(j => (Date.parse(j.ended_at ?? '') - Date.parse(j.started_at)) / 1000)
    .filter(s => Number.isFinite(s) && s > 0);
  return samples.length ? median(samples) : null;
}
export function jobProgress(job: Job, history: Job[], now: number): Progress {
  const expected = jobDuration(job, history);
  const spent = (now - Date.parse(job.started_at)) / 1000;
  if (expected === null || !Number.isFinite(spent)) return unknownProgress();
  const elapsed = Math.max(0, spent);
  return {
    pct: Math.min(100, Math.round((elapsed / expected) * 100)),
    eta_s: Math.ceil(Math.max(0, expected - elapsed)),
    overrun_s: Math.ceil(Math.max(0, elapsed - expected)),
    basis: 'history',
  };
}
/** Time weights are measured durations, never node counts. Sparse classes use observed run throughput. */
export function estimate(
  nodes: Nodes,
  samples: EtaInput['samples'],
  elapsed: number,
  now: number
): Estimate {
  const history = new Map<string, number[]>();
  for (const s of samples)
    if (Number.isFinite(s.seconds) && s.seconds > 0)
      history.set(kind(s.id), [...(history.get(kind(s.id)) ?? []), s.seconds]);
  const observed = nodes.flatMap(n =>
    n.state === 'completed' && (n.durationMs ?? 0) > 0 ? [(n.durationMs ?? 0) / 1000] : []
  );
  const fallback = observed.length ? median(observed) : null;
  const active = nodes.filter(n => n.state !== 'skipped');
  const weights = active.map(n => {
    const xs = history.get(kind(n.nodeId)) ?? [];
    return xs.length >= 3 ? median(xs) : fallback;
  });
  if (!active.length || weights.some(w => w === null))
    return { progress: unknownProgress(), weight: 0 };
  const ws = weights.map(w => w ?? 0),
    total = ws.reduce((a, b) => a + b, 0);
  const done = active.reduce((sum, n, i) => sum + (n.state === 'completed' ? ws[i] : 0), 0);
  const linear = active.some(n => (history.get(kind(n.nodeId))?.length ?? 0) < 3);
  const scale = linear && done > 0 && elapsed > 0 ? elapsed / done : 1;
  if (linear && !(done > 0 && elapsed > 0)) return { progress: unknownProgress(), weight: total };
  let worked = done * scale,
    remaining = 0,
    overrun = 0;
  active.forEach((n, i) => {
    if (n.state === 'completed') return;
    const expected = ws[i] * scale;
    const start = parseDbTimestamp(n.startedAt ?? n.execution?.timing.startedAt ?? '');
    if (n.state === 'running' && !Number.isFinite(start)) {
      remaining = NaN;
      return;
    }
    const spent = n.state === 'running' ? Math.max(0, (now - start) / 1000) : 0;
    worked += Math.min(spent, expected);
    remaining += Math.max(expected - spent, 0);
    overrun = Math.max(overrun, spent - expected);
  });
  return {
    weight: total * scale,
    progress: {
      pct: Number.isFinite(remaining) ? Math.round((100 * worked) / (total * scale)) : null,
      eta_s: Number.isFinite(remaining) ? Math.ceil(remaining - 1e-9) : null,
      overrun_s: Math.max(0, Math.ceil(overrun)),
      basis: Number.isFinite(remaining) ? (linear ? 'linear' : 'history') : 'unknown',
    },
  };
}
export function refreshEta(inputs: EtaInput[], now = Date.now()): void {
  const samples = inputs
      .filter(x => ['completed', 'failed', 'cancelled'].includes(x.run.status))
      .flatMap(x => x.samples),
    runs: Record<string, Estimate> = {};
  for (const { ledger, run } of inputs) {
    if (run.status !== 'running') continue;
    const ids = workflowRoles(ledger);
    runs[ledger.run_id] = ids
      ? estimate(
          [...ids.keys()].map(
            id => run.nodes?.find(n => n.nodeId === id) ?? { nodeId: id, state: 'pending' }
          ),
          samples,
          Math.max(0, (now - Date.parse(ledger.started_at)) / 1000),
          now
        )
      : { progress: unknownProgress(), weight: 0 };
    runs[ledger.run_id].nodes = Object.fromEntries(
      (run.nodes ?? [])
        .filter(n => n.state === 'running')
        .map(n => [
          n.nodeId,
          estimate(
            [n],
            samples,
            Math.max(0, (now - parseDbTimestamp(n.startedAt ?? '')) / 1000),
            now
          ).progress,
        ])
    );
  }
  writeAtomic(
    join(home().sa, 'usage', 'eta.json'),
    JSON.stringify({ at: new Date(now).toISOString(), runs })
  );
}
export function readEta(): Record<string, Estimate> {
  try {
    const c = JSON.parse(readFileSync(join(home().sa, 'usage', 'eta.json'), 'utf8')) as {
      at: string;
      runs: Record<string, Partial<Estimate> | null>;
    };
    return Date.now() - Date.parse(c.at) < 600000
      ? (Object.fromEntries(
          Object.entries(c.runs).filter(
            ([, x]) =>
              x &&
              typeof x.weight === 'number' &&
              Number.isFinite(x.weight) &&
              x.weight >= 0 &&
              x.progress &&
              ['history', 'linear', 'unknown'].includes(x.progress.basis) &&
              (x.progress.pct === null ||
                (Number.isFinite(x.progress.pct) &&
                  x.progress.pct >= 0 &&
                  x.progress.pct <= 100)) &&
              (x.progress.eta_s === null ||
                (Number.isFinite(x.progress.eta_s) && x.progress.eta_s >= 0)) &&
              Number.isFinite(x.progress.overrun_s) &&
              x.progress.overrun_s >= 0
          )
        ) as Record<string, Estimate>)
      : {};
  } catch {
    return {};
  }
}
export const progressLabel = (p: Progress): string =>
  `${p.pct === null ? '—' : String(p.pct) + '%'} ${p.overrun_s > 0 ? `超~${String(Math.ceil(p.overrun_s / 60))}m` : p.eta_s === null ? '剩—' : `剩~${p.basis === 'linear' ? '?' : ''}${String(Math.ceil(p.eta_s / 60))}m`}`;

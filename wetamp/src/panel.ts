import { engineDateTime } from './config';
import { isAbsolute, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { HEARTBEAT_TTL_MS, HEARTBEAT_TTL_S, tickHealth } from './heartbeat';
import type { CommanderActivity, Heartbeat, TickRecord } from './heartbeat';
import { stageKind, type StageKind } from './board/cockpit';
import type { Progress } from './board/eta';

type Marshal = Heartbeat['marshals'][number];
export type PanelFilter = (marshal: Pick<Marshal, 'owner' | 'cwd' | 'repo_path'>) => boolean;
export const allMarshals: PanelFilter = () => true;

export function cwdFilter(cwd: string): PanelFilter {
  if (!isAbsolute(cwd)) throw new Error('heartbeat --cwd requires an absolute path');
  const target = realpathSync(cwd);
  const matches = (path: string): boolean => {
    try {
      return realpathSync(path) === target;
    } catch {
      return resolve(path) === target;
    }
  };
  return marshal => {
    const owner = marshal.owner === 'unknown' ? undefined : (marshal.owner as { cwd?: string }).cwd;
    return matches(owner ?? marshal.cwd) || (!!marshal.repo_path && matches(marshal.repo_path));
  };
}

export const panelDuration = (seconds: number): string => {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  if (minutes === 0) return '刚刚';
  return minutes < 60
    ? `${String(minutes)}m`
    : `${String(Math.floor(minutes / 60))}h ${String(minutes % 60)}m`;
};
export const shortRunId = (id: string): string => id.replace(/^\d{8}-/, '');
export function commanderActivityLabel(row: CommanderActivity, now: number): string {
  const seconds = Math.floor((now - Date.parse(row.at)) / 1000);
  const activity = seconds < 60 ? '刚刚' : `${panelDuration(seconds)} 前`;
  const tool = row.tool
    ? `${row.tool.requested ? '最近请求工具' : '最近工具'} ${row.tool.name}`
    : '最近工具未知';
  return Bun.stripANSI(
    `元帅活动｜${row.client}｜${row.session_id.slice(0, 8)}｜${activity}｜${row.ended ? '回合已结束' : '回合进行中'}｜${tool}`
  ).replace(/[\r\n\t]+/g, ' ');
}
const fit = (text: string, width: number): string => {
  if (Bun.stringWidth(text) <= width) return text;
  if (width <= 1) return width === 1 ? '…' : '';
  let value = '';
  for (const character of text) {
    if (Bun.stringWidth(value + character) > width - 1) break;
    value += character;
  }
  return `${value}…`;
};
export type PanelGeneralState = 'working' | 'idle' | 'stalled' | 'handed_back' | 'unknown';
const generalKind = (item: Marshal['running'][number]): PanelGeneralState => {
  if (item.kind === 'run' && item.coder === false) return 'handed_back';
  return item.general?.state ?? 'unknown';
};
const generalState = (item: PanelRun, drift: number): string => {
  if (item.general === 'handed_back') return '已交回';
  if (!item.generalDetails) return '未知';
  const idle = panelDuration(item.generalDetails.idle_s + drift);
  if (item.general === 'working' && item.generalDetails.spinning) return `空转 ${idle}（在跑命令）`;
  return {
    working: '干活',
    idle: `空转 ${idle}${item.generalDetails.waiting_command ? '（在等命令）' : ''}`,
    stalled: `停滞 ${idle}`,
    handed_back: '已交回',
    unknown: '未知',
  }[item.general];
};

export interface PanelActiveNode {
  node?: string;
  stage: string;
  stageKind: StageKind;
  role: string;
  general: PanelGeneralState;
  generalDetails?: Marshal['running'][number]['general'];
  progress?: Marshal['running'][number]['progress'];
}
export interface PanelRun {
  id: string;
  project: string;
  title: string;
  stage: string;
  stageKind: StageKind;
  node?: string;
  roles: string[];
  elapsed_s: number | null;
  last_activity_s: number | null;
  estimate: Progress;
  general: PanelGeneralState;
  generalDetails?: Marshal['running'][number]['general'];
  progress?: Marshal['running'][number]['progress'];
  packages?: Marshal['running'][number]['packages'];
  activeNodes?: PanelActiveNode[];
}
export function packageProgressText(
  run: Pick<PanelRun, 'packages' | 'activeNodes'>,
  compact = false
): string | undefined {
  if (!run.packages || run.packages.total <= 1) return undefined;
  const head = `包 ${String(run.packages.done)}/${String(run.packages.total)}`;
  if (compact) return head;
  const running = run.packages.items.filter(item => item.state === 'running');
  const shown = running.length
    ? running
    : run.packages.items.filter(item => item.state === 'failed');
  const detail = shown.map(item => `${item.id}${item.stage ? `·${item.stage}` : ''}`).join('、');
  return detail ? `${head} · ${detail}` : head;
}
export interface PanelAttention {
  id: string;
  project: string;
  text: string;
  waited_s?: number;
  next?: string;
  run?: PanelRun;
}
export const attentionWait = (item: PanelAttention, drift: number, separator = '｜'): string => {
  const seconds = (item.waited_s ?? 0) + drift;
  return `${seconds >= 30 * 60 ? `超时${separator}` : ''}已等 ${panelDuration(seconds)}`;
};
export interface PanelModel {
  heartbeatAt: string;
  checkedAt: string;
  health: ReturnType<typeof tickHealth>;
  projects: string;
  commanderActivity: CommanderActivity[];
  attention: PanelAttention[];
  runs: PanelRun[];
  heavyQueue: {
    command: string;
    queued_s: number;
    holder?: { command: string; running_s: number };
    holders: { command: string; running_s: number }[];
  }[];
  stats: { running: number; waiting: number; reclaimPending: number; legacy: number };
  ntfyPaused?: { at: string; by: string | null };
}

export function panelModel(
  heartbeat: Heartbeat | undefined,
  tick: TickRecord | undefined,
  now: number,
  filter: PanelFilter = allMarshals,
  scopeLabel = '全部项目',
  ntfyPaused?: PanelModel['ntfyPaused'],
  activity: CommanderActivity[] = []
): PanelModel {
  const heartbeatAt = heartbeat?.at ?? new Date(now).toISOString();
  const drift = driftAt(heartbeatAt, now);
  const expired = (seconds: number | null | undefined): boolean =>
    (seconds ?? 0) + drift > HEARTBEAT_TTL_S;
  const selected = heartbeat?.marshals.filter(filter) ?? [];
  const grouped = new Map<string, { marshal: Marshal; items: Marshal['running'] }>();
  for (const marshal of selected)
    for (const item of marshal.running) {
      const key = `${marshal.project}\0${item.id}`;
      const found = grouped.get(key);
      if (found) found.items.push(item);
      else grouped.set(key, { marshal, items: [item] });
    }
  const severity = (item: Marshal['running'][number]): number => {
    const kind = generalKind(item);
    if (kind === 'stalled') return 5;
    if (kind === 'idle') return 4;
    if (kind === 'working' && item.general?.spinning) return 3;
    if (kind === 'working') return 2;
    if (kind === 'handed_back') return 1;
    return 0;
  };
  const runs = [...grouped.values()].map(({ marshal, items }): PanelRun => {
    const first = items[0],
      primary = items.reduce((best, cur) => (severity(cur) > severity(best) ? cur : best), first),
      packages = items.find(item => item.packages)?.packages,
      activeNodes: PanelActiveNode[] = items.map(item => ({
        ...(item.node ? { node: item.node } : {}),
        stage: item.stage,
        stageKind: stageKind(item.node),
        role: item.role,
        general: generalKind(item),
        ...(item.general ? { generalDetails: item.general } : {}),
        ...(item.progress ? { progress: item.progress } : {}),
      }));
    return {
      id: first.id,
      project: marshal.project,
      title: first.title,
      stage: primary.stage,
      stageKind: stageKind(primary.node),
      ...(primary.node ? { node: primary.node } : {}),
      roles: items.map(item => item.role),
      elapsed_s: first.elapsed_s,
      last_activity_s: first.last_activity_s,
      estimate: primary.estimate,
      general: generalKind(primary),
      ...(primary.general ? { generalDetails: primary.general } : {}),
      ...(primary.progress ? { progress: primary.progress } : {}),
      ...(packages ? { packages } : {}),
      activeNodes,
    };
  });
  const byRun = new Map(runs.map(run => [`${run.project}\0${run.id}`, run]));
  // prettier-ignore
  const heavyQueue = (heartbeat?.heavy_queue ?? []).filter(item => selected.some(marshal => marshal.cwd === item.cwd || marshal.running.some(run => run.id === item.run))).map(item => { const holders = item.holders ?? (item.holder ? [item.holder] : []); return { command: item.command, queued_s: Math.max(0, Math.floor((now - Date.parse(item.queued_at)) / 1000)), holders: holders.map(holder => ({ command: holder.command, running_s: Math.max(0, Math.floor((now - Date.parse(holder.started_at)) / 1000)) })), ...(holders[0] ? { holder: { command: holders[0].command, running_s: Math.max(0, Math.floor((now - Date.parse(holders[0].started_at)) / 1000)) } } : {}) }; });
  const attention: PanelAttention[] = [];
  let waiting = 0;
  for (const marshal of selected) {
    for (const item of marshal.running)
      if (
        item.coder !== false &&
        item.general &&
        (['idle', 'stalled'].includes(item.general.state) ||
          (item.general.state === 'working' && item.general.spinning))
      ) {
        if (expired(item.general.idle_s)) continue;
        const run = byRun.get(`${marshal.project}\0${item.id}`);
        if (!run) continue;
        const itemRun: PanelRun = {
          ...run,
          stage: item.stage,
          stageKind: stageKind(item.node),
          ...(item.node ? { node: item.node } : {}),
          general: generalKind(item),
          generalDetails: item.general,
          ...(item.progress ? { progress: item.progress } : {}),
        };
        attention.push({ id: item.id, project: marshal.project, text: item.title, run: itemRun });
      }
    for (const wait of marshal.waiting) {
      if (expired(wait.waited_s)) continue;
      waiting++;
      attention.push({
        id: wait.id,
        project: marshal.project,
        text: wait.waiting_for,
        waited_s: wait.waited_s,
        ...(wait.next ? { next: wait.next } : {}),
      });
    }
  }
  return {
    heartbeatAt,
    checkedAt: tick?.at ?? heartbeat?.at ?? new Date(now).toISOString(),
    health: tickHealth(tick, now),
    projects: selected.map(item => item.project).join('、') || scopeLabel,
    commanderActivity: activity.filter(
      row => now - Date.parse(row.at) <= HEARTBEAT_TTL_MS && filter({ ...row, owner: 'unknown' })
    ),
    attention,
    runs,
    heavyQueue,
    stats: {
      running: runs.length,
      waiting,
      reclaimPending: heartbeat?.reclaim_pending ?? 0,
      legacy: heartbeat?.legacy ?? 0,
    },
    ...(ntfyPaused ? { ntfyPaused } : {}),
  };
}

const driftAt = (at: string, now: number): number =>
  Math.max(0, Math.floor((now - Date.parse(at)) / 1000));

/*
 * Keep the text projection byte-compatible: scripts consume it while the TTY view uses the
 * same structured model below.
 */
export function renderPanel(
  heartbeat: Heartbeat | undefined,
  tick: TickRecord | undefined,
  now: number,
  filter: PanelFilter = allMarshals,
  width = 100,
  color = false,
  scopeLabel = '全部项目',
  activity: CommanderActivity[] = []
): string {
  const model = panelModel(heartbeat, tick, now, filter, scopeLabel, undefined, activity),
    commanderLines = model.commanderActivity.map(row => commanderActivityLabel(row, now)),
    drift = driftAt(model.heartbeatAt, now),
    checkedAge = Math.max(0, Math.floor((now - Date.parse(model.checkedAt)) / 1000)),
    health = !model.health.alive
      ? '巡检可能停了'
      : model.health.failedStages.length
        ? `巡检运行中·${model.health.failedStages.join('、')}异常`
        : '巡检正常',
    lines = [
      `心跳面板｜${model.projects}｜${engineDateTime(now)}｜${health}`,
      ...commanderLines,
      '',
      '需要处理',
    ];
  if (width < 60) {
    const attention = model.attention.at(0),
      attnRun = model.attention.find(item => item.run),
      orderedRuns = attnRun
        ? [
            ...model.runs.filter(r => r.id === attnRun.id && r.project === attnRun.project),
            ...model.runs.filter(r => !(r.id === attnRun.id && r.project === attnRun.project)),
          ]
        : model.runs,
      clock = engineDateTime(now).slice(11, 16),
      headerFixed = `心跳｜｜${clock}｜${health}`,
      compact = [
        `心跳｜${fit(model.projects, Math.max(1, width - Bun.stringWidth(headerFixed)))}｜${clock}｜${health}`,
        `异常 ${String(model.health.failedStages.length)}｜数据 ${String(checkedAge)}s前｜在跑 ${String(model.stats.running)}｜等待 ${String(model.stats.waiting)}`,
        ...commanderLines,
        attention ? `需处理｜${shortRunId(attention.id)}｜${attention.text}` : '需处理｜无',
        ...(model.attention.length > 1 ? [`+${String(model.attention.length - 1)} 条需处理`] : []),
        ...(orderedRuns.length
          ? orderedRuns.map((run, index) => {
              const pkg = packageProgressText(run, true);
              return `${index === 0 ? '当前' : '在跑'}｜${shortRunId(run.id)}｜${run.stage}${pkg ? `｜${pkg}` : ''}｜已用 ${run.elapsed_s === null ? '未知' : panelDuration(run.elapsed_s + drift)}`;
            })
          : ['当前｜暂无在跑任务']),
      ];
    return compact.map(line => fit(line, Math.max(1, width))).join('\n');
  }
  lines.push(
    ...(model.attention.length
      ? model.attention.map(item =>
          item.run
            ? `! ${shortRunId(item.id)}｜${item.project}｜${item.text}｜${generalState(item.run, drift)}`
            : `! ${shortRunId(item.id)}｜${item.project}｜${item.text}｜${attentionWait(item, drift)}${item.next ? `｜下一步：${item.next}` : ''}`
        )
      : ['无']),
    '',
    '进行中'
  );
  lines.push(
    ...model.heavyQueue.map(
      item =>
        `⏳ 排队等重型名额 ${panelDuration(item.queued_s + drift)} · 持有者 ${item.holders.length ? item.holders.map(holder => `${fit(holder.command, 24)} (${panelDuration(holder.running_s + drift)})`).join('、') : '未知'}`
    )
  );
  if (!model.runs.length) lines.push('暂无在跑任务');
  for (const run of model.runs) {
    const elapsed = run.elapsed_s === null ? '未知' : panelDuration(run.elapsed_s + drift),
      activity =
        run.last_activity_s === null
          ? '未知'
          : run.last_activity_s + drift < 60
            ? '刚刚'
            : `≥${panelDuration(run.last_activity_s + drift)} 前`;
    const progress = run.progress
      ? `${String(Math.floor(((run.progress.elapsed_s ?? 0) + drift) / 60))}/${String(Math.floor(run.progress.budget_s / 60))} 分钟 · ${run.progress.last_event_s === null ? '最近事件未知' : `最近事件 ${String(run.progress.last_event_s + drift)}s 前`}`
      : `已用 ${elapsed}｜最近活动 ${activity}`;
    const pkgText = packageProgressText(run),
      concurrent = run.activeNodes && run.activeNodes.length > 1 ? run.activeNodes : undefined;
    lines.push(
      `${shortRunId(run.id)}｜${run.project}｜${run.title}`,
      `  阶段 ${run.stage}｜执行者 ${run.roles.join('、')}`,
      ...(pkgText
        ? [`  ${pkgText}`]
        : concurrent
          ? [`  并发 ${concurrent.map(n => `${n.node ?? n.stage}·${n.role}`).join('、')}`]
          : []),
      `  ${progress}｜将军 ${generalState(run, drift)}`
    );
  }
  lines.push(
    '',
    `统计｜在跑 ${String(model.stats.running)}｜等待 ${String(model.stats.waiting)}｜待回收 ${String(model.stats.reclaimPending)}｜历史遗留 ${String(model.stats.legacy)}（需确认）`
  );
  const output = lines.map(line => fit(line, Math.max(1, width)));
  return color
    ? output
        .map(line =>
          /^(?:心跳面板|需要处理|进行中|统计)/.test(line)
            ? `\x1b[1;36m${line}\x1b[0m`
            : line.startsWith('! ')
              ? `\x1b[33m${line}\x1b[0m`
              : line
        )
        .join('\n')
    : output.join('\n');
}

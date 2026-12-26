import { parseDbTimestamp } from '@archon/workflows/duration';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, chmodSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { elapsedAt } from '../board/data';
import { dirname, join } from 'node:path';
import { engineDateTime, engineDay, home, loadTiers, WETAMP, writeAtomic } from '../config';
import type { RelayQuotaCache, RelayQuotaPool } from '../relay-quota';
import { residentHash } from '../generate';
import { ownerLabel } from '../coord';
import { lock } from '../archon';
import { alive } from '../jobs';
import { createLoader, type Snapshot } from '../board/data';
import { fmtTokens, requestUsageRefresh } from '../usage';
import { cockpit } from '../board/cockpit';
import { consoleLaunchdLabel, consoleLaunchdPlist, parseArgs } from '../cli';
import { episodeOf } from '../memory';
import { memoryOverview, memoryPanel } from './memory';
import { makeWritable } from '../engine';
import { normalizeLaunchdPath } from '../launchd-path';
import { bootstrapLaunchd, bootoutLaunchd, kickstartLaunchd, printLaunchd } from '../launchd';
import { hudEvents, HudEventsUnsupported, observedUsage } from './events';

interface LegacyWebState {
  port: number;
  pid: number;
  token: string;
  started_at: string;
  uid?: number;
  server_pid?: number;
  internal_port?: number;
}
export interface WebState extends LegacyWebState {
  engine_hash: string;
  socket: string;
  label: string;
}
type ConsoleState = WebState | LegacyWebState;
const stateFile = (): string => join(home().sa, 'web.json');
export function webState(): ConsoleState | null {
  try {
    return JSON.parse(readFileSync(stateFile(), 'utf8')) as ConsoleState;
  } catch {
    return null;
  }
}
export const webUrl = (s: ConsoleState): string =>
  `http://127.0.0.1:${String(s.port)}/console?t=${s.token}`;
const label = consoleLaunchdLabel;
const domain = (): string => `gui/${String(process.getuid?.())}`;
const job = (): string => `${domain()}/${label()}`;
const loaded = (): boolean => printLaunchd(job()).status === 0;
export const needsRestart = (s: ConsoleState, current = residentHash()): boolean =>
  !('engine_hash' in s) || s.engine_hash !== current;
type PsReader = (pid: number, field: 'uid' | 'lstart' | 'command' | 'ppid') => string;
const readPs: PsReader = (pid, field) =>
  execFileSync('ps', ['-p', String(pid), '-o', `${field}=`], { encoding: 'utf8' }).trim();
// The record is written after both processes start; it need not contain a UID.
export function legacyPids(
  s: ConsoleState,
  ps: PsReader = readPs,
  live = alive,
  wetamp = WETAMP
): number[] {
  if ('label' in s) return [];
  const pids = [
    ...new Set([s.pid, s.server_pid].filter((p): p is number => p !== undefined && live(p))),
  ];
  const refuse = (field: string): never => {
    throw new Error(`console owner ambiguous; legacy PID migration refused: ${field}`);
  };
  for (const pid of pids) {
    const uid = Number(ps(pid, 'uid')),
      started = Date.parse(ps(pid, 'lstart')),
      argv = ps(pid, 'command'),
      recorded = Date.parse(s.started_at);
    const expected =
      pid === s.pid
        ? [process.execPath, join(wetamp, 'src/cli.ts'), 'console', 'serve'].join(' ')
        : [
            process.execPath,
            '--no-env-file',
            join(wetamp, 'src/web/archon.ts'),
            String(s.internal_port),
          ].join(' ');
    if (uid !== process.getuid?.() || (s.uid !== undefined && s.uid !== uid)) refuse('uid');
    if (
      argv !== expected &&
      !(
        pid === s.pid &&
        argv === [process.execPath, join(wetamp, 'src/cli.ts'), 'web', 'serve'].join(' ')
      )
    )
      refuse('argv');
    if (!Number.isFinite(recorded)) refuse('started_at');
    if (!Number.isFinite(started) || started > recorded + 1000) refuse('lstart');
    if (pid === s.server_pid && pids.includes(s.pid) && Number(ps(pid, 'ppid')) !== s.pid)
      refuse('ppid');
  }
  return pids;
}
export async function migrate(
  s: ConsoleState,
  ps: PsReader = readPs,
  live = alive,
  terminate = (pid: number): void => {
    process.kill(pid, 'SIGTERM');
  },
  sleep = Bun.sleep
): Promise<void> {
  if ('label' in s) return;
  const pids = legacyPids(s, ps, live);
  for (const pid of pids)
    if (live(pid)) {
      legacyPids(s, ps, live);
      terminate(pid);
    }
  for (let i = 0; i < 300 && pids.some(live); i++) await sleep(50);
  if (pids.some(live)) throw new Error('legacy console still stopping');
  const current = webState();
  if (
    current &&
    !('label' in current) &&
    current.pid === s.pid &&
    current.started_at === s.started_at
  )
    unlinkSync(stateFile());
}
export function consoleStatus(s: ConsoleState | null, launched: boolean, live = alive) {
  const pid_alive = !!s && live(s.pid),
    server_pid_alive =
      s && 'label' in s && !s.server_pid ? pid_alive : !!s?.server_pid && live(s.server_pid);
  return {
    state: launched
      ? pid_alive
        ? 'running'
        : 'starting'
      : s && !('label' in s) && (pid_alive || server_pid_alive)
        ? 'legacy'
        : 'stopped',
    pid_alive,
    server_pid_alive,
  };
}
/** Detached console children receive no ambient credentials or adapter settings. */
export function consoleEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [
    'HOME',
    'PATH',
    'TMPDIR',
    'TZ',
    'SA_CONSOLE_LABEL',
    'SA_LAUNCHD_DIR',
    'SA_CONSOLE_PORT',
    'SA_CONSOLE_WEB_DIST',
  ])
    if (process.env[key]) env[key] = process.env[key];
  if (env.PATH) env.PATH = normalizeLaunchdPath(env.PATH);
  return {
    ...env,
    SUPERAGENT_HOME: home().sa,
    ARCHON_HOME: home().archon,
    HOST: '127.0.0.1',
    NODE_ENV: 'production',
    ARCHON_TELEMETRY_DISABLED: '1',
    DO_NOT_TRACK: '1',
  };
}
export function consoleProgramArguments(): string[] {
  const args = [
    process.execPath,
    '--no-env-file',
    '--preload',
    join(WETAMP, 'src/web/archon.ts'),
    join(WETAMP, 'src/cli.ts'),
    'console',
    'serve',
  ];
  const jail = join(process.env.HOME ?? '', '.wetamp/jail');
  return existsSync(join(jail, 'installed'))
    ? [join(jail, 'secret-env.sh'), join(jail, 'ai-jail'), ...args]
    : args;
}
/** Panel data is a projection of cockpit, never a separate collector. */
// prettier-ignore
function quotaOverview() {
  try {
    const root = process.env.SUPERAGENT_HOME;
    if (!root) return null;
    const q = JSON.parse(readFileSync(join(root, 'relay-quota.json'), 'utf8')) as RelayQuotaCache;
    if (!Number.isFinite(q.at)) return null;
    const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
    const pool = (p?: RelayQuotaPool) => {
      const level = p?.level;
      return {
        today_usd: number(p?.today?.cost),
        five_hour_pct: number(p?.five_hour?.remaining_pct),
        seven_day_pct: number(p?.seven_day?.remaining_pct),
        accounts_available: number(p?.accounts_available),
        accounts_total: number(p?.accounts_total),
        level: level === 'ok' || level === 'low' || level === 'exhausted' ? level : null,
      };
    };
    const limits = loadTiers().routing.budget;
    return {
      at: new Date(q.at).toISOString(),
      stale: Date.now() - q.at > 30 * 60e3,
      claude: { ...pool(q.claude), today_usd: number(q.claude?.today?.cost ?? q.claude_daily_usd), daily_usd: limits.claude_daily_usd, medium_usd: limits.claude_medium_usd },
      codex: { ...pool(q.codex), warning_usd: limits.codex_warning_usd },
      ...(q.gemini ? { gemini: pool(q.gemini) } : {}),
    };
  } catch { return null; }
}
export function overview(
  s: Snapshot,
  snapshotAt = s.at,
  servedAt = new Date().toISOString(),
  observed?: import('../board/cockpit').Observations
) {
  const now = Date.parse(s.at),
    c = cockpit(s, now, observed),
    day = engineDay(now);
  const today = new Set(
    s.rows
      .filter(
        r =>
          parseDbTimestamp(r.started_at) <= now && engineDay(parseDbTimestamp(r.started_at)) === day
      )
      .map(r => r.run_id)
  );
  const durations = new Map(s.rows.map(r => [r.run_id, elapsedAt(r, now)]));
  const counts = new Map(observed?.runs);
  for (const x of s.usage?.sessions ?? []) {
    const id = x.owner?.run_id;
    if (id && (observed || s.usage?.status === 'ok'))
      counts.set(id, (counts.get(id) ?? 0) + x.total);
  }
  const order = new Map(s.rows.map(r => [r.run_id, parseDbTimestamp(r.started_at)]));
  const state = (v: string): string =>
    ({
      running: '进行中',
      owner_lost: '进行中',
      completed: '完成',
      cancelled: '取消',
      failed: '失败',
      abandoned: '放弃',
      pending: '启动中',
      unreadable: '不可读',
      target_dirty: '待处理',
      target_checkout_changed: '待处理',
      target_advanced: '待处理',
      review_stale: '待处理',
      sync_conflict: '待处理',
    })[v] ?? (v.startsWith('held:') ? '挂起' : v);
  return {
    snapshot_at: snapshotAt,
    served_at: servedAt,
    quota: quotaOverview(),
    at: engineDateTime(now).slice(11, 16),
    metrics: c.metrics,
    running: c.tree.length,
    needs: c.needs.map(r => ({
      project: r.project,
      question: r.question,
      waiting: r.waiting,
      id: r.id,
      state: r.state,
      stage: r.stage,
      decision: r.decision,
    })),
    tokenRows: c.tokenRows,
    runs: c.runs
      .filter(r => today.has(r.id))
      .sort((a, b) => (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0))
      .map(r => ({
        id: r.id,
        url: r.url,
        project: r.project,
        title: r.title,
        ...(r.coordination ? { coordination: r.coordination } : {}),
        role: r.role,
        tokens: r.tokens === '未知' ? '—' : r.tokens,
        elapsed: r.elapsed,
        seconds: durations.get(r.id),
        count: counts.get(r.id),
        state: state(r.state),
        stage: r.stage,
        node: r.node,
        pct: r.progress.pct,
        eta_s: r.progress.eta_s,
      })),
    tree: c.tree.map(r => ({
      id: r.id,
      project: r.project,
      title: r.title,
      stage: r.stage,
      pct: r.progress.pct,
      children: r.children.map(n => ({ id: n.id, role: n.role, pct: n.progress.pct })),
    })),
  };
}
export type WebSnapshot = Snapshot & { web?: ReturnType<typeof overview> };
export const webOverview = (s: Snapshot, snapshotAt?: string): ReturnType<typeof overview> => {
  const prepared = (s as WebSnapshot).web;
  return prepared
    ? { ...prepared, snapshot_at: snapshotAt ?? prepared.snapshot_at }
    : overview(s, snapshotAt, new Date().toISOString(), observedUsage(s));
};
export const html = (s: string | number): string =>
  String(s).replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c
  );
// prettier-ignore
export function panel(d: Partial<ReturnType<typeof overview>>, body?: string): string {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>superagent</title><style>
/* Colors from packages/web/src/experiments/console/theme.css. */
:root{color-scheme:dark;--surface:oklch(0.175 0.007 265);--surface-elevated:oklch(0.205 0.009 265);--border:oklch(0.275 0.012 265);--text-primary:oklch(0.975 0.004 265);--text-secondary:oklch(0.745 0.014 265);--brand-teal:oklch(0.755 0.165 168)}
body{background:var(--surface);color:var(--text-primary);font:15px system-ui;margin:24px auto;padding:0 20px;max-width:1200px}a{color:var(--brand-teal)}header{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap}h1{font-size:20px}h2{font-size:17px}section{margin-top:24px;overflow:auto}table{width:100%;border-collapse:collapse;background:var(--surface-elevated)}td,th{text-align:left;padding:10px;border-bottom:1px solid var(--border)}p,small{color:var(--text-secondary)}#tokens td:not(:first-child){font-variant-numeric:tabular-nums;text-align:right}li{margin:12px 0}
</style><body>${
    body ??
    sections(d)
  }${body === undefined ? `<script>
const stream=new EventSource('/sa/events');
stream.onmessage=event=>{
  const template=document.createElement('template');
  template.innerHTML=JSON.parse(event.data).sections;
  for(const id of ['metrics','needs','tokens','runs']){
    const old=document.getElementById(id), next=template.content.querySelector('#'+id);
    if(old && next) old.replaceWith(next);
    else if(old) old.remove();
    else if(next) document.getElementById('metrics').after(next);
  }
};
</script>` : '<script>setInterval(()=>location.reload(),15000)</script>'}</body></html>`;
}
// prettier-ignore
function sections(d: Partial<ReturnType<typeof overview>>): string {
  const rows = d.tokenRows,
    models = [...new Set(rows?.flatMap(r => Object.keys(r.models)) ?? [])].sort();
  const cells = (xs: (string | number)[]): string => xs.map(x => `<td>${html(x)}</td>`).join('');
  const recent = d.runs?.slice(0, 8) ?? [];
  const bar = (label: string, value: number, max: number, color: string) =>
    `<div>${html(label)} <svg width="120" height="10" role="img" aria-label="${html(label)}"><rect width="${String(100 * value / Math.max(1,max))}%" height="10" fill="${color}"/></svg></div>`;
  const distribution = rows?.flatMap(r => Object.entries(r.models).map(([m,n]) => [r.role+' · '+m,n] as const)) ?? [];
  const peak = Math.max(...distribution.map(x => x[1]));
  const seconds = Math.max(...recent.map(r => r.seconds ?? 0)), tokens = Math.max(...recent.map(r => r.count ?? 0));
  return `<header id="metrics"><h1>superagent · 跑 ${String(d.running ?? 0)} · 等你 ${String(d.needs?.length ?? 0)} · 今日 ${String(d.metrics?.completed ?? 0)}/${String(d.metrics?.decided ?? 0)}</h1><p>更新 ${html(d.at ?? '—')} · <a href="/console">Archon 控制台</a> · <a href="/sa/memory">经验与进化</a></p></header>
${d.needs?.length ? `<section id="needs"><h2>需要你</h2><p>按当前具名选项处理；手机未授权或不支持的事项请在 Mac 处理</p><ul>${d.needs.map(r => `<li>${html(r.project)} · ${html(r.question)} · 已等待 ${html(r.waiting)}</li>`).join('')}</ul></section>` : ''}
<section id="tokens"><h2>今日 token</h2>${distribution.map(([name,n])=>bar(name+' '+fmtTokens(n),n,peak,'var(--brand-teal)')).join('')}<table><thead><tr><th>角色</th><th>合计</th>${models.map(m => `<th>${html(m)}</th>`).join('')}</tr></thead><tbody>${rows ? rows.map(r => `<tr>${cells([r.role, fmtTokens(r.total), ...models.map(m => fmtTokens(r.models[m] ?? 0))])}</tr>`).join('') : '<tr><td colspan="2">今日用量未知</td></tr>'}</tbody></table><p>本机日志与引擎已观测用量。未归属：没有 superagent 派发证据的交互终端会话；证据不足的会话也保留在此，不猜角色。</p></section>
<section id="runs"><h2>今日 run</h2>${recent.map(r=>`<p>${html(r.project)} · ${html(r.id)}</p>`+(r.seconds == null?'':bar('用时 '+r.elapsed,r.seconds,seconds,'var(--brand-teal)'))+(r.count == null?'':bar('token '+r.tokens,r.count,tokens,'currentColor'))).join('')}<table><thead><tr><th>项目</th><th>任务</th><th>run</th><th>角色·模型</th><th>token</th><th>用时</th><th>状态</th></tr></thead><tbody>${(d.runs ?? []).map(r => `<tr>${cells([r.project + (r.coordination ? ` · ${ownerLabel(r.coordination.owner)} ${r.coordination.presence.state} 交接${String(r.coordination.pending)}` : ''), r.title])}<td>${r.url ? `<a href="${html(r.url)}">${html(r.id)}</a>` : html(r.id)}</td>${cells([r.role, r.tokens, r.elapsed, r.state])}</tr>`).join('')}</tbody></table></section>`;
}

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
// prettier-ignore
export function handler(
  port: number,
  token: string,
  get: () => Record<string, unknown>,
  upstream: string,
  forward: typeof fetch = fetch,
  unix?: string,
  snapshot: () => Snapshot = () => ({ at: new Date().toISOString(), summary: {}, rows: [] }),
  update: (force?: boolean) => Promise<void> = () => Promise.resolve(),
  memorySnapshot: () => Promise<Snapshot> = () => Promise.resolve(snapshot())
): (r: Request) => Promise<Response> {
  const listeners = new Set<(frame: Uint8Array) => void>();
  const watchers: FSWatcher[] = [];
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let refreshing = false, dirty = false;
  const publish = async () => {
    if (refreshing) { dirty = true; return; }
    refreshing = true;
    try {
      await update(true);
      if (!listeners.size) return;
      const data = get();
      broadcast('data: ' + JSON.stringify({ ...data, sections: sections(data) }) + '\n\n');
    } catch {
      broadcast('event: unavailable\ndata: {}\n\n');
    } finally {
      refreshing = false;
      if (dirty && listeners.size) schedule();
      dirty = false;
    }
  };
  function broadcast(message: string) {
    const bytes = new TextEncoder().encode(message);
    for (const send of listeners) send(bytes);
  }
  function schedule() {
    if (listeners.size && !debounce) debounce = setTimeout(() => {
      debounce = undefined;
      void publish();
    }, 150);
  }
  function subscribe(signal: AbortSignal) {
    let stop: () => void;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (bytes: Uint8Array) => {
          if ((controller.desiredSize ?? 0) > 0) controller.enqueue(bytes);
        };
        stop = () => {
          signal.removeEventListener('abort', abort);
          if (!listeners.delete(send) || listeners.size) return;
          for (const watcher of watchers.splice(0)) watcher.close();
          clearTimeout(debounce);
          clearInterval(heartbeat);
          debounce = undefined;
        };
        function abort() { stop(); controller.close(); }
        if (signal.aborted) { controller.close(); return; }
        signal.addEventListener('abort', abort, { once: true });
        listeners.add(send);
        if (listeners.size === 1) {
          for (const dir of new Set([home().sa, home().archon])) {
            try {
              const watcher = watch(dir, (_, file) => {
                if (!file || /^(?:(state|archon)\.db(-wal)?|heartbeat\.json)$/.test(file)) schedule();
              });
              watcher.on('error', () => { watcher.close(); });
              watchers.push(watcher);
            } catch { /* Periodic snapshots cover missing directories. */ }
          }
          heartbeat = setInterval(schedule, 15000);
        }
        if (!refreshing) void publish();
      },
      cancel() { stop(); },
    });
  }
  return async r => {
    const headers: Record<string, string> = {
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
    };
    const respond = (body: string, status: number, type = 'text/plain'): Response =>
      new Response(r.method === 'HEAD' ? null : body, {
        status,
        headers: { ...headers, 'Content-Type': `${type}; charset=utf-8` },
      });
    if (
      ![`127.0.0.1:${String(port)}`, `localhost:${String(port)}`].includes(
        r.headers.get('host') ?? ''
      )
    )
      return respond('Forbidden', 403);
    if (!['GET', 'HEAD'].includes(r.method))
      return respond('写操作请用 superagent decide 或 Mac 提醒', 403);
    const url = new URL(r.url),
      supplied = url.searchParams.get('t'),
      cookie = /(?:^|;\s*)sa_web=([^;]*)/.exec(r.headers.get('cookie') ?? '')?.[1];
    if (!(supplied && same(supplied, token)) && !(cookie && same(cookie, token)))
      return respond('Unauthorized', 401);
    if (supplied && same(supplied, token))
      headers['Set-Cookie'] = `sa_web=${token}; HttpOnly; SameSite=Strict; Path=/`;
    if (['/sa', '/sa/data', '/sa/memory'].includes(url.pathname)) {
      try { await update(); } catch { return respond('Snapshot unavailable', 503); }
    }
    if (url.pathname === '/sa') return respond(panel(get()), 200, 'text/html');
    if (url.pathname === '/sa/memory') {
      try {
        const all = url.searchParams.get('filter') === 'all';
        return respond(
          memoryPanel(memoryOverview(await memorySnapshot(), undefined, all), all),
          200,
          'text/html'
        );
      } catch {
        return respond('Memory unavailable', 503);
      }
    }
    if (url.pathname === '/sa/memory/episode') {
      const id = url.searchParams.get('id') ?? '';
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) return respond('Not Found', 404);
      try {
        const e = episodeOf(id);
        return e
          ? respond(JSON.stringify(e, null, 2), 200, 'application/json')
          : respond('Not Found', 404);
      } catch {
        return respond('Not Found', 404);
      }
    }
    if (url.pathname === '/sa/data') return respond(JSON.stringify(get()), 200, 'application/json');
    if (url.pathname === '/sa/events') {
      if (url.searchParams.get('stream') === '1' || r.headers.get('accept')?.includes('text/event-stream'))
        return new Response(r.method === 'HEAD' ? null : subscribe(r.signal), {
          headers: { ...headers, 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' },
        });
      try {
        const page = hudEvents(url.searchParams.get('after'), url.searchParams.get('limit'));
        return respond(JSON.stringify(page), 200, 'application/json');
      } catch (error) {
        return error instanceof HudEventsUnsupported
          ? respond(error.message, 501)
          : respond('Events unavailable', 503);
      }
    }
    if (url.pathname === '/api/overview') return respond('Not Found', 404);
    url.searchParams.delete('t');
    try {
      const target = new URL(upstream);
      target.pathname = url.pathname;
      target.search = url.search;
      const pass = new Headers();
      for (const key of ['accept', 'last-event-id', 'range']) {
        const value = r.headers.get(key);
        if (value) pass.set(key, value);
      }
      const response = await forward(target, {
        method: r.method,
        headers: pass,
        signal: r.signal,
        redirect: 'manual',
        ...(unix ? { unix } : {}),
      });
      const result = new Headers(response.headers);
      for (const [key, value] of Object.entries(headers)) result.set(key, value);
      if (r.method !== 'HEAD' && response.headers.get('content-type')?.includes('text/html')) {
        const html = (await response.text()).replace(
          '</body>',
          '<a href="/sa" style="position:fixed;right:12px;bottom:12px;z-index:9999">superagent 角色·模型·token</a></body>'
        );
        result.delete('content-length');
        result.delete('content-encoding');
        return new Response(html, { status: response.status, headers: result });
      }
      return new Response(r.method === 'HEAD' ? null : response.body, {
        status: response.status,
        headers: result,
      });
    } catch {
      return respond('Archon console unavailable', 502);
    }
  };
}
export const WEB_BUILD_FLAGS = ['--bun', 'x', 'vite', 'build', '--configLoader', 'native'];
export async function ensureWebDist(hash = residentHash()): Promise<void> {
  const { observerDist } = await import('./archon');
  const dist = observerDist(),
    stamp = join(dist, '.superagent-engine');
  if (
    existsSync(join(dist, 'index.html')) &&
    existsSync(stamp) &&
    readFileSync(stamp, 'utf8') === hash
  )
    return;
  if (existsSync(dist)) makeWritable(dist);
  const p = Bun.spawn([process.execPath, ...WEB_BUILD_FLAGS, '--outDir', dist], {
    cwd: join(WETAMP, '../packages/web'),
    env: consoleEnv(),
    stdout: 'ignore',
    stderr: 'inherit',
    timeout: 90000,
  });
  if ((await p.exited) !== 0) throw new Error('build:web failed');
  writeFileSync(stamp, hash);
}
/** Only authenticated snapshot requests do work; concurrent readers share one load. */
export function createDemandSnapshot(
  load = createLoader(),
  refresh = requestUsageRefresh,
  freshMs = 2200,
  now = Date.now,
  wait: (ms: number) => Promise<unknown> = Bun.sleep
): {
  snapshot: () => Snapshot;
  snapshotAt: () => string | undefined;
  update: (force?: boolean) => Promise<void>;
} {
  let snapshot: Snapshot = { summary: {}, rows: [], at: new Date().toISOString() };
  let pending: Promise<void> | undefined;
  let loadedAt: number | undefined;
  let viewedAt: number | undefined;
  let refreshedAt: number | undefined;
  let timer: Promise<void> | undefined;
  const active = (): boolean => viewedAt !== undefined && now() - viewedAt <= 15_000;
  const arm = (): void => {
    if (timer || pending || loadedAt === undefined || !active()) return;
    timer = wait(Math.max(0, freshMs - (now() - loadedAt))).then(() => {
      timer = undefined;
      if (!active()) return;
      if (loadedAt !== undefined && now() - loadedAt >= freshMs) void reload().catch(logFailure);
      else arm();
    });
  };
  const logFailure = (e: unknown): void => {
    console.error(`console snapshot refresh failed: ${(e as Error).message}`);
  };
  const reload = (): Promise<void> =>
    (pending ??= (async () => {
      snapshot = await load(200);
      loadedAt = now();
      if (refreshedAt === undefined || loadedAt - refreshedAt >= 300_000) {
        refresh();
        refreshedAt = loadedAt;
      }
    })().finally(() => {
      pending = undefined;
      arm();
    }));
  return {
    snapshot: () => snapshot,
    snapshotAt: () => (loadedAt === undefined ? undefined : new Date(loadedAt).toISOString()),
    update: force => {
      if (force) {
        viewedAt = undefined;
        return reload();
      }
      viewedAt = now();
      if (loadedAt === undefined) return reload();
      if (now() - loadedAt >= freshMs) void reload().catch(logFailure);
      else arm();
      return Promise.resolve();
    },
  };
}

type WorkerReply =
  | { ready: true }
  | {
      id: number;
      snapshot?: Snapshot | string;
      error?: string;
      load_ms?: number;
      rss?: number;
      profile?: Record<string, number>;
    };
interface WorkerRequest {
  id: number;
  limit: number;
}
interface SnapshotWorker {
  onMessage: ((message: WorkerReply) => void) | null;
  onError: ((error: Error) => void) | null;
  send(message: WorkerRequest): void;
  terminate(): void;
}
function spawnSnapshotWorker(): SnapshotWorker {
  let terminated = false;
  const child = Bun.spawn(
    [process.execPath, '--no-env-file', join(WETAMP, 'src/web/snapshot-worker.ts')],
    {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'inherit',
      ipc: (message: unknown) => bridge.onMessage?.(message as WorkerReply),
    }
  );
  const bridge: SnapshotWorker = {
    onMessage: null,
    onError: null,
    send: message => {
      child.send(message);
    },
    terminate: () => {
      terminated = true;
      child.kill();
    },
  };
  void child.exited.then(code => {
    if (!terminated) bridge.onError?.(new Error(`snapshot subprocess exited ${String(code)}`));
  });
  return bridge;
}
export function createWorkerSnapshotLoader(
  fallback = createLoader(),
  spawn: () => SnapshotWorker = spawnSnapshotWorker,
  options: {
    maxRssBytes?: number;
    maxRounds?: number;
    onSample?: (sample: {
      load_ms: number;
      round_ms: number;
      rss: number;
      profile?: Record<string, number>;
    }) => void;
  } = {}
): ReturnType<typeof createLoader> {
  let worker: SnapshotWorker | undefined;
  let ready = false;
  let next = 0;
  let rounds = 0;
  let recycle = false;
  const pending = new Map<
    number,
    {
      limit: number;
      started: number;
      resolve: (snapshot: Snapshot) => void;
      reject: (error: Error) => void;
    }
  >();
  const start = (): SnapshotWorker => {
    const active = spawn();
    active.onMessage = message => {
      if ('ready' in message) {
        ready = true;
        for (const [id, request] of pending) active.send({ id, limit: request.limit });
        return;
      }
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      const sample = {
        load_ms: message.load_ms ?? 0,
        round_ms: performance.now() - request.started,
        rss: message.rss ?? 0,
        profile: message.profile,
      };
      options.onSample?.(sample);
      recycle ||=
        ++rounds >= (options.maxRounds ?? 500) ||
        sample.rss > (options.maxRssBytes ?? 1536 * 1024 * 1024);
      if (message.snapshot)
        request.resolve(
          typeof message.snapshot === 'string'
            ? (JSON.parse(message.snapshot) as Snapshot)
            : message.snapshot
        );
      else request.reject(new Error(message.error ?? 'snapshot worker failed'));
      if (recycle && pending.size === 0) {
        console.log(
          `snapshot worker recycled: rounds=${String(rounds)} rss_mb=${(sample.rss / 1024 / 1024).toFixed(1)} load_ms=${sample.load_ms.toFixed(1)}`
        );
        active.terminate();
        if (worker === active) worker = undefined;
        ready = recycle = false;
        rounds = 0;
      }
    };
    active.onError = error => {
      const requests = [...pending.values()];
      pending.clear();
      active.terminate();
      if (worker === active) {
        worker = undefined;
        ready = false;
      }
      console.error(`snapshot worker failed: ${error.message}; falling back to main thread`);
      for (const request of requests) fallback(request.limit).then(request.resolve, request.reject);
    };
    return active;
  };
  process.once('exit', () => worker?.terminate());
  return limit =>
    new Promise<Snapshot>((resolve, reject) => {
      const id = ++next;
      pending.set(id, { limit, started: performance.now(), resolve, reject });
      try {
        const active = (worker ??= start());
        if (ready) active.send({ id, limit });
      } catch (error) {
        pending.delete(id);
        console.error(
          `snapshot worker failed: ${(error as Error).message}; falling back to main thread`
        );
        fallback(limit).then(resolve, reject);
      }
    });
}
// prettier-ignore
async function serve(): Promise<void> {
  mkdirSync(home().sa, { recursive: true });
  const held = lock(join(home().sa, 'web.lock'));
  if (!held.ok) throw new Error('console already running');
  const dir = join(home().sa, 'console'),
    socket = join(dir, 'archon.sock');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  let server: ReturnType<typeof Bun.serve> | undefined;
  const token = randomBytes(32).toString('hex'),
    hash = residentHash(),
    load = createWorkerSnapshotLoader(),
    memoryLoad = createLoader();
  const demand = createDemandSnapshot(load);
  let projected: { snapshot: Snapshot; value: ReturnType<typeof overview> } | undefined;
  const getOverview = () => {
    const snapshot = demand.snapshot();
    if (projected?.snapshot !== snapshot)
      projected = { snapshot, value: webOverview(snapshot, demand.snapshotAt()) };
    return { ...projected.value, served_at: new Date().toISOString() };
  };
  const cleanup = (): void => {
    if (existsSync(socket)) unlinkSync(socket);
    if (webState()?.pid === process.pid) unlinkSync(stateFile());
  };
  process.once('exit', cleanup);
  try {
    await ensureWebDist(hash);
    if (existsSync(socket)) unlinkSync(socket); // Exclusive web.lock proves there is no console owner.
    const { startObserver } = await import('./archon');
    await startObserver(socket);
    const port = Number(process.env.SA_CONSOLE_PORT ?? 39890);
    const consoleHandler = handler(port, token, getOverview, 'http://localhost', fetch, socket, () => demand.snapshot(), demand.update, () => memoryLoad(200));
    server = Bun.serve({
      hostname: '127.0.0.1',
      port,
      fetch(request, server) {
        const url = new URL(request.url);
        if (url.pathname === '/sa/events' && (url.searchParams.get('stream') === '1' || request.headers.get('accept')?.includes('text/event-stream'))) server.timeout(request, 0);
        return consoleHandler(request);
      },
    });
    writeAtomic(
      stateFile(),
      JSON.stringify({
        port: server.port ?? port,
        pid: process.pid,
        token,
        started_at: new Date().toISOString(),
        engine_hash: hash,
        socket,
        label: label(),
      } satisfies WebState)
    );
    if (existsSync(join(dir, 'error'))) unlinkSync(join(dir, 'error'));
    await new Promise<void>(resolve => {
      process.once('SIGTERM', resolve);
      process.once('SIGINT', resolve);
    });
  } catch (e) {
    writeAtomic(join(dir, 'error'), (e as Error).message);
    throw e;
  } finally {
    if (server) await server.stop(true);
    cleanup();
    held.release();
  }
}
export async function stopWeb(s = webState()): Promise<void> {
  if (s) await migrate(s);
  if (loaded()) {
    const p = bootoutLaunchd(job(), consoleLaunchdPlist());
    if (p.status !== 0) throw new Error(`console bootout failed: ${p.stderr}`);
  }
  for (
    let i = 0;
    i < 300 && (existsSync(join(home().sa, 'console/archon.sock')) || (s && alive(s.pid)));
    i++
  )
    await Bun.sleep(50);
  if (existsSync(join(home().sa, 'console/archon.sock')) || (s && alive(s.pid)))
    throw new Error('console still stopping');
}
// prettier-ignore
export async function startWeb(): Promise<WebState> {
  mkdirSync(home().sa, { recursive: true });
  const guard = lock(join(home().sa, 'web-start.lock'));
  if (!guard.ok) throw new Error('console startup already pending');
  try {
    const old = webState();
    if (old) await migrate(old);
    const xml = (s: string): string =>
      s.replace(
        /[&<>"']/g,
        c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c] ?? c
      );
    const file = consoleLaunchdPlist(),
      dir = dirname(file);
    mkdirSync(dir, { recursive: true });
    const text = `<?xml version="1.0"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${xml(label())}</string><key>ProgramArguments</key><array>${consoleProgramArguments().map(x => `<string>${xml(x)}</string>`).join('')}</array><key>EnvironmentVariables</key><dict>${Object.entries(
      consoleEnv()
    )
      .map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`)
      .join(
        ''
      )}</dict><key>WorkingDirectory</key><string>${xml(home().sa)}</string><key>KeepAlive</key><true/><key>RunAtLoad</key><true/><key>StandardOutPath</key><string>${xml(join(home().sa, 'console.log'))}</string><key>StandardErrorPath</key><string>${xml(join(home().sa, 'console.log'))}</string></dict></plist>`;
    const changed = !existsSync(file) || readFileSync(file, 'utf8') !== text;
    if (changed) writeAtomic(file, text);
    const error = join(home().sa, 'console/error');
    if (existsSync(error)) unlinkSync(error);
    if (changed && loaded()) await stopWeb(old);
    if (!loaded()) {
      const p = bootstrapLaunchd(domain(), file);
      if (p.status !== 0) throw new Error(`console bootstrap failed: ${p.stderr}`);
    } else if (changed || !old || needsRestart(old)) {
      const p = kickstartLaunchd(job(), file);
      if (p.status !== 0) throw new Error(`console kickstart failed: ${p.stderr}`);
    }
    for (let i = 0; i < 1200; i++) {
      const s = webState();
      if (s && 'label' in s && s.label === label() && !needsRestart(s) && alive(s.pid)) return s;
      await Bun.sleep(100);
      const error = join(home().sa, 'console/error');
      if (existsSync(error))
        throw new Error(`console startup failed: ${readFileSync(error, 'utf8')}`);
    }
    throw new Error('console startup timeout; inspect console status and console.log');
  } finally {
    guard.release();
  }
}
export async function refreshConsole(
  restart = startWeb,
  current = residentHash(),
  live = alive,
  // The launchd label is machine-wide; only a plist under this home's LaunchAgents dir is ours to restart.
  launched = () => existsSync(consoleLaunchdPlist()) && loaded()
): Promise<ConsoleState | null> {
  const s = webState();
  const running = !!s && live(s.pid);
  return (running ? needsRestart(s, current) : launched()) ? await restart() : s;
}
export async function webCli(argv: string[]): Promise<number> {
  const a = parseArgs(argv),
    sub = a._[1];
  if (sub === 'serve') {
    await serve();
    return 0;
  }
  if (sub === 'start') {
    const s = await startWeb();
    console.log(JSON.stringify({ port: s.port, state: 'running' }));
    return 0;
  }
  if (sub === 'stop') {
    await stopWeb();
    console.log('stopped');
    return 0;
  }
  const s = webState();
  if (sub === 'status') {
    const p = printLaunchd(job()),
      error = join(home().sa, 'console/error');
    console.log(
      JSON.stringify({
        ...consoleStatus(s, p.status === 0),
        port: s?.port,
        error: existsSync(error) ? readFileSync(error, 'utf8') : undefined,
        launchd: p.stdout
          .split('\n')
          .filter(x => /state =|last exit code =/.test(x))
          .map(x => x.trim()),
      })
    );
    return 0;
  }
  if (sub === 'url' && s && 'label' in s && loaded()) {
    const url = webUrl(s);
    if (a.flags.open)
      return await Bun.spawn(['open', url], { stdout: 'ignore', stderr: 'ignore' }).exited;
    console.log(url);
    return 0;
  }
  throw new Error('usage: superagent console start|stop|status|url [--open]');
}

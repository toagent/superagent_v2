import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { Check } from '../../../src/plan';
import type { StructuredCases } from '../../../src/contract';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

// prettier-ignore
const xmlText = (s: string): string => s.replace(/&(?:lt|gt|amp|quot|apos);/g,
  x => ({ '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'" })[x] ?? x);
// prettier-ignore
const attrs = (s: string): Record<string, string | undefined> => Object.fromEntries(
  [...s.matchAll(/([:\w.-]+)\s*=\s*(["'])(.*?)\2/gs)].map(m => [m[1], xmlText(m[3])]));
// prettier-ignore
function validXml(xml: string): boolean {
  const tags = [...xml.matchAll(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(?:"[^"]*"|'[^']*'|[^'">])*>/g)], stack: string[] = [];
  const bad = /&(?!(?:lt|gt|amp|quot|apos|#\d+|#x[\da-f]+);)/i, attr = /\s+([:\w.-]+)\s*=\s*(["'])(.*?)\2/gs;
  let end = 0, roots = 0;
  for (const match of tags) {
    const text = xml.slice(end, match.index), token = match[0]; end = match.index + token.length;
    if (bad.test(text) || (!stack.length && text.trim())) return false;
    if (token.startsWith('<?') || token.startsWith('<!--')) continue;
    if (token.startsWith('<![CDATA[')) { if (!stack.length) return false; continue; }
    if (token.startsWith('<!')) return false;
    const raw = token.slice(1, -1).trim(), closing = raw.startsWith('/'), name = /^\/?([:\w.-]+)/.exec(raw)?.[1];
    if (!name) return false;
    if (closing) { if (raw !== `/${name}` || stack.pop() !== name) return false; continue; }
    const selfClosing = /\/\s*$/.test(raw), tail = raw.slice(name.length).replace(/\/\s*$/, ''), parsed = [...tail.matchAll(attr)];
    if (tail.replace(attr, '').trim() || parsed.some(m => m[3].includes('<') || bad.test(m[3])) || new Set(parsed.map(m => m[1])).size !== parsed.length) return false;
    if (!stack.length && ++roots > 1) return false;
    if (!selfClosing) stack.push(name);
  }
  return roots === 1 && !stack.length && !xml.slice(end).trim() && !bad.test(xml.slice(end));
}
// prettier-ignore
export type ParsedCases = StructuredCases & { errors: string[]; report_error: boolean };
// prettier-ignore
interface RerunTarget { id: string; file: string; name: string; classname: string; }
// prettier-ignore
function junitCaseId(a: Record<string, string | undefined>): string {
  const legacy = `${a.classname ?? ''}::${a.name ?? ''}`;
  if (!a.file || !a.classname || !a.name) return legacy;
  const file = a.file.replace(/\\/g, '/'), module = file.replace(/\.py$/, '').split('/'), parts = a.classname.split('.');
  for (let length = Math.min(module.length, parts.length); length > 0; length--) {
    if (module.slice(-length).join('.') !== parts.slice(0, length).join('.')) continue;
    return [file, ...parts.slice(length), a.name].join('::');
  }
  return legacy;
}
// prettier-ignore
export function junitCases(path: string, expected: string[], started: number): ParsedCases | undefined {
  try {
    if (!existsSync(path) || statSync(path).mtimeMs < started) return;
    const xml = readFileSync(path, 'utf8');
    if (!validXml(xml)) return;
    const elements = xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '');
    if (![...elements.matchAll(/<testsuite\b([^>]*)>/g)].some(m => Number(attrs(m[1]).tests) > 0))
      return;
    const cases = [...elements.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)];
    const ids: string[] = [], skipped: string[] = [], errors: string[] = [], failures: StructuredCases['failures'] = [];
    for (const match of cases) {
      const a = attrs(match[1]),
        id = junitCaseId(a),
        body = match[2] || '';
      if (!a.classname || !a.name || ids.includes(id)) return;
      ids.push(id);
      if (/<skipped\b/.test(body)) skipped.push(id);
      if (/<error\b/.test(body)) errors.push(id);
      const f = /<failure\b([^>]*)>([\s\S]*?)<\/failure>|<failure\b([^>]*)\/>/.exec(body);
      if (f) {
        const fa = attrs(f[1] || f[3] || ''), text = xmlText(f[2] || '');
        failures.push({ id, type: fa.type ?? '', message: fa.message ?? '', body_hash: sha(text) });
      }
    }
    const sorted = [...failures].sort((a, b) => a.id.localeCompare(b.id));
    const report_error = [...elements.matchAll(/<error\b/g)].length > errors.length;
    const complete = !report_error && errors.length === 0 && ids.length > 0 && new Set(ids).size === ids.length &&
      JSON.stringify([...ids].sort()) === JSON.stringify([...expected].sort());
    return {
      complete,
      tests: ids.length,
      ids,
      skipped,
      errors,
      report_error,
      failures: sorted,
      failure_digest: sha(JSON.stringify(sorted.map(f => [f.id, f.type, f.message, f.body_hash]))),
      report: path,
    };
  } catch {
    return;
  }
}

// prettier-ignore
export function junitRerunTargets(path: string, failures: StructuredCases['failures']): RerunTarget[] {
  const wanted = new Set(failures.map(failure => failure.id));
  try {
    const xml = readFileSync(path, 'utf8').replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '');
    return [...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)]
      .map(match => attrs(match[1]))
      .map(a => ({ id: junitCaseId(a), file: a.file ?? '', name: a.name ?? '', classname: a.classname ?? '' }))
      .filter(target => wanted.has(target.id) && target.file && target.name);
  } catch {
    return [];
  }
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;
// prettier-ignore
const exactTestPattern = (name: string): string => `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;

export function bunRerunCommand(
  check: Check,
  target: RerunTarget,
  report: string
): string | undefined {
  if (!/(?:^|[;&|]\s*)bun\s+test(?:\s|$)/.test(check.cmd)) return;
  return [
    shellQuote(process.execPath),
    'test',
    shellQuote(target.file),
    '-t',
    shellQuote(exactTestPattern([target.classname, target.name].filter(Boolean).join(' '))),
    '--reporter=junit',
    `--reporter-outfile=${shellQuote(report)}`,
  ].join(' ');
}

// prettier-ignore
export function pytestRerunCommand(check: Check, target: RerunTarget, report: string,
  attempts: string): string | undefined {
  if (!target.file.endsWith('.py') || !/(?:^|[;&|]\s*)(?:(?:uv\s+run\s+|python\s+-m\s+))?pytest(?:\s|$)/.test(check.cmd)) return;
  return [
    'uv run --with pytest-rerunfailures==16.7 --with pytest-reportlog==1.0.0 pytest',
    shellQuote(target.id),
    '--reruns 2',
    `--report-log=${shellQuote(attempts)}`,
    `--junitxml=${shellQuote(report)}`,
    '-o junit_family=xunit1',
  ].join(' ');
}

// prettier-ignore
export function pytestAttemptCount(path: string, id: string): number {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').filter(line => {
      const event = JSON.parse(line) as { nodeid?: string; when?: string };
      return event.nodeid === id && event.when === 'call';
    }).length + 1;
  } catch {
    return 1;
  }
}

// prettier-ignore
export function mergeJunit(base: string, rerun: string, ids: string[], deadline: number,
  log: string): boolean {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return false;
  const script = join(import.meta.dir, 'junit_merge.py');
  const merged = Bun.spawnSync(
    ['python3', script, base, rerun, ...ids],
    { stdout: 'pipe', stderr: 'pipe', timeout: remaining }
  );
  if (merged.exitCode !== 0 || merged.signalCode)
    appendFileSync(log, `# junit merge failed exitCode=${String(merged.exitCode)} signalCode=${String(merged.signalCode)} remaining=${String(remaining)}\n${merged.stdout.toString()}${merged.stderr.toString()}\n`);
  return merged.exitCode === 0 && !merged.signalCode;
}

const DATE_RE = /^(?:(\d{4})-(\d{2})-(\d{2})|(\d{4})(\d{2})(\d{2}))$/;
const ISO_TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/i;

const validCalendarMs = (y: number, m: number, d: number): number | null => {
  const p = new Date(0);
  p.setUTCFullYear(y, m - 1, d);
  p.setUTCHours(0, 0, 0, 0);
  const ms = p.getTime();
  return Number.isFinite(ms) &&
    p.getUTCFullYear() === y &&
    p.getUTCMonth() === m - 1 &&
    p.getUTCDate() === d
    ? ms
    : null;
};

/** 严格公历日期解析：仅接受合法 YYYY-MM-DD 或 YYYYMMDD，拦截不存在日期与空值。 */
export function parseCalendarDate(raw: string | undefined, flag = 'date') {
  if (typeof raw !== 'string' || !DATE_RE.test(raw))
    throw new Error(`${flag} must be YYYY-MM-DD or YYYYMMDD`);
  const compact = raw.replaceAll('-', '');
  const [y, m, d] = [compact.slice(0, 4), compact.slice(4, 6), compact.slice(6, 8)];
  const utcMs = validCalendarMs(Number(y), Number(m), Number(d));
  if (utcMs === null) throw new Error(`${flag}: invalid calendar date ${raw}`);
  const isoDate = `${y}-${m}-${d}`;
  return { isoDate, compact, isoStart: `${isoDate}T00:00:00.000Z`, utcMs };
}

/** 接受 YYYY-MM-DD、YYYYMMDD 或 ISO/SQLite 时间戳，归一化为标准 UTC ISO 字符串。 */
export function parseDateOrTimestamp(raw: string | undefined, flag = '--since'): string {
  if (typeof raw === 'string' && DATE_RE.test(raw)) return parseCalendarDate(raw, flag).isoStart;
  const match = typeof raw === 'string' ? ISO_TS_RE.exec(raw) : null;
  if (!match) throw new Error(`${flag} must be YYYY-MM-DD, YYYYMMDD, or an ISO timestamp`);
  const [, y, m, d, hh, mm, ss = '00', frac = '', tz] = match;
  const z = !tz || tz.toUpperCase() === 'Z' ? 'Z' : tz.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
  const ok =
    validCalendarMs(Number(y), Number(m), Number(d)) !== null &&
    Number(hh) <= 23 &&
    Number(mm) <= 59 &&
    Number(ss) <= 59 &&
    (z === 'Z' || (Number(z.slice(1, 3)) <= 23 && Number(z.slice(4, 6)) <= 59));
  const ms = frac ? `.${frac.slice(0, 3).padEnd(3, '0')}` : '.000';
  const parsed = ok ? Date.parse(`${y}-${m}-${d}T${hh}:${mm}:${ss}${ms}${z}`) : NaN;
  if (!Number.isFinite(parsed)) throw new Error(`${flag}: invalid timestamp ${String(raw)}`);
  return new Date(parsed).toISOString();
}

export const toSqlUtcTimestamp = (raw: string, flag = '--since'): string =>
  parseDateOrTimestamp(raw, flag).replace('T', ' ').slice(0, 23);

/** 将 ISO、SQLite 空格 UTC 或公历日期字符串解析为 UTC 毫秒。 */
export function parseTimestampMs(value: string | undefined | null): number {
  if (!value) return NaN;
  if (DATE_RE.test(value)) {
    const c = value.replaceAll('-', '');
    return (
      validCalendarMs(Number(c.slice(0, 4)), Number(c.slice(4, 6)), Number(c.slice(6, 8))) ?? NaN
    );
  }
  return Date.parse(
    `${value.replace(' ', 'T')}${/[zZ]$|[+-]\d{2}:?\d{2}$/.test(value) ? '' : 'Z'}`
  );
}

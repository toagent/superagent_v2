import { lstatSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Ajv2020 from 'ajv/dist/2020';
import { join } from 'node:path';
import {
  CONSOLES,
  providerOf,
  vendorOf,
  loadTiers,
  modelRoutingPath,
  readOffline,
  validateTiers,
  WETAMP,
  writeAtomic,
  type CoderShare,
  type Console,
  type Tiers,
} from './config';

export { modelRoutingPath };
type RoutingOverride = Partial<
  Pick<Tiers['routing'], 'commander' | 'reviewer' | 'gemini' | 'grok'>
> & {
  coder?: Partial<Tiers['routing']['coder']>;
  offline?: Console[];
};
interface Validator {
  (value: unknown): value is RoutingOverride;
  errors?:
    | { instancePath: string; message?: string; params: { additionalProperty?: string } }[]
    | null;
}
let validate: Validator | undefined;
const { withLock } = createRequire(import.meta.url)('../hooks/hook-state.cjs') as {
  withLock: <T>(file: string, update: () => T) => T;
};

export function loadModelRouting(mode?: string, base = loadTiers()) {
  const path = modelRoutingPath();
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' && !lstatSync(path, { throwIfNoEntry: false }))
      return { tiers: base, overrides: {} as RoutingOverride };
    throw new Error(`${path}: /: 无法读取路由文件 (${code ?? 'unknown'})`);
  }
  try {
    let overrides: unknown;
    try {
      overrides = JSON.parse(raw);
    } catch {
      throw new Error('/: JSON 格式无效');
    }
    validate ??= new Ajv2020({ allErrors: true }).compile(
      JSON.parse(readFileSync(join(WETAMP, 'schemas/model-routing.schema.json'), 'utf8'))
    ) as Validator;
    const validator = validate;
    if (!validator(overrides))
      throw new Error(
        validator.errors
          ?.map(({ instancePath, message, params }) =>
            `${instancePath || '/'} ${message ?? '字段无效'} ${params.additionalProperty ?? ''}`.trim()
          )
          .join('；')
      );
    const routing = { ...overrides };
    delete routing.offline;
    const { coder, commander, reviewer } = routing;
    if (coder?.share) assertShareTotal(Object.values(coder.share));
    for (const [kind, config] of Object.entries(coder?.by_kind ?? {}))
      assertShareTotal(Object.values(config.share), `/coder/by_kind/${kind}/share`);
    for (const [size, config] of Object.entries(coder?.by_size ?? {}))
      if (config.share)
        assertShareTotal(Object.values(config.share), `/coder/by_size/${size}/share`);
    const tiers = validateTiers({
      ...base,
      routing: {
        ...base.routing,
        ...routing,
        ...(commander
          ? {
              commander: {
                ...commander,
                by_console: { ...base.routing.commander.by_console, ...commander.by_console },
              },
            }
          : {}),
        ...(reviewer
          ? {
              reviewer: {
                ...reviewer,
                by_console: { ...base.routing.reviewer.by_console, ...reviewer.by_console },
              },
            }
          : {}),
        coder: coder
          ? {
              models: base.routing.coder.models,
              ...(base.routing.coder.escalate_on_repair !== undefined
                ? { escalate_on_repair: base.routing.coder.escalate_on_repair }
                : {}),
              ...coder,
            }
          : base.routing.coder,
        ...(mode === 'auto' && coder?.models ? { coder_auto_fallback: true } : {}),
      },
    });
    return { tiers, overrides };
  } catch (error) {
    throw new Error(`${path}: ${(error as Error).message}`);
  }
}

export function frozenModelRouting(path: string): Tiers {
  const base = loadTiers();
  if (!lstatSync(path, { throwIfNoEntry: false })) return base;
  const { loadPolicy } = createRequire(import.meta.url)('../bin/policy-snapshot.cjs') as {
    loadPolicy: (file: string) => { routing?: Tiers['routing'] };
  };
  return { ...base, routing: loadPolicy(path).routing ?? base.routing };
}

export function initModelRouting(): string {
  const path = modelRoutingPath();
  const {
    commander,
    coder,
    reviewer: { by_console, by_risk },
    gemini,
    grok,
  } = loadTiers().routing;
  return withLock(path, () => {
    try {
      writeFileSync(
        path,
        JSON.stringify(
          { commander, coder, reviewer: { by_console, by_risk }, gemini, grok },
          null,
          2
        ) + '\n',
        {
          flag: 'wx',
          mode: 0o600,
        }
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new Error(`模型路由文件已存在：${path}`);
      throw error;
    }
    return path;
  });
}

/** 幂等增删 offline；只改该键，已有文件的其他键与权限不变，online 清空时删键。 */
export function setVendorOffline(vendors: string[], offline: boolean): Console[] {
  if (!vendors.length || !vendors.every(v => CONSOLES.includes(v as Console)))
    throw new Error(`usage: superagent models offline|online <${CONSOLES.join('|')}>...`);
  const path = modelRoutingPath();
  return withLock(path, () => {
    const current = readOffline(path);
    const next = offline
      ? [...new Set([...current, ...(vendors as Console[])])]
      : current.filter(v => !vendors.includes(v));
    if (next.length === current.length) return current;
    const routing = lstatSync(path, { throwIfNoEntry: false })
      ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)
      : {};
    if (next.length) routing.offline = next;
    else delete routing.offline;
    writeRouting(path, routing);
    return next;
  });
}

function writeRouting(path: string, routing: object): void {
  const mode = statSync(path, { throwIfNoEntry: false })?.mode ?? 0o600;
  writeAtomic(path, JSON.stringify(routing, null, 2) + '\n', mode & 0o777);
}

function assertShareTotal(values: number[], field = '/coder/share'): void {
  if (Math.abs(values.reduce((sum, value) => sum + value, 0) - 100) > 0.01 + 1e-12)
    throw new Error(`${field} 合计须为 100`);
}

export function setCoderShare(args: string[], kind?: 'frontend'): CoderShare | undefined {
  const equal = args.length === 1 && args[0] === 'equal';
  const share: CoderShare = {};
  if (!equal) {
    if (!args.length)
      throw new Error('usage: superagent models share <vendor>=<percent>... | equal');
    for (const arg of args) {
      const [name, raw, ...extra] = arg.split('=');
      const vendor = CONSOLES.find(v => v === name);
      if (
        !vendor ||
        Object.hasOwn(share, vendor) ||
        extra.length > 0 ||
        !raw ||
        !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw) ||
        Number(raw) > 100
      )
        throw new Error('models share: 厂商须唯一，比例须在 0 到 100 之间');
      share[vendor] = Number(raw);
    }
    const values = Object.values(share);
    const remaining = 100 - values.reduce((sum, value) => sum + value, 0);
    const vendors = new Set(
      loadModelRouting().tiers.routing.coder.models.map(m => vendorOf(providerOf(m)))
    );
    const unnamed = CONSOLES.filter(v => vendors.has(v) && !Object.hasOwn(share, v));
    for (const v of CONSOLES) if (!vendors.has(v)) share[v] ??= 0;
    if (remaining < -1e-12) throw new Error('/coder/share 合计不可超过 100');
    if (!unnamed.length) assertShareTotal(values);
    for (const vendor of unnamed) share[vendor] = Math.max(0, remaining) / unnamed.length;
  }
  const path = modelRoutingPath();
  return withLock(path, () => {
    const { tiers, overrides } = loadModelRouting();
    if (kind) {
      const coder = overrides.coder ?? {};
      const current = coder.by_kind?.[kind]?.share;
      if (equal ? !current : CONSOLES.every(v => current?.[v] === share[v]))
        return equal ? undefined : share;
      if (equal) delete coder.by_kind;
      else coder.by_kind = { [kind]: { share } };
      if (Object.keys(coder).length) overrides.coder = coder;
      else delete overrides.coder;
      writeRouting(path, overrides);
      return equal ? undefined : share;
    }
    if (equal && !overrides.coder?.share) return;
    const coder = overrides.coder ?? { models: tiers.routing.coder.models };
    if (equal) delete coder.share;
    else if (CONSOLES.every(v => coder.share?.[v] === share[v])) return share;
    else {
      coder.models ??= tiers.routing.coder.models;
      coder.share = share;
    }
    writeRouting(path, { ...overrides, coder });
    return coder.share;
  });
}

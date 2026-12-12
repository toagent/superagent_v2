import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadTiers, providerOf, validateTiers, WETAMP, type Tiers } from './config';

type RoutingOverride = Partial<
  Pick<Tiers['routing'], 'commander' | 'coder' | 'reviewer' | 'gemini'>
>;
interface Validator {
  (value: unknown): value is RoutingOverride;
  errors?:
    | { instancePath: string; message?: string; params: { additionalProperty?: string } }[]
    | null;
}
let validate: Validator | undefined;

export const modelRoutingPath = (): string =>
  join(process.env.SUPERAGENT_HOME ?? join(homedir(), '.superagent'), 'model-routing.json');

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
    if (!validate) {
      const require = createRequire(join(WETAMP, '../packages/workflows/package.json'));
      const Ajv = require('ajv/dist/2020') as {
        default: new (options: { allErrors: boolean }) => { compile(schema: unknown): Validator };
      };
      validate = new Ajv.default({ allErrors: true }).compile(
        JSON.parse(readFileSync(join(WETAMP, 'schemas/model-routing.schema.json'), 'utf8'))
      );
    }
    if (!validate(overrides))
      throw new Error(
        validate.errors
          ?.map(({ instancePath, message, params }) =>
            `${instancePath || '/'} ${message ?? '字段无效'} ${params.additionalProperty ?? ''}`.trim()
          )
          .join('；')
      );
    const tiers = validateTiers({
      ...base,
      routing: {
        ...base.routing,
        ...overrides,
        ...(mode === 'auto' && overrides.coder ? { coder_auto_fallback: true } : {}),
      },
    });
    if (tiers.routing.coder_auto_fallback && providerOf(tiers.routing.coder.models[0]) !== 'codex')
      throw new Error(
        'auto 模式下 coder.models 首位须为 Codex 模型。请调整顺序，或使用 single:gemini / single:claude'
      );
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
  } = loadTiers().routing;
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(
      path,
      JSON.stringify({ commander, coder, reviewer: { by_console, by_risk }, gemini }, null, 2) +
        '\n',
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
}

import * as providers from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { IAgentProvider, ProviderCapabilities } from '@archon/provider-contract';
import type { Dispatch, ProviderDispatchMiddleware } from '@archon/provider-contract/spi';
import { agyCapabilities, createAgyProvider } from '../agy-provider';
import { isGeminiModel } from '../config';
import { geminiCapabilities } from '../gemini-review';
import { wrapPolicyProvider } from '../policy-executor';
import type { DispatchProvider } from './policy-attempts';

const MANAGED = new Set<string>(['agy', 'codex', 'claude', 'gemini']);
const credentials = {
  kind: 'static',
  specs: [{ vendor: 'antigravity', displayName: 'Antigravity gateway', kinds: ['ambient'] }],
  vendorFor: () => 'antigravity',
} satisfies Parameters<typeof providers.registerProvider>[0]['credentials'];
const ambientCred = () =>
  Promise.resolve({ state: 'not_checked' as const, source: 'native' as const });

function addNeon(
  id: 'agy' | 'gemini',
  displayName: string,
  role: string,
  capabilities: ProviderCapabilities,
  factory: () => IAgentProvider
): void {
  if (providers.isRegisteredProvider(id)) return;
  providers.registerProvider({
    id,
    displayName,
    builtIn: true,
    capabilities,
    credentials,
    factory,
    parseConfig(raw) {
      const keys = Reflect.ownKeys(raw);
      if (!keys.length) return {};
      if (keys.length !== 1 || keys[0] !== 'model')
        throw new Error(`${role} uses the native gateway environment`);
      if (!isGeminiModel(raw.model))
        throw new providers.InvalidProviderRunConfigError('model', 'expected a Gemini model name');
      return { model: raw.model };
    },
  });
}

/** 幂等注册内置与 superagent 扩展 provider，不篡改 registration.factory。 */
export function registerSuperagentProviders(): void {
  registerBuiltinProviders();
  addNeon('agy', 'Antigravity CLI', 'agy', agyCapabilities, createAgyProvider);
  addNeon('gemini', 'Gemini Neon', 'Gemini review', geminiCapabilities, () => ({
    getType: () => 'gemini',
    getCapabilities: () => geminiCapabilities,
    checkCredential: ambientCred,
    sendQuery() {
      throw new Error('Gemini is available only to opted-in review nodes');
    },
  }));
}

/** 通过 ProviderDispatchMiddleware 接入策略路由，跨厂商改派直调原生 factory 避免递归。 */
export function createSuperagentDispatchMiddleware(
  resolveNative: (p: DispatchProvider) => Dispatch = p => {
    const n = providers.getRegistration(p).factory();
    return n.sendQuery.bind(n);
  }
): ProviderDispatchMiddleware {
  return (provider, next) => {
    if (!MANAGED.has(provider)) return next;
    const id = provider as DispatchProvider | 'gemini';
    const adapter = {
      getType: () => id,
      getCapabilities: () => providers.getRegistration(id).capabilities,
      checkCredential: ambientCred,
      sendQuery: next,
    };
    const wrapped = wrapPolicyProvider(adapter, id, c => resolveNative(c.provider));
    return (...args) => wrapped.sendQuery(...args);
  };
}

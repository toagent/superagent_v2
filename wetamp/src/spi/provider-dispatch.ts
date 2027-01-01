import * as providers from '@archon/providers';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { IAgentProvider, ProviderCapabilities } from '@archon/provider-contract';
import type { Dispatch, ProviderDispatchMiddleware } from '@archon/provider-contract/spi';
import { agyCapabilities, createAgyProvider } from '../agy-provider';
import { isGeminiModel, isGrokModel } from '../config';
import { geminiCapabilities } from '../gemini-review';
import { createGrokProvider, grokCapabilities } from '../grok-provider';
import { wrapPolicyProvider } from '../policy-executor';
import type { DispatchProvider } from './policy-attempts';

const MANAGED = new Set<string>(['agy', 'codex', 'claude', 'gemini', 'grok']);
const credentials = {
  kind: 'static',
  specs: [{ vendor: 'antigravity', displayName: 'Antigravity gateway', kinds: ['ambient'] }],
  vendorFor: () => 'antigravity',
} satisfies Parameters<typeof providers.registerProvider>[0]['credentials'];
const grokCredentials = {
  kind: 'static',
  specs: [{ vendor: 'xai', displayName: 'Grok CLI', kinds: ['ambient'] }],
  vendorFor: () => 'xai',
} satisfies Parameters<typeof providers.registerProvider>[0]['credentials'];
const ambientCred = () =>
  Promise.resolve({ state: 'not_checked' as const, source: 'native' as const });

function addProvider(
  id: 'agy' | 'gemini' | 'grok',
  displayName: string,
  role: string,
  capabilities: ProviderCapabilities,
  factory: () => IAgentProvider,
  providerCredentials: typeof credentials = credentials,
  validModel: (model: unknown) => model is string = isGeminiModel,
  expectedModel = 'expected a Gemini model name'
): void {
  if (providers.isRegisteredProvider(id)) return;
  providers.registerProvider({
    id,
    displayName,
    builtIn: true,
    capabilities,
    credentials: providerCredentials,
    factory,
    parseConfig(raw) {
      const keys = Reflect.ownKeys(raw);
      if (!keys.length) return {};
      if (keys.length !== 1 || keys[0] !== 'model')
        throw new Error(`${role} uses the native gateway environment`);
      if (!validModel(raw.model))
        throw new providers.InvalidProviderRunConfigError('model', expectedModel);
      return { model: raw.model };
    },
  });
}

/** 幂等注册内置与 superagent 扩展 provider，不篡改 registration.factory。 */
export function registerSuperagentProviders(): void {
  registerBuiltinProviders();
  addProvider('agy', 'Antigravity CLI', 'agy', agyCapabilities, createAgyProvider);
  addProvider('gemini', 'Gemini Neon', 'Gemini review', geminiCapabilities, () => ({
    getType: () => 'gemini',
    getCapabilities: () => geminiCapabilities,
    checkCredential: ambientCred,
    sendQuery() {
      throw new Error('Gemini is available only to opted-in review nodes');
    },
  }));
  addProvider(
    'grok',
    'Grok CLI',
    'grok',
    grokCapabilities,
    createGrokProvider,
    grokCredentials,
    isGrokModel,
    'expected a Grok model name'
  );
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

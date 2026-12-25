import type { IAgentProvider } from '../agent-provider';

export type Dispatch = IAgentProvider['sendQuery'];
export type ProviderDispatchMiddleware = (provider: string, next: Dispatch) => Dispatch;

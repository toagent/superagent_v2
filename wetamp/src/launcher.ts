// Shared owner resolution lives in live.cjs; this boundary exposes only identity metadata.
import { createRequire } from 'node:module';

const CLIENTS = ['claude', 'codex', 'agy', 'grok'] as const;
export const isAgentClient = (client: unknown): client is Launcher['client'] =>
  CLIENTS.some(supported => supported === client);

export interface Launcher {
  client: (typeof CLIENTS)[number];
  pid: number;
  tty: string | null;
  cwd: string;
  session_id?: string;
  session_unknown?: true;
  host?: string;
  pid_start?: string;
}
export const { launcher, cliOf } = createRequire(import.meta.url)('../hooks/live.cjs') as {
  launcher: (home: string, env?: NodeJS.ProcessEnv) => Launcher | undefined;
  cliOf: (
    argv: string[],
    controller?: boolean
  ) => { kind: Launcher['client']; headless: boolean } | null;
};

export const { inspect: inspectProcess } = createRequire(import.meta.url)(
  '../hooks/identity.cjs'
) as {
  inspect: (
    pid: number
  ) => { state: 'online'; start: string } | { state: 'offline' | 'unknown'; start?: undefined };
};

const hookState = createRequire(import.meta.url)('../hooks/hook-state.cjs') as {
  recordSuccessfulDispatch: (home: string, who?: Launcher) => void;
};

export function recordSuccessfulDispatch(home: string, who?: Launcher): void {
  try {
    hookState.recordSuccessfulDispatch(home, who);
  } catch (error) {
    console.error(
      `SUPERAGENT advisory G-1: 派单成功，排查预算复位失败（${(error as Error).message}）。`
    );
  }
}

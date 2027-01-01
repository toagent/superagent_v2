import { assertCommander, coord } from './index';
import { launcher } from '../launcher';
import { home } from '../config';

assertCommander();
const session = await Bun.stdin.text();
// The resume payload identifies the session when an app-server hosts several sessions.
const client = process.argv[2];
const who = launcher(home().sa, {
  ...process.env,
  ...(client === 'agy'
    ? { ANTIGRAVITY_CONVERSATION_ID: session }
    : client === 'grok'
      ? { GROK_SESSION_ID: session }
      : { CODEX_SESSION_ID: session }),
});
if (who?.client === client && who.session_id === session) {
  const { client, session_id, host, pid, pid_start } = who;
  coord().renewSession({ client, session_id, host, pid, pid_start });
}

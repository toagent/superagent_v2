import type { Kind } from '../../../src/jobs';

export type NativeKind = Kind | 'grok';

/** Full native metadata for legacy admission; message bytes are compared, never logged. */
export function nativeEvidence(text: string, kind: NativeKind) {
  const models = new Set<string>(),
    sessions = new Set<string>();
  let final = '',
    inputs = '',
    agyInit = '',
    grokInit = '';
  for (const line of text.split('\n').filter(Boolean)) {
    const e = JSON.parse(line) as {
      type?: string;
      subtype?: string;
      model?: string;
      session_id?: string;
      is_error?: boolean;
      sessionId?: string;
      message?: { model?: string; content?: { type: string; text?: string }[] | string };
      payload?: { id?: string; model?: string; role?: string; content?: { text?: string }[] };
      event?: string;
      conversation_id?: string;
      init?: { model?: string };
      result?: string | { conversation_id?: string; status?: string };
    };
    if (kind === 'claude') {
      if (e.sessionId) sessions.add(e.sessionId);
      if (e.type === 'assistant' && e.message?.model && e.message.model !== '<synthetic>')
        models.add(e.message.model);
      const content = e.message?.content;
      const value =
        typeof content === 'string'
          ? content
          : (content ?? [])
              .filter(c => c.type === 'text')
              .map(c => c.text ?? '')
              .join('');
      if (e.type === 'assistant' && value) final = value;
      if (e.type === 'user') inputs += value;
    } else if (kind === 'codex') {
      if (e.type === 'session_meta' && e.payload?.id) sessions.add(e.payload.id);
      if (e.type === 'turn_context' && e.payload?.model) models.add(e.payload.model);
      if (e.type === 'response_item' && e.payload?.role === 'user')
        inputs += e.payload.content?.map(c => c.text ?? '').join('') ?? '';
    } else if (kind === 'agy') {
      if (sessions.size) throw new Error('recovery: agy event after result');
      if (e.event === 'init' && !agyInit && e.conversation_id?.trim() && e.init?.model?.trim()) {
        agyInit = e.conversation_id;
        models.add(e.init.model);
      } else if (
        e.event === 'result' &&
        typeof e.result === 'object' &&
        e.result.status === 'SUCCESS' &&
        agyInit &&
        e.result.conversation_id === agyInit
      )
        sessions.add(agyInit);
      else if (e.event !== 'step_update') throw new Error('recovery: invalid agy native record');
    } else if (kind === 'grok') {
      if (sessions.size) throw new Error('recovery: grok event after result');
      if (
        e.type === 'system' &&
        e.subtype === 'init' &&
        !grokInit &&
        e.session_id?.trim() &&
        e.model?.trim()
      ) {
        grokInit = e.session_id;
        models.add(e.model);
      } else if (
        e.type === 'result' &&
        e.subtype === 'success' &&
        e.is_error !== true &&
        grokInit &&
        e.session_id === grokInit
      ) {
        if (e.model?.trim()) models.add(e.model);
        if (typeof e.result === 'string' && e.result) final = e.result;
        sessions.add(grokInit);
      } else if (
        !grokInit ||
        !['assistant', 'thinking', 'user', 'tool_call', 'tool_call_update', 'retry'].includes(
          e.type ?? ''
        )
      )
        throw new Error('recovery: invalid grok native record');
    } else throw new Error('recovery: unsupported native provider');
  }
  return { models: [...models], sessions: [...sessions], final, inputs };
}

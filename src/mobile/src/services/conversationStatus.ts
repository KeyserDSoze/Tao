import type { MessageKey } from '../i18n';
import type { SyncState } from './conversationSync';

export type ConversationNotice = {
  key: MessageKey;
  /** The saving can be tried again from the line that did not go through. */
  retry: boolean;
  /** The way out is in the history (delete some conversations). */
  history: boolean;
};

/**
 * What the chat has to say about the saving, from the state of the engine: a failure, a consent that is gone, lines that
 * were not saved. Everything else (a line on its way, saving off for want of a consent) is not worth a word.
 */
export function conversationNotices(state: SyncState | null): ConversationNotice[] {
  if (!state) return [];
  const notices: ConversationNotice[] = [];
  if (state.status === 'failed') {
    const key: MessageKey = state.reason === 'limit' ? 'error.conversation_limit'
      : state.reason === 'unreachable' ? 'conversations.statusUnreachable' : 'conversations.statusServer';
    notices.push({ key, retry: true, history: state.reason === 'limit' });
  } else if (state.status === 'off' && state.reason === 'consent') {
    notices.push({ key: 'conversations.statusConsent', retry: false, history: false });
  }
  if (state.skipped > 0) notices.push({ key: 'conversations.statusSkipped', retry: false, history: false });
  return notices;
}

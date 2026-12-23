import type { MemoryApi } from './memoryApi';
import { activeConversationsGrant } from './conversations';
import type { ConversationSync, RestoredConversation } from './conversationSync';

export type ConversationsBoot =
  /** No consent (or it ran out): nothing is saved and no request goes to `/conversations`; the invite may be offered. */
  | { kind: 'off'; offer: boolean; revoked?: true }
  /** Saving is on. `restored`: the last conversation, read back; `failed`: it could not be read, so the chat starts clean. */
  | { kind: 'on'; restored: RestoredConversation | null; failed: boolean }
  /** The consents could not be read: no guess, no saving, no invite. */
  | { kind: 'unknown' }
  /** The session that asked is over. */
  | { kind: 'stopped' };

/**
 * What the signed-in chat does about the conversations when it opens: ask which consents there are (the only request made
 * without one), and with the consent switch saving on and take up the last conversation. Nothing here touches React.
 */
export async function bootConversations({ api, sync, alive }: {
  api: Pick<MemoryApi, 'listConsents'>;
  sync: Pick<ConversationSync, 'enable' | 'resumeLatest'>;
  alive: () => boolean;
}): Promise<ConversationsBoot> {
  let grants;
  try {
    grants = await api.listConsents();
  } catch {
    return alive() ? { kind: 'unknown' } : { kind: 'stopped' };
  }
  if (!alive()) return { kind: 'stopped' };
  if (activeConversationsGrant(grants) === null) return { kind: 'off', offer: true };
  sync.enable();
  const resumed = await sync.resumeLatest();
  if (!alive() || resumed.kind === 'stopped') return { kind: 'stopped' };
  if (resumed.kind === 'off') return { kind: 'off', offer: false, revoked: true };
  return { kind: 'on', restored: resumed.kind === 'restored' ? resumed : null, failed: resumed.kind === 'failed' };
}

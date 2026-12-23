import { useSyncExternalStore } from 'react';
import type { ConversationState, ConversationStore } from './conversation';

/** The thin hook over the pure conversation store (reducer in `conversation.ts`). */
export function useConversation(store: ConversationStore): ConversationState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

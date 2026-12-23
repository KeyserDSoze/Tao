import { useSyncExternalStore } from 'react';
import type { ConversationHistory, HistoryState } from './conversationHistory';

const LOADING: HistoryState = { phase: 'loading' };
const nothing = () => () => { };
const loading = () => LOADING;

/** The thin hook over the history flow (`conversationHistory.ts`): the flow is created in an effect, so there is none on the first render. */
export function useConversationHistory(flow: ConversationHistory | null): HistoryState {
  return useSyncExternalStore(flow ? flow.subscribe : nothing, flow ? flow.getSnapshot : loading, loading);
}

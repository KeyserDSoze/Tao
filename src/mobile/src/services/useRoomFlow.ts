import { useSyncExternalStore } from 'react';
import type { RoomFlow, RoomState } from './roomFlow';

const LOADING: RoomState = { phase: 'loading' };
const nothing = () => () => { };
const loading = () => LOADING;

/** The thin hook over a room flow (`roomFlow.ts`): the flow is created in an effect, so there is none on the first render. */
export function useRoomFlow(flow: RoomFlow | null): RoomState {
  return useSyncExternalStore(flow ? flow.subscribe : nothing, flow ? flow.getSnapshot : loading, loading);
}

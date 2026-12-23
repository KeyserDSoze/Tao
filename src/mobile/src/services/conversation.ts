import type { SessionTicket } from './sessionEpoch';

/**
 * Who produced a message: `script` is fixed text of the app (or the user's own words), never model output;
 * `ai` is output of the server's model; `agent` is output of an agent of the room. Anything that is not `script`
 * is shown with its own label and is never executed.
 */
export type Provenance = 'script' | 'ai' | 'agent';
type Origin = { provenance: Provenance; agentId?: string };

export type Line = Origin & { id: number; from: 'tao' | 'user'; text: string; start: number; ms: number; hero?: boolean };

/** The card a room deliberates on, and the titles of the open cards (in memory only) to name the cards it cites. */
export type RoomTarget = { key: string; title: string; titles: Readonly<Record<string, string>> };

export type Widget = Origin & { id: number; from: 'tao' } &
  ({ widget: 'today' | 'briefing' } | { widget: 'room'; room: RoomTarget });
export type Message = Line | Widget;

export const isWidget = (m: Message): m is Widget => 'widget' in m;
export const isTaoLine = (m: Message): m is Line => !isWidget(m) && m.from === 'tao';

export type ConversationState = { epoch: number; nextId: number; messages: readonly Message[] };
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;
export type NewLine = Omit<Line, 'id'>;
export type NewWidget = WithoutId<Widget>;

export type ConversationAction =
  | { type: 'reset' }
  | { type: 'line'; epoch: number; line: NewLine }
  | { type: 'widget'; epoch: number; widget: NewWidget };

export const emptyConversation = (): ConversationState => ({ epoch: 0, nextId: 0, messages: [] });

/**
 * Pure. An action from an earlier epoch is dropped (the same state object comes back); a reset empties the chat and
 * starts a new epoch but never reuses an id, because the voice reads only lines newer than the last one it spoke.
 */
export function conversationReducer(state: ConversationState, action: ConversationAction): ConversationState {
  if (action.type === 'reset') return { epoch: state.epoch + 1, nextId: state.nextId, messages: [] };
  if (action.epoch !== state.epoch) return state;
  if (action.type === 'line')
    return { ...state, nextId: state.nextId + 1, messages: [...state.messages, { ...action.line, id: state.nextId }] };
  // One widget of each kind at a time: showing it again moves it to the end.
  const kept = state.messages.filter(m => !isWidget(m) || m.widget !== action.widget.widget);
  return { ...state, nextId: state.nextId + 1, messages: [...kept, { ...action.widget, id: state.nextId } as Widget] };
}

/** What an asynchronous flow holds: every write goes through the epoch it was started in. */
export type ConversationSession = SessionTicket & {
  /** The id of the new line, or null when this session is over (nothing was written). */
  line(line: NewLine): number | null;
  widget(widget: NewWidget): number | null;
};

/** The reducer behind a subscription, so a thin hook (`useConversation`) can read it with `useSyncExternalStore`. */
export class ConversationStore {
  private state = emptyConversation();
  private readonly listeners = new Set<() => void>();

  readonly getSnapshot = (): ConversationState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private dispatch(action: ConversationAction): number | null {
    const before = this.state;
    const after = conversationReducer(before, action);
    if (after === before) return null;
    this.state = after;
    this.listeners.forEach(listener => listener());
    return action.type === 'reset' ? null : after.nextId - 1;
  }

  /** A new session: the conversation empties and every handle taken before goes dead. */
  reset(): void {
    this.dispatch({ type: 'reset' });
  }

  session(): ConversationSession {
    const epoch = this.state.epoch;
    return {
      epoch,
      alive: () => this.state.epoch === epoch,
      line: line => this.dispatch({ type: 'line', epoch, line }),
      widget: widget => this.dispatch({ type: 'widget', epoch, widget })
    };
  }
}

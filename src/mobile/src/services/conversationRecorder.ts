import { isWidget, type ConversationStore, type Message } from './conversation';
import type { NewMessageDto } from './conversations';

/**
 * What of a chat message is kept with a conversation: the words, and who said them. A widget (the deck of today, the
 * outcome of the room, the plan of the day) holds data of the connectors and is never kept, only the text the user sees
 * next to it. What the app says at every opening and what was read back from a saved conversation are not kept either.
 */
export function persistable(message: Message): NewMessageDto | null {
  if (isWidget(message) || message.ephemeral === true || message.restored === true) return null;
  if (message.from === 'user') return { role: 'user', provenance: 'user', text: message.text };
  return {
    role: 'assistant', provenance: message.provenance, ...(message.agentId === undefined ? {} : { agentId: message.agentId }),
    text: message.text
  };
}

/**
 * Watches one chat session and hands each new, persistable line to the saving queue, in order. It belongs to the epoch
 * the store was in when it was made: once the chat is emptied (logout, another user, a new conversation) it stops for
 * good, so a line of the next session can never reach the queue of this one.
 */
export class ConversationRecorder {
  private readonly epoch: number;
  private cursor: number;
  private readonly unsubscribe: () => void;
  private active = true;

  constructor(private readonly store: ConversationStore, private readonly queue: { enqueue(message: NewMessageDto): void }) {
    const state = store.getSnapshot();
    this.epoch = state.epoch;
    this.cursor = state.nextId;
    this.unsubscribe = store.subscribe(() => this.observe());
  }

  private observe(): void {
    if (!this.active) return;
    const state = this.store.getSnapshot();
    if (state.epoch !== this.epoch) { this.stop(); return; }
    for (const message of state.messages) {
      if (message.id < this.cursor) continue;
      const body = persistable(message);
      if (body) this.queue.enqueue(body);
    }
    this.cursor = state.nextId;
  }

  stop(): void {
    this.active = false;
    this.unsubscribe();
  }
}

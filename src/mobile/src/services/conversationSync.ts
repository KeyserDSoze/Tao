import { CloudApiError, StaleCloudSessionError, type MemoryApi } from './memoryApi';
import {
  CONVERSATION_LIMITS, agentIdForServer, cleanLine, titleFrom,
  type ConversationSummaryDto, type NewMessageDto, type StoredMessageDto
} from './conversations';

/** The part of the API the engine uses; `MemoryApi` is it, and so can be anything with the same shape. */
export type ConversationsSource = Pick<MemoryApi, 'listConversations' | 'createConversation' | 'getConversation' | 'appendMessage'>;

export type SyncReason = 'consent' | 'unreachable' | 'server' | 'limit';
export type SyncState = {
  /** `off`: the chat is in memory only. `on`: lines are saved. `failed`: saving stopped, the chat goes on in memory. */
  status: 'off' | 'on' | 'failed';
  reason: SyncReason | null;
  /** The saved conversation the chat is in, once it exists. Never goes into an address. */
  conversationId: string | null;
  /** Lines waiting to be saved. */
  pending: number;
  /** Lines that were not saved because they were too long or refused: never cut, never sent twice. */
  skipped: number;
};

export type RestoredConversation = { kind: 'restored'; conversation: ConversationSummaryDto; lines: StoredMessageDto[]; older: boolean };
export type ResumeResult = RestoredConversation | { kind: 'none' } | { kind: 'failed' } | { kind: 'off' } | { kind: 'stopped' };

export type SyncOptions = {
  /** True while the chat session this belongs to is the current one. */
  alive?: () => boolean;
  onState?: (state: SyncState) => void;
  /** The pause between two attempts; it ends early when the signal aborts. Replaced in tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The pauses before each new attempt: as many as there are retries. */
  delays?: readonly number[];
};

type Job = {
  message: NewMessageDto;
  /** The last try may have landed: look in the conversation before writing again. */
  verify: boolean;
  /** How many times the conversation went away (404, full) under this line. */
  restarts: number;
};

const RETRY_DELAYS = [500, 2000, 6000] as const;
const MAX_PAGES = 6;
const MAX_QUEUE = 300;
const LOOK_BACK = 5;

const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done, { once: true });
});

const isAbort = (error: unknown) => error instanceof Error && error.name === 'AbortError';

/**
 * Saves the lines of a chat on the server, one at a time and in order, once the user has said it may.
 *
 *  - The conversation is created at the first line of the user (titled with their words), not before: Tao speaking alone
 *    leaves nothing behind.
 *  - A failed request is tried again a few times with growing pauses. When the answer may have been lost on the way back
 *    (no answer, or a 5xx) the conversation is read before writing again, so a line is never written twice.
 *  - After the last try it stops, keeps the lines in memory and says why; `retry()` starts again from the same line.
 *  - It belongs to one chat session: `alive()` and `dispose()` end it, and a request of the session that ended is
 *    cancelled and its answer, success or failure, is never looked at. A signed-out or changed user ends it for good.
 */
export class ConversationSync {
  private status: SyncState['status'] = 'off';
  private reason: SyncReason | null = null;
  private conversationId: string | null = null;
  private lastSeq: number | null = null;
  private skipped = 0;
  private queue: Job[] = [];
  private draining: Promise<void> | null = null;
  private titleRefused = false;
  /** A creation whose answer may have been lost: a conversation like this one may already be there. */
  private maybeCreated: { title: string | undefined } | null = null;
  private disposed = false;
  private readonly controller = new AbortController();
  private readonly delays: readonly number[];
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(private readonly source: ConversationsSource, private readonly options: SyncOptions = {}) {
    this.delays = options.delays ?? RETRY_DELAYS;
    this.sleep = options.sleep ?? pause;
  }

  get state(): SyncState {
    return {
      status: this.status, reason: this.reason, conversationId: this.conversationId, pending: this.queue.length, skipped: this.skipped
    };
  }

  /** Whether the chat holds a conversation that language changes and the like must not empty. */
  persisted(): boolean {
    return this.status !== 'off' && (this.conversationId !== null || this.queue.length > 0);
  }

  private live(): boolean {
    return !this.disposed && (this.options.alive?.() ?? true);
  }

  private emit(): void {
    if (this.live()) this.options.onState?.(this.state);
  }

  /** The consent is in force: lines are saved from now on. */
  enable(): void {
    if (!this.live() || this.status === 'on') return;
    this.status = 'on';
    this.reason = null;
    this.emit();
  }

  /** The end of this engine: nothing more is sent and nobody is told. */
  dispose(): void {
    this.disposed = true;
    this.queue = [];
    this.controller.abort();
  }

  /** Waits until nothing is being written. */
  async settle(): Promise<void> {
    while (this.draining) await this.draining;
  }

  /**
   * Everything the person says and Tao answers goes through here; a no-op while saving is off. The text is made what the
   * server takes before it is queued (docs/conversations.md), so a character pasted by the user never blocks the queue:
   * what is left empty is dropped without a word, what is over 4000 units is not saved and counted, never cut.
   */
  enqueue(message: NewMessageDto): void {
    if (!this.live() || this.status === 'off') return;
    const text = cleanLine(message.text);
    if (text === '') return;
    if (text.length > CONVERSATION_LIMITS.text || this.queue.length >= MAX_QUEUE) {
      this.skipped++;
      this.emit();
      return;
    }
    // An agent that is not a slug would make the server refuse the line: the words matter more than the label.
    const agentId = agentIdForServer(message.agentId);
    this.queue.push({
      message: { role: message.role, provenance: message.provenance, ...(agentId === undefined ? {} : { agentId }), text },
      verify: false, restarts: 0
    });
    this.emit();
    this.kick();
  }

  /** After a failure: try again from the line that did not go through. Not after a revoked consent. */
  retry(): void {
    if (!this.live() || this.status !== 'failed') return;
    this.status = 'on';
    this.reason = null;
    this.emit();
    this.kick();
  }

  private ready(): boolean {
    return this.status === 'on' && this.live() && this.queue.length > 0 &&
      (this.conversationId !== null || this.queue.some(job => job.message.role === 'user'));
  }

  private kick(): void {
    if (this.draining || !this.ready()) return;
    this.draining = this.drain().catch(() => undefined).finally(() => {
      this.draining = null;
      this.kick();
    });
  }

  private async drain(): Promise<void> {
    while (this.ready()) {
      const job = this.queue[0]!;
      const outcome = await this.persist(job);
      if (outcome === 'stopped' || outcome === 'failed' || outcome === 'held') return;
      this.queue.shift();
      this.emit();
    }
  }

  private turnOff(reason: SyncReason): void {
    this.status = 'off';
    this.reason = reason;
    this.conversationId = null;
    this.lastSeq = null;
    this.queue = [];
    this.emit();
  }

  private fail(reason: SyncReason): 'failed' {
    this.status = 'failed';
    this.reason = reason;
    this.emit();
    return 'failed';
  }

  private async persist(job: Job): Promise<'saved' | 'skipped' | 'stopped' | 'failed' | 'held'> {
    let failures = 0;
    for (let guard = 0; guard < 16; guard++) {
      if (!this.live()) return 'stopped';
      let stage: 'create' | 'check' | 'append' = 'create';
      try {
        const id = await this.ensureConversation();
        if (id === null) return 'held';
        if (job.verify) {
          stage = 'check';
          const seen = await this.findLanded(id, job.message);
          if (!this.live()) return 'stopped';
          if (seen) { this.lastSeq = seen.seq; return 'saved'; }
        }
        stage = 'append';
        const stored = await this.source.appendMessage(id, job.message, this.controller.signal);
        if (!this.live()) return 'stopped';
        this.lastSeq = stored.seq;
        return 'saved';
      } catch (error) {
        if (!this.live() || isAbort(error)) return 'stopped';
        if (error instanceof StaleCloudSessionError || (error instanceof CloudApiError && error.status === 401)) {
          this.dispose();
          return 'stopped';
        }
        if (!(error instanceof CloudApiError)) return this.fail('server');
        switch (error.code) {
          case 'conversations_consent_required':
            this.turnOff('consent');
            return 'stopped';
          case 'conversation_not_found':
          case 'conversation_full':
            if (++job.restarts > 2) return this.fail('server');
            this.conversationId = null;
            this.lastSeq = null;
            continue;
          case 'conversation_limit':
            return this.fail('limit');
          case 'invalid_title':
            if (this.titleRefused) return this.fail('server');
            this.titleRefused = true;
            continue;
          case 'invalid_message':
            // The text was already made what the contract says: the line is not rewritten behind the user's back.
            this.skipped++;
            this.emit();
            return 'skipped';
        }
        const transient = error.status === 0 || error.status === 429 || error.status >= 500;
        if (!transient) return this.fail('server');
        // No answer, or a server error: the line may have been written all the same, so look before writing it again.
        if (stage === 'append' && error.status !== 429) job.verify = true;
        if (failures >= this.delays.length) return this.fail('unreachable');
        await this.sleep(this.delays[failures]!, this.controller.signal);
        failures++;
      }
    }
    return this.fail('server');
  }

  /** The conversation lines go to: the open one, or a new one titled with the first words of the user. Null: wait for them. */
  private async ensureConversation(): Promise<string | null> {
    if (this.conversationId !== null) return this.conversationId;
    const first = this.queue.find(job => job.message.role === 'user');
    if (!first) return null;
    const title = this.titleRefused ? undefined : titleFrom(first.message.text);
    if (this.maybeCreated) {
      // The last creation got no answer. If the server did make it, it is the newest conversation and it is empty:
      // use it, instead of leaving it behind and making a second one.
      const attempted = this.maybeCreated;
      const page = await this.source.listConversations(LOOK_BACK, undefined, this.controller.signal);
      this.maybeCreated = null;
      const found = page.items.find(c => c.messageCount === 0 && (attempted.title === undefined || c.title === attempted.title));
      if (found && this.live()) return this.adopt(found.id);
    }
    let created: ConversationSummaryDto;
    try {
      created = await this.source.createConversation(title, this.controller.signal);
    } catch (error) {
      if (error instanceof CloudApiError && (error.status === 0 || error.status >= 500)) this.maybeCreated = { title };
      throw error;
    }
    if (!this.live()) throw Object.assign(new Error('ended'), { name: 'AbortError' });
    this.maybeCreated = null;
    return this.adopt(created.id);
  }

  private adopt(id: string): string {
    this.conversationId = id;
    this.lastSeq = null;
    this.emit();
    return id;
  }

  /** The line, if it is already the newest thing in the conversation: it was written and only the answer was lost. */
  private async findLanded(id: string, message: NewMessageDto): Promise<StoredMessageDto | null> {
    const page = await this.source.getConversation(id, LOOK_BACK, undefined, this.controller.signal);
    const wanted = message.text.normalize('NFC').trim();
    return page.messages.find(m =>
      (this.lastSeq === null || m.seq > this.lastSeq) && m.role === message.role && m.provenance === message.provenance &&
      m.agentId === message.agentId && m.text.normalize('NFC').trim() === wanted) ?? null;
  }

  /** The last conversation, to take up where the person left it. Switching on comes first (`enable()`). */
  async resumeLatest(): Promise<ResumeResult> {
    return this.load(async () => {
      const page = await this.source.listConversations(1, undefined, this.controller.signal);
      return page.items[0]?.id ?? null;
    });
  }

  /** The conversation chosen from the history. */
  open(id: string): Promise<ResumeResult> {
    return this.load(async () => id);
  }

  private async load(find: () => Promise<string | null>): Promise<ResumeResult> {
    try {
      const id = await find();
      if (!this.live()) return { kind: 'stopped' };
      if (id === null) return { kind: 'none' };
      const pages: StoredMessageDto[][] = [];
      let conversation: ConversationSummaryDto | null = null;
      let before: string | undefined;
      let older = false;
      for (let i = 0; i < MAX_PAGES; i++) {
        const page = await this.source.getConversation(id, CONVERSATION_LIMITS.pageLines, before, this.controller.signal);
        if (!this.live()) return { kind: 'stopped' };
        conversation ??= page.conversation;
        pages.unshift(page.messages);
        if (page.next === null) { older = false; break; }
        before = page.next;
        older = true;
      }
      const lines = pages.flat();
      this.conversationId = id;
      this.lastSeq = lines.reduce<number | null>((top, line) => top === null || line.seq > top ? line.seq : top, null);
      this.emit();
      return { kind: 'restored', conversation: conversation!, lines, older };
    } catch (error) {
      if (!this.live() || isAbort(error)) return { kind: 'stopped' };
      if (error instanceof StaleCloudSessionError || (error instanceof CloudApiError && error.status === 401)) {
        this.dispose();
        return { kind: 'stopped' };
      }
      if (error instanceof CloudApiError && error.code === 'conversations_consent_required') {
        this.turnOff('consent');
        return { kind: 'off' };
      }
      if (error instanceof CloudApiError && error.code === 'conversation_not_found') return { kind: 'none' };
      return { kind: 'failed' };
    }
  }
}

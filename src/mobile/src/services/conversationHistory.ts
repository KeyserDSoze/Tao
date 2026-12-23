import { CloudApiError, StaleCloudSessionError, type MemoryApi } from './memoryApi';
import { activeConversationsGrant, CONVERSATION_LIMITS, titleFrom, type ConversationSummaryDto } from './conversations';
import { t } from '../i18n';

/** What the history needs from the world: the signed API, nothing else. Every move takes the signal of its operation. */
export type HistorySource = Pick<MemoryApi,
  'listConsents' | 'listConversations' | 'renameConversation' | 'deleteConversation' | 'deleteAllConversations'>;

/** What the last change left to say: the screen turns the kind into a sentence, an error already carries its own (content-free). */
export type HistoryNotice = { kind: 'renamed' } | { kind: 'deleted' } | { kind: 'allDeleted' } | { kind: 'error'; message: string };

/** Nothing here is persisted: the list lives in memory and goes with the panel. */
export type HistoryState =
  | { phase: 'loading' }
  /** Without the consent there is nothing to list and not one request is made to /conversations. */
  | { phase: 'off' }
  | { phase: 'failed'; message: string }
  | { phase: 'ready'; items: ConversationSummaryDto[]; next: string | null; busy: boolean; notice: HistoryNotice | null };

/**
 * The list of the saved conversations, with paging, rename and delete: a small state machine that can be tested without a
 * screen. Opening a conversation and starting a new one are not here: they change the chat, and belong to whoever owns it.
 *
 * Every operation takes a number. An answer that comes back after a newer operation, after `dispose()` or after the
 * sign-in changed (`StaleCloudSessionError`) is dropped without touching the state. Changes (rename, delete) run one at a
 * time; fetching a page is superseded by a change, so a conversation that was just deleted never comes back with it.
 */
export class ConversationHistory {
  private state: HistoryState = { phase: 'loading' };
  private readonly listeners = new Set<() => void>();
  private operation = 0;
  private running: 'none' | 'more' | 'change' = 'none';
  private disposed = false;
  private controller: AbortController | null = null;

  constructor(private readonly source: HistorySource) { }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): HistoryState => this.state;

  /** The consent first, then the first page. Safe to call again: it is also the retry after a failure. */
  async load(): Promise<void> {
    if (this.disposed) return;
    const { id, signal } = this.begin();
    this.running = 'none';
    if (this.state.phase !== 'loading') this.set({ phase: 'loading' });
    try {
      const grants = await this.source.listConsents();
      if (!this.current(id)) return;
      if (activeConversationsGrant(grants) === null) { this.set({ phase: 'off' }); return; }
      const page = await this.source.listConversations(CONVERSATION_LIMITS.pageList, undefined, signal);
      if (!this.current(id)) return;
      this.set({ phase: 'ready', items: page.items, next: page.next, busy: false, notice: null });
    } catch (error) {
      if (!this.current(id) || error instanceof StaleCloudSessionError) return;
      this.set(isConsentGone(error) ? { phase: 'off' } : { phase: 'failed', message: t('history.loadFailed') });
    }
  }

  /** The next page of older conversations, added after the others. */
  async loadMore(): Promise<void> {
    const state = this.state;
    if (this.disposed || state.phase !== 'ready' || state.next === null || this.running !== 'none') return;
    const { id, signal } = this.begin();
    this.running = 'more';
    this.set({ ...state, busy: true, notice: null });
    try {
      const page = await this.source.listConversations(CONVERSATION_LIMITS.pageList, state.next, signal);
      if (!this.current(id)) return;
      const known = new Set(state.items.map(item => item.id));
      this.running = 'none';
      this.set({ phase: 'ready', items: [...state.items, ...page.items.filter(item => !known.has(item.id))], next: page.next, busy: false, notice: null });
    } catch (error) {
      if (!this.current(id) || error instanceof StaleCloudSessionError) return;
      this.running = 'none';
      if (isConsentGone(error)) { this.set({ phase: 'off' }); return; }
      // A cursor the server refuses will be refused again: the paging ends here instead of offering the same failure.
      const dead = error instanceof CloudApiError && error.code === 'invalid_page';
      this.set({ ...state, next: dead ? null : state.next, busy: false, notice: { kind: 'error', message: describe(error) } });
    }
  }

  /** The title as the user typed it, cleaned and cut like the first line of a chat. True when the server kept it. */
  async rename(conversationId: string, title: string): Promise<boolean> {
    const clean = titleFrom(title);
    const state = this.state;
    if (this.disposed || state.phase !== 'ready' || this.running === 'change') return false;
    if (clean === undefined) {
      this.set({ ...state, notice: { kind: 'error', message: t('error.invalid_title') } });
      return false;
    }
    return this.change(state, () => this.source.renameConversation(conversationId, clean, this.controller!.signal), (items, renamed) => ({
      items: items.map(item => item.id === conversationId ? renamed : item), notice: { kind: 'renamed' }
    }), conversationId);
  }

  /** Deletes one conversation. Deleting one that is already gone is fine: the server answers the same. */
  remove(conversationId: string): Promise<boolean> {
    const state = this.state;
    if (this.disposed || state.phase !== 'ready' || this.running === 'change') return Promise.resolve(false);
    return this.change(state, () => this.source.deleteConversation(conversationId, this.controller!.signal), items => ({
      items: items.filter(item => item.id !== conversationId), notice: { kind: 'deleted' }
    }), conversationId);
  }

  /** Deletes every conversation of the user, in one request. */
  removeAll(): Promise<boolean> {
    const state = this.state;
    if (this.disposed || state.phase !== 'ready' || this.running === 'change') return Promise.resolve(false);
    return this.change(state, () => this.source.deleteAllConversations(this.controller!.signal), () => ({
      items: [], next: null, notice: { kind: 'allDeleted' } }), null);
  }

  dismissNotice(): void {
    const state = this.state;
    if (this.disposed || state.phase !== 'ready' || state.notice === null) return;
    this.set({ ...state, notice: null });
  }

  /** The panel is gone: abort what is in flight and never notify again. */
  dispose(): void {
    this.disposed = true;
    this.operation++;
    this.controller?.abort();
    this.controller = null;
    this.listeners.clear();
  }

  private async change<R>(
    state: Extract<HistoryState, { phase: 'ready' }>, send: () => Promise<R>,
    apply: (items: ConversationSummaryDto[], result: R) => Partial<Extract<HistoryState, { phase: 'ready' }>>,
    subject: string | null
  ): Promise<boolean> {
    const { id } = this.begin();
    this.running = 'change';
    this.set({ ...state, busy: true, notice: null });
    try {
      const result = await send();
      if (!this.current(id)) return false;
      this.running = 'none';
      this.set({ ...state, busy: false, ...apply(state.items, result) });
      return true;
    } catch (error) {
      if (!this.current(id) || error instanceof StaleCloudSessionError) return false;
      this.running = 'none';
      if (isConsentGone(error)) { this.set({ phase: 'off' }); return false; }
      // A conversation that is not there (deleted from another device) is not in the list any more either.
      const gone = subject !== null && error instanceof CloudApiError && error.code === 'conversation_not_found';
      this.set({ ...state, items: gone ? state.items.filter(item => item.id !== subject) : state.items, busy: false,
        notice: { kind: 'error', message: describe(error) } });
      return false;
    }
  }

  private begin(): { id: number; signal: AbortSignal } {
    this.controller?.abort();
    this.controller = new AbortController();
    return { id: ++this.operation, signal: this.controller.signal };
  }

  private current(id: number): boolean {
    return !this.disposed && id === this.operation;
  }

  private set(next: HistoryState): void {
    this.state = next;
    this.listeners.forEach(listener => listener());
  }
}

const isConsentGone = (error: unknown) => error instanceof CloudApiError && error.code === 'conversations_consent_required';

/** What the user reads for a failed change: the API already phrases its errors without a word of the server. */
const describe = (error: unknown): string => error instanceof CloudApiError ? error.message : t('history.failed');

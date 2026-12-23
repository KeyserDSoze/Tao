import { CloudApiError, StaleCloudSessionError, type MemoryApi } from './memoryApi';
import { isRoomErrorCode, type RoomEstimateDto, type RoomOutcomeDto, type RoomRequestDto } from './room';
import { t, type MessageKey } from '../i18n';

/**
 * What the flow needs from the world: the signed API in cloud mode, a local simulation in the public demo.
 * Every move takes the signal of the operation, so leaving the panel or logging out cancels the request in flight.
 */
export interface RoomSource {
  /** A simulation says so on screen and never asks for a consent. */
  readonly simulated: boolean;
  estimate(request: RoomRequestDto, signal: AbortSignal): Promise<RoomEstimateDto>;
  /** The host the model is reached at: shown before the consent, because that is where the data goes. */
  host(signal: AbortSignal): Promise<string | null>;
  grantConsent(signal: AbortSignal): Promise<void>;
  run(request: RoomRequestDto, signal: AbortSignal): Promise<RoomOutcomeDto>;
}

export function apiRoomSource(api: MemoryApi): RoomSource {
  return {
    simulated: false,
    estimate: (request, signal) => api.roomEstimate(request, signal),
    host: async signal => (await api.assistant(signal)).host,
    grantConsent: async signal => { await api.grantAssistantAgents(signal); },
    run: (request, signal) => api.runRoom(request, signal)
  };
}

/** Nothing here is persisted: the whole state of a room lives in memory and goes with the panel. */
export type RoomState =
  | { phase: 'loading' }
  | { phase: 'consent'; estimate: RoomEstimateDto; host: string; busy: boolean; message: string }
  | { phase: 'ready'; estimate: RoomEstimateDto; message: string }
  | { phase: 'running'; estimate: RoomEstimateDto }
  | { phase: 'done'; estimate: RoomEstimateDto; outcome: RoomOutcomeDto }
  | { phase: 'failed'; message: string; code: string };

/** What the user reads for a failure: a stable code gets its own sentence, anything else a generic one. Never provider words. */
export function describeRoomError(error: unknown): { code: string; message: string } {
  if (error instanceof CloudApiError) {
    if (isRoomErrorCode(error.code)) return { code: error.code, message: t(`error.${error.code}` as MessageKey) };
    return { code: error.code ?? 'unknown', message: error.message };
  }
  return { code: 'unknown', message: t('room.failed') };
}

/**
 * The life of one room on one card: cost, consent, run. A small state machine that can be tested without a screen.
 *
 * Every operation takes a number; an answer that comes back after a newer operation, after `dispose()`, after the chat
 * session ended (`alive`) or after the sign-in changed (`StaleCloudSessionError`) is dropped without touching the state.
 */
export class RoomFlow {
  private state: RoomState = { phase: 'loading' };
  private readonly listeners = new Set<() => void>();
  private operation = 0;
  private disposed = false;
  private controller: AbortController | null = null;

  constructor(
    readonly source: RoomSource,
    private readonly request: RoomRequestDto,
    private readonly alive: () => boolean = () => true
  ) { }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): RoomState => this.state;

  /** The cost first. With no consent it also fetches where the data would go, and stops there. */
  async load(): Promise<void> {
    if (this.disposed) return;
    const { id, signal } = this.begin();
    this.set({ phase: 'loading' });
    try {
      const estimate = await this.source.estimate(this.request, signal);
      if (!this.current(id)) return;
      if (estimate.consentRequired && !this.source.simulated) {
        const host = await this.hostOf(signal);
        if (!this.current(id)) return;
        this.set({ phase: 'consent', estimate, host, busy: false, message: '' });
      } else {
        this.set({ phase: 'ready', estimate, message: '' });
      }
    } catch (error) {
      if (!this.current(id) || error instanceof StaleCloudSessionError) return;
      const { code, message } = describeRoomError(error);
      this.set({ phase: 'failed', code, message });
    }
  }

  /** The user understood what is sent and turns the room on (30 days, revocable from the ledger). */
  async accept(): Promise<void> {
    const state = this.state;
    if (this.disposed || state.phase !== 'consent' || state.busy) return;
    const { id, signal } = this.begin();
    this.set({ ...state, busy: true, message: '' });
    try {
      await this.source.grantConsent(signal);
      if (!this.current(id)) return;
      this.set({ phase: 'ready', estimate: { ...state.estimate, consentRequired: false }, message: '' });
    } catch (error) {
      if (!this.current(id) || error instanceof StaleCloudSessionError) return;
      this.set({ ...state, busy: false, message: describeRoomError(error).message });
    }
  }

  /** Runs the room. Only from the cost screen or from an outcome, and never twice at once. */
  async start(): Promise<void> {
    const state = this.state;
    if (this.disposed || (state.phase !== 'ready' && state.phase !== 'done')) return;
    const { id, signal } = this.begin();
    const estimate = state.estimate;
    this.set({ phase: 'running', estimate });
    try {
      const outcome = await this.source.run(this.request, signal);
      if (!this.current(id)) return;
      this.set({ phase: 'done', estimate, outcome });
    } catch (error) {
      if (!this.current(id) || error instanceof StaleCloudSessionError) return;
      const { code, message } = describeRoomError(error);
      if (code === 'agents_consent_required') {
        try {
          const host = await this.hostOf(signal);
          if (!this.current(id)) return;
          this.set({ phase: 'consent', estimate: { ...estimate, consentRequired: true }, host, busy: false, message });
        } catch (inner) {
          if (!this.current(id) || inner instanceof StaleCloudSessionError) return;
          const described = describeRoomError(inner);
          this.set({ phase: 'failed', code: described.code, message: described.message });
        }
        return;
      }
      this.set({ phase: 'ready', estimate, message });
    }
  }

  /** Stops a room that is running: the request is aborted and the answer, if it still comes, is ignored. */
  cancel(): void {
    const state = this.state;
    if (this.disposed || state.phase !== 'running') return;
    this.begin();
    this.set({ phase: 'ready', estimate: state.estimate, message: '' });
  }

  /** The panel is gone: abort what is in flight and never notify again. */
  dispose(): void {
    this.disposed = true;
    this.operation++;
    this.controller?.abort();
    this.controller = null;
    this.listeners.clear();
  }

  private begin(): { id: number; signal: AbortSignal } {
    this.controller?.abort();
    this.controller = new AbortController();
    return { id: ++this.operation, signal: this.controller.signal };
  }

  private current(id: number): boolean {
    return !this.disposed && id === this.operation && this.alive();
  }

  private async hostOf(signal: AbortSignal): Promise<string> {
    const host = await this.source.host(signal);
    if (host === null || host === '')
      throw new CloudApiError(t('error.assistant_not_configured'), 409, 'assistant_not_configured');
    return host;
  }

  private set(next: RoomState): void {
    this.state = next;
    this.listeners.forEach(listener => listener());
  }
}

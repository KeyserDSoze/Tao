import type { WebCloudConfig } from './config';
import type { ReturnTypeMemo } from '../domain/tags';
import type { SettingsDto } from './setupFlow';
import type { DayRecapDto, IntegrationEntryDto } from './chatScript';
import { parseRoomEstimate, parseRoomOutcome, type RoomEstimateDto, type RoomOutcomeDto, type RoomRequestDto } from './room';
import {
  CONVERSATIONS_POLICY, CONVERSATIONS_PURPOSE, CONVERSATIONS_SOURCE, CONVERSATION_ID, CONVERSATION_ERROR_CODES, CONVERSATION_LIMITS,
  parseConversationDetail, parseConversationPage, parseConversationSummary, parseStoredMessage,
  type ConversationDetailDto, type ConversationPageDto, type ConversationSummaryDto, type NewMessageDto, type StoredMessageDto
} from './conversations';
import {
  ROSTER_AGENT_ID, ROSTER_POLICY, ROSTER_PURPOSE, ROSTER_SOURCE, parseRosterAgent, parseRosterList, parseRosterLine,
  type NewRosterAgent, type RosterAgentDto, type RosterLineReplyDto, type RosterListDto, type RosterRequest
} from './agentRoster';
import { t } from '../i18n';

export { CONVERSATIONS_PURPOSE, CONVERSATIONS_SOURCE };

export type ConsentDto = {
  id: string;
  source: string;
  purpose: string;
  policyVersion: string;
  grantedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  active: boolean;
};

/** Chronological first-party ledger page (not a credential or auth grant). */
export type ConsentPageDto = {
  items: ConsentDto[];
  nextCursor: string | null;
};

export type RemoteMemory = {
  id: string;
  source: string;
  summary: string;
  tags: string[];
  occurredAt: string;
  hasEmbedding: boolean;
};

/** The cursor is an opaque position, not a tenant selector or credential. */
export type MemoryPageDto = {
  items: RemoteMemory[];
  nextCursor: string | null;
};

export type ErasureReceipt = {
  deletedMemories: number;
  deletedConsents: number;
  deletedConnectorAccounts?: number;
  deletedWorkState?: number;
  completedAt: string;
  scope: string;
  backupAndExternalPropagation: string;
};

export type ConnectorProviderId = 'microsoft' | 'google';
export type ConnectorProviderDto = {
  id: ConnectorProviderId;
  displayName: string;
  configured: boolean;
  capabilities: string[];
};
export type ConnectorAccountDto = {
  id: string;
  provider: ConnectorProviderId;
  displayName: string;
  email: string | null;
  connectedAt: string;
  scopes: string[];
};
export type ConnectorsDto = { providers: ConnectorProviderDto[]; accounts: ConnectorAccountDto[] };

export type WorkItemKind = 'event' | 'mail' | 'task' | 'chat';
export type WorkItemDto = {
  key: string;
  provider: ConnectorProviderId;
  accountId: string;
  kind: WorkItemKind;
  externalId: string;
  title: string;
  detail: string | null;
  counterpart: string | null;
  startsAt: string | null;
  endsAt: string | null;
  dueAt: string | null;
  important: boolean;
  unread: boolean;
  webLink: string | null;
};
export type TriageDecision = 'done' | 'not_done' | 'later' | 'dismissed';
export type TriageDto = {
  decision: TriageDecision;
  decidedAt: string;
  snoozedUntil: string | null;
  appliedToSource: boolean;
};
export type TodayItemDto = { key: string; item: WorkItemDto; priority: number; triage: TriageDto | null };
export type AccountStatusDto = {
  accountId: string;
  provider: ConnectorProviderId;
  displayName: string;
  status: 'ok' | 'paused' | 'reconnect_required' | 'unavailable';
};
/** Live provider signals (never stored by Tao) plus the user's own swipe decisions. */
export type TodayDto = { from: string; to: string; items: TodayItemDto[]; accounts: AccountStatusDto[] };
export type TriageResultDto = {
  key: string;
  decision: TriageDecision;
  snoozedUntil: string | null;
  appliedToSource: boolean;
};

export type AssistantInfoDto = {
  configured: boolean; model: string | null; host: string | null; dailyCalls?: number; dailyTokens?: number;
};
/** AI output: shown with an explicit label and never stored by Tao. */
export type BriefingDto = {
  summary: string;
  suggestions: { key: string; preAction: string }[];
  model: string;
  generatedAt: string;
  cardsSent: number;
  /** What the user has used today against the daily budget. */
  usage?: { calls: number; callsLimit: number; tokens: number; tokensLimit: number };
};
export const ASSISTANT_SOURCE = 'assistant';
export const ASSISTANT_PURPOSE = 'assistant.briefing';
/** The room of agents has its own consent: neither the briefing nor the notes stand for it. */
export const AGENTS_PURPOSE = 'assistant.agents';
export const SPEECH_SOURCE = 'voice';
export const SPEECH_PURPOSE = 'speech.browser';
export const MCP_SOURCE = 'mcp';
export const MCP_PURPOSE = 'mcp.access';
export const PUSH_SOURCE = 'push';
export const PUSH_PURPOSE = 'notifications.push';

export type ReminderRepeat = 'once' | 'daily' | 'weekdays';
export type ReminderDto = {
  id: string; text: string; repeat: ReminderRepeat; time: string; date: string | null; timeZone: string;
  enabled: boolean; nextRunAt: string | null; lastSentAt: string | null;
};
export type NewReminder = { text: string; repeat: ReminderRepeat; time: string; date?: string; timeZone: string };

/** Settings composed by the guided setup plus what can be connected. */
export type SettingsResponseDto = {
  settings: SettingsDto | null;
  providers: ConnectorProviderDto[];
  accounts: ConnectorAccountDto[];
  /** AI router table (validate with routesFrom). */
  ai?: unknown;
};

/** Public, pre-login: which social identity providers Keycloak offers. */
export async function loginOptions(apiBaseUrl: string): Promise<ConnectorProviderId[]> {
  try {
    const response = await fetch(apiBaseUrl + '/api/login-options',
      { redirect: 'error', cache: 'no-store', credentials: 'omit' });
    if (!response.ok) return [];
    const body = await response.json() as { providers?: unknown };
    return Array.isArray(body.providers)
      ? body.providers.filter((p): p is ConnectorProviderId => p === 'microsoft' || p === 'google') : [];
  } catch {
    return [];
  }
}

/** Content-free API error codes mapped to user messages (provider text is never shown). */
const knownErrors = new Set([
  'connector_not_configured', 'reconnect_required', 'unknown_state', 'expired_state', 'invalid_request',
  'authorization_failed', 'invalid_identity', 'provider_error', 'rate_limited', 'permission_missing', 'apply_failed',
  'apply_not_supported', 'applied_to_source', 'invalid_item', 'invalid_decision', 'invalid_snooze', 'invalid_window',
  'assistant_not_configured', 'assistant_consent_required', 'model_error', 'model_unreachable', 'model_rate_limited',
  'invalid_model_output', 'invalid_time_zone', 'invalid_language', 'delegation_required', 'invalid_settings',
  'assistant_budget_exceeded', 'notification_consent_required', 'too_many_reminders', 'invalid_subscription',
  'agents_consent_required', 'card_not_found', ...CONVERSATION_ERROR_CODES
] as const);
type KnownError = typeof knownErrors extends Set<infer C> ? C : never;
const isKnownError = (code: string): code is KnownError => knownErrors.has(code as KnownError);

async function errorCode(response: Response): Promise<string | undefined> {
  if (typeof response.json !== 'function') return undefined;
  try {
    const body = await response.json() as { error?: unknown };
    return typeof body?.error === 'string' && /^[a-z_]{1,64}$/.test(body.error) ? body.error : undefined;
  } catch {
    return undefined;
  }
}

export class CloudApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code?: string) { super(message); }
}

/** A prior login's HTTP result cannot be delivered into a newer session. */
export class StaleCloudSessionError extends CloudApiError {
  constructor() { super(t('error.staleSession'), 401); }
}

export type CloudSessionBoundary = {
  /** The active browser session generation, incremented on logout/401. */
  currentEpoch: () => number;
  /** Synchronously clear private UI state and invalidate previous reads. */
  unauthorized: () => void;
};

export class MemoryApi {
  constructor(
    private readonly config: WebCloudConfig,
    private readonly token: () => Promise<string>,
    private readonly session?: CloudSessionBoundary
  ) { }

  private assertCurrent(epoch: number): void {
    if (this.session && this.session.currentEpoch() !== epoch)
      throw new StaleCloudSessionError();
  }

  private notifyUnauthorized(epoch: number): void {
    // A late 401 from an earlier signed-in account must NEVER logout a new one.
    if (this.session && this.session.currentEpoch() === epoch)
      this.session.unauthorized();
  }

  private async bearerFor(epoch: number): Promise<string> {
    let bearer: string;
    try {
      bearer = await this.token();
    } catch (error) {
      // Local OIDC token has already expired or cannot be refreshed.
      // Fail closed without issuing an API request.
      this.notifyUnauthorized(epoch);
      throw error;
    }
    this.assertCurrent(epoch);
    return bearer;
  }

  private async request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown,
    signal?: AbortSignal): Promise<T> {
    const epoch = this.session?.currentEpoch() ?? 0;
    const bearer = await this.bearerFor(epoch);
    let response: Response;
    try {
      response = await fetch(this.config.apiBaseUrl + path, {
        method,
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
        headers: {
          Authorization: 'Bearer ' + bearer,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal ? { signal } : {})
      });
    } catch (error) {
      this.assertCurrent(epoch);
      // A request the caller cancelled is not a network failure: nobody is waiting for it.
      if (signal?.aborted) throw error;
      throw new CloudApiError(t('error.unreachable'), 0);
    }
    // Do not even deserialize an old account's HTTP result after logout.
    this.assertCurrent(epoch);
    if (!response.ok) {
      if (response.status === 401) {
        this.notifyUnauthorized(epoch);
        throw new CloudApiError(t('notice.sessionInvalid'), 401);
      }
      const raw = await errorCode(response);
      // The reminder form validates its fields itself: a server-side miss reads as a generic invalid request.
      // Only there: elsewhere (the daily plan, the room) `invalid_time_zone` has its own message.
      const code = raw && path.startsWith('/api/v1/reminders') && /^invalid_(text|repeat|time|time_zone|date)$/.test(raw)
        ? 'invalid_request' : raw;
      this.assertCurrent(epoch);
      if (code && isKnownError(code))
        throw new CloudApiError(t(`error.${code}`), response.status, code);
      if (response.status === 403) throw new CloudApiError(t('error.forbidden'), 403, code);
      if (response.status === 409) throw new CloudApiError(t('error.conflict'), 409, code);
      if (response.status === 429) throw new CloudApiError(t('error.tooMany'), 429, code);
      if (response.status === 404) throw new CloudApiError(t('error.not_found'), 404, code);
      throw new CloudApiError(t('error.server', { status: String(response.status) }), response.status, code);
    }
    if (response.status === 204) return undefined as T;
    const result = await response.json() as T;
    this.assertCurrent(epoch); // body consumption may itself be delayed
    return result;
  }

  listConsents(): Promise<ConsentDto[]> {
    return this.request('GET', '/api/v1/consents');
  }
  consentPage(before?: string): Promise<ConsentPageDto> {
    return this.request('GET', '/api/v1/consents/page?limit=25' +
      (before === undefined ? '' : '&before=' + encodeURIComponent(before)));
  }
  grantManualCapture(): Promise<ConsentDto> {
    return this.request('POST', '/api/v1/consents', {
      source: 'manual',
      purpose: 'memory.capture',
      policyVersion: 'privacy-v1',
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      accepted: true
    });
  }
  revokeConsent(id: string): Promise<void> {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error(t('error.invalidId'));
    return this.request('DELETE', '/api/v1/consents/' + encodeURIComponent(id));
  }
  recent(): Promise<RemoteMemory[]> {
    // Backwards-compatible endpoint retained for older clients.
    return this.request('GET', '/api/v1/memories?limit=30');
  }
  page(before?: string): Promise<MemoryPageDto> {
    // The server bounds the page size and validates any opaque cursor.
    return this.request('GET', '/api/v1/memories/page?limit=10' +
      (before === undefined ? '' : '&before=' + encodeURIComponent(before)));
  }

  async exportPersonalData(): Promise<Blob> {
    const epoch = this.session?.currentEpoch() ?? 0;
    const bearer = await this.bearerFor(epoch);
    let response: Response;
    try {
      response = await fetch(this.config.apiBaseUrl + '/api/v1/privacy/export', {
        method: 'GET',
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
        headers: { Authorization: 'Bearer ' + bearer, Accept: 'application/json' }
      });
    } catch {
      this.assertCurrent(epoch);
      throw new CloudApiError(t('error.exportUnavailable'), 0);
    }
    this.assertCurrent(epoch);
    if (!response.ok) {
      if (response.status === 401) {
        this.notifyUnauthorized(epoch);
        throw new CloudApiError(t('notice.sessionInvalid'), 401);
      }
      if (response.status === 429) throw new CloudApiError(t('error.tooMany'), 429);
      throw new CloudApiError(t('error.exportFailed', { status: String(response.status) }), response.status);
    }
    const archive = await response.blob();
    this.assertCurrent(epoch); // never release a late private archive to the UI
    return archive;
  }

  erasePersonalData(confirmation: string): Promise<ErasureReceipt> {
    return this.request('POST', '/api/v1/privacy/erase', { confirmation });
  }

  connectors(): Promise<ConnectorsDto> {
    return this.request('GET', '/api/v1/connectors');
  }
  integrationCatalog(): Promise<{ entries: IntegrationEntryDto[] }> {
    return this.request('GET', '/api/v1/integrations/catalog');
  }
  authorizeConnector(provider: ConnectorProviderId): Promise<{ authorizationUrl: string }> {
    if (provider !== 'microsoft' && provider !== 'google') throw new Error(t('error.unsupportedProvider'));
    // Empty JSON body: every authenticated POST goes through the JSON body budget.
    return this.request('POST', '/api/v1/connectors/' + provider + '/authorize', {});
  }
  completeConnector(state: string, code: string): Promise<ConnectorAccountDto> {
    return this.request('POST', '/api/v1/connectors/complete', { state, code });
  }
  disconnectConnector(accountId: string): Promise<void> {
    if (!/^[a-f0-9-]{36}$/i.test(accountId)) throw new Error(t('error.invalidId'));
    return this.request('DELETE', '/api/v1/connectors/accounts/' + encodeURIComponent(accountId));
  }
  today(from: Date, to: Date): Promise<TodayDto> {
    return this.request('GET', '/api/v1/today?from=' + encodeURIComponent(from.toISOString()) +
      '&to=' + encodeURIComponent(to.toISOString()));
  }
  decide(key: string, decision: TriageDecision,
    options: { snoozeMinutes?: number; applyToSource?: boolean } = {}): Promise<TriageResultDto> {
    return this.request('POST', '/api/v1/today/decisions', {
      key, decision, snoozeMinutes: options.snoozeMinutes ?? null, applyToSource: options.applyToSource === true
    });
  }
  undoDecision(key: string): Promise<void> {
    return this.request('DELETE', '/api/v1/today/decisions?key=' + encodeURIComponent(key));
  }
  assistant(signal?: AbortSignal): Promise<AssistantInfoDto> {
    return this.request('GET', '/api/v1/assistant', undefined, signal);
  }
  grantAssistantBriefing(): Promise<ConsentDto> {
    return this.request('POST', '/api/v1/consents', {
      source: ASSISTANT_SOURCE,
      purpose: ASSISTANT_PURPOSE,
      policyVersion: 'assistant-v1',
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      accepted: true
    });
  }
  briefing(from: Date, to: Date, timeZone: string, language: string): Promise<BriefingDto> {
    return this.request('POST', '/api/v1/today/briefing',
      { from: from.toISOString(), to: to.toISOString(), timeZone, language });
  }
  grantAssistantAgents(signal?: AbortSignal): Promise<ConsentDto> {
    return this.request('POST', '/api/v1/consents', {
      source: ASSISTANT_SOURCE,
      purpose: AGENTS_PURPOSE,
      policyVersion: 'agents-v1',
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      accepted: true
    }, signal);
  }
  /** The most a room on this card can cost, before anything runs. Needs no consent and counts nothing. */
  async roomEstimate(room: RoomRequestDto, signal?: AbortSignal): Promise<RoomEstimateDto> {
    const query = new URLSearchParams({
      key: room.key, from: room.from.toISOString(), to: room.to.toISOString(), timeZone: room.timeZone, language: room.language
    });
    const estimate = parseRoomEstimate(await this.request('GET', '/api/v1/agents/room/estimate?' + query.toString(), undefined, signal));
    if (!estimate) throw new CloudApiError(t('error.invalid_model_output'), 502, 'invalid_model_output');
    return estimate;
  }
  /** Agents deliberate on one card. AI advice: labeled, never stored, never executed. */
  async runRoom(room: RoomRequestDto, signal?: AbortSignal): Promise<RoomOutcomeDto> {
    const outcome = parseRoomOutcome(await this.request('POST', '/api/v1/agents/room', {
      key: room.key, from: room.from.toISOString(), to: room.to.toISOString(), timeZone: room.timeZone, language: room.language
    }, signal));
    if (!outcome) throw new CloudApiError(t('error.invalid_model_output'), 502, 'invalid_model_output');
    return outcome;
  }
  /** The persisted conversations have their own consent: no other purpose stands for it, and it implies no other. */
  grantConversations(signal?: AbortSignal): Promise<ConsentDto> {
    return this.request('POST', '/api/v1/consents', {
      source: CONVERSATIONS_SOURCE,
      purpose: CONVERSATIONS_PURPOSE,
      policyVersion: CONVERSATIONS_POLICY,
      // The longest the server allows is 90 days; a day less keeps a fast client clock from being refused.
      expiresAt: new Date(Date.now() + 89 * 24 * 3600 * 1000).toISOString(),
      accepted: true
    }, signal);
  }

  /** A reply of the server through its strict reader: one that does not have the shape of the contract is refused. */
  private async strictReply<T>(call: Promise<unknown>, read: (raw: unknown) => T | null): Promise<T> {
    let raw: unknown;
    try { raw = await call; }
    catch (error) {
      // A body that is not JSON: nothing to show, and for a write we cannot tell whether it landed.
      if (error instanceof SyntaxError) throw new CloudApiError(t('error.conversations_invalid_response'), 502, 'invalid_response');
      throw error;
    }
    const value = read(raw);
    if (value === null) throw new CloudApiError(t('error.conversations_invalid_response'), 502, 'invalid_response');
    return value;
  }
  private conversationPath(id: string, suffix = ''): string {
    if (!CONVERSATION_ID.test(id)) throw new Error(t('error.invalidId'));
    return '/api/v1/conversations/' + encodeURIComponent(id) + suffix;
  }
  private pageQuery(limit: number | undefined, before: string | undefined): string {
    const query = new URLSearchParams();
    if (limit !== undefined) query.set('limit', String(Math.min(Math.max(Math.floor(limit), 1), CONVERSATION_LIMITS.pageLines)));
    if (before !== undefined) query.set('before', before);
    const text = query.toString();
    return text === '' ? '' : '?' + text;
  }

  listConversations(limit?: number, before?: string, signal?: AbortSignal): Promise<ConversationPageDto> {
    return this.strictReply(
      this.request('GET', '/api/v1/conversations' + this.pageQuery(limit, before), undefined, signal), parseConversationPage);
  }
  createConversation(title?: string, signal?: AbortSignal): Promise<ConversationSummaryDto> {
    return this.strictReply(
      this.request('POST', '/api/v1/conversations', title === undefined ? {} : { title }, signal), parseConversationSummary);
  }
  getConversation(id: string, limit?: number, before?: string, signal?: AbortSignal): Promise<ConversationDetailDto> {
    return this.strictReply(
      this.request('GET', this.conversationPath(id) + this.pageQuery(limit, before), undefined, signal), parseConversationDetail);
  }
  renameConversation(id: string, title: string, signal?: AbortSignal): Promise<ConversationSummaryDto> {
    return this.strictReply(this.request('PATCH', this.conversationPath(id), { title }, signal), parseConversationSummary);
  }
  appendMessage(id: string, message: NewMessageDto, signal?: AbortSignal): Promise<StoredMessageDto> {
    const body: NewMessageDto = {
      role: message.role, provenance: message.provenance, ...(message.agentId === undefined ? {} : { agentId: message.agentId }),
      text: message.text
    };
    return this.strictReply(this.request('POST', this.conversationPath(id, '/messages'), body, signal), parseStoredMessage);
  }
  /** Idempotent: a conversation that is not there answers 204 too. One can delete without the consent. */
  deleteConversation(id: string, signal?: AbortSignal): Promise<void> {
    return this.request('DELETE', this.conversationPath(id), undefined, signal);
  }
  deleteAllConversations(signal?: AbortSignal): Promise<void> {
    return this.request('DELETE', '/api/v1/conversations', undefined, signal);
  }
  /** The roster of agents has its own consent: neither the Room nor the conversations stand for it, and it implies no other. */
  grantRoster(signal?: AbortSignal): Promise<ConsentDto> {
    return this.request('POST', '/api/v1/consents', {
      source: ROSTER_SOURCE,
      purpose: ROSTER_PURPOSE,
      policyVersion: ROSTER_POLICY,
      // The longest the server allows is 90 days; a day less keeps a fast client clock from being refused.
      expiresAt: new Date(Date.now() + 89 * 24 * 3600 * 1000).toISOString(),
      accepted: true
    }, signal);
  }

  private agentPath(id: string, suffix = ''): string {
    if (!ROSTER_AGENT_ID.test(id)) throw new Error(t('error.invalidId'));
    return '/api/v1/agents/' + encodeURIComponent(id) + suffix;
  }

  /** The agents of the user, from the oldest to the newest. Needs the consent of the roster. */
  listAgents(signal?: AbortSignal): Promise<RosterListDto> {
    return this.strictReply(this.request('GET', '/api/v1/agents', undefined, signal), parseRosterList);
  }
  /** An agent on one card: the key and the seed go in the body, never in the address; the card itself is read by the server. */
  createAgent(agent: NewRosterAgent, signal?: AbortSignal): Promise<RosterAgentDto> {
    return this.strictReply(this.request('POST', '/api/v1/agents', {
      key: agent.key, seed: agent.seed, from: agent.from.toISOString(), to: agent.to.toISOString()
    }, signal), parseRosterAgent);
  }
  /** Asks for the line of an agent. The model writes it on the server from the title and the times of the card, once a day. */
  writeLine(id: string, request: RosterRequest, signal?: AbortSignal): Promise<RosterLineReplyDto> {
    return this.strictReply(this.request('POST', this.agentPath(id, '/line'), {
      from: request.from.toISOString(), to: request.to.toISOString(), timeZone: request.timeZone, language: request.language
    }, signal), parseRosterLine);
  }
  /** Idempotent: an agent that is not there answers 204 too. One can dismiss without the consent. */
  dismissAgent(id: string, signal?: AbortSignal): Promise<void> {
    return this.request('DELETE', this.agentPath(id), undefined, signal);
  }
  dismissAll(signal?: AbortSignal): Promise<void> {
    return this.request('DELETE', '/api/v1/agents', undefined, signal);
  }
  grantBrowserSpeech(): Promise<ConsentDto> {
    return this.request('POST', '/api/v1/consents', {
      source: SPEECH_SOURCE,
      purpose: SPEECH_PURPOSE,
      policyVersion: 'speech-v1',
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      accepted: true
    });
  }
  /** Lets other AI apps read the user's day through Tao's MCP server (read-only). */
  grantMcpAccess(): Promise<ConsentDto> {
    return this.request('POST', '/api/v1/consents', {
      source: MCP_SOURCE,
      purpose: MCP_PURPOSE,
      policyVersion: 'mcp-v1',
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      accepted: true
    });
  }
  /** Where an MCP client connects (Streamable HTTP). */
  mcpUrl(): string {
    const base = this.config.apiBaseUrl || (typeof window !== 'undefined' ? window.location.origin : '');
    return base.replace(/\/+$/, '') + '/api/v1/mcp';
  }
  grantPushNotifications(): Promise<ConsentDto> {
    return this.request('POST', '/api/v1/consents', {
      source: PUSH_SOURCE,
      purpose: PUSH_PURPOSE,
      policyVersion: 'push-v1',
      expiresAt: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
      accepted: true
    });
  }
  pushConfig(): Promise<{ publicKey: string }> {
    return this.request('GET', '/api/v1/push/config');
  }
  subscribePush(subscription: { endpoint: string; keys: { p256dh: string; auth: string } }): Promise<{ id: string }> {
    return this.request('POST', '/api/v1/push/subscriptions', subscription);
  }
  unsubscribePush(id: string): Promise<void> {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error(t('error.invalidId'));
    return this.request('DELETE', '/api/v1/push/subscriptions/' + encodeURIComponent(id));
  }
  sendTestPush(): Promise<{ delivered: number }> {
    return this.request('POST', '/api/v1/push/test', {});
  }
  reminders(): Promise<ReminderDto[]> {
    return this.request('GET', '/api/v1/reminders');
  }
  createReminder(reminder: NewReminder): Promise<ReminderDto> {
    return this.request('POST', '/api/v1/reminders', reminder);
  }
  setReminderEnabled(id: string, enabled: boolean): Promise<void> {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error(t('error.invalidId'));
    return this.request('PUT', '/api/v1/reminders/' + encodeURIComponent(id) + '/enabled', { enabled });
  }
  deleteReminder(id: string): Promise<void> {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error(t('error.invalidId'));
    return this.request('DELETE', '/api/v1/reminders/' + encodeURIComponent(id));
  }
  recap(days: number, timeZone: string): Promise<{ days: DayRecapDto[] }> {
    return this.request('GET', '/api/v1/today/recap?days=' + encodeURIComponent(String(days)) +
      '&timeZone=' + encodeURIComponent(timeZone));
  }
  settings(): Promise<SettingsResponseDto> {
    return this.request('GET', '/api/v1/settings');
  }
  saveSettings(body: Omit<SettingsDto, 'onboardingCompletedAt'> & { completeOnboarding: boolean }): Promise<SettingsDto> {
    return this.request('PUT', '/api/v1/settings', body);
  }

  save(entry: ReturnTypeMemo): Promise<RemoteMemory> {
    return this.request('POST', '/api/v1/memories', {
      source: entry.source,
      externalId: entry.externalId,
      contentType: entry.contentType,
      content: entry.content,
      occurredAt: entry.occurredAt
    });
  }
}

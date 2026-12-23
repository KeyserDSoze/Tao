/**
 * The room of agents as the client sees it: the DTOs of `GET /api/v1/agents/room/estimate` and
 * `POST /api/v1/agents/room` (docs/agents-room.md), and the strict readers that stand between the network and the screen.
 *
 * The outcome is AI output: advice, labeled AI, never stored, never executed. The readers keep only what has the
 * expected shape, bound every text and every list, and let nothing else through.
 */

export type RoomFunction = 'proposer' | 'challenger' | 'defender' | 'verifier' | 'decider';
export type RoomVerdict = 'surface' | 'merge' | 'drop';
export type RoomMessageKind = 'idea' | 'objection' | 'defence' | 'check' | 'decision';
/** Why the room stopped: it did the whole pass, the budget ended, the round cap, no new ideas, or an error. */
export type RoomStop = 'none' | 'budget' | 'rounds' | 'converged' | 'error';

export type RoomUsageDto = { calls: number; callsLimit: number; tokens: number; tokensLimit: number };
export type RoomAgentDto = { id: string; name: string; function: RoomFunction };

/** The cost a room would have, before anything runs. No model call has happened and nothing was counted. */
export type RoomEstimateDto = {
  estimate: { calls: number; tokens: number; rounds: number; agents: number };
  agents: RoomAgentDto[];
  cardsSent: number;
  usage: RoomUsageDto;
  /** Whether the whole room fits in what is left of today's budget. */
  fitsToday: boolean;
  consentRequired: boolean;
  model: string;
};

export type RoomIdeaDto = {
  id: string;
  agentId: string;
  text: string;
  why: string;
  risk: string;
  /** `c1`… point at the cards of `RoomOutcomeDto.cards`. */
  refs: string[];
  status: 'proposed';
  verified: boolean | null;
  verdict: RoomVerdict | null;
  verdictReason: string | null;
  /** Who decided: the decider, the verifier when it overrode the decider, or `tao` (a structural rule). */
  verdictBy: string | null;
  rank: number | null;
  mergedInto: string | null;
  round: number;
};

export type RoomTraceMessageDto = {
  kind: RoomMessageKind;
  text: string;
  refs: string[];
  target: string | null;
  why: string | null;
  risk: string | null;
  supported: boolean | null;
  verdict: RoomVerdict | null;
  rank: number | null;
};

export type RoomTraceEntryDto = {
  agentId: string;
  agentName: string;
  function: RoomFunction;
  round: number;
  messages: RoomTraceMessageDto[];
};

export type RoomCountsDto = {
  calls: number; tokens: number; evidenceDiscards: number; sanitizationDiscards: number; schemaDiscards: number;
};

export type RoomOutcomeDto = {
  /** Shown first the ideas the decider surfaced (by rank), then the not yet decided, the merged and the dropped. */
  ideas: RoomIdeaDto[];
  trace: RoomTraceEntryDto[];
  counts: RoomCountsDto;
  /** Which of the user's own cards `c1`… stand for. No content. */
  cards: { ref: string; key: string }[];
  model: string;
  generatedAt: string;
  stoppedBy: RoomStop;
  errorCode: string | null;
  partial: boolean;
  usage: RoomUsageDto;
  cardsSent: number;
  label: 'AI';
};

/** The stable error codes of the room (docs/agents-room.md): each has a sentence of its own in the catalogs. */
export const ROOM_ERROR_CODES = [
  'agents_consent_required', 'assistant_not_configured', 'assistant_budget_exceeded', 'card_not_found', 'invalid_item',
  'invalid_window', 'invalid_time_zone', 'invalid_language', 'model_error', 'model_unreachable', 'model_rate_limited',
  'invalid_model_output'
] as const;
export type RoomErrorCode = (typeof ROOM_ERROR_CODES)[number];
export const isRoomErrorCode = (code: string | null | undefined): code is RoomErrorCode =>
  code !== null && code !== undefined && (ROOM_ERROR_CODES as readonly string[]).includes(code);

/** What the client says: the card by its key, the window, the time zone and the language. Never card content. */
export type RoomRequestDto = { key: string; from: Date; to: Date; timeZone: string; language: string };

const MAX_IDEAS = 12;
const MAX_TRACE = 20;
const MAX_MESSAGES = 12;
const MAX_CARDS = 12;
const MAX_REFS = 12;
const TEXT = 800;

const FUNCTIONS: readonly RoomFunction[] = ['proposer', 'challenger', 'defender', 'verifier', 'decider'];
const VERDICTS: readonly RoomVerdict[] = ['surface', 'merge', 'drop'];
const KINDS: readonly RoomMessageKind[] = ['idea', 'objection', 'defence', 'check', 'decision'];
const STOPS: readonly RoomStop[] = ['none', 'budget', 'rounds', 'converged', 'error'];

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown, max = TEXT): string => typeof value === 'string' ? value.slice(0, max) : '';
const maybeText = (value: unknown, max = TEXT): string | null => typeof value === 'string' && value !== '' ? value.slice(0, max) : null;
const whole = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
const flag = (value: unknown): boolean | null => typeof value === 'boolean' ? value : null;
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : null;
const matching = (value: unknown, pattern: RegExp): string | null =>
  typeof value === 'string' && pattern.test(value) ? value : null;
const list = (value: unknown): unknown[] | null => Array.isArray(value) ? value : null;

const REF = /^[ci]\d{1,3}$/;
const AGENT_ID = /^[a-z][a-z0-9-]{1,40}$/;
const references = (value: unknown): string[] =>
  (list(value) ?? []).filter((r): r is string => typeof r === 'string' && REF.test(r)).slice(0, MAX_REFS);

function usageOf(value: unknown): RoomUsageDto | null {
  const raw = record(value);
  const calls = whole(raw?.calls), callsLimit = whole(raw?.callsLimit), tokens = whole(raw?.tokens), tokensLimit = whole(raw?.tokensLimit);
  return calls === null || callsLimit === null || tokens === null || tokensLimit === null
    ? null : { calls, callsLimit, tokens, tokensLimit };
}

/** The estimate, or null when the reply is not one. */
export function parseRoomEstimate(raw: unknown): RoomEstimateDto | null {
  const body = record(raw);
  const estimate = record(body?.estimate);
  const calls = whole(estimate?.calls), tokens = whole(estimate?.tokens), rounds = whole(estimate?.rounds),
    agentCount = whole(estimate?.agents), cardsSent = whole(body?.cardsSent);
  const usage = usageOf(body?.usage);
  const fits = flag(body?.fitsToday), consentRequired = flag(body?.consentRequired);
  const roster = list(body?.agents);
  if (!body || calls === null || tokens === null || rounds === null || agentCount === null || cardsSent === null ||
      !usage || fits === null || consentRequired === null || !roster) return null;
  const agents: RoomAgentDto[] = [];
  for (const entry of roster.slice(0, 8)) {
    const agent = record(entry);
    const id = matching(agent?.id, AGENT_ID), role = oneOf(agent?.function, FUNCTIONS);
    if (id && role) agents.push({ id, name: text(agent?.name, 60), function: role });
  }
  return {
    estimate: { calls, tokens, rounds, agents: agentCount }, agents, cardsSent, usage, fitsToday: fits, consentRequired,
    model: text(body.model, 120)
  };
}

function ideaOf(entry: unknown): RoomIdeaDto | null {
  const raw = record(entry);
  const id = matching(raw?.id, /^i\d{1,3}$/);
  const body = text(raw?.text);
  if (!raw || !id || body === '') return null;
  return {
    id, agentId: matching(raw.agentId, AGENT_ID) ?? '', text: body, why: text(raw.why), risk: text(raw.risk),
    refs: references(raw.refs), status: 'proposed', verified: flag(raw.verified), verdict: oneOf(raw.verdict, VERDICTS),
    verdictReason: maybeText(raw.verdictReason), verdictBy: matching(raw.verdictBy, AGENT_ID),
    rank: whole(raw.rank), mergedInto: matching(raw.mergedInto, /^i\d{1,3}$/), round: Math.max(1, whole(raw.round) ?? 1)
  };
}

function traceOf(entry: unknown): RoomTraceEntryDto | null {
  const raw = record(entry);
  const agentId = matching(raw?.agentId, AGENT_ID), role = oneOf(raw?.function, FUNCTIONS);
  if (!raw || !agentId || !role) return null;
  const messages: RoomTraceMessageDto[] = [];
  for (const item of (list(raw.messages) ?? []).slice(0, MAX_MESSAGES)) {
    const message = record(item);
    const kind = oneOf(message?.kind, KINDS);
    if (!message || !kind) continue;
    messages.push({
      kind, text: text(message.text), refs: references(message.refs), target: matching(message.target, REF),
      why: maybeText(message.why), risk: maybeText(message.risk), supported: flag(message.supported),
      verdict: oneOf(message.verdict, VERDICTS), rank: whole(message.rank)
    });
  }
  return { agentId, agentName: text(raw.agentName, 60), function: role, round: Math.max(1, whole(raw.round) ?? 1), messages };
}

/** The outcome, or null when the reply is not one. Always labeled AI: the label is ours, not the server's. */
export function parseRoomOutcome(raw: unknown): RoomOutcomeDto | null {
  const body = record(raw);
  const counts = record(body?.counts);
  const stoppedBy = oneOf(body?.stoppedBy, STOPS);
  const usage = usageOf(body?.usage);
  const ideas = list(body?.ideas), trace = list(body?.trace), cards = list(body?.cards);
  const calls = whole(counts?.calls), tokens = whole(counts?.tokens), evidence = whole(counts?.evidenceDiscards),
    sanitization = whole(counts?.sanitizationDiscards), schema = whole(counts?.schemaDiscards);
  if (!body || !ideas || !trace || !cards || !stoppedBy || !usage || calls === null || tokens === null ||
      evidence === null || sanitization === null || schema === null) return null;
  const known: { ref: string; key: string }[] = [];
  for (const entry of cards.slice(0, MAX_CARDS)) {
    const card = record(entry);
    const ref = matching(card?.ref, /^c\d{1,3}$/), key = maybeText(card?.key, 400);
    if (ref && key) known.push({ ref, key });
  }
  return {
    ideas: ideas.slice(0, MAX_IDEAS).map(ideaOf).filter((i): i is RoomIdeaDto => i !== null),
    trace: trace.slice(0, MAX_TRACE).map(traceOf).filter((t): t is RoomTraceEntryDto => t !== null),
    counts: { calls, tokens, evidenceDiscards: evidence, sanitizationDiscards: sanitization, schemaDiscards: schema },
    cards: known, model: text(body.model, 120), generatedAt: text(body.generatedAt, 40), stoppedBy,
    errorCode: matching(body.errorCode, /^[a-z_]{1,64}$/), partial: stoppedBy === 'budget' || stoppedBy === 'error',
    usage, cardsSent: whole(body.cardsSent) ?? known.length, label: 'AI'
  };
}

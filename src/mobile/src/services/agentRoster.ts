/**
 * The persisted agents as the client sees them: the DTOs of `/api/v1/agents` (docs/agent-roster.md), the strict readers
 * that stand between the network and the screen, what the app makes of an error, and the plan of the roster (which agents to
 * show, which to make, which to retire). Pure: no React, no network.
 *
 * A reader accepts a reply or refuses it whole, and nothing the server adds beyond the contract is kept. The line of an
 * agent is written by the model, so it is untrusted text: it goes through the same cleaning as every other text of a voice
 * and is only ever shown as plain text, never as a link, a button or an action.
 */
import type { ConsentDto, WorkItemKind } from './memoryApi';
import { plain } from './roomView';
import { deckWindow } from './todayDeck';
import { getLocale } from '../i18n';

export const ROSTER_SOURCE = 'assistant';
export const ROSTER_PURPOSE = 'assistant.roster';
export const ROSTER_POLICY = 'roster-v1';

/**
 * The limits of the contract. `agents` is the cap of the client (the server announces its own `max`, and the lower wins);
 * `visible` is how many agents are on the screen; `line` is the longest line the app shows. The retention is shown to the
 * user; the server owns the purge.
 */
export const ROSTER_LIMITS = { agents: 5, visible: 3, line: 160, key: 512, read: 50, lineDays: 30, idleDays: 90 } as const;

export type RosterLineDto = { text: string; at: string };
export type RosterAgentDto = {
  id: string;
  /** 16 lowercase hex digits, for the figure; not a personal datum. */
  seed: string;
  kind: WorkItemKind;
  /** The key of the card the agent works on. Never put in an address. */
  key: string;
  createdAt: string;
  updatedAt: string;
  line?: RosterLineDto;
};
export type RosterListDto = { items: RosterAgentDto[]; max: number };
export type RosterLineReplyDto = { agent: RosterAgentDto; refreshed: boolean };

/** What the client sends to create an agent: the card by its key, the seed of its face and the window of the deck. */
export type NewRosterAgent = { key: string; seed: string; from: Date; to: Date };
/** What the client sends to ask for a line: the window of the deck, the time zone of the device and the language of the app. */
export type RosterRequest = { from: Date; to: Date; timeZone: string; language: string };

/** The grant of this purpose that is in force, from the list of the user's grants. */
export const activeRosterGrant = (grants: readonly ConsentDto[]): ConsentDto | null =>
  grants.find(g => g.source === ROSTER_SOURCE && g.purpose === ROSTER_PURPOSE && g.active) ?? null;

export const ROSTER_AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ROSTER_SEED = /^[0-9a-f]{16}$/;
const KINDS: readonly string[] = ['event', 'mail', 'task', 'chat'];

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const date = (value: unknown): string | null =>
  typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value)) ? value : null;

/** A line of the model as it is shown: one line of plain text, no link, no hidden characters, at most 160 units. */
export const cleanRosterLine = (text: string): string => plain(text.replace(/\s+/g, ' '), ROSTER_LIMITS.line);

/** The line of an agent: absent (or null) is no line; present but malformed refuses the agent; empty once cleaned is no line. */
function readLine(raw: unknown): RosterLineDto | null | undefined {
  if (raw === undefined || raw === null) return null;
  const body = record(raw);
  const at = date(body?.at);
  if (typeof body?.text !== 'string' || !at) return undefined;
  const text = cleanRosterLine(body.text);
  return text === '' ? null : { text, at };
}

export function parseRosterAgent(raw: unknown): RosterAgentDto | null {
  const body = record(raw);
  const id = typeof body?.id === 'string' && ROSTER_AGENT_ID.test(body.id) ? body.id : null;
  const seed = typeof body?.seed === 'string' && ROSTER_SEED.test(body.seed) ? body.seed : null;
  const kind = typeof body?.kind === 'string' && KINDS.includes(body.kind) ? body.kind as WorkItemKind : null;
  const key = typeof body?.key === 'string' && body.key.length > 0 && body.key.length <= ROSTER_LIMITS.key ? body.key : null;
  const createdAt = date(body?.createdAt), updatedAt = date(body?.updatedAt);
  const line = readLine(body?.line);
  if (!id || !seed || !kind || !key || !createdAt || !updatedAt || line === undefined) return null;
  return { id, seed, kind, key, createdAt, updatedAt, ...(line === null ? {} : { line }) };
}

export function parseRosterList(raw: unknown): RosterListDto | null {
  const body = record(raw);
  if (!body || !Array.isArray(body.items) || body.items.length > ROSTER_LIMITS.read) return null;
  const max = body.max;
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 0 || max > 100) return null;
  const items: RosterAgentDto[] = [];
  const seen = new Set<string>();
  for (const entry of body.items) {
    const agent = parseRosterAgent(entry);
    if (agent === null || seen.has(agent.id)) return null;
    seen.add(agent.id);
    items.push(agent);
  }
  return { items, max };
}

export function parseRosterLine(raw: unknown): RosterLineReplyDto | null {
  const body = record(raw);
  const agent = parseRosterAgent(body?.agent);
  return agent === null || typeof body?.refreshed !== 'boolean' ? null : { agent, refreshed: body.refreshed };
}

/**
 * What the app does about an error of the roster, from the stable codes of the contract: `consent` (revoked elsewhere: back to
 * the agents of the session), `limit`, `card-gone` (the agent rests), `agent-gone`, `unavailable` (no model for now, the fixed
 * phrase stays), `rejected` (the model's line was refused), `transient` (network or server), `signed-out` (the session boundary
 * has already been told) and `invalid` (anything else).
 */
export type RosterFailure =
  'consent' | 'limit' | 'card-gone' | 'agent-gone' | 'unavailable' | 'rejected' | 'transient' | 'signed-out' | 'invalid';

export function rosterFailure(error: unknown): RosterFailure {
  const status = typeof error === 'object' && error !== null && typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status : null;
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  // Not a reply of the server at all: a connection that failed, a body that was not JSON.
  if (status === null || status === 0) return 'transient';
  if (status === 401) return 'signed-out';
  if (status === 403 && code === 'roster_consent_required') return 'consent';
  if (status === 409 && code === 'agent_limit') return 'limit';
  if (status === 404 && code === 'card_not_found') return 'card-gone';
  if (status === 404 && code === 'agent_not_found') return 'agent-gone';
  if (status === 409 && code === 'assistant_not_configured') return 'unavailable';
  if (status === 429) return 'unavailable';
  if (status === 502 && code === 'line_rejected') return 'rejected';
  if (status === 502 && code === 'invalid_response') return 'invalid';
  if (status === 502) return 'unavailable';
  if (status >= 500) return 'transient';
  return 'invalid';
}

/** The day, in UTC, of a moment given as text; null when it cannot be read. */
function utcDay(value: string): string | null {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString().slice(0, 10);
}

/** A line is fresh when it was written on the same UTC day as `now`; otherwise the app asks for a new one. */
export function lineIsFresh(line: { at: string } | undefined, now: Date): boolean {
  if (!line) return false;
  const day = utcDay(line.at);
  return day !== null && day === now.toISOString().slice(0, 10);
}

/** A card of the deck that is still open, in the order of the deck: all the roster needs to know of it. */
export type OpenCard = { key: string; kind: WorkItemKind };

export type RosterPlan = {
  /** The agents to put on the screen, in the order of the deck. */
  show: RosterAgentDto[];
  /** The open cards that need a new agent, in the order of the deck. */
  create: OpenCard[];
  /** The agents whose card is no longer open: there is nothing left for them to work on. */
  retire: RosterAgentDto[];
};

/** The agents whose card is open, in the order of the deck (one agent per card: the older one). */
export function orderByDeck(open: readonly OpenCard[], agents: readonly RosterAgentDto[]): RosterAgentDto[] {
  const index = new Map<string, number>();
  open.forEach((card, i) => { if (!index.has(card.key)) index.set(card.key, i); });
  const byKey = new Map<string, RosterAgentDto>();
  const older = [...agents].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const agent of older) if (index.has(agent.key) && !byKey.has(agent.key)) byKey.set(agent.key, agent);
  return [...byKey.values()].sort((a, b) => index.get(a.key)! - index.get(b.key)!);
}

/**
 * Which agents to show, which to make and which to retire, from the open cards of the deck and the agents the server holds.
 * `open` is null when the deck did not load: then nothing is known about the cards, so nothing is retired, made or shown.
 * The agents that are gone are counted out before counting how many can still be made, and the number of agents never goes
 * past the cap of the client nor past the maximum the server announced. A card the user sent away in this session
 * (`skip`) neither shows its agent nor gets a new one.
 */
export function planRoster({ open, agents, serverMax, visible = ROSTER_LIMITS.visible, cap = ROSTER_LIMITS.agents, skip }: {
  open: readonly OpenCard[] | null;
  agents: readonly RosterAgentDto[];
  serverMax: number;
  visible?: number;
  cap?: number;
  skip?: ReadonlySet<string>;
}): RosterPlan {
  if (open === null) return { show: [], create: [], retire: [] };
  const sent = skip ?? new Set<string>();
  const isOpen = new Set(open.map(card => card.key));
  const retire = agents.filter(agent => !isOpen.has(agent.key));
  const placed = orderByDeck(open, agents);
  const show = placed.filter(agent => !sent.has(agent.key)).slice(0, visible);
  const hasAgent = new Set(agents.map(agent => agent.key));
  const room = Math.min(cap, serverMax) - (agents.length - retire.length);
  const count = Math.max(0, Math.min(visible - show.length, room));
  const create: OpenCard[] = [];
  const made = new Set<string>();
  for (const card of open) {
    if (create.length >= count) break;
    if (hasAgent.has(card.key) || sent.has(card.key) || made.has(card.key)) continue;
    made.add(card.key);
    create.push(card);
  }
  return { show, create, retire };
}

/**
 * What the client tells the server about a line: the window of the deck, the time zone of this device and the language of
 * the app. The card is found by the server from its own snapshot: no text of a card ever travels from here.
 */
export function rosterRequest(now: Date = new Date(), language: string = getLocale()): RosterRequest {
  const window = deckWindow(now);
  return { from: window.from, to: window.to, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', language };
}

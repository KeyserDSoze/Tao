/**
 * The persisted conversations as the client sees them: the DTOs of `/api/v1/conversations` (docs/conversations.md) and the
 * strict readers that stand between the network and the screen.
 *
 * A reader accepts a reply or refuses it whole: a page with one malformed line is not shown with a hole in it, and nothing
 * the server adds beyond the contract is kept. The text itself is user content: it is only ever shown as plain text.
 */
import type { ConsentDto } from './memoryApi';

export const CONVERSATIONS_SOURCE = 'assistant';
export const CONVERSATIONS_PURPOSE = 'assistant.conversations';
export const CONVERSATIONS_POLICY = 'conversations-v1';

/** The limits of the contract (and of the server). The retention is shown to the user; the server owns the purge. */
export const CONVERSATION_LIMITS = { text: 4000, title: 80, lines: 500, conversations: 50, pageLines: 100, pageList: 20, retentionDays: 90 } as const;

export type MessageRole = 'user' | 'assistant';
export type MessageProvenance = 'user' | 'script' | 'ai' | 'agent';

export type ConversationSummaryDto = { id: string; title: string; createdAt: string; updatedAt: string; messageCount: number };
export type StoredMessageDto = {
  id: string; seq: number; role: MessageRole; provenance: MessageProvenance; agentId?: string; text: string; createdAt: string;
};
export type ConversationPageDto = { items: ConversationSummaryDto[]; next: string | null };
export type ConversationDetailDto = { conversation: ConversationSummaryDto; messages: StoredMessageDto[]; next: string | null };
/** What the client sends for one line: nothing but the words, who said them and the agent, if any. */
export type NewMessageDto = { role: MessageRole; provenance: MessageProvenance; agentId?: string; text: string };

/** The stable error codes of the conversations: each has a sentence of its own in the catalogs. */
export const CONVERSATION_ERROR_CODES = [
  'conversations_consent_required', 'conversation_not_found', 'conversation_full', 'conversation_limit', 'invalid_message', 'invalid_title'
] as const;
export type ConversationErrorCode = (typeof CONVERSATION_ERROR_CODES)[number];

/** The grant of this purpose that is in force, from the list of the user's grants. */
export const activeConversationsGrant = (grants: readonly ConsentDto[]): ConsentDto | null =>
  grants.find(g => g.source === CONVERSATIONS_SOURCE && g.purpose === CONVERSATIONS_PURPOSE && g.active) ?? null;

export const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Longer than the 80 the server accepts, so a title the server wrote is never refused for a few characters. */
const READ_TITLE = 200;
const MAX_CURSOR = 1024;

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const whole = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
const date = (value: unknown): string | null =>
  typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value)) ? value : null;
const cursor = (value: unknown): string | null | undefined =>
  value === null ? null : typeof value === 'string' && value.length > 0 && value.length <= MAX_CURSOR ? value : undefined;

export function parseConversationSummary(raw: unknown): ConversationSummaryDto | null {
  const body = record(raw);
  const id = typeof body?.id === 'string' && CONVERSATION_ID.test(body.id) ? body.id : null;
  const title = typeof body?.title === 'string' && body.title.length <= READ_TITLE ? body.title : null;
  const createdAt = date(body?.createdAt), updatedAt = date(body?.updatedAt), messageCount = whole(body?.messageCount);
  if (!id || title === null || !createdAt || !updatedAt || messageCount === null) return null;
  return { id, title, createdAt, updatedAt, messageCount };
}

export function parseStoredMessage(raw: unknown): StoredMessageDto | null {
  const body = record(raw);
  const id = typeof body?.id === 'string' && CONVERSATION_ID.test(body.id) ? body.id : null;
  const seq = whole(body?.seq);
  const role = body?.role === 'user' || body?.role === 'assistant' ? body.role : null;
  const provenance = body?.provenance === 'user' || body?.provenance === 'script' || body?.provenance === 'ai' || body?.provenance === 'agent'
    ? body.provenance : null;
  const text = typeof body?.text === 'string' && body.text.length > 0 && body.text.length <= CONVERSATION_LIMITS.text ? body.text : null;
  const createdAt = date(body?.createdAt);
  if (!id || seq === null || !role || !provenance || text === null || !createdAt) return null;
  // The user's own words are the only user lines, and nobody else speaks as the user.
  if ((role === 'user') !== (provenance === 'user')) return null;
  if (body?.agentId === undefined || body.agentId === null) return { id, seq, role, provenance, text, createdAt };
  if (typeof body.agentId !== 'string' || !AGENT_ID.test(body.agentId)) return null;
  return { id, seq, role, provenance, agentId: body.agentId, text, createdAt };
}

/** Every item must be good: a list with a malformed item is refused as a whole. */
function items<T>(raw: unknown, read: (item: unknown) => T | null, max: number): T[] | null {
  if (!Array.isArray(raw) || raw.length > max) return null;
  const out: T[] = [];
  for (const entry of raw) {
    const item = read(entry);
    if (item === null) return null;
    out.push(item);
  }
  return out;
}

export function parseConversationPage(raw: unknown): ConversationPageDto | null {
  const body = record(raw);
  const list = items(body?.items, parseConversationSummary, CONVERSATION_LIMITS.pageLines);
  const next = cursor(body?.next);
  return list === null || next === undefined ? null : { items: list, next };
}

export function parseConversationDetail(raw: unknown): ConversationDetailDto | null {
  const body = record(raw);
  const conversation = parseConversationSummary(body?.conversation);
  const messages = items(body?.messages, parseStoredMessage, CONVERSATION_LIMITS.pageLines);
  const next = cursor(body?.next);
  return !conversation || messages === null || next === undefined ? null : { conversation, messages, next };
}

const HIGH_SURROGATE = /[\uD800-\uDBFF]$/;
/** At most `max` UTF-16 units (what the server counts), never cutting a pair in half, with an ellipsis when it cut. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  if (HIGH_SURROGATE.test(cut)) cut = cut.slice(0, -1);
  return cut.trimEnd() + '…';
}

/**
 * The text of a line as the server wants it: no control characters (but newline and tab), and with `strict` no format
 * characters either (zero-width joiners, bidi marks, soft hyphens). Null when nothing is left or the text is too long:
 * such a line is not saved, and is never cut, because a cut line is not what the user said.
 */
export function lineForServer(text: string, strict = false): string | null {
  let clean = text.replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, '\n').replace(/[\p{Cc}]/gu, c => (c === '\n' || c === '\t' ? c : ''));
  if (strict) clean = clean.replace(/[\p{Cf}\uFE00-\uFE0F]/gu, '');
  clean = clean.trim();
  return clean === '' || clean.length > CONVERSATION_LIMITS.text ? null : clean;
}

/** The title of a conversation made from the first words of the user: one line, plain, at most 80 units. */
export function titleFrom(text: string): string | undefined {
  const clean = text.replace(/[\p{Cc}\p{Cf}\uFE00-\uFE0F]/gu, ' ').replace(/\s+/g, ' ').trim();
  return clean === '' ? undefined : truncate(clean, CONVERSATION_LIMITS.title);
}

import { vi } from 'vitest';

/**
 * A pretend Tao server for the persisted conversations (docs/conversations.md): it answers like the contract
 * (camelCase, stable error codes, opaque cursors, newest page first with the lines in chronological order), keeps its own
 * consent and conversations, enforces the same limits, and records what the client sent. Faults can be injected:
 * a request that never reaches it, or one it performs and whose answer is lost on the way back.
 */
export const LIMITS = { text: 4000, title: 80, lines: 500, conversations: 50 };

export type StoredMessage = {
  id: string; seq: number; role: 'user' | 'assistant'; provenance: 'user' | 'script' | 'ai' | 'agent'; agentId?: string;
  text: string; createdAt: string;
};
export type StoredConversation = {
  id: string; title: string; createdAt: string; updatedAt: string; owner: 'me' | 'other'; messages: StoredMessage[];
};
export type Call = {
  method: string; url: URL; path: string; body: Record<string, unknown> | null; headers: Record<string, string>; init: RequestInit;
};
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
/** `drop-before`: the request never arrives. `drop-after`: the server did it, the answer never comes back. */
export type Fault = {
  match: (call: Call) => boolean;
  times: number;
  kind: 'drop-before' | 'drop-after' | { status: number; error?: string; body?: unknown };
};

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
export const CONSENT_ID = '11111111-1111-4111-8111-111111111111';
const encode = (offset: number) => Buffer.from('c1:' + offset).toString('base64url');
const decode = (cursor: string | null): number | null => {
  if (cursor === null) return null;
  const text = Buffer.from(cursor, 'base64url').toString();
  return /^c1:\d+$/.test(text) ? Number(text.slice(3)) : NaN;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_SLUG = /^[a-z][a-z0-9-]{1,40}$/;
/**
 * What the server refuses in the text of a line (docs/conversations.md): control characters (a newline and a tab are fine,
 * a carriage return is not), the zero-width space, bidirectional marks, tag characters, the byte order mark, private use and
 * unpaired surrogates. The zero-width joiner and non-joiner are allowed: Persian, the Indic scripts and composed emoji need them.
 */
const REFUSED_IN_TEXT = /[\p{Cc}\u200B\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}\uFEFF\p{Co}\p{Cs}]/u;
const refusedText = (text: string) => REFUSED_IN_TEXT.test(text.replace(/[\n\t]/g, ''));

export function fakeConversationsServer() {
  let counter = 0;
  let clock = Date.parse('2026-12-23T08:00:00.000Z');
  const tick = () => new Date(clock += 1000).toISOString();
  const server = {
    consent: false,
    consentExpiresAt: '2027-03-22T08:00:00Z',
    conversations: [] as StoredConversation[],
    calls: [] as Call[],
    faults: [] as Fault[],
    gate: null as Promise<void> | null,
    started: null as (() => void) | null,
    /** How many requests are being served at once, and the most there ever were: the client must write one line at a time. */
    inFlight: 0,
    maxInFlight: 0,
    /** Messages the server holds for a conversation, as the test sees them. */
    linesOf: (id: string) => server.conversations.find(c => c.id === id)?.messages ?? [],
    mine: () => server.conversations.filter(c => c.owner === 'me'),
    seed(title: string, texts: { from: 'user' | 'tao'; text: string }[], owner: 'me' | 'other' = 'me'): StoredConversation {
      const conversation: StoredConversation = { id: uuid(++counter), title, createdAt: tick(), updatedAt: tick(), owner, messages: [] };
      for (const t of texts) {
        conversation.messages.push({
          id: uuid(++counter), seq: conversation.messages.length + 1, role: t.from === 'user' ? 'user' : 'assistant',
          provenance: t.from === 'user' ? 'user' : 'script', text: t.text, createdAt: tick()
        });
      }
      conversation.updatedAt = tick();
      server.conversations.push(conversation);
      return conversation;
    },
    fault(match: Fault['match'], kind: Fault['kind'], times = 1) { server.faults.push({ match, kind, times }); },
    appendCalls: () => server.calls.filter(c => c.method === 'POST' && /\/messages$/.test(c.path)),
    conversationCalls: () => server.calls.filter(c => c.path.startsWith('/api/v1/conversations'))
  };

  const summary = (c: StoredConversation) => ({
    id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, messageCount: c.messages.length
  });
  const reply = (r: Reply): Response => ({
    ok: r.status >= 200 && r.status < 300, status: r.status,
    headers: new Headers(r.headers ?? {}),
    json: async () => { if (r.body === undefined) throw new SyntaxError('no body'); return r.body; }
  } as unknown as Response);
  const fail = (status: number, error: string): Reply => ({ status, body: { error } });
  const networkError = () => new TypeError('fetch failed');

  /** What the server does with a request, ignoring faults. */
  function perform(call: Call): Reply {
    const { method, path, body, url } = call;
    if (path === '/api/v1/consents' && method === 'POST') {
      server.consent = body?.purpose === 'assistant.conversations' ? true : server.consent;
      return { status: 201, body: grant(true) };
    }
    if (path === '/api/v1/consents' && method === 'GET') return { status: 200, body: [grant(server.consent)] };
    if (path === `/api/v1/consents/${CONSENT_ID}` && method === 'DELETE') {
      // Revoking also deletes every conversation of the user, in the same step.
      server.consent = false;
      server.conversations = server.conversations.filter(c => c.owner !== 'me');
      return { status: 204 };
    }
    if (!path.startsWith('/api/v1/conversations')) return fail(404, 'not_found');
    const isDelete = method === 'DELETE';
    if (!server.consent && !isDelete) return fail(403, 'conversations_consent_required');

    const match = /^\/api\/v1\/conversations(?:\/([^/]+)(\/messages)?)?$/.exec(path);
    if (!match) return fail(404, 'not_found');
    const [, id, messages] = match;
    // An id that is not a UUID is simply a conversation that is not there: 404, and the same 204 for a delete.
    if (id && !UUID.test(id)) return isDelete ? { status: 204 } : fail(404, 'conversation_not_found');
    const raw = url.searchParams.get('limit');
    const limited = raw === null ? null : /^\d+$/.test(raw) ? Number(raw) : NaN;
    const badCursor = url.searchParams.has('before') && Number.isNaN(decode(url.searchParams.get('before')));
    if (method === 'GET' && (badCursor || (limited !== null && (Number.isNaN(limited) || limited < 1 || limited > 100)))) return fail(400, 'invalid_page');
    const limit = (fallback: number) => limited ?? fallback;

    if (!id) {
      if (method === 'GET') {
        const sorted = server.mine().slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const start = decode(url.searchParams.get('before')) ?? 0;
        const size = limit(20);
        const page = sorted.slice(start, start + size);
        return { status: 200, body: { items: page.map(summary), next: start + size < sorted.length ? encode(start + size) : null } };
      }
      if (method === 'POST') {
        const title = body?.title;
        if (title !== undefined && (typeof title !== 'string' || title.length > LIMITS.title || refusedText(title))) return fail(400, 'invalid_title');
        if (server.mine().length >= LIMITS.conversations) return fail(409, 'conversation_limit');
        const now = tick();
        // No title, an empty one or one of spaces: the conversation is simply called «Conversazione».
        const created: StoredConversation = {
          id: uuid(++counter), title: typeof title === 'string' && title.trim() !== '' ? title.trim() : 'Conversazione',
          createdAt: now, updatedAt: now, owner: 'me', messages: []
        };
        server.conversations.push(created);
        return { status: 201, body: summary(created), headers: { Location: '/api/v1/conversations/' + created.id } };
      }
      if (isDelete) {
        server.conversations = server.conversations.filter(c => c.owner !== 'me');
        return { status: 204 };
      }
      return fail(405, 'method_not_allowed');
    }

    const conversation = server.conversations.find(c => c.id === id && c.owner === 'me');
    if (isDelete && !messages) {
      server.conversations = server.conversations.filter(c => c.id !== id || c.owner !== 'me');
      return { status: 204 };
    }
    if (!conversation) return fail(404, 'conversation_not_found');

    if (messages) {
      if (method !== 'POST') return fail(405, 'method_not_allowed');
      const { role, provenance, agentId, text } = (body ?? {}) as Record<string, unknown>;
      const coherent = (role === 'user') === (provenance === 'user');
      // agentId is a slug, accepted with any provenance; absent from the JSON when there is none (null is not absent).
      if (typeof text !== 'string' || text.trim() === '' || text.length > LIMITS.text || refusedText(text) ||
          !(role === 'user' || role === 'assistant') || !['user', 'script', 'ai', 'agent'].includes(String(provenance)) || !coherent ||
          (agentId !== undefined && (typeof agentId !== 'string' || !AGENT_SLUG.test(agentId))))
        return fail(400, 'invalid_message');
      if (conversation.messages.length >= LIMITS.lines) return fail(409, 'conversation_full');
      const stored: StoredMessage = {
        id: uuid(++counter), seq: conversation.messages.length + 1, role, provenance: provenance as StoredMessage['provenance'],
        ...(typeof agentId === 'string' ? { agentId } : {}), text, createdAt: tick()
      };
      conversation.messages.push(stored);
      conversation.updatedAt = stored.createdAt;
      return { status: 201, body: stored };
    }

    if (method === 'GET') {
      const size = limit(100);
      const end = decode(url.searchParams.get('before')) ?? conversation.messages.length;
      const start = Math.max(0, end - size);
      return {
        status: 200,
        body: { conversation: summary(conversation), messages: conversation.messages.slice(start, end), next: start > 0 ? encode(start) : null }
      };
    }
    if (method === 'PATCH') {
      const title = body?.title;
      // An empty title is refused here (it is only a default when creating). A rename does not move `updatedAt`:
      // that is the time of the last line, and the history is ordered by it.
      if (typeof title !== 'string' || title.trim() === '' || title.length > LIMITS.title || refusedText(title)) return fail(400, 'invalid_title');
      conversation.title = title.trim();
      return { status: 200, body: summary(conversation) };
    }
    return fail(405, 'method_not_allowed');
  }

  const grant = (active: boolean) => ({
    id: CONSENT_ID, source: 'assistant', purpose: 'assistant.conversations', policyVersion: 'conversations-v1',
    grantedAt: '2026-12-23T08:00:00Z', expiresAt: server.consentExpiresAt, revokedAt: active ? null : '2026-12-24T08:00:00Z', active
  });

  const fetcher = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
    const call: Call = { method, url, path: url.pathname, body, headers: (init.headers ?? {}) as Record<string, string>, init };
    server.calls.push(call);
    server.started?.();
    server.maxInFlight = Math.max(server.maxInFlight, ++server.inFlight);
    try {
      if (server.gate) await server.gate;
      else await Promise.resolve();
      if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      const fault = server.faults.find(f => f.times > 0 && f.match(call));
      if (fault) {
        fault.times--;
        if (fault.kind === 'drop-before') throw networkError();
        if (fault.kind === 'drop-after') { perform(call); throw networkError(); }
        return reply({ status: fault.kind.status, body: fault.kind.body ?? { error: fault.kind.error ?? 'server_error' } });
      }
      return reply(perform(call));
    } finally { server.inFlight--; }
  });
  return { server, fetcher };
}

export const isAppend = (call: Call) => call.method === 'POST' && /\/messages$/.test(call.path);
export const isCreate = (call: Call) => call.method === 'POST' && call.path === '/api/v1/conversations';

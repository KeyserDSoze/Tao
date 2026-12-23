import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudApiError, MemoryApi } from '../../src/mobile/src/services/memoryApi';
import {
  AGENT_ID, CONVERSATION_ERROR_CODES, CONVERSATION_LIMITS, agentIdForServer, cleanLine, isolated, lineForServer, parseStoredMessage, titleFrom
} from '../../src/mobile/src/services/conversations';
import { ConversationSync } from '../../src/mobile/src/services/conversationSync';
import { fakeConversationsServer, isAppend } from './conversations-server';

/**
 * The points where the real server, once built, differs from what the app first assumed (docs/conversations.md):
 * the text of a line, the page errors, ids and titles, `updatedAt`, `agentId`.
 */
const cfg = { issuer: 'http://localhost:8081/realms/tao', clientId: 'tao-web', apiBaseUrl: 'http://localhost:8080' };
afterEach(() => vi.unstubAllGlobals());

function connect() {
  const fake = fakeConversationsServer();
  vi.stubGlobal('fetch', fake.fetcher);
  fake.server.consent = true;
  const api = new MemoryApi(cfg, async () => 'synthetic-access-token');
  const sync = new ConversationSync(api, { sleep: async () => undefined });
  sync.enable();
  return { ...fake, api, sync };
}
const PERSIAN = 'می\u200cخواهم کتاب\u200cها را ببینم';
const FAMILY = '👨\u200d👩\u200d👧 e 🏳️\u200d🌈';
const INDIC = 'क्\u200dष और क\u200cख';

describe('point 1: the text of a line (what the app keeps, what it removes)', () => {
  it('keeps the zero-width joiner and non-joiner: Persian, the Indic scripts and composed emoji need them', () => {
    for (const text of [PERSIAN, FAMILY, INDIC]) {
      expect(cleanLine(text)).toBe(text);
      expect(lineForServer(text)).toBe(text);
    }
  });

  it('keeps a newline and a tab, and writes every kind of line break as a newline: a carriage return is refused', () => {
    expect(cleanLine('a\r\nb\rc\nd\te')).toBe('a\nb\nc\nd\te');
    expect(cleanLine('uno\u2028due\u2029tre')).toBe('uno\ndue\ntre');
    expect(cleanLine('a\r\nb')).not.toContain('\r');
  });

  it.each([
    ['a control character', 'a\u0007b', 'ab'],
    ['a null', 'a\u0000b', 'ab'],
    ['a C1 control', 'a\u0085b', 'ab'],
    ['the zero-width space', 'a\u200bb', 'ab'],
    ['the byte order mark', '\uFEFFa\uFEFFb', 'ab'],
    ['the left-to-right mark', 'a\u200eb', 'ab'],
    ['the right-to-left mark', 'a\u200fb', 'ab'],
    ['the arabic letter mark', 'a\u061cb', 'ab'],
    ['a bidi embedding or override', 'a\u202ab\u202db\u202c', 'abb'],
    ['a bidi isolate', 'a\u2066b\u2069', 'ab'],
    ['a tag character', 'a\u{E0041}\u{E007F}b', 'ab'],
    ['a private use character', 'a\uE000b', 'ab'],
    ['a private use character of a supplementary plane', 'a\u{F0000}b\u{10FFFD}', 'ab'],
    ['an unpaired high surrogate', 'a\uD83Db', 'ab'],
    ['an unpaired low surrogate', 'a\uDE00b', 'ab']
  ])('removes %s, which the server would refuse, without touching the rest', (_name, text, expected) => {
    expect(cleanLine(text)).toBe(expected);
    expect(lineForServer(text)).toBe(expected);
  });

  it('keeps a pair of surrogates (an emoji) whole', () => {
    expect(cleanLine('ok 😀 ok')).toBe('ok 😀 ok');
    expect(cleanLine('😀\uD83D')).toBe('😀');
  });

  it('a line that is nothing once cleaned is not sent at all (and is not a failure)', () => {
    for (const text of ['', '   ', '\u200b', '\u200b \u200e\u202a', '\uFEFF', '\r\n', '\u0007\u0000', '\uD83D']) expect(lineForServer(text)).toBeNull();
  });

  it('counts the length in UTF-16 units, like .length: 4000 is the most, and an emoji counts for two', () => {
    expect(CONVERSATION_LIMITS.text).toBe(4000);
    expect(lineForServer('a'.repeat(4000))).toHaveLength(4000);
    expect(lineForServer('a'.repeat(4001))).toBeNull();
    expect(lineForServer('😀'.repeat(2000))).toHaveLength(4000);
    expect(lineForServer('😀'.repeat(2000) + 'a')).toBeNull();
    // What the server would not count is not counted here either: the invisible characters are gone first.
    expect(lineForServer('a'.repeat(4000) + '\u200b\u200b')).toHaveLength(4000);
  });

  it('the title of a conversation keeps the joiners too and loses the same invisible characters, on one line', () => {
    expect(titleFrom(PERSIAN)).toBe(PERSIAN);
    expect(titleFrom('Piano\u200b di\u202e giugno\r\n\tfinale')).toBe('Piano di giugno finale');
    expect(titleFrom('\u200b \u200e')).toBeUndefined();
  });
});

describe('a title inside a sentence of the interface', () => {
  it('is isolated, so an Arabic or Hebrew title cannot reorder the words around it, and the marks never reach the server', () => {
    const sentence = `Riprendo la conversazione «${isolated('مرحبا')}».`;
    expect(sentence).toBe('Riprendo la conversazione «\u2068مرحبا\u2069».');
    expect(cleanLine(isolated('مرحبا'))).toBe('مرحبا');
  });
});

describe('point 1, end to end: the queue is never blocked by something the user pasted', () => {
  it('saves the joiners as they are, and the server accepts them', async () => {
    const { sync, server } = connect();
    sync.enqueue({ role: 'user', provenance: 'user', text: PERSIAN });
    sync.enqueue({ role: 'assistant', provenance: 'script', text: FAMILY });
    sync.enqueue({ role: 'user', provenance: 'user', text: INDIC });
    await sync.settle();
    expect(server.mine()[0].messages.map(m => m.text)).toEqual([PERSIAN, FAMILY, INDIC]);
    expect(server.appendCalls()).toHaveLength(3);
    expect(sync.state).toMatchObject({ status: 'on', skipped: 0 });
  });

  it('removes what was pasted before the first request, so the server never has to refuse it, and goes on', async () => {
    const { sync, server } = connect();
    sync.enqueue({ role: 'user', provenance: 'user', text: 'prima\u200b riga\u202e\uFEFF' });
    sync.enqueue({ role: 'user', provenance: 'user', text: 'riga\r\ncon\rcapo\uD83D' });
    sync.enqueue({ role: 'user', provenance: 'user', text: 'dopo' });
    await sync.settle();
    expect(server.appendCalls().map(c => c.body!.text)).toEqual(['prima riga', 'riga\ncon\ncapo', 'dopo']);
    expect(server.calls.every(c => c.path !== '/api/v1/conversations' || c.method !== 'POST' || (c.body as { title: string }).title === 'prima riga')).toBe(true);
    expect(sync.state).toMatchObject({ status: 'on', pending: 0, skipped: 0 });
  });

  it('a line of nothing but invisible characters is dropped without a request and without a warning', async () => {
    const { sync, server } = connect();
    sync.enqueue({ role: 'user', provenance: 'user', text: '\u200b\u200e\uFEFF' });
    sync.enqueue({ role: 'user', provenance: 'user', text: 'vera' });
    await sync.settle();
    expect(server.appendCalls().map(c => c.body!.text)).toEqual(['vera']);
    expect(server.calls.filter(c => c.method === 'POST' && c.path === '/api/v1/conversations')).toHaveLength(1);
    expect(sync.state.skipped).toBe(0);
  });

  it('a line over 4000 units is not saved, never cut, and is counted: the next one goes', async () => {
    const { sync, server } = connect();
    sync.enqueue({ role: 'user', provenance: 'user', text: '😀'.repeat(2001) });
    sync.enqueue({ role: 'user', provenance: 'user', text: 'ok' });
    await sync.settle();
    expect(server.appendCalls().map(c => c.body!.text)).toEqual(['ok']);
    expect(sync.state.skipped).toBe(1);
  });

  it('if the server refuses a line all the same it is not rewritten behind the user\'s back: it is skipped, counted, and the queue goes on', async () => {
    const { sync, server } = connect();
    server.fault(c => isAppend(c) && c.body?.text === 'rifiutata', { status: 400, error: 'invalid_message' }, 5);
    sync.enqueue({ role: 'user', provenance: 'user', text: 'rifiutata' });
    sync.enqueue({ role: 'user', provenance: 'user', text: 'dopo' });
    await sync.settle();
    expect(server.appendCalls().map(c => c.body!.text)).toEqual(['rifiutata', 'dopo']);
    expect(server.mine()[0].messages.map(m => m.text)).toEqual(['dopo']);
    expect(sync.state).toMatchObject({ status: 'on', skipped: 1 });
  });
});

describe('point 2: invalid_page', () => {
  it('is a stable code, with a sentence of its own that says nothing of the request', async () => {
    expect(CONVERSATION_ERROR_CODES).toContain('invalid_page');
    const { api, server } = connect();
    server.fault(() => true, { status: 400, body: { error: 'invalid_page', message: 'SECRET cursor c1:99' } });
    const error = await api.listConversations().catch((e: unknown) => e as CloudApiError);
    expect(error).toBeInstanceOf(CloudApiError);
    expect(error).toMatchObject({ status: 400, code: 'invalid_page' });
    expect((error as Error).message).toBe('Non è stato possibile caricare i dati richiesti. Riprova.');
    expect((error as Error).message).not.toMatch(/SECRET|c1:/);
  });

  it('the client never sends a limit out of 1–100 (it is clamped) and the server we pretend answers invalid_page to one', async () => {
    const { api, server, fetcher } = connect();
    await api.listConversations(0);
    await api.listConversations(500);
    await api.getConversation('00000000-0000-4000-8000-000000000001', 9999).catch(() => undefined);
    expect(server.calls.map(c => c.url.searchParams.get('limit'))).toEqual(['1', '100', '100']);
    for (const bad of ['0', '101', 'abc', '-3', '1.5', '']) {
      const response = await fetcher('http://localhost:8080/api/v1/conversations?limit=' + bad, { method: 'GET' });
      expect(response.status, 'limit=' + bad).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_page' });
    }
    const badCursor = await fetcher('http://localhost:8080/api/v1/conversations?before=not-a-cursor', { method: 'GET' });
    expect(badCursor.status).toBe(400);
    expect(await badCursor.json()).toEqual({ error: 'invalid_page' });
  });
});

describe('point 3: ids and titles', () => {
  it('an id that is not a uuid is a 404 conversation_not_found, and a 204 for a delete (the app never builds such a path anyway)', async () => {
    const { api, server, fetcher } = connect();
    for (const path of ['/api/v1/conversations/not-a-uuid', '/api/v1/conversations/not-a-uuid/messages']) {
      const get = await fetcher('http://localhost:8080' + path, { method: 'GET' });
      expect(get.status).toBe(404);
      expect(await get.json()).toEqual({ error: 'conversation_not_found' });
    }
    const gone = await fetcher('http://localhost:8080/api/v1/conversations/not-a-uuid', { method: 'DELETE' });
    expect(gone.status).toBe(204);
    const before = server.calls.length;
    expect(() => api.getConversation('not-a-uuid')).toThrow();
    expect(() => api.deleteConversation('../consents')).toThrow();
    expect(server.calls.length).toBe(before);
  });

  it('a conversation made without a title, or with an empty one, is called «Conversazione»; a rename to an empty title is refused', async () => {
    const { api, fetcher } = connect();
    const none = await api.createConversation();
    expect(none.title).toBe('Conversazione');
    const blank = await fetcher('http://localhost:8080/api/v1/conversations', {
      method: 'POST', headers: {}, body: JSON.stringify({ title: '   ' })
    });
    expect(blank.status).toBe(201);
    expect((await blank.json() as { title: string }).title).toBe('Conversazione');
    expect(blank.headers.get('Location')).toMatch(/^\/api\/v1\/conversations\/[0-9a-f-]{36}$/);
    const rename = await fetcher(`http://localhost:8080/api/v1/conversations/${none.id}`, {
      method: 'PATCH', headers: {}, body: JSON.stringify({ title: '  ' })
    });
    expect(rename.status).toBe(400);
    expect(await rename.json()).toEqual({ error: 'invalid_title' });
  });

  it('the first line of the user, when its words are only invisible, never makes a title: nothing is sent for it at all', async () => {
    const { sync, server } = connect();
    sync.enqueue({ role: 'user', provenance: 'user', text: '\u200b' });
    await sync.settle();
    expect(server.conversationCalls()).toEqual([]);
  });
});

describe('point 5: agentId and the shape of the replies', () => {
  it('is the slug of the contract: a letter, then letters, digits or hyphens, 2 to 41 characters', () => {
    for (const ok of ['ab', 'brainstormer', 'devils-advocate', 'a1', 'a' + '1'.repeat(40)]) expect(AGENT_ID.test(ok), ok).toBe(true);
    for (const bad of ['a', '1ab', '-ab', 'Ab', 'a_b', 'a b', 'a' + '1'.repeat(41), '', '<script>', 'ab\n']) expect(AGENT_ID.test(bad), bad).toBe(false);
  });

  it('the reader takes it with any provenance, as the contract says, and refuses one that is not a slug', () => {
    const base = { id: '00000000-0000-4000-8000-000000000002', seq: 1, text: 'x', createdAt: '2026-12-23T08:00:00Z' };
    for (const provenance of ['script', 'ai', 'agent'] as const)
      expect(parseStoredMessage({ ...base, role: 'assistant', provenance, agentId: 'brainstormer' })).toMatchObject({ provenance, agentId: 'brainstormer' });
    expect(parseStoredMessage({ ...base, role: 'assistant', provenance: 'agent', agentId: 'a_b' })).toBeNull();
    expect(parseStoredMessage({ ...base, role: 'assistant', provenance: 'agent', agentId: 'a' })).toBeNull();
    expect(parseStoredMessage({ ...base, role: 'assistant', provenance: 'agent', agentId: 'Agent' })).toBeNull();
  });

  it('is sent with any provenance and left out of the JSON when there is none', async () => {
    const { sync, server } = connect();
    sync.enqueue({ role: 'user', provenance: 'user', text: 'apri' });
    sync.enqueue({ role: 'assistant', provenance: 'script', agentId: 'planner-1', text: 'a' });
    sync.enqueue({ role: 'assistant', provenance: 'ai', agentId: 'brainstormer', text: 'b' });
    sync.enqueue({ role: 'assistant', provenance: 'script', text: 'c' });
    await sync.settle();
    const bodies = server.appendCalls().map(c => c.body!);
    expect(bodies[1]).toEqual({ role: 'assistant', provenance: 'script', agentId: 'planner-1', text: 'a' });
    expect(bodies[2]).toEqual({ role: 'assistant', provenance: 'ai', agentId: 'brainstormer', text: 'b' });
    expect('agentId' in bodies[3]).toBe(false);
    expect('agentId' in bodies[0]).toBe(false);
    expect(sync.state.skipped).toBe(0);
  });

  it('an agent id that is not a slug is left out and the line is saved: the words are worth more than the label', async () => {
    const { sync, server } = connect();
    expect(agentIdForServer('devils-advocate')).toBe('devils-advocate');
    expect(agentIdForServer('Devil_s')).toBeUndefined();
    expect(agentIdForServer(undefined)).toBeUndefined();
    sync.enqueue({ role: 'user', provenance: 'user', text: 'apri' });
    sync.enqueue({ role: 'assistant', provenance: 'agent', agentId: 'Not A Slug', text: 'parla' });
    await sync.settle();
    expect(server.appendCalls()[1].body).toEqual({ role: 'assistant', provenance: 'agent', text: 'parla' });
    expect(server.mine()[0].messages).toHaveLength(2);
    expect(sync.state.skipped).toBe(0);
  });

  it('a reply without `next` is not a page of the contract (it is always there, null when nothing is left)', async () => {
    const { api, server } = connect();
    server.fault(() => true, { status: 200, body: { items: [] } });
    await expect(api.listConversations()).rejects.toMatchObject({ code: 'invalid_response' });
    const created = await api.createConversation('x');
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

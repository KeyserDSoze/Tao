import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONVERSATIONS_PURPOSE, CloudApiError, MemoryApi, StaleCloudSessionError, type CloudSessionBoundary
} from '../../src/mobile/src/services/memoryApi';
import {
  activeConversationsGrant, parseConversationDetail, parseConversationPage, parseConversationSummary, parseStoredMessage
} from '../../src/mobile/src/services/conversations';
import { CONSENT_ID, fakeConversationsServer } from './conversations-server';

const cfg = { issuer: 'http://localhost:8081/realms/tao', clientId: 'tao-web', apiBaseUrl: 'http://localhost:8080' };
afterEach(() => vi.unstubAllGlobals());

function boundary() {
  let epoch = 1;
  const unauthorized = vi.fn();
  const session: CloudSessionBoundary = { currentEpoch: () => epoch, unauthorized };
  return { session, unauthorized, logout: () => { epoch++; } };
}

function connect(session?: CloudSessionBoundary) {
  const fake = fakeConversationsServer();
  vi.stubGlobal('fetch', fake.fetcher);
  return { ...fake, api: new MemoryApi(cfg, async () => 'synthetic-access-token', session) };
}

const line = { role: 'user', provenance: 'user', text: 'Ciao Tao' } as const;

describe('the consent for the conversations', () => {
  it('is its own purpose of the assistant source, valid for less than the 90 days the server allows', async () => {
    const { api, server } = connect();
    expect(CONVERSATIONS_PURPOSE).toBe('assistant.conversations');
    const grant = await api.grantConversations();
    const call = server.calls[0];
    expect(call.method).toBe('POST');
    expect(call.path).toBe('/api/v1/consents');
    expect(call.body).toMatchObject({ source: 'assistant', purpose: 'assistant.conversations', policyVersion: 'conversations-v1', accepted: true });
    const days = (Date.parse(String(call.body?.expiresAt)) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(80);
    expect(days).toBeLessThan(90);
    expect(grant.purpose).toBe('assistant.conversations');
    expect(server.consent).toBe(true);
  });

  it('is found among the grants only when it is active, for the assistant source and this purpose', () => {
    const grant = (over: Record<string, unknown>) => ({
      id: 'g', source: 'assistant', purpose: 'assistant.conversations', policyVersion: 'conversations-v1',
      grantedAt: '', expiresAt: '', revokedAt: null, active: true, ...over
    });
    expect(activeConversationsGrant([grant({})])?.id).toBe('g');
    expect(activeConversationsGrant([grant({ active: false })])).toBeNull();
    expect(activeConversationsGrant([grant({ purpose: 'assistant.agents' })])).toBeNull();
    expect(activeConversationsGrant([grant({ source: 'manual' })])).toBeNull();
    expect(activeConversationsGrant([])).toBeNull();
  });
});

describe('without the consent', () => {
  it('every path except the deletions answers 403 conversations_consent_required, with a sentence of our own', async () => {
    const { api, server } = connect();
    const id = '00000000-0000-4000-8000-0000000000aa';
    const calls: [string, () => Promise<unknown>][] = [
      ['list', () => api.listConversations()],
      ['create', () => api.createConversation('x')],
      ['get', () => api.getConversation(id)],
      ['rename', () => api.renameConversation(id, 'x')],
      ['append', () => api.appendMessage(id, line)]
    ];
    for (const [name, call] of calls) {
      const error = await call().then(() => null, (e: unknown) => e);
      expect(error, name).toBeInstanceOf(CloudApiError);
      expect(error, name).toMatchObject({ status: 403, code: 'conversations_consent_required' });
      expect((error as Error).message, name).toBe('Le conversazioni non sono attive: attivale dalle impostazioni.');
    }
    // One can always delete.
    await expect(api.deleteConversation(id)).resolves.toBeUndefined();
    await expect(api.deleteAllConversations()).resolves.toBeUndefined();
    expect(server.conversations).toEqual([]);
  });
});

describe('the conversations client', () => {
  it('creates a conversation with an optional title and reads the summary', async () => {
    const { api, server } = connect();
    server.consent = true;
    const created = await api.createConversation('Piano di lunedì');
    const call = server.calls[0];
    expect(call.method).toBe('POST');
    expect(call.path).toBe('/api/v1/conversations');
    expect(call.body).toEqual({ title: 'Piano di lunedì' });
    expect(call.headers['Content-Type']).toBe('application/json');
    expect(call.headers.Authorization).toBe('Bearer synthetic-access-token');
    expect(call.init).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });
    expect(created).toMatchObject({ title: 'Piano di lunedì', messageCount: 0 });
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    await api.createConversation();
    expect(server.calls[1].body).toEqual({});
  });

  it('appends one line with exactly role, provenance, the optional agent and the text, and reads the stored line', async () => {
    const { api, server } = connect();
    server.consent = true;
    const { id } = await api.createConversation('T');
    const stored = await api.appendMessage(id, { role: 'assistant', provenance: 'agent', agentId: 'devils-advocate', text: 'Attenzione' });
    const call = server.appendCalls()[0];
    expect(call.path).toBe(`/api/v1/conversations/${id}/messages`);
    expect(call.body).toEqual({ role: 'assistant', provenance: 'agent', agentId: 'devils-advocate', text: 'Attenzione' });
    expect(stored).toMatchObject({ seq: 1, role: 'assistant', provenance: 'agent', agentId: 'devils-advocate', text: 'Attenzione' });
    await api.appendMessage(id, line);
    expect(server.appendCalls()[1].body).toEqual({ role: 'user', provenance: 'user', text: 'Ciao Tao' });
    // Nothing that identifies the user is ever sent: tenant and subject come only from the token.
    expect(JSON.stringify(server.calls)).not.toMatch(/tenant|subject|owner|sub"/i);
  });

  it('lists the conversations newest first with a limit and an opaque cursor, and follows it', async () => {
    const { api, server } = connect();
    server.consent = true;
    for (const title of ['uno', 'due', 'tre']) server.seed(title, [{ from: 'user', text: title }]);
    const first = await api.listConversations(2);
    expect(server.calls[0].path).toBe('/api/v1/conversations');
    expect(server.calls[0].url.searchParams.get('limit')).toBe('2');
    expect(server.calls[0].url.searchParams.has('before')).toBe(false);
    expect(first.items.map(i => i.title)).toEqual(['tre', 'due']);
    expect(first.next).not.toBeNull();
    const second = await api.listConversations(2, first.next!);
    expect(server.calls[1].url.searchParams.get('before')).toBe(first.next);
    expect(second.items.map(i => i.title)).toEqual(['uno']);
    expect(second.next).toBeNull();
  });

  it('reads a conversation: the newest lines in chronological order, and an older page by cursor', async () => {
    const { api, server } = connect();
    server.consent = true;
    const seeded = server.seed('Lunga', Array.from({ length: 5 }, (_, i) => ({ from: i % 2 === 0 ? 'user' as const : 'tao' as const, text: 'riga ' + (i + 1) })));
    const newest = await api.getConversation(seeded.id, 2);
    expect(server.calls[0].url.searchParams.get('limit')).toBe('2');
    expect(newest.messages.map(m => m.text)).toEqual(['riga 4', 'riga 5']);
    expect(newest.conversation).toMatchObject({ title: 'Lunga', messageCount: 5 });
    const older = await api.getConversation(seeded.id, 2, newest.next!);
    expect(older.messages.map(m => m.text)).toEqual(['riga 2', 'riga 3']);
    const oldest = await api.getConversation(seeded.id, 2, older.next!);
    expect(oldest.messages.map(m => m.text)).toEqual(['riga 1']);
    expect(oldest.next).toBeNull();
  });

  it('renames with PATCH and deletes one or all (idempotent, 204)', async () => {
    const { api, server } = connect();
    server.consent = true;
    const one = server.seed('Vecchio', [{ from: 'user', text: 'a' }]);
    server.seed('Altra', [{ from: 'user', text: 'b' }]);
    const renamed = await api.renameConversation(one.id, 'Nuovo titolo');
    expect(server.calls[0]).toMatchObject({ method: 'PATCH', path: `/api/v1/conversations/${one.id}` });
    expect(server.calls[0].body).toEqual({ title: 'Nuovo titolo' });
    expect(renamed.title).toBe('Nuovo titolo');
    await api.deleteConversation(one.id);
    await api.deleteConversation(one.id);
    expect(server.calls[1]).toMatchObject({ method: 'DELETE', path: `/api/v1/conversations/${one.id}` });
    expect(server.mine()).toHaveLength(1);
    await api.deleteAllConversations();
    expect(server.calls[3]).toMatchObject({ method: 'DELETE', path: '/api/v1/conversations' });
    expect(server.mine()).toHaveLength(0);
  });

  it('never builds a path from something that is not a conversation id', async () => {
    const { api, server } = connect();
    server.consent = true;
    for (const bad of ['', '../consents', 'abc', '00000000-0000-4000-8000-00000000000z', '00000000-0000-4000-8000-0000000000aa/messages']) {
      expect(() => api.getConversation(bad), bad).toThrow();
      expect(() => api.renameConversation(bad, 'x'), bad).toThrow();
      expect(() => api.appendMessage(bad, line), bad).toThrow();
      expect(() => api.deleteConversation(bad), bad).toThrow();
    }
    expect(server.calls).toEqual([]);
  });

  it('another user\'s conversation is a plain 404, the same as one that does not exist', async () => {
    const { api, server } = connect();
    server.consent = true;
    const theirs = server.seed('Segreta', [{ from: 'user', text: 'riservato' }], 'other');
    const missing = '00000000-0000-4000-8000-0000000000ff';
    const a = await api.getConversation(theirs.id).catch((e: unknown) => e as CloudApiError);
    const b = await api.getConversation(missing).catch((e: unknown) => e as CloudApiError);
    expect(a).toMatchObject({ status: 404, code: 'conversation_not_found' });
    expect({ ...(a as object), message: (a as Error).message }).toEqual({ ...(b as object), message: (b as Error).message });
    expect((a as Error).message).not.toContain('riservato');
  });
});

describe('the stable error codes', () => {
  const sentence = (code: string) => ({
    conversation_not_found: 'Questa conversazione non c’è più.',
    conversation_full: 'Questa conversazione ha raggiunto il limite di 500 righe: ne comincio una nuova.',
    conversation_limit: 'Hai raggiunto il limite di 50 conversazioni salvate: cancellane qualcuna dallo storico.',
    invalid_message: 'Questa riga non si può salvare: è vuota, troppo lunga o contiene caratteri non ammessi.',
    invalid_title: 'Il titolo non è valido: massimo 80 caratteri, senza caratteri di controllo.'
  } as Record<string, string>)[code];

  it.each([
    ['conversation_not_found', 404], ['conversation_full', 409], ['conversation_limit', 409],
    ['invalid_message', 400], ['invalid_title', 400]
  ] as const)('%s (%i) has a sentence of its own and never repeats what the server wrote', async (code, status) => {
    const { api, server } = connect();
    server.consent = true;
    server.fault(() => true, { status, body: { error: code, message: 'SECRET text of the user: contratto Rossi', detail: 'SECRET' } });
    const error = await api.createConversation('x').catch((e: unknown) => e as CloudApiError);
    expect(error).toBeInstanceOf(CloudApiError);
    expect(error).toMatchObject({ status, code });
    expect((error as Error).message).toBe(sentence(code));
    expect((error as Error).message).not.toMatch(/SECRET|Rossi/);
  });

  it('an unknown code or a body that is not JSON falls back to the generic sentence, with no server words', async () => {
    const { api, server } = connect();
    server.consent = true;
    server.fault(() => true, { status: 500, body: { error: 'exploded_with_SECRET', trace: 'SECRET' } });
    const error = await api.listConversations().catch((e: unknown) => e as CloudApiError);
    expect(error).toMatchObject({ status: 500 });
    expect((error as Error).message).not.toMatch(/SECRET/);
  });
});

describe('the strict readers', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const summary = { id, title: 'T', createdAt: '2026-12-23T08:00:00Z', updatedAt: '2026-12-23T08:01:00Z', messageCount: 2 };
  const message = { id: '00000000-0000-4000-8000-000000000002', seq: 1, role: 'user', provenance: 'user', text: 'ciao', createdAt: '2026-12-23T08:00:00Z' };

  it('accept the shapes of the contract and keep only the documented fields', () => {
    expect(parseConversationSummary({ ...summary, extra: 'x' })).toEqual(summary);
    expect(parseStoredMessage({ ...message, extra: 'x' })).toEqual(message);
    expect(parseStoredMessage({ ...message, id: '00000000-0000-4000-8000-000000000003', role: 'assistant', provenance: 'agent', agentId: 'brainstormer' }))
      .toMatchObject({ role: 'assistant', provenance: 'agent', agentId: 'brainstormer' });
    expect(parseConversationPage({ items: [summary], next: null })).toEqual({ items: [summary], next: null });
    expect(parseConversationDetail({ conversation: summary, messages: [message], next: 'abc' }))
      .toEqual({ conversation: summary, messages: [message], next: 'abc' });
  });

  it.each([
    ['not an object', null],
    ['no id', { ...summary, id: undefined }],
    ['an id that is not a uuid', { ...summary, id: '../consents' }],
    ['a title that is not a string', { ...summary, title: 5 }],
    ['a title that is far too long', { ...summary, title: 'x'.repeat(500) }],
    ['a date that is not a date', { ...summary, createdAt: 'yesterday' }],
    ['a negative count', { ...summary, messageCount: -1 }],
    ['a count that is not a whole number', { ...summary, messageCount: 1.5 }]
  ])('refuse a summary with %s', (_name, raw) => {
    expect(parseConversationSummary(raw)).toBeNull();
  });

  it.each([
    ['an empty text', { ...message, text: '' }],
    ['a text over 4000 characters', { ...message, text: 'a'.repeat(4001) }],
    ['an unknown role', { ...message, role: 'system' }],
    ['an unknown provenance', { ...message, provenance: 'widget' }],
    ['a user line that is not the user\'s words', { ...message, role: 'user', provenance: 'script' }],
    ['the user\'s words said by the assistant', { ...message, role: 'assistant', provenance: 'user' }],
    ['an agent id that is not a slug', { ...message, role: 'assistant', provenance: 'agent', agentId: '<script>' }],
    ['a seq that is not a whole number', { ...message, seq: 'one' }],
    ['a seq below zero', { ...message, seq: -1 }]
  ])('refuse a stored line with %s', (_name, raw) => {
    expect(parseStoredMessage(raw)).toBeNull();
  });

  it('refuse a whole page when one item is malformed, instead of showing a conversation with a hole in it', () => {
    expect(parseConversationPage({ items: [summary, { ...summary, id: 'x' }], next: null })).toBeNull();
    expect(parseConversationDetail({ conversation: summary, messages: [message, { ...message, text: '' }], next: null })).toBeNull();
    expect(parseConversationPage({ items: 'x', next: null })).toBeNull();
    expect(parseConversationPage({ items: [], next: 5 })).toBeNull();
    expect(parseConversationPage({ items: Array.from({ length: 101 }, () => summary), next: null })).toBeNull();
    expect(parseConversationDetail({ conversation: summary, messages: [], next: '' })).toBeNull();
  });

  it('turn a malformed server reply into an error of ours, never into data on the screen', async () => {
    const { api, server } = connect();
    server.consent = true;
    server.fault(() => true, { status: 200, body: { items: [{ id: 'x' }], next: null } });
    const error = await api.listConversations().catch((e: unknown) => e as CloudApiError);
    expect(error).toBeInstanceOf(CloudApiError);
    expect((error as CloudApiError).code).toBe('invalid_response');
    server.fault(() => true, { status: 201, body: 'not even json shaped' });
    await expect(api.createConversation('x')).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('the session and the cancellation', () => {
  it('does not deliver the answer to a request of a session that has ended', async () => {
    const { session, logout } = boundary();
    const { api, server } = connect(session);
    server.consent = true;
    let release!: () => void;
    server.gate = new Promise<void>(resolve => { release = resolve; });
    const pending = api.listConversations();
    await vi.waitFor(() => expect(server.calls.length).toBe(1));
    logout();
    release();
    await expect(pending).rejects.toBeInstanceOf(StaleCloudSessionError);
  });

  it('a late 401 of the old session does not sign the new one out', async () => {
    const { session, logout, unauthorized } = boundary();
    const { api, server } = connect(session);
    let release!: () => void;
    server.gate = new Promise<void>(resolve => { release = resolve; });
    server.fault(() => true, { status: 401, error: 'unauthorized' });
    const pending = api.appendMessage('00000000-0000-4000-8000-0000000000aa', line);
    await vi.waitFor(() => expect(server.calls.length).toBe(1));
    logout();
    release();
    await expect(pending).rejects.toBeInstanceOf(StaleCloudSessionError);
    expect(unauthorized).not.toHaveBeenCalled();
  });

  it('passes the AbortSignal to the request, and a cancelled request is not reported as a network failure', async () => {
    const { api, server } = connect();
    server.consent = true;
    const controller = new AbortController();
    let release!: () => void;
    server.gate = new Promise<void>(resolve => { release = resolve; });
    const pending = api.listConversations(20, undefined, controller.signal);
    await vi.waitFor(() => expect(server.calls.length).toBe(1));
    expect(server.calls[0].init.signal).toBe(controller.signal);
    controller.abort();
    release();
    const error = await pending.catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(CloudApiError);
    expect((error as Error).name).toBe('AbortError');
  });

  it('reports an unreachable server with our own sentence and status 0', async () => {
    const { api, server } = connect();
    server.consent = true;
    server.fault(() => true, 'drop-before');
    await expect(api.listConversations()).rejects.toMatchObject({ status: 0, message: 'API non raggiungibile. Riprova.' });
  });
});

describe('the consent id used to revoke', () => {
  it('is the one of the grant listed by the server', async () => {
    const { api, server } = connect();
    await api.grantConversations();
    const grants = await api.listConsents();
    expect(activeConversationsGrant(grants)?.id).toBe(CONSENT_ID);
    server.seed('x', [{ from: 'user', text: 'a' }]);
    await api.revokeConsent(CONSENT_ID);
    expect(server.consent).toBe(false);
    expect(server.mine()).toEqual([]);
  });
});

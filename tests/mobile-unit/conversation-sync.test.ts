import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryApi, type CloudSessionBoundary } from '../../src/mobile/src/services/memoryApi';
import { ConversationSync, type SyncState } from '../../src/mobile/src/services/conversationSync';
import { ConversationRecorder, persistable } from '../../src/mobile/src/services/conversationRecorder';
import { bootConversations } from '../../src/mobile/src/services/conversationBoot';
import { ConversationStore, type Line, type RoomTarget } from '../../src/mobile/src/services/conversation';
import type { NewMessageDto } from '../../src/mobile/src/services/conversations';
import { fakeConversationsServer, isAppend, isCreate, LIMITS, type Call } from './conversations-server';

const cfg = { issuer: 'http://localhost:8081/realms/tao', clientId: 'tao-web', apiBaseUrl: 'http://localhost:8080' };
afterEach(() => vi.unstubAllGlobals());

const user = (text: string): NewMessageDto => ({ role: 'user', provenance: 'user', text });
const tao = (text: string): NewMessageDto => ({ role: 'assistant', provenance: 'script', text });
const said = (lines: { role: string; text: string }[]) => lines.map(m => m.text);

function setup(options: { consent?: boolean; session?: CloudSessionBoundary; alive?: () => boolean; on?: boolean } = {}) {
  const fake = fakeConversationsServer();
  vi.stubGlobal('fetch', fake.fetcher);
  fake.server.consent = options.consent ?? true;
  const api = new MemoryApi(cfg, async () => 'synthetic-access-token', options.session);
  const states: SyncState[] = [];
  const sleeps: number[] = [];
  const sync = new ConversationSync(api, {
    alive: options.alive, onState: state => states.push(state), sleep: async ms => { sleeps.push(ms); }
  });
  if (options.on !== false) sync.enable();
  return { ...fake, api, sync, states, sleeps };
}

describe('saving the lines', () => {
  it('does nothing until it is switched on: without the consent no line leaves the page and no request is made', async () => {
    const fake = fakeConversationsServer();
    vi.stubGlobal('fetch', fake.fetcher);
    const api = new MemoryApi(cfg, async () => 'synthetic-access-token');
    const sync = new ConversationSync(api, { sleep: async () => undefined });
    expect(sync.state).toMatchObject({ status: 'off', reason: null, conversationId: null, pending: 0 });
    sync.enqueue(user('Ciao'));
    sync.enqueue(tao('Ciao a te'));
    await sync.settle();
    expect(fake.server.calls).toEqual([]);
    expect(sync.persisted()).toBe(false);
  });

  it('creates the conversation at the first line of the user, titled with their words, then saves what Tao said before it, in order', async () => {
    const { sync, server } = setup();
    sync.enqueue(tao('Quale account vuoi collegare?'));
    await sync.settle();
    // Tao alone does not open a conversation: there is nothing of the person to keep yet.
    expect(server.conversationCalls()).toEqual([]);
    sync.enqueue(user('  Il mio account\n di lavoro '));
    await sync.settle();
    const created = server.calls.filter(isCreate);
    expect(created).toHaveLength(1);
    expect(created[0].body).toEqual({ title: 'Il mio account di lavoro' });
    const [conversation] = server.mine();
    expect(conversation.messages.map(m => [m.role, m.provenance, m.text])).toEqual([
      ['assistant', 'script', 'Quale account vuoi collegare?'], ['user', 'user', 'Il mio account\n di lavoro']
    ]);
    expect(sync.state).toMatchObject({ status: 'on', conversationId: conversation.id, pending: 0, skipped: 0 });
    expect(sync.persisted()).toBe(true);
  });

  it('writes the lines in the order they were said, one request at a time, and creates the conversation only once', async () => {
    const { sync, server } = setup();
    const lines = ['uno', 'due', 'tre', 'quattro', 'cinque', 'sei'];
    lines.forEach((text, i) => sync.enqueue(i % 2 === 0 ? user(text) : tao(text)));
    await sync.settle();
    expect(server.calls.filter(isCreate)).toHaveLength(1);
    expect(said(server.mine()[0].messages)).toEqual(lines);
    expect(server.mine()[0].messages.map(m => m.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(server.maxInFlight).toBe(1);
    // Lines said while an earlier one is still on its way join the queue, not a second conversation.
    sync.enqueue(user('sette'));
    sync.enqueue(tao('otto'));
    await sync.settle();
    expect(server.mine()).toHaveLength(1);
    expect(said(server.mine()[0].messages).slice(-2)).toEqual(['sette', 'otto']);
  });

  it('keeps the agent of a line and the provenance of the words, and sends nothing else', async () => {
    const { sync, server } = setup();
    sync.enqueue(user('Idee?'));
    sync.enqueue({ role: 'assistant', provenance: 'agent', agentId: 'brainstormer', text: 'Blocca 25 minuti.' });
    sync.enqueue({ role: 'assistant', provenance: 'ai', text: 'Il piano del giorno.' });
    await sync.settle();
    expect(server.appendCalls().map(c => c.body)).toEqual([
      { role: 'user', provenance: 'user', text: 'Idee?' },
      { role: 'assistant', provenance: 'agent', agentId: 'brainstormer', text: 'Blocca 25 minuti.' },
      { role: 'assistant', provenance: 'ai', text: 'Il piano del giorno.' }
    ]);
    expect(JSON.stringify(server.calls)).not.toMatch(/tenant|subject|owner/i);
  });

  it('cuts the title at 80 units without splitting a character, and falls back to no title when the server refuses it', async () => {
    const { sync, server } = setup();
    server.fault(isCreate, { status: 400, error: 'invalid_title' });
    sync.enqueue(user('😀'.repeat(60) + ' fine'));
    await sync.settle();
    const [first, second] = server.calls.filter(isCreate);
    expect((first.body!.title as string).length).toBeLessThanOrEqual(LIMITS.title);
    expect(first.body!.title as string).toMatch(/…$/);
    expect(first.body!.title as string).not.toMatch(/[\uD800-\uDBFF]…$/);
    expect(second.body).toEqual({});
    expect(server.mine()[0].title).toBe('Conversazione');
    expect(server.mine()[0].messages).toHaveLength(1);
    expect(sync.state.status).toBe('on');
  });
});

describe('the text of a line', () => {
  it('strips control characters but keeps a newline and a tab, and ignores a line with nothing in it', async () => {
    const { sync, server } = setup();
    sync.enqueue(user('a\u0007b\r\nc\td'));
    sync.enqueue(user('   '));
    await sync.settle();
    expect(said(server.mine()[0].messages)).toEqual(['ab\nc\td']);
    expect(sync.state.skipped).toBe(0);
  });

  it('never cuts a line that is too long: it is not saved, and the state says so', async () => {
    const { sync, server, states } = setup();
    sync.enqueue(user('a'.repeat(LIMITS.text + 1)));
    sync.enqueue(user('ok'));
    await sync.settle();
    expect(said(server.mine()[0].messages)).toEqual(['ok']);
    expect(sync.state.skipped).toBe(1);
    expect(states.some(s => s.skipped === 1)).toBe(true);
    // The longest allowed line is saved whole.
    sync.enqueue(user('b'.repeat(LIMITS.text)));
    await sync.settle();
    expect(server.mine()[0].messages.at(-1)!.text).toHaveLength(LIMITS.text);
  });
});

describe('when the network lets it down', () => {
  it('tries again a limited number of times with growing pauses and does not lose or repeat the line', async () => {
    const { sync, server, sleeps } = setup();
    sync.enqueue(user('primo'));
    await sync.settle();
    server.fault(isAppend, 'drop-before', 2);
    sync.enqueue(user('secondo'));
    sync.enqueue(user('terzo'));
    await sync.settle();
    expect(said(server.mine()[0].messages)).toEqual(['primo', 'secondo', 'terzo']);
    expect(sleeps).toEqual([500, 2000]);
    expect(server.appendCalls().map(c => c.body!.text)).toEqual(['primo', 'secondo', 'secondo', 'secondo', 'terzo']);
    expect(sync.state).toMatchObject({ status: 'on', pending: 0 });
  });

  it('a request the server did, whose answer was lost, is found again and not written a second time', async () => {
    const { sync, server, sleeps } = setup();
    sync.enqueue(user('A'));
    await sync.settle();
    server.fault(c => isAppend(c) && c.body?.text === 'B', 'drop-after', 1);
    sync.enqueue(user('B'));
    sync.enqueue(user('C'));
    await sync.settle();
    expect(said(server.mine()[0].messages)).toEqual(['A', 'B', 'C']);
    expect(server.appendCalls().filter(c => c.body!.text === 'B')).toHaveLength(1);
    expect(sleeps).toEqual([500]);
    expect(server.mine()[0].messages.map(m => m.seq)).toEqual([1, 2, 3]);
  });

  it('a line already in the conversation with the same words is not mistaken for the lost one', async () => {
    const { sync, server } = setup();
    sync.enqueue(user('ok'));
    await sync.settle();
    // The user says "ok" again; the server never gets it.
    server.fault(isAppend, 'drop-before', 1);
    sync.enqueue(user('ok'));
    await sync.settle();
    expect(said(server.mine()[0].messages)).toEqual(['ok', 'ok']);
  });

  it('a conversation created whose answer was lost is adopted, not left empty behind a second one', async () => {
    const { sync, server } = setup();
    server.fault(isCreate, 'drop-after', 1);
    sync.enqueue(user('Buongiorno'));
    await sync.settle();
    expect(server.mine()).toHaveLength(1);
    expect(said(server.mine()[0].messages)).toEqual(['Buongiorno']);
    expect(server.calls.filter(isCreate)).toHaveLength(1);
  });

  it('after the last try it stops, says it could not save, keeps the lines, and saves them in order when asked again', async () => {
    const { sync, server, states, sleeps } = setup();
    sync.enqueue(user('uno'));
    await sync.settle();
    server.fault(isAppend, 'drop-before', 99);
    sync.enqueue(user('due'));
    await sync.settle();
    expect(sleeps).toEqual([500, 2000, 6000]);
    expect(server.appendCalls().filter(c => c.body!.text === 'due')).toHaveLength(4);
    expect(sync.state).toMatchObject({ status: 'failed', reason: 'unreachable', pending: 1 });
    expect(states.at(-1)!.status).toBe('failed');
    // The chat goes on in memory: the next lines wait, no request is made on their own.
    const calls = server.calls.length;
    sync.enqueue(tao('risposta'));
    await sync.settle();
    expect(server.calls.length).toBe(calls);
    expect(sync.state.pending).toBe(2);
    // The network is back.
    server.faults.length = 0;
    sync.retry();
    await sync.settle();
    expect(said(server.mine()[0].messages)).toEqual(['uno', 'due', 'risposta']);
    expect(sync.state).toMatchObject({ status: 'on', reason: null, pending: 0 });
  });

  it('after a 5xx it looks before writing again, because the server may have done it', async () => {
    const { sync, server } = setup();
    sync.enqueue(user('A'));
    await sync.settle();
    server.fault(c => isAppend(c) && c.body?.text === 'B', { status: 503, error: 'unavailable' }, 1);
    server.fault(c => isAppend(c) && c.body?.text === 'B', 'drop-after', 1);
    sync.enqueue(user('B'));
    await sync.settle();
    expect(said(server.mine()[0].messages)).toEqual(['A', 'B']);
  });

  it('a 429 is not ambiguous: the server did nothing, so it simply tries again', async () => {
    const { sync, server } = setup();
    sync.enqueue(user('A'));
    await sync.settle();
    server.fault(isAppend, { status: 429, error: 'rate_limited' }, 1);
    const reads = server.calls.filter(c => c.method === 'GET').length;
    sync.enqueue(user('B'));
    await sync.settle();
    expect(said(server.mine()[0].messages)).toEqual(['A', 'B']);
    expect(server.calls.filter(c => c.method === 'GET').length).toBe(reads);
  });
});

describe('when the server says no', () => {
  it('a consent revoked elsewhere (403): back to memory, the queue is dropped, and nothing more is sent', async () => {
    const { sync, server, states } = setup();
    sync.enqueue(user('uno'));
    await sync.settle();
    server.consent = false;
    sync.enqueue(user('due'));
    sync.enqueue(tao('risposta'));
    await sync.settle();
    expect(sync.state).toMatchObject({ status: 'off', reason: 'consent', conversationId: null, pending: 0 });
    expect(states.at(-1)).toMatchObject({ status: 'off', reason: 'consent' });
    const calls = server.calls.length;
    sync.enqueue(user('tre'));
    await sync.settle();
    expect(server.calls.length).toBe(calls);
    expect(sync.persisted()).toBe(false);
  });

  it('a conversation that is gone (404) is replaced by a new one that goes on with the next lines', async () => {
    const { sync, server } = setup();
    sync.enqueue(user('uno'));
    await sync.settle();
    server.conversations = [];
    sync.enqueue(user('due'));
    sync.enqueue(tao('tre'));
    await sync.settle();
    expect(server.mine()).toHaveLength(1);
    expect(said(server.mine()[0].messages)).toEqual(['due', 'tre']);
    expect(server.mine()[0].title).toBe('due');
    expect(sync.state.status).toBe('on');
  });

  it('a full conversation (409) goes on in a new one, with the line that did not fit', async () => {
    const { sync, server } = setup();
    const full = server.seed('Piena', Array.from({ length: LIMITS.lines }, (_, i) => ({ from: 'user' as const, text: 'riga ' + i })));
    const restored = await sync.resumeLatest();
    expect(restored.kind).toBe('restored');
    sync.enqueue(user('la cinquecentunesima'));
    await sync.settle();
    expect(server.mine()).toHaveLength(2);
    expect(server.linesOf(full.id)).toHaveLength(LIMITS.lines);
    const fresh = server.mine().find(c => c.id !== full.id)!;
    expect(said(fresh.messages)).toEqual(['la cinquecentunesima']);
    expect(sync.state).toMatchObject({ status: 'on', conversationId: fresh.id });
  });

  it('too many conversations (409): stops with the reason, keeps the line, and goes on once there is room', async () => {
    const { sync, server } = setup();
    for (let i = 0; i < LIMITS.conversations; i++) server.seed('c' + i, [{ from: 'user', text: 'x' }]);
    sync.enqueue(user('una in più'));
    await sync.settle();
    expect(sync.state).toMatchObject({ status: 'failed', reason: 'limit', pending: 1 });
    server.conversations.pop();
    sync.retry();
    await sync.settle();
    expect(sync.state.status).toBe('on');
    expect(server.mine().some(c => said(c.messages).includes('una in più'))).toBe(true);
  });

  it('any other refusal is permanent: it says so and does not insist', async () => {
    const { sync, server, sleeps } = setup();
    server.fault(() => true, { status: 400, error: 'something_new' }, 1);
    sync.enqueue(user('uno'));
    await sync.settle();
    expect(sync.state).toMatchObject({ status: 'failed', reason: 'server', pending: 1 });
    expect(sleeps).toEqual([]);
    expect(server.calls.filter(isCreate)).toHaveLength(1);
  });
});

describe('reopening', () => {
  it('takes up the last conversation, reading every page with the cursor, and goes on writing in it', async () => {
    const { sync, server } = setup();
    server.seed('Vecchia', [{ from: 'user', text: 'vecchia' }]);
    const last = server.seed('Ultima', Array.from({ length: 250 }, (_, i) => ({ from: i % 2 === 0 ? 'user' as const : 'tao' as const, text: 'riga ' + (i + 1) })));
    const result = await sync.resumeLatest();
    expect(result.kind).toBe('restored');
    if (result.kind !== 'restored') return;
    expect(result.conversation.id).toBe(last.id);
    expect(said(result.lines)).toEqual(Array.from({ length: 250 }, (_, i) => 'riga ' + (i + 1)));
    expect(result.older).toBe(false);
    const reads = server.calls.filter(c => c.method === 'GET' && c.path === `/api/v1/conversations/${last.id}`);
    expect(reads).toHaveLength(3);
    expect(reads.map(c => c.url.searchParams.get('before') !== null)).toEqual([false, true, true]);
    expect(reads.every(c => c.url.searchParams.get('limit') === '100')).toBe(true);
    expect(sync.state.conversationId).toBe(last.id);

    sync.enqueue(user('continuo'));
    await sync.settle();
    expect(server.calls.filter(isCreate)).toEqual([]);
    expect(server.linesOf(last.id).at(-1)).toMatchObject({ text: 'continuo', seq: 251 });
  });

  it('with nothing saved it opens nothing: the conversation is created at the first line, not before', async () => {
    const { sync, server } = setup();
    expect(await sync.resumeLatest()).toEqual({ kind: 'none' });
    expect(server.calls.filter(isCreate)).toEqual([]);
    expect(sync.state.conversationId).toBeNull();
  });

  it('opens the one chosen from the history, and says so when it is gone', async () => {
    const { sync, server } = setup();
    const one = server.seed('Scelta', [{ from: 'user', text: 'a' }, { from: 'tao', text: 'b' }]);
    server.seed('Più recente', [{ from: 'user', text: 'c' }]);
    const opened = await sync.open(one.id);
    expect(opened).toMatchObject({ kind: 'restored', conversation: { id: one.id, title: 'Scelta' } });
    expect(sync.state.conversationId).toBe(one.id);
    server.conversations = [];
    expect(await sync.open(one.id)).toEqual({ kind: 'none' });
  });

  it('reads at most six pages: with more, the oldest lines are left on the server and it says so', async () => {
    const { sync, server } = setup();
    server.seed('Enorme', Array.from({ length: 700 }, (_, i) => ({ from: 'user' as const, text: 'r' + i })));
    const result = await sync.resumeLatest();
    expect(result.kind).toBe('restored');
    if (result.kind !== 'restored') return;
    expect(result.lines).toHaveLength(600);
    expect(result.older).toBe(true);
    expect(result.lines.at(-1)!.text).toBe('r699');
  });

  it('a failure while reading does not stop the chat: it starts from scratch and says it could not load', async () => {
    const { sync, server } = setup();
    server.seed('Ultima', [{ from: 'user', text: 'x' }]);
    server.fault(c => c.method === 'GET' && c.path === '/api/v1/conversations', 'drop-before', 9);
    expect(await sync.resumeLatest()).toEqual({ kind: 'failed' });
    expect(sync.state.status).toBe('on');
  });

  it('invalid_page while reading (a cursor the server refuses) is one failure to load: no pause, no second try, and saving goes on', async () => {
    const { sync, server, sleeps } = setup();
    server.seed('Enorme', Array.from({ length: 250 }, (_, i) => ({ from: 'user' as const, text: 'r' + i })));
    server.fault(c => c.url.searchParams.has('before'), { status: 400, error: 'invalid_page' }, 9);
    expect(await sync.resumeLatest()).toEqual({ kind: 'failed' });
    expect(server.calls.filter(c => c.url.searchParams.has('before'))).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(sync.state).toMatchObject({ status: 'on', reason: null });
  });

  it('a 403 while reading means the consent is gone: back to memory', async () => {
    const { sync, server } = setup();
    server.consent = false;
    expect(await sync.resumeLatest()).toEqual({ kind: 'off' });
    expect(sync.state).toMatchObject({ status: 'off', reason: 'consent' });
  });
});

describe('the session and the cancellation', () => {
  it('a session that ended while a line was on its way sends nothing more and tells nobody', async () => {
    let alive = true;
    const { sync, server, states } = setup({ alive: () => alive });
    let release!: () => void;
    server.gate = new Promise<void>(resolve => { release = resolve; });
    sync.enqueue(user('uno'));
    sync.enqueue(user('due'));
    await vi.waitFor(() => expect(server.calls.length).toBe(1));
    const seen = states.length;
    alive = false;
    release();
    await sync.settle();
    expect(server.calls.length).toBe(1);
    expect(states.length).toBe(seen);
    // Even a line said now, by the code of the old session, goes nowhere.
    sync.enqueue(user('tardi'));
    await sync.settle();
    expect(server.calls.length).toBe(1);
  });

  it('dispose() cancels the request in flight and drops the queue', async () => {
    const { sync, server, states } = setup();
    let release!: () => void;
    server.gate = new Promise<void>(resolve => { release = resolve; });
    sync.enqueue(user('uno'));
    sync.enqueue(user('due'));
    await vi.waitFor(() => expect(server.calls.length).toBe(1));
    const signal = server.calls[0].init.signal!;
    expect(signal.aborted).toBe(false);
    const seen = states.length;
    sync.dispose();
    expect(signal.aborted).toBe(true);
    release();
    await sync.settle();
    expect(server.calls.length).toBe(1);
    expect(states.length).toBe(seen);
    expect(sync.state.pending).toBe(0);
  });

  it('a logout or another user (the cloud session) ends it quietly: no failure is announced and nothing is retried', async () => {
    let epoch = 1;
    const unauthorized = vi.fn();
    const { sync, server, states, sleeps } = setup({ session: { currentEpoch: () => epoch, unauthorized } });
    let release!: () => void;
    server.gate = new Promise<void>(resolve => { release = resolve; });
    sync.enqueue(user('uno'));
    await vi.waitFor(() => expect(server.calls.length).toBe(1));
    epoch++;
    release();
    await sync.settle();
    expect(server.calls.length).toBe(1);
    expect(sleeps).toEqual([]);
    expect(states.every(s => s.status !== 'failed')).toBe(true);
    expect(unauthorized).not.toHaveBeenCalled();
    // The session of the next user must never receive the lines of this one: the engine is over for good.
    sync.enqueue(user('dopo'));
    await sync.settle();
    expect(server.calls.length).toBe(1);
    expect(server.mine().flatMap(c => c.messages)).toEqual([]);
  });

  it('a 401 means the sign-in is gone: the api signs out, the engine ends without insisting or announcing a failure', async () => {
    let epoch = 1;
    const unauthorized = vi.fn(() => { epoch++; });
    const { sync, server, states, sleeps } = setup({ session: { currentEpoch: () => epoch, unauthorized } });
    server.fault(() => true, { status: 401, error: 'unauthorized' }, 1);
    sync.enqueue(user('uno'));
    await sync.settle();
    expect(unauthorized).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
    expect(server.calls.length).toBe(1);
    expect(states.every(s => s.status !== 'failed')).toBe(true);
    sync.enqueue(user('due'));
    await sync.settle();
    expect(server.calls.length).toBe(1);
  });

  it('what the old session reads when it reopens is not delivered once the session has ended', async () => {
    let alive = true;
    const { sync, server } = setup({ alive: () => alive });
    server.seed('Ultima', [{ from: 'user', text: 'x' }]);
    let release!: () => void;
    server.gate = new Promise<void>(resolve => { release = resolve; });
    const pending = sync.resumeLatest();
    await vi.waitFor(() => expect(server.calls.length).toBe(1));
    alive = false;
    release();
    expect(await pending).toEqual({ kind: 'stopped' });
    expect(sync.state.conversationId).toBeNull();
  });
});

describe('what counts as a persisted conversation (the language change must not empty it)', () => {
  it('is true once a conversation exists or lines are waiting, false while nothing was said or the consent is off', async () => {
    const { sync, server } = setup();
    expect(sync.persisted()).toBe(false);
    sync.enqueue(tao('Benvenuto'));
    expect(sync.persisted()).toBe(true);
    sync.enqueue(user('Ciao'));
    await sync.settle();
    expect(sync.persisted()).toBe(true);
    server.consent = false;
    sync.enqueue(user('ancora'));
    await sync.settle();
    expect(sync.persisted()).toBe(false);
  });

  it('stays true after a failure, because the lines that were not saved are still waiting', async () => {
    const { sync, server } = setup();
    server.fault(isAppend, 'drop-before', 99);
    server.fault(isCreate, 'drop-before', 99);
    sync.enqueue(user('uno'));
    await sync.settle();
    expect(sync.state.status).toBe('failed');
    expect(sync.persisted()).toBe(true);
  });

  it('is true for a reopened conversation even before anything is said in it', async () => {
    const { sync, server } = setup();
    server.seed('Ultima', [{ from: 'user', text: 'x' }]);
    await sync.resumeLatest();
    expect(sync.persisted()).toBe(true);
  });
});

describe('which lines of the chat are saved: only text, never a widget and never what the app says at every opening', () => {
  const room: RoomTarget = {
    key: 'microsoft:00000000-0000-4000-8000-000000000001:task:L|renew', title: 'Rinnovare il dominio SEGRETO',
    titles: { 'microsoft:00000000-0000-4000-8000-000000000001:task:L|renew': 'Rinnovare il dominio SEGRETO' }
  };
  const line = (text: string, over: Partial<Omit<Line, 'id'>> = {}): Omit<Line, 'id'> =>
    ({ from: 'tao', text, start: 0, ms: 0, provenance: 'script', ...over });

  it('maps a line to the words and who said them, and a widget to nothing', () => {
    expect(persistable({ id: 1, ...line('Ciao') })).toEqual({ role: 'assistant', provenance: 'script', text: 'Ciao' });
    expect(persistable({ id: 2, ...line('Ciao', { from: 'user' }) })).toEqual({ role: 'user', provenance: 'user', text: 'Ciao' });
    expect(persistable({ id: 3, ...line('Idea', { provenance: 'agent', agentId: 'brainstormer' }) }))
      .toEqual({ role: 'assistant', provenance: 'agent', agentId: 'brainstormer', text: 'Idea' });
    expect(persistable({ id: 4, ...line('Piano', { provenance: 'ai' }) })).toEqual({ role: 'assistant', provenance: 'ai', text: 'Piano' });
    expect(persistable({ id: 5, from: 'tao', widget: 'today', provenance: 'script' })).toBeNull();
    expect(persistable({ id: 6, from: 'tao', widget: 'briefing', provenance: 'ai' })).toBeNull();
    expect(persistable({ id: 7, from: 'tao', widget: 'room', room, provenance: 'agent' })).toBeNull();
    expect(persistable({ id: 8, ...line('Buongiorno', { hero: true, ephemeral: true }) })).toBeNull();
    expect(persistable({ id: 9, ...line('vecchia', { restored: true }) })).toBeNull();
  });

  it('records a whole chat: the user lines and the answers go to the server, the widgets, the greeting and the restored lines do not', async () => {
    const { sync, server } = setup();
    const store = new ConversationStore();
    const mine = store.session();
    const recorder = new ConversationRecorder(store, sync);
    // What the chat does when it opens: restored lines, then the greeting and the spunti, which are said again at every opening.
    mine.restore([line('riga vecchia', { start: 0, ms: 0 }), line('risposta vecchia', { start: 0, ms: 0 })]);
    mine.line(line('Buongiorno Ale', { hero: true, ephemeral: true }));
    mine.line(line('Ieri hai chiuso 3 carte.', { ephemeral: true }));
    // What the person does.
    mine.line(line('oggi', { from: 'user' }));
    mine.line(line('Ecco la giornata.'));
    mine.widget({ from: 'tao', widget: 'today', provenance: 'script' });
    mine.line(line('brainstorming', { from: 'user' }));
    mine.widget({ from: 'tao', widget: 'room', room, provenance: 'agent' });
    mine.widget({ from: 'tao', widget: 'briefing', provenance: 'ai' });
    mine.widget({ from: 'tao', widget: 'today', provenance: 'script' });
    await sync.settle();
    expect(server.appendCalls().map(c => c.body!.text)).toEqual(['oggi', 'Ecco la giornata.', 'brainstorming']);
    expect(JSON.stringify(server.calls)).not.toMatch(/SEGRETO|microsoft:|renew|today|briefing/);
    recorder.stop();
  });

  it('can start at a line: what the user said while the chat was opening is saved once the consent is known, in order, and what came before is not', async () => {
    const { sync, server } = setup();
    const store = new ConversationStore();
    const session = store.session();
    session.line(line('prima di tutto', { from: 'user' }));
    const from = store.getSnapshot().nextId;
    // The chat opens: the person types before the answer of the server comes, and Tao answers.
    session.line(line('mentre apre', { from: 'user' }));
    session.line(line('ecco'));
    session.widget({ from: 'tao', widget: 'today', provenance: 'script' });
    session.line(line('Buongiorno', { hero: true, ephemeral: true }));
    const recorder = new ConversationRecorder(store, sync, { from });
    session.line(line('dopo', { from: 'user' }));
    await sync.settle();
    expect(server.appendCalls().map(c => c.body!.text)).toEqual(['mentre apre', 'ecco', 'dopo']);
    recorder.stop();
  });

  it('stops with the session: a line of a chat that was emptied (logout, another user) is never saved', async () => {
    const { sync, server } = setup();
    const store = new ConversationStore();
    const userA = store.session();
    const recorder = new ConversationRecorder(store, sync);
    userA.line(line('di A', { from: 'user' }));
    await sync.settle();
    store.reset();
    const userB = store.session();
    userB.line(line('di B', { from: 'user' }));
    await sync.settle();
    expect(said(server.mine()[0].messages)).toEqual(['di A']);
    recorder.stop();
  });
});

describe('opening the chat', () => {
  it('without the consent it only asks which consents there are: no request to /conversations at all, and it offers the invite', async () => {
    const { sync, server, api } = setup({ consent: false, on: false });
    const result = await bootConversations({ api, sync, alive: () => true });
    expect(result).toEqual({ kind: 'off', offer: true });
    expect(server.conversationCalls()).toEqual([]);
    expect(server.calls.map(c => c.path)).toEqual(['/api/v1/consents']);
    expect(sync.state.status).toBe('off');
  });

  it('with the consent it switches the saving on and takes up the last conversation', async () => {
    const { sync, server, api } = setup({ on: false });
    server.seed('Ieri', [{ from: 'user', text: 'a' }, { from: 'tao', text: 'b' }]);
    const result = await bootConversations({ api, sync, alive: () => true });
    expect(result).toMatchObject({ kind: 'on', failed: false });
    if (result.kind !== 'on') return;
    expect(said(result.restored!.lines)).toEqual(['a', 'b']);
    expect(sync.state.status).toBe('on');
  });

  it('with the consent and nothing saved yet it is on, with nothing to restore', async () => {
    const { sync, api } = setup({ on: false });
    expect(await bootConversations({ api, sync, alive: () => true })).toEqual({ kind: 'on', restored: null, failed: false });
  });

  it('an expired consent is not a consent: no invite is hidden, no request is made', async () => {
    const { sync, server, api } = setup({ on: false });
    server.consent = false;
    expect(await bootConversations({ api, sync, alive: () => true })).toEqual({ kind: 'off', offer: true });
    expect(server.conversationCalls()).toEqual([]);
  });

  it('if the consents cannot be read it does not guess: no saving, no invite', async () => {
    const { sync, server, api } = setup({ on: false });
    server.fault(c => c.path === '/api/v1/consents', 'drop-before', 1);
    expect(await bootConversations({ api, sync, alive: () => true })).toEqual({ kind: 'unknown' });
    expect(sync.state.status).toBe('off');
    expect(server.conversationCalls()).toEqual([]);
  });

  it('if the last conversation cannot be read, saving is on anyway, from scratch, and it says it could not load', async () => {
    const { sync, server, api } = setup({ on: false });
    server.seed('Ieri', [{ from: 'user', text: 'a' }]);
    server.fault((c: Call) => c.method === 'GET' && c.path === '/api/v1/conversations', 'drop-before', 9);
    expect(await bootConversations({ api, sync, alive: () => true })).toEqual({ kind: 'on', restored: null, failed: true });
    expect(sync.state.status).toBe('on');
  });

  it('a consent revoked between the two requests turns the saving off and says so', async () => {
    const { sync, server, api } = setup({ on: false });
    server.fault(c => c.method === 'GET' && c.path === '/api/v1/conversations', { status: 403, error: 'conversations_consent_required' }, 1);
    expect(await bootConversations({ api, sync, alive: () => true })).toEqual({ kind: 'off', offer: false, revoked: true });
    expect(sync.state).toMatchObject({ status: 'off', reason: 'consent' });
  });

  it('a new conversation asked for (plan "fresh"): saving is on, nothing old is read, and the first line opens a conversation of its own', async () => {
    const { sync, server, api } = setup({ on: false });
    const old = server.seed('Ieri', [{ from: 'user', text: 'a' }]);
    expect(await bootConversations({ api, sync, alive: () => true, plan: 'fresh' })).toEqual({ kind: 'on', restored: null, failed: false });
    expect(server.calls.map(c => c.path)).toEqual(['/api/v1/consents']);
    sync.enqueue(user('nuova'));
    await sync.settle();
    expect(server.mine()).toHaveLength(2);
    expect(server.linesOf(old.id)).toHaveLength(1);
    expect(said(server.mine().find(c => c.id !== old.id)!.messages)).toEqual(['nuova']);
  });

  it('a conversation chosen from the history (plan { open }) is read and the next lines go to it', async () => {
    const { sync, server, api } = setup({ on: false });
    const chosen = server.seed('Scelta', [{ from: 'user', text: 'q' }, { from: 'tao', text: 'r' }]);
    server.seed('Più recente', [{ from: 'user', text: 'z' }]);
    const result = await bootConversations({ api, sync, alive: () => true, plan: { open: chosen.id } });
    expect(result).toMatchObject({ kind: 'on', failed: false });
    if (result.kind !== 'on') return;
    expect(result.restored?.conversation.title).toBe('Scelta');
    expect(said(result.restored!.lines)).toEqual(['q', 'r']);
    sync.enqueue(user('seguito'));
    await sync.settle();
    expect(said(server.linesOf(chosen.id))).toEqual(['q', 'r', 'seguito']);
  });

  it('a conversation chosen that is no longer there (deleted elsewhere) starts a clean chat and says it was lost, not that the last failed', async () => {
    const { sync, server, api } = setup({ on: false });
    const result = await bootConversations({ api, sync, alive: () => true, plan: { open: '00000000-0000-4000-8000-0000000000aa' } });
    expect(result).toEqual({ kind: 'on', restored: null, failed: false, lost: true });
    expect(sync.state).toMatchObject({ status: 'on', conversationId: null });
    expect(server.calls.filter(c => c.path.startsWith('/api/v1/conversations/') && c.method === 'GET')).toHaveLength(1);
  });

  it('a conversation chosen that cannot be read starts a clean chat and says it failed', async () => {
    const { sync, server, api } = setup({ on: false });
    const chosen = server.seed('Scelta', [{ from: 'user', text: 'q' }]);
    server.fault(c => c.method === 'GET' && c.path === '/api/v1/conversations/' + chosen.id, 'drop-before', 9);
    expect(await bootConversations({ api, sync, alive: () => true, plan: { open: chosen.id } })).toEqual({ kind: 'on', restored: null, failed: true });
    expect(sync.state.status).toBe('on');
  });

  it('the answer of a session that ended is thrown away', async () => {
    const { sync, server, api } = setup({ on: false });
    let alive = true;
    let release!: () => void;
    server.gate = new Promise<void>(resolve => { release = resolve; });
    const pending = bootConversations({ api, sync, alive: () => alive });
    await vi.waitFor(() => expect(server.calls.length).toBe(1));
    alive = false;
    release();
    expect(await pending).toEqual({ kind: 'stopped' });
    expect(sync.state.status).toBe('off');
  });
});

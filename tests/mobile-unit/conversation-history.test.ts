import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryApi, type CloudSessionBoundary } from '../../src/mobile/src/services/memoryApi';
import { ConversationHistory, type HistoryState } from '../../src/mobile/src/services/conversationHistory';
import { fakeConversationsServer } from './conversations-server';

const cfg = { issuer: 'http://localhost:8081/realms/tao', clientId: 'tao-web', apiBaseUrl: 'http://localhost:8080' };
afterEach(() => vi.unstubAllGlobals());

function setup(options: { consent?: boolean; session?: CloudSessionBoundary } = {}) {
  const fake = fakeConversationsServer();
  vi.stubGlobal('fetch', fake.fetcher);
  fake.server.consent = options.consent ?? true;
  const api = new MemoryApi(cfg, async () => 'synthetic-access-token', options.session);
  const history = new ConversationHistory(api);
  const seen: HistoryState[] = [];
  history.subscribe(() => seen.push(history.getSnapshot()));
  return { ...fake, api, history, seen };
}

const ready = (history: ConversationHistory) => {
  const state = history.getSnapshot();
  if (state.phase !== 'ready') throw new Error('not ready: ' + state.phase);
  return state;
};
const titles = (history: ConversationHistory) => ready(history).items.map(item => item.title);
const seed = (server: ReturnType<typeof setup>['server'], count: number) => {
  for (let i = 1; i <= count; i++) server.seed(`Conversazione ${i}`, [{ from: 'user', text: `riga ${i}` }, { from: 'tao', text: 'ok' }]);
};
const hold = (server: ReturnType<typeof setup>['server']) => {
  let release!: () => void;
  server.gate = new Promise<void>(resolve => { release = resolve; });
  return release;
};

describe('the list', () => {
  it('starts loading, then lists the saved conversations, the most recent first, with how many lines each has', async () => {
    const { history, server } = setup();
    seed(server, 3);
    expect(history.getSnapshot()).toEqual({ phase: 'loading' });
    await history.load();
    expect(titles(history)).toEqual(['Conversazione 3', 'Conversazione 2', 'Conversazione 1']);
    expect(ready(history).items.every(item => item.messageCount === 2)).toBe(true);
    expect(ready(history)).toMatchObject({ next: null, busy: false, notice: null });
  });

  it('is empty without being an error when nothing was saved yet', async () => {
    const { history } = setup();
    await history.load();
    expect(ready(history)).toMatchObject({ items: [], next: null });
  });

  it('asks for the consent first: without it the list says it is off and no request touches /conversations', async () => {
    const { history, server } = setup({ consent: false });
    await history.load();
    expect(history.getSnapshot()).toEqual({ phase: 'off' });
    expect(server.conversationCalls()).toEqual([]);
    expect(server.calls.map(c => c.path)).toEqual(['/api/v1/consents']);
  });

  it('turns off, quietly, when the server says the consent is gone (revoked from another device)', async () => {
    const { history, server } = setup();
    server.fault(c => c.path === '/api/v1/conversations', { status: 403, error: 'conversations_consent_required' });
    await history.load();
    expect(history.getSnapshot()).toEqual({ phase: 'off' });
  });

  it('a failure to load is shown, with a sentence that carries nothing from the server, and loading again recovers', async () => {
    const { history, server } = setup();
    seed(server, 1);
    server.fault(c => c.path === '/api/v1/conversations', { status: 500, error: 'boom: secret provider detail' });
    await history.load();
    const failed = history.getSnapshot();
    expect(failed.phase).toBe('failed');
    expect(JSON.stringify(failed)).not.toContain('secret');
    await history.load();
    expect(titles(history)).toEqual(['Conversazione 1']);
  });

  it('a consent that cannot be read is a failure to load, not the same as having none', async () => {
    const { history, server } = setup();
    server.fault(c => c.path === '/api/v1/consents', 'drop-before');
    await history.load();
    expect(history.getSnapshot().phase).toBe('failed');
  });

  it('an answer that does not have the shape of the contract is a failure, never half a list', async () => {
    const { history, server } = setup();
    server.fault(c => c.path === '/api/v1/conversations', { status: 200, body: { items: [{ id: 'not-an-id' }], next: null } });
    await history.load();
    expect(history.getSnapshot().phase).toBe('failed');
  });
});

describe('more conversations', () => {
  it('follows the cursor and adds the older ones after the others, without repeating any', async () => {
    const { history, server } = setup();
    seed(server, 25);
    await history.load();
    expect(ready(history).items).toHaveLength(20);
    expect(ready(history).next).not.toBeNull();
    await history.loadMore();
    expect(ready(history).items).toHaveLength(25);
    expect(new Set(ready(history).items.map(i => i.id)).size).toBe(25);
    expect(titles(history)[24]).toBe('Conversazione 1');
    expect(ready(history).next).toBeNull();
    const before = server.calls.length;
    await history.loadMore();
    expect(server.calls.length).toBe(before);
  });

  it('does not show twice a conversation that moved to the next page while the user was reading (a newer one arrived)', async () => {
    const { history, server } = setup();
    seed(server, 25);
    await history.load();
    server.seed('Appena arrivata', [{ from: 'user', text: 'nuova' }]);
    await history.loadMore();
    const ids = ready(history).items.map(i => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(25);
  });

  it('a failure while loading more keeps the list that is there and says so', async () => {
    const { history, server } = setup();
    seed(server, 25);
    await history.load();
    server.fault(c => c.path === '/api/v1/conversations', 'drop-before');
    await history.loadMore();
    expect(ready(history).items).toHaveLength(20);
    expect(ready(history).notice).toMatchObject({ kind: 'error' });
    expect(ready(history).busy).toBe(false);
    await history.loadMore();
    expect(ready(history).items).toHaveLength(25);
    expect(ready(history).notice).toBeNull();
  });
});

describe('invalid_page', () => {
  it('on the first page it is a failure to load, said in our words, and loading again asks once more by hand, not by itself', async () => {
    const { history, server } = setup();
    seed(server, 3);
    server.fault(c => c.path === '/api/v1/conversations', { status: 400, error: 'invalid_page' }, 1);
    await history.load();
    expect(history.getSnapshot().phase).toBe('failed');
    expect(server.calls.filter(c => c.path === '/api/v1/conversations')).toHaveLength(1);
    await history.load();
    expect(titles(history)).toHaveLength(3);
  });

  it('on a cursor the server refuses the paging ends, with a sentence and without a button that would fail again', async () => {
    const { history, server } = setup();
    seed(server, 25);
    await history.load();
    server.fault(c => c.url.searchParams.has('before'), { status: 400, error: 'invalid_page' }, 9);
    await history.loadMore();
    expect(ready(history).items).toHaveLength(20);
    expect(ready(history).next).toBeNull();
    expect(ready(history).notice).toEqual({ kind: 'error', message: 'Non è stato possibile caricare i dati richiesti. Riprova.' });
    const calls = server.calls.length;
    await history.loadMore();
    expect(server.calls.length).toBe(calls);
  });
});

describe('renaming', () => {
  it('does not reorder the list or move the date: `updatedAt` is the time of the last line, and a title is not a line', async () => {
    const { history, server } = setup();
    seed(server, 3);
    await history.load();
    const before = ready(history).items;
    const oldest = before[2];
    await history.rename(oldest.id, 'Ora si chiama così');
    const after = ready(history).items;
    expect(after.map(i => i.id)).toEqual(before.map(i => i.id));
    expect(after[2]).toEqual({ ...oldest, title: 'Ora si chiama così' });
    expect(after[2].updatedAt).toBe(oldest.updatedAt);
    // The server agrees: read again, it is still the oldest.
    await history.load();
    expect(ready(history).items.map(i => i.id)).toEqual(before.map(i => i.id));
  });

  it('sends the new title, shows the one the server kept, and says it was done', async () => {
    const { history, server } = setup();
    seed(server, 2);
    await history.load();
    const id = ready(history).items[1].id;
    await expect(history.rename(id, '  Il piano\n di   giugno ')).resolves.toBe(true);
    const patch = server.calls.find(c => c.method === 'PATCH')!;
    expect(patch.body).toEqual({ title: 'Il piano di giugno' });
    expect(ready(history).items.find(i => i.id === id)?.title).toBe('Il piano di giugno');
    expect(ready(history).items).toHaveLength(2);
    expect(ready(history).notice).toEqual({ kind: 'renamed' });
  });

  it('refuses an empty title without asking the server, and keeps the one there is', async () => {
    const { history, server } = setup();
    seed(server, 1);
    await history.load();
    const calls = server.calls.length;
    await expect(history.rename(ready(history).items[0].id, '   \u200b  ')).resolves.toBe(false);
    expect(server.calls.length).toBe(calls);
    expect(ready(history).notice).toMatchObject({ kind: 'error' });
    expect(titles(history)).toEqual(['Conversazione 1']);
  });

  it('cuts a title at 80 units without splitting an emoji, as the server counts', async () => {
    const { history, server } = setup();
    seed(server, 1);
    await history.load();
    await history.rename(ready(history).items[0].id, 'a'.repeat(79) + '😀' + 'b');
    const sent = (server.calls.find(c => c.method === 'PATCH')!.body as { title: string }).title;
    expect(sent.length).toBeLessThanOrEqual(80);
    expect(sent.endsWith('…')).toBe(true);
    expect(sent).not.toMatch(/[\uD800-\uDBFF]…$/);
  });

  it('a conversation that is no longer there (deleted elsewhere) leaves the list and the user is told', async () => {
    const { history, server } = setup();
    seed(server, 2);
    await history.load();
    const gone = ready(history).items[0];
    server.conversations = server.conversations.filter(c => c.id !== gone.id);
    await expect(history.rename(gone.id, 'Nuovo')).resolves.toBe(false);
    expect(titles(history)).toEqual(['Conversazione 1']);
    expect(ready(history).notice).toMatchObject({ kind: 'error' });
  });

  it('a failure keeps the old title and reports it', async () => {
    const { history, server } = setup();
    seed(server, 1);
    await history.load();
    server.fault(c => c.method === 'PATCH', { status: 400, error: 'invalid_title' });
    await expect(history.rename(ready(history).items[0].id, 'Altro')).resolves.toBe(false);
    expect(titles(history)).toEqual(['Conversazione 1']);
    expect(ready(history).notice).toMatchObject({ kind: 'error' });
  });
});

describe('deleting', () => {
  it('deletes one conversation: the server loses it, the list loses it, the others stay', async () => {
    const { history, server } = setup();
    seed(server, 3);
    await history.load();
    const target = ready(history).items[1];
    await expect(history.remove(target.id)).resolves.toBe(true);
    expect(titles(history)).toEqual(['Conversazione 3', 'Conversazione 1']);
    expect(server.mine().map(c => c.id)).not.toContain(target.id);
    expect(server.mine()).toHaveLength(2);
    expect(ready(history).notice).toEqual({ kind: 'deleted' });
  });

  it('a failure to delete keeps the conversation in the list and says so', async () => {
    const { history, server } = setup();
    seed(server, 2);
    await history.load();
    server.fault(c => c.method === 'DELETE', 'drop-before');
    await expect(history.remove(ready(history).items[0].id)).resolves.toBe(false);
    expect(titles(history)).toEqual(['Conversazione 2', 'Conversazione 1']);
    expect(ready(history).notice).toMatchObject({ kind: 'error' });
    expect(server.mine()).toHaveLength(2);
  });

  it('deleting a conversation that is already gone is fine: it is simply not in the list any more', async () => {
    const { history, server } = setup();
    seed(server, 2);
    await history.load();
    const id = ready(history).items[0].id;
    server.conversations = server.conversations.filter(c => c.id !== id);
    await expect(history.remove(id)).resolves.toBe(true);
    expect(titles(history)).toEqual(['Conversazione 1']);
  });

  it('deletes all of them in one request, and the list is empty', async () => {
    const { history, server } = setup();
    seed(server, 25);
    await history.load();
    await expect(history.removeAll()).resolves.toBe(true);
    expect(server.mine()).toEqual([]);
    expect(ready(history)).toMatchObject({ items: [], next: null, notice: { kind: 'allDeleted' } });
    expect(server.calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
  });

  it('a failure to delete all leaves the list as it was', async () => {
    const { history, server } = setup();
    seed(server, 2);
    await history.load();
    server.fault(c => c.method === 'DELETE', { status: 500 });
    await expect(history.removeAll()).resolves.toBe(false);
    expect(ready(history).items).toHaveLength(2);
    expect(ready(history).notice).toMatchObject({ kind: 'error' });
  });

  it('can delete without the consent (the contract allows it), so an old conversation is never stuck', async () => {
    const { history, server } = setup();
    seed(server, 1);
    await history.load();
    server.consent = false;
    await expect(history.removeAll()).resolves.toBe(true);
    expect(server.mine()).toEqual([]);
  });
});

describe('one thing at a time', () => {
  it('ignores a second change while one is under way', async () => {
    const { history, server } = setup();
    seed(server, 3);
    await history.load();
    const [first, second] = ready(history).items;
    const sent = server.calls.length;
    const release = hold(server);
    const one = history.remove(first.id);
    await vi.waitFor(() => expect(server.calls.length).toBe(sent + 1));
    await expect(history.remove(second.id)).resolves.toBe(false);
    await expect(history.rename(second.id, 'Altro')).resolves.toBe(false);
    release();
    await expect(one).resolves.toBe(true);
    expect(server.calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
    expect(server.calls.filter(c => c.method === 'PATCH')).toHaveLength(0);
    expect(titles(history)).toEqual(['Conversazione 2', 'Conversazione 1']);
    expect(ready(history).busy).toBe(false);
  });

  it('a page that was coming when something is deleted is dropped, so the deleted one does not come back', async () => {
    const { history, server } = setup();
    seed(server, 25);
    await history.load();
    const victim = ready(history).items[0];
    const sent = server.calls.length;
    const release = hold(server);
    const more = history.loadMore();
    await vi.waitFor(() => expect(server.calls.length).toBe(sent + 1));
    server.gate = null;
    await history.remove(victim.id);
    expect(ready(history).items.map(i => i.id)).not.toContain(victim.id);
    // The page was still on its way when the change was done: when it finally arrives it is not applied.
    release();
    await more;
    expect(ready(history).items.map(i => i.id)).not.toContain(victim.id);
    expect(ready(history).items).toHaveLength(19);
    expect(ready(history).busy).toBe(false);
  });

  it('the notice goes away when the user dismisses it', async () => {
    const { history, server } = setup();
    seed(server, 2);
    await history.load();
    await history.remove(ready(history).items[0].id);
    expect(ready(history).notice).toEqual({ kind: 'deleted' });
    history.dismissNotice();
    expect(ready(history).notice).toBeNull();
  });
});

describe('the session and the screen going away', () => {
  it('a sign-in that changed while a list was loading shows nothing of it', async () => {
    let epoch = 1;
    const { history, server, seen } = setup({ session: { currentEpoch: () => epoch, unauthorized: vi.fn() } });
    seed(server, 2);
    const release = hold(server);
    const loading = history.load();
    await vi.waitFor(() => expect(server.calls.length).toBe(1));
    epoch++;
    release();
    await loading;
    expect(history.getSnapshot()).toEqual({ phase: 'loading' });
    expect(seen).toEqual([]);
  });

  it('a change that was on its way when the user changed is not applied to the list of the next one', async () => {
    let epoch = 1;
    const { history, server } = setup({ session: { currentEpoch: () => epoch, unauthorized: vi.fn() } });
    seed(server, 2);
    await history.load();
    const id = ready(history).items[0].id;
    const sent = server.calls.length;
    const release = hold(server);
    const removing = history.remove(id);
    await vi.waitFor(() => expect(server.calls.length).toBe(sent + 1));
    epoch++;
    release();
    await expect(removing).resolves.toBe(false);
    expect(ready(history).items).toHaveLength(2);
    expect(ready(history).notice).toBeNull();
  });

  it('after dispose the request in flight is aborted and nothing is notified or sent again', async () => {
    const { history, server, seen } = setup();
    seed(server, 2);
    const release = hold(server);
    const loading = history.load();
    await vi.waitFor(() => expect(server.calls.length).toBe(1));
    const before = seen.length;
    history.dispose();
    release();
    await loading;
    expect(seen.length).toBe(before);
    await history.load();
    await expect(history.removeAll()).resolves.toBe(false);
    expect(server.calls.length).toBe(1);
  });
});

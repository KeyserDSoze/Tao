import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudApiError, MemoryApi, type CloudSessionBoundary } from '../../src/mobile/src/services/memoryApi';
import { fakeRosterServer, ROSTER_CONSENT_ID } from './roster-server';

const cfg = { issuer: 'http://localhost:8081/realms/tao', clientId: 'tao-web', apiBaseUrl: 'http://localhost:8080' };
afterEach(() => vi.unstubAllGlobals());

function connect(session?: CloudSessionBoundary) {
  const fake = fakeRosterServer();
  vi.stubGlobal('fetch', fake.fetcher);
  return { ...fake, api: new MemoryApi(cfg, async () => 'synthetic-access-token', session) };
}

const CARD = 'microsoft:acct:task:ext-1';
const SEED = '0123456789abcdef';
const window = { from: new Date('2026-12-24T00:00:00Z'), to: new Date('2026-12-27T00:00:00Z') };
const request = { ...window, timeZone: 'Europe/Rome', language: 'it' };

describe('the consent of the roster', () => {
  it('is its own purpose of the assistant source, valid for less than the 90 days the server allows', async () => {
    const { api, server } = connect();
    const grant = await api.grantRoster();
    const call = server.calls[0];
    expect(call.method).toBe('POST');
    expect(call.path).toBe('/api/v1/consents');
    expect(call.body).toMatchObject({ source: 'assistant', purpose: 'assistant.roster', policyVersion: 'roster-v1', accepted: true });
    const days = (Date.parse(String(call.body?.expiresAt)) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(80);
    expect(days).toBeLessThan(90);
    expect(grant.purpose).toBe('assistant.roster');
    expect(server.consent).toBe(true);
  });
});

describe('without the consent', () => {
  it('every path except the deletions answers 403 roster_consent_required', async () => {
    const { api, server } = connect();
    server.snapshot.add(CARD);
    const id = '00000000-0000-4000-8000-0000000000aa';
    const calls: [string, () => Promise<unknown>][] = [
      ['list', () => api.listAgents()],
      ['create', () => api.createAgent({ key: CARD, seed: SEED, ...window })],
      ['line', () => api.writeLine(id, request)]
    ];
    for (const [name, call] of calls) {
      const error = await call().then(() => null, (e: unknown) => e);
      expect(error, name).toBeInstanceOf(CloudApiError);
      expect(error, name).toMatchObject({ status: 403, code: 'roster_consent_required' });
    }
    // One can always delete.
    await expect(api.dismissAgent(id)).resolves.toBeUndefined();
    await expect(api.dismissAll()).resolves.toBeUndefined();
    expect(server.agents).toEqual([]);
    expect(server.modelCalls).toBe(0);
  });
});

describe('the list of the agents', () => {
  it('reads the agents and the most the server allows, from the oldest to the newest, ignoring what the contract does not have', async () => {
    const { api, server } = connect();
    server.consent = true;
    const first = server.seedAgent('microsoft:acct:event:ext-9');
    const second = server.seedAgent(CARD);
    const list = await api.listAgents();
    expect(list.max).toBe(5);
    expect(list.items.map(a => a.id)).toEqual([first.id, second.id]);
    expect(list.items[0]).toEqual({
      id: first.id, seed: first.seed, kind: 'event', key: 'microsoft:acct:event:ext-9', createdAt: first.createdAt, updatedAt: first.updatedAt
    });
    expect(list.items[0]).not.toHaveProperty('owner');
    expect(server.calls.at(-1)).toMatchObject({ method: 'GET', path: '/api/v1/agents' });
  });

  it('does not list the agents of another user, and shows a line only when there is one', async () => {
    const { api, server } = connect();
    server.consent = true;
    server.seedAgent('microsoft:acct:task:theirs', { owner: 'other' });
    const mine = server.seedAgent(CARD, { line: { text: 'Chiama Marco.', at: server.now.toISOString() } });
    const list = await api.listAgents();
    expect(list.items.map(a => a.id)).toEqual([mine.id]);
    expect(list.items[0].line).toEqual({ text: 'Chiama Marco.', at: server.now.toISOString() });
  });

  it('refuses a reply that does not have the shape of the contract, with a sentence of our own', async () => {
    const { api, server } = connect();
    server.consent = true;
    server.seedAgent(CARD);
    server.fault(c => c.path === '/api/v1/agents', { status: 200, body: { items: [{ id: 'nope' }], max: 5 } });
    const error = await api.listAgents().then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(CloudApiError);
    expect(error).toMatchObject({ status: 502, code: 'invalid_response', message: 'Risposta del server non valida. Riprova.' });
  });
});

describe('making an agent', () => {
  it('sends the key, the seed and the window in the body, and nothing in the address', async () => {
    const { api, server } = connect();
    server.consent = true;
    server.snapshot.add(CARD);
    const agent = await api.createAgent({ key: CARD, seed: SEED, ...window });
    const call = server.calls.at(-1)!;
    expect(call).toMatchObject({ method: 'POST', path: '/api/v1/agents' });
    expect(call.url.search).toBe('');
    expect(call.body).toEqual({ key: CARD, seed: SEED, from: window.from.toISOString(), to: window.to.toISOString() });
    expect(agent).toMatchObject({ seed: SEED, key: CARD, kind: 'task' });
    expect(server.mine()).toHaveLength(1);
  });

  it('gets the agent that was already there for the same card, not a second one', async () => {
    const { api, server } = connect();
    server.consent = true;
    const there = server.seedAgent(CARD);
    const again = await api.createAgent({ key: CARD, seed: SEED, ...window });
    expect(again.id).toBe(there.id);
    expect(server.mine()).toHaveLength(1);
  });

  it('says why it cannot: a card that is not there, five agents already, a seed that is not one', async () => {
    const { api, server } = connect();
    server.consent = true;
    await expect(api.createAgent({ key: 'microsoft:acct:task:gone', seed: SEED, ...window })).rejects.toMatchObject({ status: 404, code: 'card_not_found' });
    await expect(api.createAgent({ key: CARD, seed: 'XYZ', ...window })).rejects.toMatchObject({ status: 400, code: 'invalid_seed' });
    for (let i = 0; i < 5; i++) server.seedAgent('microsoft:acct:task:full-' + i);
    server.snapshot.add(CARD);
    await expect(api.createAgent({ key: CARD, seed: SEED, ...window })).rejects.toMatchObject({ status: 409, code: 'agent_limit' });
  });
});

describe('the line of an agent', () => {
  it('asks with the window, the time zone and the language, and never with a text', async () => {
    const { api, server } = connect();
    server.consent = true;
    const agent = server.seedAgent(CARD);
    const result = await api.writeLine(agent.id, request);
    const call = server.lineCalls()[0];
    expect(call.path).toBe(`/api/v1/agents/${agent.id}/line`);
    expect(call.url.search).toBe('');
    expect(call.body).toEqual({
      from: window.from.toISOString(), to: window.to.toISOString(), timeZone: 'Europe/Rome', language: 'it'
    });
    expect(result.refreshed).toBe(true);
    expect(result.agent.line?.text).toBe('Riga di ' + agent.seed.slice(0, 4));
  });

  it('is written once a day: the second request of the same UTC day gets the same line and does not call the model', async () => {
    const { api, server } = connect();
    server.consent = true;
    const agent = server.seedAgent(CARD);
    const first = await api.writeLine(agent.id, request);
    const second = await api.writeLine(agent.id, request);
    expect(first.refreshed).toBe(true);
    expect(second.refreshed).toBe(false);
    expect(second.agent.line).toEqual(first.agent.line);
    expect(server.modelCalls).toBe(1);
  });

  it.each([
    ['the model is not configured', 'not-configured' as const, 409, 'assistant_not_configured'],
    ['the budget of the day is spent', 'budget' as const, 429, 'assistant_budget_exceeded'],
    ['the model is not reachable', 'down' as const, 502, 'model_unreachable'],
    ['the line is refused for pointing out of Tao', 'rejected' as const, 502, 'line_rejected']
  ])('says so when %s', async (_name, model, status, code) => {
    const { api, server } = connect();
    server.consent = true;
    server.model = model;
    const agent = server.seedAgent(CARD);
    await expect(api.writeLine(agent.id, request)).rejects.toMatchObject({ status, code });
    expect(server.mine()[0].line).toBeUndefined();
  });

  it('is not written for an agent that is not there, nor for one whose card has left the snapshot', async () => {
    const { api, server } = connect();
    server.consent = true;
    const agent = server.seedAgent(CARD);
    await expect(api.writeLine('00000000-0000-4000-8000-0000000000ff', request)).rejects.toMatchObject({ status: 404, code: 'agent_not_found' });
    server.snapshot.delete(CARD);
    await expect(api.writeLine(agent.id, request)).rejects.toMatchObject({ status: 404, code: 'card_not_found' });
    expect(server.modelCalls).toBe(0);
  });

  it('is never asked with an id that is not a uuid: nothing leaves the app', async () => {
    const { api, server } = connect();
    server.consent = true;
    expect(() => api.writeLine('../conversations', request)).toThrow();
    expect(() => api.dismissAgent('a/b')).toThrow();
    expect(() => api.dismissAgent(CARD)).toThrow();
    expect(server.agentCalls()).toEqual([]);
  });

  it('refuses a reply that does not have the shape of the contract', async () => {
    const { api, server } = connect();
    server.consent = true;
    const agent = server.seedAgent(CARD);
    server.fault(c => c.path.endsWith('/line'), { status: 200, body: { agent: { id: agent.id }, refreshed: true } });
    await expect(api.writeLine(agent.id, request)).rejects.toMatchObject({ status: 502, code: 'invalid_response' });
  });
});

describe('sending an agent away', () => {
  it('deletes one agent, idempotently, with only its id in the address', async () => {
    const { api, server } = connect();
    server.consent = true;
    const one = server.seedAgent(CARD);
    const two = server.seedAgent('microsoft:acct:mail:ext-2');
    await api.dismissAgent(one.id);
    await api.dismissAgent(one.id);
    expect(server.mine().map(a => a.id)).toEqual([two.id]);
    expect(server.deleteCalls().map(c => c.path)).toEqual([`/api/v1/agents/${one.id}`, `/api/v1/agents/${one.id}`]);
    expect(server.deleteCalls().every(c => c.url.search === '' && c.body === null)).toBe(true);
  });

  it('deletes every agent of the user, and only theirs', async () => {
    const { api, server } = connect();
    server.consent = true;
    server.seedAgent(CARD);
    server.seedAgent('microsoft:acct:mail:ext-2');
    server.seedAgent('microsoft:acct:mail:other', { owner: 'other' });
    await api.dismissAll();
    expect(server.mine()).toEqual([]);
    expect(server.agents).toHaveLength(1);
    expect(server.calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/v1/agents' });
  });

  it('is what revoking the consent does too, in the same step', async () => {
    const { api, server } = connect();
    server.consent = true;
    server.seedAgent(CARD);
    await api.revokeConsent(ROSTER_CONSENT_ID);
    expect(server.consent).toBe(false);
    expect(server.mine()).toEqual([]);
  });
});

describe('what goes over the wire', () => {
  it('never puts a key, a seed, a title or a text in an address: only the opaque id of an agent, in the path', async () => {
    const { api, server } = connect();
    server.consent = true;
    server.snapshot.add(CARD);
    const agent = await api.createAgent({ key: CARD, seed: SEED, ...window });
    await api.listAgents();
    await api.writeLine(agent.id, request);
    await api.dismissAgent(agent.id);
    await api.dismissAll();
    for (const call of server.agentCalls()) {
      expect(call.url.search, call.path).toBe('');
      expect(call.url.href, call.path).not.toContain(CARD);
      expect(call.url.href, call.path).not.toContain(encodeURIComponent(CARD));
      expect(call.url.href, call.path).not.toContain(SEED);
      expect(call.path, call.path).toMatch(/^\/api\/v1\/agents(\/[0-9a-f-]{36}(\/line)?)?$/);
    }
  });

  it('sends the token only in the Authorization header, and asks for no cache', async () => {
    const { api, server, fetcher } = connect();
    server.consent = true;
    await api.listAgents();
    const init = fetcher.mock.calls.at(-1)![1] as RequestInit;
    expect(init).toMatchObject({ cache: 'no-store', credentials: 'omit', redirect: 'error' });
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer synthetic-access-token');
  });

  it('tells the session that a 401 ended it, and the roster takes it as a sign-out', async () => {
    const unauthorized = vi.fn();
    const { api, server } = connect({ currentEpoch: () => 1, unauthorized });
    server.consent = true;
    server.fault(() => true, { status: 401 });
    await expect(api.listAgents()).rejects.toMatchObject({ status: 401 });
    expect(unauthorized).toHaveBeenCalledOnce();
  });
});

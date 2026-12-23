import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENTS_PURPOSE, ASSISTANT_SOURCE, CloudApiError, MemoryApi, StaleCloudSessionError, type CloudSessionBoundary
} from '../../src/mobile/src/services/memoryApi';
import { translate } from '../../src/mobile/src/i18n';
import { CARD, estimateBody, failure, fakeRoomServer, outcomeBody } from './room-server';

const cfg = { issuer: 'http://localhost:8081/realms/tao', clientId: 'tao-web', apiBaseUrl: 'http://localhost:8080' };
const range = { from: new Date('2026-12-21T00:00:00Z'), to: new Date('2026-12-24T00:00:00Z') };
const ask = { key: CARD, ...range, timeZone: 'Europe/Rome', language: 'en' };
afterEach(() => vi.unstubAllGlobals());

function boundary() {
  let epoch = 1;
  const unauthorized = vi.fn();
  const session: CloudSessionBoundary = { currentEpoch: () => epoch, unauthorized };
  return { session, unauthorized, logout: () => { epoch++; } };
}

function connect(session?: CloudSessionBoundary) {
  const fake = fakeRoomServer();
  vi.stubGlobal('fetch', fake.fetcher);
  return { ...fake, api: new MemoryApi(cfg, async () => 'synthetic-access-token', session) };
}

describe('the room estimate', () => {
  it('asks GET /agents/room/estimate with the key, window, time zone and language, and nothing about the card', async () => {
    const { api, server } = connect();
    const estimate = await api.roomEstimate(ask);
    const call = server.calls[0];
    expect(call.method).toBe('GET');
    expect(call.url.pathname).toBe('/api/v1/agents/room/estimate');
    expect(Object.fromEntries(call.url.searchParams)).toEqual({
      key: CARD, from: '2026-12-21T00:00:00.000Z', to: '2026-12-24T00:00:00.000Z', timeZone: 'Europe/Rome', language: 'en'
    });
    expect(call.body).toBeNull();
    expect(call.init).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });
    expect(call.headers.Authorization).toBe('Bearer synthetic-access-token');
    expect(JSON.stringify(call)).not.toMatch(/tenant|subject|owner/i);
    expect(estimate).toMatchObject({
      estimate: { calls: 5, tokens: 15844, rounds: 1, agents: 5 }, cardsSent: 3, fitsToday: true, consentRequired: true,
      model: 'scripted-room-model', usage: { calls: 2, callsLimit: 20 }
    });
    expect(estimate.agents.map(a => a.id)).toEqual(
      ['brainstormer', 'devils-advocate', 'commitments-defender', 'evidence-verifier', 'twin-decider']);
  });

  it('reports a missing consent without refusing: the estimate needs none and counts nothing', async () => {
    const { api, server } = connect();
    expect((await api.roomEstimate(ask)).consentRequired).toBe(true);
    server.consent = true;
    expect((await api.roomEstimate(ask)).consentRequired).toBe(false);
  });

  it('keeps fitsToday false when the budget of the day is not enough', async () => {
    const { api, server } = connect();
    server.nextEstimate = { status: 200, body: estimateBody({ fitsToday: false, usage: { calls: 19, callsLimit: 20, tokens: 190000, tokensLimit: 200000 } }) };
    expect(await api.roomEstimate(ask)).toMatchObject({ fitsToday: false, usage: { calls: 19 } });
  });

  it('rejects a reply that is not an estimate instead of showing invented numbers', async () => {
    const { api, server } = connect();
    server.nextEstimate = { status: 200, body: { estimate: 'lots' } };
    await expect(api.roomEstimate(ask)).rejects.toMatchObject({ code: 'invalid_model_output' });
    server.nextEstimate = { status: 200, body: null };
    await expect(api.roomEstimate(ask)).rejects.toBeInstanceOf(CloudApiError);
  });
});

describe('running the room', () => {
  it('POSTs the key, window, time zone and language and returns the outcome labeled AI', async () => {
    const { api, server } = connect();
    server.consent = true;
    const outcome = await api.runRoom(ask);
    const call = server.calls[0];
    expect(call.method).toBe('POST');
    expect(call.url.pathname).toBe('/api/v1/agents/room');
    expect(call.body).toEqual({ key: CARD, from: '2026-12-21T00:00:00.000Z', to: '2026-12-24T00:00:00.000Z', timeZone: 'Europe/Rome', language: 'en' });
    expect(call.headers['Content-Type']).toBe('application/json');
    expect(outcome.label).toBe('AI');
    expect(outcome.partial).toBe(false);
    expect(outcome.stoppedBy).toBe('none');
    expect(outcome.ideas.map(i => [i.id, i.verdict, i.verdictBy, i.rank])).toEqual([
      ['i1', 'surface', 'twin-decider', 1], ['i2', 'drop', 'evidence-verifier', null]]);
    expect(outcome.ideas[0]).toMatchObject({ refs: ['c1', 'c2'], status: 'proposed', verified: true, why: 'Protected time closes it.' });
    expect(outcome.trace.map(t => [t.agentId, t.function])).toEqual([
      ['brainstormer', 'proposer'], ['evidence-verifier', 'verifier'], ['twin-decider', 'decider']]);
    expect(outcome.trace[1].messages[0]).toMatchObject({ kind: 'check', supported: true, target: 'i1' });
    expect(outcome.counts).toEqual({ calls: 5, tokens: 9120, evidenceDiscards: 1, sanitizationDiscards: 2, schemaDiscards: 0 });
    expect(outcome.cards).toEqual([{ ref: 'c1', key: CARD }, { ref: 'c2', key: expect.any(String) }]);
    expect(outcome.usage).toEqual({ calls: 7, callsLimit: 20, tokens: 21000, tokensLimit: 200000 });
  });

  it('keeps a partial outcome (the budget ended, or the model failed midway) and says why it stopped', async () => {
    const { api, server } = connect();
    server.nextRun = { status: 200, body: outcomeBody({ stoppedBy: 'budget', partial: true }) };
    expect(await api.runRoom(ask)).toMatchObject({ stoppedBy: 'budget', partial: true, errorCode: null });
    server.nextRun = { status: 200, body: outcomeBody({ stoppedBy: 'error', partial: true, errorCode: 'model_error' }) };
    expect(await api.runRoom(ask)).toMatchObject({ stoppedBy: 'error', partial: true, errorCode: 'model_error' });
    server.nextRun = { status: 200, body: outcomeBody({ stoppedBy: 'converged' }) };
    expect(await api.runRoom(ask)).toMatchObject({ stoppedBy: 'converged', partial: false });
  });

  it('treats the label as ours: an outcome is AI even if the server forgot to say so', async () => {
    const { api, server } = connect();
    server.nextRun = { status: 200, body: { ...outcomeBody(), label: undefined } };
    expect((await api.runRoom(ask)).label).toBe('AI');
  });

  it('refuses an outcome of the wrong shape with the stable invalid-output error', async () => {
    const { api, server } = connect();
    for (const body of [null, 'x', {}, { ...outcomeBody(), ideas: 'none' }, { ...outcomeBody(), counts: null }, { ...outcomeBody(), stoppedBy: 'sleeping' }]) {
      server.nextRun = { status: 200, body };
      await expect(api.runRoom(ask)).rejects.toMatchObject({ code: 'invalid_model_output', status: 502 });
    }
  });

  it('bounds what it keeps: no more than a handful of ideas, short texts, only c1.. and i1.. references', async () => {
    const { api, server } = connect();
    const idea = (n: number) => ({ ...outcomeBody().ideas[0], id: 'i' + n, text: 'x'.repeat(5000), refs: ['c1', 'ftp://x', '<script>', 'c' + n] });
    server.nextRun = { status: 200, body: outcomeBody({ ideas: Array.from({ length: 50 }, (_, n) => idea(n + 1)) }) };
    const outcome = await api.runRoom(ask);
    expect(outcome.ideas.length).toBeLessThanOrEqual(12);
    expect(outcome.ideas[0].text.length).toBeLessThanOrEqual(800);
    expect(outcome.ideas[0].refs.every(r => /^[ci]\d{1,3}$/.test(r))).toBe(true);
  });
});

describe('consent for the room', () => {
  it('asks for the dedicated assistant.agents purpose, never the briefing one', async () => {
    const { api, server } = connect();
    await api.grantAssistantAgents();
    expect(AGENTS_PURPOSE).toBe('assistant.agents');
    expect(server.calls[0].url.pathname).toBe('/api/v1/consents');
    expect(server.calls[0].body).toMatchObject({ source: ASSISTANT_SOURCE, purpose: 'assistant.agents', accepted: true });
    expect(server.calls[0].body?.purpose).not.toBe('assistant.briefing');
    expect(server.consent).toBe(true);
  });
});

describe('stable error codes become translated messages, never the words of the provider', () => {
  const codes: [number, string][] = [
    [403, 'agents_consent_required'], [409, 'assistant_not_configured'], [429, 'assistant_budget_exceeded'],
    [404, 'card_not_found'], [400, 'invalid_time_zone'], [400, 'invalid_language'], [502, 'model_error'],
    [502, 'model_unreachable'], [502, 'model_rate_limited'], [502, 'invalid_model_output']
  ];

  it.each(codes)('%i %s', async (status, code) => {
    const { api, server } = connect();
    server.consent = true;
    server.nextRun = failure(status, code, { detail: 'SECRET provider words: api key sk-123, endpoint https://llm.internal' });
    server.nextEstimate = failure(status, code, { detail: 'SECRET provider words' });
    for (const call of [() => api.runRoom(ask), () => api.roomEstimate(ask)]) {
      const error = await call().then(() => null, e => e as CloudApiError);
      expect(error).toBeInstanceOf(CloudApiError);
      expect(error).toMatchObject({ status, code });
      expect(error!.message).toBe(translate('it', `error.${code}` as 'error.model_error'));
      expect(error!.message).not.toMatch(/SECRET|sk-123|llm\.internal/);
    }
  });

  it('shows a generic message for a code it does not know and for a failing server', async () => {
    const { api, server } = connect();
    server.nextRun = failure(500, 'weird_code', { detail: 'SECRET' });
    const error = await api.runRoom(ask).then(() => null, e => e as CloudApiError);
    expect(error!.message).not.toContain('SECRET');
    expect(error!.status).toBe(500);
  });

  it('keeps the generic message of the reminder form for its own invalid fields only', async () => {
    const { api, server } = connect();
    server.nextRun = failure(400, 'invalid_time_zone');
    await expect(api.runRoom(ask)).rejects.toMatchObject({ code: 'invalid_time_zone' });
    const fetcher = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_time_zone' }) } as unknown as Response));
    vi.stubGlobal('fetch', fetcher);
    await expect(api.reminders()).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('a 401 signs the user out of this session, like every other call', async () => {
    const gate = boundary();
    const { api, server } = connect(gate.session);
    server.nextEstimate = failure(401, 'unauthorized');
    await expect(api.roomEstimate(ask)).rejects.toMatchObject({ status: 401 });
    expect(gate.unauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('a session that ended is never answered', () => {
  it('drops an estimate that arrives after the logout, without reading it or signing out the next user', async () => {
    const gate = boundary();
    const { api, server } = connect(gate.session);
    let release!: () => void;
    server.gate = new Promise<void>(resolve => { release = resolve; });
    const pending = api.roomEstimate(ask);
    await vi.waitFor(() => expect(server.calls).toHaveLength(1));
    gate.logout();
    release();
    await expect(pending).rejects.toBeInstanceOf(StaleCloudSessionError);
    expect(gate.unauthorized).not.toHaveBeenCalled();
  });

  it('drops the outcome of a room that was running when the user logged out', async () => {
    const gate = boundary();
    const { api, server } = connect(gate.session);
    server.consent = true;
    let release!: () => void;
    server.gate = new Promise<void>(resolve => { release = resolve; });
    const pending = api.runRoom(ask);
    await vi.waitFor(() => expect(server.calls).toHaveLength(1));
    gate.logout();
    release();
    await expect(pending).rejects.toBeInstanceOf(StaleCloudSessionError);
  });

  it('passes the abort signal to the request, and an aborted request is not reported as a network failure', async () => {
    const { api, server } = connect();
    server.consent = true;
    const controller = new AbortController();
    let release!: () => void;
    server.gate = new Promise<void>(resolve => { release = resolve; });
    const pending = api.runRoom(ask, controller.signal);
    await vi.waitFor(() => expect(server.calls).toHaveLength(1));
    expect(server.calls[0].init.signal).toBe(controller.signal);
    controller.abort();
    release();
    const error = await pending.then(() => null, e => e as Error);
    expect(error?.name).toBe('AbortError');
    expect(error).not.toBeInstanceOf(CloudApiError);
  });
});

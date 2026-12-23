import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryApi, type CloudSessionBoundary } from '../../src/mobile/src/services/memoryApi';
import { RoomFlow, apiRoomSource, describeRoomError, type RoomSource, type RoomState } from '../../src/mobile/src/services/roomFlow';
import { translate } from '../../src/mobile/src/i18n';
import { CARD, estimateBody, failure, fakeRoomServer, outcomeBody } from './room-server';

const cfg = { issuer: 'http://localhost:8081/realms/tao', clientId: 'tao-web', apiBaseUrl: 'http://localhost:8080' };
const ask = { key: CARD, from: new Date('2026-12-21T00:00:00Z'), to: new Date('2026-12-24T00:00:00Z'), timeZone: 'Europe/Rome', language: 'it' };
afterEach(() => vi.unstubAllGlobals());

function boundary() {
  let epoch = 1;
  const session: CloudSessionBoundary = { currentEpoch: () => epoch, unauthorized: vi.fn() };
  return { session, logout: () => { epoch++; } };
}

function setup(options: { session?: CloudSessionBoundary; alive?: () => boolean } = {}) {
  const fake = fakeRoomServer();
  vi.stubGlobal('fetch', fake.fetcher);
  const api = new MemoryApi(cfg, async () => 'synthetic-access-token', options.session);
  const flow = new RoomFlow(apiRoomSource(api), ask, options.alive);
  const seen: RoomState[] = [];
  flow.subscribe(() => seen.push(flow.getSnapshot()));
  const phases = () => seen.map(s => s.phase);
  const posts = () => fake.server.calls.filter(c => c.method === 'POST' && c.url.pathname === '/api/v1/agents/room');
  return { ...fake, api, flow, seen, phases, posts };
}

const gate = () => { let release!: () => void; const promise = new Promise<void>(r => { release = r; }); return { promise, release }; };

describe('the room flow: consent, cost, run', () => {
  it('without the consent it shows what leaves the server and the host, and runs nothing', async () => {
    const { flow, server, posts } = setup();
    await flow.load();
    const state = flow.getSnapshot();
    expect(state).toMatchObject({ phase: 'consent', host: 'llm.example.test', busy: false });
    if (state.phase !== 'consent') throw new Error('unreachable');
    expect(state.estimate.model).toBe('scripted-room-model');
    expect(posts()).toHaveLength(0);
    expect(server.calls.map(c => c.url.pathname)).toEqual(['/api/v1/agents/room/estimate', '/api/v1/assistant']);
  });

  it('activating asks for assistant.agents and then shows the cost, still without running', async () => {
    const { flow, server, posts } = setup();
    await flow.load();
    await flow.accept();
    const grant = server.calls.find(c => c.url.pathname === '/api/v1/consents')!;
    expect(grant.body).toMatchObject({ source: 'assistant', purpose: 'assistant.agents', accepted: true });
    expect(flow.getSnapshot()).toMatchObject({ phase: 'ready' });
    expect(posts()).toHaveLength(0);
  });

  it('with the consent already given it goes straight to the cost, and never to the host lookup', async () => {
    const { flow, server } = setup();
    server.consent = true;
    await flow.load();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'ready', estimate: { estimate: { calls: 5 }, fitsToday: true } });
    expect(server.calls.map(c => c.url.pathname)).toEqual(['/api/v1/agents/room/estimate']);
  });

  it('runs only when asked, once, and ends with the outcome', async () => {
    const { flow, server, posts, phases } = setup();
    server.consent = true;
    await flow.load();
    expect(posts()).toHaveLength(0);
    const run = flow.start();
    void flow.start(); // a second tap while it works does nothing
    await run;
    expect(posts()).toHaveLength(1);
    const state = flow.getSnapshot();
    expect(state.phase).toBe('done');
    if (state.phase === 'done') expect(state.outcome).toMatchObject({ label: 'AI', stoppedBy: 'none' });
    expect(phases()).toEqual(['loading', 'ready', 'running', 'done']);
  });

  it('keeps a room that does not fit today startable: the server decides and the outcome says what stopped it', async () => {
    const { flow, server } = setup();
    server.consent = true;
    server.nextEstimate = { status: 200, body: estimateBody({ fitsToday: false }) };
    await flow.load();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'ready', estimate: { fitsToday: false } });
    server.nextRun = { status: 200, body: outcomeBody({ stoppedBy: 'budget', partial: true }) };
    await flow.start();
    const state = flow.getSnapshot();
    expect(state.phase === 'done' && state.outcome.partial).toBe(true);
  });

  it('can run again from the outcome', async () => {
    const { flow, server, posts } = setup();
    server.consent = true;
    await flow.load();
    await flow.start();
    await flow.start();
    expect(posts()).toHaveLength(2);
    expect(flow.getSnapshot().phase).toBe('done');
  });
});

describe('the room flow: errors', () => {
  const runErrors: [number, string][] = [
    [409, 'assistant_not_configured'], [429, 'assistant_budget_exceeded'], [404, 'card_not_found'],
    [400, 'invalid_time_zone'], [400, 'invalid_language'], [502, 'model_error'], [502, 'model_unreachable'],
    [502, 'model_rate_limited'], [502, 'invalid_model_output']
  ];

  it.each(runErrors)('a run that fails with %i %s says so in words, keeps the cost on screen and can be retried', async (status, code) => {
    const { flow, server } = setup();
    server.consent = true;
    await flow.load();
    server.nextRun = failure(status, code, { detail: 'SECRET provider words' });
    await flow.start();
    const state = flow.getSnapshot();
    expect(state.phase).toBe('ready');
    if (state.phase !== 'ready') return;
    expect(state.message).toBe(translate('it', `error.${code}` as 'error.model_error'));
    expect(state.message).not.toContain('SECRET');
    server.nextRun = null;
    await flow.start();
    expect(flow.getSnapshot().phase).toBe('done');
  });

  it('a consent that is gone when the room starts brings the consent screen back', async () => {
    const { flow, server } = setup();
    server.consent = true;
    await flow.load();
    server.nextRun = failure(403, 'agents_consent_required');
    await flow.start();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'consent', host: 'llm.example.test' });
    const state = flow.getSnapshot();
    expect(state.phase === 'consent' && state.message).toBe(translate('it', 'error.agents_consent_required'));
  });

  it('a failed consent stays on the consent screen with the reason', async () => {
    const { flow, server, fetcher } = setup();
    await flow.load();
    const before = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (input, init) => String(input).endsWith('/api/v1/consents')
      ? ({ ok: false, status: 429, json: async () => ({ error: 'rate_limited' }) } as unknown as Response) : before(input, init));
    await flow.accept();
    const state = flow.getSnapshot();
    expect(state.phase).toBe('consent');
    expect(state.phase === 'consent' && state.busy).toBe(false);
    expect(state.phase === 'consent' && state.message).not.toBe('');
    expect(server.consent).toBe(false);
  });

  it.each([[409, 'assistant_not_configured'], [404, 'card_not_found'], [502, 'model_unreachable']] as [number, string][])(
    'an estimate that fails with %i %s ends in a failed state that can be retried', async (status, code) => {
      const { flow, server } = setup();
      server.consent = true;
      server.nextEstimate = failure(status, code, { detail: 'SECRET' });
      await flow.load();
      const state = flow.getSnapshot();
      expect(state.phase).toBe('failed');
      expect(state.phase === 'failed' && state.message).toBe(translate('it', `error.${code}` as 'error.model_error'));
      server.nextEstimate = null;
      await flow.load();
      expect(flow.getSnapshot().phase).toBe('ready');
    });

  it('describes any failure without leaking its words', () => {
    expect(describeRoomError(new Error('SECRET stack with https://evil.test')).message).toBe(translate('it', 'room.failed'));
    expect(describeRoomError('boom').code).toBe('unknown');
  });
});

describe('the room flow: a session that ended, a cancelled request, a closed panel', () => {
  it('drops the estimate that arrives after the logout: no state change, no message', async () => {
    const gateHttp = boundary();
    const { flow, server, phases } = setup({ session: gateHttp.session });
    const wait = gate();
    server.gate = wait.promise;
    const loading = flow.load();
    await vi.waitFor(() => expect(server.calls).toHaveLength(1));
    gateHttp.logout();
    wait.release();
    await loading;
    expect(flow.getSnapshot().phase).toBe('loading');
    expect(phases()).toEqual(['loading']);
  });

  it('drops the outcome of a room that was running when the user logged out', async () => {
    const gateHttp = boundary();
    const { flow, server } = setup({ session: gateHttp.session });
    server.consent = true;
    await flow.load();
    const wait = gate();
    server.gate = wait.promise;
    const running = flow.start();
    await vi.waitFor(() => expect(server.calls.filter(c => c.method === 'POST')).toHaveLength(1));
    expect(flow.getSnapshot().phase).toBe('running');
    gateHttp.logout();
    wait.release();
    await running;
    const state = flow.getSnapshot();
    expect(state.phase).toBe('running');
    expect(JSON.stringify(state)).not.toContain('Block 25 minutes');
  });

  it('follows the session ticket of the chat: once it is dead nothing is applied', async () => {
    let alive = true;
    const { flow, server, seen } = setup({ alive: () => alive });
    server.consent = true;
    await flow.load();
    const wait = gate();
    server.gate = wait.promise;
    const running = flow.start();
    await vi.waitFor(() => expect(server.calls.filter(c => c.method === 'POST')).toHaveLength(1));
    const count = seen.length;
    alive = false;
    wait.release();
    await running;
    expect(seen).toHaveLength(count);
    expect(flow.getSnapshot().phase).toBe('running');
  });

  it('dispose aborts the request in flight and silences the flow for good', async () => {
    const { flow, server, seen } = setup();
    server.consent = true;
    await flow.load();
    const wait = gate();
    server.gate = wait.promise;
    const running = flow.start();
    await vi.waitFor(() => expect(server.calls.filter(c => c.method === 'POST')).toHaveLength(1));
    const post = server.calls.find(c => c.method === 'POST')!;
    const count = seen.length;
    flow.dispose();
    expect((post.init.signal as AbortSignal).aborted).toBe(true);
    wait.release();
    await running;
    expect(seen).toHaveLength(count);
    await flow.start();
    await flow.load();
    expect(seen).toHaveLength(count);
  });

  it('cancel stops a running room, goes back to the cost, and ignores the answer that still comes', async () => {
    const { flow, server } = setup();
    server.consent = true;
    await flow.load();
    const wait = gate();
    server.gate = wait.promise;
    const running = flow.start();
    await vi.waitFor(() => expect(server.calls.filter(c => c.method === 'POST')).toHaveLength(1));
    flow.cancel();
    expect(flow.getSnapshot().phase).toBe('ready');
    wait.release();
    await running;
    expect(flow.getSnapshot().phase).toBe('ready');
  });

  it('a late answer of an earlier load cannot overwrite a newer one', async () => {
    const { flow, server } = setup();
    server.consent = true;
    const wait = gate();
    server.gate = wait.promise;
    const first = flow.load();
    await vi.waitFor(() => expect(server.calls).toHaveLength(1));
    server.gate = null;
    server.nextEstimate = { status: 200, body: estimateBody({ cardsSent: 7 }) };
    await flow.load();
    wait.release();
    await first;
    const state = flow.getSnapshot();
    expect(state.phase === 'ready' && state.estimate.cardsSent).toBe(7);
  });
});

describe('a source of any kind', () => {
  it('only needs the four moves, so the simulated room of the demo plugs in the same way', async () => {
    const source: RoomSource = {
      simulated: true,
      estimate: async () => ({ ...estimateBody(), usage: { calls: 0, callsLimit: 0, tokens: 0, tokensLimit: 0 }, consentRequired: false } as never),
      host: async () => null,
      grantConsent: async () => { throw new Error('a simulated room never asks for a consent'); },
      run: async () => ({ ...outcomeBody() } as never)
    };
    const flow = new RoomFlow(source, ask);
    await flow.load();
    expect(flow.getSnapshot().phase).toBe('ready');
    expect(flow.source.simulated).toBe(true);
  });
});

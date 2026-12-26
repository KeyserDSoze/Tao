import { vi } from 'vitest';

/**
 * A pretend Tao server for the roster of agents (docs/agent-roster.md): it answers like the contract (camelCase, stable error
 * codes, 201 for a new agent and 200 for the one that was there), keeps its own consent, agents and snapshot of the cards of
 * Today, enforces the same limits, writes one line per agent per UTC day with a model that can be switched off, and records
 * what the client sent. Faults can be injected: a request that never reaches it, or one it answers with an error.
 */
export const ROSTER_CONSENT_ID = '22222222-2222-4222-8222-222222222222';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEED = /^[0-9a-f]{16}$/;
const DAY_MS = 86_400_000;

export type StoredAgent = {
  id: string; seed: string; kind: 'event' | 'mail' | 'task' | 'chat'; key: string; createdAt: string; updatedAt: string;
  owner: 'me' | 'other'; line?: { text: string; at: string };
};
export type Call = { method: string; url: URL; path: string; body: Record<string, unknown> | null; headers: Record<string, string> };
type Reply = { status: number; body?: unknown };
/** `drop-before`: the request never arrives. Otherwise: the answer with that status (and code). */
export type Fault = { match: (call: Call) => boolean; times: number; kind: 'drop-before' | { status: number; error?: string; body?: unknown } };
export type ModelState = 'ok' | 'not-configured' | 'budget' | 'down' | 'rejected';

const kindOf = (key: string): StoredAgent['kind'] => {
  const kind = key.split(':')[2];
  return kind === 'event' || kind === 'mail' || kind === 'chat' ? kind : 'task';
};

export function fakeRosterServer() {
  let counter = 0;
  const server = {
    consent: false,
    consentExpiresAt: '2027-03-22T08:00:00Z',
    max: 5,
    /** The moment the server believes it is: lines are written on this UTC day. */
    now: new Date('2026-12-26T09:00:00Z'),
    /** The keys of the cards in the snapshot of Today of the user: an agent can be made only on one of them. */
    snapshot: new Set<string>(),
    model: 'ok' as ModelState,
    modelCalls: 0,
    agents: [] as StoredAgent[],
    calls: [] as Call[],
    faults: [] as Fault[],
    gate: null as Promise<void> | null,
    /** How many requests are being served at once, and the most there ever were: lines must be asked one at a time. */
    inFlight: 0,
    maxInFlight: 0,
    lineText: (agent: StoredAgent) => 'Riga di ' + agent.seed.slice(0, 4),
    mine: () => server.agents.filter(a => a.owner === 'me'),
    seedAgent(key: string, over: Partial<StoredAgent> = {}): StoredAgent {
      server.snapshot.add(key);
      const at = new Date(server.now.getTime() + ++counter * 1000).toISOString();
      const agent: StoredAgent = {
        id: `00000000-0000-4000-8000-${(++counter).toString(16).padStart(12, '0')}`, seed: counter.toString(16).padStart(16, 'a'),
        kind: kindOf(key), key, createdAt: at, updatedAt: at, owner: 'me', ...over
      };
      server.agents.push(agent);
      return agent;
    },
    fault(match: Fault['match'], kind: Fault['kind'], times = 1) { server.faults.push({ match, kind, times }); },
    agentCalls: () => server.calls.filter(c => c.path.startsWith('/api/v1/agents')),
    lineCalls: () => server.calls.filter(c => c.method === 'POST' && /\/line$/.test(c.path)),
    createCalls: () => server.calls.filter(c => c.method === 'POST' && c.path === '/api/v1/agents'),
    deleteCalls: () => server.calls.filter(c => c.method === 'DELETE' && c.path.startsWith('/api/v1/agents')),
    consentCalls: () => server.calls.filter(c => c.path.startsWith('/api/v1/consents'))
  };

  const view = (agent: StoredAgent) => {
    const fresh = agent.line && server.now.getTime() - Date.parse(agent.line.at) < 30 * DAY_MS ? agent.line : undefined;
    // `owner` is the server's own bookkeeping and never part of the contract: a client must ignore what it does not know.
    return {
      id: agent.id, seed: agent.seed, kind: agent.kind, key: agent.key, createdAt: agent.createdAt, updatedAt: agent.updatedAt,
      ...(fresh ? { line: fresh } : {}), owner: agent.owner
    };
  };
  const fail = (status: number, error: string): Reply => ({ status, body: { error } });
  const reply = (r: Reply): Response => ({
    ok: r.status >= 200 && r.status < 300, status: r.status, headers: new Headers(),
    json: async () => { if (r.body === undefined) throw new SyntaxError('no body'); return r.body; }
  } as unknown as Response);
  const grant = (active: boolean) => ({
    id: ROSTER_CONSENT_ID, source: 'assistant', purpose: 'assistant.roster', policyVersion: 'roster-v1',
    grantedAt: '2026-12-26T08:00:00Z', expiresAt: server.consentExpiresAt, revokedAt: active ? null : '2026-12-27T08:00:00Z', active
  });
  const validDate = (value: unknown) => value === undefined || (typeof value === 'string' && !Number.isNaN(Date.parse(value)));

  function perform(call: Call): Reply {
    const { method, path, body } = call;
    if (path === '/api/v1/consents' && method === 'POST') {
      server.consent = body?.purpose === 'assistant.roster' ? true : server.consent;
      return { status: 201, body: grant(true) };
    }
    if (path === '/api/v1/consents' && method === 'GET') return { status: 200, body: server.consent ? [grant(true)] : [] };
    if (path === `/api/v1/consents/${ROSTER_CONSENT_ID}` && method === 'DELETE') {
      // Revoking also deletes every agent of the user and its line, in the same step.
      server.consent = false;
      server.agents = server.agents.filter(a => a.owner !== 'me');
      return { status: 204 };
    }
    const match = /^\/api\/v1\/agents(?:\/([^/]+)(\/line)?)?$/.exec(path);
    if (!match) return fail(404, 'not_found');
    const [, id, line] = match;
    const isDelete = method === 'DELETE';
    if (!server.consent && !isDelete) return fail(403, 'roster_consent_required');

    if (!id) {
      if (method === 'GET') {
        return { status: 200, body: { items: server.mine().slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(view), max: server.max } };
      }
      if (isDelete) { server.agents = server.agents.filter(a => a.owner !== 'me'); return { status: 204 }; }
      if (method === 'POST') {
        const { key, seed, from, to } = (body ?? {}) as Record<string, unknown>;
        if (typeof key !== 'string' || key === '' || key.length > 512) return fail(400, 'invalid_item');
        if (typeof seed !== 'string' || !SEED.test(seed)) return fail(400, 'invalid_seed');
        if (!validDate(from) || !validDate(to)) return fail(400, 'invalid_window');
        if (!server.snapshot.has(key)) return fail(404, 'card_not_found');
        const existing = server.mine().find(a => a.key === key);
        if (existing) return { status: 200, body: view(existing) };
        if (server.mine().length >= server.max) return fail(409, 'agent_limit');
        const at = server.now.toISOString();
        const created: StoredAgent = {
          id: `00000000-0000-4000-8000-${(++counter).toString(16).padStart(12, '0')}`, seed, kind: kindOf(key), key,
          createdAt: at, updatedAt: at, owner: 'me'
        };
        server.agents.push(created);
        return { status: 201, body: view(created) };
      }
      return fail(405, 'method_not_allowed');
    }

    if (isDelete && !line) {
      server.agents = server.agents.filter(a => a.id !== id || a.owner !== 'me');
      return { status: 204 };
    }
    const agent = UUID.test(id) ? server.mine().find(a => a.id === id) : undefined;
    if (!agent) return fail(404, 'agent_not_found');
    if (line && method === 'POST') {
      const { language } = (body ?? {}) as Record<string, unknown>;
      if (typeof language !== 'string' || language === '') return fail(400, 'invalid_language');
      const today = server.now.toISOString().slice(0, 10);
      if (agent.line && agent.line.at.slice(0, 10) === today) return { status: 200, body: { agent: view(agent), refreshed: false } };
      if (!server.snapshot.has(agent.key)) return fail(404, 'card_not_found');
      if (server.model === 'not-configured') return fail(409, 'assistant_not_configured');
      if (server.model === 'budget') return fail(429, 'assistant_budget_exceeded');
      if (server.model === 'down') return fail(502, 'model_unreachable');
      server.modelCalls++;
      if (server.model === 'rejected') return fail(502, 'line_rejected');
      agent.line = { text: server.lineText(agent), at: server.now.toISOString() };
      agent.updatedAt = agent.line.at;
      return { status: 200, body: { agent: view(agent), refreshed: true } };
    }
    return fail(405, 'method_not_allowed');
  }

  const fetcher = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
    const call: Call = { method, url, path: url.pathname, body, headers: (init.headers ?? {}) as Record<string, string> };
    server.calls.push(call);
    server.maxInFlight = Math.max(server.maxInFlight, ++server.inFlight);
    try {
      if (server.gate) await server.gate;
      else await Promise.resolve();
      const fault = server.faults.find(f => f.times > 0 && f.match(call));
      if (fault) {
        fault.times--;
        if (fault.kind === 'drop-before') throw new TypeError('fetch failed');
        return reply({ status: fault.kind.status, body: fault.kind.body ?? { error: fault.kind.error ?? 'server_error' } });
      }
      return reply(perform(call));
    } finally { server.inFlight--; }
  });
  return { server, fetcher };
}

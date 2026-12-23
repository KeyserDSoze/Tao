import { vi } from 'vitest';

/**
 * A pretend Tao server for the room of agents: it answers like `AgentEndpoints.cs` (camelCase, snake_case enums, stable
 * error codes, `label: "AI"`), keeps its own consent and daily usage, and records what the client sent.
 */
export const CARD = 'microsoft:00000000-0000-4000-8000-000000000001:task:L|renew';
export const CARD_2 = 'microsoft:00000000-0000-4000-8000-000000000001:mail:M|contract';

export const agents = [
  { id: 'brainstormer', name: 'Brainstormer', function: 'proposer' },
  { id: 'devils-advocate', name: 'Devil’s advocate', function: 'challenger' },
  { id: 'commitments-defender', name: 'Commitments defender', function: 'defender' },
  { id: 'evidence-verifier', name: 'Evidence verifier', function: 'verifier' },
  { id: 'twin-decider', name: 'Twin decider', function: 'decider' }
] as const;

export const usage = (calls = 0) => ({ calls, callsLimit: 20, tokens: calls * 3000, tokensLimit: 200000 });

export function estimateBody(over: Record<string, unknown> = {}) {
  return {
    estimate: { calls: 5, tokens: 15844, rounds: 1, agents: 5 },
    agents, cardsSent: 3, usage: usage(2), fitsToday: true, consentRequired: false, model: 'scripted-room-model', ...over
  };
}

export function outcomeBody(over: Record<string, unknown> = {}) {
  return {
    ideas: [
      { id: 'i1', agentId: 'brainstormer', text: 'Block 25 minutes today for it.', why: 'Protected time closes it.',
        risk: 'It may move another meeting.', refs: ['c1', 'c2'], status: 'proposed', verified: true, verdict: 'surface',
        verdictReason: 'Holds without touching commitments.', verdictBy: 'twin-decider', rank: 1, mergedInto: null, round: 1 },
      { id: 'i2', agentId: 'brainstormer', text: 'Ask for more time.', why: 'The deadline is soft.',
        risk: 'It may look like a delay.', refs: ['c1'], status: 'proposed', verified: false, verdict: 'drop',
        verdictReason: 'The card does not say the deadline is soft.', verdictBy: 'evidence-verifier', rank: null, mergedInto: null, round: 1 }
    ],
    trace: [
      { agentId: 'brainstormer', agentName: 'Brainstormer', function: 'proposer', round: 1, messages: [
        { kind: 'idea', text: 'Block 25 minutes today for it.', refs: ['c1', 'c2'], target: null, why: 'Protected time closes it.',
          risk: 'It may move another meeting.', supported: null, verdict: null, rank: null }] },
      { agentId: 'evidence-verifier', agentName: 'Evidence verifier', function: 'verifier', round: 1, messages: [
        { kind: 'check', text: 'The cards support it.', refs: ['c1'], target: 'i1', why: null, risk: null, supported: true, verdict: null, rank: null }] },
      { agentId: 'twin-decider', agentName: 'Twin decider', function: 'decider', round: 1, messages: [
        { kind: 'decision', text: 'Holds without touching commitments.', refs: [], target: 'i1', why: null, risk: null,
          supported: null, verdict: 'surface', rank: 1 }] }
    ],
    counts: { calls: 5, tokens: 9120, evidenceDiscards: 1, sanitizationDiscards: 2, schemaDiscards: 0 },
    cards: [{ ref: 'c1', key: CARD }, { ref: 'c2', key: CARD_2 }],
    model: 'scripted-room-model', generatedAt: '2026-12-23T08:00:00+00:00', stoppedBy: 'none', errorCode: null, partial: false,
    usage: usage(7), cardsSent: 2, label: 'AI', ...over
  };
}

type Reply = { status: number; body: unknown };

export function fakeRoomServer() {
  const server = {
    consent: false,
    configured: true,
    calls: [] as { method: string; url: URL; body: Record<string, unknown> | null; headers: Record<string, string>; init: RequestInit }[],
    nextEstimate: null as Reply | null,
    nextRun: null as Reply | null,
    gate: null as Promise<void> | null,
    started: null as (() => void) | null
  };
  const reply = (r: Reply): Response => ({
    ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body
  } as unknown as Response);

  const fetcher = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
    server.calls.push({ method, url, body, headers: (init.headers ?? {}) as Record<string, string>, init });
    server.started?.();
    if (server.gate) await server.gate;
    if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    const path = url.pathname;
    if (path === '/api/v1/agents/room/estimate') {
      if (server.nextEstimate) return reply(server.nextEstimate);
      return reply({ status: 200, body: estimateBody({ consentRequired: !server.consent }) });
    }
    if (path === '/api/v1/agents/room' && method === 'POST') {
      if (server.nextRun) return reply(server.nextRun);
      if (!server.consent) return reply({ status: 403, body: { error: 'agents_consent_required' } });
      return reply({ status: 200, body: outcomeBody() });
    }
    if (path === '/api/v1/consents' && method === 'POST') {
      server.consent = true;
      return reply({ status: 201, body: { id: '11111111-1111-4111-8111-111111111111', source: body?.source, purpose: body?.purpose,
        policyVersion: body?.policyVersion, grantedAt: '2026-12-23T08:00:00Z', expiresAt: '2027-01-22T08:00:00Z', revokedAt: null, active: true } });
    }
    if (path === '/api/v1/assistant')
      return reply({ status: 200, body: { configured: server.configured, model: 'scripted-room-model', host: 'llm.example.test' } });
    return reply({ status: 404, body: { error: 'not_found' } });
  });
  return { server, fetcher };
}

export const failure = (status: number, error: string, extra: Record<string, unknown> = {}): Reply =>
  ({ status, body: { error, ...extra } });

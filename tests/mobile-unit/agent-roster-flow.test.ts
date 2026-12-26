import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryApi } from '../../src/mobile/src/services/memoryApi';
import { bootAgents, dismissRosterAgent, type AgentEvents } from '../../src/mobile/src/services/rosterSession';
import type { AgentVoice } from '../../src/mobile/src/services/agentVoices';
import { avatarsLookAlike, seededRandom } from '../../src/mobile/src/services/brickAvatar';
import type { RosterLineDto } from '../../src/mobile/src/services/agentRoster';
import type { TodayDto, TodayItemDto, WorkItemKind } from '../../src/mobile/src/services/memoryApi';
import { fakeRosterServer } from './roster-server';

const cfg = { issuer: 'http://localhost:8081/realms/tao', clientId: 'tao-web', apiBaseUrl: 'http://localhost:8080' };
afterEach(() => vi.unstubAllGlobals());

const ACCOUNT = '00000000000000000000000000000d30';
const NOW = new Date('2026-12-26T09:00:00Z');
let counter = 0;
function card(over: Partial<{ kind: WorkItemKind; title: string; priority: number }> = {}): TodayItemDto {
  const n = ++counter;
  const kind = over.kind ?? 'task';
  const key = `microsoft:${ACCOUNT}:${kind}:ext-${n}`;
  return {
    key, priority: over.priority ?? 50, triage: null,
    item: {
      key, provider: 'microsoft', accountId: ACCOUNT, kind, externalId: 'ext-' + n, title: over.title ?? 'Card ' + n,
      detail: null, counterpart: null, startsAt: null, endsAt: null, dueAt: null, important: false, unread: false, webLink: null
    }
  };
}
const deck = (...items: TodayItemDto[]): TodayDto => ({ from: '2026-12-24T00:00:00Z', to: '2026-12-27T00:00:00Z', items, accounts: [] });

/** The chat, reduced to what the roster tells it: what is shown, which line arrives when, what is dropped, and the fallback. */
function screen() {
  const log: string[] = [];
  const shown: AgentVoice[] = [];
  const lines: Record<string, RosterLineDto> = {};
  const dropped: string[] = [];
  const fallbacks: string[] = [];
  const events: AgentEvents = {
    deck: () => { log.push('deck'); },
    agents: (voices, source) => { log.push('agents:' + source + ':' + voices.length); shown.push(...voices); },
    line: (id, line) => { log.push('line:' + id); lines[id] = line; },
    drop: ids => { log.push('drop:' + ids.length); dropped.push(...ids); },
    fallback: reason => { log.push('fallback:' + reason); fallbacks.push(reason); }
  };
  return { log, shown, lines, dropped, fallbacks, events };
}

function setup(opts: { cards?: TodayItemDto[]; consent?: boolean } = {}) {
  const fake = fakeRosterServer();
  vi.stubGlobal('fetch', fake.fetcher);
  const api = new MemoryApi(cfg, async () => 'synthetic-access-token');
  const cards = opts.cards ?? [card({ priority: 90, title: 'Offerta', kind: 'mail' }), card({ priority: 80, title: 'Rinnovo' }), card({ priority: 70, kind: 'event', title: 'Riunione' })];
  for (const c of cards) fake.server.snapshot.add(c.key);
  fake.server.consent = opts.consent ?? true;
  return { ...fake, api, cards, today: deck(...cards) };
}
const base = (s: ReturnType<typeof setup>, ui: ReturnType<typeof screen>, over: Partial<Parameters<typeof bootAgents>[0]> = {}) => ({
  loadDeck: async () => s.today, api: s.api, mode: 'roster' as const, alive: () => true, events: ui.events, now: NOW,
  random: seededRandom('roster'), tried: new Set<string>(), ...over
});

describe('with the consent in force: the first time', () => {
  it('reads the roster, makes an agent for each of the first three open cards one at a time, shows them and then writes their lines one at a time', async () => {
    const s = setup(), ui = screen();
    await bootAgents(base(s, ui));
    // The roster was read first, then the three agents were made, one after the other.
    expect(s.server.agentCalls().slice(0, 4).map(c => c.method + ' ' + c.path)).toEqual(
      ['GET /api/v1/agents', 'POST /api/v1/agents', 'POST /api/v1/agents', 'POST /api/v1/agents']);
    expect(s.server.mine().map(a => a.key)).toEqual(s.cards.map(c => c.key));
    expect(s.server.maxInFlight).toBe(1);
    // They are on the screen with the fixed phrase (a reminder, not AI) before the model has written anything.
    expect(ui.log.slice(0, 2)).toEqual(['deck', 'agents:roster:3']);
    expect(ui.shown.map(v => v.origin)).toEqual(['reminder', 'reminder', 'reminder']);
    expect(ui.shown.map(v => v.subject.title)).toEqual(['Offerta', 'Rinnovo', 'Riunione']);
    // Then the lines, one request at a time, one per agent, in the order of the cards.
    expect(s.server.lineCalls()).toHaveLength(3);
    expect(s.server.maxInFlight).toBe(1);
    expect(ui.log.slice(2)).toEqual(s.server.mine().map(a => 'line:' + a.id));
    expect(Object.keys(ui.lines)).toEqual(s.server.mine().map(a => a.id));
    expect(s.server.modelCalls).toBe(3);
  });

  it('gives every new agent a random seed of its own, a face that does not look like the others and a name that is not theirs', async () => {
    const s = setup(), ui = screen();
    await bootAgents(base(s, ui));
    const seeds = s.server.mine().map(a => a.seed);
    expect(seeds.every(seed => /^[0-9a-f]{16}$/.test(seed))).toBe(true);
    expect(new Set(seeds).size).toBe(3);
    for (let a = 0; a < seeds.length; a++) for (let b = a + 1; b < seeds.length; b++) expect(avatarsLookAlike(seeds[a], seeds[b])).toBe(false);
    expect(new Set(ui.shown.map(v => v.name)).size).toBe(3);
    // The seed shows nothing of the card it was made for.
    for (const c of s.cards) for (const seed of seeds) expect(c.key).not.toContain(seed);
  });

  it('sends the card by its key, in the body only; the title and the text of a card never go to the server by this road', async () => {
    const s = setup(), ui = screen();
    await bootAgents(base(s, ui));
    for (const call of s.server.createCalls()) {
      expect(Object.keys(call.body!).sort()).toEqual(['from', 'key', 'seed', 'to']);
      expect(call.url.search).toBe('');
    }
    for (const call of s.server.lineCalls()) expect(Object.keys(call.body!).sort()).toEqual(['from', 'language', 'timeZone', 'to']);
    for (const call of s.server.agentCalls()) for (const c of s.cards) {
      expect(call.url.href).not.toContain(c.key);
      expect(JSON.stringify(call.body ?? {})).not.toContain(c.item.title);
    }
  });

  it('shows the line the model wrote with the AI label only once it has arrived, and the fixed phrase until then', async () => {
    const s = setup(), ui = screen();
    await bootAgents(base(s, ui));
    expect(ui.shown.every(v => v.origin === 'reminder')).toBe(true);
    for (const agent of s.server.mine()) expect(ui.lines[agent.id]).toEqual({ text: 'Riga di ' + agent.seed.slice(0, 4), at: NOW.toISOString() });
  });

  it('makes at most as many agents as there are open cards, and none when nothing is open', async () => {
    const s = setup({ cards: [card({ title: 'Una sola' })] }), ui = screen();
    await bootAgents(base(s, ui));
    expect(s.server.mine()).toHaveLength(1);
    const empty = setup({ cards: [] }), quiet = screen();
    await bootAgents(base(empty, quiet));
    expect(empty.server.createCalls()).toEqual([]);
    expect(quiet.log).toEqual(['deck']);
  });
});

describe('with the consent in force: the next time', () => {
  it('shows the agents that were there, the same faces and names, and asks for nothing new while their lines are of today', async () => {
    const s = setup(), first = screen();
    await bootAgents(base(s, first));
    const seeds = s.server.mine().map(a => a.seed);
    s.server.calls.length = 0;
    const second = screen();
    await bootAgents(base(s, second, { tried: new Set<string>() }));
    expect(s.server.agentCalls().map(c => c.method + ' ' + c.path)).toEqual(['GET /api/v1/agents']);
    expect(second.shown.map(v => v.seed)).toEqual(seeds);
    expect(second.shown.map(v => v.name)).toEqual(first.shown.map(v => v.name));
    // Their line of today is already there: it is shown as the model's, at once.
    expect(second.shown.map(v => v.origin)).toEqual(['ai', 'ai', 'ai']);
    expect(second.log).toEqual(['deck', 'agents:roster:3']);
    expect(s.server.modelCalls).toBe(3);
  });

  it('asks for a new line the next UTC day, and shows the fixed phrase until it comes', async () => {
    const s = setup(), first = screen();
    await bootAgents(base(s, first));
    s.server.now = new Date('2026-12-27T07:00:00Z');
    s.server.calls.length = 0;
    const tomorrow = screen();
    await bootAgents(base(s, tomorrow, { now: s.server.now }));
    expect(tomorrow.shown.map(v => v.origin)).toEqual(['reminder', 'reminder', 'reminder']);
    expect(s.server.lineCalls()).toHaveLength(3);
    expect(Object.keys(tomorrow.lines)).toHaveLength(3);
    expect(s.server.modelCalls).toBe(6);
  });

  it('asks for a line at most once per agent in a session, even if it is run again', async () => {
    const s = setup(), ui = screen();
    const tried = new Set<string>();
    s.server.model = 'rejected';
    await bootAgents(base(s, ui, { tried }));
    expect(s.server.lineCalls()).toHaveLength(3);
    s.server.calls.length = 0;
    await bootAgents(base(s, screen(), { tried }));
    expect(s.server.lineCalls()).toEqual([]);
  });

  it('retires the agent whose card is no longer open, and only that one', async () => {
    const s = setup(), first = screen();
    await bootAgents(base(s, first));
    const [kept, closed] = [s.cards[0], s.cards[1]];
    const later = deck(s.cards[0], s.cards[2], card({ priority: 60, title: 'Nuova' }));
    expect(later.items.map(i => i.key)).not.toContain(closed.key);
    for (const c of later.items) s.server.snapshot.add(c.key);
    s.server.calls.length = 0;
    const ui = screen();
    await bootAgents(base(s, ui, { loadDeck: async () => later }));
    const gone = s.server.agents.find(a => a.key === closed.key);
    expect(gone).toBeUndefined();
    expect(s.server.deleteCalls().map(c => c.path)).toHaveLength(1);
    expect(s.server.mine().map(a => a.key)).toContain(kept.key);
    expect(s.server.mine().map(a => a.key)).toHaveLength(3);
    expect(ui.shown.map(v => v.subject.title)).toEqual(['Offerta', 'Riunione', 'Nuova']);
  });

  it('makes no second agent for a card that already has one, and keeps an agent on an open card it does not show', async () => {
    const many = [1, 2, 3, 4].map(n => card({ priority: 100 - n, title: 'C' + n }));
    const s = setup({ cards: many }), ui = screen();
    for (const c of many) s.server.seedAgent(c.key);
    await bootAgents(base(s, ui));
    expect(s.server.createCalls()).toEqual([]);
    expect(s.server.deleteCalls()).toEqual([]);
    expect(ui.shown).toHaveLength(3);
    expect(s.server.mine()).toHaveLength(4);
  });

  it('never goes past the maximum the server announced', async () => {
    const s = setup(), ui = screen();
    s.server.max = 2;
    await bootAgents(base(s, ui));
    expect(s.server.mine()).toHaveLength(2);
    expect(ui.shown).toHaveLength(2);
  });

  it('makes no new agent for a card the user sent away in this session', async () => {
    const s = setup(), ui = screen();
    await bootAgents(base(s, ui, { skip: new Set([s.cards[0].key]) }));
    expect(s.server.mine().map(a => a.key)).toEqual([s.cards[1].key, s.cards[2].key]);
    expect(ui.shown.map(v => v.subject.title)).toEqual(['Rinnovo', 'Riunione']);
  });
});

describe('when the deck does not load', () => {
  it('deletes nothing, makes nothing and shows nothing: not even a request to /agents', async () => {
    const s = setup(), ui = screen();
    for (const c of s.cards) s.server.seedAgent(c.key);
    s.server.seedAgent('microsoft:acct:task:long-gone');
    await bootAgents(base(s, ui, { loadDeck: async () => { throw new Error('today is down'); } }));
    expect(s.server.calls).toEqual([]);
    expect(s.server.mine()).toHaveLength(4);
    expect(ui.log).toEqual([]);
  });
});

describe('when the server cannot be used for the roster', () => {
  it('goes back to the agents of the session and says the consent is gone, when the list answers 403 roster_consent_required', async () => {
    const s = setup({ consent: false }), ui = screen();
    await bootAgents(base(s, ui));
    expect(ui.fallbacks).toEqual(['consent']);
    expect(ui.log).toEqual(['deck', 'fallback:consent', 'agents:session:3']);
    expect(ui.shown.every(v => v.agentId === undefined && v.origin === 'reminder')).toBe(true);
    expect(s.server.agentCalls().map(c => c.method + ' ' + c.path)).toEqual(['GET /api/v1/agents']);
  });

  it('goes back to the agents of the session without a word when the server cannot be reached or answers badly', async () => {
    const s = setup(), ui = screen();
    s.server.fault(c => c.path === '/api/v1/agents' && c.method === 'GET', 'drop-before');
    await bootAgents(base(s, ui));
    expect(ui.log).toEqual(['deck', 'fallback:unavailable', 'agents:session:3']);
    expect(s.server.createCalls()).toEqual([]);
    const bad = setup(), quiet = screen();
    bad.server.fault(c => c.path === '/api/v1/agents', { status: 200, body: { nope: true } });
    await bootAgents(base(bad, quiet));
    expect(quiet.log).toEqual(['deck', 'fallback:unavailable', 'agents:session:3']);
  });

  it('takes the agents off the screen and goes back to the session when the consent is revoked while the lines are being written', async () => {
    const s = setup(), ui = screen();
    s.server.fault(c => c.path.endsWith('/line'), { status: 403, error: 'roster_consent_required' });
    await bootAgents(base(s, ui));
    expect(ui.log).toEqual(['deck', 'agents:roster:3', 'fallback:consent', 'drop:3', 'agents:session:3']);
    expect(ui.dropped).toHaveLength(3);
    expect(s.server.lineCalls()).toHaveLength(1);
  });

  it('stops making agents at the limit, keeps what it has and does not say anything', async () => {
    const s = setup(), ui = screen();
    s.server.fault(c => c.method === 'POST' && c.path === '/api/v1/agents', { status: 409, error: 'agent_limit' }, 99);
    s.server.seedAgent(s.cards[0].key);
    await bootAgents(base(s, ui));
    expect(s.server.createCalls()).toHaveLength(1);
    expect(ui.shown.map(v => v.subject.title)).toEqual(['Offerta']);
    expect(ui.fallbacks).toEqual([]);
  });

  it('skips a card the server no longer has and makes the agent for the next one', async () => {
    const s = setup(), ui = screen();
    s.server.snapshot.delete(s.cards[0].key);
    await bootAgents(base(s, ui));
    expect(s.server.createCalls()).toHaveLength(3);
    expect(s.server.mine().map(a => a.key)).toEqual([s.cards[1].key, s.cards[2].key]);
    expect(ui.shown.map(v => v.subject.title)).toEqual(['Rinnovo', 'Riunione']);
  });

  it('stops making agents when the network fails, and shows the ones it already has', async () => {
    const s = setup(), ui = screen();
    s.server.seedAgent(s.cards[0].key);
    s.server.fault(c => c.method === 'POST' && c.path === '/api/v1/agents', 'drop-before', 99);
    await bootAgents(base(s, ui));
    expect(s.server.createCalls()).toHaveLength(1);
    expect(ui.shown.map(v => v.subject.title)).toEqual(['Offerta']);
  });
});

describe('when the model cannot write the lines', () => {
  it.each([
    ['is not configured', 'not-configured' as const],
    ['has no budget left', 'budget' as const],
    ['is down', 'down' as const]
  ])('stops asking at the first refusal and leaves the fixed phrases, without any error, when the model %s', async (_name, model) => {
    const s = setup(), ui = screen();
    s.server.model = model;
    await bootAgents(base(s, ui));
    expect(s.server.lineCalls()).toHaveLength(1);
    expect(ui.lines).toEqual({});
    expect(ui.shown.every(v => v.origin === 'reminder')).toBe(true);
    expect(ui.log).toEqual(['deck', 'agents:roster:3']);
  });

  it('goes on with the next agent when the line of one was refused (it pointed out of Tao): the other lines are written', async () => {
    const s = setup(), ui = screen();
    s.server.fault(c => c.path.endsWith('/line'), { status: 502, error: 'line_rejected' }, 1);
    await bootAgents(base(s, ui));
    expect(s.server.lineCalls()).toHaveLength(3);
    expect(Object.keys(ui.lines)).toHaveLength(2);
    expect(ui.dropped).toEqual([]);
  });

  it('hides an agent whose card has left the snapshot (it rests) and goes on', async () => {
    const s = setup(), ui = screen();
    // The deck said the card was open, but the snapshot the server reads now no longer has it.
    for (const c of s.cards) s.server.seedAgent(c.key);
    s.server.snapshot.delete(s.cards[1].key);
    await bootAgents(base(s, ui));
    expect(ui.dropped).toEqual([s.server.mine()[1].id]);
    expect(Object.keys(ui.lines)).toEqual([s.server.mine()[0].id, s.server.mine()[2].id]);
    // The agent is not deleted: it rests.
    expect(s.server.deleteCalls()).toEqual([]);
  });

  it('hides an agent that was deleted elsewhere and goes on', async () => {
    const s = setup(), ui = screen();
    const agents = s.cards.map(c => s.server.seedAgent(c.key));
    s.server.fault(c => c.path === `/api/v1/agents/${agents[0].id}/line`, { status: 404, error: 'agent_not_found' });
    await bootAgents(base(s, ui));
    expect(ui.dropped).toEqual([agents[0].id]);
    expect(Object.keys(ui.lines)).toEqual([agents[1].id, agents[2].id]);
  });

  it('does not take as the model\'s a line that is not of today when the server did not just write it', async () => {
    const s = setup(), ui = screen();
    const agents = s.cards.map(c => s.server.seedAgent(c.key));
    // The server answers "not refreshed" with the line of yesterday (another request holds the claim): nothing to show.
    s.server.fault(c => c.path === `/api/v1/agents/${agents[0].id}/line`, {
      status: 200, body: { agent: { ...agents[0], owner: undefined, line: { text: 'Di ieri.', at: '2026-12-25T10:00:00Z' } }, refreshed: false }
    });
    await bootAgents(base(s, ui));
    expect(ui.lines[agents[0].id]).toBeUndefined();
    expect(Object.keys(ui.lines)).toHaveLength(2);
  });
});

describe('without the consent, and in the demo', () => {
  it('is the session as before: the agents of the deck, with the fixed phrases, and no request to /agents at all', async () => {
    const s = setup({ consent: false }), ui = screen();
    await bootAgents(base(s, ui, { mode: 'session' }));
    expect(ui.log).toEqual(['deck', 'agents:session:3']);
    expect(ui.shown.every(v => v.origin === 'reminder' && v.agentId === undefined)).toBe(true);
    expect(s.server.calls).toEqual([]);
  });

  it('is simulated in the demo and makes no request at all: no /agents, no /consents', async () => {
    const s = setup(), ui = screen();
    await bootAgents(base(s, ui, { mode: 'demo', api: null }));
    expect(ui.log).toEqual(['deck', 'agents:session:3']);
    expect(ui.shown.every(v => v.origin === 'simulated')).toBe(true);
    expect(s.fetcher).not.toHaveBeenCalled();
  });
});

describe('when the session that asked is over', () => {
  it('says nothing and asks nothing when it ended while the deck was loading', async () => {
    const s = setup(), ui = screen();
    let open = true;
    await bootAgents(base(s, ui, { alive: () => open, loadDeck: async () => { open = false; return s.today; } }));
    expect(ui.log).toEqual([]);
    expect(s.server.calls).toEqual([]);
  });

  it('stops at once when it ended while the roster was being read: nothing is made, shown or written afterwards', async () => {
    const s = setup(), ui = screen();
    let alive = true;
    s.server.gate = new Promise<void>(resolve => { setTimeout(() => { alive = false; resolve(); }, 0); });
    await bootAgents(base(s, ui, { alive: () => alive }));
    expect(ui.log).toEqual(['deck']);
    expect(s.server.agentCalls().map(c => c.method)).toEqual(['GET']);
    expect(s.server.mine()).toEqual([]);
  });
});

describe('sending an agent away', () => {
  it('deletes the agent on the server and says it is done', async () => {
    const s = setup();
    const agent = s.server.seedAgent(s.cards[0].key);
    expect(await dismissRosterAgent(s.api, agent.id)).toBe('done');
    expect(s.server.mine()).toEqual([]);
    expect(s.server.deleteCalls().map(c => c.path)).toEqual([`/api/v1/agents/${agent.id}`]);
  });

  it('takes an agent that is not there (deleted elsewhere) as done: the aim is that it is gone', async () => {
    const s = setup();
    expect(await dismissRosterAgent(s.api, '00000000-0000-4000-8000-0000000000ee')).toBe('done');
  });

  it('says it failed when the server could not be reached, so that the card can come back and the person can try again', async () => {
    const s = setup();
    const agent = s.server.seedAgent(s.cards[0].key);
    s.server.fault(c => c.method === 'DELETE', 'drop-before');
    expect(await dismissRosterAgent(s.api, agent.id)).toBe('failed');
    expect(s.server.mine()).toHaveLength(1);
    s.server.fault(c => c.method === 'DELETE', { status: 500 });
    expect(await dismissRosterAgent(s.api, agent.id)).toBe('failed');
  });

  it('works without the consent: one can always delete', async () => {
    const s = setup({ consent: false });
    const agent = s.server.seedAgent(s.cards[0].key);
    expect(await dismissRosterAgent(s.api, agent.id)).toBe('done');
    expect(s.server.mine()).toEqual([]);
  });
});

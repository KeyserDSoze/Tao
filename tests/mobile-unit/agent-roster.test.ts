import { describe, expect, it } from 'vitest';
import {
  ROSTER_LIMITS, ROSTER_PURPOSE, ROSTER_SOURCE, activeRosterGrant, lineIsFresh, orderByDeck, parseRosterAgent, parseRosterLine,
  parseRosterList, planRoster, rosterFailure, rosterRequest, type OpenCard, type RosterAgentDto
} from '../../src/mobile/src/services/agentRoster';
import { CloudApiError, type ConsentDto } from '../../src/mobile/src/services/memoryApi';

const ID = '5d0b8c1e-6a7f-4c2e-9d34-0123456789ab';
const agentBody = (over: Record<string, unknown> = {}) => ({
  id: ID, seed: '0123456789abcdef', kind: 'task', key: 'microsoft:acct:task:one', createdAt: '2026-12-26T08:00:00Z',
  updatedAt: '2026-12-26T08:00:00Z', ...over
});
const agent = (n: number, key: string, over: Partial<RosterAgentDto> = {}): RosterAgentDto => ({
  id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`, seed: n.toString(16).padStart(16, '0'), kind: 'task', key,
  createdAt: `2026-12-2${n}T08:00:00Z`, updatedAt: `2026-12-2${n}T08:00:00Z`, ...over
});
const card = (key: string, kind: OpenCard['kind'] = 'task'): OpenCard => ({ key, kind });

describe('the purpose of the roster', () => {
  it('is its own purpose of the assistant source, as the contract says', () => {
    expect(ROSTER_PURPOSE).toBe('assistant.roster');
    expect(ROSTER_SOURCE).toBe('assistant');
  });

  it('is found among the grants only when it is active, for the assistant source and this purpose', () => {
    const grant = (over: Record<string, unknown>): ConsentDto => ({
      id: 'g', source: 'assistant', purpose: 'assistant.roster', policyVersion: 'roster-v1', grantedAt: '', expiresAt: '',
      revokedAt: null, active: true, ...over
    });
    expect(activeRosterGrant([grant({})])?.id).toBe('g');
    expect(activeRosterGrant([grant({ active: false })])).toBeNull();
    expect(activeRosterGrant([grant({ purpose: 'assistant.agents' })])).toBeNull();
    expect(activeRosterGrant([grant({ purpose: 'assistant.conversations' })])).toBeNull();
    expect(activeRosterGrant([grant({ source: 'manual' })])).toBeNull();
    expect(activeRosterGrant([])).toBeNull();
  });
});

describe('the reader of an agent', () => {
  it('takes what the contract says and keeps nothing else', () => {
    const read = parseRosterAgent(agentBody({ extra: 'ignored', owner: 'someone' }));
    expect(read).toEqual({
      id: ID, seed: '0123456789abcdef', kind: 'task', key: 'microsoft:acct:task:one', createdAt: '2026-12-26T08:00:00Z',
      updatedAt: '2026-12-26T08:00:00Z'
    });
  });

  it('reads the line when there is one, and an absent or null line as no line', () => {
    expect(parseRosterAgent(agentBody({ line: { text: 'Rispondi entro le 17.', at: '2026-12-26T08:30:00Z' } }))?.line)
      .toEqual({ text: 'Rispondi entro le 17.', at: '2026-12-26T08:30:00Z' });
    expect(parseRosterAgent(agentBody())).not.toHaveProperty('line');
    expect(parseRosterAgent(agentBody({ line: null }))).not.toHaveProperty('line');
  });

  it.each([
    ['not an object', 'x'], ['null', null], ['an array', []],
    ['an id that is not a uuid', agentBody({ id: 'not-a-uuid' })],
    ['no id', agentBody({ id: undefined })],
    ['a seed in capitals', agentBody({ seed: '0123456789ABCDEF' })],
    ['a seed that is too short', agentBody({ seed: '0123' })],
    ['a seed that is too long', agentBody({ seed: '0123456789abcdef0' })],
    ['a seed that is not hex', agentBody({ seed: 'ghijklmnopqrstuv' })],
    ['a kind the app does not know', agentBody({ kind: 'note' })],
    ['an empty key', agentBody({ key: '' })],
    ['a key that is not text', agentBody({ key: 5 })],
    ['a key longer than the server accepts', agentBody({ key: 'k'.repeat(513) })],
    ['a creation date that is not a date', agentBody({ createdAt: 'yesterday' })],
    ['no update date', agentBody({ updatedAt: undefined })],
    ['a line that is not an object', agentBody({ line: 'Ciao' })],
    ['a line without text', agentBody({ line: { at: '2026-12-26T08:30:00Z' } })],
    ['a line whose text is not text', agentBody({ line: { text: 5, at: '2026-12-26T08:30:00Z' } })],
    ['a line without a date', agentBody({ line: { text: 'Ciao' } })],
    ['a line with a date that is not a date', agentBody({ line: { text: 'Ciao', at: 'today' } })]
  ])('is refused whole when it has %s', (_name, body) => expect(parseRosterAgent(body)).toBeNull());

  it('cleans the text of the line like any other text from the model: no link, no hidden characters, one line, at most 160', () => {
    const hostile = 'Vedi https://evil.example/x o www.evil.example\u202E e mailto:a@b.it\u200B\nsecond line ' + 'x'.repeat(400);
    const line = parseRosterAgent(agentBody({ line: { text: hostile, at: '2026-12-26T08:30:00Z' } }))!.line!;
    expect(line.text).not.toMatch(/https?:|www\.|mailto:/i);
    expect(line.text).not.toMatch(/[\u202A-\u202E\u200B]/);
    expect(line.text).not.toMatch(/[\r\n]/);
    expect(line.text.length).toBeLessThanOrEqual(ROSTER_LIMITS.line);
    expect(line.text.endsWith('…')).toBe(true);
  });

  it('does not touch a line that holds no link, and keeps the letters of any language', () => {
    for (const text of ['Chiedi il preventivo a Marco.', 'اتصل بالعميل قبل الظهر', '今日中に返信する', 'نامه را پیش از ظهر بفرست'])
      expect(parseRosterAgent(agentBody({ line: { text, at: '2026-12-26T08:30:00Z' } }))!.line!.text).toBe(text);
  });

  it('drops a line that is nothing once it is cleaned (the agent stays, as if it had no line)', () => {
    const read = parseRosterAgent(agentBody({ line: { text: '\u200B\u202E  ', at: '2026-12-26T08:30:00Z' } }));
    expect(read).not.toBeNull();
    expect(read).not.toHaveProperty('line');
  });
});

describe('the reader of the roster', () => {
  it('takes the agents and the most the server allows', () => {
    const list = parseRosterList({ items: [agentBody(), agentBody({ id: '5d0b8c1e-6a7f-4c2e-9d34-0123456789ac', key: 'k2' })], max: 5 });
    expect(list?.max).toBe(5);
    expect(list?.items.map(a => a.key)).toEqual(['microsoft:acct:task:one', 'k2']);
    expect(parseRosterList({ items: [], max: 5 })).toEqual({ items: [], max: 5 });
  });

  it('refuses the whole list when one agent is malformed: no list with a hole in it', () => {
    expect(parseRosterList({ items: [agentBody(), agentBody({ id: '5d0b8c1e-6a7f-4c2e-9d34-0123456789ac', seed: 'zz' })], max: 5 })).toBeNull();
  });

  it.each([
    ['no items', { max: 5 }], ['items that are not a list', { items: 'x', max: 5 }], ['no max', { items: [] }],
    ['a max that is not a number', { items: [], max: '5' }], ['a negative max', { items: [], max: -1 }],
    ['a max with decimals', { items: [], max: 2.5 }], ['not an object', []], ['null', null]
  ])('refuses a reply with %s', (_name, body) => expect(parseRosterList(body)).toBeNull());

  it('refuses two agents with the same id, and a list far longer than any roster', () => {
    expect(parseRosterList({ items: [agentBody(), agentBody()], max: 5 })).toBeNull();
    const many = Array.from({ length: 60 }, (_, i) => agentBody({ id: `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}` }));
    expect(parseRosterList({ items: many, max: 5 })).toBeNull();
  });
});

describe('the reader of the reply to a line', () => {
  it('takes the agent and whether the model has just written the line', () => {
    const body = { agent: agentBody({ line: { text: 'Prepara le slide.', at: '2026-12-26T09:00:00Z' } }), refreshed: true };
    expect(parseRosterLine(body)).toMatchObject({ refreshed: true, agent: { id: ID, line: { text: 'Prepara le slide.' } } });
    expect(parseRosterLine({ agent: agentBody(), refreshed: false })).toMatchObject({ refreshed: false });
  });

  it.each([
    ['no agent', { refreshed: true }], ['a malformed agent', { agent: agentBody({ seed: 'x' }), refreshed: true }],
    ['no refreshed flag', { agent: agentBody() }], ['a refreshed flag that is not a boolean', { agent: agentBody(), refreshed: 'yes' }],
    ['null', null]
  ])('is refused with %s', (_name, body) => expect(parseRosterLine(body)).toBeNull());
});

describe('what the server answered, as the app understands it', () => {
  const failure = (status: number, code?: string) => rosterFailure(new CloudApiError('x', status, code));

  it('maps the stable codes of the contract', () => {
    expect(failure(403, 'roster_consent_required')).toBe('consent');
    expect(failure(409, 'agent_limit')).toBe('limit');
    expect(failure(404, 'card_not_found')).toBe('card-gone');
    expect(failure(404, 'agent_not_found')).toBe('agent-gone');
    expect(failure(409, 'assistant_not_configured')).toBe('unavailable');
    expect(failure(429, 'assistant_budget_exceeded')).toBe('unavailable');
    expect(failure(429)).toBe('unavailable');
    expect(failure(502, 'line_rejected')).toBe('rejected');
    expect(failure(502, 'model_error')).toBe('unavailable');
    expect(failure(502, 'model_unreachable')).toBe('unavailable');
  });

  it('takes the network and the server errors as transient, and a sign-out as a sign-out', () => {
    expect(failure(0)).toBe('transient');
    expect(failure(500)).toBe('transient');
    expect(failure(503, 'whatever')).toBe('transient');
    expect(rosterFailure(new TypeError('fetch failed'))).toBe('transient');
    expect(rosterFailure(new SyntaxError('no body'))).toBe('transient');
    expect(failure(401)).toBe('signed-out');
  });

  it('takes what it does not know as invalid, never as a consent that is gone', () => {
    expect(failure(400, 'invalid_seed')).toBe('invalid');
    expect(failure(400, 'invalid_item')).toBe('invalid');
    expect(failure(403)).toBe('invalid');
    expect(failure(403, 'conversations_consent_required')).toBe('invalid');
    expect(failure(502, 'invalid_response')).toBe('invalid');
  });
});

describe('when a line is fresh', () => {
  const now = new Date('2026-12-26T10:00:00Z');

  it('is the same UTC day as now, whatever the hour', () => {
    expect(lineIsFresh({ at: '2026-12-26T00:00:00Z' }, now)).toBe(true);
    expect(lineIsFresh({ at: '2026-12-26T23:59:59.999Z' }, now)).toBe(true);
    expect(lineIsFresh({ at: '2026-12-26T09:00:00Z' }, new Date('2026-12-26T23:59:59Z'))).toBe(true);
  });

  it('is not when it is of another day, so a new one is asked for', () => {
    expect(lineIsFresh({ at: '2026-12-25T23:59:59Z' }, now)).toBe(false);
    expect(lineIsFresh({ at: '2026-12-27T00:00:00Z' }, now)).toBe(false);
    expect(lineIsFresh({ at: '2026-12-26T23:30:00Z' }, new Date('2026-12-27T00:30:00Z'))).toBe(false);
  });

  it('counts the day in UTC, not in the time zone of the device', () => {
    // 2026-12-26 23:30 at -02:00 is 2026-12-27 01:30 UTC: the next UTC day.
    expect(lineIsFresh({ at: '2026-12-26T23:30:00-02:00' }, new Date('2026-12-27T08:00:00Z'))).toBe(true);
    expect(lineIsFresh({ at: '2026-12-26T23:30:00-02:00' }, new Date('2026-12-26T08:00:00Z'))).toBe(false);
  });

  it('is not when there is no line, or the date cannot be read', () => {
    expect(lineIsFresh(undefined, now)).toBe(false);
    expect(lineIsFresh({ at: 'x' }, now)).toBe(false);
  });
});

describe('the plan of the roster', () => {
  const a = agent(1, 'k:a'), b = agent(2, 'k:b'), c = agent(3, 'k:c'), d = agent(4, 'k:d'), e = agent(5, 'k:e');
  const base = { serverMax: 5 };

  it('shows the agents whose card is open, in the order of the deck, at most three', () => {
    const plan = planRoster({ ...base, open: [card('k:c'), card('k:a'), card('k:b'), card('k:d')], agents: [a, b, c, d] });
    expect(plan.show.map(x => x.key)).toEqual(['k:c', 'k:a', 'k:b']);
    expect(plan.create).toEqual([]);
    expect(plan.retire).toEqual([]);
  });

  it('creates for the first open cards that have no agent, until three are visible', () => {
    const open = [card('k:x'), card('k:a'), card('k:y', 'mail'), card('k:z'), card('k:w')];
    const plan = planRoster({ ...base, open, agents: [a] });
    expect(plan.show.map(x => x.key)).toEqual(['k:a']);
    expect(plan.create).toEqual([card('k:x'), card('k:y', 'mail')]);
  });

  it('creates nothing when three agents are already visible, and nothing when there are no open cards', () => {
    expect(planRoster({ ...base, open: [card('k:a'), card('k:b'), card('k:c'), card('k:n')], agents: [a, b, c] }).create).toEqual([]);
    expect(planRoster({ ...base, open: [], agents: [] })).toEqual({ show: [], create: [], retire: [] });
  });

  it('retires the agents whose card is no longer open', () => {
    const plan = planRoster({ ...base, open: [card('k:a'), card('k:c')], agents: [a, b, c] });
    expect(plan.retire.map(x => x.key)).toEqual(['k:b']);
    expect(plan.show.map(x => x.key)).toEqual(['k:a', 'k:c']);
  });

  it('retires nothing, shows nothing and creates nothing when the deck did not load', () => {
    expect(planRoster({ ...base, open: null, agents: [a, b, c] })).toEqual({ show: [], create: [], retire: [] });
  });

  it('retires the agents that are gone before counting how many can still be made', () => {
    const full = planRoster({ ...base, open: [card('k:a'), card('k:b'), card('k:c'), card('k:n1'), card('k:n2')], agents: [a, b, c, d, e] });
    expect(full.retire.map(x => x.key)).toEqual(['k:d', 'k:e']);
    expect(full.create).toEqual([]);
    const fewer = planRoster({ ...base, open: [card('k:a'), card('k:n1'), card('k:n2'), card('k:n3')], agents: [a, b, c, d, e] });
    expect(fewer.retire).toHaveLength(4);
    expect(fewer.create.map(x => x.key)).toEqual(['k:n1', 'k:n2']);
  });

  it('never goes past the maximum the server announced, nor the cap of five of the client', () => {
    const open = Array.from({ length: 10 }, (_, i) => card('k:n' + i));
    expect(planRoster({ serverMax: 99, open, agents: [agent(1, 'k:n9')] }).create).toHaveLength(2);
    expect(planRoster({ serverMax: 2, open, agents: [agent(1, 'k:n9')] }).create).toHaveLength(1);
    expect(planRoster({ serverMax: 1, open, agents: [agent(1, 'k:n9')] }).create).toEqual([]);
    expect(planRoster({ serverMax: 0, open, agents: [] }).create).toEqual([]);
    const wide = planRoster({ serverMax: 99, open, agents: [] });
    expect(wide.show.length + wide.create.length).toBeLessThanOrEqual(ROSTER_LIMITS.visible);
    // Four agents that are not on screen (their cards were sent away) still count against the five of the client.
    const sent = [agent(1, 'k:n6'), agent(2, 'k:n7'), agent(3, 'k:n8'), agent(4, 'k:n9')];
    const capped = planRoster({ serverMax: 99, open, agents: sent, skip: new Set(sent.map(x => x.key)) });
    expect(capped.show).toEqual([]);
    expect(capped.create).toHaveLength(ROSTER_LIMITS.agents - sent.length);
  });

  it('gives an open card that already has an agent (even one not shown) no second agent', () => {
    const open = [card('k:a'), card('k:b'), card('k:c'), card('k:d')];
    const plan = planRoster({ ...base, open, agents: [a, b, c, d] });
    expect(plan.create).toEqual([]);
    expect(plan.show.map(x => x.key)).toEqual(['k:a', 'k:b', 'k:c']);
  });

  it('keeps one agent for a card even if the server lists two (the older one), and does not delete the other', () => {
    const older = agent(1, 'k:a'), newer = agent(2, 'k:a');
    const plan = planRoster({ ...base, open: [card('k:a')], agents: [newer, older] });
    expect(plan.show.map(x => x.id)).toEqual([older.id]);
    expect(plan.retire).toEqual([]);
  });

  it('makes no new agent for a card the user sent away in this session, and does not show its agent', () => {
    const plan = planRoster({ ...base, open: [card('k:a'), card('k:b'), card('k:c')], agents: [a], skip: new Set(['k:a', 'k:b']) });
    expect(plan.show).toEqual([]);
    expect(plan.create).toEqual([card('k:c')]);
  });

  it('is the same on every call (no clock, no randomness)', () => {
    const input = { ...base, open: [card('k:a'), card('k:x'), card('k:y')], agents: [b, a] };
    expect(planRoster(input)).toEqual(planRoster(input));
  });

  it('puts agents in the order of the deck, and leaves out the ones whose card is not open', () => {
    expect(orderByDeck([card('k:c'), card('k:a')], [a, b, c]).map(x => x.key)).toEqual(['k:c', 'k:a']);
  });
});

describe('what the app asks of the server about a line', () => {
  it('is the window of the deck, the time zone of the device and the language of the app: never a text', () => {
    const request = rosterRequest(new Date('2026-12-26T10:00:00Z'), 'it');
    expect(Object.keys(request).sort()).toEqual(['from', 'language', 'timeZone', 'to']);
    expect(request.language).toBe('it');
    expect(request.from.getTime()).toBeLessThan(Date.parse('2026-12-26T10:00:00Z'));
    expect(request.to.getTime()).toBeGreaterThan(Date.parse('2026-12-26T10:00:00Z'));
    expect(request.timeZone).toMatch(/^[A-Za-z_]+(\/[A-Za-z_+-]+)*$/);
  });
});

import { describe, expect, it } from 'vitest';
import {
  agentNameOf, buildVoices, openCards, rosterSeed, rosterVoices, voiceSeed, withRosterLine, withSuggestion, MAX_VOICES
} from '../../src/mobile/src/services/agentVoices';
import { avatarsLookAlike, brickAvatar, seededRandom } from '../../src/mobile/src/services/brickAvatar';
import { ROSTER_LIMITS, type RosterAgentDto } from '../../src/mobile/src/services/agentRoster';
import type { TodayDto, TodayItemDto, WorkItemKind } from '../../src/mobile/src/services/memoryApi';
import { setLocale } from '../../src/mobile/src/i18n';

const ACCOUNT = '00000000000000000000000000000d30';
let counter = 0;
function card(over: Partial<{ kind: WorkItemKind; title: string; priority: number; triage: TodayItemDto['triage'] }> = {}): TodayItemDto {
  const n = ++counter;
  const kind = over.kind ?? 'task';
  const key = `microsoft:${ACCOUNT}:${kind}:ext-${n}`;
  return {
    key, priority: over.priority ?? 50, triage: over.triage ?? null,
    item: {
      key, provider: 'microsoft', accountId: ACCOUNT, kind, externalId: 'ext-' + n, title: over.title ?? 'Card ' + n,
      detail: null, counterpart: null, startsAt: null, endsAt: null, dueAt: null, important: false, unread: false, webLink: null
    }
  };
}
const deck = (...items: TodayItemDto[]): TodayDto => ({ from: '2026-12-26T00:00:00Z', to: '2026-12-27T00:00:00Z', items, accounts: [] });

describe('the name of an agent', () => {
  it('comes from the seed alone, is easy to say and does not depend on the language', () => {
    expect(agentNameOf('0123456789abcdef')).toBe(agentNameOf('0123456789abcdef'));
    for (let i = 0; i < 500; i++) expect(agentNameOf(i.toString(16).padStart(16, '0'))).toMatch(/^[A-Z][a-z]{3,8}$/);
  });

  it('is rarely the same for two seeds', () => {
    const names = new Set(Array.from({ length: 2000 }, (_, i) => agentNameOf((i * 2654435761 >>> 0).toString(16).padStart(16, 'a'))));
    expect(names.size).toBeGreaterThan(1900);
  });
});

describe('the seed of an agent that works on a card', () => {
  it('is stable for the same card, opaque (16 hex digits) and shows nothing of the card', () => {
    const key = `google:${ACCOUNT}:mail:AAMkAGI2THVSAAA=`;
    const seed = voiceSeed(key, []);
    expect(seed).toMatch(/^[0-9a-f]{16}$/);
    expect(voiceSeed(key, [])).toBe(seed);
    expect(seed).not.toContain('mail');
  });

  it('gives agents that work side by side figures that do not look alike', () => {
    for (let round = 0; round < 40; round++) {
      const taken: string[] = [];
      for (let i = 0; i < MAX_VOICES; i++) taken.push(voiceSeed(`k:${round}:${i}`, taken));
      for (let a = 0; a < taken.length; a++)
        for (let b = a + 1; b < taken.length; b++) expect(avatarsLookAlike(taken[a], taken[b])).toBe(false);
    }
  });
});

describe('the voices of the agents on the cards of the day', () => {
  it('puts one agent on each of the most important cards that are still open, at most three', () => {
    const first = card({ priority: 90, title: 'First' });
    const second = card({ priority: 80, kind: 'event', title: 'Second' });
    const decided = card({ priority: 99, title: 'Done already', triage: { decision: 'done', decidedAt: '2026-12-26T08:00:00Z', snoozedUntil: null, appliedToSource: false } });
    const third = card({ priority: 70, kind: 'mail', title: 'Third' });
    const fourth = card({ priority: 60, kind: 'chat', title: 'Fourth' });
    const voices = buildVoices(deck(fourth, decided, second, third, first), { demo: false });
    expect(voices.map(v => v.subject.title)).toEqual(['First', 'Second', 'Third']);
    expect(voices.map(v => v.kind)).toEqual(['task', 'event', 'mail']);
    expect(voices.every(v => v.id === 'card:' + v.subject.key)).toBe(true);
  });

  it('leaves out the cards the user already sent away and does not replace them with others', () => {
    const a = card({ priority: 90, title: 'A' });
    const b = card({ priority: 80, title: 'B' });
    const c = card({ priority: 70, title: 'C' });
    const voices = buildVoices(deck(a, b, c), { demo: false, dismissed: new Set(['card:' + b.key]), max: 2 });
    expect(voices.map(v => v.subject.title)).toEqual(['A', 'C']);
  });

  it('says nothing when there is nothing open', () => {
    expect(buildVoices(deck(), { demo: false })).toEqual([]);
  });

  it('is the same on every call: the same cards give the same agents, names and figures', () => {
    const items = [card({ priority: 90 }), card({ priority: 80 }), card({ priority: 70 })];
    expect(buildVoices(deck(...items), { demo: false })).toEqual(buildVoices(deck(...items), { demo: false }));
  });

  it('gives each agent its own name and figure', () => {
    for (let round = 0; round < 30; round++) {
      const voices = buildVoices(deck(card({ priority: 90 }), card({ priority: 80 }), card({ priority: 70 })), { demo: false });
      expect(new Set(voices.map(v => v.name)).size).toBe(voices.length);
      expect(new Set(voices.map(v => brickAvatar(v.seed).head.color)).size).toBe(voices.length);
    }
  });

  it('labels where the line comes from: simulated in the demo, a reminder for a fixed phrase, AI only when the model wrote it', () => {
    const open = card({ priority: 90, title: 'Offerta' });
    const asked = { [open.key]: 'Scrivi tre righe di risposta.' };
    expect(buildVoices(deck(open), { demo: true })[0].origin).toBe('simulated');
    expect(buildVoices(deck(open), { demo: false })[0].origin).toBe('reminder');
    const ai = buildVoices(deck(open), { demo: false, suggestions: asked })[0];
    expect(ai.origin).toBe('ai');
    expect(ai.line).toBe('Scrivi tre righe di risposta.');
    // The demo has no model: a suggestion never turns its line into an AI one.
    expect(buildVoices(deck(open), { demo: true, suggestions: asked })[0].origin).toBe('simulated');
  });

  it('writes the fixed phrase of the kind of card, with the title, in the language of the app', () => {
    const task = buildVoices(deck(card({ kind: 'task', title: 'Rinnovare il dominio' })), { demo: false })[0];
    expect(task.line).toBe('Questa è in sospeso: «Rinnovare il dominio». La guardiamo insieme?');
    const mail = buildVoices(deck(card({ kind: 'mail', title: 'Contratto' })), { demo: false })[0];
    expect(mail.line).toBe('Una mail da guardare: «Contratto».');
    setLocale('en', false);
    try {
      const event = buildVoices(deck(card({ kind: 'event', title: 'Stand-up' })), { demo: false })[0];
      expect(event.line).toBe('Coming up: “Stand-up”. Shall we get ready?');
    } finally {
      setLocale('it', false);
    }
  });

  it('treats the titles and the suggestions as untrusted text: no link, no hidden characters, bounded', () => {
    const hostile = card({ priority: 90, title: 'Vedi https://evil.example/x e www.evil.example \u202Eabc\u200B ' + 'x'.repeat(400) });
    const [voice] = buildVoices(deck(hostile), { demo: false, suggestions: { [hostile.key]: 'Apri mailto:a@b.it o https://evil.example ' + 'y'.repeat(600) } });
    for (const text of [voice.subject.title, voice.line]) {
      expect(text).not.toMatch(/https?:|www\.|mailto:/i);
      expect(text).not.toMatch(/[\u202A-\u202E\u200B]/);
    }
    expect(voice.subject.title.length).toBeLessThanOrEqual(120);
    expect(voice.line.length).toBeLessThanOrEqual(220);
  });

  it('hands the room the titles of the whole deck, so that the agents can name the cards they rest on', () => {
    const a = card({ priority: 90, title: 'A' });
    const b = card({ priority: 10, title: 'B' });
    const [voice] = buildVoices(deck(a, b), { demo: false, max: 1 });
    expect(voice.titles).toEqual({ [a.key]: 'A', [b.key]: 'B' });
  });
});

describe('an agent when the plan of the day writes something for its card', () => {
  const open = card({ priority: 90, title: 'Offerta' });
  const [fixed] = buildVoices(deck(open), { demo: false });

  it('takes the suggestion as its line and says it is AI, and only then', () => {
    expect(fixed.origin).toBe('reminder');
    const asked = withSuggestion(fixed, { [open.key]: 'Scrivi tre righe.' });
    expect(asked).toMatchObject({ line: 'Scrivi tre righe.', origin: 'ai', id: fixed.id, seed: fixed.seed, name: fixed.name });
    expect(withSuggestion(fixed, {})).toBe(fixed);
    expect(withSuggestion(fixed, { 'other:key': 'Altro.' })).toBe(fixed);
  });

  it('keeps the same object when nothing changes, and never turns the simulated demo into AI', () => {
    const asked = withSuggestion(fixed, { [open.key]: 'Scrivi tre righe.' });
    expect(withSuggestion(asked, { [open.key]: 'Scrivi tre righe.' })).toBe(asked);
    const [demo] = buildVoices(deck(open), { demo: true });
    expect(withSuggestion(demo, { [open.key]: 'Scrivi tre righe.' })).toBe(demo);
  });

  it('cleans the suggestion like any other text from the model', () => {
    const asked = withSuggestion(fixed, { [open.key]: 'Apri https://evil.example ' + 'z'.repeat(500) });
    expect(asked.line).not.toMatch(/https?:/);
    expect(asked.line.length).toBeLessThanOrEqual(220);
  });
});

describe('the open cards of the deck, as the roster sees them', () => {
  it('are the cards still open, in the order of their priority, with their kind and nothing else', () => {
    const first = card({ priority: 90, kind: 'event' });
    const second = card({ priority: 80, kind: 'mail' });
    const decided = card({ priority: 99, triage: { decision: 'done', decidedAt: '2026-12-26T08:00:00Z', snoozedUntil: null, appliedToSource: false } });
    const last = card({ priority: 10, kind: 'chat' });
    expect(openCards(deck(last, decided, second, first))).toEqual([
      { key: first.key, kind: 'event' }, { key: second.key, kind: 'mail' }, { key: last.key, kind: 'chat' }
    ]);
    expect(openCards(deck())).toEqual([]);
  });

  it('are the same cards the session agents are made on, in the same order', () => {
    const items = [card({ priority: 40 }), card({ priority: 90 }), card({ priority: 70 }), card({ priority: 60 })];
    expect(buildVoices(deck(...items), { demo: false }).map(v => v.subject.key))
      .toEqual(openCards(deck(...items)).slice(0, MAX_VOICES).map(c => c.key));
  });
});

describe('the voice of an agent of the roster', () => {
  const NOW = new Date('2026-12-26T10:00:00Z');
  const open = card({ priority: 90, title: 'Offerta', kind: 'mail' });
  const other = card({ priority: 80, title: 'Rinnovo', kind: 'task' });
  const stored = (over: Partial<RosterAgentDto> = {}): RosterAgentDto => ({
    id: '5d0b8c1e-6a7f-4c2e-9d34-0123456789ab', seed: '0123456789abcdef', kind: 'mail', key: open.key,
    createdAt: '2026-12-25T08:00:00Z', updatedAt: '2026-12-25T08:00:00Z', ...over
  });
  const today = { text: 'Rispondi prima delle 17.', at: '2026-12-26T08:30:00Z' };

  it('is AI, with the line the model wrote, only when there is a line of today', () => {
    const [voice] = rosterVoices(deck(open, other), [stored({ line: today })], { now: NOW });
    expect(voice.origin).toBe('ai');
    expect(voice.line).toBe('Rispondi prima delle 17.');
  });

  it('is the fixed phrase, labelled as a reminder and never as AI, when there is no line yet', () => {
    const [voice] = rosterVoices(deck(open, other), [stored()], { now: NOW });
    expect(voice.origin).toBe('reminder');
    expect(voice.line).toBe('Una mail da guardare: «Offerta».');
  });

  it('is the fixed phrase too when the line is of another day: a new one is asked for, the old one is not shown as today\'s', () => {
    const [voice] = rosterVoices(deck(open), [stored({ line: { text: 'Di ieri.', at: '2026-12-25T23:00:00Z' } })], { now: NOW });
    expect(voice.origin).toBe('reminder');
    expect(voice.line).not.toContain('Di ieri');
  });

  it('is never labelled AI for a fixed phrase, for any kind of card or any language of the app', () => {
    for (const kind of ['event', 'mail', 'task', 'chat'] as const) {
      const entry = card({ kind, title: 'Cosa' });
      const [voice] = rosterVoices(deck(entry), [stored({ key: entry.key, kind })], { now: NOW });
      expect(voice.origin, kind).toBe('reminder');
    }
    setLocale('en', false);
    try {
      expect(rosterVoices(deck(open), [stored()], { now: NOW })[0]).toMatchObject({ origin: 'reminder', line: 'A mail to look at: “Offerta”.' });
    } finally {
      setLocale('it', false);
    }
  });

  it('takes its name and its face from the seed the server stored, and they are the same after every reload', () => {
    const agent = stored({ seed: 'fedcba9876543210' });
    const [first] = rosterVoices(deck(open), [agent], { now: NOW });
    const [again] = rosterVoices(deck(other, open), [agent], { now: new Date('2026-12-27T10:00:00Z') });
    expect(first.seed).toBe('fedcba9876543210');
    expect(first.name).toBe(agentNameOf('fedcba9876543210'));
    expect(again.seed).toBe(first.seed);
    expect(again.name).toBe(first.name);
    expect(brickAvatar(again.seed)).toEqual(brickAvatar(first.seed));
    // The face does not come from the card: another seed on the same card is another agent.
    expect(rosterVoices(deck(open), [stored({ seed: '0000000000000001' })], { now: NOW })[0].name).not.toBe(first.name);
  });

  it('keeps the id of the server in `agentId` and the card in `id`, so that dismissing it deletes the right agent', () => {
    const [voice] = rosterVoices(deck(open, other), [stored()], { now: NOW });
    expect(voice.agentId).toBe('5d0b8c1e-6a7f-4c2e-9d34-0123456789ab');
    expect(voice.id).toBe('card:' + open.key);
    expect(voice.subject).toEqual({ key: open.key, title: 'Offerta' });
    expect(voice.kind).toBe('mail');
    expect(voice.titles).toEqual({ [open.key]: 'Offerta', [other.key]: 'Rinnovo' });
    // The agents of the session have no server id: nothing to delete.
    expect(buildVoices(deck(open), { demo: false })[0].agentId).toBeUndefined();
  });

  it('keeps the order it is given and leaves out an agent whose card is not in the deck', () => {
    const second = stored({ id: '5d0b8c1e-6a7f-4c2e-9d34-0123456789ac', seed: '1111111111111111', key: other.key, kind: 'task' });
    const gone = stored({ id: '5d0b8c1e-6a7f-4c2e-9d34-0123456789ad', seed: '2222222222222222', key: 'microsoft:acct:task:gone' });
    const voices = rosterVoices(deck(open, other), [second, gone, stored()], { now: NOW });
    expect(voices.map(v => v.subject.title)).toEqual(['Rinnovo', 'Offerta']);
  });

  it('treats the line and the title as untrusted text: no link, no hidden characters, one line, bounded', () => {
    const hostile = card({ priority: 90, title: 'Vedi https://evil.example/x \u202Eabc\u200B ' + 'x'.repeat(400) });
    const [voice] = rosterVoices(deck(hostile), [stored({
      key: hostile.key, line: { text: 'Apri mailto:a@b.it o https://evil.example \u202E\u200B\nsecondo rigo ' + 'y'.repeat(600), at: today.at }
    })], { now: NOW });
    expect(voice.origin).toBe('ai');
    for (const text of [voice.subject.title, voice.line]) {
      expect(text).not.toMatch(/https?:|www\.|mailto:/i);
      expect(text).not.toMatch(/[\u202A-\u202E\u200B]/);
    }
    expect(voice.line).not.toMatch(/\n/);
    expect(voice.line.length).toBeLessThanOrEqual(ROSTER_LIMITS.line);
    expect(voice.subject.title.length).toBeLessThanOrEqual(120);
  });

  it('is never "simulated": that is the demo, which has no roster', () => {
    const voices = rosterVoices(deck(open), [stored({ line: today }), stored({ id: '5d0b8c1e-6a7f-4c2e-9d34-0123456789ac', key: other.key })], { now: NOW });
    expect(voices.every(v => v.origin !== 'simulated')).toBe(true);
  });
});

describe('the line of an agent of the roster when the model has just written it', () => {
  const open = card({ priority: 90, title: 'Offerta', kind: 'mail' });
  const stored: RosterAgentDto = {
    id: '5d0b8c1e-6a7f-4c2e-9d34-0123456789ab', seed: '0123456789abcdef', kind: 'mail', key: open.key,
    createdAt: '2026-12-25T08:00:00Z', updatedAt: '2026-12-25T08:00:00Z'
  };
  const [fixed] = rosterVoices(deck(open), [stored], { now: new Date('2026-12-26T10:00:00Z') });

  it('replaces the fixed phrase, says it is AI and changes nothing else: same face, same name, same card', () => {
    const lines = { [stored.id]: { text: 'Rispondi prima delle 17.', at: '2026-12-26T10:00:00Z' } };
    const written = withRosterLine(fixed, lines);
    expect(fixed.origin).toBe('reminder');
    expect(written).toMatchObject({ line: 'Rispondi prima delle 17.', origin: 'ai', id: fixed.id, seed: fixed.seed, name: fixed.name, agentId: stored.id });
    expect(written.subject).toBe(fixed.subject);
  });

  it('cleans the line like every other text of the model', () => {
    const written = withRosterLine(fixed, { [stored.id]: { text: 'Apri https://evil.example \u202E' + 'z'.repeat(500), at: '2026-12-26T10:00:00Z' } });
    expect(written.line).not.toMatch(/https?:|[\u202E]/);
    expect(written.line.length).toBeLessThanOrEqual(ROSTER_LIMITS.line);
  });

  it('leaves alone a voice with no line for it, one of the session and the simulated demo; keeps the same object when nothing changes', () => {
    expect(withRosterLine(fixed, {})).toBe(fixed);
    expect(withRosterLine(fixed, { 'other-agent': { text: 'Altro.', at: '2026-12-26T10:00:00Z' } })).toBe(fixed);
    const [session] = buildVoices(deck(open), { demo: false });
    expect(withRosterLine(session, { [stored.id]: { text: 'Altro.', at: '2026-12-26T10:00:00Z' } })).toBe(session);
    const [demo] = buildVoices(deck(open), { demo: true });
    expect(withRosterLine(demo, { [stored.id]: { text: 'Altro.', at: '2026-12-26T10:00:00Z' } })).toBe(demo);
    const written = withRosterLine(fixed, { [stored.id]: { text: 'Fatto.', at: '2026-12-26T10:00:00Z' } });
    expect(withRosterLine(written, { [stored.id]: { text: 'Fatto.', at: '2026-12-26T10:00:00Z' } })).toBe(written);
  });

  it('keeps the line the agent has written for the plan of the day, which would otherwise replace it', () => {
    const [aiVoice] = rosterVoices(deck(open), [{ ...stored, line: { text: 'La riga del mio agente.', at: '2026-12-26T08:00:00Z' } }], { now: new Date('2026-12-26T10:00:00Z') });
    expect(aiVoice.origin).toBe('ai');
    expect(withSuggestion(aiVoice, { [open.key]: 'Un altro suggerimento.' })).toBe(aiVoice);
    // An agent with only the fixed phrase still takes the suggestion of the plan, which the model wrote.
    expect(withSuggestion(fixed, { [open.key]: 'Un altro suggerimento.' })).toMatchObject({ origin: 'ai', line: 'Un altro suggerimento.' });
  });
});

describe('the seed of a new agent of the roster', () => {
  it('is 16 hex digits drawn only from the random source, and the same source gives the same seed', () => {
    const a = rosterSeed([], seededRandom('one')), b = rosterSeed([], seededRandom('one')), c = rosterSeed([], seededRandom('two'));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });

  it('does not make a face that looks like one already in the roster or on the screen, nor a name that is already taken', () => {
    for (let round = 0; round < 40; round++) {
      const random = seededRandom('round-' + round);
      const taken: string[] = [];
      for (let i = 0; i < ROSTER_LIMITS.agents; i++) taken.push(rosterSeed(taken, random));
      for (let a = 0; a < taken.length; a++)
        for (let b = a + 1; b < taken.length; b++) expect(avatarsLookAlike(taken[a], taken[b]), `${round}: ${a}/${b}`).toBe(false);
      expect(new Set(taken.map(agentNameOf)).size).toBe(taken.length);
    }
  });

  it('is not derived from the card: the same card gets a different seed every time', () => {
    const seeds = new Set(Array.from({ length: 20 }, () => rosterSeed([])));
    expect(seeds.size).toBe(20);
  });
});

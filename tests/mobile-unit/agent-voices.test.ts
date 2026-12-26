import { describe, expect, it } from 'vitest';
import { agentNameOf, buildVoices, voiceSeed, withSuggestion, MAX_VOICES } from '../../src/mobile/src/services/agentVoices';
import { avatarsLookAlike, brickAvatar } from '../../src/mobile/src/services/brickAvatar';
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

import { t, type MessageKey } from '../i18n';
import { avatarsLookAlike, seedFromText, seededRandom } from './brickAvatar';
import type { TodayDto, WorkItemKind } from './memoryApi';
import { plain } from './roomView';
import { deckWindow, pendingCards } from './todayDeck';

/** One agent in the chat: a face, a name, the one thing of the user's world it works on and one line about it. */
export type AgentKind = WorkItemKind;

/** Who wrote the line: nobody real (the demo), a fixed phrase of the app (never presented as AI), or the model. */
export type AgentLineOrigin = 'simulated' | 'reminder' | 'ai';

export type AgentVoice = {
  /** The subject is what an agent is: one card, so the card gives the id. */
  id: string;
  seed: string;
  name: string;
  kind: AgentKind;
  subject: { key: string; title: string };
  /** The titles of the whole deck, for the room the agent can open on its card. */
  titles: Readonly<Record<string, string>>;
  line: string;
  origin: AgentLineOrigin;
};

export const MAX_VOICES = 3;
const MAX_TITLE = 120;
const MAX_LINE = 220;

const CONSONANTS = 'bdfgklmnprstvz';
const VOWELS = 'aeiou';

/** A short name that is easy to say in any language, from the seed alone: two or three syllables, sometimes a last sound. */
export function agentNameOf(seed: string): string {
  const random = seededRandom(seed + ':name');
  const pick = (letters: string) => letters[Math.floor(random() * letters.length)];
  const syllables = random() < 0.5 ? 2 : 3;
  let name = '';
  for (let i = 0; i < syllables; i++) name += pick(CONSONANTS) + pick(VOWELS);
  if (random() < 0.3) name += pick('nrx');
  return name[0].toUpperCase() + name.slice(1);
}

/** The seed of the agent on a card: stable for the card, and different enough from the agents already on the deck. */
export function voiceSeed(subjectKey: string, taken: readonly string[]): string {
  let seed = seedFromText(subjectKey);
  for (let i = 1; i < 24 && taken.some(other => avatarsLookAlike(seed, other)); i++) seed = seedFromText(subjectKey + '#' + i);
  return seed;
}

/**
 * One agent on each of the most important cards of the day that are still open. Everything that comes from a provider
 * or from the model is untrusted text and goes through `plain`: no link, no hidden characters, bounded.
 *
 * The line is the model's only when a suggestion of the opt-in briefing exists for the card; otherwise it is a fixed
 * phrase, labelled as a reminder (the demo: as simulated). A fixed phrase is never labelled AI.
 */
export function buildVoices(deck: TodayDto, options: {
  demo: boolean;
  suggestions?: Readonly<Record<string, string>>;
  dismissed?: ReadonlySet<string>;
  max?: number;
  now?: Date;
}): AgentVoice[] {
  const dismissed = options.dismissed ?? new Set<string>();
  const now = options.now ?? new Date();
  const titles = Object.fromEntries(deck.items.map(entry => [entry.key, plain(entry.item.title, MAX_TITLE)]));
  // The same cards the deck still shows: not decided, not sent away, not old noise, and the snoozed ones that are back.
  const open = pendingCards(deck.items, now, deckWindow(now).dayStart)
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => !dismissed.has('card:' + entry.key))
    .sort((a, b) => b.entry.priority - a.entry.priority || a.index - b.index)
    .slice(0, options.max ?? MAX_VOICES);

  const seeds: string[] = [];
  const names = new Set<string>();
  return open.map(({ entry }) => {
    let seed = voiceSeed(entry.key, seeds);
    for (let i = 1; i < 8 && names.has(agentNameOf(seed)); i++) seed = voiceSeed(entry.key + '|' + i, seeds);
    seeds.push(seed);
    const name = agentNameOf(seed);
    names.add(name);
    const title = titles[entry.key];
    const suggestion = options.demo ? undefined : options.suggestions?.[entry.key];
    const origin: AgentLineOrigin = options.demo ? 'simulated' : suggestion ? 'ai' : 'reminder';
    return {
      id: 'card:' + entry.key, seed, name, kind: entry.item.kind, subject: { key: entry.key, title }, titles,
      line: suggestion ? plain(suggestion, MAX_LINE) : t(('agents.line.' + entry.item.kind) as MessageKey, { title }),
      origin
    };
  });
}

/**
 * The same agent when the briefing has just written a suggestion for its card: the line becomes the model's and says so.
 * The demo has no model, and a voice already written by the model keeps its line: nothing here ever turns a fixed phrase
 * into an AI one without a suggestion in hand.
 */
export function withSuggestion(voice: AgentVoice, suggestions: Readonly<Record<string, string>>): AgentVoice {
  if (voice.origin === 'simulated') return voice;
  const suggestion = suggestions[voice.subject.key];
  if (!suggestion) return voice;
  const line = plain(suggestion, MAX_LINE);
  return line === voice.line && voice.origin === 'ai' ? voice : { ...voice, line, origin: 'ai' };
}

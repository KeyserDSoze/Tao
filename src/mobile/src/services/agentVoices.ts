import { t, type MessageKey } from '../i18n';
import { cleanRosterLine, lineIsFresh, type OpenCard, type RosterAgentDto, type RosterLineDto } from './agentRoster';
import { avatarsLookAlike, distinctSeed, seedFromText, seededRandom } from './brickAvatar';
import type { TodayDto, TodayItemDto, WorkItemKind } from './memoryApi';
import { plain } from './roomView';
import { deckWindow, pendingCards } from './todayDeck';

/** One agent in the chat: a face, a name, the one thing of the user's world it works on and one line about it. */
export type AgentKind = WorkItemKind;

/** Who wrote the line: nobody real (the demo), a fixed phrase of the app (never presented as AI), or the model. */
export type AgentLineOrigin = 'simulated' | 'reminder' | 'ai';

export type AgentVoice = {
  /** The subject is what an agent is: one card, so the card gives the id. */
  id: string;
  /** The id of the agent on the server, when it is one of the roster (kept with the consent); an agent of the session has none. */
  agentId?: string;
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
 * The cards of the deck that are still open, from the most important: not decided, not sent away, not old noise, and the
 * snoozed ones that are back. The order is the one of the deck (priority, then the order the server gave).
 */
function openEntries(deck: TodayDto, now: Date): TodayItemDto[] {
  return pendingCards(deck.items, now, deckWindow(now).dayStart)
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => b.entry.priority - a.entry.priority || a.index - b.index)
    .map(({ entry }) => entry);
}

/** The open cards in the order of the deck, as the roster needs them: the key and the kind, never a title or a text. */
export function openCards(deck: TodayDto, now: Date = new Date()): OpenCard[] {
  return openEntries(deck, now).map(entry => ({ key: entry.key, kind: entry.item.kind }));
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
  const open = openEntries(deck, now)
    .filter(entry => !dismissed.has('card:' + entry.key))
    .slice(0, options.max ?? MAX_VOICES);

  const seeds: string[] = [];
  const names = new Set<string>();
  return open.map(entry => {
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
  // An agent of the roster that already has its own line, written by the model, keeps it: the line is the agent's.
  if (voice.agentId !== undefined && voice.origin === 'ai') return voice;
  const suggestion = suggestions[voice.subject.key];
  if (!suggestion) return voice;
  const line = plain(suggestion, MAX_LINE);
  return line === voice.line && voice.origin === 'ai' ? voice : { ...voice, line, origin: 'ai' };
}

/**
 * The agents of the roster as voices, in the order given (the plan puts them in the order of the deck). The face and the name
 * come from the seed the server stored, so they are the same on every device and after every reload. The line is the model's,
 * and says so, only when the agent has one written today: otherwise it is the fixed phrase of the app, labelled as a reminder
 * (a fixed phrase is never AI), until the line arrives. An agent whose card is not in the deck has nothing to say and is left out.
 */
export function rosterVoices(deck: TodayDto, agents: readonly RosterAgentDto[], options: { now?: Date } = {}): AgentVoice[] {
  const now = options.now ?? new Date();
  const titles = Object.fromEntries(deck.items.map(entry => [entry.key, plain(entry.item.title, MAX_TITLE)]));
  const cards = new Map(deck.items.map(entry => [entry.key, entry]));
  return agents.flatMap((agent): AgentVoice[] => {
    const entry = cards.get(agent.key);
    if (!entry) return [];
    const title = titles[agent.key];
    const written = lineIsFresh(agent.line, now) ? cleanRosterLine(agent.line!.text) : '';
    return [{
      id: 'card:' + agent.key, agentId: agent.id, seed: agent.seed, name: agentNameOf(agent.seed), kind: entry.item.kind,
      subject: { key: agent.key, title }, titles,
      line: written || t(('agents.line.' + entry.item.kind) as MessageKey, { title }),
      origin: written ? 'ai' : 'reminder'
    }];
  });
}

/**
 * The same agent when the model has just written its line: the fixed phrase becomes the line, and says it is AI. Only an
 * agent of the roster has a line of its own (found by its id); a voice of the session or of the demo is never touched.
 */
export function withRosterLine(voice: AgentVoice, lines: Readonly<Record<string, RosterLineDto>>): AgentVoice {
  if (voice.agentId === undefined || voice.origin === 'simulated') return voice;
  const written = lines[voice.agentId];
  if (!written) return voice;
  const line = cleanRosterLine(written.text);
  if (line === '') return voice;
  return line === voice.line && voice.origin === 'ai' ? voice : { ...voice, line, origin: 'ai' };
}

/**
 * The seed of a new agent of the roster: random (nothing of the person and nothing of the card), a face that does not look
 * like any of those already in the roster or on the screen, and a name that none of them has.
 */
export function rosterSeed(taken: readonly string[], random: () => number = Math.random): string {
  const names = new Set(taken.map(agentNameOf));
  let seed = distinctSeed(taken, random);
  for (let i = 1; i < 16 && names.has(agentNameOf(seed)); i++) seed = distinctSeed(taken, random);
  return seed;
}

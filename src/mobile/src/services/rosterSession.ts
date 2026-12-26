/**
 * What the chat does about its agents when it opens, away from React: read the deck, and then either the agents of the
 * session (no consent, as in 0.7.0), the simulated ones (the demo), or the roster the server keeps (consent `assistant.roster`):
 * read it, retire the agents whose card is closed, make the missing ones one after the other, show them with the fixed phrase,
 * and ask for their lines one at a time. The chat is told what to show through `AgentEvents` and nothing here touches it.
 *
 * Privacy: nothing but the key of a card, a seed and the window of the deck goes to the server (in a body, never in an
 * address); a failed deck load deletes nothing; no model is called here, only the server is asked, and what comes back is a
 * line of the model that the chat shows labelled as AI, as plain text, never executed.
 */
import {
  ROSTER_LIMITS, lineIsFresh, orderByDeck, planRoster, rosterFailure, rosterRequest, type OpenCard, type RosterAgentDto,
  type RosterLineDto, type RosterRequest
} from './agentRoster';
import { buildVoices, openCards, rosterSeed, rosterVoices, type AgentVoice } from './agentVoices';
import type { MemoryApi, TodayDto } from './memoryApi';

export type RosterApi = Pick<MemoryApi, 'listAgents' | 'createAgent' | 'writeLine' | 'dismissAgent'>;

export type AgentEvents = {
  /** The deck was read: kept by the chat, to build the agents again if the consent changes. */
  deck?(deck: TodayDto, now: Date): void;
  /** The agents to put on the screen: those of the roster (kept by the server) or those of the session (nothing is kept). */
  agents(voices: AgentVoice[], source: 'session' | 'roster'): void;
  /** The model wrote the line of an agent: it replaces the fixed phrase and is labelled AI. */
  line(agentId: string, line: RosterLineDto): void;
  /** These agents have nothing to work on any more (their card or they themselves are gone): take them off the screen. */
  drop(agentIds: string[]): void;
  /** The roster cannot be used: `consent` is revoked elsewhere (say it once), `unavailable` is the server (say nothing). */
  fallback(reason: 'consent' | 'unavailable'): void;
};

export type RosterOpening =
  | { kind: 'ready'; agents: RosterAgentDto[] }
  | { kind: 'consent' }
  | { kind: 'unavailable' }
  | { kind: 'stopped' };

/**
 * Reads the roster and brings it in line with the deck. `open` is the deck that loaded: with no deck nothing would be
 * known about the cards, so nothing is asked of the server and nothing is deleted. The agents whose card is closed are
 * retired before the missing ones are made (they take room), and the missing ones are made one at a time.
 */
export async function openRoster({ api, open, request, skip, alive, random }: {
  api: RosterApi;
  open: readonly OpenCard[];
  request: RosterRequest;
  skip?: ReadonlySet<string>;
  alive: () => boolean;
  random?: () => number;
}): Promise<RosterOpening> {
  let list;
  try {
    list = await api.listAgents();
  } catch (error) {
    if (!alive()) return { kind: 'stopped' };
    const failure = rosterFailure(error);
    return failure === 'consent' ? { kind: 'consent' } : failure === 'signed-out' ? { kind: 'stopped' } : { kind: 'unavailable' };
  }
  if (!alive()) return { kind: 'stopped' };
  const plan = planRoster({ open, agents: list.items, serverMax: list.max, ...(skip ? { skip } : {}) });

  const retired = new Set<string>();
  for (const agent of plan.retire) {
    if (!alive()) return { kind: 'stopped' };
    try {
      await api.dismissAgent(agent.id);
      retired.add(agent.id);
    } catch (error) {
      if (rosterFailure(error) === 'signed-out') return { kind: 'stopped' };
    }
  }

  const taken = list.items.filter(agent => !retired.has(agent.id)).map(agent => agent.seed);
  const made: RosterAgentDto[] = [];
  for (const card of plan.create) {
    if (!alive()) return { kind: 'stopped' };
    let agent: RosterAgentDto;
    try {
      agent = await api.createAgent({ key: card.key, seed: rosterSeed(taken, random), from: request.from, to: request.to });
    } catch (error) {
      if (!alive()) return { kind: 'stopped' };
      const failure = rosterFailure(error);
      if (failure === 'consent') return { kind: 'consent' };
      if (failure === 'signed-out') return { kind: 'stopped' };
      // The card is not in the snapshot of the server any more: no agent for it, the next card may have one.
      if (failure === 'card-gone') continue;
      // The limit, the network, anything else: keep what there is.
      break;
    }
    if (!alive()) return { kind: 'stopped' };
    made.push(agent);
    taken.push(agent.seed);
  }

  const everyone = [...plan.show, ...made.filter(agent => !plan.show.some(shown => shown.id === agent.id))];
  return { kind: 'ready', agents: orderByDeck(open, everyone).slice(0, ROSTER_LIMITS.visible) };
}

/**
 * Asks for the line of each agent that has none of today, one at a time and at most once per agent in a session (`tried`).
 * A failure is never shown as an error: the fixed phrase stays. A model that cannot answer (not configured, no budget, down)
 * or a network that fails ends the queue; a line the server refused (`line_rejected`) goes on with the next agent; an agent
 * whose card or whose record is gone is dropped from the screen. `consent` means the consent is revoked elsewhere.
 */
export async function writeLines({ api, agents, now, request, alive, tried, onLine, onDrop }: {
  api: Pick<MemoryApi, 'writeLine'>;
  agents: readonly RosterAgentDto[];
  now: Date;
  request: RosterRequest;
  alive: () => boolean;
  tried: Set<string>;
  onLine: (agentId: string, line: RosterLineDto) => void;
  onDrop: (agentIds: string[]) => void;
}): Promise<'done' | 'consent' | 'stopped'> {
  for (const agent of agents) {
    if (lineIsFresh(agent.line, now) || tried.has(agent.id)) continue;
    if (!alive()) return 'stopped';
    tried.add(agent.id);
    let reply;
    try {
      reply = await api.writeLine(agent.id, request);
    } catch (error) {
      if (!alive()) return 'stopped';
      switch (rosterFailure(error)) {
        case 'consent': return 'consent';
        case 'signed-out': return 'stopped';
        case 'agent-gone':
        case 'card-gone': onDrop([agent.id]); continue;
        case 'rejected': continue;
        default: return 'done';
      }
    }
    if (!alive()) return 'stopped';
    // The model's line is the one the server has just written; a line that was already there counts only if it is of today.
    const line = reply.agent.line;
    if (line && (reply.refreshed || lineIsFresh(line, now))) onLine(agent.id, line);
  }
  return 'done';
}

/**
 * What the chat does when it opens. `mode`: `demo` (simulated agents, no network), `session` (no consent: the agents of the
 * deck as before, nothing is kept and `/agents` is never called) or `roster` (the consent is in force).
 */
export async function bootAgents({ loadDeck, api, mode, alive, events, tried, skip, now, random, request }: {
  loadDeck: () => Promise<TodayDto>;
  api: RosterApi | null;
  mode: 'demo' | 'session' | 'roster';
  alive: () => boolean;
  events: AgentEvents;
  /** The agents whose line was already asked for in this session. */
  tried?: Set<string>;
  /** The keys of the cards the user sent away in this session. */
  skip?: ReadonlySet<string>;
  now?: Date;
  random?: () => number;
  request?: (now: Date) => RosterRequest;
}): Promise<void> {
  const at = now ?? new Date();
  let deck: TodayDto;
  // A deck that cannot be read means no agents and no deletions: nothing is known about the cards.
  try { deck = await loadDeck(); } catch { return; }
  if (!alive()) return;
  events.deck?.(deck, at);

  const session = () => {
    const dismissed = new Set([...(skip ?? [])].map(key => 'card:' + key));
    const voices = buildVoices(deck, { demo: mode === 'demo', now: at, dismissed });
    if (voices.length > 0) events.agents(voices, 'session');
  };
  if (mode !== 'roster' || api === null) { session(); return; }

  const asked = (request ?? rosterRequest)(at);
  const opening = await openRoster({
    api, open: openCards(deck, at), request: asked, alive, ...(skip ? { skip } : {}), ...(random ? { random } : {})
  });
  if (opening.kind === 'stopped' || !alive()) return;
  if (opening.kind !== 'ready') { events.fallback(opening.kind); session(); return; }

  const voices = rosterVoices(deck, opening.agents, { now: at });
  if (voices.length > 0) events.agents(voices, 'roster');
  const result = await writeLines({
    api, agents: opening.agents, now: at, request: asked, alive, tried: tried ?? new Set<string>(),
    onLine: events.line, onDrop: events.drop
  });
  if (result === 'consent' && alive()) {
    events.fallback('consent');
    events.drop(opening.agents.map(agent => agent.id));
    session();
  }
}

/** Sends an agent away for good. Idempotent on the server, so an agent that is already gone counts as done. */
export async function dismissRosterAgent(api: Pick<MemoryApi, 'dismissAgent'>, id: string): Promise<'done' | 'failed'> {
  try {
    await api.dismissAgent(id);
    return 'done';
  } catch (error) {
    return rosterFailure(error) === 'agent-gone' ? 'done' : 'failed';
  }
}

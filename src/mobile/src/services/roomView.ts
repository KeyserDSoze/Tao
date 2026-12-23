import { isRoomErrorCode, type RoomFunction, type RoomOutcomeDto, type RoomVerdict } from './room';
import { t, type MessageKey } from '../i18n';

/**
 * The outcome of a room, ready to be drawn. Everything in it is plain text: the model wrote it, so it is untrusted,
 * and nothing here can become a link, a button or an action. The screen shows it and does nothing else with it.
 */

// Controls, and the characters that make text look like something it is not (zero-width, bidi overrides/embeddings/isolates).
// The joiners (ZWNJ/ZWJ) and the direction marks (LRM/RLM) stay: Persian, Hindi and Arabic need them.
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u200B\u2060\uFEFF\u202A-\u202E\u2066-\u2069]/g;
const OPAQUE_SCHEMES = 'mailto|tel|sms|javascript|vbscript|data|file|blob|about|callto|facetime|geo|magnet|intent|skype|webcal|' +
  'msteams|slack|zoommtg|zoomus|ms-[a-z-]+';
const LINK = new RegExp(`\\b[a-z][a-z0-9+.-]*://\\S*|\\b(?:${OPAQUE_SCHEMES}):\\S*|\\bwww\\.\\S*`, 'gi');

/** Plain, short, single-purpose text: no controls, no hidden characters, no link, bounded. */
export function plain(value: string, max = 800): string {
  let text = value
    .replace(/\r\n?|\u2028|\u2029/g, '\n')
    .replace(INVISIBLE, '')
    .replace(LINK, '[link]')
    .replace(/[ \t\f\v\u00A0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > max) {
    text = text.slice(0, Math.max(0, max - 1));
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xD800 && last <= 0xDBFF) text = text.slice(0, -1);
    text = text.trimEnd() + '…';
  }
  return text;
}

const BUILT_IN = new Set(['brainstormer', 'devils-advocate', 'commitments-defender', 'evidence-verifier', 'twin-decider']);

/** The name of an agent in the language of the app: the built-in ones are translated, any other keeps the server's name. */
export function agentName(id: string | null, serverName = ''): string | null {
  if (id === null || id === '') return null;
  if (id === 'tao') return t('room.agentTao');
  if (BUILT_IN.has(id)) return t(`room.agent.${id}` as MessageKey);
  return plain(serverName || id, 60);
}

export type RoomCardRef = { ref: string; title: string };

export type RoomIdeaView = {
  id: string;
  rank: number | null;
  /** The decider never judged it: shown after the surfaced ones, and said so. */
  undecided: boolean;
  text: string;
  why: string;
  risk: string;
  proposedBy: string;
  decidedBy: string | null;
  verified: boolean | null;
  verdict: RoomVerdict | null;
  mergedInto: string | null;
  reason: string | null;
  cards: RoomCardRef[];
};

export type RoomTraceMessageView = {
  kind: string;
  text: string;
  why: string | null;
  risk: string | null;
  supported: boolean | null;
  verdict: RoomVerdict | null;
  rank: number | null;
  cards: RoomCardRef[];
};

export type RoomTraceView = {
  /** Stable id of the agent, for keys: not shown. */
  agentId: string;
  name: string;
  role: string;
  round: number;
  messages: RoomTraceMessageView[];
};

export type RoomStopView = { kind: 'budget' | 'error' | 'converged'; reason: string | null };

export type RoomView = {
  simulated: boolean;
  model: string;
  cardsSent: number;
  shown: RoomIdeaView[];
  hidden: RoomIdeaView[];
  trace: RoomTraceView[];
  discards: { evidence: number; sanitization: number; schema: number };
  stop: RoomStopView | null;
  /** Today's use of the budget. Nothing for a simulation: nothing was spent. */
  usage: { calls: number; limit: number } | null;
  cost: { calls: number; tokens: number } | null;
};

export function buildRoomView(outcome: RoomOutcomeDto, options: { titles: Record<string, string>; simulated: boolean }): RoomView {
  const { titles, simulated } = options;
  const keyOf = new Map(outcome.cards.map(c => [c.ref, c.key]));
  const serverNames = new Map(outcome.trace.map(e => [e.agentId, e.agentName]));

  const nameOf = (id: string | null, fallback?: string): string | null =>
    agentName(id, fallback || (id === null ? '' : serverNames.get(id) ?? ''));
  const role = (fn: RoomFunction): string => t(`room.fn.${fn}` as MessageKey);
  const cardsOf = (refs: string[]): RoomCardRef[] => refs.filter(r => keyOf.has(r)).map(ref => {
    const title = titles[keyOf.get(ref)!];
    return { ref, title: title === undefined || title === '' ? t('room.cardGone') : plain(title, 120) };
  });

  const ideaView = (i: RoomOutcomeDto['ideas'][number]): RoomIdeaView => ({
    id: i.id, rank: i.rank, undecided: i.verdict === null, text: plain(i.text), why: plain(i.why), risk: plain(i.risk),
    proposedBy: nameOf(i.agentId) ?? '', decidedBy: nameOf(i.verdictBy), verified: i.verified, verdict: i.verdict,
    mergedInto: i.mergedInto, reason: i.verdictReason === null ? null : plain(i.verdictReason), cards: cardsOf(i.refs)
  });

  const rank = (i: RoomIdeaView) => i.rank ?? Number.MAX_SAFE_INTEGER;
  const all = outcome.ideas.map(ideaView);
  const surfaced = all.filter(i => i.verdict === 'surface')
    .map((idea, index) => ({ idea, index })).sort((a, b) => rank(a.idea) - rank(b.idea) || a.index - b.index).map(x => x.idea);
  const shown = [...surfaced, ...all.filter(i => i.verdict === null)];
  const hidden = all.filter(i => i.verdict === 'merge' || i.verdict === 'drop');

  const trace: RoomTraceView[] = outcome.trace.map(e => ({
    agentId: e.agentId, name: nameOf(e.agentId, e.agentName) ?? '', role: role(e.function), round: e.round,
    messages: e.messages.map(m => ({
      kind: t(`room.kind.${m.kind}` as MessageKey), text: plain(m.text), why: m.why === null ? null : plain(m.why),
      risk: m.risk === null ? null : plain(m.risk), supported: m.supported, verdict: m.verdict, rank: m.rank, cards: cardsOf(m.refs)
    }))
  }));

  let stop: RoomStopView | null = null;
  if (outcome.stoppedBy === 'budget') stop = { kind: 'budget', reason: null };
  else if (outcome.stoppedBy === 'converged') stop = { kind: 'converged', reason: null };
  else if (outcome.stoppedBy === 'error')
    stop = { kind: 'error', reason: isRoomErrorCode(outcome.errorCode) ? t(`error.${outcome.errorCode}` as MessageKey) : null };

  return {
    simulated, model: plain(outcome.model, 120), cardsSent: outcome.cardsSent, shown, hidden, trace,
    discards: { evidence: outcome.counts.evidenceDiscards, sanitization: outcome.counts.sanitizationDiscards, schema: outcome.counts.schemaDiscards },
    stop,
    usage: simulated ? null : { calls: outcome.usage.calls, limit: outcome.usage.callsLimit },
    cost: simulated ? null : { calls: outcome.counts.calls, tokens: outcome.counts.tokens }
  };
}

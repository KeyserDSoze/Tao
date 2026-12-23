import type { RoomAgentDto, RoomEstimateDto, RoomOutcomeDto, RoomRequestDto } from './room';
import type { RoomSource } from './roomFlow';
import { plain } from './roomView';
import { t, type MessageKey } from '../i18n';

const ROSTER: RoomAgentDto[] = [
  { id: 'brainstormer', name: 'Brainstormer', function: 'proposer' },
  { id: 'devils-advocate', name: 'Devil’s advocate', function: 'challenger' },
  { id: 'commitments-defender', name: 'Commitments defender', function: 'defender' },
  { id: 'evidence-verifier', name: 'Evidence verifier', function: 'verifier' },
  { id: 'twin-decider', name: 'Twin decider', function: 'decider' }
];
const NO_USAGE = { calls: 0, callsLimit: 0, tokens: 0, tokensLimit: 0 };

/**
 * The room of the public demo (GitHub Pages): a hand-written outcome about the card that was chosen. No network, no
 * model, no consent, no real person, no storage. It has the shape of the real outcome so the same screen draws it, and
 * the screen labels it "simulated, not AI": that label comes from `simulated`, never from the outcome.
 *
 * Texts are catalog keys translated on every read, so the demo follows the language of the app.
 */
export function createDemoRoom(titles: Record<string, string>): RoomSource {
  return {
    simulated: true,

    async estimate(request: RoomRequestDto): Promise<RoomEstimateDto> {
      return {
        estimate: { calls: 5, tokens: 16000, rounds: 1, agents: ROSTER.length },
        agents: ROSTER, cardsSent: 1, usage: NO_USAGE, fitsToday: true, consentRequired: false, model: 'demo'
      };
    },

    async host(): Promise<string | null> { return null; },

    async grantConsent(): Promise<void> {
      throw new Error('the simulated room never asks for a consent');
    },

    async run(request: RoomRequestDto): Promise<RoomOutcomeDto> {
      const title = plain(titles[request.key] ?? '', 120);
      const say = (key: string) => t(`demo.room.${key}` as MessageKey, { title });
      const idea = (n: 1 | 2) => ({
        id: 'i' + n, agentId: 'brainstormer', text: say('idea' + n), why: say(`idea${n}Why`), risk: say(`idea${n}Risk`),
        refs: ['c1'], status: 'proposed' as const, verified: true, verdict: 'surface' as const, verdictReason: say('reason'),
        verdictBy: 'twin-decider', rank: n, mergedInto: null, round: 1
      });
      const one = idea(1), two = idea(2);
      const message = { refs: ['c1'], why: null, risk: null, supported: null, verdict: null, rank: null };
      return {
        ideas: [one, two],
        trace: [
          { agentId: 'brainstormer', agentName: 'Brainstormer', function: 'proposer', round: 1, messages: [
            { ...message, kind: 'idea', text: one.text, target: null, why: one.why, risk: one.risk },
            { ...message, kind: 'idea', text: two.text, target: null, why: two.why, risk: two.risk }] },
          { agentId: 'devils-advocate', agentName: 'Devil’s advocate', function: 'challenger', round: 1, messages: [
            { ...message, kind: 'objection', text: say('objection'), target: 'i1' }] },
          { agentId: 'commitments-defender', agentName: 'Commitments defender', function: 'defender', round: 1, messages: [
            { ...message, kind: 'defence', text: say('defence'), target: 'i1' }] },
          { agentId: 'evidence-verifier', agentName: 'Evidence verifier', function: 'verifier', round: 1, messages: [
            { ...message, kind: 'check', text: t('room.ideaVerified'), target: 'i1', supported: true },
            { ...message, kind: 'check', text: t('room.ideaVerified'), target: 'i2', supported: true }] },
          { agentId: 'twin-decider', agentName: 'Twin decider', function: 'decider', round: 1, messages: [
            { ...message, refs: [], kind: 'decision', text: say('reason'), target: 'i1', verdict: 'surface', rank: 1 },
            { ...message, refs: [], kind: 'decision', text: say('reason'), target: 'i2', verdict: 'surface', rank: 2 }] }
        ],
        counts: { calls: 0, tokens: 0, evidenceDiscards: 0, sanitizationDiscards: 0, schemaDiscards: 0 },
        cards: [{ ref: 'c1', key: request.key }],
        model: 'demo', generatedAt: new Date().toISOString(), stoppedBy: 'none', errorCode: null, partial: false,
        usage: NO_USAGE, cardsSent: 1, label: 'AI'
      };
    }
  };
}

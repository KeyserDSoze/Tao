import { describe, expect, it } from 'vitest';
import { buildRoomView, plain } from '../../src/mobile/src/services/roomView';
import { parseRoomOutcome, type RoomOutcomeDto } from '../../src/mobile/src/services/room';
import { translate } from '../../src/mobile/src/i18n';
import { CARD, CARD_2, outcomeBody } from './room-server';

const outcome = (over: Record<string, unknown> = {}): RoomOutcomeDto => parseRoomOutcome(outcomeBody(over))!;
const titles = { [CARD]: 'Rinnovare il dominio aziendale', [CARD_2]: 'Contratto da firmare entro venerdì' };
const view = (over: Record<string, unknown> = {}, simulated = false) => buildRoomView(outcome(over), { titles, simulated });

describe('the ideas of the room', () => {
  it('lists the ideas the decider surfaced by rank, then the ones nobody decided; the rest is a separate, explained list', () => {
    const v = view({
      ideas: [
        { ...outcomeBody().ideas[1], id: 'i3', verdict: 'surface', rank: 2, verdictBy: 'twin-decider', verified: true, text: 'Second' },
        { ...outcomeBody().ideas[0], id: 'i1', verdict: 'surface', rank: 1, text: 'First' },
        { ...outcomeBody().ideas[0], id: 'i4', verdict: null, rank: null, verdictBy: null, verdictReason: null, text: 'Undecided' },
        { ...outcomeBody().ideas[1], id: 'i2', verdict: 'drop', text: 'Dropped' },
        { ...outcomeBody().ideas[1], id: 'i5', verdict: 'merge', mergedInto: 'i1', text: 'Merged', verdictBy: 'tao', verdictReason: null }
      ]
    });
    expect(v.shown.map(i => [i.id, i.rank, i.undecided])).toEqual([['i1', 1, false], ['i3', 2, false], ['i4', null, true]]);
    expect(v.hidden.map(i => [i.id, i.verdict, i.mergedInto])).toEqual([['i2', 'drop', null], ['i5', 'merge', 'i1']]);
  });

  it('gives each idea its text, why, risk, the agent who proposed it and who decided', () => {
    const [first] = view().shown;
    expect(first).toMatchObject({
      text: 'Block 25 minutes today for it.', why: 'Protected time closes it.', risk: 'It may move another meeting.',
      proposedBy: 'Brainstormer', decidedBy: 'Gemello-decisore', verified: true
    });
  });

  it('names who decided: the verifier that overrode the decider, or a structural rule of Tao', () => {
    const v = view({
      ideas: [
        { ...outcomeBody().ideas[1], id: 'i1', verdict: 'drop', verdictBy: 'evidence-verifier' },
        { ...outcomeBody().ideas[1], id: 'i2', verdict: 'merge', verdictBy: 'tao', mergedInto: 'i1' },
        { ...outcomeBody().ideas[1], id: 'i3', verdict: 'drop', verdictBy: 'some-future-agent' }
      ]
    });
    expect(v.hidden.map(i => i.decidedBy)).toEqual(['Verificatore delle prove', translate('it', 'room.agentTao'), 'some-future-agent']);
  });

  it('resolves the cited cards c1.. to the titles of the user’s own cards, and says when a card is gone', () => {
    const [first] = view().shown;
    expect(first.cards).toEqual([
      { ref: 'c1', title: 'Rinnovare il dominio aziendale' }, { ref: 'c2', title: 'Contratto da firmare entro venerdì' }]);
    const gone = buildRoomView(outcome(), { titles: { [CARD]: 'Solo questa' }, simulated: false });
    expect(gone.shown[0].cards[1].title).toBe(translate('it', 'room.cardGone'));
    const unknown = view({ ideas: [{ ...outcomeBody().ideas[0], refs: ['c1', 'c9'] }] });
    expect(unknown.shown[0].cards.map(c => c.ref)).toEqual(['c1']);
  });

  it('translates the names of the built-in agents and keeps the name the server gave for any other', () => {
    const v = view({
      trace: [
        { agentId: 'devils-advocate', agentName: 'Devil’s advocate', function: 'challenger', round: 1, messages: [] },
        { agentId: 'negotiator', agentName: 'Negotiator', function: 'proposer', round: 1, messages: [] }
      ]
    });
    expect(v.trace.map(t => t.name)).toEqual(['Avvocato del diavolo', 'Negotiator']);
    expect(v.trace.map(t => t.role)).toEqual([translate('it', 'room.fn.challenger'), translate('it', 'room.fn.proposer')]);
  });
});

describe('the trace of each agent: why it said what it said', () => {
  it('shows each agent once per round with its messages, kinds, reasons and checks', () => {
    const v = view();
    expect(v.trace.map(t => [t.agentId, t.round, t.messages.length])).toEqual([
      ['brainstormer', 1, 1], ['evidence-verifier', 1, 1], ['twin-decider', 1, 1]]);
    const [idea] = v.trace[0].messages;
    expect(idea).toMatchObject({ kind: translate('it', 'room.kind.idea'), text: 'Block 25 minutes today for it.', why: 'Protected time closes it.' });
    expect(v.trace[1].messages[0]).toMatchObject({ kind: translate('it', 'room.kind.check'), supported: true });
    expect(v.trace[2].messages[0]).toMatchObject({ kind: translate('it', 'room.kind.decision'), rank: 1 });
  });
});

describe('what Tao threw away, what stopped the room, what it cost', () => {
  it('counts the discarded messages by reason and never hides them', () => {
    expect(view().discards).toEqual({ evidence: 1, sanitization: 2, schema: 0 });
  });

  it('warns on a partial outcome because the budget ended', () => {
    const v = view({ stoppedBy: 'budget', partial: true });
    expect(v.stop).toEqual({ kind: 'budget', reason: null });
  });

  it('warns on a partial outcome because of an error, with the reason only when it is a known stable code', () => {
    expect(view({ stoppedBy: 'error', partial: true, errorCode: 'model_unreachable' }).stop)
      .toEqual({ kind: 'error', reason: translate('it', 'error.model_unreachable') });
    expect(view({ stoppedBy: 'error', partial: true, errorCode: 'SECRET_provider_thing' }).stop)
      .toEqual({ kind: 'error', reason: null });
  });

  it('says it stopped early when another round brought nothing new, and says nothing for a complete pass', () => {
    expect(view({ stoppedBy: 'converged' }).stop).toEqual({ kind: 'converged', reason: null });
    expect(view({ stoppedBy: 'none' }).stop).toBeNull();
    expect(view({ stoppedBy: 'rounds' }).stop).toBeNull();
  });

  it('reports the use of the day (calls today of the limit) and the cost of this room, but not for a simulation', () => {
    const v = view();
    expect(v.usage).toEqual({ calls: 7, limit: 20 });
    expect(v.cost).toEqual({ calls: 5, tokens: 9120 });
    expect(view({}, true).usage).toBeNull();
  });
});

describe('everything shown is plain text', () => {
  const hostile = 'See https://evil.example/login or mailto:a@b.test, www.evil.example and javascript:alert(1) now';
  const rendered = (v: ReturnType<typeof buildRoomView>) => JSON.stringify(v);

  it('masks every link in every text of the outcome, the trace and the agent names', () => {
    const base = outcomeBody();
    const v = view({
      ideas: [{ ...base.ideas[0], text: hostile, why: hostile, risk: hostile, verdictReason: hostile },
        { ...base.ideas[1], text: hostile, verdictReason: hostile }],
      trace: [{ agentId: 'brainstormer', agentName: hostile, function: 'proposer', round: 1,
        messages: [{ kind: 'idea', text: hostile, refs: ['c1'], target: null, why: hostile, risk: hostile, supported: null, verdict: null, rank: null }] }]
    });
    const output = rendered(v);
    expect(output).not.toMatch(/https?:|mailto:|javascript:|www\.|evil\.example/i);
    expect(output).toContain('[link]');
  });

  it('removes invisible and bidirectional control characters that could disguise text, and keeps the joiners that Persian and Hindi need', () => {
    expect(plain('a\u202Eb\u2066c\u200Bd\u2060e\uFEFFf\u0000g')).toBe('abcdefg');
    expect(plain('می\u200Cشود')).toBe('می\u200Cشود');
    expect(plain('क्\u200Dष')).toBe('क्\u200Dष');
    expect(plain('line one\n\n\nline   two\t!')).toBe('line one\n\nline two !');
  });

  it('truncates what is too long and never returns more than asked', () => {
    expect(plain('x'.repeat(5000), 100)).toHaveLength(100);
  });

  it('never produces anything a link could be made from: no field of the view is a URL scheme', () => {
    const output = rendered(view());
    expect(output).not.toMatch(/\b[a-z][a-z0-9+.-]*:\/\//i);
  });
});

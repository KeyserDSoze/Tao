import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDemoRoom } from '../../src/mobile/src/services/demoRoom';
import { RoomFlow } from '../../src/mobile/src/services/roomFlow';
import { buildRoomView } from '../../src/mobile/src/services/roomView';
import { parseRoomOutcome } from '../../src/mobile/src/services/room';
import { LOCALES, setLocale, translate } from '../../src/mobile/src/i18n';

const KEY = 'microsoft:00000000000000000000000000000d30:task:l|renew';
const OTHER = 'microsoft:00000000000000000000000000000d30:task:l|offer';
const titles = { [KEY]: 'Rinnovare il dominio aziendale', [OTHER]: 'Inviare l’offerta a ACME' };
const ask = { key: KEY, from: new Date('2026-12-21T00:00:00Z'), to: new Date('2026-12-24T00:00:00Z'), timeZone: 'Europe/Rome', language: 'it' };
afterEach(() => { vi.unstubAllGlobals(); setLocale('it', false); });

describe('the simulated room of the demo', () => {
  it('is a simulation and says so: no consent, no network, nothing real', async () => {
    const fetcher = vi.fn(async () => { throw new Error('the demo must not touch the network'); });
    vi.stubGlobal('fetch', fetcher);
    const room = createDemoRoom(titles);
    expect(room.simulated).toBe(true);
    const estimate = await room.estimate(ask, new AbortController().signal);
    expect(estimate.consentRequired).toBe(false);
    expect(estimate.model).toBe('demo');
    await expect(room.grantConsent(new AbortController().signal)).rejects.toThrow();
    const outcome = await room.run(ask, new AbortController().signal);
    expect(outcome.ideas.length).toBeGreaterThan(0);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('shows the same five agents and a typical cost, flagged as an estimate of a simulation', async () => {
    const estimate = await createDemoRoom(titles).estimate(ask, new AbortController().signal);
    expect(estimate.agents.map(a => a.id)).toEqual(
      ['brainstormer', 'devils-advocate', 'commitments-defender', 'evidence-verifier', 'twin-decider']);
    expect(estimate.estimate.calls).toBe(5);
    expect(estimate.fitsToday).toBe(true);
  });

  it('returns an outcome with the shape of the real one, which the strict reader accepts and the same view renders', async () => {
    const outcome = await createDemoRoom(titles).run(ask, new AbortController().signal);
    expect(parseRoomOutcome(outcome)).toEqual(outcome);
    const view = buildRoomView(outcome, { titles, simulated: true });
    expect(view.shown.length).toBeGreaterThan(0);
    expect(view.shown[0].cards[0].title).toBe('Rinnovare il dominio aziendale');
    expect(view.usage).toBeNull();
    expect(view.trace.length).toBeGreaterThan(0);
    expect(view.stop).toBeNull();
  });

  it('writes its ideas about the card that was chosen, in the language of the app, without any link', async () => {
    const room = createDemoRoom(titles);
    for (const { code } of LOCALES) {
      setLocale(code, false);
      const outcome = await room.run(ask, new AbortController().signal);
      const text = JSON.stringify(outcome);
      expect(text, code).toContain('Rinnovare il dominio aziendale');
      expect(text, code).not.toMatch(/https?:|www\./i);
      expect(outcome.ideas[0].text, code).toBe(translate(code, 'demo.room.idea1', { title: titles[KEY] }));
    }
  });

  it('cites only the card the user chose', async () => {
    const outcome = await createDemoRoom(titles).run(ask, new AbortController().signal);
    expect(outcome.cards).toEqual([{ ref: 'c1', key: KEY }]);
    expect(outcome.ideas.every(i => i.refs.every(r => r === 'c1'))).toBe(true);
  });

  it('goes through the same flow as the real room: cost first, then the run', async () => {
    const flow = new RoomFlow(createDemoRoom(titles), ask);
    await flow.load();
    expect(flow.getSnapshot().phase).toBe('ready');
    await flow.start();
    expect(flow.getSnapshot().phase).toBe('done');
  });
});

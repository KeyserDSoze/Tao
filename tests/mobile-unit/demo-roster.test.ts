import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { shouldOfferRoster } from '../../src/mobile/src/services/rosterInvite';

/**
 * The public demo (GitHub Pages) keeps nothing and calls no /agents or /consents: the agents there are the simulated ones.
 * The behaviour is proved in the browser by e2e/agents-demo.spec.ts; these are the guards on the code that makes it so.
 */
const mobile = path.resolve(__dirname, '../../src/mobile/src');
const source = (file: string) => readFileSync(path.join(mobile, file), 'utf8');

describe('the demo never gets the roster of agents', () => {
  it('never offers the roster: the offer is for a signed-in user whose consents were read', () => {
    for (const consent of ['pending', 'unknown', 'none', 'given'] as const)
      expect(shouldOfferRoster({ signedIn: false, consent, answer: null, shown: false, busy: false, agents: 3, others: ['none', 'none'] })).toBe(false);
  });

  it('the chat reads the consents and talks to the server only for an account that is not the demo', () => {
    const chat = source('components/ChatHome.tsx');
    // The read of the consents of the roster is guarded by "not simulated" and by an api, which the demo does not have.
    expect(chat).toMatch(/if \(!simulated && api && consents\.current\) \{\s*consent = rosterConsentOf\(/);
    // The server is given to the agents only with the consent, and the mode of the demo is its own.
    expect(chat).toMatch(/api: consent === 'given' \? api : null,\s*mode: simulated \? 'demo' : consent === 'given' \? 'roster' : 'session'/);
    // The only places that ask for the consents of the roster in the chat are the shared read of the opening.
    expect(chat.match(/\.listConsents\(/g)!.length).toBeLessThanOrEqual(2);
    expect(source('app/index.tsx')).toMatch(/api=\{signedIn \? apiRef\.current : null\}/);
  });

  it('the settings card of the roster is drawn only with an api (signed in)', () => {
    const settings = source('components/SettingsPanel.tsx');
    const card = settings.indexOf('settings-roster-card');
    expect(card).toBeGreaterThan(-1);
    expect(settings.slice(settings.lastIndexOf('{api && (', card), card)).toMatch(/^\{api && \(\s*<View testID="$/);
  });
});

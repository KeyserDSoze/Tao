import { describe, expect, it, vi } from 'vitest';
import {
  ROSTER_INVITE_KEY, rosterConsentOf, sharedConsents, shouldOfferRoster, type InviteState, type RosterConsent
} from '../../src/mobile/src/services/rosterInvite';
import { conversationsInviteState } from '../../src/mobile/src/services/conversationInvite';
import { loadInviteAnswer, pushInviteState, saveInviteAnswer } from '../../src/mobile/src/services/pushInvite';
import { purposeLabelKey } from '../../src/mobile/src/services/consentLedgerView';
import { LOCALES, catalogs, translate } from '../../src/mobile/src/i18n';
import type { ConsentDto } from '../../src/mobile/src/services/memoryApi';

const eligible = {
  signedIn: true, consent: 'none' as RosterConsent, answer: null, shown: false, busy: false, agents: 3,
  others: ['none', 'none'] as InviteState[]
};

describe('the one-time offer to keep the agents', () => {
  it('is made once, to a signed-in user whose consents were read, who has agents on the screen and none kept', () => {
    expect(shouldOfferRoster(eligible)).toBe(true);
  });

  it.each([
    ['signed out', { signedIn: false }],
    ['the consent is already given', { consent: 'given' as const }],
    ['the consents could not be read (no guess)', { consent: 'unknown' as const }],
    ['the consents are not read yet', { consent: 'pending' as const }],
    ['said later', { answer: 'later' as const }],
    ['said never', { answer: 'never' as const }],
    ['already put in front of the user in this chat', { shown: true }],
    ['the chat is busy with something else (a setup, a room, a speech question)', { busy: true }],
    ['there is no agent on the screen: there is nothing to keep', { agents: 0 }]
  ])('is not made when %s', (_name, change) => expect(shouldOfferRoster({ ...eligible, ...change })).toBe(false));
});

describe('one invite at a time: the roster waits for the others and never shares a session with them', () => {
  it.each<[string, InviteState[], boolean]>([
    ['nothing else is going to be offered', ['none', 'none'], true],
    ['the conversations are about to be offered', ['due', 'none'], false],
    ['the notifications are about to be offered', ['none', 'due'], false],
    ['the conversations invite was already made in this session', ['shown', 'none'], false],
    ['the notifications invite was already made in this session', ['none', 'shown'], false],
    ['the notifications are not known yet (the device is still being looked at)', ['none', 'unknown'], false],
    ['the conversations are not known yet', ['unknown', 'none'], false],
    ['both are going to be offered', ['due', 'due'], false]
  ])('when %s the roster invite is made: %s', (_name, others, offered) => {
    expect(shouldOfferRoster({ ...eligible, others })).toBe(offered);
  });

  it('waits for any invite whose state is not known, and is made when there is no other invite to wait for', () => {
    expect(shouldOfferRoster({ ...eligible, others: [] })).toBe(true);
    expect(shouldOfferRoster({ ...eligible, others: ['unknown'] })).toBe(false);
  });
});

describe('what the conversations invite is doing', () => {
  const state = (over: Partial<Parameters<typeof conversationsInviteState>[0]> = {}) =>
    conversationsInviteState({ signedIn: true, consent: 'none', answer: null, shown: false, ...over });

  it('is due while it has not been made and may be, and shown once it was', () => {
    expect(state()).toBe('due');
    expect(state({ shown: true })).toBe('shown');
  });

  it('is shown once it was made even if the person then accepted: the roster does not come right after', () => {
    expect(state({ shown: true, consent: 'given' })).toBe('shown');
  });

  it('is shown when the answer was "later" (it was made earlier in this browser session), none for "never"', () => {
    expect(state({ answer: 'later' })).toBe('shown');
    expect(state({ answer: 'never' })).toBe('none');
  });

  it('is none when it will not be made: the consent is given, signed out, or the consents could not be read', () => {
    expect(state({ consent: 'given' })).toBe('none');
    expect(state({ signedIn: false })).toBe('none');
    expect(state({ consent: 'unknown' })).toBe('none');
  });

  it('is unknown until the consents are read', () => {
    expect(state({ consent: 'pending' })).toBe('unknown');
  });
});

describe('what the notifications invite is doing', () => {
  const state = (over: Partial<Parameters<typeof pushInviteState>[0]> = {}) =>
    pushInviteState({ signedIn: true, loaded: true, support: 'ready', on: false, answer: null, shown: false, ...over });

  it('is due when this device can have notifications, has none and nobody answered', () => {
    expect(state()).toBe('due');
  });

  it('is unknown until the device and the server have been looked at', () => {
    expect(state({ loaded: false })).toBe('unknown');
  });

  it('is none when it will not be made: signed out, no support, already on, or never', () => {
    expect(state({ signedIn: false })).toBe('none');
    expect(state({ signedIn: false, loaded: false })).toBe('none');
    expect(state({ support: 'unsupported' })).toBe('none');
    expect(state({ on: true })).toBe('none');
    expect(state({ answer: 'never' })).toBe('none');
  });

  it('is shown once it was made, whatever happened after, and when the answer was "later"', () => {
    expect(state({ shown: true })).toBe('shown');
    expect(state({ shown: true, on: true })).toBe('shown');
    expect(state({ answer: 'later' })).toBe('shown');
  });
});

describe('a whole session, with the three invites', () => {
  /** What the chat would offer at each moment, given what the others are doing: the roster is the last of the three. */
  function offered(conversations: Parameters<typeof conversationsInviteState>[0], push: Parameters<typeof pushInviteState>[0]) {
    return shouldOfferRoster({
      ...eligible, others: [conversationsInviteState(conversations), pushInviteState(push)]
    });
  }
  const conversations = { signedIn: true, consent: 'none' as const, answer: null, shown: false };
  const push = { signedIn: true, loaded: true, support: 'ready' as const, on: false, answer: null, shown: false };

  it('does not offer the roster in the session where the conversations were offered, whatever the answer', () => {
    expect(offered(conversations, push)).toBe(false);
    expect(offered({ ...conversations, shown: true }, { ...push, support: 'unsupported' })).toBe(false);
    expect(offered({ ...conversations, shown: true, consent: 'given' }, { ...push, support: 'unsupported' })).toBe(false);
  });

  it('does not offer the roster in the session where the notifications were offered', () => {
    expect(offered({ ...conversations, consent: 'given' }, push)).toBe(false);
    expect(offered({ ...conversations, consent: 'given' }, { ...push, shown: true, on: true })).toBe(false);
  });

  it('offers the roster in a session where nothing else is going to be offered', () => {
    expect(offered({ ...conversations, consent: 'given' }, { ...push, on: true })).toBe(true);
    expect(offered({ ...conversations, answer: 'never' }, { ...push, answer: 'never' })).toBe(true);
    expect(offered({ ...conversations, consent: 'given' }, { ...push, support: 'unsupported' })).toBe(true);
  });
});

describe('the consent of the roster, as the chat reads it from the grants', () => {
  const grant = (over: Partial<ConsentDto> = {}): ConsentDto => ({
    id: 'g', source: 'assistant', purpose: 'assistant.roster', policyVersion: 'roster-v1', grantedAt: '', expiresAt: '', revokedAt: null,
    active: true, ...over
  });

  it('is given when an active grant of the purpose is among them, none when it is not, unknown when they could not be read', () => {
    expect(rosterConsentOf([grant()])).toBe('given');
    expect(rosterConsentOf([grant({ active: false }), grant({ purpose: 'assistant.agents' })])).toBe('none');
    expect(rosterConsentOf([])).toBe('none');
    expect(rosterConsentOf(null)).toBe('unknown');
  });
});

describe('the consents the chat reads when it opens', () => {
  const grant = (purpose: string): ConsentDto => ({
    id: purpose, source: 'assistant', purpose, policyVersion: 'x', grantedAt: '', expiresAt: '', revokedAt: null, active: true
  });

  it('are read once, however many things of the chat ask for them: the conversations and the roster share one request', async () => {
    const listConsents = vi.fn(async () => [grant('assistant.roster')]);
    const shared = sharedConsents({ listConsents });
    const [a, b] = await Promise.all([shared.listConsents(), shared.listConsents()]);
    expect(await shared.listConsents()).toBe(a);
    expect(b).toBe(a);
    expect(listConsents).toHaveBeenCalledOnce();
  });

  it('share a failure too, and do not ask again behind the back of the chat: the answer is "unknown", never a guess', async () => {
    const listConsents = vi.fn(async (): Promise<ConsentDto[]> => { throw new Error('down'); });
    const shared = sharedConsents({ listConsents });
    await expect(shared.listConsents()).rejects.toThrow('down');
    await expect(shared.listConsents()).rejects.toThrow('down');
    expect(listConsents).toHaveBeenCalledOnce();
    expect(rosterConsentOf(await shared.listConsents().catch(() => null))).toBe('unknown');
  });

  it('read nothing until somebody asks', () => {
    const listConsents = vi.fn(async () => []);
    sharedConsents({ listConsents });
    expect(listConsents).not.toHaveBeenCalled();
  });
});

describe('the answer to the invite', () => {
  const store = () => {
    const data = new Map<string, string>();
    return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  };

  it('is kept apart from the answers to the other invites', () => {
    const local = store(), session = store();
    expect(ROSTER_INVITE_KEY).toBe('tao.roster.invite');
    saveInviteAnswer(local, session, 'never', ROSTER_INVITE_KEY);
    expect(loadInviteAnswer(local, session, ROSTER_INVITE_KEY)).toBe('never');
    expect(loadInviteAnswer(local, session)).toBeNull();
    expect(loadInviteAnswer(local, session, 'tao.conversations.invite')).toBeNull();
  });

  it('"later" lasts for the session only, "never" for good, and nothing but the word of the answer is stored', () => {
    const local = store(), session = store();
    saveInviteAnswer(local, session, 'later', ROSTER_INVITE_KEY);
    expect(loadInviteAnswer(local, session, ROSTER_INVITE_KEY)).toBe('later');
    expect(loadInviteAnswer(local, store(), ROSTER_INVITE_KEY)).toBeNull();
    const seen: string[] = [];
    const spy = { setItem: (k: string, v: string) => { seen.push(k + '=' + v); } };
    saveInviteAnswer(spy, spy, 'never', ROSTER_INVITE_KEY);
    expect(seen).toEqual(['tao.roster.invite=never']);
  });
});

describe('the consent ledger', () => {
  it('knows the purpose of the roster and says it in every language, as "agents that stay with you" and never as AI by itself', () => {
    expect(purposeLabelKey('assistant.roster')).toBe('ledger.purpose.assistant.roster');
    expect(translate('it', 'ledger.purpose.assistant.roster')).toBe('Agenti che restano con te');
    expect(translate('en', 'ledger.purpose.assistant.roster')).toBe('Agents that stay with you');
    for (const { code } of LOCALES) expect(catalogs[code]['ledger.purpose.assistant.roster'], code).toBeTruthy();
  });
});

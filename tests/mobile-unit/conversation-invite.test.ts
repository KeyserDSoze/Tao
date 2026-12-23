import { describe, expect, it } from 'vitest';
import { loadInviteAnswer, saveInviteAnswer } from '../../src/mobile/src/services/pushInvite';
import { CONVERSATIONS_INVITE_KEY, shouldOfferConversations } from '../../src/mobile/src/services/conversationInvite';

const eligible = { signedIn: true, consent: 'none' as const, answer: null, shown: false, busy: false };

describe('the one-time offer to keep the conversations', () => {
  it('is made once, to a signed-in user whose consents were read and who has none for the conversations', () => {
    expect(shouldOfferConversations(eligible)).toBe(true);
  });

  it.each([
    ['signed out', { signedIn: false }],
    ['the consent is already given', { consent: 'given' as const }],
    ['the consents could not be read (no guess)', { consent: 'unknown' as const }],
    ['the consents are not read yet', { consent: 'pending' as const }],
    ['said later', { answer: 'later' as const }],
    ['said never', { answer: 'never' as const }],
    ['already put in front of the user in this chat', { shown: true }],
    ['the chat is busy with something else (a setup, a room)', { busy: true }]
  ])('is not made when %s', (_name, change) => expect(shouldOfferConversations({ ...eligible, ...change })).toBe(false));
});

describe('the answer to it', () => {
  const store = () => {
    const data = new Map<string, string>();
    return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  };

  it('is kept apart from the answer to the offer of notifications: saying never to one is not saying never to the other', () => {
    const local = store(), session = store();
    saveInviteAnswer(local, session, 'never', CONVERSATIONS_INVITE_KEY);
    expect(loadInviteAnswer(local, session, CONVERSATIONS_INVITE_KEY)).toBe('never');
    expect(loadInviteAnswer(local, session)).toBeNull();
    saveInviteAnswer(local, session, 'later');
    expect(loadInviteAnswer(local, session)).toBe('later');
    expect(loadInviteAnswer(local, store(), CONVERSATIONS_INVITE_KEY)).toBe('never');
  });

  it('"later" lasts for the session only, "never" for good', () => {
    const local = store(), session = store();
    saveInviteAnswer(local, session, 'later', CONVERSATIONS_INVITE_KEY);
    expect(loadInviteAnswer(local, session, CONVERSATIONS_INVITE_KEY)).toBe('later');
    expect(loadInviteAnswer(local, store(), CONVERSATIONS_INVITE_KEY)).toBeNull();
  });

  it('stores nothing but the word of the answer: no text of the chat, no identity', () => {
    const local = store(), session = store();
    const seen: string[] = [];
    const spy = { setItem: (k: string, v: string) => { seen.push(k + '=' + v); } };
    saveInviteAnswer(spy, spy, 'never', CONVERSATIONS_INVITE_KEY);
    expect(seen).toEqual(['tao.conversations.invite=never']);
    expect(local.getItem(CONVERSATIONS_INVITE_KEY)).toBeNull();
    expect(session.getItem(CONVERSATIONS_INVITE_KEY)).toBeNull();
  });
});

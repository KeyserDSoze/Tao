import type { InviteAnswer, InviteState } from './pushInvite';

export const CONVERSATIONS_INVITE_KEY = 'tao.conversations.invite';

/** What the first read of the consents said: `pending` until it is read, `unknown` when it could not be read. */
export type ConversationsConsent = 'pending' | 'unknown' | 'given' | 'none';

/**
 * The offer to keep the conversations is made once, in the chat, to a signed-in user who has not got the consent and
 * has not said later or never. It is never made on a guess (consents not read), twice in the same chat, or while the
 * chat is busy with something else.
 */
export function shouldOfferConversations(input: {
  signedIn: boolean; consent: ConversationsConsent; answer: 'never' | 'later' | null; shown: boolean; busy: boolean;
}): boolean {
  return input.signedIn && input.consent === 'none' && input.answer === null && !input.shown && !input.busy;
}

/**
 * What the offer to keep the conversations is doing, as far as the other invites are concerned (one invite at a time): `shown`
 * once it was made in this session (even if the person accepted, and also when the answer was "later", which is only the word of
 * an offer made earlier in this browser session), `due` while it may still be made, `unknown` until the consents are read.
 */
export function conversationsInviteState(input: {
  signedIn: boolean; consent: ConversationsConsent; answer: InviteAnswer; shown: boolean;
}): InviteState {
  if (!input.signedIn) return 'none';
  if (input.shown || input.answer === 'later') return 'shown';
  if (input.consent === 'pending') return 'unknown';
  return input.consent === 'none' && input.answer === null ? 'due' : 'none';
}

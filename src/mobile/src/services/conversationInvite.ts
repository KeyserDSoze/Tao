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

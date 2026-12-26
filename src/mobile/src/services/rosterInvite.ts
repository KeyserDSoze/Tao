import type { ConsentDto, MemoryApi } from './memoryApi';
import { activeRosterGrant } from './agentRoster';
import type { InviteAnswer, InviteState } from './pushInvite';

export type { InviteState } from './pushInvite';

export const ROSTER_INVITE_KEY = 'tao.roster.invite';

/** What the first read of the consents said: `pending` until it is read, `unknown` when it could not be read. */
export type RosterConsent = 'pending' | 'unknown' | 'given' | 'none';

/** The consent of the roster from the grants of the user; null means the grants could not be read (no guess). */
export const rosterConsentOf = (grants: readonly ConsentDto[] | null): RosterConsent =>
  grants === null ? 'unknown' : activeRosterGrant(grants) ? 'given' : 'none';

/**
 * The offer to keep the agents is made once, in the chat, under the agents of the session, to a signed-in user who has not got
 * the consent and has not said later or never. It is never made on a guess (consents not read), twice in the same chat, while
 * the chat is busy, or with no agent on the screen (there would be nothing to keep).
 *
 * One invite at a time: `others` is what each of the other invites (the conversations, the notifications) is doing. The roster
 * invite is the last in line: it waits while any of them is `unknown` or `due`, and is never made in a session in which one of
 * them was `shown`. So the three never share a session, whatever the answers.
 */
export function shouldOfferRoster(input: {
  signedIn: boolean; consent: RosterConsent; answer: InviteAnswer; shown: boolean; busy: boolean; agents: number;
  others: readonly InviteState[];
}): boolean {
  return input.signedIn && input.consent === 'none' && input.answer === null && !input.shown && !input.busy &&
    input.agents > 0 && input.others.every(state => state === 'none');
}

/**
 * One read of the consents for everything the chat does when it opens: the conversations and the roster look at the same list,
 * so a signed-in chat makes a single `GET /consents` for both. The read starts when somebody asks first, and its failure is
 * shared (nobody asks again behind the back of the chat): a failure means "unknown", never a guess.
 */
export function sharedConsents(api: Pick<MemoryApi, 'listConsents'>): Pick<MemoryApi, 'listConsents'> {
  let read: Promise<ConsentDto[]> | null = null;
  return { listConsents: () => (read ??= api.listConsents()) };
}

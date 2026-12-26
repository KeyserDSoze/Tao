import type { PushSupport } from './pushClient';

const INVITE_KEY = 'tao.push.invite';

/** What the user said to the offer of notifications: "never" is permanent, "later" lasts for the session. */
export type InviteAnswer = 'never' | 'later' | null;

/** Offer notifications only to a signed-in user who can have them, has not got them and has not said no. */
export function shouldInvite(input: {
  signedIn: boolean; loaded: boolean; support: PushSupport; on: boolean; answer: InviteAnswer; otherPromptOpen: boolean;
}): boolean {
  return input.signedIn && input.loaded && input.support === 'ready' && !input.on && input.answer === null &&
    !input.otherPromptOpen;
}

/**
 * What an invite is doing, as far as the other invites are concerned (one invite at a time): `unknown` until what decides it is
 * read, `none` when it will not be made in this session, `due` when it is going to be, `shown` when it was already made.
 */
export type InviteState = 'unknown' | 'none' | 'due' | 'shown';

/** What the offer of notifications is doing: the roster invite is not made while this is anything but `none`. */
export function pushInviteState(input: {
  signedIn: boolean; loaded: boolean; support: PushSupport; on: boolean; answer: InviteAnswer; shown: boolean;
}): InviteState {
  if (!input.signedIn) return 'none';
  if (input.shown || input.answer === 'later') return 'shown';
  if (!input.loaded) return 'unknown';
  return input.support !== 'ready' || input.on || input.answer === 'never' ? 'none' : 'due';
}

/** `key` tells one invite from another: the notifications and the conversations each remember their own answer. */
export function loadInviteAnswer(local: Pick<Storage, 'getItem'> | null, session: Pick<Storage, 'getItem'> | null,
  key: string = INVITE_KEY): InviteAnswer {
  try {
    if (local?.getItem(key) === 'never') return 'never';
    return session?.getItem(key) === 'later' ? 'later' : null;
  } catch { return null; }
}

export function saveInviteAnswer(local: Pick<Storage, 'setItem'> | null, session: Pick<Storage, 'setItem'> | null,
  answer: 'never' | 'later', key: string = INVITE_KEY): void {
  try { (answer === 'never' ? local : session)?.setItem(key, answer); } catch { /* private mode */ }
}

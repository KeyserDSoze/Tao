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

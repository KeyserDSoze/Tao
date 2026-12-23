import { t } from '../i18n';

type TokenUser = { access_token?: string; expires_in?: number; expired?: boolean };

/** The part of the OIDC UserManager that hands out and renews tokens. */
export type TokenManager = {
  getUser(): Promise<TokenUser | null>;
  signinSilent(): Promise<TokenUser | null>;
  removeUser(): Promise<unknown>;
};

/** A token with less than this many seconds left is renewed before it is used. */
const RENEW_BELOW_SECONDS = 45;

/**
 * Where API requests get their bearer token. Requests that arrive together while the token is about to
 * expire share one silent sign-in: refresh tokens may rotate, and a second use of the old one could end the session.
 * A failed renewal drops the local session once and fails every request that was waiting for it.
 */
export function accessTokenSource(manager: TokenManager): () => Promise<string> {
  let renewing: Promise<string> | null = null;

  async function renew(): Promise<string> {
    try {
      const refreshed = await manager.signinSilent();
      if (!refreshed?.access_token || refreshed.expired) throw new Error(t('auth.expired'));
      return refreshed.access_token;
    } catch {
      await manager.removeUser();
      throw new Error(t('auth.expired'));
    }
  }

  function renewOnce(): Promise<string> {
    if (!renewing) {
      const attempt = renew().finally(() => { if (renewing === attempt) renewing = null; });
      renewing = attempt;
    }
    return renewing;
  }

  return async () => {
    const user = await manager.getUser();
    if (!user) throw new Error(t('auth.required'));
    if (user.expires_in !== undefined && user.expires_in < RENEW_BELOW_SECONDS) return renewOnce();
    if (!user.access_token || user.expired) {
      await manager.removeUser();
      throw new Error(t('auth.expired'));
    }
    return user.access_token;
  };
}

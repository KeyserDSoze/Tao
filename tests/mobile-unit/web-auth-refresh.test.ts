import { describe, expect, it, vi } from 'vitest';
import { accessTokenSource, type TokenManager } from '../../src/mobile/src/services/accessToken';

type FakeUser = { access_token: string; expires_in: number; expired: boolean };
const user = (token: string, expiresIn: number): FakeUser => ({ access_token: token, expires_in: expiresIn, expired: false });
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function manager(initial: FakeUser | null, silent: () => Promise<unknown>) {
  const state = { current: initial };
  const signinSilent = vi.fn(silent);
  const removeUser = vi.fn(async () => { state.current = null; });
  const fake = { getUser: async () => state.current, signinSilent, removeUser } as unknown as TokenManager;
  return { state, signinSilent, removeUser, fake };
}

describe('refreshing the access token is single-flight', () => {
  it('runs one silent sign-in for any number of parallel requests and gives them all the new token', async () => {
    const renewal = deferred<FakeUser>();
    const m = manager(user('old', 10), () => renewal.promise.then(next => { m.state.current = next; return next; }));
    const token = accessTokenSource(m.fake);

    const calls = Array.from({ length: 6 }, () => token());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(m.signinSilent).toHaveBeenCalledTimes(1);
    renewal.resolve(user('new', 300));

    expect(await Promise.all(calls)).toEqual(Array(6).fill('new'));
    expect(m.signinSilent).toHaveBeenCalledTimes(1);
    expect(m.removeUser).not.toHaveBeenCalled();
    // Once renewed nothing else is needed.
    expect(await token()).toBe('new');
    expect(m.signinSilent).toHaveBeenCalledTimes(1);
  });

  it('a failed renewal drops the local session once, fails every waiting request, and the next attempt starts again', async () => {
    const m = manager(user('old', 10), async () => { throw new Error('invalid_grant'); });
    const token = accessTokenSource(m.fake);

    const results = await Promise.allSettled([token(), token(), token()]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(m.signinSilent).toHaveBeenCalledTimes(1);
    expect(m.removeUser).toHaveBeenCalledTimes(1);

    // A later attempt (a new sign-in left a fresh user behind) is not blocked by the failed one.
    m.state.current = user('again', 10);
    m.signinSilent.mockImplementation(async () => { m.state.current = user('fresh', 300); return m.state.current; });
    expect(await token()).toBe('fresh');
    expect(m.signinSilent).toHaveBeenCalledTimes(2);
  });

  it('a silent sign-in that returns no usable token counts as a failure', async () => {
    const m = manager(user('old', 10), async () => ({ access_token: '', expired: true }));
    await expect(accessTokenSource(m.fake)()).rejects.toThrow();
    expect(m.removeUser).toHaveBeenCalledTimes(1);
  });

  it('does not renew a token that is still good, and refuses an expired one without calling the provider', async () => {
    const good = manager(user('good', 600), async () => user('never', 600));
    const token = accessTokenSource(good.fake);
    expect(await Promise.all([token(), token()])).toEqual(['good', 'good']);
    expect(good.signinSilent).not.toHaveBeenCalled();

    const expired = manager({ access_token: 'x', expires_in: 600, expired: true }, async () => user('never', 600));
    await expect(accessTokenSource(expired.fake)()).rejects.toThrow();
    expect(expired.signinSilent).not.toHaveBeenCalled();
    expect(expired.removeUser).toHaveBeenCalledTimes(1);

    await expect(accessTokenSource(manager(null, async () => null).fake)()).rejects.toThrow();
  });
});

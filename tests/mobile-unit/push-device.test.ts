import { describe, expect, it } from 'vitest';
import {
  adoptOrDropDevice, detachThisDevice, ownsDevice, parseStoredSubscription, serializeStoredSubscription,
  type PushDevice, type PushDeviceStore, type StoredSubscription
} from '../../src/mobile/src/services/pushDevice';

/** One browser shared by two people: a service-worker subscription plus the id kept in localStorage. */
function sharedBrowser(initial: { subscribed?: boolean; record?: StoredSubscription | null } = {}) {
  const state = { subscribed: initial.subscribed ?? false, record: initial.record ?? null, unsubscribeCalls: 0 };
  const store: PushDeviceStore = { read: () => state.record, write: record => { state.record = record; } };
  const device: PushDevice = {
    subscribed: async () => state.subscribed,
    unsubscribe: async () => { state.unsubscribeCalls++; state.subscribed = false; }
  };
  const subscribe = (owner: string, id: string) => { state.subscribed = true; state.record = { id, owner }; };
  return { state, store, device, subscribe };
}

describe('the stored subscription id remembers whose it is', () => {
  it('round-trips and still reads the value written before owners were recorded', () => {
    const record = { id: 'sub-1', owner: 'user-a' };
    expect(parseStoredSubscription(serializeStoredSubscription(record))).toEqual(record);
    expect(parseStoredSubscription('sub-legacy')).toEqual({ id: 'sub-legacy', owner: null });
    expect(parseStoredSubscription(null)).toBeNull();
    expect(parseStoredSubscription('')).toBeNull();
    expect(parseStoredSubscription('{"id":42}')).toBeNull();
  });

  it('is owned only by the user it was recorded for', () => {
    expect(ownsDevice({ id: 'x', owner: 'user-a' }, 'user-a')).toBe(true);
    expect(ownsDevice({ id: 'x', owner: 'user-a' }, 'user-b')).toBe(false);
    expect(ownsDevice({ id: 'x', owner: null }, 'user-a')).toBe(false);
    expect(ownsDevice({ id: 'x', owner: 'user-a' }, null)).toBe(false);
    expect(ownsDevice(null, 'user-a')).toBe(false);
  });
});

describe('logout takes this device off the user', () => {
  it('unsubscribes the browser, deletes the row on the server and forgets the id', async () => {
    const browser = sharedBrowser();
    browser.subscribe('user-a', 'sub-a');
    const deleted: string[] = [];

    await detachThisDevice(browser.store, browser.device, async id => { deleted.push(id); });

    expect(browser.state.subscribed).toBe(false);
    expect(browser.state.record).toBeNull();
    expect(deleted).toEqual(['sub-a']);
  });

  it('still removes everything local when the server fails, and never throws', async () => {
    const browser = sharedBrowser();
    browser.subscribe('user-a', 'sub-a');
    await expect(detachThisDevice(browser.store, browser.device, async () => { throw new Error('offline'); }))
      .resolves.toBeUndefined();
    expect(browser.state.subscribed).toBe(false);
    expect(browser.state.record).toBeNull();
  });

  it('does not let a hanging server block the logout', async () => {
    const browser = sharedBrowser();
    browser.subscribe('user-a', 'sub-a');
    const started = Date.now();
    await detachThisDevice(browser.store, browser.device, () => new Promise<void>(() => { /* never answers */ }), 40);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(browser.state.subscribed).toBe(false);
    expect(browser.state.record).toBeNull();
  });

  it('works without a token (expired session): local cleanup only', async () => {
    const browser = sharedBrowser();
    browser.subscribe('user-a', 'sub-a');
    await detachThisDevice(browser.store, browser.device, null);
    expect(browser.state.subscribed).toBe(false);
    expect(browser.state.record).toBeNull();
  });

  it('survives a browser without push and a device that refuses to unsubscribe', async () => {
    const browser = sharedBrowser({ subscribed: false, record: null });
    await expect(detachThisDevice(browser.store, browser.device, async () => undefined)).resolves.toBeUndefined();
    const stubborn: PushDevice = { subscribed: async () => true, unsubscribe: async () => { throw new Error('no'); } };
    await expect(detachThisDevice(browser.store, stubborn, null)).resolves.toBeUndefined();
    const broken: PushDevice = { subscribed: () => { throw new Error('sync'); }, unsubscribe: async () => undefined };
    await expect(detachThisDevice(browser.store, broken, () => { throw new Error('sync'); })).resolves.toBeUndefined();
  });
});

describe('a different user on the same browser never inherits the previous subscription', () => {
  it('after a proper logout, user B starts with notifications off', async () => {
    const browser = sharedBrowser();
    browser.subscribe('user-a', 'sub-a');
    await detachThisDevice(browser.store, browser.device, async () => undefined);

    expect(await adoptOrDropDevice(browser.store, browser.device, 'user-b')).toBe(false);
  });

  it('when A never logged out, B does not see "on" and A\'s subscription is removed from the browser', async () => {
    const browser = sharedBrowser();
    browser.subscribe('user-a', 'sub-a');

    expect(await adoptOrDropDevice(browser.store, browser.device, 'user-b')).toBe(false);
    expect(browser.state.subscribed).toBe(false);
    expect(browser.state.record).toBeNull();
  });

  it('a subscription with no recorded owner (older version) is not trusted either', async () => {
    const browser = sharedBrowser({ subscribed: true, record: { id: 'sub-old', owner: null } });
    expect(await adoptOrDropDevice(browser.store, browser.device, 'user-a')).toBe(false);
    expect(browser.state.subscribed).toBe(false);
  });

  it('the owner keeps their own subscription', async () => {
    const browser = sharedBrowser();
    browser.subscribe('user-a', 'sub-a');
    expect(await adoptOrDropDevice(browser.store, browser.device, 'user-a')).toBe(true);
    expect(browser.state.subscribed).toBe(true);
    expect(browser.state.unsubscribeCalls).toBe(0);
  });

  it('with no subscription in the browser there is nothing to adopt and a stale id is forgotten', async () => {
    const browser = sharedBrowser({ subscribed: false, record: { id: 'sub-a', owner: 'user-a' } });
    expect(await adoptOrDropDevice(browser.store, browser.device, 'user-a')).toBe(false);
    expect(browser.state.record).toBeNull();
  });

  it('without a known user nothing is adopted', async () => {
    const browser = sharedBrowser();
    browser.subscribe('user-a', 'sub-a');
    expect(await adoptOrDropDevice(browser.store, browser.device, null)).toBe(false);
    expect(browser.state.subscribed).toBe(true);
  });
});

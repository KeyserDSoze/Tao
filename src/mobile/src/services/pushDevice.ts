// Who a browser's Web Push subscription belongs to. The subscription lives in the browser (service worker),
// not in the account: on a shared device it must go with the user who made it.

/** The server's id of this browser's subscription and the user (token subject) who created it. */
export type StoredSubscription = { id: string; owner: string | null };

export type PushDeviceStore = { read(): StoredSubscription | null; write(record: StoredSubscription | null): void };
export type PushDevice = { subscribed(): Promise<boolean>; unsubscribe(): Promise<void> };

export const serializeStoredSubscription = (record: StoredSubscription): string => JSON.stringify(record);

/** Reads the stored value; a plain id (written before owners were recorded) has no owner. */
export function parseStoredSubscription(raw: string | null): StoredSubscription | null {
  if (!raw) return null;
  if (!raw.startsWith('{')) return { id: raw, owner: null };
  try {
    const value = JSON.parse(raw) as { id?: unknown; owner?: unknown };
    if (typeof value.id !== 'string' || !value.id) return null;
    return { id: value.id, owner: typeof value.owner === 'string' && value.owner ? value.owner : null };
  } catch { return null; }
}

export const ownsDevice = (record: StoredSubscription | null, owner: string | null): boolean =>
  record !== null && owner !== null && record.owner === owner;

/**
 * At sign-in: is the subscription in this browser the signed-in user's? Anything else (left by someone
 * who did not log out, or by a version that did not record the owner) is removed, so that its
 * notifications stop and cannot be shown as "on" for this user.
 */
export async function adoptOrDropDevice(store: PushDeviceStore, device: PushDevice, owner: string | null): Promise<boolean> {
  if (owner === null) return false;
  const record = store.read();
  const subscribed = await device.subscribed().catch(() => false);
  if (subscribed && ownsDevice(record, owner)) return true;
  if (subscribed) await device.unsubscribe().catch(() => undefined);
  if (record) store.write(null);
  return false;
}

/**
 * At logout, before the token is thrown away: forget the id, unsubscribe the browser and delete the
 * row on the server (`server` is null when there is no valid token any more). Best effort and
 * bounded in time: a slow or unreachable API never keeps the user from logging out.
 */
export async function detachThisDevice(store: PushDeviceStore, device: PushDevice,
  server: ((id: string) => Promise<void>) | null, timeoutMs = 3000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const record = store.read();
    store.write(null);
    const work = Promise.allSettled([
      Promise.resolve().then(() => device.subscribed()).then(on => on ? device.unsubscribe() : undefined),
      Promise.resolve().then(() => record && server ? server(record.id) : undefined)
    ]);
    const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); });
    await Promise.race([work, limit]);
  } catch { /* best effort: the logout goes on */ } finally { clearTimeout(timer); }
}

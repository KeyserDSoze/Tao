import { describe, expect, it, vi } from 'vitest';
import { bootSignedIn } from '../../src/mobile/src/services/chatBoot';
import { ConversationStore } from '../../src/mobile/src/services/conversation';
import type { SettingsResponseDto } from '../../src/mobile/src/services/memoryApi';
import type { SettingsDto } from '../../src/mobile/src/services/setupFlow';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const settings = (over: Partial<SettingsDto> = {}): SettingsDto => ({
  displayName: 'Ale', workStart: '09:00', workEnd: '18:00',
  tools: { outlook: true, teams: false, microsoftTodo: false, gmail: false, googleCalendar: false, googleTasks: false, crm: null },
  accounts: [], agentMode: 'read_only', onboardingCompletedAt: null, ...over
});
const state = (over: Partial<SettingsResponseDto> = {}): SettingsResponseDto => ({
  settings: settings(), providers: [], accounts: [], ...over
});

function sink() {
  return { apply: vi.fn(), say: vi.fn(), fail: vi.fn() };
}

describe('the signed-in chat opens only for the session that asked', () => {
  it('applies the settings and says the greeting while the session is current', async () => {
    const store = new ConversationStore();
    const out = sink();
    await bootSignedIn({
      api: { settings: async () => state({ ai: { briefing: 'server' } }), recap: async () => ({ days: [] }) },
      profileName: 'Ale', now: new Date('2026-12-23T08:00:00'), alive: store.session().alive, ...out
    });
    expect(out.apply).toHaveBeenCalledTimes(1);
    expect(out.apply.mock.calls[0][0]).toMatchObject({ assistant: true });
    expect(out.say).toHaveBeenCalled();
    expect(out.say.mock.calls[0][1]).toBe(true); // the greeting is the hero line
    expect(out.fail).not.toHaveBeenCalled();
  });

  it('a response of the previous user, arriving after the next user signed in, is thrown away', async () => {
    const store = new ConversationStore();
    const slow = deferred<SettingsResponseDto>();
    const userA = sink();
    const sessionA = store.session();
    const booting = bootSignedIn({
      api: { settings: () => slow.promise, recap: async () => ({ days: [] }) },
      profileName: 'Anna', now: new Date('2026-12-23T08:00:00'), alive: sessionA.alive, ...userA
    });
    // Logout and a new user: what the old boolean `live` ref could not tell apart, because the effect of the
    // new session had already set it back to true.
    store.reset();
    const userB = sink();
    await bootSignedIn({
      api: { settings: async () => state({ settings: settings({ displayName: 'Bruno' }) }), recap: async () => ({ days: [] }) },
      profileName: 'Bruno', now: new Date('2026-12-23T08:00:00'), alive: store.session().alive, ...userB
    });
    slow.resolve(state({ settings: settings({ displayName: 'Anna' }) }));
    await booting;
    expect(userA.apply).not.toHaveBeenCalled();
    expect(userA.say).not.toHaveBeenCalled();
    expect(userA.fail).not.toHaveBeenCalled();
    expect(userB.apply).toHaveBeenCalledTimes(1);
    expect(userB.apply.mock.calls[0][0].settings.displayName).toBe('Bruno');
  });

  it('a late failure of the previous session is not reported to the next one either', async () => {
    const store = new ConversationStore();
    const slow = deferred<SettingsResponseDto>();
    const userA = sink();
    const booting = bootSignedIn({
      api: { settings: () => slow.promise, recap: async () => ({ days: [] }) },
      profileName: null, now: new Date(), alive: store.session().alive, ...userA
    });
    store.reset();
    slow.reject(new Error('boom'));
    await booting;
    expect(userA.fail).not.toHaveBeenCalled();
    expect(userA.say).not.toHaveBeenCalled();
  });

  it('asks for the day recap only after the setup was completed, and survives a recap that fails', async () => {
    const store = new ConversationStore();
    const recap = vi.fn(async () => { throw new Error('offline'); });
    const before = sink();
    await bootSignedIn({
      api: { settings: async () => state(), recap }, profileName: null, now: new Date(),
      alive: store.session().alive, ...before
    });
    expect(recap).not.toHaveBeenCalled();
    const after = sink();
    await bootSignedIn({
      api: { settings: async () => state({ settings: settings({ onboardingCompletedAt: '2026-12-01T09:00:00Z' }) }), recap },
      profileName: null, now: new Date(), alive: store.session().alive, ...after
    });
    expect(recap).toHaveBeenCalledTimes(1);
    expect(after.apply).toHaveBeenCalledTimes(1);
    expect(after.fail).not.toHaveBeenCalled();
  });

  it('reports a failure of the current session once', async () => {
    const store = new ConversationStore();
    const out = sink();
    await bootSignedIn({
      api: { settings: async () => { throw new Error('down'); }, recap: async () => ({ days: [] }) },
      profileName: null, now: new Date(), alive: store.session().alive, ...out
    });
    expect(out.fail).toHaveBeenCalledTimes(1);
    expect(out.apply).not.toHaveBeenCalled();
  });
});

describe('what has to be known before the greeting (a conversation taken up again)', () => {
  const api = { settings: async () => state(), recap: async () => ({ days: [] }) };

  it('starts at the same time as the settings and holds the greeting until it is done, so the old lines come first', async () => {
    const store = new ConversationStore();
    const order: string[] = [];
    const early = deferred<void>();
    const out = sink();
    out.say.mockImplementationOnce(() => { order.push('greeting'); });
    out.apply.mockImplementation(() => { order.push('apply'); });
    const booting = bootSignedIn({
      api: { ...api, settings: async () => { order.push('settings'); return state(); } },
      profileName: null, now: new Date(), alive: store.session().alive, ...out,
      before: async () => { order.push('before-start'); await early.promise; order.push('before-end'); }
    });
    await vi.waitFor(() => expect(order).toEqual(['before-start', 'settings']));
    expect(out.say).not.toHaveBeenCalled();
    early.resolve();
    await booting;
    expect(order).toEqual(['before-start', 'settings', 'before-end', 'apply', 'greeting']);
  });

  it('a hook that fails does not take the greeting away', async () => {
    const store = new ConversationStore();
    const out = sink();
    await bootSignedIn({
      api, profileName: null, now: new Date(), alive: store.session().alive, ...out,
      before: async () => { throw new Error('conversations down'); }
    });
    expect(out.say).toHaveBeenCalled();
    expect(out.fail).not.toHaveBeenCalled();
  });

  it('a session that ended while it waited says nothing at all', async () => {
    const store = new ConversationStore();
    const early = deferred<void>();
    const out = sink();
    const booting = bootSignedIn({
      api, profileName: null, now: new Date(), alive: store.session().alive, ...out, before: () => early.promise
    });
    store.reset();
    early.resolve();
    await booting;
    expect(out.apply).not.toHaveBeenCalled();
    expect(out.say).not.toHaveBeenCalled();
    expect(out.fail).not.toHaveBeenCalled();
  });

  it('without a hook nothing changes', async () => {
    const store = new ConversationStore();
    const out = sink();
    await bootSignedIn({ api, profileName: null, now: new Date(), alive: store.session().alive, ...out });
    expect(out.say).toHaveBeenCalled();
  });
});

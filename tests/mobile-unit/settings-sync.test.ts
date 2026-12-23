import { describe, expect, it } from 'vitest';
import {
  keepAccountLinks, linkConnectedAccount, saveSetupOnLatest, linkAccountOnLatest, type SettingsGateway
} from '../../src/mobile/src/services/settingsSync';
import {
  answer, startSetup, toSaveBody, type DraftAccount, type SettingsDto, type SetupState
} from '../../src/mobile/src/services/setupFlow';

const ID_A = '00000000-0000-4000-8000-00000000000a';
const ID_B = '00000000-0000-4000-8000-00000000000b';
const LINK_A = '11111111-0000-4000-8000-00000000000a';
const LINK_B = '11111111-0000-4000-8000-00000000000b';

const account = (over: Partial<DraftAccount> = {}): DraftAccount => ({
  id: ID_A, provider: 'microsoft', usage: 'work', label: 'Microsoft 365 di lavoro', connectedAccountId: null,
  delegations: ['calendar.read', 'mail.read', 'tasks.read', 'chats.read'], ...over
});
const settings = (accounts: DraftAccount[], over: Partial<SettingsDto> = {}): SettingsDto => ({
  displayName: 'Ale', workStart: '09:00', workEnd: '18:00',
  tools: { outlook: true, teams: false, microsoftTodo: false, gmail: false, googleCalendar: false, googleTasks: false, crm: null },
  accounts, agentMode: 'read_only', onboardingCompletedAt: '2026-12-01T09:00:00Z', ...over
});

/** The server replaces the whole document on every PUT and has no concurrency control. */
function fakeServer(initial: SettingsDto | null) {
  let stored = initial;
  const puts: ReturnType<typeof toSaveBody>[] = [];
  const gateway: SettingsGateway = {
    settings: async () => ({ settings: stored }),
    saveSettings: async body => {
      puts.push(body);
      const { completeOnboarding: _ignored, ...rest } = body;
      stored = { ...rest, onboardingCompletedAt: stored?.onboardingCompletedAt ?? '2026-12-23T08:00:00Z' };
      return stored;
    }
  };
  return { gateway, puts, get stored() { return stored; }, set stored(value) { stored = value; } };
}

describe('linkConnectedAccount (pure)', () => {
  it('links the target account and touches nothing else', () => {
    const latest = settings([account({ delegations: ['calendar.read'] }), account({ id: ID_B, provider: 'google', delegations: ['mail.read'] })]);
    const linked = linkConnectedAccount(latest, ID_A, 'microsoft', LINK_A)!;
    expect(linked.accounts[0]).toEqual({ ...latest.accounts[0], connectedAccountId: LINK_A });
    expect(linked.accounts[1]).toEqual(latest.accounts[1]);
    expect(latest.accounts[0].connectedAccountId).toBeNull();
  });

  it('falls back to a free account of the same provider when the target is gone, else does nothing', () => {
    const latest = settings([account({ id: ID_B })]);
    expect(linkConnectedAccount(latest, ID_A, 'microsoft', LINK_A)!.accounts[0].connectedAccountId).toBe(LINK_A);
    expect(linkConnectedAccount(latest, ID_A, 'google', LINK_A)).toBeNull();
  });

  it('does nothing when the connector account is already linked', () => {
    const latest = settings([account({ connectedAccountId: LINK_A }), account({ id: ID_B })]);
    expect(linkConnectedAccount(latest, ID_B, 'microsoft', LINK_A)).toBeNull();
  });
});

describe('connecting an account never writes back a stale settings copy', () => {
  it('keeps a delegation revoked in the settings after the chat copy was loaded', async () => {
    const chatCopy = settings([account()]);
    const server = fakeServer(chatCopy);
    // The user opens Settings and revokes mail.read: the server now differs from the chat's copy.
    server.stored = settings([account({ delegations: ['calendar.read', 'tasks.read', 'chats.read'] })]);

    const saved = await linkAccountOnLatest(server.gateway, ID_A, 'microsoft', LINK_A);

    expect(saved!.accounts[0].connectedAccountId).toBe(LINK_A);
    expect(saved!.accounts[0].delegations).not.toContain('mail.read');
    expect(server.puts).toHaveLength(1);
    expect(server.puts[0].accounts[0].delegations).toEqual(['calendar.read', 'tasks.read', 'chats.read']);
    expect(server.puts[0].completeOnboarding).toBe(false);
  });

  it('keeps changes of agent mode and hours made elsewhere', async () => {
    const server = fakeServer(settings([account()], { agentMode: 'act_with_confirmation', workEnd: '17:00' }));
    await linkAccountOnLatest(server.gateway, ID_A, 'microsoft', LINK_A);
    expect(server.puts[0]).toMatchObject({ agentMode: 'act_with_confirmation', workEnd: '17:00' });
  });

  it('does not write at all when there is nothing left to link', async () => {
    const server = fakeServer(null);
    expect(await linkAccountOnLatest(server.gateway, ID_A, 'microsoft', LINK_A)).toBeNull();
    expect(server.puts).toHaveLength(0);
  });
});

describe('re-running the guided setup keeps the links to connected accounts', () => {
  const finish = (steps: (string | string[])[], name = 'Ale') => {
    let n = 0;
    const ids = () => `22222222-0000-4000-8000-${String(++n).padStart(12, '0')}`;
    return steps.reduce<SetupState>((state, value) => answer(state, value, ids), startSetup(name)).draft;
  };
  const rerun = () => finish(['', 'work', ['outlook'], 'personal', ['gmail'], 'no', 'none', '08:00', '17:00', 'read_only', 'save']);

  it('reuses the id and the link of the matching provider and usage', () => {
    const previous = [
      account({ connectedAccountId: LINK_A }),
      account({ id: ID_B, provider: 'google', usage: 'personal', label: 'Gmail personale', connectedAccountId: LINK_B })
    ];
    const draft = rerun();
    expect(draft.accounts.every(a => a.connectedAccountId === null)).toBe(true);
    const merged = keepAccountLinks(previous, draft);
    expect(merged.accounts.map(a => [a.id, a.provider, a.usage, a.connectedAccountId])).toEqual([
      [ID_A, 'microsoft', 'work', LINK_A], [ID_B, 'google', 'personal', LINK_B]
    ]);
    // Delegations follow the answers of the new setup, not the old ones.
    expect(merged.accounts[0].delegations).toEqual(['calendar.read', 'mail.read']);
    expect(merged.workStart).toBe('08:00');
  });

  it('never moves a link to an account of another provider or another usage', () => {
    const previous = [account({ connectedAccountId: LINK_A, usage: 'personal' })];
    const merged = keepAccountLinks(previous, rerun());
    expect(merged.accounts.map(a => a.connectedAccountId)).toEqual([null, null]);
  });

  it('gives each link to a single account', () => {
    const previous = [account({ connectedAccountId: LINK_A })];
    const draft = finish(['', 'work', ['outlook'], 'no', 'microsoft', 'work', 'Cliente', 'no', 'none', 'variable', 'variable', 'read_only', 'save']);
    const merged = keepAccountLinks(previous, draft);
    expect(merged.accounts.filter(a => a.connectedAccountId === LINK_A)).toHaveLength(1);
    expect(merged.accounts[0].connectedAccountId).toBe(LINK_A);
  });

  it('saves the setup on top of the latest server copy and keeps the link', async () => {
    const server = fakeServer(settings([account({ connectedAccountId: LINK_A })]));
    const saved = await saveSetupOnLatest(server.gateway, rerun());
    expect(saved.accounts.find(a => a.provider === 'microsoft')!.connectedAccountId).toBe(LINK_A);
    expect(server.puts[0].completeOnboarding).toBe(true);
    expect(server.puts[0].accounts.find(a => a.provider === 'microsoft')!.id).toBe(ID_A);
  });

  it('saves a first setup as it is when the server has no settings yet', async () => {
    const server = fakeServer(null);
    const draft = rerun();
    const saved = await saveSetupOnLatest(server.gateway, draft);
    expect(saved.accounts.map(a => a.id)).toEqual(draft.accounts.map(a => a.id));
  });
});

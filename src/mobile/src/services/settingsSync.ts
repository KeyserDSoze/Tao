import type { ConnectorProviderId } from './memoryApi';
import { toSaveBody, type DraftAccount, type SettingsDto } from './setupFlow';

/**
 * The server replaces the whole settings document on every PUT and has no concurrency control.
 * Whatever the client writes must therefore start from what the server holds right now: a copy
 * kept in a component (for example the chat's, while the settings screen saved something else in
 * the meantime) would silently undo a revoked delegation or a changed mode.
 */
export type SettingsGateway = {
  settings(): Promise<{ settings: SettingsDto | null }>;
  saveSettings(body: ReturnType<typeof toSaveBody>): Promise<SettingsDto>;
};

/**
 * Links `connectedAccountId` to the declared account `targetId` of the latest settings. When that
 * account no longer exists (the setup was re-run meanwhile) a free account of the same provider
 * takes the link. Returns null when there is nothing to change.
 */
export function linkConnectedAccount(latest: SettingsDto, targetId: string, provider: ConnectorProviderId,
  connectedAccountId: string): SettingsDto | null {
  if (latest.accounts.some(a => a.connectedAccountId === connectedAccountId)) return null;
  const free = (a: DraftAccount) => a.provider === provider && !a.connectedAccountId;
  const target = latest.accounts.find(a => a.id === targetId && free(a)) ?? latest.accounts.find(free);
  if (!target) return null;
  return { ...latest, accounts: latest.accounts.map(a => a.id === target.id ? { ...a, connectedAccountId } : a) };
}

/** Reads the latest settings, links one account and saves; the rest of the document is the server's. */
export async function linkAccountOnLatest(api: SettingsGateway, targetId: string, provider: ConnectorProviderId,
  connectedAccountId: string): Promise<SettingsDto | null> {
  const { settings } = await api.settings();
  const next = settings && linkConnectedAccount(settings, targetId, provider, connectedAccountId);
  return next ? api.saveSettings(toSaveBody(next, false)) : null;
}

/**
 * A setup that starts from scratch has no links to connected accounts. Every new account takes
 * the id and the link of a previous account with the same provider and usage (the same label
 * first), each previous account at most once, so that a re-run does not make the user connect
 * everything again. Delegations stay the ones the new answers produced.
 */
export function keepAccountLinks(previous: readonly DraftAccount[], draft: SettingsDto): SettingsDto {
  const linked = previous.filter(a => a.connectedAccountId);
  const taken = new Set<string>();
  const chosen = new Map<string, DraftAccount>();
  for (const sameLabel of [true, false]) {
    for (const account of draft.accounts) {
      if (account.connectedAccountId || chosen.has(account.id)) continue;
      const match = linked.find(p => !taken.has(p.id) && p.provider === account.provider && p.usage === account.usage &&
        (!sameLabel || p.label === account.label));
      if (!match) continue;
      taken.add(match.id);
      chosen.set(account.id, match);
    }
  }
  return {
    ...draft,
    accounts: draft.accounts.map(account => {
      const match = chosen.get(account.id);
      return match ? { ...account, id: match.id, connectedAccountId: match.connectedAccountId } : account;
    })
  };
}

/** Saves the finished setup on top of the latest server copy so the links to connected accounts survive. */
export async function saveSetupOnLatest(api: SettingsGateway, draft: SettingsDto): Promise<SettingsDto> {
  const { settings } = await api.settings();
  return api.saveSettings(toSaveBody(settings ? keepAccountLinks(settings.accounts, draft) : draft, true));
}

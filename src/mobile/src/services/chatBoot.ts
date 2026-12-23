import { routesFrom, type AiRoutesDto } from './aiRouter';
import { greeting, openingLines, type DayRecapDto } from './chatScript';
import { CloudApiError, type ConnectorProviderDto, type MemoryApi } from './memoryApi';
import type { SettingsDto } from './setupFlow';
import { t } from '../i18n';

export type ChatBoot = {
  routes: AiRoutesDto;
  settings: SettingsDto | null;
  providers: ConnectorProviderDto[];
  /** Whether the server offers the AI daily plan (routes.briefing === 'server'). */
  assistant: boolean;
};

/**
 * What the signed-in chat does when it opens: read the settings (and the recap of the last days once the setup is
 * done), then greet. `alive` is the ticket of the session that asked: the answer of a session that ended while the
 * request was in flight (logout, another user) is dropped, and so is its failure. Nothing here touches React.
 *
 * `before` is what has to be known before the first word: the conversation taken up again goes on screen ahead of the
 * greeting. It starts together with the settings (one wait, not two) and its failure never takes the greeting away.
 */
export async function bootSignedIn({ api, profileName, now, alive, apply, say, fail, before }: {
  api: Pick<MemoryApi, 'settings' | 'recap'>;
  profileName: string | null;
  now: Date;
  alive: () => boolean;
  apply: (boot: ChatBoot) => void;
  say: (text: string, hero?: boolean) => void;
  fail: (message: string) => void;
  before?: () => Promise<void>;
}): Promise<void> {
  const early = before ? before().catch(() => undefined) : Promise.resolve();
  try {
    const state = await api.settings();
    const routes = routesFrom(state.ai);
    // Before the setup there is no day to recap: one request only.
    let recap: DayRecapDto[] = [];
    if (state.settings?.onboardingCompletedAt) {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      recap = (await api.recap(3, zone).catch(() => ({ days: [] as DayRecapDto[] }))).days;
    }
    await early;
    if (!alive()) return;
    apply({ routes, settings: state.settings, providers: state.providers, assistant: routes.briefing === 'server' });
    say(greeting(profileName, state.settings, now), true);
    for (const line of openingLines(state.settings, recap)) say(line);
  } catch (e) {
    if (alive()) fail(e instanceof CloudApiError ? e.message : t('chat.settingsFailed'));
  }
}

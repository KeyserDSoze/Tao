import { afterEach, describe, expect, it, vi } from 'vitest';
import { roomRequest } from '../../src/mobile/src/services/roomRequest';
import { deckWindow } from '../../src/mobile/src/services/todayDeck';
import { setLocale } from '../../src/mobile/src/i18n';

afterEach(() => { vi.restoreAllMocks(); setLocale('it', false); });

describe('what the client says about a room', () => {
  it('names the card by its key and uses the window of the deck, the time zone of the device and the language of the app', () => {
    const now = new Date('2026-12-23T09:30:00Z');
    setLocale('de', false);
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone: 'Europe/Berlin' } as Intl.ResolvedDateTimeFormatOptions);
    const request = roomRequest('microsoft:acct:task:l|renew', now);
    expect(request).toEqual({
      key: 'microsoft:acct:task:l|renew', from: deckWindow(now).from, to: deckWindow(now).to, timeZone: 'Europe/Berlin', language: 'de'
    });
  });

  it('falls back to UTC when the device does not say its time zone', () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone: undefined } as unknown as Intl.ResolvedDateTimeFormatOptions);
    expect(roomRequest('k').timeZone).toBe('UTC');
  });

  it('carries nothing else: no tenant, no subject, no content of the card', () => {
    expect(Object.keys(roomRequest('k')).sort()).toEqual(['from', 'key', 'language', 'timeZone', 'to']);
  });
});

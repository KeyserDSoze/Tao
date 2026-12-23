import type { RoomRequestDto } from './room';
import { deckWindow } from './todayDeck';
import { getLocale } from '../i18n';

/**
 * What the client tells the server about a room: the card by its key, the same window as the deck, the time zone of
 * this device and the language of the app. The card is chosen by the server from that window: its content never travels
 * from here. Tenant and subject come from the signed token, not from this request.
 */
export function roomRequest(key: string, now: Date = new Date()): RoomRequestDto {
  const window = deckWindow(now);
  return {
    key, from: window.from, to: window.to,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', language: getLocale()
  };
}

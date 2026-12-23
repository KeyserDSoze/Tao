import { describe, expect, it } from 'vitest';
import { conversationNotices } from '../../src/mobile/src/services/conversationStatus';
import type { SyncState } from '../../src/mobile/src/services/conversationSync';

const state = (over: Partial<SyncState> = {}): SyncState => ({ status: 'on', reason: null, conversationId: null, pending: 0, skipped: 0, ...over });

describe('what the chat tells about the saving', () => {
  it('says nothing while everything is saved, or while saving is simply off (no consent, nothing lost)', () => {
    expect(conversationNotices(null)).toEqual([]);
    expect(conversationNotices(state())).toEqual([]);
    expect(conversationNotices(state({ pending: 3 }))).toEqual([]);
    expect(conversationNotices(state({ status: 'off' }))).toEqual([]);
  });

  it.each([
    ['unreachable', 'conversations.statusUnreachable'],
    ['server', 'conversations.statusServer']
  ] as const)('a failure (%s) is said, and the person can try again', (reason, key) => {
    expect(conversationNotices(state({ status: 'failed', reason }))).toEqual([{ key, retry: true, history: false }]);
  });

  it('the limit of conversations is said with the way out: the history, to delete some, and a new try afterwards', () => {
    expect(conversationNotices(state({ status: 'failed', reason: 'limit' }))).toEqual([
      { key: 'error.conversation_limit', retry: true, history: true }
    ]);
  });

  it('a consent that is gone is said once, with nothing to retry: it is a decision, not a failure', () => {
    expect(conversationNotices(state({ status: 'off', reason: 'consent' }))).toEqual([
      { key: 'conversations.statusConsent', retry: false, history: false }
    ]);
  });

  it('lines that were not saved (too long, refused) are said, never silently dropped, and go together with a failure', () => {
    expect(conversationNotices(state({ skipped: 2 }))).toEqual([{ key: 'conversations.statusSkipped', retry: false, history: false }]);
    expect(conversationNotices(state({ status: 'failed', reason: 'unreachable', skipped: 1 }))).toEqual([
      { key: 'conversations.statusUnreachable', retry: true, history: false },
      { key: 'conversations.statusSkipped', retry: false, history: false }
    ]);
  });
});

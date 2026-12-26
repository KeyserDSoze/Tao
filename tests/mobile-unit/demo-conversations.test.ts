import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveView } from '../../src/mobile/src/services/viewRouting';
import { shouldOfferConversations } from '../../src/mobile/src/services/conversationInvite';

/**
 * The public demo (GitHub Pages) keeps nothing: no call to /conversations, no consent, no history, no storage of the chat.
 * The behaviour is proved in the browser by e2e/conversations-demo.spec.ts; these are the guards on the code that makes it so.
 */
const mobile = path.resolve(__dirname, '../../src/mobile/src');
const source = (file: string) => readFileSync(path.join(mobile, file), 'utf8');

describe('the demo never gets a saved conversation', () => {
  it('has no history view: asking for it shows the chat', () => {
    expect(resolveView('history', true, false)).toBe('chat'); // the demo can open the settings (canSettings) but not the history
  });

  it('never offers the conversations: the offer is for a signed-in user whose consents were read', () => {
    for (const consent of ['pending', 'unknown', 'none', 'given'] as const)
      expect(shouldOfferConversations({ signedIn: false, consent, answer: null, shown: false, busy: false })).toBe(false);
  });

  it('the chat makes the saving engine only where there is a signed API, and only once', () => {
    const chat = source('components/ChatHome.tsx');
    expect(chat.match(/new ConversationSync\(/g)).toHaveLength(1);
    // The engine is made in the signed-in branch of the session, which needs an api: the demo has none.
    const branch = chat.indexOf("} else if (mode === 'signed-in' && api) {");
    const engine = chat.indexOf('new ConversationSync(');
    const demoBranch = chat.indexOf("if (mode === 'demo' || mode === 'signed-out') {");
    expect(demoBranch).toBeGreaterThan(-1);
    expect(branch).toBeGreaterThan(demoBranch);
    expect(engine).toBeGreaterThan(branch);
    expect(chat.slice(demoBranch, branch)).not.toMatch(/Conversation(Sync|Recorder)|bootConversations|listConversations/);
    // The demo is given no api (index.tsx passes `api={signedIn ? ... : null}`).
    expect(source('app/index.tsx')).toMatch(/api=\{signedIn \? apiRef\.current : null\}/);
  });

  it('the history and the consent card are drawn only with an api (signed in)', () => {
    const index = source('app/index.tsx');
    expect(index).toMatch(/activeView === 'history' && apiRef\.current/);
    expect(index).toMatch(/const canHistory = signedIn;/);
    const settings = source('components/SettingsPanel.tsx');
    const card = settings.indexOf('settings-conversations-card');
    expect(card).toBeGreaterThan(-1);
    expect(settings.slice(settings.lastIndexOf('{api && (', card), card)).toMatch(/^\{api && \(\s*<View testID="$/);
  });

  it('the chat is never written to the browser: the only storage is the one word of the answer to the offer', () => {
    const files = ['components/ChatHome.tsx', 'components/HistoryPanel.tsx', 'services/conversationSync.ts', 'services/conversationRecorder.ts',
      'services/conversationHistory.ts', 'services/conversationBoot.ts', 'services/conversation.ts'];
    for (const file of files) {
      const text = source(file);
      expect(text, file).not.toMatch(/AsyncStorage|indexedDB|document\.cookie|\.setItem\(/);
    }
    // ChatHome only reads and writes the answers to the invites (the conversations' and the roster's), through the shared
    // helpers and with the key of each invite: two reads and two writes, nothing else.
    const chat = source('components/ChatHome.tsx');
    expect(chat.match(/localStorage/g)).toHaveLength(4);
    expect(chat.match(/CONVERSATIONS_INVITE_KEY/g)!.length).toBeGreaterThanOrEqual(2);
    expect(chat.match(/ROSTER_INVITE_KEY/g)!.length).toBeGreaterThanOrEqual(2);
    expect(chat).not.toMatch(/sessionStorage\.setItem|localStorage\.setItem/);
  });
});

import { describe, expect, it, vi } from 'vitest';
import {
  ConversationStore, conversationReducer, emptyConversation, isTaoLine, isWidget,
  type Line, type Message, type RoomTarget
} from '../../src/mobile/src/services/conversation';
import { SessionEpoch } from '../../src/mobile/src/services/sessionEpoch';
import type { AgentVoice } from '../../src/mobile/src/services/agentVoices';
import { persistable } from '../../src/mobile/src/services/conversationRecorder';

const line = (text: string, over: Partial<Omit<Line, 'id'>> = {}): Omit<Line, 'id'> => ({
  from: 'tao', text, start: 0, ms: 0, provenance: 'script', ...over
});
const texts = (messages: readonly Message[]) => messages.map(m => isWidget(m) ? '[' + m.widget + ']' : m.text);
const room: RoomTarget = { key: 'microsoft:a:task:1', title: 'Rinnovare il dominio', titles: { 'microsoft:a:task:1': 'Rinnovare il dominio' } };

describe('the session epoch', () => {
  it('hands out tickets that die as soon as a new session begins', () => {
    const epoch = new SessionEpoch();
    const first = epoch.ticket();
    expect(first.alive()).toBe(true);
    epoch.advance();
    expect(first.alive()).toBe(false);
    expect(epoch.ticket().alive()).toBe(true);
  });

  it('does not let a ticket come back to life when the same number would be reused by a later session', () => {
    const epoch = new SessionEpoch();
    const first = epoch.ticket();
    epoch.advance();
    epoch.advance();
    expect(first.alive()).toBe(false);
  });
});

describe('the conversation reducer', () => {
  it('appends lines with growing ids and keeps their provenance and agent', () => {
    let state = emptyConversation();
    state = conversationReducer(state, { type: 'line', epoch: 0, line: line('Ciao') });
    state = conversationReducer(state, { type: 'line', epoch: 0, line: line('Una idea', { provenance: 'agent', agentId: 'brainstormer' }) });
    state = conversationReducer(state, { type: 'line', epoch: 0, line: line('ok', { from: 'user' }) });
    expect(state.messages.map(m => m.id)).toEqual([0, 1, 2]);
    expect(state.messages.map(m => m.provenance)).toEqual(['script', 'agent', 'script']);
    expect(state.messages.map(m => m.agentId)).toEqual([undefined, 'brainstormer', undefined]);
    expect(state.nextId).toBe(3);
  });

  it('replaces the previous widget of the same kind and keeps the others in place', () => {
    let state = emptyConversation();
    state = conversationReducer(state, { type: 'widget', epoch: 0, widget: { from: 'tao', widget: 'today', provenance: 'script' } });
    state = conversationReducer(state, { type: 'line', epoch: 0, line: line('Ecco') });
    state = conversationReducer(state, { type: 'widget', epoch: 0, widget: { from: 'tao', widget: 'briefing', provenance: 'ai' } });
    state = conversationReducer(state, { type: 'widget', epoch: 0, widget: { from: 'tao', widget: 'today', provenance: 'script' } });
    expect(texts(state.messages)).toEqual(['Ecco', '[briefing]', '[today]']);
  });

  it('keeps the room widget with its target, one at a time', () => {
    let state = emptyConversation();
    state = conversationReducer(state, { type: 'widget', epoch: 0, widget: { from: 'tao', widget: 'room', room, provenance: 'agent' } });
    const other = { ...room, key: 'microsoft:a:task:2', title: 'Altra' };
    state = conversationReducer(state, { type: 'widget', epoch: 0, widget: { from: 'tao', widget: 'room', room: other, provenance: 'agent' } });
    const widgets = state.messages.filter(isWidget);
    expect(widgets).toHaveLength(1);
    expect(widgets[0]).toMatchObject({ widget: 'room', room: { key: 'microsoft:a:task:2' }, provenance: 'agent' });
  });

  it('keeps one widget per agent: different agents stay side by side, the same agent shown again moves to the end', () => {
    const voice = (id: string): AgentVoice => ({
      id: 'card:' + id, seed: '0123456789abcdef', name: 'Mirobu', kind: 'task', subject: { key: id, title: 'T ' + id },
      titles: {}, line: 'Una riga.', origin: 'reminder'
    });
    const agent = (id: string) => ({ from: 'tao' as const, widget: 'agent' as const, voice: voice(id), provenance: 'script' as const });
    let state = emptyConversation();
    state = conversationReducer(state, { type: 'widget', epoch: 0, widget: agent('a') });
    state = conversationReducer(state, { type: 'widget', epoch: 0, widget: agent('b') });
    state = conversationReducer(state, { type: 'line', epoch: 0, line: line('Ecco') });
    state = conversationReducer(state, { type: 'widget', epoch: 0, widget: agent('a') });
    const order = state.messages.map(m => isWidget(m) && m.widget === 'agent' ? 'agent:' + m.voice.subject.key : (m as { text: string }).text);
    expect(order).toEqual(['agent:b', 'Ecco', 'agent:a']);
    // An agent never replaces a widget of another kind, nor the other way round.
    state = conversationReducer(state, { type: 'widget', epoch: 0, widget: { from: 'tao', widget: 'today', provenance: 'script' } });
    expect(state.messages.filter(isWidget).map(m => m.widget)).toEqual(['agent', 'agent', 'today']);
  });

  it('never saves an agent with the conversation: only the lines of the chat are recorded', () => {
    const store = new ConversationStore();
    const session = store.session();
    session.widget({
      from: 'tao', widget: 'agent', provenance: 'script',
      voice: { id: 'card:a', seed: '0123456789abcdef', name: 'Mirobu', kind: 'mail', subject: { key: 'a', title: 'Contratto' },
        titles: {}, line: 'Una mail da guardare: «Contratto».', origin: 'reminder' }
    });
    expect(persistable(store.getSnapshot().messages[0])).toBeNull();
  });

  it('empties the conversation on reset, moves to a new epoch and never reuses an id', () => {
    let state = emptyConversation();
    state = conversationReducer(state, { type: 'line', epoch: 0, line: line('a') });
    state = conversationReducer(state, { type: 'line', epoch: 0, line: line('b') });
    const reset = conversationReducer(state, { type: 'reset' });
    expect(reset.messages).toEqual([]);
    expect(reset.epoch).toBe(state.epoch + 1);
    // The voice reads only lines newer than the last one it spoke: ids never go back.
    expect(reset.nextId).toBe(2);
  });

  it('drops an action from an earlier epoch without touching the state', () => {
    const state = conversationReducer(emptyConversation(), { type: 'reset' });
    expect(conversationReducer(state, { type: 'line', epoch: 0, line: line('late') })).toBe(state);
    expect(conversationReducer(state, { type: 'widget', epoch: 0, widget: { from: 'tao', widget: 'today', provenance: 'script' } })).toBe(state);
  });

  it('tells Tao lines from the user lines and the widgets', () => {
    let state = emptyConversation();
    state = conversationReducer(state, { type: 'line', epoch: 0, line: line('t') });
    state = conversationReducer(state, { type: 'line', epoch: 0, line: line('u', { from: 'user' }) });
    state = conversationReducer(state, { type: 'widget', epoch: 0, widget: { from: 'tao', widget: 'today', provenance: 'script' } });
    expect(state.messages.map(isTaoLine)).toEqual([true, false, false]);
  });
});

describe('the conversation store', () => {
  it('returns the id of what it added, and a stable snapshot while nothing changes', () => {
    const store = new ConversationStore();
    const session = store.session();
    expect(session.line(line('uno'))).toBe(0);
    expect(session.widget({ from: 'tao', widget: 'today', provenance: 'script' })).toBe(1);
    const snapshot = store.getSnapshot();
    expect(store.getSnapshot()).toBe(snapshot);
    expect(texts(snapshot.messages)).toEqual(['uno', '[today]']);
  });

  it('notifies subscribers once per change and stops after unsubscribe', () => {
    const store = new ConversationStore();
    const listener = vi.fn();
    const off = store.subscribe(listener);
    store.session().line(line('a'));
    expect(listener).toHaveBeenCalledTimes(1);
    off();
    store.session().line(line('b'));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('a session handle taken before a logout can neither add lines nor widgets afterwards', () => {
    const store = new ConversationStore();
    const userA = store.session();
    userA.line(line('Ciao A'));
    store.reset(); // logout, or another user signs in
    const userB = store.session();
    userB.line(line('Ciao B'));
    expect(userA.alive()).toBe(false);
    expect(userA.line(line('risposta in volo di A'))).toBeNull();
    expect(userA.widget({ from: 'tao', widget: 'room', room, provenance: 'agent' })).toBeNull();
    expect(texts(store.getSnapshot().messages)).toEqual(['Ciao B']);
  });

  it('a stale write does not even notify the subscribers', () => {
    const store = new ConversationStore();
    const stale = store.session();
    store.reset();
    const listener = vi.fn();
    store.subscribe(listener);
    stale.line(line('late'));
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('restoring a saved conversation', () => {
  const saved = (text: string, from: 'tao' | 'user' = 'tao'): Omit<Line, 'id'> =>
    line(text, { from, provenance: 'script', start: 0, ms: 0 });

  it('puts the saved lines first, in order, with ids of their own, and marks them as restored', () => {
    let state = emptyConversation();
    state = conversationReducer(state, { type: 'line', epoch: 0, line: line('Ciao, sono Tao') });
    state = conversationReducer(state, { type: 'restore', epoch: 0, lines: [saved('prima', 'user'), saved('seconda')] });
    expect(texts(state.messages)).toEqual(['prima', 'seconda', 'Ciao, sono Tao']);
    const restored = state.messages.filter(m => !isWidget(m) && m.restored === true);
    expect(restored.map(m => !isWidget(m) && m.text)).toEqual(['prima', 'seconda']);
    // Ids stay unique and keep growing: the voice and the keys of the list rely on it.
    expect(new Set(state.messages.map(m => m.id)).size).toBe(3);
    expect(state.nextId).toBe(3);
    expect(state.messages.find(m => !isWidget(m) && m.text === 'Ciao, sono Tao')?.restored).toBeUndefined();
  });

  it('is dropped, with the same state back, when it comes from a session that ended', () => {
    const state = conversationReducer(emptyConversation(), { type: 'reset' });
    expect(conversationReducer(state, { type: 'restore', epoch: 0, lines: [saved('tardi')] })).toBe(state);
  });

  it('through a session: returns false when it is over, true when it landed, and does nothing for no lines', () => {
    const store = new ConversationStore();
    const mine = store.session();
    const listener = vi.fn();
    store.subscribe(listener);
    expect(mine.restore([])).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    expect(mine.restore([saved('uno')])).toBe(true);
    store.reset();
    expect(mine.restore([saved('due')])).toBe(false);
    expect(texts(store.getSnapshot().messages)).toEqual([]);
  });
});

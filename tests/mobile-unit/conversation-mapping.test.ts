import { describe, expect, it } from 'vitest';
import { ConversationStore, isWidget, type Line } from '../../src/mobile/src/services/conversation';
import { ConversationRecorder, lineFromStored, persistable } from '../../src/mobile/src/services/conversationRecorder';
import type { NewMessageDto, StoredMessageDto } from '../../src/mobile/src/services/conversations';

/**
 * Point 6 of the contract: what the chat says goes to the server as `role` + `provenance` (the user's words are
 * `user`/`user`, everything else is `assistant` with `script`, `ai` or `agent`), and what the server holds comes back as
 * lines of the chat. In memory the user's words are marked `script` ("not model output"): that is the chat's own convention
 * and does not leave the page.
 */
const mine = (text: string, over: Partial<Omit<Line, 'id'>> = {}): Omit<Line, 'id'> =>
  ({ from: 'tao', text, start: 100, ms: 500, provenance: 'script', ...over });
const stored = (over: Partial<StoredMessageDto> & Pick<StoredMessageDto, 'role' | 'provenance' | 'text'>): StoredMessageDto =>
  ({ id: '00000000-0000-4000-8000-000000000002', seq: 1, createdAt: '2026-12-23T08:00:00Z', ...over });

describe('from the chat to the server', () => {
  it.each([
    ['the words of the user (in memory marked script)', mine('Ciao', { from: 'user' }), { role: 'user', provenance: 'user', text: 'Ciao' }],
    ['the words of the user, whatever the mark in memory', mine('Ciao', { from: 'user', provenance: 'ai' }), { role: 'user', provenance: 'user', text: 'Ciao' }],
    ['a line of the script of Tao', mine('Dimmi'), { role: 'assistant', provenance: 'script', text: 'Dimmi' }],
    ['a line of the model', mine('Piano', { provenance: 'ai' }), { role: 'assistant', provenance: 'ai', text: 'Piano' }],
    ['a line of an agent', mine('Idea', { provenance: 'agent', agentId: 'brainstormer' }),
      { role: 'assistant', provenance: 'agent', agentId: 'brainstormer', text: 'Idea' }],
    ['an agent label on a line of any provenance', mine('x', { provenance: 'script', agentId: 'planner' }),
      { role: 'assistant', provenance: 'script', agentId: 'planner', text: 'x' }]
  ] as [string, Omit<Line, 'id'>, NewMessageDto][])('%s', (_name, line, expected) => {
    expect(persistable({ id: 1, ...line })).toEqual(expected);
  });

  it('never gives the user the voice of Tao, nor Tao the voice of the user: role and provenance always agree', () => {
    for (const from of ['user', 'tao'] as const)
      for (const provenance of ['script', 'ai', 'agent'] as const) {
        const body = persistable({ id: 1, ...mine('t', { from, provenance }) })!;
        expect(body.role === 'user').toBe(body.provenance === 'user');
        expect(body.role).toBe(from === 'user' ? 'user' : 'assistant');
      }
  });

  it('the agent is left out of the JSON when there is none', () => {
    expect('agentId' in persistable({ id: 1, ...mine('t') })!).toBe(false);
  });
});

describe('from the server back to the chat', () => {
  it.each([
    ['the words of the user', stored({ role: 'user', provenance: 'user', text: 'Ciao' }), { from: 'user', provenance: 'script' }],
    ['a line of the script', stored({ role: 'assistant', provenance: 'script', text: 'Dimmi' }), { from: 'tao', provenance: 'script' }],
    ['a line of the model, still labelled as the model', stored({ role: 'assistant', provenance: 'ai', text: 'Piano' }), { from: 'tao', provenance: 'ai' }],
    ['a line of an agent, with the agent', stored({ role: 'assistant', provenance: 'agent', agentId: 'devils-advocate', text: 'No.' }),
      { from: 'tao', provenance: 'agent', agentId: 'devils-advocate' }],
    ['an agent label on a line of the script', stored({ role: 'assistant', provenance: 'script', agentId: 'planner', text: 'x' }),
      { from: 'tao', provenance: 'script', agentId: 'planner' }]
  ] as [string, StoredMessageDto, Partial<Line>][])('%s', (_name, message, expected) => {
    const line = lineFromStored(message);
    expect(line).toMatchObject({ ...expected, text: message.text, restored: true });
    // Shown at once: nothing to type, nothing to wait for.
    expect(line).toMatchObject({ start: 0, ms: 0 });
    expect(line.ephemeral).toBeUndefined();
    expect(line.hero).toBeUndefined();
    if (expected.agentId === undefined) expect('agentId' in line).toBe(false);
  });

  it('the text comes back exactly as it was saved: newlines, joiners and an emoji are not touched, and nothing is interpreted', () => {
    const text = '<b>Ciao</b>\nmi\u200cخواهم 👨\u200d👩\u200d👧 [link](http://example.test) javascript:alert(1)';
    expect(lineFromStored(stored({ role: 'user', provenance: 'user', text })).text).toBe(text);
  });

  it('a line of the user is never one of Tao, even if a server put the wrong mark (the reader refuses it first; this is the second wall)', () => {
    const odd = stored({ role: 'assistant', provenance: 'user', text: 'x' });
    expect(lineFromStored(odd)).toMatchObject({ from: 'tao', provenance: 'script' });
  });

  it('goes the way back: what was sent is what is read, and a restored line is not sent again', () => {
    const sent: NewMessageDto[] = [
      { role: 'user', provenance: 'user', text: 'uno' }, { role: 'assistant', provenance: 'script', text: 'due' },
      { role: 'assistant', provenance: 'ai', text: 'tre' }, { role: 'assistant', provenance: 'agent', agentId: 'brainstormer', text: 'quattro' }
    ];
    const lines = sent.map((m, i) => lineFromStored(stored({ ...m, seq: i + 1 })));
    // Without the mark of "read back" (which keeps them from being saved twice), the lines map to the same bodies.
    expect(lines.map(line => persistable({ id: 1, ...line, restored: undefined }))).toEqual(sent);
    expect(lines.map(line => persistable({ id: 1, ...line }))).toEqual([null, null, null, null]);
  });

  it('restored into a chat the lines are on top, in order, marked as read back, and a recorder does not send them again', () => {
    const store = new ConversationStore();
    const queue: NewMessageDto[] = [];
    const session = store.session();
    const recorder = new ConversationRecorder(store, { enqueue: message => { queue.push(message); } });
    session.restore([
      stored({ role: 'user', provenance: 'user', text: 'vecchia domanda' }),
      stored({ role: 'assistant', provenance: 'ai', text: 'vecchia risposta' })
    ].map(lineFromStored));
    session.line({ from: 'tao', text: 'Buongiorno', start: 0, ms: 0, provenance: 'script', ephemeral: true });
    session.line({ from: 'user', text: 'nuova', start: 0, ms: 0, provenance: 'script' });
    const messages = store.getSnapshot().messages.filter(m => !isWidget(m));
    expect(messages.map(m => m.text)).toEqual(['vecchia domanda', 'vecchia risposta', 'Buongiorno', 'nuova']);
    expect(messages.map(m => m.restored === true)).toEqual([true, true, false, false]);
    expect(messages[1].provenance).toBe('ai');
    expect(queue).toEqual([{ role: 'user', provenance: 'user', text: 'nuova' }]);
    recorder.stop();
  });
});

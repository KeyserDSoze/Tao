import { describe, expect, it, vi } from 'vitest';
import {
  ViewController, resolveView, searchForView, viewFromSearch, type View, type ViewHistory
} from '../../src/mobile/src/services/viewRouting';

/** A browser history in memory: entries are the search strings, like the address bar. */
function fakeHistory(initial = '') {
  const entries = [initial];
  let index = 0;
  const listeners = new Set<() => void>();
  const history: ViewHistory = {
    search: () => entries[index],
    push: search => { entries.splice(index + 1); entries.push(search); index++; },
    replace: search => { entries[index] = search; },
    onPop: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }
  };
  return {
    history, entries, get index() { return index; },
    back() { if (index > 0) { index--; listeners.forEach(l => l()); } },
    forward() { if (index < entries.length - 1) { index++; listeners.forEach(l => l()); } },
    get listeners() { return listeners.size; }
  };
}

describe('the view in the address', () => {
  it('reads settings, privacy and history from ?view= and anything else as the chat', () => {
    expect(viewFromSearch('?view=settings')).toBe('settings');
    expect(viewFromSearch('?view=history')).toBe('history');
    expect(viewFromSearch('?view=History')).toBe('chat');
    expect(viewFromSearch('?view=privacy')).toBe('memory');
    expect(viewFromSearch('')).toBe('chat');
    expect(viewFromSearch('?view=chat')).toBe('chat');
    expect(viewFromSearch('?view=memory')).toBe('chat');
    expect(viewFromSearch('?view=SETTINGS')).toBe('chat');
    expect(viewFromSearch('?view=__proto__')).toBe('chat');
    expect(viewFromSearch('?view=')).toBe('chat');
    expect(viewFromSearch('?other=settings')).toBe('chat');
  });

  it('takes the first value when the parameter is repeated', () => {
    expect(viewFromSearch('?view=privacy&view=settings')).toBe('memory');
  });

  it('writes only the view and nothing else: no card key, id, code or other data ever goes into the address', () => {
    expect(searchForView('chat')).toBe('');
    expect(searchForView('settings')).toBe('?view=settings');
    expect(searchForView('memory')).toBe('?view=privacy');
    expect(searchForView('history')).toBe('?view=history');
    // The history of the conversations is a view like the others: not the id of a conversation, not a word of one.
    for (const view of ['chat', 'settings', 'memory', 'history'] as const)
      expect(searchForView(view)).toMatch(/^(\?view=(settings|privacy|history))?$/);
  });

  it('settings need a session (or the demo); notes and privacy and the chat do not', () => {
    expect(resolveView('settings', true)).toBe('settings');
    expect(resolveView('settings', false)).toBe('chat');
    expect(resolveView('memory', false)).toBe('memory');
    expect(resolveView('chat', false)).toBe('chat');
  });

  it('the history needs a signed-in session: not the demo, not a signed-out visitor, and a missing answer means no', () => {
    expect(resolveView('history', true, true)).toBe('history');
    expect(resolveView('history', true, false)).toBe('chat'); // the demo can open the settings, not the history
    expect(resolveView('history', false, false)).toBe('chat');
    expect(resolveView('history', true)).toBe('chat');
    expect(resolveView('settings', true, false)).toBe('settings');
    expect(resolveView('memory', false, false)).toBe('memory');
  });
});

describe('the view controller', () => {
  it('starts on the chat whatever the address says, so the first render matches the static page', () => {
    const browser = fakeHistory('?view=settings');
    const controller = new ViewController(browser.history);
    expect(controller.getView()).toBe('chat');
  });

  it('attaching reads the address (a deep link) and listens to the back button', () => {
    const browser = fakeHistory('?view=settings');
    const controller = new ViewController(browser.history);
    const detach = controller.attach();
    expect(controller.getView()).toBe('settings');
    expect(browser.listeners).toBe(1);
    detach();
    expect(browser.listeners).toBe(0);
  });

  it('selecting a view adds one history entry, and the back button returns to the previous view', () => {
    const browser = fakeHistory('');
    const controller = new ViewController(browser.history);
    controller.attach();
    controller.select('settings');
    controller.select('memory');
    expect(browser.entries).toEqual(['', '?view=settings', '?view=privacy']);
    expect(controller.getView()).toBe('memory');
    browser.back();
    expect(controller.getView()).toBe('settings');
    browser.back();
    expect(controller.getView()).toBe('chat');
    browser.forward();
    expect(controller.getView()).toBe('settings');
  });

  it('does not stack an entry when the view is already the one shown', () => {
    const browser = fakeHistory('');
    const controller = new ViewController(browser.history);
    controller.attach();
    controller.select('settings');
    controller.select('settings');
    expect(browser.entries).toEqual(['', '?view=settings']);
  });

  it('can replace the entry instead of adding one, to leave a view that is no longer allowed', () => {
    const browser = fakeHistory('?view=settings');
    const controller = new ViewController(browser.history);
    controller.attach();
    controller.select('chat', 'replace');
    expect(browser.entries).toEqual(['']);
    expect(controller.getView()).toBe('chat');
  });

  it('drops any other parameter of the address when it changes view', () => {
    const browser = fakeHistory('?code=abc&state=xyz&key=microsoft:a:task:1');
    const controller = new ViewController(browser.history);
    controller.attach();
    controller.select('settings');
    expect(browser.entries[1]).toBe('?view=settings');
  });

  it('notifies subscribers on each change and not after unsubscribing', () => {
    const browser = fakeHistory('');
    const controller = new ViewController(browser.history);
    controller.attach();
    const listener = vi.fn();
    const off = controller.subscribe(listener);
    controller.select('settings');
    expect(listener).toHaveBeenCalledTimes(1);
    browser.back();
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    controller.select('memory');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('works without an address bar (native, or the static render): the view is only in memory', () => {
    const controller = new ViewController(null);
    const detach = controller.attach();
    controller.select('settings');
    expect(controller.getView()).toBe('settings');
    controller.select('chat');
    expect(controller.getView()).toBe('chat');
    detach();
  });

  it('a deep link to the history is followed, and the back button leaves it for the view before', () => {
    const browser = fakeHistory('?view=history');
    const controller = new ViewController(browser.history);
    controller.attach();
    expect(controller.getView()).toBe('history');
    controller.select('chat');
    expect(browser.entries).toEqual(['?view=history', '']);
    browser.back();
    expect(controller.getView()).toBe('history');
  });

  it('is typed on the four views of the app', () => {
    const views: View[] = ['chat', 'settings', 'memory', 'history'];
    expect(views.map(searchForView).map(viewFromSearch)).toEqual(views);
  });
});

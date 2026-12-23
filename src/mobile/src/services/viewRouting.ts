/** The views of the app. The chat stays mounted underneath the others. */
export type View = 'chat' | 'settings' | 'memory' | 'history';

const PARAM = 'view';
/** What goes into the address for each view. Nothing but this: no card key, id, code or any personal data. */
const TOKENS: Record<Exclude<View, 'chat'>, string> = { settings: 'settings', memory: 'privacy', history: 'history' };

/** The view an address asks for; anything unknown is the chat. */
export function viewFromSearch(search: string): View {
  const token = new URLSearchParams(search).get(PARAM);
  if (token === TOKENS.settings) return 'settings';
  if (token === TOKENS.memory) return 'memory';
  if (token === TOKENS.history) return 'history';
  return 'chat';
}

/** The whole query string for a view: only `?view=`, or nothing for the chat. */
export function searchForView(view: View): string {
  return view === 'chat' ? '' : `?${PARAM}=${TOKENS[view]}`;
}

/**
 * The settings need a signed-in session (or the demo); the history of the conversations only a signed-in one (the demo
 * keeps nothing). Asking for a view that is not allowed shows the chat.
 */
export function resolveView(view: View, canSettings: boolean, canHistory = false): View {
  if (view === 'settings' && !canSettings) return 'chat';
  if (view === 'history' && !canHistory) return 'chat';
  return view;
}

/** The address bar and the back button, as the controller needs them (the browser's `history`, or a fake). */
export interface ViewHistory {
  search(): string;
  push(search: string): void;
  replace(search: string): void;
  onPop(listener: () => void): () => void;
}

/** The real one. The path (and with it the base path `/Tao` of Pages) and the history state are kept as they are. */
export function browserViewHistory(): ViewHistory {
  return {
    search: () => window.location.search,
    push: search => window.history.pushState(window.history.state, '', window.location.pathname + search),
    replace: search => window.history.replaceState(window.history.state, '', window.location.pathname + search),
    onPop: listener => {
      window.addEventListener('popstate', listener);
      return () => window.removeEventListener('popstate', listener);
    }
  };
}

/**
 * Which view is shown, reflected in `?view=` so a view has a deep link and the back button works, without a new
 * static route (the static export, Pages under `/Tao` and the gateway stay as they are).
 *
 * The first state is always the chat, whatever the address says: the static page is rendered without an address and
 * the first client render must match it. `attach()` then reads the address and starts listening to the back button.
 */
export class ViewController {
  private view: View = 'chat';
  private readonly listeners = new Set<() => void>();

  constructor(private readonly history: ViewHistory | null) { }

  readonly getView = (): View => this.view;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  attach(): () => void {
    const history = this.history;
    if (!history) return () => { };
    this.set(viewFromSearch(history.search()));
    return history.onPop(() => this.set(viewFromSearch(history.search())));
  }

  select(view: View, how: 'push' | 'replace' = 'push'): void {
    if (this.history && (view !== this.view || how === 'replace')) {
      const search = searchForView(view);
      if (how === 'replace') this.history.replace(search);
      else if (search !== this.history.search()) this.history.push(search);
    }
    this.set(view);
  }

  private set(view: View): void {
    if (view === this.view) return;
    this.view = view;
    this.listeners.forEach(listener => listener());
  }
}

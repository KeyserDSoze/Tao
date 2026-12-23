import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import { useSyncExternalStore } from 'react';
import { ViewController, browserViewHistory, type View } from './viewRouting';

/** The current view and how to change it; see `ViewController` for what goes into the address. */
export function useViewSelection(): { view: View; select: ViewController['select'] } {
  const controller = useRef<ViewController | null>(null);
  if (controller.current === null)
    controller.current = new ViewController(Platform.OS === 'web' && typeof window !== 'undefined' ? browserViewHistory() : null);
  const current = controller.current;
  const view = useSyncExternalStore(current.subscribe, current.getView, () => 'chat' as const);
  // After hydration: read the address (a deep link) and follow the back button.
  useEffect(() => current.attach(), [current]);
  return { view, select: current.select.bind(current) };
}

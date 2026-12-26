import { Platform, type ViewStyle } from 'react-native';

export { themes, type Theme } from './themeTokens';

/** Tao speaks in a light geometric face; the same family carries the whole interface. */
export const display = Platform.select({
  web: 'Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  ios: 'System',
  default: 'sans-serif'
});

/** Small labels, tags and numbers: the voice of the machine. */
export const mono = Platform.select({
  web: 'ui-monospace, "SF Mono", SFMono-Regular, "JetBrains Mono", Menlo, Consolas, "Liberation Mono", monospace',
  ios: 'Menlo',
  default: 'monospace'
});

/** CSS that only the web understands (gradients, blur, glass); ignored on native. */
export function web(style: Record<string, string | number>): ViewStyle {
  return Platform.OS === 'web' ? style as unknown as ViewStyle : {};
}

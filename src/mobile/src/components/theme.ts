import { Platform, type ViewStyle } from 'react-native';
import type { Palette } from './TodayPanel';

/** Near-black and one neon: the palette of the chat and of every widget shown inside it. */
export type Theme = Palette & {
  mode: 'dark' | 'light';
  /** Aura colors behind the scene. */
  glow: string;
  glow2: string;
  /** User bubble: a tint of the accent, plus a CSS gradient on the web. */
  user: string;
  userGradient: string;
  /** The hairline of the accent: outlines of what is selected or said by the user. */
  line: string;
  /** The two halves of the Tao symbol. */
  yin: string;
  yang: string;
};

export const themes: Record<'dark' | 'light', Theme> = {
  dark: {
    mode: 'dark',
    bg: '#04050A', surface: 'rgba(255,255,255,0.035)', card2: 'rgba(255,255,255,0.07)',
    text: '#E9EDF5', subtle: '#8790A6', border: 'rgba(255,255,255,0.10)',
    accent: '#4DF0D2', accentText: '#02130F',
    glow: 'rgba(77,240,210,0.20)', glow2: 'rgba(124,110,255,0.15)',
    user: 'rgba(77,240,210,0.10)', userGradient: 'linear-gradient(135deg, rgba(77,240,210,0.16) 0%, rgba(124,110,255,0.12) 100%)',
    line: 'rgba(77,240,210,0.42)',
    yin: '#0B0D14', yang: '#F4F1E8'
  },
  light: {
    mode: 'light',
    bg: '#F3F5F9', surface: 'rgba(255,255,255,0.72)', card2: 'rgba(14,17,24,0.05)',
    text: '#0E1118', subtle: '#5B6376', border: 'rgba(14,17,24,0.12)',
    accent: '#0A7F6D', accentText: '#FFFFFF',
    glow: 'rgba(10,127,109,0.16)', glow2: 'rgba(110,98,230,0.12)',
    user: 'rgba(10,127,109,0.08)', userGradient: 'linear-gradient(135deg, rgba(10,127,109,0.12) 0%, rgba(110,98,230,0.08) 100%)',
    line: 'rgba(10,127,109,0.45)',
    yin: '#0E1118', yang: '#FBFCFE'
  }
};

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

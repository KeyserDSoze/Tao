import { describe, expect, it } from 'vitest';
import { contrastRatio } from '../../src/mobile/src/services/brickAvatar';
import { themes } from '../../src/mobile/src/components/themeTokens';

/** The colors that carry text are solid hex values; the translucent surfaces sit on the background and are not tested here. */
describe.each(['dark', 'light'] as const)('the %s theme stays readable', mode => {
  const theme = themes[mode];

  it('has body text, secondary text and the accent above the AA ratio for small text on the background', () => {
    expect(contrastRatio(theme.text, theme.bg)).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(theme.subtle, theme.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(theme.accent, theme.bg)).toBeGreaterThanOrEqual(4.5);
  });

  it('puts the text on a button filled with the accent above the AA ratio', () => {
    expect(contrastRatio(theme.accentText, theme.accent)).toBeGreaterThanOrEqual(4.5);
  });

  it('uses only #rrggbb for the colors the contrast is computed on, and rgba() for the translucent ones', () => {
    for (const solid of [theme.bg, theme.text, theme.subtle, theme.accent, theme.accentText, theme.yin, theme.yang])
      expect(solid).toMatch(/^#[0-9A-Fa-f]{6}$/);
    for (const clear of [theme.surface, theme.card2, theme.border, theme.glow, theme.glow2, theme.user, theme.line])
      expect(clear).toMatch(/^rgba\(/);
  });
});

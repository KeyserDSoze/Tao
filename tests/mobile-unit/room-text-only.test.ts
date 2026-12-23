import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../../src/mobile/src/${path}`, import.meta.url), 'utf8');

describe('what the model wrote is only ever text', () => {
  const panel = read('components/RoomPanel.tsx');
  const sources = [panel, read('services/roomView.ts'), read('services/roomFlow.ts'), read('services/demoRoom.ts')];

  it('the room panel has no link, no way out of the app and nothing that could act on a provider', () => {
    expect(panel).not.toMatch(/\bLinking\b/);
    expect(panel).not.toMatch(/accessibilityRole="link"|role="link"|href\s*=|\bLink\b|openURL|window\.open|location\.(href|assign)/);
    expect(panel).not.toMatch(/\bonPress=\{[^}]*(openURL|send|reply|apply|decide)/);
  });

  it('the only things that can be pressed in the room are the steps of the flow and two disclosures', () => {
    // Three kinds of pressable exist (the acknowledgement, the buttons of the flow, the disclosures); an idea has none.
    expect(panel.match(/<Pressable\b/g)).toHaveLength(3);
    const used = (tag: string) => new Set([...panel.matchAll(new RegExp(`<${tag}\\b[^>]*testID="([a-z-]+)"`, 'g'))].map(m => m[1]));
    expect(used('Button')).toEqual(new Set(['room-retry', 'room-consent-activate', 'room-start', 'room-cancel', 'room-rerun']));
    expect(used('Toggle')).toEqual(new Set(['room-hidden-toggle', 'room-trace-toggle']));
    expect(panel).toMatch(/testID="room-consent-ack"/);
  });

  it('nothing in the room is written to a store or an address', () => {
    for (const source of sources) {
      expect(source).not.toMatch(/localStorage|sessionStorage|AsyncStorage|indexedDB|history\.(push|replace)State|document\.cookie/);
    }
  });

  it('the text of the model is drawn by the component that sets its direction from its own script', () => {
    expect(panel).toContain("dir: 'auto'");
    expect(panel).toMatch(/testID="room-idea-text"/);
    expect(panel.match(/<Generated\b/g)!.length).toBeGreaterThanOrEqual(10);
  });
});

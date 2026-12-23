import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const mobile = path.resolve(__dirname, '../../src/mobile');
const lock = JSON.parse(readFileSync(path.join(mobile, 'package-lock.json'), 'utf8')) as {
  packages: Record<string, { version?: string }>;
};
const manifest = JSON.parse(readFileSync(path.join(mobile, 'package.json'), 'utf8')) as {
  overrides?: Record<string, string>;
};
const major = (version: string) => Number(version.split('.')[0]);
const atLeast = (version: string, floor: string) => {
  const a = version.split('-')[0]!.split('.').map(Number);
  const b = floor.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
};
const lockedVersions = (name: string) =>
  Object.entries(lock.packages)
    .filter(([key]) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`))
    .map(([, value]) => value.version!);

// `npm audit --audit-level=high` is a CI gate (ADR 0090). These pin the two advisories that the
// Expo SDK 58 build tooling pulled in, so a regenerated lockfile cannot quietly bring them back.
describe('build-tooling advisories stay resolved in the lockfile', () => {
  it('cross-spawn is at or above 7.1.1 (GHSA-w3gc-668g-rf8f, GHSA-m6qr-m48x-3xhh, GHSA-ghv9-86vm-4v8m)', () => {
    const versions = lockedVersions('cross-spawn');
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) expect(atLeast(version, '7.1.1'), `cross-spawn ${version}`).toBe(true);
  });

  it('plist is at or above 5.0.1 (GHSA-rwwr-mcmf-whxp) through a reviewed, targeted override', () => {
    const versions = lockedVersions('plist');
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) expect(atLeast(version, '5.0.1'), `plist ${version}`).toBe(true);
    expect(manifest.overrides?.plist).toBeDefined();
  });

  it('the CommonJS consumer of plist (simple-plist, used by xcode) still works with the ESM-only major', () => {
    expect(major(lockedVersions('plist')[0]!)).toBeGreaterThanOrEqual(5);
    const requireFromMobile = createRequire(path.join(mobile, 'package.json'));
    const simplePlist = requireFromMobile('simple-plist') as {
      stringify(value: unknown): string; parse(xml: string): unknown;
    };
    const value = { name: 'Tao', list: ['a', { b: true }], count: 3 };
    expect(simplePlist.parse(simplePlist.stringify(value))).toEqual(value);
  });
});

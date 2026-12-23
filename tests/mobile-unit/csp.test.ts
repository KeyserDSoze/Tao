import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REFERRER_POLICY, applyPolicy, applyPolicyToDirectory, connectOrigins, contentSecurityPolicy, inlineScriptHashes
} from '../../src/mobile/scripts/csp.mjs';
import { resolveWebMode } from '../../src/mobile/src/services/config';

// The shape of an Expo static export (see dist/index.html): charset first, then the bundle and the styles,
// the hydration flag as the only inline script, and a JSON-LD data block when the site address is known.
const hydrate = '<script id="_R_">globalThis.__EXPO_ROUTER_HYDRATE__=true;</script>';
const exported = '<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/><meta name="viewport" content="width=device-width"/>' +
  '<title>Tao</title><script type="application/ld+json">{"@type":"WebApplication"}</script>' +
  '<link rel="preload" href="/Tao/_expo/static/js/web/entry-abc123.js" as="script"/>' +
  '<style id="react-native-stylesheet">body{margin:0}</style></head><body><div id="root"></div>' +
  '<script src="/Tao/_expo/static/js/web/entry-abc123.js" defer></script>' + hydrate + '</body></html>';

const cloud = {
  EXPO_PUBLIC_TAO_OIDC_ISSUER: 'https://id.cloud.example/realms/tao',
  EXPO_PUBLIC_TAO_OIDC_CLIENT_ID: 'tao-web',
  EXPO_PUBLIC_TAO_API_URL: 'https://api.cloud.example'
};

function directives(policy: string) {
  return new Map(policy.split(';').map(part => part.trim().split(/\s+/)).map(([name, ...sources]) => [name, sources]));
}

describe('inline script hashes', () => {
  it('hashes the inline scripts of a page and nothing else', () => {
    expect(inlineScriptHashes(exported)).toEqual(['sha256-67fhrP0+BkBqmgGGXTtgiVO/9EQs3QruYNU/7fnRkI8=']);
  });

  it('is the hash the gateway pins for Expo Router\'s hydration flag', () => {
    const nginx = readFileSync(new URL('../../docker/nginx/tao.conf', import.meta.url), 'utf8');
    for (const hash of inlineScriptHashes(exported)) expect(nginx).toContain(`'${hash}'`);
  });

  it('skips scripts with a source and data blocks, which the policy does not govern', () => {
    const html = '<script src="/a.js"></script><script type="application/ld+json">{}</script>' +
      '<script type="application/json">{}</script>';
    expect(inlineScriptHashes(html)).toEqual([]);
  });

  it('hashes every distinct inline script once, whatever its type', () => {
    const html = '<script>a()</script><script type="module">b()</script><script>a()</script>';
    expect(inlineScriptHashes(html)).toHaveLength(2);
  });
});

describe('where the page may connect', () => {
  it('is only the page itself for the demo (nothing configured)', () => expect(connectOrigins({})).toEqual([]));

  it('adds the API and the issuer origins of a cloud build, without paths', () =>
    expect(connectOrigins(cloud)).toEqual(['https://api.cloud.example', 'https://id.cloud.example']));

  it('lists one origin once and keeps the port of a loopback development build', () => {
    expect(connectOrigins({
      EXPO_PUBLIC_TAO_OIDC_ISSUER: 'http://localhost:8081/realms/tao', EXPO_PUBLIC_TAO_OIDC_CLIENT_ID: 'tao-web',
      EXPO_PUBLIC_TAO_API_URL: 'http://127.0.0.1:8080/'
    })).toEqual(['http://127.0.0.1:8080', 'http://localhost:8081']);
    expect(connectOrigins({ ...cloud, EXPO_PUBLIC_TAO_API_URL: 'https://id.cloud.example' }))
      .toEqual(['https://id.cloud.example']);
  });

  it('adds nothing for the same-origin gateway build, which asks the page origin only', () =>
    expect(connectOrigins({ ...cloud, EXPO_PUBLIC_TAO_SAME_ORIGIN: 'true' })).toEqual([]));

  it.each([
    ['a missing client id', { ...cloud, EXPO_PUBLIC_TAO_OIDC_CLIENT_ID: '' }],
    ['a missing API', { ...cloud, EXPO_PUBLIC_TAO_API_URL: undefined }],
    ['plain http off loopback', { ...cloud, EXPO_PUBLIC_TAO_API_URL: 'http://api.cloud.example' }],
    ['credentials in the address', { ...cloud, EXPO_PUBLIC_TAO_OIDC_ISSUER: 'https://u:p@id.cloud.example' }]
  ])('adds nothing when the app would refuse the configuration (%s)', (_, env) =>
    expect(connectOrigins(env)).toEqual([]));

  it('decides like the app does for every configuration it can tell apart', () => {
    const samples = [
      cloud,
      {},
      { EXPO_PUBLIC_TAO_OIDC_ISSUER: cloud.EXPO_PUBLIC_TAO_OIDC_ISSUER },
      { ...cloud, EXPO_PUBLIC_TAO_API_URL: 'https://api.cloud.example?x=1' },
      { ...cloud, EXPO_PUBLIC_TAO_API_URL: 'https://api.cloud.example#x' },
      { ...cloud, EXPO_PUBLIC_TAO_API_URL: 'ftp://api.cloud.example' },
      { ...cloud, EXPO_PUBLIC_TAO_API_URL: 'http://localhost:8080' },
      { ...cloud, EXPO_PUBLIC_TAO_OIDC_CLIENT_ID: 'bad id' },
      { ...cloud, EXPO_PUBLIC_TAO_OIDC_ISSUER: '  https://id.cloud.example/realms/tao  ' }
    ];
    for (const env of samples) {
      const mode = resolveWebMode({
        issuer: env.EXPO_PUBLIC_TAO_OIDC_ISSUER, clientId: env.EXPO_PUBLIC_TAO_OIDC_CLIENT_ID,
        apiBaseUrl: env.EXPO_PUBLIC_TAO_API_URL
      });
      const expected = mode.kind === 'cloud'
        ? [...new Set([new URL(mode.config.apiBaseUrl).origin, new URL(mode.config.issuer).origin])] : [];
      expect(connectOrigins(env), JSON.stringify(env)).toEqual(expected);
    }
  });

  it('reads the same variables the app reads', () => {
    const config = readFileSync(new URL('../../src/mobile/src/services/config.ts', import.meta.url), 'utf8');
    for (const name of ['EXPO_PUBLIC_TAO_SAME_ORIGIN', 'EXPO_PUBLIC_TAO_OIDC_ISSUER',
      'EXPO_PUBLIC_TAO_OIDC_CLIENT_ID', 'EXPO_PUBLIC_TAO_API_URL'])
      expect(config).toContain(`process.env.${name}`);
  });

  it('refuses an origin that could add a directive to the policy instead of a source', () => {
    expect(() => connectOrigins({ ...cloud, EXPO_PUBLIC_TAO_API_URL: 'https://api.example;script-src' })).toThrow(/cannot be written/);
    expect(() => connectOrigins({ ...cloud, EXPO_PUBLIC_TAO_API_URL: 'https://api.example,x' })).toThrow(/cannot be written/);
  });
});

describe('the policy', () => {
  const policy = contentSecurityPolicy({ scriptHashes: ['sha256-AAAA'], connect: ['https://api.cloud.example'] });
  const parsed = directives(policy);

  it('runs only scripts of the page itself and the ones it hashed', () => {
    expect(parsed.get('script-src')).toEqual(["'self'", "'sha256-AAAA'"]);
    expect(parsed.get('default-src')).toEqual(["'self'"]);
  });

  it('allows no eval, no inline script and no wildcard anywhere', () => {
    expect(policy).not.toMatch(/unsafe-eval|\*/);
    for (const [name, sources] of parsed)
      if (name !== 'style-src') expect(sources, name).not.toContain("'unsafe-inline'");
  });

  it('keeps inline styles, which the server-rendered React Native Web page carries, and nothing more', () => {
    expect(parsed.get('style-src')).toEqual(["'self'", "'unsafe-inline'"]);
    expect(parsed.get('img-src')).toEqual(["'self'", 'data:']);
    expect(parsed.get('font-src')).toEqual(["'self'"]);
  });

  it('limits connections to the page and the configured origins', () =>
    expect(parsed.get('connect-src')).toEqual(["'self'", 'https://api.cloud.example']));

  it('closes plugins, base and forms, and has no frame-ancestors (not valid in a meta tag)', () => {
    expect(parsed.get('object-src')).toEqual(["'none'"]);
    expect(parsed.get('base-uri')).toEqual(["'self'"]);
    expect(parsed.get('form-action')).toEqual(["'self'"]);
    expect(parsed.has('frame-ancestors')).toBe(false);
  });

  it('has no script hash entry when a page has no inline script', () =>
    expect(directives(contentSecurityPolicy({ scriptHashes: [], connect: [] })).get('script-src')).toEqual(["'self'"]));
});

describe('the exported page', () => {
  it('gets the policy and the referrer rule before anything else is parsed', () => {
    const html = applyPolicy(exported, cloud);
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"\/>/.exec(html);
    expect(csp).not.toBeNull();
    expect(csp![1]).toContain("script-src 'self' 'sha256-67fhrP0+BkBqmgGGXTtgiVO/9EQs3QruYNU/7fnRkI8='");
    expect(csp![1]).toContain("connect-src 'self' https://api.cloud.example https://id.cloud.example");
    expect(html).toContain(`<meta name="referrer" content="${REFERRER_POLICY}"/>`);
    expect(REFERRER_POLICY).toBe('no-referrer');
    // After the charset (it must stay in the first bytes), before the first script, style or link.
    const at = (needle: string) => html.indexOf(needle);
    expect(at('<meta charSet="utf-8"/>')).toBeLessThan(at('http-equiv="Content-Security-Policy"'));
    for (const later of ['<title>', '<script', '<style', '<link'])
      expect(at('http-equiv="Content-Security-Policy"'), later).toBeLessThan(at(later));
    expect(at('name="referrer"')).toBeLessThan(at('<script'));
  });

  it('leaves everything else of the page as it was', () => {
    const html = applyPolicy(exported, {});
    expect(html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '').replace(/<meta name="referrer"[^>]*>/, ''))
      .toBe(exported);
  });

  it('can be applied again without a second policy', () => {
    const once = applyPolicy(exported, cloud);
    expect(applyPolicy(once, cloud)).toBe(once);
    expect(once.match(/Content-Security-Policy/g)).toHaveLength(1);
    expect(once.match(/name="referrer"/g)).toHaveLength(1);
  });

  it('puts the policy at the start of the head when there is no charset tag', () => {
    const html = applyPolicy('<html><head><title>x</title></head><body></body></html>', {});
    expect(html.indexOf('<head>')).toBeLessThan(html.indexOf('Content-Security-Policy'));
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<title>'));
  });

  it('refuses a page without a head: it could not carry the policy', () =>
    expect(() => applyPolicy('<p>no head</p>', {})).toThrow(/head/));
});

describe('the exported folder', () => {
  let dir = '';
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  it('protects every page, the ones in sub folders too, and ignores other files', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'tao-csp-'));
    await mkdir(path.join(dir, 'connections'));
    for (const file of ['index.html', 'privacy.html', 'terms.html', path.join('connections', 'callback.html')])
      await writeFile(path.join(dir, file), exported);
    await writeFile(path.join(dir, 'sw.js'), 'self.x = 1;');
    const written = await applyPolicyToDirectory(dir, cloud);
    expect(written.sort()).toEqual(['connections/callback.html', 'index.html', 'privacy.html', 'terms.html']);
    for (const file of written)
      expect(await readFile(path.join(dir, file), 'utf8')).toContain('http-equiv="Content-Security-Policy"');
    expect(await readFile(path.join(dir, 'sw.js'), 'utf8')).toBe('self.x = 1;');
  });
});

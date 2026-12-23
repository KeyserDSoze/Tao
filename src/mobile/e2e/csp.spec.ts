import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { watchCsp } from './csp-guard';

// GitHub Pages cannot send headers: the exported pages carry their policy in <meta> tags. The gateway sends
// its own header (nginx) and its image is not built by `npm run build:web`, so this is about the static export.
test.skip(!!process.env.TAO_E2E_BASE_URL, 'The meta policy belongs to the static export.');

const base = (process.env.TAO_WEB_BASE_PATH ?? '').replace(/\/+$/, '');
const pagePaths = ['/', '/privacy', '/terms', '/connections/callback'];
const probeHost = 'https://csp-probe.example';

// What the build was told to talk to, read from the variables the app itself reads and not from the script
// under test: nothing for the demo and for the same-origin gateway, the API and issuer origins for a cloud build.
function cloudOrigins(): string[] {
  const { EXPO_PUBLIC_TAO_SAME_ORIGIN: sameOrigin, EXPO_PUBLIC_TAO_OIDC_ISSUER: issuer,
    EXPO_PUBLIC_TAO_OIDC_CLIENT_ID: clientId, EXPO_PUBLIC_TAO_API_URL: api } = process.env;
  if (sameOrigin === 'true' || !issuer || !clientId || !api) return [];
  return [...new Set([new URL(api).origin, new URL(issuer).origin])];
}

function directives(policy: string) {
  return new Map(policy.split(';').map(part => part.trim().split(/\s+/)).map(([name, ...sources]) => [name, sources]));
}

/** The inline scripts the browser would run: the ones without a source, minus the JSON-LD data block. */
function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter(([, attributes]) => !/\ssrc\s*=/.test(attributes) && !/type="application\/ld\+json"/.test(attributes))
    .map(([, , body]) => body);
}

for (const path of pagePaths) {
  test(`${path} carries a Content-Security-Policy and a referrer rule of its own, before any script`, async ({ request }) => {
    const html = await (await request.get(base + path)).text();
    const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1];
    expect(policy, 'a Content-Security-Policy <meta> tag').toBeTruthy();
    const rules = directives(policy!);

    const hashes = inlineScripts(html).map(script => `'sha256-${createHash('sha256').update(script).digest('base64')}'`);
    expect(hashes.length, 'Expo Router\'s hydration flag is the inline script').toBeGreaterThan(0);
    expect(rules.get('script-src')).toEqual(["'self'", ...new Set(hashes)]);
    expect(rules.get('default-src')).toEqual(["'self'"]);
    expect(rules.get('connect-src')).toEqual(["'self'", ...cloudOrigins()]);
    expect(rules.get('object-src')).toEqual(["'none'"]);
    expect(rules.get('base-uri')).toEqual(["'self'"]);
    expect(rules.get('form-action')).toEqual(["'self'"]);
    expect(policy).not.toMatch(/unsafe-eval|\*/);
    expect(rules.get('script-src')).not.toContain("'unsafe-inline'");
    // A meta tag cannot carry frame-ancestors: a directive the browser would only complain about.
    expect(rules.has('frame-ancestors')).toBe(false);

    expect(/<meta name="referrer" content="no-referrer"\/>/.test(html)).toBe(true);
    const policyAt = html.indexOf('http-equiv="Content-Security-Policy"');
    for (const tag of ['name="referrer"', '<title>', '<link', '<style', '<script'])
      expect(policyAt, `the policy before ${tag}`).toBeLessThan(html.indexOf(tag));
  });
}

test('the demo runs under the policy: chat, settings, deep links', async ({ context, page }) => {
  test.skip(cloudOrigins().length > 0, 'The sign-in of a cloud build leaves for the identity provider; the demo signs in by itself.');
  const violations = await watchCsp(context);
  await page.goto(`${base}/`);
  await expect(page.getByTestId('chat-home')).toBeVisible();
  await page.getByTestId('chat-login-microsoft').click();
  await expect(page.getByTestId('setup-start')).toBeVisible();
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  await page.goto(`${base}/?view=settings`);
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  await page.goto(`${base}/?view=privacy`);
  await expect(page.getByTestId('memo-input')).toBeVisible();
  expect(violations).toEqual([]);
});

test('the legal pages, the connector callback and the service worker run under the policy', async ({ context, page }) => {
  const violations = await watchCsp(context);
  for (const path of ['/privacy', '/terms']) {
    await page.goto(base + path);
    await expect(page.getByTestId('legal-section').first()).toBeVisible();
  }
  await page.goto(`${base}/connections/callback`);
  await expect(page.getByTestId('connector-callback')).toBeVisible();

  // The service worker (its own script is not covered by the page policy) installs and fills its shell cache.
  await page.goto(`${base}/`);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await expect.poll(() => page.evaluate(async () => (await caches.keys()).some(name => name.startsWith('tao-shell-')))).toBe(true);
  expect(violations).toEqual([]);
});

// The policy is a promise only if the browser keeps it: try what it forbids, from inside the page.
const attacks = {
  'an inline script of an injected element': { directive: /^script-src/, blocked: 'inline' },
  'eval and new Function': { directive: /^script-src/, blocked: 'eval' },
  'a script from another host': { directive: /^script-src/, blocked: `${probeHost}/x.js` },
  'a fetch to a host that is not listed': { directive: /^connect-src/, blocked: `${probeHost}/x` },
  'an image from another host': { directive: /^img-src/, blocked: `${probeHost}/x.png` },
  'a form posted to another host': { directive: /^form-action/, blocked: `${probeHost}/post` },
  'a <base> that redirects relative addresses': { directive: /^base-uri/, blocked: `${probeHost}/` }
} as const;

for (const [name, expected] of Object.entries(attacks)) {
  test(`the policy blocks ${name}`, async ({ context, page }) => {
    const violations = await watchCsp(context);
    await page.goto(`${base}/`);
    await expect(page.getByTestId('chat-home')).toBeVisible();
    const worked = await page.evaluate(async ([attack, host]) => {
      const w = window as unknown as { taoInjected?: boolean };
      switch (attack) {
        case 'an inline script of an injected element': {
          const script = document.createElement('script');
          script.textContent = 'window.taoInjected = true';
          document.head.append(script);
          return w.taoInjected === true;
        }
        case 'eval and new Function':
          // From the page's own event loop: a call made while the test driver evaluates is exempt from the policy.
          return new Promise<boolean>(resolve => setTimeout(() => {
            try { resolve(new Function('return true')() === true); } catch { resolve(false); }
          }, 0));
        case 'a script from another host': {
          const script = document.createElement('script');
          script.src = `${host}/x.js`;
          document.head.append(script);
          return false;
        }
        case 'a fetch to a host that is not listed':
          try { await fetch(`${host}/x`, { mode: 'no-cors' }); return true; } catch { return false; }
        case 'an image from another host':
          new Image().src = `${host}/x.png`;
          return false;
        case 'a form posted to another host': {
          const form = document.createElement('form');
          form.action = `${host}/post`;
          form.method = 'post';
          document.body.append(form);
          form.submit();
          return false;
        }
        default: {
          const element = document.createElement('base');
          element.href = `${host}/`;
          document.head.append(element);
          return false;
        }
      }
    }, [name, probeHost]);
    expect(worked).toBe(false);
    await expect.poll(() => violations.some(v =>
      v.source === 'event' && expected.directive.test(v.directive) && v.blocked === expected.blocked)).toBe(true);
  });
}

test('the configured cloud origins may be reached and no other', async ({ context, page }) => {
  test.skip(cloudOrigins().length === 0, 'A demo build is not tied to a cloud: only the page itself is allowed.');
  const violations = await watchCsp(context);
  await page.goto(`${base}/`);
  await expect(page.getByTestId('chat-home')).toBeVisible();
  for (const origin of cloudOrigins())
    await page.evaluate(async url => { try { await fetch(`${url}/csp-probe`, { mode: 'no-cors' }); } catch { /* unreachable is fine */ } }, origin);
  expect(violations.filter(v => v.source === 'event' && v.directive.startsWith('connect-src'))).toEqual([]);
  await page.evaluate(async host => { try { await fetch(`${host}/x`, { mode: 'no-cors' }); } catch { /* blocked */ } }, probeHost);
  await expect.poll(() => violations.some(v => v.blocked === `${probeHost}/x`)).toBe(true);
});

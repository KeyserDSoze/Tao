// Content-Security-Policy and referrer rule for the exported pages (run last after `expo export`; see "build:web").
// GitHub Pages cannot send response headers, so for the static export a <meta> tag is the only way to carry them.
// The on-prem gateway sends the same kind of policy as a header from nginx (docker/nginx/tao.conf) and its image is
// built with `npx expo export` directly: this step never touches it.
//
// What the policy gives up, and why:
// - style-src 'unsafe-inline': React Native Web's server render carries style attributes and one <style> block,
//   which a style hash cannot cover (attributes need 'unsafe-hashes' and one hash each). Styles cannot run script.
// - no frame-ancestors: browsers ignore it in a <meta> tag, so a page published on Pages can still be framed.
// - script-src has no 'unsafe-inline' and no 'unsafe-eval': the only inline script of the export is Expo Router's
//   hydration flag, allowed by its hash (computed here, after every other step touched the pages).
// - connect-src lists only what the app calls from the browser: its own origin plus, for a cloud build, the API and
//   the OIDC issuer (token, keys and revocation of Keycloak live on the issuer origin). The browser never calls a
//   model: AI runs in the API, and dictation uses the browser's Web Speech API, which the page policy does not govern.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** `no-referrer`, like the gateway: Keycloak and the API need nothing but the Origin header, which CORS always sends. */
export const REFERRER_POLICY = 'no-referrer';

/** Same rule as isAllowedPublicEndpoint (src/services/config.ts): https, or http on loopback only; no credentials, query or fragment. */
function allowedEndpoint(value) {
  try {
    const url = new URL(value);
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) &&
      !url.username && !url.password && !url.search && !url.hash && !value.endsWith('//');
  } catch {
    return false;
  }
}

/**
 * The origins a cloud build talks to besides the page itself: API first, then the issuer. The same decision the app
 * takes in configuredWebMode(): the same-origin gateway build asks the page origin only; the three variables must all
 * be there and valid, otherwise the app is in demo or in its «invalid» state and makes no call.
 */
export function connectOrigins(env = process.env) {
  if (env.EXPO_PUBLIC_TAO_SAME_ORIGIN === 'true') return [];
  const issuer = env.EXPO_PUBLIC_TAO_OIDC_ISSUER?.trim() ?? '';
  const clientId = env.EXPO_PUBLIC_TAO_OIDC_CLIENT_ID?.trim() ?? '';
  const api = env.EXPO_PUBLIC_TAO_API_URL?.trim() ?? '';
  if (!issuer || !clientId || !api) return [];
  if (!allowedEndpoint(issuer) || !allowedEndpoint(api) || !/^[A-Za-z0-9._:-]{1,120}$/.test(clientId)) return [];
  const origins = [new URL(api).origin, new URL(issuer).origin];
  for (const origin of origins) {
    // A source is a scheme, a plain host and a port; anything else (';', ',', ' ', '*') could change the policy itself.
    if (!/^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/.test(origin))
      throw new Error(`The origin ${origin} cannot be written into the Content-Security-Policy.`);
  }
  return [...new Set(origins)];
}

/** `sha256-...` for every inline script the browser would run: not the ones with a source, not JSON data blocks. */
export function inlineScriptHashes(html) {
  const hashes = new Set();
  for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\ssrc\s*=/i.test(attributes)) continue;
    if (/\stype\s*=\s*["']?application\/(?:ld\+)?json/i.test(attributes)) continue;
    hashes.add('sha256-' + createHash('sha256').update(body, 'utf8').digest('base64'));
  }
  return [...hashes];
}

export function contentSecurityPolicy({ scriptHashes, connect }) {
  return [
    "default-src 'self'",
    ["script-src 'self'", ...scriptHashes.map(hash => `'${hash}'`)].join(' '),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    ["connect-src 'self'", ...connect].join(' '),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ].join('; ');
}

const policyTag = /<meta\b[^>]*\bhttp-equiv="Content-Security-Policy"[^>]*>/gi;
const referrerTag = /<meta\b[^>]*\bname="referrer"[^>]*>/gi;

/**
 * The page with its policy and referrer rule as the first tags of the head after the charset (which has to stay within
 * the first bytes; a policy in a <meta> tag governs only what is parsed after it). Applying it twice changes nothing.
 */
export function applyPolicy(html, env = process.env) {
  const clean = html.replace(policyTag, '').replace(referrerTag, '');
  const policy = contentSecurityPolicy({ scriptHashes: inlineScriptHashes(clean), connect: connectOrigins(env) });
  const tags = `<meta http-equiv="Content-Security-Policy" content="${policy}"/><meta name="referrer" content="${REFERRER_POLICY}"/>`;
  const charset = /<meta\b[^>]*\bcharset="[^"]*"[^>]*>/i.exec(clean);
  if (charset) return clean.slice(0, charset.index + charset[0].length) + tags + clean.slice(charset.index + charset[0].length);
  const head = /<head\b[^>]*>/i.exec(clean);
  if (!head) throw new Error('A page without a head cannot carry a Content-Security-Policy.');
  return clean.slice(0, head.index + head[0].length) + tags + clean.slice(head.index + head[0].length);
}

async function htmlFiles(directory, prefix = '') {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await htmlFiles(path.join(directory, entry.name), relative));
    else if (entry.name.endsWith('.html')) found.push(relative);
  }
  return found;
}

/** Applies the policy to every page of an export; returns the files (relative, with '/') it wrote. */
export async function applyPolicyToDirectory(directory, env = process.env) {
  const files = await htmlFiles(directory);
  for (const file of files) {
    const target = path.join(directory, file);
    await writeFile(target, applyPolicy(await readFile(target, 'utf8'), env));
  }
  return files;
}

async function main() {
  const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  const files = await applyPolicyToDirectory(dist);
  const connect = connectOrigins();
  console.log(`Content-Security-Policy in ${files.length} pages; connect-src 'self'${connect.map(o => ' ' + o).join('')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

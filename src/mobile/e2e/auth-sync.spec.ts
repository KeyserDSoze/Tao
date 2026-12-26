import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { it as italian } from '../src/i18n/messages/it';

// This suite must only run against the real OIDC provider, ASP.NET Core API and
// disposable pgvector PostgreSQL, never mocked network routes or test-only JWTs.
test.skip(process.env.TAO_REAL_OIDC_E2E !== '1', 'Run via the real OIDC CI job.');
const user1 = process.env.TAO_E2E_USER1 ?? '';
const user2 = process.env.TAO_E2E_USER2 ?? '';
const user3 = process.env.TAO_E2E_USER3 ?? '';
const password = process.env.TAO_E2E_PASSWORD ?? '';
// The ledger names a consent by what it is for, in the language of the browser of the specs (Italian).
const noteSaving = italian['ledger.purpose.memory.capture'];

// The offers of notifications, of keeping the conversations and of keeping the agents are cards in the chat (the last two hide the hints
// while it is open): the specs that are about something else decline them up front.
const declineOffers = () => {
  window.localStorage.setItem('tao.push.invite', 'never');
  window.localStorage.setItem('tao.conversations.invite', 'never');
  window.localStorage.setItem('tao.roster.invite', 'never');
};
test.beforeEach(async ({ page }) => {
  await page.addInitScript(declineOffers);
});

// The home is a chat that asks to sign in first; notes, consents and privacy live in the
// "Note e privacy" view, which keeps its own sign-in button after a logout.
async function browserLogin(page: import('@playwright/test').Page, username: string) {
  const login = page.getByTestId('auth-login').or(page.getByTestId('chat-login')).filter({ visible: true });
  await expect(login).toBeVisible({ timeout: 30_000 });
  const outgoing = page.waitForRequest(req =>
    req.url().includes('/protocol/openid-connect/auth?'), { timeout: 30_000 });
  await login.click();
  const request = new URL((await outgoing).url());
  expect(request.searchParams.get('response_type')).toBe('code');
  expect(request.searchParams.get('code_challenge_method')).toBe('S256');
  expect(request.searchParams.get('code_challenge')?.length).toBeGreaterThan(30);
  expect(request.searchParams.get('client_id')).toBe('tao-web');
  // After the first sign-in Keycloak may reuse the IdP SSO cookie and skip the form.
  const usernameInput = page.locator('input[name="username"]');
  let loginFormVisible = false;
  try {
    await usernameInput.waitFor({ state: 'visible', timeout: 6_000 });
    loginFormVisible = true;
  } catch {
    // The IdP might have auto-redirected an existing SSO session.
  }
  if (loginFormVisible) {
    await usernameInput.fill(username);
    await page.locator('input[name="password"]').fill(password);
    // Keycloak 26 renders an actual <button>, not <input type="submit">.
    // Never swallow failures from clicking or submitting the real form.
    await page.locator('#kc-login').click();
  }
  // Back from Keycloak the page reloads on the chat; with an SSO cookie the old page may still
  // be visible for a moment, so keep opening the notes from the chat until the new session shows up.
  await expect.poll(async () => {
    const status = page.getByTestId('auth-status');
    if (await status.isVisible()) return (await status.textContent()) ?? '';
    const notes = page.getByTestId('chat-hint-memory');
    if (await notes.isVisible()) await notes.click();
    return '';
  }, { timeout: 45_000 }).toContain('Sessione autenticata');
  // A successful OIDC callback is not sufficient: the API must accept the
  // signed access token with unique sub/tenant_id/aud before we proceed.
  await expect(page.getByTestId('consent-state')).toBeVisible({ timeout: 15_000 });
  expect(new URL(page.url()).searchParams.has('code')).toBe(false);
  // Tokens must not land in browser persistent or session storage.
  const keys = await page.evaluate(() => ({
    local: Object.keys(localStorage),
    session: Object.keys(sessionStorage)
  }));
  expect(keys.local.join(' ')).not.toContain('oidc.user');
  expect(keys.session.join(' ')).not.toContain('oidc.user');
}

test('a signed-in user is offered notifications once and can decline for good', async ({ page }) => {
  test.setTimeout(90_000);
  if (!user3 || !password) throw new Error('Missing ephemeral OIDC test accounts');
  await page.addInitScript(() => window.localStorage.removeItem('tao.push.invite'));
  // Headless Chromium reports notifications as blocked; the offer is for a browser that has not been asked yet.
  await page.addInitScript(() => Object.defineProperty(Notification, 'permission', { get: () => 'default' }));
  await page.goto('/Tao/');
  await expect(page.getByTestId('notification-invite')).toHaveCount(0);
  await browserLogin(page, user3);
  const invite = page.getByTestId('notification-invite');
  await expect(invite).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('invite-enable')).toBeVisible();
  await page.getByTestId('invite-never').click();
  await expect(invite).toBeHidden();
  expect(await page.evaluate(() => window.localStorage.getItem('tao.push.invite'))).toBe('never');
});
test('Keycloak PKCE -> JWT API -> PostgreSQL: consent, isolated sync, revoke', async ({
  page, browser, request
}) => {
  test.setTimeout(120_000);
  if (!user1 || !user2 || !password) throw new Error('Missing ephemeral OIDC test accounts');

  const unauthenticated = await request.get('http://127.0.0.1:8080/api/v1/memories');
  expect(unauthenticated.status()).toBe(401);
  expect((await request.get('http://127.0.0.1:8080/api/v1/privacy/export')).status()).toBe(401);
  expect((await request.post('http://127.0.0.1:8080/api/v1/privacy/erase',
    { data: { confirmation: 'ERASE_MY_DATA' } })).status()).toBe(401);

  await page.goto('/Tao/');
  await browserLogin(page, user1);

  // Consent default-deny: no implicit grants at login.
  await expect(page.getByTestId('consent-state')).toContainText('Nessun consenso attivo');
  const memoText = 'Riunione cliente E2E ' + Date.now();
  await page.getByTestId('memo-input').fill(memoText);
  await page.getByTestId('save-memo').click();
  await expect(page.getByTestId('notice')).toContainText('Autorizza prima');

  await page.getByTestId('consent-accept').click();
  await page.getByTestId('grant-consent').click();
  await expect(page.getByTestId('consent-state')).toContainText('Autorizzazione attiva', { timeout: 15_000 });

  await page.getByTestId('save-memo').click();
  await expect(page.getByTestId('notice')).toContainText('Nota salvata', { timeout: 15_000 });
  await expect(page.getByText(memoText, { exact: true })).toBeVisible();

  // Browser refresh does not persist bearer or refresh tokens: re-login via IdP
  // SSO session, then retrieve the already stored PostgreSQL entry.
  let firstBearer = '';
  page.on('request', req => {
    if (req.method() === 'GET' && req.url().endsWith('/api/v1/consents'))
      firstBearer = req.headers()['authorization'] ?? '';
  });
  await page.reload();
  await browserLogin(page, user1);
  await expect.poll(() => firstBearer, { timeout: 15_000 }).toMatch(/^Bearer .{20,}$/);
  await expect(page.getByText(memoText, { exact: true })).toBeVisible();

  // Separate Keycloak user in a new browser context cannot read this user's notes
  // (tenant claim may be shared locally; owner sub must remain isolated).
  const otherMemo = 'Second account E2E ' + Date.now();
  const second = await browser.newContext();
  await second.addInitScript(declineOffers);
  try {
    const other = await second.newPage();
    let otherBearer = '';
    other.on('request', req => {
      if (req.method() === 'GET' && req.url().endsWith('/api/v1/consents'))
        otherBearer = req.headers()['authorization'] ?? '';
    });
    await other.goto('http://127.0.0.1:19006/Tao/');
    await browserLogin(other, user2);
    await expect.poll(() => otherBearer, { timeout: 15_000 }).toMatch(/^Bearer .{20,}$/);
    await expect(other.getByTestId('consent-state')).toContainText('Nessun consenso attivo');
    await expect(other.getByText(memoText, { exact: true })).toHaveCount(0);
    await other.getByTestId('consent-accept').click();
    await other.getByTestId('grant-consent').click();
    await expect(other.getByTestId('consent-state')).toContainText('Autorizzazione attiva');
    await other.getByTestId('memo-input').fill(otherMemo);
    await other.getByTestId('save-memo').click();
    await expect(other.getByTestId('notice')).toContainText('Nota salvata');
    await expect(other.getByTestId('memory-timeline').getByText(otherMemo)).toBeVisible();

    // Same real Keycloak tenant, different OIDC subjects: a second user's
    // consent grant UUID must never appear in the first user's ledger.
    // No test credentials or mocked API response are used.
    const endpoint = 'http://127.0.0.1:8080/api/v1/consents/page?limit=25';
    const otherHistory = await other.request.get(endpoint, {
      headers: { Authorization: otherBearer }
    });
    expect(otherHistory.status()).toBe(200);
    const foreign = await otherHistory.json() as {
      items: Array<{ id: string; source: string; active: boolean }>
    };
    const foreignManual = foreign.items.find(item =>
      item.source === 'manual' && item.active);
    expect(foreignManual?.id).toMatch(/^[0-9a-f-]{36}$/i);
    const mine = await page.request.get(endpoint, {
      headers: { Authorization: firstBearer }
    });
    expect(mine.status()).toBe(200);
    const firstLedger = await mine.json() as {
      items: Array<{ id: string }>
    };
    expect(firstLedger.items.some(item => item.id === foreignManual?.id)).toBe(false);
  } finally {
    await second.close();
  }

  await page.getByTestId('revoke-consent').click();
  await expect(page.getByTestId('consent-state')).toContainText('Nessun consenso attivo');
  await page.getByTestId('memo-input').fill('Questo evento non deve apparire');
  await page.getByTestId('save-memo').click();
  await expect(page.getByTestId('notice')).toContainText('Autorizza prima');
  // The denied draft correctly stays in the text editor. Assert against
  // the persisted timeline only, then reload it from PostgreSQL to prove
  // that revocation blocked a write instead of merely hiding an item.
  const reloadedFromApi = page.waitForResponse(response =>
    response.url().includes('/api/v1/memories/page?') && response.status() === 200);
  await page.getByTestId('sync-reload').click();
  await reloadedFromApi;
  await expect(page.getByTestId('memory-timeline').getByText(
    'Questo evento non deve apparire', { exact: true })).toHaveCount(0);
  await expect(page.getByText(memoText, { exact: true })).toBeVisible();

  // Export after revocation must still include historical note, its raw and
  // normalized content and all first-party grants, never another owner's data.
  const [firstDownload] = await Promise.all([
    page.waitForEvent('download', { timeout: 20_000 }),
    page.getByTestId('export-data').click()
  ]);
  expect(firstDownload.suggestedFilename()).toBe('tao-personal-data.json');
  const firstExport = JSON.parse(await readFile(await firstDownload.path(), 'utf8'));
  expect(firstExport.scope).toBe('tao-postgresql-primary');
  expect(firstExport.memoryEntries.some((row: { rawContent: string }) =>
    row.rawContent === memoText)).toBe(true);
  expect(firstExport.memoryEntries.some((row: { rawContent: string }) =>
    row.rawContent === otherMemo)).toBe(false);
  expect(firstExport.consentGrants.length).toBeGreaterThanOrEqual(1);

  // Deliberate two-action erasure acknowledgement. A wrong phrase remains disabled.
  await expect(page.getByTestId('erase-data')).toBeDisabled();
  await page.getByTestId('erase-acknowledge').click();
  await page.getByTestId('erase-confirmation').fill('elimina');
  await expect(page.getByTestId('erase-data')).toBeDisabled();
  await page.getByTestId('erase-confirmation').fill('ELIMINA');
  await page.getByTestId('erase-data').click();
  await expect(page.getByTestId('notice')).toContainText('database principale confermata', {
    timeout: 15_000
  });
  await expect(page.getByTestId('memory-timeline').getByText(memoText)).toHaveCount(0);
  await expect(page.getByTestId('consent-state')).toContainText('Nessun consenso attivo');

  const afterErasure = page.waitForResponse(response =>
    response.url().includes('/api/v1/memories/page?') && response.status() === 200);
  await page.getByTestId('sync-reload').click();
  await afterErasure;
  await expect(page.getByTestId('memory-timeline').getByText(memoText)).toHaveCount(0);

  const [secondDownload] = await Promise.all([
    page.waitForEvent('download', { timeout: 20_000 }),
    page.getByTestId('export-data').click()
  ]);
  const emptyExport = JSON.parse(await readFile(await secondDownload.path(), 'utf8'));
  expect(emptyExport.memoryEntries).toEqual([]);
  expect(emptyExport.consentGrants).toEqual([]);

  // Erasing alice must never affect bob's original PostgreSQL rows.
  const after = await browser.newContext();
  await after.addInitScript(declineOffers);
  try {
    const other = await after.newPage();
    await other.goto('http://127.0.0.1:19006/Tao/');
    await browserLogin(other, user2);
    await expect(other.getByTestId('memory-timeline').getByText(otherMemo)).toBeVisible();
  } finally {
    await after.close();
  }
});


test('logout does not re-display a real PostgreSQL note from an in-flight refresh', async ({
  page
}) => {
  test.setTimeout(120_000);
  if (!user1 || !password) throw new Error('Missing ephemeral OIDC test account');

  await page.goto('/Tao/');
  await browserLogin(page, user1);
  await page.getByTestId('consent-accept').click();
  await page.getByTestId('grant-consent').click();
  await expect(page.getByTestId('consent-state')).toContainText('Autorizzazione attiva');

  const privateNote = 'Nota privata logout race ' + Date.now();
  await page.getByTestId('memo-input').fill(privateNote);
  await page.getByTestId('save-memo').click();
  await expect(page.getByTestId('memory-timeline').getByText(privateNote)).toBeVisible();

  // RED: this is a real API response, from genuine Keycloak-signed bearer and
  // PostgreSQL. The test only delays delivery of its authentic bytes; no
  // synthetic JWT, fake response or mocked route result is created.
  let deliver!: () => void;
  let received!: () => void;
  const hold = new Promise<void>(resolve => { deliver = resolve; });
  const upstreamReceived = new Promise<void>(resolve => { received = resolve; });
  await page.route('**/api/v1/memories/page?*', async route => {
    const upstream = await route.fetch();
    if (upstream.status() !== 200) throw new Error('Real API failed during race test');
    received();
    await hold;
    await route.fulfill({ response: upstream });
  });

  const lateResponse = page.waitForResponse(response =>
    response.url().includes('/api/v1/memories/page?') && response.status() === 200);
  await page.getByTestId('sync-reload').click();
  await upstreamReceived;
  await page.getByTestId('auth-logout').click();
  await expect(page.getByTestId('auth-login')).toBeVisible();
  await expect(page.getByTestId('memory-timeline').getByText(privateNote)).toHaveCount(0);

  deliver();
  await lateResponse;
  // The pre-fix refresh unconditionally restores the old session's content.
  await expect(page.getByTestId('memory-timeline').getByText(privateNote)).toHaveCount(0);
  await expect(page.getByTestId('consent-state')).toHaveCount(0);
  const browserStores = await page.evaluate(() => ({
    local: Object.keys(localStorage), session: Object.keys(sessionStorage)
  }));
  expect(browserStores.local.join(' ')).not.toContain('oidc.user');
  expect(browserStores.session.join(' ')).not.toContain('oidc.user');
});


test('real API 401 clears the signed-in browser timeline and consent', async ({ page }) => {
  test.setTimeout(120_000);
  if (!user1 || !password) throw new Error('Missing ephemeral OIDC test account');

  await page.goto('/Tao/');
  await browserLogin(page, user1);
  // Earlier real-browser scenarios may have left this synthetic user's
  // consent active in the same disposable PostgreSQL test instance.
  if (await page.getByTestId('consent-accept').count() > 0) {
    await page.getByTestId('consent-accept').click();
    await page.getByTestId('grant-consent').click();
  }
  await expect(page.getByTestId('consent-state')).toContainText('Autorizzazione attiva');

  const privateNote = 'Nota privata su 401 ' + Date.now();
  await page.getByTestId('memo-input').fill(privateNote);
  await page.getByTestId('save-memo').click();
  await expect(page.getByTestId('memory-timeline').getByText(privateNote)).toBeVisible();

  // Genuine ASP.NET JwtBearer authentication challenge. Playwright changes
  // only one outgoing request header; it does NOT forge the response, access
  // token or PostgreSQL data. No bearer => real API answers 401.
  await page.route('**/api/v1/memories/page?*', async route => {
    const headers = { ...route.request().headers() };
    delete headers.authorization;
    await route.continue({ headers });
  });
  const rejected = page.waitForResponse(response =>
    response.url().includes('/api/v1/memories/page?') && response.status() === 401);
  await page.getByTestId('sync-reload').click();
  await rejected;

  // RED #171: old UI merely shows "Impossibile aggiornare timeline", leaving
  // the previous signed-in user and personal note visible after API 401.
  await expect(page.getByTestId('auth-login')).toBeVisible();
  await expect(page.getByTestId('memory-timeline').getByText(privateNote)).toHaveCount(0);
  await expect(page.getByTestId('consent-state')).toHaveCount(0);
  await expect(page.getByTestId('notice')).toContainText('Sessione non valida');
  const stores = await page.evaluate(() => ({
    local: Object.keys(localStorage), session: Object.keys(sessionStorage)
  }));
  expect(stores.local.join(' ')).not.toContain('oidc.user');
  expect(stores.session.join(' ')).not.toContain('oidc.user');
});


test('logout while real PostgreSQL capture POST is awaiting its response', async ({ page }) => {
  test.setTimeout(120_000);
  if (!user1 || !password) throw new Error('Missing ephemeral OIDC test account');
  await page.goto('/Tao/');
  await browserLogin(page, user1);
  // The real synthetic account can retain consent across preceding E2E cases.
  if (await page.getByTestId('consent-accept').count() > 0) {
    await page.getByTestId('consent-accept').click();
    await page.getByTestId('grant-consent').click();
  }
  await expect(page.getByTestId('consent-state')).toContainText('Autorizzazione attiva');

  const memo = 'Nota POST pendente al logout ' + Date.now();
  let release!: () => void;
  let received!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const accepted = new Promise<void>(resolve => { received = resolve; });
  let startedAfterLogout = 0;
  let loggedOut = false;
  await page.route('**/api/v1/memories/page?*', async route => {
    if (loggedOut) startedAfterLogout++;
    await route.continue();
  });
  await page.route('**/api/v1/memories', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    // Real signed OIDC bearer, real endpoint and PostgreSQL commit. Only
    // delivery of the genuine accepted response is deferred, never faked.
    const server = await route.fetch();
    // Tao's capture contract returns 200 OK with canonical row identity.
    expect(server.status()).toBe(200);
    received();
    await hold;
    await route.fulfill({ response: server });
  });

  try {
    await page.getByTestId('memo-input').fill(memo);
    await page.getByTestId('save-memo').click();
    await accepted;
    // RED: pre-fix logout() returns early when busy=true.
    await page.getByTestId('auth-logout').click();
    await expect(page.getByTestId('auth-login')).toBeVisible();
    loggedOut = true;
    await expect(page.getByTestId('consent-state')).toHaveCount(0);
    await expect(page.getByTestId('memo-input')).toHaveValue('');
    await expect(page.getByTestId('memory-timeline').getByText(memo)).toHaveCount(0);
    await expect(page.getByTestId('notice')).toContainText('potrebbe essere');

    release();
    await expect(page.getByTestId('auth-login')).toBeVisible();
    await expect(page.getByTestId('memory-timeline').getByText(memo)).toHaveCount(0);
    await expect(page.getByTestId('notice')).not.toContainText('Nota salvata nel cloud');
    expect(startedAfterLogout).toBe(0);

    // The server already accepted the POST: logout must not pretend it was
    // rolled back. On fresh OIDC login, the PostgreSQL row must be visible.
    await page.unroute('**/api/v1/memories');
    await browserLogin(page, user1);
    await expect(page.getByTestId('memory-timeline').getByText(memo)).toBeVisible();
  } finally {
    release();
  }
});

test('logout while genuine private export is in flight prevents later download', async ({ page }) => {
  test.setTimeout(120_000);
  if (!user1 || !password) throw new Error('Missing ephemeral OIDC test account');
  await page.goto('/Tao/');
  await browserLogin(page, user1);

  let release!: () => void;
  let received!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const accepted = new Promise<void>(resolve => { received = resolve; });
  const downloads: string[] = [];
  page.on('download', download => downloads.push(download.suggestedFilename()));
  await page.route('**/api/v1/privacy/export', async route => {
    const server = await route.fetch();
    expect(server.status()).toBe(200);
    received();
    await hold;
    await route.fulfill({ response: server });
  });

  try {
    await page.getByTestId('export-data').click();
    await accepted;
    // RED: export sets busy, which previously made Logout a silent no-op.
    await page.getByTestId('auth-logout').click();
    await expect(page.getByTestId('auth-login')).toBeVisible();
    release();
    await expect(page.getByTestId('auth-login')).toBeVisible();
    // Flush pending UI work without exposing any content from another session.
    await page.waitForTimeout(350);
    expect(downloads).toEqual([]);
    await expect(page.getByTestId('notice')).not.toContainText('Esportazione JSON avviata');
  } finally {
    release();
  }
});


test('real OIDC private API responses are never HTTP cacheable', async ({ page }) => {
  test.setTimeout(120_000);
  if (!user1 || !password) throw new Error('Missing ephemeral Keycloak E2E account');

  await page.goto('/Tao/');
  await browserLogin(page, user1);
  const privateRead = page.waitForResponse(response =>
    response.url().includes('/api/v1/memories/page?') && response.status() === 200);
  await page.getByTestId('sync-reload').click();
  const actual = await privateRead;
  // RED #173: real ASP.NET + JWT + PostgreSQL response currently omits
  // Cache-Control on successful private reads, unlike the export endpoint.
  expect(actual.headers()['cache-control']).toBe('no-store');
  expect(actual.headers()['x-content-type-options']).toBe('nosniff');
  expect(actual.headers()['referrer-policy']).toBe('no-referrer');

  // The server must apply the SAME policy to genuine bearer challenges.
  const challenge = await page.request.get('http://127.0.0.1:8080/api/v1/consents');
  expect(challenge.status()).toBe(401);
  expect(challenge.headers()['cache-control']).toBe('no-store');
  expect(challenge.headers()['x-content-type-options']).toBe('nosniff');
});


test('real owner can load older encrypted PostgreSQL notes beyond the first timeline page', async ({ page }) => {
  test.setTimeout(150_000);
  if (!user1 || !password) throw new Error('Missing ephemeral OIDC test account');
  await page.goto('/Tao/');
  await browserLogin(page, user1);
  if (await page.getByTestId('consent-accept').count() > 0) {
    await page.getByTestId('consent-accept').click();
    await page.getByTestId('grant-consent').click();
  }
  await expect(page.getByTestId('consent-state')).toContainText('Autorizzazione attiva');

  // Genuine UI -> Keycloak/JWT -> .NET API -> real PostgreSQL with RLS and
  // sealed payload. No fake response or bypass of consent.
  const prefix = 'Cronologia paginata E2E ' + Date.now();
  const first = prefix + ' numero 00';
  for (let n = 0; n < 12; n++) {
    const note = prefix + ' numero ' + String(n).padStart(2, '0');
    const stored = page.waitForResponse(r =>
      r.url().endsWith('/api/v1/memories') &&
      r.request().method() === 'POST' && r.status() === 200);
    await page.getByTestId('memo-input').fill(note);
    await page.getByTestId('save-memo').click();
    await stored;
    await expect(page.getByTestId('notice')).toContainText('Nota salvata');
    await expect(page.getByTestId('memo-input')).toHaveValue('');
  }

  // RED: the previous UI only fetched 30 and offered no way to browse older
  // rows. New UX initially shows 10 and must expose a real next-page cursor.
  await expect(page.getByTestId('load-older')).toBeVisible();
  await expect(page.getByTestId('memory-timeline').getByText(first)).toHaveCount(0);
  const pageTwo = page.waitForResponse(r =>
    r.url().includes('/api/v1/memories/page?') &&
    r.url().includes('before=') &&
    r.status() === 200);
  await page.getByTestId('load-older').click();
  const response = await pageTwo;
  expect(response.headers()['cache-control']).toBe('no-store');
  await expect(page.getByTestId('memory-timeline').getByText(first)).toBeVisible();
  expect(await page.getByTestId('memory-timeline').getByText(first).count()).toBe(1);

  await page.getByTestId('auth-logout').click();
  await expect(page.getByTestId('auth-login')).toBeVisible();
  await expect(page.getByTestId('memory-timeline').getByText(first)).toHaveCount(0);
  await expect(page.getByTestId('load-older')).toHaveCount(0);

  // After an actual new OIDC login the first page comes from the same
  // canonical PostgreSQL database, not an offline/session cache.
  await browserLogin(page, user1);
  await expect(page.getByTestId('memory-timeline').getByText(
    prefix + ' numero 11')).toBeVisible();
});


test('real signed capture idempotency rejects a different body with the same external key', async ({ page }) => {
  test.setTimeout(120_000);
  if (!user1 || !password) throw new Error('Missing synthetic Keycloak browser credentials');
  await page.goto('/Tao/');
  await browserLogin(page, user1);
  if (await page.getByTestId('consent-accept').count() > 0) {
    await page.getByTestId('consent-accept').click();
    await page.getByTestId('grant-consent').click();
  }
  await expect(page.getByTestId('consent-state')).toContainText('Autorizzazione attiva');

  const originalNote = 'Nota canonica idempotente ' + Date.now();
  let repeatedStatus = -1;
  let conflictingStatus = -1;
  let firstStatus = -1;
  await page.route('**/api/v1/memories', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const originalPost = route.request().postDataJSON() as {
      source: string; externalId: string; contentType: string;
      content: string; occurredAt: string;
    };
    // Forward the original request with its actual OIDC bearer, exactly as
    // captured by the user. The real API executes its PostgreSQL transaction.
    const accepted = await route.fetch();
    firstStatus = accepted.status();
    // An identical network retry must be a no-op and retain the same UUID.
    const repeated = await route.fetch();
    repeatedStatus = repeated.status();
    // Same tenant/owner/source/externalId, but different private content:
    // this must never silently mutate an already accepted canonical note.
    const collision = await route.fetch({
      postData: JSON.stringify({ ...originalPost, content: originalPost.content + ' ALTERATO' })
    });
    conflictingStatus = collision.status();
    await route.fulfill({ response: accepted });
  });

  await page.getByTestId('memo-input').fill(originalNote);
  await page.getByTestId('save-memo').click();
  await expect(page.getByTestId('notice')).toContainText('Nota salvata');
  expect(firstStatus).toBe(200);
  expect(repeatedStatus).toBe(200);
  // RED: actual PostgreSQL ON CONFLICT DO UPDATE returned 200 and replaced
  // original text. GREEN: generic 409 with no private content disclosure.
  expect(conflictingStatus).toBe(409);

  await page.getByTestId('sync-reload').click();
  await expect(page.getByTestId('memory-timeline').getByText(originalNote)).toBeVisible();
  await expect(page.getByTestId('memory-timeline').getByText(originalNote + ' ALTERATO'))
    .toHaveCount(0);
});


test('real Keycloak stale-device withdrawal revokes the newer same-scope consent', async ({ page }) => {
  test.setTimeout(120_000);
  if (!user1 || !password) throw new Error('Missing ephemeral real OIDC account');
  await page.goto('/Tao/');
  await browserLogin(page, user1);

  // Independent of preceding E2E cases: start from an explicitly revoked
  // manual source, then grant G1 via the browser under actual signed JWT.
  if (await page.getByTestId('revoke-consent').count() > 0) {
    await page.getByTestId('revoke-consent').click();
    await expect(page.getByTestId('consent-state')).toContainText('Nessun consenso attivo');
  }
  await page.getByTestId('consent-accept').click();
  await page.getByTestId('grant-consent').click();
  await expect(page.getByTestId('consent-state')).toContainText('Autorizzazione attiva');

  let regrantStatus = -1;
  let originalDeleteStatus = -1;
  let signedBearer = '';
  await page.route('**/api/v1/consents/*', async route => {
    if (route.request().method() !== 'DELETE') return route.continue();
    signedBearer = route.request().headers()['authorization'] ?? '';
    expect(signedBearer).toMatch(/^Bearer .{20,}$/);

    // Orchestrate the genuine two-device race: before G1's DELETE reaches
    // ASP.NET, another authorized action creates G2. No fake token, response
    // or DB mutation: actual Keycloak bearer and .NET consent POST.
    const g2 = await page.request.post('http://127.0.0.1:8080/api/v1/consents', {
      headers: { Authorization: signedBearer },
      data: {
        source: 'manual', purpose: 'memory.capture',
        policyVersion: 'privacy-v1',
        expiresAt: new Date(Date.now() + 20 * 24 * 3600 * 1000).toISOString(),
        accepted: true
      }
    });
    regrantStatus = g2.status();
    const actualDelete = await route.fetch();
    originalDeleteStatus = actualDelete.status();
    await route.fulfill({ response: actualDelete });
  });

  await page.getByTestId('revoke-consent').click();
  await expect(page.getByTestId('consent-state')).toContainText('Nessun consenso attivo');
  expect(regrantStatus).toBe(201);
  expect(originalDeleteStatus).toBe(204);

  const read = page.waitForResponse(r =>
    r.url().endsWith('/api/v1/consents') &&
    r.request().method() === 'GET' && r.status() === 200);
  await page.getByTestId('sync-reload').click();
  const actual = await read;
  const ledger = await actual.json() as Array<{
    source: string; purpose: string; active: boolean;
  }>;
  // RED: old DELETE(G1) succeeded but G2 remained active in real PostgreSQL
  // and UI silently re-displays "Autorizzazione attiva" after refresh.
  expect(ledger.some(g =>
    g.source === 'manual' && g.purpose === 'memory.capture' && g.active)).toBe(false);
  await expect(page.getByTestId('consent-state')).toContainText('Nessun consenso attivo');

  const forbidden = await page.request.post('http://127.0.0.1:8080/api/v1/memories', {
    headers: { Authorization: signedBearer },
    data: {
      source: 'manual', externalId: 'after-stale-withdrawal-' + Date.now(),
      contentType: 'text/plain', content: 'synthetic consent withdrawal must deny',
      occurredAt: new Date().toISOString()
    }
  });
  expect(forbidden.status()).toBe(403);
  expect((await forbidden.json()).error).toBe('consent_required');
});


test('real Keycloak captures at the same clock instant must not collide (#177)', async ({ page }) => {
  test.setTimeout(120_000);
  if (!user1 || !password) throw new Error('Missing ephemeral real OIDC account');
  await page.goto('/Tao/');
  await browserLogin(page, user1);
  if (await page.getByTestId('consent-accept').count() > 0) {
    await page.getByTestId('consent-accept').click();
    await page.getByTestId('grant-consent').click();
  }
  await expect(page.getByTestId('consent-state')).toContainText('Autorizzazione attiva');

  // Freeze only the capture ISO timestamp, not the Keycloak token clock:
  // actual browser -> bearer JWT -> ASP.NET -> PostgreSQL remain untouched.
  const fixedInstant = await page.evaluate(() => {
    const instant = new Date().toISOString();
    Date.prototype.toISOString = () => instant;
    return instant;
  });
  const sent: Array<{ occurredAt: string; externalId: string }> = [];
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().endsWith('/api/v1/memories')) {
      const body = req.postDataJSON() as { occurredAt: string; externalId: string };
      sent.push({ occurredAt: body.occurredAt, externalId: body.externalId });
    }
  });
  const firstNote = 'Prima nota stesso istante ' + Date.now();
  const secondNote = 'Seconda nota stesso istante ' + Date.now();
  await page.getByTestId('memo-input').fill(firstNote);
  const firstPost = page.waitForResponse(r =>
    r.url().endsWith('/api/v1/memories') && r.request().method() === 'POST');
  await page.getByTestId('save-memo').click();
  expect((await firstPost).status()).toBe(200);
  await expect(page.getByTestId('memory-timeline').getByText(firstNote)).toBeVisible();

  await page.getByTestId('memo-input').fill(secondNote);
  const secondPost = page.waitForResponse(r =>
    r.url().endsWith('/api/v1/memories') && r.request().method() === 'POST');
  await page.getByTestId('save-memo').click();
  // RED: old Date-derived externalId causes a real PostgreSQL HTTP 409.
  expect((await secondPost).status()).toBe(200);
  await expect(page.getByTestId('memory-timeline').getByText(secondNote)).toBeVisible();
  await expect(page.getByTestId('memory-timeline').getByText(firstNote)).toBeVisible();
  expect(sent).toHaveLength(2);
  expect(sent.map(s => s.occurredAt)).toEqual([fixedInstant, fixedInstant]);
  expect(sent[0].externalId).not.toBe(sent[1].externalId);
});


test('real Keycloak JWT can read bounded consent history and rejects invalid cursors (#180)', async ({ page }) => {
  test.setTimeout(120_000);
  // Other E2E scenarios have already legitimately spent the primary
  // actor's bounded 60-second request budget. Use the independent second
  // real Keycloak account; never bypass or disable server rate limits.
  if (!user2 || !password) throw new Error('Missing ephemeral OIDC account');
  // Observe the initial legitimate API GET that makes consent-state
  // visible during the Keycloak sign-in itself. A later "Refresh" click
  // may be skipped while busy, so waiting for a second GET is racy.
  // This listener does not mock, intercept, log or persist any token.
  let bearer = '';
  page.on('request', request => {
    if (request.method() === 'GET' &&
        request.url().endsWith('/api/v1/consents'))
      bearer = request.headers()['authorization'] ?? '';
  });
  await page.goto('/Tao/');
  await browserLogin(page, user2);
  // The UI becomes signed-in before refreshCloud's GET necessarily fires.
  await expect.poll(() => bearer, { timeout: 15_000 }).toMatch(/^Bearer .{20,}$/);

  const endpoint = 'http://127.0.0.1:8080/api/v1/consents/page';
  const first = await page.request.get(endpoint + '?limit=2', {
    headers: { Authorization: bearer }
  });
  expect(first.status()).toBe(200);
  expect(first.headers()['cache-control']).toContain('no-store');
  const history = await first.json() as {
    items: Array<{ id: string; source: string; purpose: string; active: boolean }>;
    nextCursor: string | null;
  };
  expect(history.items.length).toBeLessThanOrEqual(2);
  for (const item of history.items) {
    expect(item.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(item.purpose).toBe('memory.capture');
  }
  if (history.nextCursor) {
    const second = await page.request.get(endpoint +
      '?limit=2&before=' + encodeURIComponent(history.nextCursor), {
      headers: { Authorization: bearer }
    });
    expect(second.status()).toBe(200);
    const newerIds = new Set(history.items.map(item => item.id));
    const next = await second.json() as { items: Array<{ id: string }> };
    for (const item of next.items) expect(newerIds.has(item.id)).toBe(false);
  }
  const invalid = await page.request.get(endpoint + '?before=invalid', {
    headers: { Authorization: bearer }
  });
  expect(invalid.status()).toBe(400);
  expect((await invalid.json()).error).toBe('invalid_consent_page');
  expect((await page.request.get(endpoint)).status()).toBe(401);
});


test('real signed Web user can page all first-party grants and revoke an older source (#181)', async ({ page }) => {
  test.setTimeout(150_000);
  if (!user2 || !password) throw new Error('Missing disposable Keycloak account');
  // The last E2E uses the second independent actor budget. Never bypass
  // signed JWT auth, #169's 429 limits or real PostgreSQL consent writes.
  let bearer = '';
  page.on('request', req => {
    if (req.method() === 'GET' && req.url().endsWith('/api/v1/consents'))
      bearer = req.headers()['authorization'] ?? '';
  });
  await page.goto('/Tao/');
  await browserLogin(page, user2);
  await expect.poll(() => bearer, { timeout: 15_000 }).toMatch(/^Bearer .{20,}$/);
  await expect(page.getByTestId('consent-ledger-open')).toBeVisible();
  const base = 'ui181-' + Date.now();
  const sources = Array.from({ length: 27 }, (_, i) => base + '-' + i);
  // Synthetic **real API** grants deliberately exceed the 25-row UI page.
  // Neither SQL seeding nor token stubs grant the browser extra access.
  for (const source of sources) {
    const grant = await page.request.post('http://127.0.0.1:8080/api/v1/consents', {
      headers: { Authorization: bearer },
      data: { source, purpose: 'memory.capture', policyVersion: 'privacy-v1',
        expiresAt: new Date(Date.now() + 3 * 86400_000).toISOString(), accepted: true }
    });
    expect(grant.status()).toBe(201);
  }

  await page.getByTestId('consent-ledger-open').click();
  await expect(page.getByTestId('consent-ledger-row')).toHaveCount(25, { timeout: 20_000 });
  await expect(page.getByTestId('consent-ledger-count')).toContainText('Altre pagine disponibili');
  await page.getByTestId('consent-ledger-more').click();
  await expect.poll(async () => page.getByTestId('consent-ledger-row').count()).toBeGreaterThan(25);
  // The oldest of the 27 genuine grants must be discoverable after paging.
  const target = page.getByTestId('consent-ledger-row')
    .filter({ hasText: sources[0] + ' · ' + noteSaving });
  await expect(target).toBeVisible();
  await expect(target).toContainText('Attivo');
  const other = page.getByTestId('consent-ledger-row')
    .filter({ hasText: sources[26] + ' · ' + noteSaving });
  await expect(other).toContainText('Attivo');

  // A hard reload discards in-memory access/refresh tokens; after a new
  // genuine OIDC login the saved ledger must still come from PostgreSQL.
  await page.reload();
  await browserLogin(page, user2);
  await page.getByTestId('consent-ledger-open').click();
  await expect(page.getByTestId('consent-ledger-row')).toHaveCount(25);
  await expect(page.getByTestId('consent-ledger-row')
    .filter({ hasText: sources[26] + ' · ' + noteSaving })).toContainText('Attivo');
  await page.getByTestId('consent-ledger-more').click();
  await expect(target).toContainText('Attivo');

  await target.getByTestId('consent-ledger-revoke').click();
  await expect(page.getByTestId('notice')).toContainText('Consenso revocato per ' + sources[0]);
  // Signed API enforces withdrawal for exact source, not merely a UI status.
  const forbidden = await page.request.post('http://127.0.0.1:8080/api/v1/memories', {
    headers: { Authorization: bearer },
    data: { source: sources[0], externalId: 'revoked-' + Date.now(),
      contentType: 'text/plain', content: 'synthetic revoked cross-source capture',
      occurredAt: new Date().toISOString() }
  });
  expect(forbidden.status()).toBe(403);
  expect((await forbidden.json()).error).toBe('consent_required');

  await page.getByTestId('consent-ledger-open').click();
  // Grant status comes from a NEW signed PostgreSQL read, not optimistic UI.
  await expect(page.getByTestId('consent-ledger-row')).toHaveCount(25);
  await page.getByTestId('consent-ledger-more').click();
  const revoked = page.getByTestId('consent-ledger-row')
    .filter({ hasText: sources[0] + ' · ' + noteSaving });
  await expect(revoked).toContainText('Revocato');
  await expect(revoked.getByTestId('consent-ledger-revoke')).toHaveCount(0);
  await expect(page.getByTestId('consent-ledger-row')
    .filter({ hasText: sources[26] + ' · ' + noteSaving })).toContainText('Attivo');

  // Session boundary must immediately remove private ledger rows.
  await page.getByTestId('auth-logout').click();
  await expect(page.getByTestId('consent-ledger-row')).toHaveCount(0);
  await expect(page.getByTestId('consent-ledger')).toHaveCount(0);
});


test('real Keycloak signed Web filters loaded notes without misrepresenting older pages (#182)', async ({ page }) => {
  test.setTimeout(150_000);
  if (!user2 || !password) throw new Error('Missing disposable OIDC account');
  let bearer = '';
  page.on('request', request => {
    if (request.method() === 'GET' && request.url().endsWith('/api/v1/consents'))
      bearer = request.headers()['authorization'] ?? '';
  });
  await page.goto('/Tao/');
  await browserLogin(page, user2);
  await expect.poll(() => bearer, { timeout: 15_000 }).toMatch(/^Bearer .{20,}$/);

  const base = Date.now();
  const alpha = 'filter-alpha-' + base;
  const beta = 'filter-beta-' + base;
  const api = 'http://127.0.0.1:8080/api/v1/';
  for (const source of [alpha, beta]) {
    const consent = await page.request.post(api + 'consents', {
      headers: { Authorization: bearer },
      data: { source, purpose: 'memory.capture', policyVersion: 'privacy-v1',
        expiresAt: new Date(base + 3 * 86_400_000).toISOString(), accepted: true }
    });
    expect(consent.status()).toBe(201);
  }
  const betaNote = 'Nota archivio sorgente beta ' + base;
  const capture = async (source: string, text: string, n: number, moment: number) => {
    const response = await page.request.post(api + 'memories', {
      headers: { Authorization: bearer },
      data: { source, externalId: 'source-filter-' + base + '-' + n,
        contentType: 'text/plain', content: text,
        occurredAt: new Date(moment).toISOString() }
    });
    expect(response.status()).toBe(200);
  };
  // The beta row is older than the first 10-note keyset page, while
  // alpha has 11 newer rows. No fixture DB writes or forged identity.
  await capture(beta, betaNote, 0, base - 180_000);
  for (let i = 1; i <= 11; i++)
    await capture(alpha, 'Nota corrente sorgente alpha ' + base + '-' + i,
      i, base - i * 1000);

  await page.getByTestId('sync-reload').click();
  const timeline = page.getByTestId('memory-timeline');
  const newest = 'Nota corrente sorgente alpha ' + base + '-1';
  await expect(timeline.getByText(newest, { exact: true })).toBeVisible();
  await expect(page.getByTestId('memory-source-filter')).toBeVisible();
  await expect(page.getByTestId('memory-source-option').filter({ hasText: alpha }))
    .toBeVisible();
  await expect(page.getByTestId('memory-source-option').filter({ hasText: beta }))
    .toHaveCount(0);
  await expect(page.getByTestId('load-older')).toBeVisible();

  await page.getByTestId('load-older').click();
  const betaChoice = page.getByTestId('memory-source-option')
    .filter({ hasText: beta });
  await expect(betaChoice).toBeVisible();
  await expect(timeline.getByText(betaNote, { exact: true })).toBeVisible();
  await betaChoice.click();
  await expect(timeline.getByText(betaNote, { exact: true })).toBeVisible();
  await expect(timeline.getByText(newest, { exact: true })).toHaveCount(0);
  await expect(page.getByTestId('memory-source-count')).toContainText(
    /1 di \d+ note caricate/);

  await page.getByTestId('memory-source-all').click();
  await expect(timeline.getByText(newest, { exact: true })).toBeVisible();
  await expect(timeline.getByText(betaNote, { exact: true })).toBeVisible();

  // Selection is transient browser state: an actual IdP re-login returns
  // to all loaded sources and never stores a source in the URL.
  await betaChoice.click();
  await page.reload();
  await browserLogin(page, user2);
  await expect(timeline.getByText(newest, { exact: true })).toBeVisible();
  await expect(page.getByTestId('memory-source-count'))
    .toContainText(/10 di 10 note caricate/);
  await expect(page.getByTestId('memory-source-all')).toBeVisible();
});


test('real Keycloak timeline groups local calendar days across pagination and source filter (#183)', async ({ page }) => {
  test.setTimeout(150_000);
  if (!user2 || !password) throw new Error('Missing disposable Keycloak account');
  let bearer = '';
  page.on('request', req => {
    if (req.method() === 'GET' && req.url().endsWith('/api/v1/consents'))
      bearer = req.headers()['authorization'] ?? '';
  });
  await page.goto('/Tao/');
  await browserLogin(page, user2);
  await expect.poll(() => bearer, { timeout: 15_000 }).toMatch(/^Bearer .{20,}$/);

  const source = 'daily-183-' + Date.now();
  const api = 'http://127.0.0.1:8080/api/v1/';
  const consent = await page.request.post(api + 'consents', {
    headers: { Authorization: bearer },
    data: { source, purpose: 'memory.capture', policyVersion: 'privacy-v1',
      expiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), accepted: true }
  });
  expect(consent.status()).toBe(201);
  // Future instants are synthetic to keep this test independent of wall clock.
  // The current timeline sorts solely by actual occurredAt; HTTP writes and
  // auth guards are genuine and each source has an active first-party grant.
  const firstDay = '2030-05-20';
  const olderDay = '2030-05-19';
  const note = (n: number) => 'Raggruppamento 183 ' + source + ' #' + n;
  for (let n = 1; n <= 13; n++) {
    const time = n <= 11
      ? firstDay + 'T' + String(12 - n).padStart(2, '0') + ':30:00Z'
      : olderDay + 'T' + String(25 - n).padStart(2, '0') + ':30:00Z';
    const saved = await page.request.post(api + 'memories', {
      headers: { Authorization: bearer },
      data: { source, externalId: source + '-' + n, contentType: 'text/plain',
        content: note(n), occurredAt: time }
    });
    expect(saved.status()).toBe(200);
  }
  await page.getByTestId('sync-reload').click();
  const timeline = page.getByTestId('memory-timeline');
  await expect(timeline.getByText(note(1), { exact: true })).toBeVisible();
  const choice = page.getByTestId('memory-source-option').filter({ hasText: source });
  await choice.click();
  // RED: no day headers exist in the existing flat timeline.
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(1);
  const firstGroup = timeline.getByTestId('memory-day-group')
    .filter({ hasText: '20 maggio 2030' });
  await expect(firstGroup).toBeVisible();
  await expect(firstGroup.getByTestId('memory-day-item')).toHaveCount(10);
  await expect(page.getByTestId('load-older')).toBeVisible();
  await page.getByTestId('load-older').click();
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(2);
  await expect(firstGroup.getByTestId('memory-day-item')).toHaveCount(11);
  const previousGroup = timeline.getByTestId('memory-day-group')
    .filter({ hasText: '19 maggio 2030' });
  await expect(previousGroup.getByTestId('memory-day-item')).toHaveCount(2);
  await expect(previousGroup.getByText(note(13), { exact: true })).toBeVisible();
  await expect(firstGroup.getByText(note(1), { exact: true })).toBeVisible();
  await expect(timeline.getByTestId('memory-day-heading')).toHaveCount(2);
  await page.getByTestId('auth-logout').click();
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(0);
  await expect(timeline.getByText(note(1), { exact: true })).toHaveCount(0);
});


test('real Keycloak combines tag + source over loaded pages and local day groups (#184)', async ({ page }) => {
  test.setTimeout(150_000);
  if (!user2 || !password) throw new Error('Missing disposable Keycloak account');
  let bearer = '';
  page.on('request', req => {
    if (req.method() === 'GET' && req.url().endsWith('/api/v1/consents'))
      bearer = req.headers()['authorization'] ?? '';
  });
  await page.goto('/Tao/');
  await browserLogin(page, user2);
  await expect.poll(() => bearer, { timeout: 15_000 }).toMatch(/^Bearer .{20,}$/);
  const stamp = Date.now();
  const workSource = 'tag-work-' + stamp;
  const friendSource = 'tag-friend-' + stamp;
  const api = 'http://127.0.0.1:8080/api/v1/';
  for (const source of [workSource, friendSource]) {
    const grant = await page.request.post(api + 'consents', {
      headers: { Authorization: bearer },
      data: { source, purpose: 'memory.capture', policyVersion: 'privacy-v1',
        expiresAt: new Date(stamp + 3 * 86_400_000).toISOString(), accepted: true }
    });
    expect(grant.status()).toBe(201);
  }
  const note = (n: number) => (n <= 11 ? 'cliente progetto #184 ' : 'amico fidato #184 ') +
    stamp + '-' + n;
  for (let n = 1; n <= 13; n++) {
    const source = n <= 11 ? workSource : friendSource;
    const day = n <= 11 ? '2033-06-21T' : '2033-06-20T';
    const hour = String(n <= 11 ? 23 - n : 22 - n).padStart(2, '0');
    const saved = await page.request.post(api + 'memories', {
      headers: { Authorization: bearer },
      data: { source, externalId: 'tag-184-' + stamp + '-' + n,
        contentType: 'text/plain', content: note(n), occurredAt: day + hour + ':30:00Z' }
    });
    expect(saved.status()).toBe(200);
  }
  await page.getByTestId('sync-reload').click();
  const timeline = page.getByTestId('memory-timeline');
  await expect(timeline.getByText(note(1), { exact: true })).toBeVisible();
  // RED: current UI has source filter and local-day headers but no tag picker.
  await expect(page.getByTestId('memory-tag-filter')).toBeVisible();
  await expect(page.getByTestId('memory-tag-option').filter({ hasText: 'lavoro' }))
    .toBeVisible();
  await expect(page.getByTestId('memory-tag-option').filter({ hasText: 'relazioni' }))
    .toHaveCount(0);
  await page.getByTestId('memory-source-option').filter({ hasText: workSource }).click();
  await page.getByTestId('memory-tag-option').filter({ hasText: 'lavoro' }).click();
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(1);
  await expect(timeline.getByTestId('memory-day-item')).toHaveCount(10);
  await expect(page.getByTestId('load-older')).toBeVisible();
  await page.getByTestId('load-older').click();
  await expect(page.getByTestId('memory-tag-option').filter({ hasText: 'relazioni' }))
    .toBeVisible();
  await expect(timeline.getByTestId('memory-day-item')).toHaveCount(11);
  // Both pickers remain independent: choose a tag that only matches a
  // DIFFERENT source, resulting in an honest empty state with no day headings.
  await page.getByTestId('memory-tag-option').filter({ hasText: 'relazioni' }).click();
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(0);
  await expect(page.getByTestId('memory-source-empty')).toContainText('filtri');
  await page.getByTestId('memory-source-option').filter({ hasText: friendSource }).click();
  await expect(timeline.getByText(note(12), { exact: true })).toBeVisible();
  await expect(timeline.getByText(note(13), { exact: true })).toBeVisible();
  await expect(timeline.getByText(note(1), { exact: true })).toHaveCount(0);
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(1);
  await expect(timeline.getByTestId('memory-day-item')).toHaveCount(2);
  await page.getByTestId('memory-tag-all').click();
  await page.getByTestId('memory-source-all').click();
  await expect(timeline.getByText(note(1), { exact: true })).toBeVisible();
  await expect(timeline.getByText(note(13), { exact: true })).toBeVisible();
  await page.getByTestId('auth-logout').click();
  await expect(page.getByTestId('memory-tag-filter')).toHaveCount(0);
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(0);
  await expect(timeline.getByText(note(12), { exact: true })).toHaveCount(0);
});


test('real Keycloak picks loaded calendar days with source/tag AND and explicit older pages (#185)', async ({ page }) => {
  test.setTimeout(150_000);
  // Distinct genuine third OIDC subject: prior scenarios legitimately
  // exhaust the second account's 120/minute request budget (HTTP 429).
  // Do not bypass server quotas or forge/seed JWTs.
  if (!user3 || !password) throw new Error('Missing ephemeral third Keycloak account');
  let bearer = '';
  page.on('request', req => {
    if (req.method() === 'GET' && req.url().endsWith('/api/v1/consents'))
      bearer = req.headers()['authorization'] ?? '';
  });
  await page.goto('/Tao/');
  await browserLogin(page, user3);
  await expect.poll(() => bearer, { timeout: 15_000 }).toMatch(/^Bearer .{20,}$/);

  const stamp = Date.now();
  const firstSource = 'dayfilter-work-' + stamp;
  const secondSource = 'dayfilter-friend-' + stamp;
  const api = 'http://127.0.0.1:8080/api/v1/';
  for (const source of [firstSource, secondSource]) {
    const granted = await page.request.post(api + 'consents', {
      headers: { Authorization: bearer },
      data: { source, purpose: 'memory.capture', policyVersion: 'privacy-v1',
        expiresAt: new Date(stamp + 3 * 86_400_000).toISOString(), accepted: true }
    });
    expect(granted.status()).toBe(201);
  }
  const memo = (n: number) =>
    (n <= 11 ? 'cliente progetto giorno filtro ' : 'amico famiglia giorno filtro ') + stamp + '-' + n;
  for (let n = 1; n <= 13; n++) {
    const early = n > 11;
    // Midday UTC avoids any calendar-boundary ambiguity in actual CI Chromium.
    const occurredAt = (early ? '2035-06-20T' : '2035-06-21T') +
      String(early ? 25 - n : 18 - n).padStart(2, '0') + ':30:00Z';
    const captured = await page.request.post(api + 'memories', {
      headers: { Authorization: bearer },
      data: { source: early ? secondSource : firstSource,
        externalId: 'dayfilter-' + stamp + '-' + n,
        contentType: 'text/plain', content: memo(n), occurredAt }
    });
    expect(captured.status()).toBe(200);
  }
  await page.getByTestId('sync-reload').click();
  const timeline = page.getByTestId('memory-timeline');
  await expect(timeline.getByText(memo(1), { exact: true })).toBeVisible();
  // RED: the timeline has source/tag filters + day headings, but NOT a day selector.
  await expect(page.getByTestId('memory-day-filter')).toBeVisible();
  const choice = (label: string) =>
    page.getByTestId('memory-day-option').filter({ hasText: label });
  await expect(choice('21 giugno 2035')).toBeVisible();
  await expect(choice('20 giugno 2035')).toHaveCount(0);
  await page.getByTestId('memory-source-option')
    .filter({ hasText: firstSource }).click();
  await page.getByTestId('memory-tag-option').filter({ hasText: 'lavoro' }).click();
  await choice('21 giugno 2035').click();
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(1);
  await expect(timeline.getByTestId('memory-day-item')).toHaveCount(10);
  await expect(page.getByTestId('load-older')).toBeVisible();

  await page.getByTestId('load-older').click();
  await expect(choice('20 giugno 2035')).toBeVisible();
  await expect(timeline.getByTestId('memory-day-item')).toHaveCount(11);
  await choice('20 giugno 2035').click();
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(0);
  await expect(page.getByTestId('memory-source-empty')).toContainText('filtri');
  await page.getByTestId('memory-source-option')
    .filter({ hasText: secondSource }).click();
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(0);
  await page.getByTestId('memory-tag-option').filter({ hasText: 'relazioni' }).click();
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(1);
  await expect(timeline.getByTestId('memory-day-item')).toHaveCount(2);
  await expect(timeline.getByText(memo(12), { exact: true })).toBeVisible();
  await expect(timeline.getByText(memo(13), { exact: true })).toBeVisible();
  await expect(timeline.getByText(memo(1), { exact: true })).toHaveCount(0);
  await page.getByTestId('memory-day-all').click();
  await page.getByTestId('memory-tag-all').click();
  await page.getByTestId('memory-source-all').click();
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(2);
  await expect(timeline.getByTestId('memory-day-item')).toHaveCount(13);
  // RED #187: local text is a fourth AND-only selector over loaded signed rows.
  const search = page.getByTestId('memory-text-filter');
  await expect(search).toBeVisible();
  await search.fill('FaMiGlIa   GiOrNo filtro');
  await expect(timeline.getByTestId('memory-day-item')).toHaveCount(2);
  await expect(timeline.getByText(memo(12), { exact: true })).toBeVisible();
  await expect(timeline.getByText(memo(1), { exact: true })).toHaveCount(0);
  await page.getByTestId('memory-tag-option').filter({ hasText: 'lavoro' }).click();
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(0);
  await page.getByTestId('memory-tag-all').click();
  await search.fill('');
  await expect(timeline.getByTestId('memory-day-item')).toHaveCount(13);
  await search.fill('famiglia');
  await page.getByTestId('auth-logout').click();
  await expect(search).toHaveCount(0);
  await expect(page.getByTestId('memory-day-filter')).toHaveCount(0);
  await expect(timeline.getByTestId('memory-day-group')).toHaveCount(0);
});

// The home chat has its own sign-in button and stays on the chat afterwards (browserLogin goes on to the notes view).
async function chatLogin(page: import('@playwright/test').Page, username: string) {
  await expect(page.getByTestId('chat-home')).toBeVisible({ timeout: 30_000 });
  const login = page.getByTestId('chat-login').filter({ visible: true });
  // After a reload the token (in memory only) is gone: the sign-in button comes back, and Keycloak may skip the form.
  if (await login.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false)) {
    await login.click();
    const usernameInput = page.locator('input[name="username"]');
    if (await usernameInput.waitFor({ state: 'visible', timeout: 6_000 }).then(() => true, () => false)) {
      await usernameInput.fill(username);
      await page.locator('input[name="password"]').fill(password);
      await page.locator('#kc-login').click();
    }
  }
  await expect(page.getByTestId('chat-login')).toHaveCount(0, { timeout: 45_000 });
  await expect(page.getByTestId('chat-input')).toBeVisible({ timeout: 15_000 });
}

test('real API: the chat is kept with its own consent, resumes after a reload, and revoking erases it (#281)', async ({ page }) => {
  test.setTimeout(180_000);
  if (!user3 || !password) throw new Error('Missing ephemeral OIDC test accounts');
  // Undo, for this spec only, the shared decision to decline the offer.
  await page.addInitScript(() => window.localStorage.removeItem('tao.conversations.invite'));
  await page.goto('/Tao/');
  await chatLogin(page, user3);

  // The offer is made once; accepting it grants the dedicated consent.
  await expect(page.getByTestId('conversations-invite')).toBeVisible({ timeout: 20_000 });
  await page.getByTestId('conversations-invite-enable').click();
  await expect(page.getByText(italian['conversations.enabled'])).toBeVisible({ timeout: 15_000 });

  // A line of the user is stored by the real API (conversation created, line appended, both 201).
  const text = `Buonasera Tao, questa frase resta ${Date.now()}`;
  const stored = page.waitForResponse(response =>
    /\/api\/v1\/conversations\/[0-9a-f-]{36}\/messages$/.test(new URL(response.url()).pathname)
      && response.request().method() === 'POST', { timeout: 30_000 });
  await page.getByTestId('chat-input').fill(text);
  await page.getByTestId('chat-send').click();
  await expect(page.getByTestId('chat-user').filter({ hasText: text })).toBeVisible();
  expect((await stored).status()).toBe(201);

  // The history lists it by its title, which is the first line of the user.
  await page.getByTestId('chat-hint-history').click();
  await expect(page.getByTestId('history-title').filter({ hasText: text })).toBeVisible({ timeout: 15_000 });

  // After a reload (new session, same account) the chat picks the conversation up again and says so.
  await page.goto('/Tao/');
  await chatLogin(page, user3);
  // The title sits between invisible bidirectional isolates, so the sentence is found by its start and the title.
  await expect(page.getByText(italian['conversations.resumed'].split('{title}')[0]).filter({ hasText: text }))
    .toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('chat-user').filter({ hasText: text })).toBeVisible();
  await expect(page.getByTestId('conversations-invite')).toHaveCount(0);

  // Revoking the consent erases everything on the server: granting it again finds an empty history.
  await page.getByRole('button', { name: italian['nav.settings'] }).click();
  await expect(page.getByTestId('settings-conversations-card')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('settings-conversations-toggle').click();
  await page.getByTestId('settings-conversations-revoke-confirm').click();
  await expect(page.getByText(italian['settings.conversationsRevoked'])).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('settings-conversations-toggle').click();
  await expect(page.getByText(italian['settings.conversationsGranted'])).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('settings-open-history').click();
  await expect(page.getByTestId('history-empty')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('history-item')).toHaveCount(0);
});

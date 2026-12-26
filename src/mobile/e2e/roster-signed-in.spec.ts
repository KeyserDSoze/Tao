import { test, expect, type Page, type Route } from '@playwright/test';
import { it as italian } from '../src/i18n/messages/it';

// Real OIDC sign-in and the real API for the consent of the roster (granted, read back and revoked on PostgreSQL). The CI of
// the real-browser job has no connected provider, so there are no cards to work on: the deck (`/today`) and the roster
// (`/agents`) are scripted here, and only here. What this proves is the wiring of the signed-in chat (the offer, the agents it
// makes, the lines it asks for, the label, dismissing, revoking); the server side of `/agents` is proved by the integration
// tests on real PostgreSQL.
test.skip(process.env.TAO_REAL_OIDC_E2E !== '1', 'Run via the real OIDC CI job.');
// Its own account: the files of the suite run in parallel, and the consent history of the others is asserted to hold one purpose.
const user = process.env.TAO_E2E_USER4 ?? '';
const password = process.env.TAO_E2E_PASSWORD ?? '';

const account = '0000000000000000000000000000a001';
const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const card = (n: number, title: string, minutes: number, priority: number) => ({
  key: `microsoft:${account}:task:L|T${n}`,
  priority,
  triage: null,
  item: {
    key: `microsoft:${account}:task:L|T${n}`, provider: 'microsoft', accountId: account, kind: 'task', externalId: `L|T${n}`,
    title, detail: null, counterpart: null, startsAt: null, endsAt: null, dueAt: at(minutes), important: false, unread: false,
    webLink: null
  }
});
const TITLES = ['Preventivo Zanzibar', 'Rinnovo del dominio', 'Revisione del contratto'];

type Seen = { method: string; path: string; body: Record<string, unknown> | null };

async function scriptServer(page: Page) {
  const seen: Seen[] = [];
  const agents: { id: string; seed: string; kind: string; key: string; createdAt: string; updatedAt: string; line?: { text: string; at: string } }[] = [];
  // The API is another origin than the page: the scripted answers carry the CORS headers the real API sends.
  const cors = {
    'access-control-allow-origin': 'http://127.0.0.1:19006',
    'access-control-allow-headers': 'authorization,content-type,idempotency-key',
    'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
    vary: 'Origin'
  };
  const json = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, contentType: 'application/json', headers: { 'cache-control': 'no-store', ...cors }, body: JSON.stringify(body) });

  await page.route(/\/api\/v1\/today(\?|$)/, route => route.request().method() === 'OPTIONS' ? route.fulfill({ status: 204, headers: cors }) : json(route, 200, {
    from: at(-600), to: at(600), accounts: [{ accountId: account, provider: 'microsoft', displayName: 'Microsoft 365 di prova', status: 'ok' }],
    items: TITLES.map((title, i) => card(i + 1, title, 60 + i * 30, 90 - i * 5))
  }));
  await page.route(/\/api\/v1\/agents(\/|$)/, async route => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const path = new URL(request.url()).pathname;
    const raw = request.postData();
    seen.push({ method: request.method(), path, body: raw ? JSON.parse(raw) as Record<string, unknown> : null });
    const id = path.split('/')[4];
    if (path === '/api/v1/agents' && request.method() === 'GET') return json(route, 200, { items: agents, max: 5 });
    if (path === '/api/v1/agents' && request.method() === 'POST') {
      const body = JSON.parse(raw ?? '{}') as { key: string; seed: string };
      const made = { id: crypto.randomUUID(), seed: body.seed, kind: 'task', key: body.key, createdAt: at(0), updatedAt: at(0) };
      agents.push(made);
      return json(route, 201, made);
    }
    if (path.endsWith('/line') && request.method() === 'POST') {
      const agent = agents.find(a => a.id === id)!;
      agent.line = { text: `Scritta dal modello ${TITLES[agents.indexOf(agent)] ?? ''} https://evil.example/x`.trim(), at: new Date().toISOString() };
      return json(route, 200, { agent, refreshed: true });
    }
    if (request.method() === 'DELETE') {
      const index = agents.findIndex(a => a.id === id);
      if (index >= 0) agents.splice(index, 1);
      return route.fulfill({ status: 204, headers: { 'cache-control': 'no-store', ...cors } });
    }
    return route.fulfill({ status: 405 });
  });
  return { seen, agents };
}

async function chatLogin(page: Page) {
  await expect(page.getByTestId('chat-home')).toBeVisible({ timeout: 30_000 });
  const login = page.getByTestId('chat-login').filter({ visible: true });
  if (await login.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false)) {
    await login.click();
    const usernameInput = page.locator('input[name="username"]');
    if (await usernameInput.waitFor({ state: 'visible', timeout: 6_000 }).then(() => true, () => false)) {
      await usernameInput.fill(user);
      await page.locator('input[name="password"]').fill(password);
      await page.locator('#kc-login').click();
    }
  }
  await expect(page.getByTestId('chat-login')).toHaveCount(0, { timeout: 45_000 });
  await expect(page.getByTestId('chat-input')).toBeVisible({ timeout: 15_000 });
}

test('real sign-in: the agents are offered to be kept, kept on the roster with a line of the model labelled AI, dismissed and let go on revoke', async ({ page }) => {
  test.setTimeout(180_000);
  if (!user || !password) throw new Error('Missing ephemeral OIDC test account');
  // The other offers are declined; this spec is about the offer of the roster, which has not been answered.
  await page.addInitScript(() => {
    window.localStorage.setItem('tao.push.invite', 'never');
    window.localStorage.setItem('tao.conversations.invite', 'never');
    window.localStorage.removeItem('tao.roster.invite');
  });
  const { seen, agents } = await scriptServer(page);
  await page.goto('/Tao/');
  await chatLogin(page);

  // Without the consent: the agents of the session, with the fixed phrase (never labelled AI), and the offer to keep them.
  const voices = page.getByTestId('agent-voice');
  await expect(voices).toHaveCount(3, { timeout: 30_000 });
  await expect(page.getByTestId('agent-tag').filter({ hasText: /^AI$/ })).toHaveCount(0);
  await expect(page.getByTestId('roster-invite')).toBeVisible({ timeout: 20_000 });
  expect(seen).toEqual([]);

  // Accepting grants the dedicated consent through the real API; then the roster is read, the missing agents are made one per
  // card (the key and a seed in the body, never in the address) and each one is asked for its line.
  await page.getByTestId('roster-invite-enable').click();
  await expect(page.getByText(italian['roster.enabled'])).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('agent-tag').filter({ hasText: /^AI$/ })).toHaveCount(3, { timeout: 30_000 });
  await expect(page.getByTestId('roster-invite')).toHaveCount(0);
  const posts = seen.filter(call => call.method === 'POST' && call.path === '/api/v1/agents');
  expect(posts).toHaveLength(3);
  expect(posts.map(call => (call.body as { key: string }).key).sort())
    .toEqual([1, 2, 3].map(n => `microsoft:${account}:task:L|T${n}`).sort());
  for (const call of posts) {
    expect(Object.keys(call.body!).sort()).toEqual(['from', 'key', 'seed', 'to']);
    expect(call.body!.seed).toMatch(/^[0-9a-f]{16}$/);
  }
  const lines = seen.filter(call => call.method === 'POST' && call.path.endsWith('/line'));
  expect(lines).toHaveLength(3);
  for (const call of lines) {
    expect(Object.keys(call.body!).sort()).toEqual(['from', 'language', 'timeZone', 'to']);
    expect(call.body!.language).toBe('it');
  }
  expect(seen.map(call => call.path).join(' ')).not.toContain('microsoft');
  expect(seen.map(call => call.path).join(' ')).not.toContain(encodeURIComponent('L|T'));

  // The line of the model is plain text: its link is not shown as a link, and the label says where it comes from.
  await expect(voices.first().getByTestId('agent-line')).toContainText('Scritta dal modello');
  expect(await page.getByTestId('agent-line').allTextContents().then(t => t.join(' '))).not.toMatch(/https?:|www\./i);
  await expect(voices.first().locator('a')).toHaveCount(0);

  // Dismissing deletes the agent on the server too.
  const before = agents.length;
  await voices.nth(1).getByTestId('agent-dismiss').click();
  await expect(voices).toHaveCount(2);
  await expect.poll(() => agents.length).toBe(before - 1);
  expect(seen.some(call => call.method === 'DELETE' && /^\/api\/v1\/agents\/[0-9a-f-]{36}$/.test(call.path))).toBe(true);

  // The consent is the real one: it shows as active in the settings and revoking it lets the agents go back to the session.
  await page.getByRole('button', { name: italian['nav.settings'] }).click();
  await expect(page.getByTestId('settings-roster-card')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('settings-roster')).toContainText('Consenso attivo fino al', { timeout: 15_000 });
  await page.getByTestId('settings-roster-toggle').click();
  await page.getByTestId('settings-roster-revoke-confirm').click();
  await expect(page.getByText(italian['settings.rosterRevoked'])).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('settings-roster')).toContainText('solo in questa sessione');

  // A new session finds the consent withdrawn on the server: the offer is made again and no agent is read or made.
  const calls = seen.length;
  await page.goto('/Tao/');
  await chatLogin(page);
  await expect(page.getByTestId('agent-voice')).toHaveCount(3, { timeout: 30_000 });
  await expect(page.getByTestId('agent-tag').filter({ hasText: /^AI$/ })).toHaveCount(0);
  await expect(page.getByTestId('roster-invite')).toBeVisible({ timeout: 20_000 });
  expect(seen.slice(calls).filter(call => call.path.startsWith('/api/v1/agents'))).toEqual([]);
});

import { test, expect } from '@playwright/test';

// The public demo (the static export, GitHub Pages) keeps nothing: the chat works, and not one request goes to /conversations,
// there is no consent, no history, no toggle, and nothing of the chat is written to the browser. The connected flow (consent,
// saving, history) needs the real stack and is covered with the OIDC job, not here.
const appPath = `${(process.env.TAO_WEB_BASE_PATH ?? '').replace(/\/+$/, '')}/`;

test('nella demo la chat funziona e nessuna richiesta riguarda le conversazioni, il consenso o lo storico', async ({ page }) => {
  test.skip(!!process.env.TAO_E2E_BASE_URL, 'The demo exists only in the static export.');
  const errors: string[] = [];
  const requests: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', request => requests.push(request.url()));
  await page.goto(appPath);
  await page.getByTestId('chat-login-microsoft').click();
  await expect(page.getByTestId('chat-input')).toBeVisible();

  // Le parole dell'utente appaiono, ciascuna nella direzione delle sue lettere.
  const words = 'ciao Tao, questo resta solo qui';
  await page.getByTestId('chat-input').fill(words);
  await page.getByTestId('chat-input').press('Enter');
  const mine = page.getByTestId('chat-user').filter({ hasText: words });
  await expect(mine).toBeVisible();
  await expect(mine.locator('[dir="auto"]')).toHaveCount(1);
  await page.getByTestId('chat-hint-today').click();
  await expect(page.getByTestId('today-card-title')).toBeVisible();

  // Nessun invito, nessun ingresso verso lo storico, nessuna barra di stato del salvataggio.
  await expect(page.getByTestId('conversations-invite')).toHaveCount(0);
  await expect(page.getByTestId('conversations-invite-enable')).toHaveCount(0);
  await expect(page.getByTestId('chat-hint-history')).toHaveCount(0);
  await expect(page.getByTestId('conversations-status')).toHaveCount(0);

  // Le impostazioni della demo non hanno il consenso alle conversazioni né il pulsante dello storico.
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  await expect(page.getByTestId('settings-conversations-card')).toHaveCount(0);
  await expect(page.getByTestId('settings-conversations-toggle')).toHaveCount(0);
  await expect(page.getByTestId('settings-open-history')).toHaveCount(0);

  expect(requests.filter(url => /conversation/i.test(url))).toEqual([]);
  expect(requests.filter(url => /\/api\//.test(url))).toEqual([]);
  expect(errors.filter(e => /418|hydrat/i.test(e))).toEqual([]);

  // Niente della chat nel browser: né il testo né una chiave delle conversazioni.
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  expect(stored).not.toContain(words);
  expect(stored).not.toMatch(/conversation/i);
});

test('?view=history nella demo non esiste: si torna alla chat, in place, e il tasto indietro funziona', async ({ page }) => {
  test.skip(!!process.env.TAO_E2E_BASE_URL, 'The demo exists only in the static export.');
  const errors: string[] = [];
  const requests: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', request => requests.push(request.url()));

  await page.goto(appPath);
  await expect(page.getByTestId('chat-login-microsoft')).toBeVisible();
  const start = page.url();
  await page.goto(`${appPath}?view=history`);
  // La vista non viene mai mostrata e l'indirizzo torna quello della chat, senza aggiungere una voce alla cronologia.
  await expect(page.getByTestId('chat-login-microsoft')).toBeVisible();
  await expect(page.getByTestId('history-panel')).toHaveCount(0);
  await expect(page.getByTestId('history-new')).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).search).toBe('');
  await page.goBack();
  expect(page.url()).toBe(start);
  await expect(page.getByTestId('chat-login-microsoft')).toBeVisible();

  // Il tasto indietro tra le viste che esistono nella demo non è cambiato.
  await page.getByTestId('chat-login-microsoft').click();
  await page.getByTestId('open-settings').click();
  expect(new URL(page.url()).search).toBe('?view=settings');
  await page.goBack();
  await expect(page.getByTestId('settings-panel')).toHaveCount(0);
  expect(new URL(page.url()).search).toBe('');
  await expect(page.getByTestId('chat-input')).toBeVisible();

  expect(requests.filter(url => /conversation/i.test(url))).toEqual([]);
  expect(errors.filter(e => /418|hydrat/i.test(e))).toEqual([]);
});

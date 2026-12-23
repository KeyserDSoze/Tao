import { test, expect } from '@playwright/test';

const appPath = `${(process.env.TAO_WEB_BASE_PATH ?? '').replace(/\/+$/, '')}/`;

test('le viste hanno un link diretto (?view=) e il tasto indietro riporta alla vista precedente, senza perdere la chat', async ({ page }) => {
  test.skip(!!process.env.TAO_E2E_BASE_URL, 'The demo exists only in the static export.');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(appPath);
  await page.getByTestId('chat-login-microsoft').click();
  await page.getByTestId('chat-hint-today').click();
  const title = page.getByTestId('today-card-title');
  await expect(title).toHaveText('Rinnovare il dominio aziendale');
  expect(new URL(page.url()).search).toBe('');

  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  expect(new URL(page.url()).search).toBe('?view=settings');

  await page.getByTestId('settings-open-memory').click();
  await expect(page.getByTestId('memo-input')).toBeVisible();
  expect(new URL(page.url()).search).toBe('?view=privacy');

  await page.goBack();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  expect(new URL(page.url()).search).toBe('?view=settings');

  await page.goBack();
  await expect(page.getByTestId('settings-panel')).toHaveCount(0);
  expect(new URL(page.url()).search).toBe('');
  // The chat stayed mounted: the same card is still on the deck and Tao did not greet again.
  await expect(title).toHaveText('Rinnovare il dominio aziendale');
  await expect(page.getByTestId('chat-tao').filter({ hasText: 'Accesso simulato' })).toHaveCount(1);

  await page.goForward();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  expect(errors.filter(e => /418|hydrat/i.test(e))).toEqual([]);
});

test('un link diretto ?view=settings o ?view=privacy apre la vista; un valore sconosciuto apre la chat', async ({ page }) => {
  test.skip(!!process.env.TAO_E2E_BASE_URL, 'The demo exists only in the static export.');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(`${appPath}?view=settings`);
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  await page.goto(`${appPath}?view=privacy`);
  await expect(page.getByTestId('memo-input')).toBeVisible();
  await page.goto(`${appPath}?view=qualcosa`);
  await expect(page.getByTestId('chat-login-microsoft')).toBeVisible();
  await expect(page.getByTestId('settings-panel')).toHaveCount(0);
  // Tornare alla chat dalla vista non mette altro nell'indirizzo.
  await page.goto(`${appPath}?view=settings`);
  await page.getByTestId('open-chat').click();
  await expect(page.getByTestId('chat-login-microsoft')).toBeVisible();
  expect(new URL(page.url()).search).toBe('');
  expect(errors.filter(e => /418|hydrat/i.test(e))).toEqual([]);
});

test('le altre pagine non cambiano: /privacy, /terms e il callback dei connettori hanno il loro indirizzo', async ({ page }) => {
  await page.goto(`${appPath}privacy`);
  await expect(page.locator('html')).toHaveAttribute('lang', /.+/);
  expect(new URL(page.url()).pathname).toBe(`${appPath}privacy`);
  await page.goto(`${appPath}terms`);
  expect(new URL(page.url()).pathname).toBe(`${appPath}terms`);
  await page.goto(`${appPath}connections/callback`);
  await expect(page.getByTestId('connector-callback')).toBeVisible();
});

import { test, expect } from './csp-guard';
import type { Page } from '@playwright/test';

const appPath = `${(process.env.TAO_WEB_BASE_PATH ?? '').replace(/\/+$/, '')}/`;
const TITLE = 'Rinnovare il dominio aziendale';

async function openDemoDeck(page: Page) {
  await page.goto(appPath);
  await page.getByTestId('chat-login-microsoft').click();
  await page.getByTestId('chat-hint-today').click();
  await expect(page.getByTestId('today-card-title')).toHaveText(TITLE);
}

test('brainstorming nella demo: carta → anteprima del costo → esito simulato, etichettato e senza link', async ({ page }) => {
  test.skip(!!process.env.TAO_E2E_BASE_URL, 'The demo exists only in the static export.');
  const errors: string[] = [];
  const requests: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', request => requests.push(request.url()));
  await openDemoDeck(page);

  const action = page.getByTestId('today-brainstorm');
  await expect(action).toBeVisible();
  await expect(action).toHaveAccessibleName(`Brainstorming con agenti AI sulla carta: ${TITLE}`);
  expect(new URL(page.url()).search).toBe('');
  await action.click();

  const room = page.getByTestId('room-panel');
  await expect(room).toBeVisible();
  await expect(page.getByTestId('room-about')).toContainText(TITLE);
  // Prima il costo, e la demo dice che è una simulazione: nessun consenso, nessuna chiamata.
  await expect(page.getByTestId('room-estimate')).toBeVisible();
  await expect(page.getByTestId('room-demo-note')).toContainText('Simulato, non AI');
  await expect(page.getByTestId('room-consent-ack')).toHaveCount(0);
  await expect(page.getByTestId('room-result')).toHaveCount(0);
  await expect(page.getByTestId('room-start')).toHaveText('Avvia la stanza');

  await page.getByTestId('room-start').click();
  const result = page.getByTestId('room-result');
  await expect(result).toBeVisible();
  await expect(page.getByTestId('room-ai-label')).toHaveText('Simulato, non AI');
  await expect(page.getByTestId('room-warning')).toContainText('non AI');
  const ideas = page.getByTestId('room-idea');
  expect(await ideas.count()).toBeGreaterThan(0);
  await expect(page.getByTestId('room-idea-label')).toHaveCount(await ideas.count());
  await expect(page.getByTestId('room-idea-label').first()).toHaveText('Simulato, non AI');
  await expect(ideas.first()).toContainText(TITLE);
  await expect(page.getByTestId('room-usage')).toHaveCount(0);

  // La traccia degli agenti si apre e si chiude, ed è solo testo.
  const toggle = page.getByTestId('room-trace-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('room-trace')).toContainText('Avvocato del diavolo');

  // Solo testo: niente link, niente azioni verso un provider dentro l'esito.
  await expect(result.locator('a, [href], [role="link"]')).toHaveCount(0);
  await expect(page.getByTestId('room-panel').locator('a, [href], [role="link"]')).toHaveCount(0);
  const buttons = await result.getByRole('button').allInnerTexts();
  expect(buttons.every(text => /^[▸▾]/.test(text))).toBe(true);

  // Nessuna chiamata di rete per la stanza, e la carta non finisce mai nell'indirizzo.
  expect(requests.filter(url => /\/api\/|agents\/room/.test(url))).toEqual([]);
  expect(new URL(page.url()).search).toBe('');
  expect(errors.filter(e => /418|hydrat/i.test(e))).toEqual([]);

  // Si può rilanciare.
  await page.getByTestId('room-rerun').click();
  await expect(page.getByTestId('room-result')).toBeVisible();
});

test('il pulsante del brainstorming si usa da tastiera e Backspace/Canc non scartano la carta', async ({ page }) => {
  test.skip(!!process.env.TAO_E2E_BASE_URL, 'The demo exists only in the static export.');
  await openDemoDeck(page);
  const action = page.getByTestId('today-brainstorm');
  await action.focus();
  await expect(action).toBeFocused();
  await page.keyboard.press('Delete');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('today-card-title')).toHaveText(TITLE);
  await expect(page.getByTestId('today-summary')).toHaveText('Fatte 0 · Non fatte 0 · Rimandate 0 · Scartate 0');
  await expect(page.getByTestId('room-panel')).toHaveCount(0);

  await page.keyboard.press('Enter');
  const room = page.getByTestId('room-panel');
  await expect(room).toBeVisible();
  // Il fuoco passa alla stanza; da lì i tasti della carta non la toccano.
  await expect(room).toBeFocused();
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('today-card-title')).toHaveText(TITLE);
  await expect(page.getByTestId('today-summary')).toHaveText('Fatte 0 · Non fatte 0 · Rimandate 0 · Scartate 0');
});

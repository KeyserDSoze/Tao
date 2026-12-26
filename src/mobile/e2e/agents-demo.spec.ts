import { test, expect } from './csp-guard';

const appPath = `${(process.env.TAO_WEB_BASE_PATH ?? '').replace(/\/+$/, '')}/`;
const FIRST = 'Rinnovare il dominio aziendale';

test('nella demo gli agenti parlano: uno per carta, simulati, con volto, senza link; si congedano e aprono la stanza', async ({ page, baseURL }) => {
  test.skip(!!process.env.TAO_E2E_BASE_URL, 'The demo exists only in the static export.');
  const errors: string[] = [];
  const foreign: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin !== new URL(baseURL!).origin && url.protocol.startsWith('http')) foreign.push(request.url());
  });

  await page.goto(appPath);
  await expect(page.getByTestId('agent-voice')).toHaveCount(0);
  await expect(page.getByTestId('agent-rail')).toHaveCount(0);
  await page.getByTestId('chat-login-microsoft').click();

  // Un agente per ognuna delle carte più importanti ancora aperte, al massimo tre.
  const cards = page.getByTestId('agent-voice');
  await expect(cards).toHaveCount(3, { timeout: 25_000 });
  await expect(page.getByTestId('agent-rail')).toBeVisible();
  await expect(page.getByTestId('agent-rail-item')).toHaveCount(3);
  await expect(cards.first().getByTestId('agent-subject')).toHaveText(FIRST);

  // Ognuno ha un nome, un volto (immagine per la tecnologia assistiva), una riga sulla sua cosa e dice da dove viene.
  const names = new Set<string>();
  for (let i = 0; i < 3; i++) {
    const card = cards.nth(i);
    const name = (await card.getByTestId('agent-name').textContent())!.trim();
    expect(name).toMatch(/^[A-Z]{4,9}$/);
    names.add(name);
    await expect(card.getByTestId('agent-avatar')).toHaveAttribute('role', 'img');
    await expect(card.getByTestId('agent-tag')).toHaveText('SIMULATO');
    const subject = (await card.getByTestId('agent-subject').textContent())!;
    await expect(card.getByTestId('agent-line')).toContainText(subject);
    expect(await card.getByTestId('agent-line').textContent()).not.toMatch(/https?:|www\./i);
    await expect(card).toHaveAccessibleName(new RegExp(`^${name.charAt(0)}${name.slice(1).toLowerCase()}, agente per .+\\. Lavora su «.+»\\.$`));
  }
  expect(names.size).toBe(3);
  // Mai etichettati come AI: nella demo non c'è un modello, e lo dicono.
  await expect(page.getByTestId('agent-tag').filter({ hasText: /^AI$/ })).toHaveCount(0);
  await expect(page.getByText('Agenti simulati: nella demo non lavorano davvero e non salvano nulla.')).toBeVisible();

  // «Lavoraci» apre la stanza sulla carta di quell'agente (che ha il suo costo e la sua chiamata).
  await cards.first().getByTestId('agent-work').click();
  await expect(page.getByTestId('room-panel')).toBeVisible();
  await expect(page.getByTestId('room-about')).toContainText(FIRST);

  // «Congeda» toglie la scheda e il volto dalla fila, e nessun'altra carta prende il suo posto.
  await cards.nth(1).getByTestId('agent-dismiss').click();
  await expect(cards).toHaveCount(2);
  await expect(page.getByTestId('agent-rail-item')).toHaveCount(2);

  // Toccare un volto della fila porta alla sua scheda.
  await page.getByTestId('agent-rail-item').last().click();
  await expect(cards.last()).toBeInViewport();

  expect(errors).toEqual([]);
  expect(foreign, 'nothing leaves the origin').toEqual([]);
});

test('con il movimento ridotto gli agenti ci sono, già composti', async ({ page }) => {
  test.skip(!!process.env.TAO_E2E_BASE_URL, 'The demo exists only in the static export.');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(appPath);
  await page.getByTestId('chat-login-microsoft').click();
  await expect(page.getByTestId('agent-voice')).toHaveCount(3, { timeout: 25_000 });
  await expect(page.getByTestId('agent-avatar').first()).toBeVisible();
  await expect(page.getByTestId('agent-work').first()).toBeEnabled();
});

test('chi non è entrato non vede agenti, e la lingua non li cambia di faccia', async ({ page }) => {
  test.skip(!!process.env.TAO_E2E_BASE_URL, 'The demo exists only in the static export.');
  await page.goto(appPath);
  await expect(page.getByTestId('chat-home')).toBeVisible();
  await expect(page.getByTestId('agent-voice')).toHaveCount(0);
  await page.getByTestId('chat-login-microsoft').click();
  const cards = page.getByTestId('agent-voice');
  await expect(cards).toHaveCount(3, { timeout: 25_000 });
  // Il volto dipende solo dal seme: lo stesso agente è lo stesso in ogni sessione (il seme viene dalla chiave della carta).
  const faces = async () => cards.evaluateAll(nodes => nodes.map(node => {
    const avatar = node.querySelector('[data-testid="agent-avatar"]')!;
    return [...avatar.querySelectorAll('div')].map(block => {
      const style = getComputedStyle(block);
      return [style.backgroundColor, style.left, style.top, style.width, style.height].join('|');
    }).filter(line => !line.startsWith('rgba(0, 0, 0, 0)|0px|0px')).join(';');
  }));
  const first = await faces();
  expect(first.every(face => face.length > 50)).toBe(true);
  await page.reload();
  await page.getByTestId('chat-login-microsoft').click();
  await expect(cards).toHaveCount(3, { timeout: 25_000 });
  await page.waitForTimeout(1800);
  expect(await faces()).toEqual(first);
});

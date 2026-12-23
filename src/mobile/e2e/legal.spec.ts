import { expect, test } from '@playwright/test';

const base = (process.env.TAO_WEB_BASE_PATH ?? '').replace(/\/+$/, '');

test('the privacy policy and the terms are real pages with their own addresses', async ({ page, request }) => {
  for (const [path, title, heading] of [['privacy', 'Privacy policy', 'Informativa sulla privacy'],
    ['terms', 'Terms of service', 'Termini di servizio']] as const) {
    const html = await (await request.get(`${base}/${path}`)).text();
    expect(html).toContain(`<title>${title} \u00b7 Tao</title>`);
    await page.goto(`${base}/${path}`);
    expect(new URL(page.url()).hash).toBe('');
    // The browser of the specs speaks Italian: the page follows it.
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
    await expect(page.getByTestId('legal-section').first()).toBeVisible();
    await expect(page.getByTestId('legal-contact')).toContainText('github.com/KeyserDSoze/Tao/issues');
  }
});

test('the privacy policy follows the language and the Google statement stays in English', async ({ page }) => {
  await page.goto(`${base}/privacy`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Informativa sulla privacy');
  await expect(page.getByText("Tao's use and transfer of information received from Google APIs", { exact: false })).toBeVisible();
  await page.getByTestId('language-de').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Datenschutzerklärung');
  await expect(page.locator('html')).toHaveAttribute('lang', 'de-DE');
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  await page.getByTestId('language-ar').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('سياسة الخصوصية');
  await expect(page.getByText("Tao's use and transfer of information received from Google APIs", { exact: false })).toBeVisible();
  // Right-to-left languages turn the whole page around, and the document says which language it is in.
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ar-EG');
  await expect(page.getByTestId('legal-privacy')).toHaveAttribute('dir', 'rtl');
  await page.getByTestId('language-it').click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  await expect(page.locator('html')).toHaveAttribute('lang', 'it-IT');
});

for (const [code, tag, dir] of [['ar', 'ar-EG', 'rtl'], ['ur', 'ur-PK', 'rtl'], ['fa', 'fa-IR', 'rtl'], ['ja', 'ja-JP', 'ltr']] as const) {
  test(`opening /privacy directly in ${code} sets the document language and direction`, async ({ page }) => {
    await page.addInitScript(language => window.localStorage.setItem('tao.locale', language), code);
    await page.goto(`${base}/privacy`);
    await expect(page.locator('html')).toHaveAttribute('lang', tag);
    await expect(page.locator('html')).toHaveAttribute('dir', dir);
    await expect(page.getByTestId('legal-privacy')).toHaveAttribute('dir', dir);
  });
}

test('the home page links to both pages and the pages link back, without a hash', async ({ page }) => {
  await page.goto(`${base}/`);
  await page.getByTestId('footer-privacy').click();
  await expect(page).toHaveURL(new RegExp(`${base}/privacy$`));
  await page.getByTestId('legal-link-terms').click();
  await expect(page).toHaveURL(new RegExp(`${base}/terms$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Termini di servizio');
  // The navigator keeps the screens it came through: the one in front is the last.
  await page.getByTestId('legal-back').last().click();
  await expect(page).toHaveURL(new RegExp(`${base}/$`));
  await expect(page.getByTestId('footer-privacy').last()).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');
});

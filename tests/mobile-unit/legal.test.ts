import { describe, expect, it } from 'vitest';
import { LOCALES } from '../../src/mobile/src/i18n/locales';
import {
  contactLine, GOOGLE_LIMITED_USE, GOOGLE_SECTION_TITLE, legalFor, legalLocales, LEGAL_UPDATED
} from '../../src/mobile/src/legal';
import { PAGES, retargetPage, sitemapXml } from '../../src/mobile/scripts/seo.mjs';

const codes = LOCALES.map(l => l.code);

describe('the legal texts', () => {
  it('exist for every language of the app and for no other', () => {
    expect([...legalLocales].sort()).toEqual([...codes].sort());
  });

  it.each(codes)('%s has the same structure as English, with no empty text', code => {
    const en = legalFor('en');
    const doc = legalFor(code);
    expect(doc.privacy.sections).toHaveLength(en.privacy.sections.length);
    expect(doc.terms.sections).toHaveLength(en.terms.sections.length);
    const texts = [doc.privacy.title, doc.privacy.intro, doc.terms.title, doc.terms.intro, ...doc.ui,
      ...doc.privacy.sections.flat(), ...doc.terms.sections.flat()];
    expect(texts.every(t => typeof t === 'string' && t.trim().length > 1)).toBe(true);
    expect(texts.some(t => /\bTODO\b|lorem ipsum|\{\w+\}/.test(t))).toBe(false);
  });

  it.each(codes)('%s keeps the Google section where the statement is attached, with the policy name in English', code => {
    const section = legalFor(code).privacy.sections.find(([title]) => title === GOOGLE_SECTION_TITLE);
    expect(section).toBeDefined();
    expect(GOOGLE_LIMITED_USE).toContain('adheres to the Google API Services User Data Policy, including the Limited Use requirements');
  });

  it('say what Tao really does: read only, confirm before writing, no sale, consent for AI and notifications', () => {
    const privacy = legalFor('en').privacy.sections.map(s => s.join(' ')).join(' ');
    for (const claim of ['read-only', 'confirm', 'never sends messages', 'not sold', 'separate consent', 'opt-in', 'encrypted',
      '30 days', 'GDPR', 'export'])
      expect(privacy).toContain(claim);
  });

  it('carry a valid date', () => {
    expect(Number.isNaN(Date.parse(LEGAL_UPDATED))).toBe(false);
  });
});

describe('the contact line', () => {
  it('shows the configured address, or the issue tracker when there is none or it is not an address', () => {
    expect(contactLine('Contact', 'privacy@taoai.me')).toBe('Contact: privacy@taoai.me');
    expect(contactLine('Contatti', undefined)).toBe('Contatti: github.com/KeyserDSoze/Tao/issues');
    expect(contactLine('Contact', 'not an address')).toBe('Contact: github.com/KeyserDSoze/Tao/issues');
    expect(contactLine('Contact', '<script>@x.y')).toBe('Contact: github.com/KeyserDSoze/Tao/issues');
  });
});

describe('the pages for search engines', () => {
  const shell = '<html><head><title>Tao: your working day, sorted</title>' +
    '<meta name="description" content="Home text"/><link rel="canonical" href="https://taoai.me/"/>' +
    '<meta property="og:title" content="Home"/><meta property="og:url" content="https://taoai.me/"/>' +
    '<meta property="og:description" content="Home text"/><meta name="twitter:title" content="Home"/>' +
    '<meta name="twitter:description" content="Home text"/></head><body></body></html>';

  it('give each page its own title, description and address', () => {
    const out = retargetPage(shell, 'https://taoai.me', PAGES[0]);
    expect(out).toContain('<title>Privacy policy \u00b7 Tao</title>');
    expect(out).toContain('<link rel="canonical" href="https://taoai.me/privacy"/>');
    expect(out).toContain('<meta property="og:url" content="https://taoai.me/privacy"/>');
    expect(out).not.toContain('Home text');
    expect(out).not.toContain('https://taoai.me/"');
  });

  it('keep a private install free of absolute addresses', () => {
    const out = retargetPage(shell.replace(/<link rel="canonical"[^>]*>/, ''), null, PAGES[1]);
    expect(out).toContain('<title>Terms of service \u00b7 Tao</title>');
    expect(out).not.toContain('taoai.me/terms');
  });

  it('list both pages in the sitemap', () => {
    const xml = sitemapXml('https://taoai.me', new Date('2026-11-30T10:00:00Z'));
    expect(xml).toContain('<loc>https://taoai.me/privacy</loc>');
    expect(xml).toContain('<loc>https://taoai.me/terms</loc>');
    expect(xml).toContain('<loc>https://taoai.me/</loc>');
  });
});

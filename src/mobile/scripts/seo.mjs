// Search and AI-answer files for the exported web app (run after `expo export`; see "build:web").
// With TAO_SITE_URL (the public address, e.g. https://taoai.me) the site is open to crawlers and
// described for AI assistants; without it (a private on-prem install) everything is closed.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The public address without a trailing slash, or null when it is unset or not a plain https address. */
export function siteUrl(raw) {
  if (!raw || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' || url.search || url.hash || url.username) return null;
    return (url.origin + url.pathname).replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function robotsTxt(site) {
  if (!site) return 'User-agent: *\nDisallow: /\n';
  return `User-agent: *\nAllow: /\nDisallow: /connections/\n\nSitemap: ${site}/sitemap.xml\n`;
}

export function sitemapXml(site, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const urls = ['/', ...PAGES.map(p => p.path)];
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map(u => `  <url><loc>${site}${u}</loc><lastmod>${day}</lastmod></url>\n`).join('') + '</urlset>\n';
}

/** The pages that are not the home page: the static export writes one HTML file for each. */
export const PAGES = [
  { path: '/privacy', file: 'privacy.html', title: 'Privacy policy \u00b7 Tao',
    description: 'How Tao handles your data: what it reads, what it keeps, who it is shared with and your rights.' },
  { path: '/terms', file: 'terms.html', title: 'Terms of service \u00b7 Tao',
    description: 'The terms for using Tao, your working-day assistant.' }
];

const escapeAttribute = value => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function setTag(html, tag, key, keyValue, attribute, value) {
  const pattern = new RegExp(`<${tag}\\b[^>]*\\b${key}="${keyValue}"[^>]*>`);
  const replacement = `<${tag} ${key}="${keyValue}" ${attribute}="${escapeAttribute(value)}"/>`;
  return pattern.test(html) ? html.replace(pattern, () => replacement) : html;
}

/** The shared HTML shell carries the home page's title and address; a page of its own gets its own. */
export function retargetPage(html, site, page) {
  let out = html.replace(/<title>[^<]*<\/title>/, () => `<title>${escapeAttribute(page.title)}</title>`);
  out = setTag(out, 'meta', 'name', 'description', 'content', page.description);
  out = setTag(out, 'meta', 'property', 'og:title', 'content', page.title);
  out = setTag(out, 'meta', 'property', 'og:description', 'content', page.description);
  out = setTag(out, 'meta', 'name', 'twitter:title', 'content', page.title);
  out = setTag(out, 'meta', 'name', 'twitter:description', 'content', page.description);
  if (site) {
    out = setTag(out, 'link', 'rel', 'canonical', 'href', site + page.path);
    out = setTag(out, 'meta', 'property', 'og:url', 'content', site + page.path);
  }
  return out;
}

/** llms.txt (llmstxt.org): a short, factual description that AI assistants can quote. */
export function llmsTxt(site) {
  return `# Tao

> Tao is a personal assistant that sorts your working day. It reads your calendar, mail and tasks from Microsoft 365 and Google Workspace when you ask, turns them into cards you mark done, not done, later or dismissed, and can draft a plan for the day with AI only after you give a dedicated consent.

## What Tao does
- Daily deck: today's meetings, unread or important mail, open tasks and unread Teams chats become cards, one at a time.
- Chat first: you talk or type to Tao; the chat answers deterministically, and AI is used only for the optional day plan.
- Connections: Microsoft 365 (Outlook, Calendar, To Do, Teams) and Google Workspace (Gmail, Calendar, Tasks). More are planned: WhatsApp, Telegram, MCP servers and direct APIs.
- Languages: 21, including Italian, English, Spanish, French, German, Portuguese, Chinese, Japanese, Arabic and Hindi.

## Privacy and control
- Tao reads on demand and does not copy mailboxes or calendars. Writes (completing a task) happen only after you confirm that single action.
- Tao never sends messages on its own.
- Notes and credentials are encrypted at rest; you can export and erase your data.
- AI features need a separate consent and receive minimised data.

## Links
- [Open Tao](${site}/): the web app.
- [Privacy policy](${site}/privacy) and [Terms of service](${site}/terms): in 21 languages.
- [Source code and documentation](https://github.com/KeyserDSoze/Tao): architecture decisions, privacy design and roadmap.

## Italiano
Tao è un assistente personale che smista la tua giornata di lavoro: calendario, posta e attività di Microsoft 365 e Google Workspace diventano carte da segnare fatte, non fatte, dopo o scartate. Legge solo quando lo chiedi, scrive solo con la tua conferma e usa l'AI solo con un consenso dedicato.
`;
}

async function main() {
  const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  const site = siteUrl([process.env.TAO_SITE_URL, process.env.TAO_WEB_BASE_PATH].filter(Boolean).join(''));
  await mkdir(dist, { recursive: true });
  for (const page of PAGES) {
    const file = path.join(dist, page.file);
    let html;
    try { html = await readFile(file, 'utf8'); } catch { continue; }
    await writeFile(file, retargetPage(html, site, page));
  }
  await writeFile(path.join(dist, 'robots.txt'), robotsTxt(site));
  if (site) {
    await writeFile(path.join(dist, 'sitemap.xml'), sitemapXml(site));
    await writeFile(path.join(dist, 'llms.txt'), llmsTxt(site));
  }
  console.log(site ? `SEO files for ${site}` : 'SEO files: private install, closed to crawlers');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

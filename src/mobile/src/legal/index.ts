import ar from './ar.json';
import bn from './bn.json';
import de from './de.json';
import en from './en.json';
import es from './es.json';
import fa from './fa.json';
import fr from './fr.json';
import hi from './hi.json';
import id from './id.json';
import it from './it.json';
import ja from './ja.json';
import ko from './ko.json';
import nl from './nl.json';
import pl from './pl.json';
import pt from './pt.json';
import ru from './ru.json';
import th from './th.json';
import tr from './tr.json';
import ur from './ur.json';
import vi from './vi.json';
import zh from './zh.json';
import type { Locale } from '../i18n';

export type LegalDocument = { title: string; intro: string; sections: [string, string][] };
export type LegalContent = {
  privacy: LegalDocument;
  terms: LegalDocument;
  /** Last updated, back to Tao, privacy policy, terms of service, contact. */
  ui: [string, string, string, string, string];
};
export type LegalKind = 'privacy' | 'terms';

/** The date of the texts, shown on both pages. Change it when a text changes. */
export const LEGAL_UPDATED = '2026-11-30';

/** Google requires this statement, in English, in the privacy policy of an app that reads Google user data. */
export const GOOGLE_LIMITED_USE =
  "Tao's use and transfer of information received from Google APIs adheres to the Google API Services User Data Policy, including the Limited Use requirements.";

/** The section that holds the Google statement: its title is the policy's name and stays in English. */
export const GOOGLE_SECTION_TITLE = 'Google API Services User Data Policy';

export const SITE_REPOSITORY = 'github.com/KeyserDSoze/Tao';

const catalogs = { ar, bn, de, en, es, fa, fr, hi, id, it, ja, ko, nl, pl, pt, ru, th, tr, ur, vi, zh } as unknown as
  Record<Locale, LegalContent>;

export const legalLocales = Object.keys(catalogs) as Locale[];

export function legalFor(locale: Locale): LegalContent {
  return catalogs[locale] ?? catalogs.en;
}

/** Where to reach the operator: an e-mail address when configured, the issue tracker otherwise. */
export function contactLine(label: string, email: string | undefined): string {
  const address = email && /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(email.trim()) ? email.trim() : `${SITE_REPOSITORY}/issues`;
  return `${label}: ${address}`;
}

import { Link } from 'expo-router';
import { useEffect } from 'react';
import { Platform, ScrollView, StyleSheet, Text, useColorScheme, View } from 'react-native';
import { intlTag, useDocumentLanguage, useLocale } from '../i18n';
import {
  contactLine, GOOGLE_LIMITED_USE, GOOGLE_SECTION_TITLE, LEGAL_UPDATED, legalFor, type LegalKind
} from '../legal';
import { LanguagePicker } from './LanguagePicker';
import { display, themes, web } from './theme';

/** The privacy policy and the terms of service: real pages at /privacy and /terms, in the language of the app. */
export function LegalPage({ kind }: { kind: LegalKind }) {
  const locale = useLocale();
  // Opened on its own (/privacy, /terms) nothing else sets the document language and direction.
  const { lang, dir } = useDocumentLanguage();
  const device = useColorScheme();
  const p = themes[device === 'light' ? 'light' : 'dark'];
  const content = legalFor(locale);
  const doc = content[kind];
  const [updated, back, privacyName, termsName, contact] = content.ui;
  const email = process.env.EXPO_PUBLIC_TAO_CONTACT_EMAIL;
  useEffect(() => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') document.title = `${doc.title} \u00b7 Tao`;
  }, [doc.title]);

  return (
    <ScrollView testID={`legal-${kind}`} style={{ flex: 1, backgroundColor: p.bg }} contentContainerStyle={styles.page}
      {...({ dir, lang } as object)}>
      <View style={styles.column}>
        <Link href="/" testID="legal-back" style={[styles.link, { color: p.accent }]}>{`${dir === 'rtl' ? '\u203A' : '\u2039'} ${back}`}</Link>
        <Text accessibilityRole="header" aria-level={1} style={[styles.title, { color: p.text, fontFamily: display }]}>{doc.title}</Text>
        <Text style={[styles.meta, { color: p.subtle }]}>
          {`${updated}: ${new Date(LEGAL_UPDATED).toLocaleDateString(intlTag(), { dateStyle: 'long', timeZone: 'UTC' })}`}
        </Text>
        <Text style={[styles.body, { color: p.text }]}>{doc.intro}</Text>
        {doc.sections.map(([title, text], index) => (
          <View key={title} testID="legal-section" style={styles.section}>
            <Text accessibilityRole="header" aria-level={2} style={[styles.heading, { color: p.text }]}>{`${index + 1}. ${title}`}</Text>
            <Text style={[styles.body, { color: p.text }]}>{text}</Text>
            {title === GOOGLE_SECTION_TITLE && (
              <Text style={[styles.body, { color: p.text }]} {...({ lang: 'en', dir: 'ltr' } as object)}>{GOOGLE_LIMITED_USE}</Text>
            )}
          </View>
        ))}
        <Text testID="legal-contact" selectable style={[styles.body, { color: p.text, marginTop: 24 }]}>{contactLine(contact, email)}</Text>
        <View style={[styles.footer, { borderColor: p.border }]}>
          <Link href="/privacy" testID="legal-link-privacy" style={[styles.link, { color: kind === 'privacy' ? p.subtle : p.accent }]}>{privacyName}</Link>
          <Link href="/terms" testID="legal-link-terms" style={[styles.link, { color: kind === 'terms' ? p.subtle : p.accent }]}>{termsName}</Link>
        </View>
        <View style={[styles.picker, web({ opacity: 0.95 })]}><LanguagePicker theme={p} /></View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { paddingVertical: 32, paddingHorizontal: 20 },
  column: { width: '100%', maxWidth: 760, alignSelf: 'center' },
  link: { fontSize: 14, fontWeight: '700', paddingVertical: 6 },
  title: { fontSize: 34, fontWeight: '700', marginTop: 12 },
  meta: { fontSize: 13, marginTop: 6, marginBottom: 14 },
  section: { marginTop: 22 },
  heading: { fontSize: 18, fontWeight: '700', marginBottom: 6 },
  body: { fontSize: 15, lineHeight: 24, marginTop: 4 },
  footer: { flexDirection: 'row', flexWrap: 'wrap', gap: 20, borderTopWidth: 1, marginTop: 28, paddingTop: 14 },
  picker: { marginTop: 18 }
});

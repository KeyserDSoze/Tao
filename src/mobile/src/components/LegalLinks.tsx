import { Link } from 'expo-router';
import { StyleSheet, View } from 'react-native';
import { useLocale } from '../i18n';
import { legalFor } from '../legal';
import type { Theme } from './theme';

/** Plain links to the privacy policy and the terms, in the user's language; visible before signing in. */
export function LegalLinks({ theme: p }: { theme: Theme }) {
  const [, , privacy, terms] = legalFor(useLocale()).ui;
  return (
    <View testID="legal-links" style={styles.row}>
      <Link href="/privacy" testID="footer-privacy" style={[styles.link, { color: p.subtle }]}>{privacy}</Link>
      <Link href="/terms" testID="footer-terms" style={[styles.link, { color: p.subtle }]}>{terms}</Link>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 18, paddingVertical: 8, paddingHorizontal: 16 },
  link: { fontSize: 12 }
});

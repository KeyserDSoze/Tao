import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useT, type MessageKey } from '../i18n';
import type { AgentKind, AgentLineOrigin, AgentVoice } from '../services/agentVoices';
import { BrickAvatar } from './BrickAvatar';
import { display, mono, web, type Theme } from './theme';

const kindGlyph: Record<AgentKind, string> = { event: '◷', mail: '✉', task: '☐', chat: '◍' };
const tagKey: Record<AgentLineOrigin, MessageKey> = {
  simulated: 'agents.tag.simulated', reminder: 'agents.tag.reminder', ai: 'agents.tag.ai'
};

/**
 * One agent speaking in the chat: its face, its name, the one thing of the user's world it works on, and one line about it.
 * Two gestures only: "work on it" (opens the room on that card, which has its own cost and its own call) and "dismiss".
 * The line is plain text: it never becomes a link, a button or an action, and the tag says who wrote it (AI only when
 * the model did).
 */
export function AgentVoiceCard({ voice, p, still, assemble, note, onWork, onDismiss }: {
  voice: AgentVoice;
  p: Theme;
  still: boolean;
  /** The first time the agent appears its figure assembles itself. */
  assemble: boolean;
  /** A caption under the actions (the demo says that its agents are simulated). */
  note?: string;
  onWork: (voice: AgentVoice) => void;
  onDismiss: (voice: AgentVoice) => void;
}) {
  const t = useT();
  const role = t(('agents.role.' + voice.kind) as MessageKey);
  const label = t('agents.label', { name: voice.name, role, title: voice.subject.title });
  const ai = voice.origin === 'ai';
  return (
    <View testID="agent-voice" role="group" aria-label={label}
      style={[styles.card, { backgroundColor: p.surface, borderColor: ai ? p.line : p.border },
        web({ backdropFilter: 'blur(16px)', WebkitBackdropFilter: 'blur(16px)' })]}>
      <View style={styles.top}>
        <BrickAvatar seed={voice.seed} size={54} assemble={assemble} still={still} label={voice.name}
          testID="agent-avatar" />
        <View style={styles.who}>
          <View style={styles.nameRow}>
            <Text testID="agent-name" style={[styles.name, { color: p.text }]}>{voice.name.toUpperCase()}</Text>
            <Text style={[styles.role, { color: p.subtle }]}>{'· ' + role.toUpperCase()}</Text>
            <View testID="agent-tag" style={[styles.tag, { borderColor: ai ? p.accent : p.border }]}>
              <Text style={[styles.tagText, { color: ai ? p.accent : p.subtle }]}>{t(tagKey[voice.origin])}</Text>
            </View>
          </View>
          <View style={[styles.subject, { borderColor: p.border, backgroundColor: p.card2 }]}>
            <Text style={[styles.glyph, { color: p.accent }]}>{kindGlyph[voice.kind]}</Text>
            <Text testID="agent-subject" numberOfLines={1} style={[styles.subjectText, { color: p.text }]}>{voice.subject.title}</Text>
          </View>
        </View>
      </View>
      <Text testID="agent-line" style={[styles.line, { color: p.text }]}>{voice.line}</Text>
      <View style={styles.actions}>
        <Pressable testID="agent-work" accessibilityRole="button"
          accessibilityLabel={t('agents.workLabel', { name: voice.name, title: voice.subject.title })}
          onPress={() => onWork(voice)}
          style={state => [styles.work, { borderColor: p.accent, backgroundColor: (state as { hovered?: boolean }).hovered ? p.user : 'transparent' }]}>
          <Text style={[styles.workText, { color: p.accent }]}>{t('agents.work')}</Text>
        </Pressable>
        <Pressable testID="agent-dismiss" accessibilityRole="button"
          accessibilityLabel={t('agents.dismissLabel', { name: voice.name })} onPress={() => onDismiss(voice)} style={styles.dismiss}>
          <Text style={[styles.dismissText, { color: p.subtle }]}>{t('agents.dismiss')}</Text>
        </Pressable>
      </View>
      {note ? <Text testID="agent-note" style={[styles.note, { color: p.subtle }]}>{note}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 22, padding: 14, gap: 10 },
  top: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  who: { flex: 1, gap: 8, minWidth: 0 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  name: { fontFamily: mono, fontSize: 12, fontWeight: '700', letterSpacing: 1.6 },
  role: { fontFamily: mono, fontSize: 10, letterSpacing: 1.4 },
  tag: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 7, paddingVertical: 1, marginLeft: 'auto' },
  tagText: { fontFamily: mono, fontSize: 9, fontWeight: '700', letterSpacing: 1.2 },
  subject: { flexDirection: 'row', alignItems: 'center', gap: 7, borderWidth: 1, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5, alignSelf: 'flex-start', maxWidth: '100%' },
  glyph: { fontSize: 12 },
  subjectText: { fontFamily: display, fontSize: 12, fontWeight: '500', flexShrink: 1 },
  line: { fontFamily: display, fontSize: 16, lineHeight: 23, fontWeight: '300', letterSpacing: -0.1 },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  work: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 9 },
  workText: { fontFamily: display, fontSize: 13, fontWeight: '600', letterSpacing: 0.3 },
  dismiss: { paddingHorizontal: 12, paddingVertical: 9 },
  dismissText: { fontFamily: display, fontSize: 13, fontWeight: '500' },
  note: { fontFamily: mono, fontSize: 9, letterSpacing: 0.8, lineHeight: 14 }
});

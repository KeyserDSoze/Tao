import { Pressable, StyleSheet, View } from 'react-native';
import { useT } from '../i18n';
import type { AgentVoice } from '../services/agentVoices';
import { BrickAvatar } from './BrickAvatar';
import { web, type Theme } from './theme';

/**
 * The agents of the day in a row under the symbol of Tao: small faces, no words. Touching one takes the chat to what that
 * agent said. It exists only while there are agents, and the group says so to assistive technology.
 */
export function AgentRail({ voices, p, still, onPick }: {
  voices: readonly AgentVoice[];
  p: Theme;
  still: boolean;
  onPick: (voice: AgentVoice) => void;
}) {
  const t = useT();
  if (voices.length === 0) return null;
  return (
    <View testID="agent-rail" role="group" aria-label={t('agents.rail')}
      style={[styles.rail, { borderColor: p.border, backgroundColor: p.surface },
        web({ backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)' })]}>
      {voices.map(voice => (
        <Pressable key={voice.id} testID="agent-rail-item" accessibilityRole="button"
          accessibilityLabel={voice.name + ': ' + voice.subject.title} onPress={() => onPick(voice)} style={styles.item}>
          <BrickAvatar seed={voice.seed} size={26} still={still} glow={false} label={voice.name} />
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  rail: { flexDirection: 'row', alignItems: 'flex-end', gap: 6, borderWidth: 1, borderRadius: 999, paddingHorizontal: 12, paddingTop: 6, paddingBottom: 4, alignSelf: 'center' },
  item: { alignItems: 'center' }
});

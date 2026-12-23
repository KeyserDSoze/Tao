import { useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, Text, TextInput, View } from 'react-native';
import type { MemoryApi } from '../services/memoryApi';
import { ConversationHistory } from '../services/conversationHistory';
import { useConversationHistory } from '../services/useConversationHistory';
import { CONVERSATION_LIMITS, isolated } from '../services/conversations';
import { intlTag, useT } from '../i18n';
import { Button } from './Button';
import { web, type Theme } from './theme';

/**
 * The saved conversations: open one, start a new one, rename, delete one or all of them. Everything the person wrote is
 * shown as plain text in its own direction, never as a link; what is asked of the chat (open, new, deleted) is handed up,
 * and nothing about a conversation goes into the address. The list itself is `ConversationHistory`.
 */
export function HistoryPanel({ api, theme: p, currentId, onOpen, onNew, onDeleted, onDeletedAll, onOpenSettings }: {
  api: MemoryApi;
  theme: Theme;
  /** The saved conversation the chat is in, to mark it. */
  currentId: string | null;
  onOpen: (id: string) => void;
  onNew: () => void;
  onDeleted: (id: string) => void;
  onDeletedAll: () => void;
  onOpenSettings: () => void;
}) {
  const t = useT();
  const [flow, setFlow] = useState<ConversationHistory | null>(null);
  const state = useConversationHistory(flow);
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [confirming, setConfirming] = useState<string | 'all' | null>(null);

  useEffect(() => {
    const next = new ConversationHistory(api);
    setFlow(next);
    void next.load();
    return () => next.dispose();
  }, [api]);

  const ready = state.phase === 'ready';
  const busy = ready && state.busy;
  const cardStyle = [styles.card, { backgroundColor: p.surface, borderColor: p.border },
    web({ backdropFilter: 'blur(18px)', WebkitBackdropFilter: 'blur(18px)' })];
  // What a person wrote has the direction of its own letters, whatever the language of the interface.
  const own = Platform.OS === 'web' ? ({ dir: 'auto' } as object) : {};
  const when = (iso: string) => new Date(iso).toLocaleString(intlTag(), { dateStyle: 'medium', timeStyle: 'short' });

  async function rename() {
    if (!flow || !renaming) return;
    if (await flow.rename(renaming.id, renaming.title)) setRenaming(null);
  }

  async function remove(id: string) {
    if (!flow) return;
    setConfirming(null);
    if (await flow.remove(id)) onDeleted(id);
  }

  async function removeAll() {
    if (!flow) return;
    setConfirming(null);
    if (await flow.removeAll()) onDeletedAll();
  }

  return (
    <View testID="history-panel" style={styles.wrap}>
      <View style={styles.hero}>
        <Text style={[styles.kicker, { color: p.accent }]}>{t('history.kicker')}</Text>
        <Text accessibilityRole="header" aria-level={1} style={[styles.title, { color: p.text }]}>{t('history.title')}</Text>
        <Text style={[styles.hint, { color: p.subtle }]}>{t('history.intro', { days: String(CONVERSATION_LIMITS.retentionDays) })}</Text>
      </View>

      {state.phase === 'loading' && <Text testID="history-loading" style={[styles.hint, { color: p.subtle }]}>{t('common.loading')}</Text>}

      {state.phase === 'off' && (
        <View testID="history-off" style={cardStyle}>
          <Text style={[styles.body, { color: p.text }]}>{t('history.off')}</Text>
          <View style={styles.row}>
            <Button testID="history-open-settings" p={p} primary label={t('nav.settings')} onPress={onOpenSettings} />
          </View>
        </View>
      )}

      {state.phase === 'failed' && (
        <View testID="history-failed" accessibilityRole="alert" style={cardStyle}>
          <Text style={[styles.body, { color: p.text }]}>{state.message}</Text>
          <View style={styles.row}>
            <Button testID="history-retry" p={p} primary label={t('common.retry')} onPress={() => { void flow?.load(); }} />
          </View>
        </View>
      )}

      {state.phase === 'ready' && (
        <>
          <View style={styles.row}>
            <Button testID="history-new" p={p} primary label={t('history.new')} onPress={onNew} />
            {state.items.length > 0 && (
              <Button testID="history-delete-all" p={p} disabled={busy} label={t('history.deleteAll')}
                onPress={() => setConfirming(confirming === 'all' ? null : 'all')} />
            )}
          </View>

          {confirming === 'all' && (
            <View testID="history-delete-all-confirm-box" accessibilityRole="alert" style={cardStyle}>
              <Text style={[styles.body, { color: p.text }]}>{t('history.deleteAllConfirm')}</Text>
              <View style={styles.row}>
                <Button testID="history-delete-all-confirm" p={p} primary disabled={busy} label={t('history.deleteAllYes')}
                  onPress={() => { void removeAll(); }} />
                <Button testID="history-delete-all-cancel" p={p} label={t('common.cancel')} onPress={() => setConfirming(null)} />
              </View>
            </View>
          )}

          {!!state.notice && (
            <Text testID="history-notice" accessibilityRole="alert" accessibilityLiveRegion="polite"
              style={[styles.hint, { color: p.text }]}>
              {state.notice.kind === 'error' ? state.notice.message
                : state.notice.kind === 'renamed' ? t('history.renamed')
                : state.notice.kind === 'deleted' ? t('history.deleted') : t('history.allDeleted')}
            </Text>
          )}

          {state.items.length === 0 && <Text testID="history-empty" style={[styles.hint, { color: p.subtle }]}>{t('history.empty')}</Text>}

          {state.items.map(item => (
            <View key={item.id} testID="history-item" style={cardStyle}>
              {renaming?.id === item.id ? (
                <View>
                  <TextInput testID="history-rename-input" value={renaming.title} autoFocus {...own}
                    accessibilityLabel={t('history.titleField')} placeholder={t('history.titleField')} placeholderTextColor={p.subtle}
                    maxLength={CONVERSATION_LIMITS.title} editable={!busy}
                    onChangeText={title => setRenaming({ id: item.id, title })} onSubmitEditing={() => { void rename(); }}
                    onKeyPress={event => { if (event.nativeEvent.key === 'Escape') setRenaming(null); }}
                    style={[styles.input, { color: p.text, borderColor: p.border }, web({ outlineStyle: 'none' })]} />
                  <View style={styles.row}>
                    <Button testID="history-rename-save" p={p} primary disabled={busy} label={t('common.save')} onPress={() => { void rename(); }} />
                    <Button testID="history-rename-cancel" p={p} label={t('common.cancel')} onPress={() => setRenaming(null)} />
                  </View>
                </View>
              ) : (
                <>
                  <Text testID="history-title" {...own} style={[styles.name, { color: p.text }]}>{item.title}</Text>
                  <Text style={[styles.meta, { color: p.subtle }]}>
                    {t('history.lines', { count: item.messageCount })}{' · '}{when(item.updatedAt)}
                    {item.id === currentId ? ' · ' + t('history.current') : ''}
                  </Text>
                  {confirming === item.id ? (
                    <View accessibilityRole="alert">
                      <Text style={[styles.body, { color: p.text, marginTop: 10 }]}>{t('history.deleteConfirm', { title: isolated(item.title) })}</Text>
                      <View style={styles.row}>
                        <Button testID="history-delete-confirm" p={p} primary disabled={busy} label={t('history.deleteYes')}
                          onPress={() => { void remove(item.id); }} />
                        <Button testID="history-delete-cancel" p={p} label={t('common.cancel')} onPress={() => setConfirming(null)} />
                      </View>
                    </View>
                  ) : (
                    <View style={styles.row}>
                      <Button testID="history-open" p={p} primary label={t('history.open')} disabled={busy}
                        onPress={() => onOpen(item.id)} accessibilityLabel={t('history.openLabel', { title: isolated(item.title) })} />
                      <Button testID="history-rename" p={p} label={t('history.rename')} disabled={busy}
                        onPress={() => { setConfirming(null); setRenaming({ id: item.id, title: item.title }); }}
                        accessibilityLabel={t('history.renameLabel', { title: isolated(item.title) })} />
                      <Button testID="history-delete" p={p} label={t('history.delete')} disabled={busy}
                        onPress={() => { setRenaming(null); setConfirming(item.id); }}
                        accessibilityLabel={t('history.deleteLabel', { title: isolated(item.title) })} />
                    </View>
                  )}
                </>
              )}
            </View>
          ))}

          {state.next !== null && (
            <View style={styles.row}>
              <Button testID="history-more" p={p} disabled={busy} label={t('history.more')} onPress={() => { void flow?.loadMore(); }} />
            </View>
          )}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 14, paddingTop: 12, paddingBottom: 40, maxWidth: 720, width: '100%', alignSelf: 'center' },
  hero: { gap: 6, marginBottom: 4 },
  kicker: { fontSize: 11, fontWeight: '800', letterSpacing: 1.4 },
  title: { fontSize: 28, fontWeight: '700', letterSpacing: -0.4 },
  hint: { fontSize: 13, lineHeight: 19 },
  card: { borderWidth: 1, borderRadius: 22, padding: 18 },
  body: { fontSize: 14, lineHeight: 21 },
  name: { fontSize: 16, fontWeight: '700', lineHeight: 22 },
  meta: { fontSize: 12, marginTop: 4 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 },
  input: { fontSize: 16, minHeight: 44, borderWidth: 1, borderRadius: 14, paddingHorizontal: 12 }
});

import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { Platform, Pressable, StyleSheet, Text, View, type TextProps } from 'react-native';
import type { MemoryApi } from '../services/memoryApi';
import type { RoomEstimateDto } from '../services/room';
import type { RoomTarget } from '../services/conversation';
import { createDemoRoom } from '../services/demoRoom';
import { RoomFlow, apiRoomSource } from '../services/roomFlow';
import { roomRequest } from '../services/roomRequest';
import { agentName, buildRoomView, plain, type RoomCardRef, type RoomIdeaView, type RoomView } from '../services/roomView';
import { useRoomFlow } from '../services/useRoomFlow';
import { intlTag, useLocale, useT } from '../i18n';
import type { Palette } from './TodayPanel';

/**
 * "Brainstorming": AI agents deliberate on ONE card, on request. The screen only shows: ideas, who proposed and who
 * decided, which cards they rest on, why. Everything the model wrote is plain, untrusted text: no link, no button, no
 * action, nothing is sent or saved. In the public demo the same screen shows a hand-written outcome labeled as simulated.
 *
 * The state lives in memory (`RoomFlow`) and goes with this panel: leaving the chat, logging out or changing user
 * cancels the request in flight and drops the answer.
 */
export function RoomPanel({ api, target, alive, p }: {
  /** The signed API in cloud mode; null in the public demo (a local, simulated room). */
  api: MemoryApi | null;
  target: RoomTarget;
  /** True while the chat session that opened this room is the current one. */
  alive: () => boolean;
  p: Palette;
}) {
  const t = useT();
  const locale = useLocale();
  const source = useMemo(() => api ? apiRoomSource(api) : createDemoRoom(target.titles), [api, target]);
  const aliveRef = useRef(alive);
  aliveRef.current = alive;
  const [flow, setFlow] = useState<RoomFlow | null>(null);
  const rootRef = useRef<ComponentRef<typeof View>>(null);

  useEffect(() => {
    const created = new RoomFlow(source, roomRequest(target.key), () => aliveRef.current());
    setFlow(created);
    void created.load();
    return () => created.dispose();
  }, [source]);

  // Focus moves into the room when it opens, so the keyboard continues from here and not from the card.
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    (rootRef.current as unknown as HTMLElement | null)?.focus?.({ preventScroll: true });
  }, []);

  const state = useRoomFlow(flow);
  const simulated = source.simulated;
  const heading = { color: p.text };
  const muted = { color: p.subtle };
  const number = (value: number) => new Intl.NumberFormat(intlTag(locale)).format(value);
  const title = plain(target.title, 120);

  return (
    <View ref={rootRef} testID="room-panel" tabIndex={-1} role="region" aria-label={t('room.kicker')}
      style={[styles.card, { backgroundColor: p.surface, borderColor: p.border }]}>
      <Text style={[styles.kicker, muted]}>{simulated ? t('room.kickerDemo') : t('room.kicker')}</Text>
      <Generated testID="room-about" style={[styles.about, heading]}>{t('room.about', { title })}</Generated>

      {state.phase === 'loading' && (
        <Text testID="room-loading" accessibilityLiveRegion="polite" style={[styles.hint, muted]}>{t('room.loading')}</Text>
      )}

      {state.phase === 'failed' && (
        <>
          <Text accessibilityRole="alert" testID="room-error" style={[styles.hint, heading]}>{state.message}</Text>
          <Button testID="room-retry" label={t('room.retry')} p={p} onPress={() => { void flow?.load(); }} />
        </>
      )}

      {state.phase === 'consent' && (
        <ConsentStep state={state} p={p} onAccept={() => { void flow?.accept(); }} />
      )}

      {state.phase === 'ready' && (
        <>
          <Estimate estimate={state.estimate} simulated={simulated} p={p} number={number} />
          {!!state.message && <Text accessibilityRole="alert" testID="room-error" style={[styles.hint, heading]}>{state.message}</Text>}
          <Button testID="room-start" primary label={state.message ? t('room.retry') : t('room.start')} p={p}
            onPress={() => { void flow?.start(); }} />
        </>
      )}

      {state.phase === 'running' && (
        <>
          <Text testID="room-running" accessibilityLiveRegion="polite" style={[styles.hint, heading]}>{t('room.running')}</Text>
          <Button testID="room-cancel" label={t('room.cancel')} p={p} onPress={() => flow?.cancel()} />
        </>
      )}

      {state.phase === 'done' && (
        <>
          <Outcome view={buildRoomView(state.outcome, { titles: target.titles, simulated })} p={p} number={number} />
          <Button testID="room-rerun" label={t('room.rerun')} p={p} onPress={() => { void flow?.start(); }} />
        </>
      )}
    </View>
  );
}

/** Text the model wrote (or that quotes it): plain, and its direction follows its own script, not the app's. */
function Generated(props: TextProps) {
  return <Text {...props} {...({ dir: 'auto' } as object)} />;
}

function ConsentStep({ state, p, onAccept }: {
  state: { estimate: RoomEstimateDto; host: string; busy: boolean; message: string };
  p: Palette;
  onAccept: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [acknowledged, setAcknowledged] = useState(false);
  const heading = { color: p.text };
  const number = (value: number) => new Intl.NumberFormat(intlTag(locale)).format(value);
  return (
    <>
      <Estimate estimate={state.estimate} simulated={false} p={p} number={number} />
      <Text testID="room-disclosure" style={[styles.hint, heading]}>
        {t('room.disclosure', { model: plain(state.estimate.model, 120), host: plain(state.host, 120) })}
      </Text>
      <Pressable testID="room-consent-ack" accessibilityRole="checkbox" aria-checked={acknowledged}
        onPress={() => setAcknowledged(v => !v)} style={styles.checkRow}>
        <Text style={[styles.check, { borderColor: p.text, color: p.text }]}>{acknowledged ? '✓' : ' '}</Text>
        <Text style={[styles.hint, heading, { flex: 1, marginTop: 0 }]}>{t('room.ack')}</Text>
      </Pressable>
      <Button testID="room-consent-activate" label={t('room.activate')} p={p} disabled={!acknowledged || state.busy} onPress={onAccept} />
      {!!state.message && <Text accessibilityRole="alert" testID="room-error" style={[styles.hint, heading]}>{state.message}</Text>}
    </>
  );
}

/** What this room would cost, before anything runs. */
function Estimate({ estimate, simulated, p, number }: {
  estimate: RoomEstimateDto; simulated: boolean; p: Palette; number: (value: number) => string;
}) {
  const t = useT();
  const heading = { color: p.text };
  const names = estimate.agents.map(a => agentName(a.id, a.name)).filter((n): n is string => n !== null).join(', ');
  return (
    <View testID="room-estimate" style={[styles.block, { borderColor: p.border }]}>
      <Text style={[styles.blockTitle, heading]}>{t('room.estimateTitle')}</Text>
      <Generated style={[styles.hint, heading]}>{t('room.estimateAgents', { count: estimate.agents.length, names })}</Generated>
      <Text style={[styles.hint, heading]}>
        {t('room.estimateCalls', { calls: estimate.estimate.calls, tokens: number(estimate.estimate.tokens) })}
      </Text>
      <Text style={[styles.hint, heading]}>{t('room.estimateCards', { count: estimate.cardsSent })}</Text>
      {simulated ? (
        <Text testID="room-demo-note" style={[styles.hint, { color: p.subtle }]}>{t('room.demoNote')}</Text>
      ) : (
        <Text testID="room-fits" style={[styles.hint, heading]}>
          {t(estimate.fitsToday ? 'room.estimateFits' : 'room.estimateNoFit',
            { used: estimate.usage.calls, limit: estimate.usage.callsLimit })}
        </Text>
      )}
    </View>
  );
}

function Outcome({ view, p, number }: { view: RoomView; p: Palette; number: (value: number) => string }) {
  const t = useT();
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [traceOpen, setTraceOpen] = useState(false);
  const heading = { color: p.text };
  const muted = { color: p.subtle };
  const label = view.simulated ? t('room.simulated') : t('room.ai');
  const discards = view.discards.evidence + view.discards.sanitization + view.discards.schema;
  return (
    <View testID="room-result">
      <View style={styles.resultHeader}>
        <Text accessibilityRole="header" style={[styles.resultTitle, heading]}>{t('room.resultTitle')}</Text>
        <Badge testID="room-ai-label" label={label} p={p} />
      </View>
      <Text testID="room-warning" style={[styles.hint, heading]}>
        {view.simulated ? t('room.warningDemo') : t('room.warning', { model: view.model, count: view.cardsSent })}
      </Text>
      {view.stop && (
        <Generated accessibilityRole="alert" testID="room-stop" style={[styles.hint, heading]}>
          {t(view.stop.kind === 'budget' ? 'room.partialBudget' : view.stop.kind === 'error' ? 'room.partialError' : 'room.converged')}
          {view.stop.reason ? ' ' + view.stop.reason : ''}
        </Generated>
      )}

      {view.shown.length === 0 && <Text testID="room-no-ideas" style={[styles.hint, muted]}>{t('room.noIdeas')}</Text>}
      {view.shown.map(idea => <Idea key={idea.id} idea={idea} label={label} p={p} />)}

      {view.hidden.length > 0 && (
        <>
          <Toggle testID="room-hidden-toggle" label={t('room.hiddenTitle', { count: view.hidden.length })}
            open={hiddenOpen} onPress={() => setHiddenOpen(v => !v)} p={p} />
          {hiddenOpen && view.hidden.map(idea => <Idea key={idea.id} idea={idea} label={label} p={p} dropped />)}
        </>
      )}

      {discards > 0 && (
        <Text testID="room-discards" style={[styles.hint, muted]}>
          {t('room.discards', { evidence: view.discards.evidence, sanitization: view.discards.sanitization, schema: view.discards.schema })}
        </Text>
      )}

      {view.trace.length > 0 && (
        <>
          <Toggle testID="room-trace-toggle" label={t('room.traceTitle')} open={traceOpen} onPress={() => setTraceOpen(v => !v)} p={p} />
          {traceOpen && (
            <View testID="room-trace">
              {view.trace.map((entry, index) => (
                <View key={entry.agentId + ':' + entry.round + ':' + index} style={[styles.block, { borderColor: p.border }]}>
                  <Generated style={[styles.blockTitle, heading]}>
                    {t('room.traceAgent', { name: entry.name, role: entry.role, round: entry.round })}
                  </Generated>
                  {entry.messages.map((message, at) => (
                    <View key={at} style={styles.traceMessage}>
                      <Generated style={[styles.hint, heading, { marginTop: 0 }]}>
                        <Text style={styles.strong}>{message.kind}: </Text>{message.text}
                      </Generated>
                      {!!message.why && <Generated style={[styles.hint, muted]}>{t('room.ideaWhy', { text: message.why })}</Generated>}
                      {!!message.risk && <Generated style={[styles.hint, muted]}>{t('room.ideaRisk', { text: message.risk })}</Generated>}
                      {message.supported !== null && (
                        <Text style={[styles.hint, muted]}>{t(message.supported ? 'room.checkYes' : 'room.checkNo')}</Text>
                      )}
                      {message.cards.length > 0 && <Generated style={[styles.hint, muted]}>{t('room.ideaCards', { cards: titles(message.cards) })}</Generated>}
                    </View>
                  ))}
                </View>
              ))}
            </View>
          )}
        </>
      )}

      {view.usage && (
        <Text testID="room-usage" style={[styles.hint, muted]}>{t('room.usage', { calls: view.usage.calls, limit: view.usage.limit })}</Text>
      )}
      {view.cost && (
        <Text testID="room-cost" style={[styles.hint, muted]}>{t('room.cost', { calls: view.cost.calls, tokens: number(view.cost.tokens) })}</Text>
      )}
    </View>
  );
}

const titles = (cards: RoomCardRef[]) => cards.map(c => c.title).join(', ');

function Idea({ idea, label, p, dropped }: { idea: RoomIdeaView; label: string; p: Palette; dropped?: boolean }) {
  const t = useT();
  const heading = { color: p.text };
  const muted = { color: p.subtle };
  return (
    <View testID={dropped ? 'room-idea-dropped' : 'room-idea'} style={[styles.idea, { borderColor: p.accent }]}>
      <View style={styles.ideaHeader}>
        <Badge testID="room-idea-label" label={label} p={p} />
        {idea.rank !== null && <Text style={[styles.rank, muted]}>{'#' + idea.rank}</Text>}
      </View>
      <Generated testID="room-idea-text" style={[styles.ideaText, heading]}>{idea.text}</Generated>
      {!!idea.why && <Generated style={[styles.hint, heading]}>{t('room.ideaWhy', { text: idea.why })}</Generated>}
      {!!idea.risk && <Generated style={[styles.hint, heading]}>{t('room.ideaRisk', { text: idea.risk })}</Generated>}
      {idea.cards.length > 0 && <Generated style={[styles.hint, muted]}>{t('room.ideaCards', { cards: titles(idea.cards) })}</Generated>}
      {dropped && <Text style={[styles.hint, muted]}>{t(idea.verdict === 'merge' ? 'room.verdictMerge' : 'room.verdictDrop')}</Text>}
      {dropped && !!idea.reason && <Generated style={[styles.hint, muted]}>{idea.reason}</Generated>}
      {!!idea.decidedBy && <Generated style={[styles.hint, muted]}>{t('room.ideaBy', { who: idea.decidedBy })}</Generated>}
      {idea.verified === true && <Text style={[styles.hint, muted]}>{t('room.ideaVerified')}</Text>}
      {idea.undecided && <Text style={[styles.hint, muted]}>{t('room.ideaUndecided')}</Text>}
    </View>
  );
}

/** The label of what a text is: AI, or "simulated, not AI" in the demo. */
function Badge({ label, p, testID }: { label: string; p: Palette; testID: string }) {
  return (
    <View style={[styles.badge, { borderColor: p.accent }]}>
      <Text testID={testID} style={[styles.badgeText, { color: p.accent }]}>{label}</Text>
    </View>
  );
}

function Toggle({ label, open, onPress, p, testID }: { label: string; open: boolean; onPress: () => void; p: Palette; testID: string }) {
  return (
    <Pressable testID={testID} accessibilityRole="button" aria-expanded={open} onPress={onPress} style={styles.toggle}>
      <Text style={[styles.toggleText, { color: p.accent }]}>{(open ? '▾ ' : '▸ ') + label}</Text>
    </Pressable>
  );
}

function Button({ label, onPress, p, primary, disabled, testID }: {
  label: string; onPress: () => void; p: Palette; primary?: boolean; disabled?: boolean; testID: string;
}) {
  return (
    <Pressable testID={testID} accessibilityRole="button" disabled={disabled} onPress={onPress}
      style={[styles.button, { backgroundColor: primary ? p.accent : p.card2, opacity: disabled ? 0.5 : 1 }]}>
      <Text style={[styles.buttonText, { color: primary ? p.accentText : p.text }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 25, padding: 26, marginBottom: 20 },
  kicker: { fontSize: 11, fontWeight: '800', letterSpacing: 1.2 },
  about: { fontSize: 18, fontWeight: '700', lineHeight: 25, marginTop: 10 },
  hint: { fontSize: 13, lineHeight: 19, marginTop: 8 },
  block: { borderWidth: 1, borderRadius: 14, padding: 12, marginTop: 14 },
  blockTitle: { fontSize: 13, fontWeight: '800' },
  resultHeader: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 16, flexWrap: 'wrap' },
  resultTitle: { fontSize: 20, fontWeight: '700' },
  idea: { borderLeftWidth: 3, paddingLeft: 12, marginTop: 16 },
  ideaHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  ideaText: { fontSize: 16, lineHeight: 24, fontWeight: '600', marginTop: 6 },
  rank: { fontSize: 12, fontWeight: '700' },
  badge: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 9, paddingVertical: 2 },
  badgeText: { fontSize: 11, fontWeight: '800', letterSpacing: 0.6 },
  traceMessage: { marginTop: 8 },
  strong: { fontWeight: '800' },
  toggle: { minHeight: 44, justifyContent: 'center', marginTop: 8, alignSelf: 'flex-start' },
  toggleText: { fontSize: 14, fontWeight: '700' },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 14 },
  check: { width: 22, height: 22, borderWidth: 1.5, borderRadius: 6, textAlign: 'center', fontWeight: '800', lineHeight: 19 },
  button: { minHeight: 44, paddingHorizontal: 16, borderRadius: 12, alignItems: 'center', justifyContent: 'center',
    marginTop: 16, alignSelf: 'flex-start' },
  buttonText: { fontSize: 14, fontWeight: '700' }
});

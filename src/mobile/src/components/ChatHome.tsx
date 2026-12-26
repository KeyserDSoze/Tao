import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Animated, Easing, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
  type LayoutChangeEvent, type ScrollViewInstance, type StyleProp, type TextStyle, type ViewStyle
} from 'react-native';
import {
  CloudApiError, SPEECH_PURPOSE, SPEECH_SOURCE, type ConnectorProviderDto, type ConnectorProviderId,
  type MemoryApi
} from '../services/memoryApi';
import { answer, currentStep, startSetup, type DraftAccount, type SettingsDto, type SetupState } from '../services/setupFlow';
import { linkAccountOnLatest, saveSetupOnLatest } from '../services/settingsSync';
import {
  defaultIntegrations, greeting, hints, integrationLines, intentOf, matchChoice, matchChoices, noteText, openingLines,
  typingMs, welcomeLines, type ChatAction, type IntegrationEntryDto
} from '../services/chatScript';
import { bootSignedIn } from '../services/chatBoot';
import {
  ConversationStore, isTaoLine, isWidget, type ConversationSession, type Line, type RoomTarget
} from '../services/conversation';
import { useConversation } from '../services/useConversation';
import { ConversationSync, type SyncState } from '../services/conversationSync';
import { ConversationRecorder, lineFromStored } from '../services/conversationRecorder';
import { bootConversations, type ConversationPlan, type ConversationsBoot } from '../services/conversationBoot';
import {
  CONVERSATIONS_INVITE_KEY, conversationsInviteState, shouldOfferConversations, type ConversationsConsent
} from '../services/conversationInvite';
import { conversationNotices } from '../services/conversationStatus';
import { CONVERSATION_LIMITS, isolated } from '../services/conversations';
import { loadInviteAnswer, saveInviteAnswer, type InviteAnswer } from '../services/pushInvite';
import { connectInPopup, openConnectPopup } from '../services/connectFlow';
import { defaultRoutes, type AiRouter, type AiRoutesDto, type Listening } from '../services/aiRouter';
import { SpeechError, speechErrorMessage } from '../services/browserSpeech';
import type { TodaySource } from '../services/demoToday';
import { demoProviders } from '../services/demoToday';
import { localeInfo, useLocale, useT } from '../i18n';
import { TodayPanel } from './TodayPanel';
import { BriefingPanel } from './BriefingPanel';
import { RoomPanel } from './RoomPanel';
import { TaoAvatar, type AvatarState } from './TaoAvatar';
import { GoogleMark, MicrosoftMark } from './BrandMarks';
import { LanguagePicker } from './LanguagePicker';
import { Emerge, SmokeText } from './Emerge';
import { smokeMs, smokeUnits } from './effects';
import { display, mono, web, type Theme } from './theme';
import { AgentRail } from './AgentRail';
import { AgentVoiceCard } from './AgentVoiceCard';
import { withRosterLine, withSuggestion, type AgentVoice } from '../services/agentVoices';
import { ROSTER_LIMITS, type RosterLineDto } from '../services/agentRoster';
import { bootAgents, dismissRosterAgent, type AgentEvents } from '../services/rosterSession';
import {
  ROSTER_INVITE_KEY, rosterConsentOf, sharedConsents, shouldOfferRoster, type InviteState, type RosterConsent
} from '../services/rosterInvite';
import { deckWindow } from '../services/todayDeck';

export type ChatMode = 'demo' | 'checking' | 'signed-out' | 'signed-in' | 'invalid';
/**
 * What the history and the settings ask of the chat, one at a time (`n` grows with each): a new conversation, one chosen from
 * the history, the one that was deleted, every one deleted, the consent revoked (the chat empties) or given (the chat starts saving),
 * and the consent of the roster given (the agents are kept) or revoked (the server deleted them: back to the agents of the session).
 */
export type ChatCommand =
  | { n: number; kind: 'new' | 'deleted-all' | 'revoked' | 'granted' | 'roster-granted' | 'roster-revoked' }
  | { n: number; kind: 'open' | 'deleted'; id: string };

/** How long a conversation that is being left waits for its last lines to be saved. */
const FLUSH_MS = 2500;
/** Voice shared with the settings; the AI router decides which engine runs. */
export type VoiceControl = { router: AiRouter; on: boolean; setOn: (on: boolean) => void };

const useNativeDriver = Platform.OS !== 'web';
const providerLabel: Record<ConnectorProviderId, string> = { microsoft: 'Microsoft', google: 'Google' };

/**
 * The whole app is this chat: the Tao symbol talks (typewriter, and the voice when enabled),
 * asks to sign in first, then runs the scripted setup (no AI) and the day's deck.
 */
export function ChatHome({ theme: t, mode, invalidReason, api, demo, profileName, socialProviders, onLogin,
  onOpenMemory, onOpenSettings, setupRequest, voice, onRoutes, still, compact, command, onOpenHistory, onInviteOpen,
  onConversation, pushInvite, onRosterInviteMade }: {
  theme: Theme;
  mode: ChatMode;
  invalidReason?: string;
  api: MemoryApi | null;
  demo: TodaySource | null;
  profileName: string | null;
  socialProviders: ConnectorProviderId[];
  onLogin: (idp?: ConnectorProviderId) => void;
  onOpenMemory: (prefill?: string) => void;
  onOpenSettings: () => void;
  /** Incremented by the settings screen to re-run the setup from the chat. */
  setupRequest: number;
  voice: VoiceControl;
  onRoutes: (routes: AiRoutesDto) => void;
  /** Reduced motion: no typewriter and no animations. */
  still: boolean;
  compact: boolean;
  /** Asked by the history and the settings: see `ChatCommand`. */
  command: ChatCommand | null;
  onOpenHistory: () => void;
  /** The offer to keep the conversations is open: no other prompt is put on top of it. */
  onInviteOpen: (open: boolean) => void;
  /** The saved conversation this chat is in (never put in an address), or null. */
  onConversation: (id: string | null) => void;
  /** What the offer of notifications is doing: the offer to keep the agents waits for it (one invite at a time). */
  pushInvite: InviteState;
  /** The offer to keep the agents was made in this session: the offer of notifications is not made on top of it. */
  onRosterInviteMade: () => void;
}) {
  const tr = useT();
  const locale = useLocale();
  // The conversation is a store with its own session epoch: see services/conversation.ts.
  const store = useRef(new ConversationStore()).current;
  const { messages } = useConversation(store);
  const chat = useRef<ConversationSession>(store.session());
  const [settings, setSettings] = useState<SettingsDto | null>(null);
  const [providers, setProviders] = useState<ConnectorProviderDto[]>(demo ? demoProviders : []);
  const [assistant, setAssistant] = useState(false);
  const [setup, setSetup] = useState<SetupState | null>(null);
  const [picks, setPicks] = useState<string[]>([]);
  const [queue, setQueue] = useState<DraftAccount[] | null>(null);
  const [input, setInput] = useState('');
  const [focused, setFocused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [booting, setBooting] = useState(false);
  const [demoIn, setDemoIn] = useState(false);
  const [askSpeech, setAskSpeech] = useState<null | 'dictation' | 'voice'>(null);
  const [demoSpeech, setDemoSpeech] = useState(false);
  const [languageOpen, setLanguageOpen] = useState(false);
  const [typing, setTyping] = useState(false);
  const [speaking, setSpeaking] = useState(0);
  const [listening, setListening] = useState(false);
  const [preActions, setPreActions] = useState<Record<string, string>>({});
  // The saved conversations: the engine and the recorder live with one chat session, the rest is what the screen says about them.
  const [launch, setLaunch] = useState<{ n: number; plan: ConversationPlan }>({ n: 0, plan: 'latest' });
  const [syncState, setSyncState] = useState<SyncState | null>(null);
  const [consent, setConsent] = useState<ConversationsConsent>('pending');
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteAnswer, setInviteAnswer] = useState<InviteAnswer>(null);
  // The agents the user sent away in this session: they are not brought back by the deck.
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  // The roster of agents kept on the server (consent `assistant.roster`): what the opening found out, the lines the model has
  // written since the cards were shown, and the agents that have nothing to work on any more.
  const [rosterConsent, setRosterConsent] = useState<RosterConsent>('pending');
  const [rosterInviteOpen, setRosterInviteOpen] = useState(false);
  const [rosterAnswer, setRosterAnswer] = useState<InviteAnswer>(null);
  const [rosterLines, setRosterLines] = useState<Readonly<Record<string, RosterLineDto>>>({});
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const syncRef = useRef<ConversationSync | null>(null);
  const recorderRef = useRef<ConversationRecorder | null>(null);
  const inviteShown = useRef(false);
  const rosterInviteShown = useRef(false);
  /** The consents read by this opening, shared by the conversations and the roster (one request). */
  const consents = useRef<ReturnType<typeof sharedConsents> | null>(null);
  /** The deck of this session, kept to put the agents on it again when the consent changes. */
  const deckRef = useRef<{ deck: Parameters<NonNullable<AgentEvents['deck']>>[0]; now: Date } | null>(null);
  /** The agents whose line was already asked for in this session (once each) and the run that is current. */
  const tried = useRef(new Set<string>());
  const rosterRun = useRef(0);
  const introSaid = useRef(false);
  const rosterNoticeSaid = useRef(false);
  const dismissedRef = useRef<ReadonlySet<string>>(new Set());
  const handledCommand = useRef(0);
  const lastLocale = useRef(locale);
  const typingUntil = useRef(0);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const spokenUpTo = useRef(-1);
  const voiceWasOn = useRef(voice.on);
  const session = useRef<Listening | null>(null);
  const scroller = useRef<ScrollViewInstance>(null);
  const scrollTarget = useRef<'end' | number>('end');
  const widgetTops = useRef(new Map<number, number>());
  const submitRef = useRef<(text: string) => void>(() => { });

  // The agents still on the screen, each with the line that may have arrived for it since: the model's line for an agent of the
  // roster, or the suggestion the briefing wrote for its card. A card the person sent away, or whose agent is gone, is not shown.
  const hidden = (voice: AgentVoice) => dismissed.has(voice.id) || (voice.agentId !== undefined && gone.has(voice.agentId));
  const shownVoice = (voice: AgentVoice) => withRosterLine(withSuggestion(voice, preActions), rosterLines);
  const railVoices = messages.flatMap(m => isWidget(m) && m.widget === 'agent' && !hidden(m.voice) ? [shownVoice(m.voice)] : []);

  /**
   * Tao's lines are typed one after the other; the user's appear at once. `ephemeral`: said by the app at every opening or
   * about the saving itself (the greeting, the hints of the day, the offer to keep the conversations): shown, never saved.
   */
  function sayIn(target: ConversationSession, text: string, from: 'tao' | 'user', hero: boolean, ephemeral = false) {
    const now = Date.now();
    if (from === 'user') {
      if (target.line({ from, text, start: now, ms: 0, provenance: 'script' }) !== null) scrollTarget.current = 'end';
      return;
    }
    const start = Math.max(now, typingUntil.current);
    // The greeting condenses out of smoke on the web; every other line is typed.
    const smoke = hero && Platform.OS === 'web';
    const ms = still ? 0 : smoke ? smokeMs(smokeUnits(text).length) : typingMs(text);
    if (target.line({ from, text, start, ms, hero, provenance: 'script', ...(ephemeral ? { ephemeral: true } : {}) }) === null) return;
    scrollTarget.current = 'end';
    // The next line starts while the last letters of the greeting are still settling.
    typingUntil.current = start + (smoke ? Math.round(ms * 0.6) : ms + 140);
    setTyping(true);
    clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => setTyping(false), typingUntil.current - now);
  }

  function say(text: string, from: 'tao' | 'user' = 'tao', hero = false, ephemeral = false) {
    sayIn(chat.current, text, from, hero, ephemeral);
  }

  /**
   * What an asynchronous flow takes when it starts: a ticket of the current session and a `say` bound to it. After a
   * logout, a new user or a language change the ticket is dead and the late answer can neither speak nor update.
   */
  function begin() {
    const mine = chat.current;
    return {
      alive: mine.alive,
      say: (text: string, from: 'tao' | 'user' = 'tao', hero = false) => sayIn(mine, text, from, hero),
      /** A line about the app itself (the saving, an error of the opening): shown, not part of the conversation. */
      note: (text: string) => sayIn(mine, text, 'tao', false, true)
    };
  }

  function show(widget: 'today' | 'briefing') {
    const id = chat.current.widget({ from: 'tao', widget, provenance: widget === 'briefing' ? 'ai' : 'script' });
    if (id !== null) scrollTarget.current = id;
  }

  /** The room of agents opens as its own widget, under the deck, and the chat scrolls to it. */
  function showRoom(room: RoomTarget) {
    const id = chat.current.widget({ from: 'tao', widget: 'room', room, provenance: 'agent' });
    if (id !== null) scrollTarget.current = id;
  }

  /** The keys of the cards the user sent away in this session (the ids of their agents are `card:` and the key). */
  const dismissedKeys = () => new Set([...dismissedRef.current].map(id => id.replace(/^card:/, '')));

  /** Tao hands over to the agents at once (no typing): the wait is the one of the lines before it, not one more. Said once. */
  function announceAgents(mine: ConversationSession, voices: AgentVoice[]) {
    if (!introSaid.current) {
      introSaid.current = true;
      const start = Math.max(Date.now(), typingUntil.current);
      if (mine.line({ from: 'tao', text: tr('agents.intro'), start, ms: 0, provenance: 'script', ephemeral: true }) !== null)
        scrollTarget.current = 'end';
    }
    for (const voice of voices)
      mine.widget({ from: 'tao', widget: 'agent', voice, provenance: voice.origin === 'ai' ? 'ai' : 'script' });
  }

  /** What the agents tell the screen (services/rosterSession.ts): the cards, the lines that arrive, the ones that rest. */
  function agentEvents(mine: ConversationSession): AgentEvents {
    return {
      deck: (deck, at) => { deckRef.current = { deck, now: at }; },
      agents: voices => announceAgents(mine, voices),
      line: (agentId, line) => setRosterLines(lines => ({ ...lines, [agentId]: line })),
      drop: ids => setGone(set => new Set([...set, ...ids])),
      fallback: reason => {
        // The server cannot be reached: nothing to say, the agents of the session are shown. The consent revoked elsewhere is said once.
        if (reason !== 'consent') return;
        setRosterConsent('none');
        setRosterLines({});
        if (rosterNoticeSaid.current) return;
        rosterNoticeSaid.current = true;
        sayIn(mine, tr('roster.statusConsent'), 'tao', false, true);
      }
    };
  }

  /**
   * The agents, once the chat is ready (signed in and booted, or the demo entered). Only the deck is read and, with the consent
   * of the roster, the server's roster (it makes the agents, and asks for their lines one at a time): no model is called from
   * here. A deck that cannot be read means no agents, and nothing is deleted. The consents were read by the opening.
   */
  function loadVoices(mine: ConversationSession, source: TodaySource, simulated: boolean) {
    const now = new Date();
    const range = deckWindow(now);
    const run = ++rosterRun.current;
    const live = () => mine.alive() && run === rosterRun.current;
    void (async () => {
      let consent: RosterConsent = 'none';
      if (!simulated && api && consents.current) {
        consent = rosterConsentOf(await consents.current.listConsents().catch(() => null));
        if (!live()) return;
        setRosterConsent(consent);
      }
      await bootAgents({
        loadDeck: () => source.today(range.from, range.to), api: consent === 'given' ? api : null,
        mode: simulated ? 'demo' : consent === 'given' ? 'roster' : 'session', alive: live, events: agentEvents(mine),
        tried: tried.current, skip: dismissedKeys(), now
      });
    })().catch(() => undefined);
  }

  /** The agents of this session once more on the deck already read: the roster (the consent was just given) or the session's. */
  function reloadVoices(mine: ConversationSession, mode: 'roster' | 'session') {
    const kept = deckRef.current;
    if (!api || !kept) return;
    const run = ++rosterRun.current;
    void bootAgents({
      loadDeck: async () => kept.deck, api: mode === 'roster' ? api : null, mode, alive: () => mine.alive() && run === rosterRun.current,
      events: agentEvents(mine), tried: tried.current, skip: dismissedKeys(), now: kept.now
    }).catch(() => undefined);
  }

  /** "Work on it": the room of agents on the card of that agent (it has its own cost preview and its own call). */
  function work(voice: AgentVoice) {
    showRoom({ key: voice.subject.key, title: voice.subject.title, titles: voice.titles });
  }

  /**
   * "Dismiss": the card goes at once. An agent of the roster is also deleted on the server; if that fails the card comes back
   * and the person is told, so that nothing stays behind unseen.
   */
  function dismiss(voice: AgentVoice) {
    const next = new Set(dismissedRef.current).add(voice.id);
    dismissedRef.current = next;
    setDismissed(next);
    if (!api || voice.agentId === undefined) return;
    const { alive, note } = begin();
    void dismissRosterAgent(api, voice.agentId).then(result => {
      if (result === 'done' || !alive()) return;
      const back = new Set(dismissedRef.current);
      back.delete(voice.id);
      dismissedRef.current = back;
      setDismissed(back);
      note(tr('roster.dismissFailed', { name: voice.name }));
    });
  }

  function focusAgent(voice: AgentVoice) {
    const id = messages.find(m => isWidget(m) && m.widget === 'agent' && m.voice.id === voice.id)?.id;
    if (id === undefined) return;
    scrollTarget.current = id;
    follow();
  }

  useEffect(() => {
    // A new session. The cleanup below ended the previous one: its epoch is dead, so nothing it still has in
    // flight (an answer, a failure, a late line) can reach this chat.
    const mine = chat.current = store.session();
    setSetup(null);
    setQueue(null);
    setPicks([]);
    setInput('');
    setDemoIn(false);
    setAskSpeech(null);
    setSpeaking(0);
    setSyncState(null);
    setConsent('pending');
    setInviteOpen(false);
    inviteShown.current = false;
    setDismissed(new Set());
    dismissedRef.current = new Set();
    // The agents of the roster start again with the session: what a run in flight would still say is dropped (a new run number).
    rosterRun.current++;
    setRosterConsent('pending');
    setRosterInviteOpen(false);
    rosterInviteShown.current = false;
    setRosterLines({});
    setGone(new Set());
    deckRef.current = null;
    consents.current = null;
    tried.current = new Set();
    introSaid.current = false;
    rosterNoticeSaid.current = false;
    typingUntil.current = 0;
    widgetTops.current.clear();
    if (mode !== 'signed-in') onRoutes(defaultRoutes);
    if (mode === 'demo' || mode === 'signed-out') {
      const [hello, lead] = welcomeLines(mode);
      say(hello, 'tao', true);
      say(lead);
    } else if (mode === 'invalid') {
      say(tr('welcome.invalid'), 'tao', true);
      if (invalidReason) say(invalidReason);
    } else if (mode === 'signed-in' && api) {
      setBooting(true);
      // Only a signed-in chat has a conversation to keep, and only with the consent: the demo never gets here.
      const sync = new ConversationSync(api, { alive: mine.alive, onState: setSyncState });
      syncRef.current = sync;
      // The conversations and the roster read the same consents: one request, made by whoever asks first.
      const shared = sharedConsents(api);
      consents.current = shared;
      const first = store.getSnapshot().nextId;
      void bootSignedIn({
        api, profileName, now: new Date(), alive: mine.alive,
        // The conversation taken up again goes on screen before the greeting, and is read while the settings are.
        before: async () => {
          const result = await bootConversations({ api: shared, sync, alive: mine.alive, plan: launch.plan });
          if (mine.alive()) applyConversationsBoot(result, mine, sync, first, launch.plan);
        },
        apply: boot => {
          onRoutes(boot.routes);
          setSettings(boot.settings);
          setProviders(boot.providers);
          setAssistant(boot.assistant);
        },
        // What the app says at every opening is shown, never saved: it is said again the next time.
        say: (text, hero) => sayIn(mine, text, 'tao', hero ?? false, true),
        fail: text => sayIn(mine, text, 'tao', false, true)
      }).finally(() => {
        if (!mine.alive()) return;
        setBooting(false);
        loadVoices(mine, api, false);
      });
    }
    return () => {
      recorderRef.current?.stop();
      recorderRef.current = null;
      syncRef.current?.dispose();
      syncRef.current = null;
      store.reset();
      clearTimeout(typingTimer.current);
      session.current?.abort();
      session.current = null;
      voice.router.textToSpeech?.cancel();
    };
  }, [mode, api, launch]);

  // A language change starts the chat again in the new language, unless it holds a saved conversation: that one stays.
  useEffect(() => {
    if (lastLocale.current === locale) return;
    lastLocale.current = locale;
    if (syncRef.current?.persisted()) return;
    setLaunch(l => ({ n: l.n + 1, plan: l.plan === 'latest' ? 'latest' : 'fresh' }));
  }, [locale]);

  // Tao speaks each new line while the voice is on; turning it on reads the latest line.
  useEffect(() => {
    const tts = voice.router.textToSpeech;
    if (voice.on && !voiceWasOn.current) {
      const latest = [...messages].reverse().find(m => isTaoLine(m) && !m.restored);
      spokenUpTo.current = latest ? latest.id - 1 : store.getSnapshot().nextId - 1;
    }
    if (!voice.on && voiceWasOn.current) {
      tts?.cancel();
      setSpeaking(0);
    }
    voiceWasOn.current = voice.on;
    if (!voice.on || !tts) {
      spokenUpTo.current = Math.max(spokenUpTo.current, store.getSnapshot().nextId - 1);
      return;
    }
    for (const m of messages) {
      // What was read back from a saved conversation is not said again.
      if (!isTaoLine(m) || m.restored || m.id <= spokenUpTo.current) continue;
      spokenUpTo.current = m.id;
      tts.speak(m.text, {
        onStart: () => setSpeaking(n => n + 1),
        onEnd: () => setSpeaking(n => Math.max(0, n - 1))
      });
    }
  }, [messages, voice.on, voice.router]);

  useEffect(() => {
    if (setupRequest > 0) beginSetup();
  }, [setupRequest]);

  /** The consent is in force: the engine saves, and the recorder hands it what is said (from a line, or from now on). */
  function startSaving(sync: ConversationSync, from?: number) {
    recorderRef.current?.stop();
    sync.enable();
    recorderRef.current = new ConversationRecorder(store, sync, from === undefined ? {} : { from });
  }

  /** What the opening found out about the conversations: the old lines go on screen first, the greeting comes after. */
  function applyConversationsBoot(result: ConversationsBoot, mine: ConversationSession, sync: ConversationSync, from: number,
    plan: ConversationPlan) {
    if (result.kind === 'stopped') return;
    if (result.kind === 'unknown') { setConsent('unknown'); return; }
    // A consent that was revoked while the chat opened is said by the strip, and not offered again on the spot.
    if (result.kind === 'off') { setConsent(result.offer ? 'none' : 'unknown'); return; }
    setConsent('given');
    startSaving(sync, from);
    if (result.restored) {
      mine.restore(result.restored.lines.map(lineFromStored));
      scrollTarget.current = 'end';
      sayIn(mine, tr(result.restored.older ? 'conversations.resumedOlder' : 'conversations.resumed',
        { title: isolated(result.restored.conversation.title) }), 'tao', false, true);
    } else if (result.failed || result.lost) {
      const text = result.lost ? tr('error.conversation_not_found') : tr(plan === 'latest' ? 'conversations.loadFailed' : 'history.failed');
      sayIn(mine, text, 'tao', false, true);
    }
  }

  /**
   * Leaves this conversation for another one (or a new one): a chat session ends and the next one starts with the plan.
   * What is still waiting to be saved gets a few seconds to go through first; a conversation that is gone needs no wait.
   */
  async function switchConversation(plan: ConversationPlan, flush: boolean) {
    const old = syncRef.current;
    if (flush && old && old.state.status === 'on' && old.state.pending > 0) {
      setBooting(true);
      await Promise.race([old.settle(), new Promise<void>(resolve => { setTimeout(resolve, FLUSH_MS); })]);
    }
    setLaunch(l => ({ n: l.n + 1, plan }));
  }

  useEffect(() => {
    if (!command || command.n === handledCommand.current) return;
    handledCommand.current = command.n;
    if (mode !== 'signed-in' || !api) return;
    switch (command.kind) {
      case 'new': void switchConversation('fresh', true); break;
      case 'open': void switchConversation({ open: command.id }, true); break;
      case 'deleted':
        // Another conversation went: this one is not touched. This one went: the chat starts again.
        if (syncRef.current?.state.conversationId === command.id) void switchConversation('fresh', false);
        break;
      case 'deleted-all': void switchConversation('fresh', false); break;
      case 'revoked':
        // A deliberate no: the offer does not come back on the spot, nor in the next chats.
        answerInvite('never');
        void switchConversation('fresh', false);
        break;
      case 'granted':
        if (syncRef.current && syncRef.current.state.status !== 'on') startSaving(syncRef.current);
        setConsent('given');
        setInviteOpen(false);
        break;
      case 'roster-granted':
        // The settings gave the consent: the agents on the deck are kept from now on (the cards already on screen are replaced).
        setRosterConsent('given');
        setRosterInviteOpen(false);
        reloadVoices(chat.current, 'roster');
        break;
      case 'roster-revoked': {
        // The server deleted the agents with the consent. A deliberate no: the offer does not come back. The cards of the
        // agents that are gone leave the screen, and the agents of the session take their place.
        answerRosterInvite('never');
        setRosterConsent('none');
        setRosterInviteOpen(false);
        setRosterLines({});
        const ids = store.getSnapshot().messages.flatMap(m => isWidget(m) && m.widget === 'agent' && m.voice.agentId ? [m.voice.agentId] : []);
        setGone(set => new Set([...set, ...ids]));
        reloadVoices(chat.current, 'session');
        break;
      }
    }
  }, [command?.n]);

  useEffect(() => { onConversation(syncState?.conversationId ?? null); }, [syncState?.conversationId]);
  useEffect(() => { onInviteOpen(inviteOpen || rosterInviteOpen); }, [inviteOpen, rosterInviteOpen]);

  // The offer to keep the conversations: once, in the chat, when the greeting is done and nothing else is being asked.
  useEffect(() => {
    try {
      if (Platform.OS === 'web' && typeof window !== 'undefined')
        setInviteAnswer(loadInviteAnswer(window.localStorage, window.sessionStorage, CONVERSATIONS_INVITE_KEY));
    } catch { /* storage refused: the offer is made again next time */ }
  }, []);
  useEffect(() => {
    const busyWithSomethingElse = booting || busy || setup !== null || queue !== null || askSpeech !== null;
    if (!shouldOfferConversations({
      signedIn: mode === 'signed-in' && api !== null, consent, answer: inviteAnswer, shown: inviteShown.current, busy: busyWithSomethingElse
    })) return;
    inviteShown.current = true;
    setInviteOpen(true);
    say(tr('conversations.invite', { days: String(CONVERSATION_LIMITS.retentionDays) }), 'tao', false, true);
  }, [mode, api, consent, booting, busy, setup, queue, askSpeech, inviteAnswer]);

  function answerInvite(answer: 'later' | 'never') {
    setInviteAnswer(answer);
    try {
      if (Platform.OS === 'web' && typeof window !== 'undefined')
        saveInviteAnswer(window.localStorage, window.sessionStorage, answer, CONVERSATIONS_INVITE_KEY);
    } catch { /* storage refused */ }
  }

  async function acceptConversations() {
    if (!api) return;
    const { alive, say, note } = begin();
    setInviteOpen(false);
    say(tr('conversations.accept'), 'user');
    setBusy(true);
    try {
      await api.grantConversations();
    } catch (e) {
      if (alive()) {
        note(e instanceof CloudApiError ? e.message : tr('history.failed'));
        setInviteOpen(true);
      }
      return;
    } finally {
      if (alive()) setBusy(false);
    }
    if (!alive()) return;
    setConsent('given');
    // From now on: what was said before the consent stays in memory only.
    if (syncRef.current) startSaving(syncRef.current);
    note(tr('conversations.enabled'));
  }

  function answerLater(answer: 'later' | 'never') {
    const { say, note } = begin();
    setInviteOpen(false);
    say(answer === 'later' ? tr('update.later') : tr('update.never'), 'user');
    answerInvite(answer);
    note(tr(answer === 'later' ? 'conversations.later' : 'conversations.declined'));
  }

  // The offer to keep the agents: once, in the chat, under the agents of the session, and never in a session with another invite.
  useEffect(() => {
    try {
      if (Platform.OS === 'web' && typeof window !== 'undefined')
        setRosterAnswer(loadInviteAnswer(window.localStorage, window.sessionStorage, ROSTER_INVITE_KEY));
    } catch { /* storage refused: the offer is made again next time */ }
  }, []);
  useEffect(() => {
    const busyWithSomethingElse = booting || busy || setup !== null || queue !== null || askSpeech !== null || inviteOpen;
    if (!shouldOfferRoster({
      signedIn: mode === 'signed-in' && api !== null, consent: rosterConsent, answer: rosterAnswer, shown: rosterInviteShown.current,
      busy: busyWithSomethingElse, agents: railVoices.length,
      others: [
        conversationsInviteState({ signedIn: mode === 'signed-in' && api !== null, consent, answer: inviteAnswer, shown: inviteShown.current }),
        pushInvite
      ]
    })) return;
    rosterInviteShown.current = true;
    setRosterInviteOpen(true);
    onRosterInviteMade();
    say(tr('roster.invite', { days: String(ROSTER_LIMITS.lineDays) }), 'tao', false, true);
  }, [mode, api, rosterConsent, rosterAnswer, booting, busy, setup, queue, askSpeech, inviteOpen, consent, inviteAnswer, pushInvite,
    railVoices.length]);

  function answerRosterInvite(answer: 'later' | 'never') {
    setRosterAnswer(answer);
    try {
      if (Platform.OS === 'web' && typeof window !== 'undefined')
        saveInviteAnswer(window.localStorage, window.sessionStorage, answer, ROSTER_INVITE_KEY);
    } catch { /* storage refused */ }
  }

  async function acceptRoster() {
    if (!api) return;
    const { alive, say, note } = begin();
    setRosterInviteOpen(false);
    say(tr('roster.accept'), 'user');
    setBusy(true);
    try {
      await api.grantRoster();
    } catch (e) {
      if (alive()) {
        note(e instanceof CloudApiError ? e.message : tr('roster.saveFailed'));
        setRosterInviteOpen(true);
      }
      return;
    } finally {
      if (alive()) setBusy(false);
    }
    if (!alive()) return;
    setRosterConsent('given');
    note(tr('roster.enabled'));
    reloadVoices(chat.current, 'roster');
  }

  function answerRosterLater(answer: 'later' | 'never') {
    const { say, note } = begin();
    setRosterInviteOpen(false);
    say(answer === 'later' ? tr('update.later') : tr('update.never'), 'user');
    answerRosterInvite(answer);
    note(tr(answer === 'later' ? 'roster.later' : 'roster.declined'));
  }

  function beginSetup() {
    const state = startSetup(settings?.displayName ?? profileName);
    setSetup(state);
    setPicks([]);
    setQueue(null);
    say(currentStep(state).question);
  }

  function reply(value: string | string[], shown: string) {
    if (!setup) return;
    let next: SetupState;
    try { next = answer(setup, value); }
    catch { say(tr('chat.invalidChoice')); return; }
    say(shown, 'user');
    setPicks([]);
    if (next.step === 'done') {
      setSetup(null);
      void save(next.draft);
      return;
    }
    setSetup(next);
    say(currentStep(next).question);
  }

  async function save(draft: SettingsDto) {
    const { alive, say } = begin();
    if (!api) {
      setSettings({ ...draft, onboardingCompletedAt: new Date().toISOString() });
      say(tr('chat.demoSaved'));
      return;
    }
    setBusy(true);
    try {
      // On top of what the server holds now: a re-run keeps the links to the connected accounts.
      const saved = await saveSetupOnLatest(api, draft);
      if (!alive()) return;
      setSettings(saved);
      say(tr('chat.saved'));
      startConnectQueue(saved);
    } catch (e) {
      if (alive()) say(e instanceof CloudApiError ? e.message : tr('chat.saveFailed'));
    } finally {
      if (alive()) setBusy(false);
    }
  }

  function startConnectQueue(current: SettingsDto) {
    const pending = current.accounts.filter(a => !a.connectedAccountId);
    const usable = pending.filter(a => providers.some(pr => pr.id === a.provider && pr.configured));
    if (pending.length > 0 && usable.length === 0) {
      say(tr('chat.connectUnavailable'));
      return;
    }
    if (usable.length === 0) { say(tr('chat.allSet')); return; }
    setQueue(usable);
    say(tr('chat.connectAsk', { label: usable[0].label, provider: providerLabel[usable[0].provider] }));
  }

  async function connectFirst() {
    if (!api || !queue?.length || !settings || Platform.OS !== 'web') return;
    const { alive, say } = begin();
    const target = queue[0];
    const popup = openConnectPopup();
    if (!popup) { say(tr('chat.popupBlocked')); return; }
    say(tr('chat.connectNow'), 'user');
    setBusy(true);
    try {
      const account = await connectInPopup(api, target.provider, popup, new AbortController().signal);
      if (!alive()) return;
      if (!account) { say(tr('chat.connectCancelled')); return; }
      // The chat's copy of the settings can be older than the server's (the settings screen saves on its own):
      // only the link is applied, on top of the latest document, never the whole stale copy.
      const linked = await linkAccountOnLatest(api, target.id, target.provider, account.id);
      if (!alive()) return;
      if (linked) setSettings(linked);
      say(tr('chat.connected', { label: target.label, account: account.displayName }));
      nextInQueue();
    } catch (e) {
      if (alive()) say(e instanceof CloudApiError ? e.message : tr('chat.connectFailed'));
    } finally {
      if (alive()) setBusy(false);
    }
  }

  /** Finished setup with accounts still to connect: offer the connections; otherwise (re)start the setup. */
  async function setupOrConnect(source: MemoryApi) {
    const { alive } = begin();
    let current = settings;
    try {
      current = (await source.settings()).settings;
      if (alive()) setSettings(current);
    } catch { /* the copy we have is only used to choose what to ask */ }
    if (!alive()) return;
    if (current?.onboardingCompletedAt && current.accounts.some(a => !a.connectedAccountId)) startConnectQueue(current);
    else beginSetup();
  }

  function nextInQueue(skipped = false) {
    if (skipped) say(tr('chat.connectLater'), 'user');
    const rest = (queue ?? []).slice(1);
    setQueue(rest.length > 0 ? rest : null);
    if (rest.length === 0) say(tr('chat.connectDone'));
    else say(tr('chat.connectNext', { label: rest[0].label, provider: providerLabel[rest[0].provider] }));
  }

  function act(action: ChatAction, label?: string) {
    if (label) say(label, 'user');
    switch (action) {
      case 'today': say(tr('chat.todayIntro')); show('today'); break;
      case 'briefing':
        if (!api) { say(tr('chat.briefingDemo')); break; }
        show('briefing'); break;
      case 'setup':
        if (api) void setupOrConnect(api);
        else beginSetup();
        break;
      case 'note': onOpenMemory(''); break;
      case 'memory': onOpenMemory(); break;
      case 'settings': onOpenSettings(); break;
      case 'integrations': {
        const asked = begin();
        const sayAll = (entries: readonly IntegrationEntryDto[]) => integrationLines(entries).forEach(line => asked.say(line));
        // The server catalog when signed in; the built-in list otherwise (demo, offline, older server).
        if (api) void api.integrationCatalog().then(r => sayAll(r.entries), () => sayAll(defaultIntegrations));
        else sayAll(defaultIntegrations);
        break;
      }
      case 'unknown':
        say(tr('chat.unknown'));
        break;
    }
  }

  /** Typed or dictated text; inside the setup only the scripted answers count. */
  function submitText(raw: string) {
    const text = raw.trim();
    if (!text) return;
    setInput('');
    if (setup) {
      const step = currentStep(setup);
      if (step.input === 'text') { reply(text, text); return; }
      const single = step.input === 'choice' ? matchChoice(step.choices, text) : null;
      if (single) { reply(single, step.choices.find(c => c.id === single)!.label); return; }
      const many = step.input === 'multi' ? matchChoices(step.choices, text) : [];
      if (many.length > 0) {
        reply(many, step.choices.filter(c => many.includes(c.id)).map(c => c.label).join(', '));
        return;
      }
      say(text, 'user');
      say(tr('chat.pickAnswer'));
      return;
    }
    say(text, 'user');
    const intent = intentOf(text);
    if (intent === 'note') { onOpenMemory(noteText(text)); return; }
    act(intent);
  }
  submitRef.current = submitText;

  function demoLogin(idp?: ConnectorProviderId) {
    say(idp ? tr('login.continueWith', { provider: providerLabel[idp] }) : tr('login.signIn'), 'user');
    setDemoIn(true);
    say(tr('chat.demoSignedIn'));
    say(greeting(null, null, new Date()), 'tao', true);
    say(tr('chat.demoTry'));
    if (demo) loadVoices(chat.current, demo, true);
  }

  async function toggleVoice() {
    const tts = voice.router.textToSpeech;
    if (!tts) return;
    if (voice.on) { voice.setOn(false); return; }
    const { alive, say } = begin();
    const lang = localeInfo(locale).tag;
    const kind = await tts.availability(lang);
    if (!alive()) return;
    if (kind === 'none') { say(tr('voice.none')); return; }
    if (kind === 'local') { await tts.ready(false, lang); voice.setOn(true); return; }
    // Only an online voice: Tao's text would leave the device.
    if (mode === 'signed-out') { say(tr('voice.signInForOnline')); return; }
    const allowed = await speechAllowed();
    if (!alive()) return;
    if (allowed === 'yes') { await tts.ready(true, lang); voice.setOn(true); }
    else if (allowed === 'no') askForSpeech('voice');
  }

  async function toggleMic() {
    if (session.current) { session.current.stop(); return; }
    if (!voice.router.speechToText || busy) return;
    const { alive } = begin();
    const allowed = await speechAllowed();
    if (!alive()) return;
    if (allowed === 'yes') listen();
    else if (allowed === 'no') askForSpeech('dictation');
  }

  /** Checked every time: a consent revoked elsewhere stops the browser's speech services at once. */
  async function speechAllowed(): Promise<'yes' | 'no' | 'error'> {
    if (!api) return demoSpeech ? 'yes' : 'no';
    const { alive, say } = begin();
    setBusy(true);
    try {
      const grants = await api.listConsents();
      return grants.some(g => g.source === SPEECH_SOURCE && g.purpose === SPEECH_PURPOSE && g.active) ? 'yes' : 'no';
    } catch (e) {
      if (alive()) say(e instanceof CloudApiError ? e.message : tr('speech.checkFailed'));
      return 'error';
    } finally {
      if (alive()) setBusy(false);
    }
  }

  function askForSpeech(then: 'dictation' | 'voice') {
    setAskSpeech(then);
    say(tr('speech.notice'));
  }

  async function acceptSpeech() {
    const then = askSpeech;
    const { alive, say } = begin();
    setAskSpeech(null);
    say(tr('speech.accept'), 'user');
    if (api) {
      setBusy(true);
      try {
        await api.grantBrowserSpeech();
      } catch (e) {
        if (alive()) say(e instanceof CloudApiError ? e.message : tr('speech.saveFailed'));
        return;
      } finally {
        if (alive()) setBusy(false);
      }
      if (!alive()) return;
      say(tr('speech.active'));
    } else {
      setDemoSpeech(true);
      say(tr('speech.activeDemo'));
    }
    if (then === 'dictation') listen();
    if (then === 'voice' && await voice.router.textToSpeech?.ready(true, localeInfo(locale).tag) && alive()) voice.setOn(true);
  }

  function declineSpeech() {
    setAskSpeech(null);
    say(tr('speech.decline'), 'user');
    say(tr('speech.declined'));
  }

  function listen() {
    const stt = voice.router.speechToText;
    if (!stt || session.current) return;
    const { alive, say } = begin();
    // Tao stops talking, otherwise the microphone would hear it.
    voice.router.textToSpeech?.cancel();
    const current = stt.listen({ lang: localeInfo(locale).tag, onInterim: text => { if (alive()) setInput(text); } });
    session.current = current;
    setListening(true);
    current.result.then(text => {
      if (!alive()) return;
      setInput('');
      if (text) submitRef.current(text);
      else say(tr('speech.notUnderstood'));
    }, (e: unknown) => {
      if (!alive()) return;
      setInput('');
      const message = speechErrorMessage(e instanceof SpeechError ? e.code : '');
      if (message) say(message);
    }).finally(() => {
      if (session.current === current) session.current = null;
      if (alive()) setListening(false);
    });
  }

  function follow() {
    const target = scrollTarget.current;
    if (target === 'end') { scroller.current?.scrollToEnd({ animated: !still }); return; }
    const top = widgetTops.current.get(target);
    if (top !== undefined) scroller.current?.scrollTo({ y: Math.max(0, top - 12), animated: !still });
  }

  const step = setup ? currentStep(setup) : null;
  const welcome = mode === 'signed-out' || mode === 'checking' || mode === 'invalid' || (mode === 'demo' && !demoIn);
  const lastId = messages.length > 0 ? messages[messages.length - 1].id : -1;
  const pause = () => Math.max(0, typingUntil.current - Date.now());
  const hintList = mode === 'demo'
    ? [{ id: 'today' as const, label: tr('hint.todayDemo') }, { id: 'setup' as const, label: tr('hint.setup') },
      { id: 'memory' as const, label: tr('hint.memory') }]
    : mode === 'signed-in' ? hints(settings, assistant) : [];
  // The way to the history is offered only where there is something to open: signed in, with the consent given.
  const keeping = mode === 'signed-in' && !!api && (consent === 'given' || syncState?.status === 'on');
  const notices = conversationNotices(syncState);
  const tts = voice.router.textToSpeech;
  const avatarState: AvatarState = listening ? 'listening' : speaking > 0 || typing ? 'speaking'
    : busy || booting || mode === 'checking' ? 'thinking' : 'idle';
  const status = listening ? tr('status.listening') : speaking > 0 ? tr('status.speaking')
    : tts ? (voice.on ? tr('status.voiceOn') : tr('status.voiceOff')) : '';
  const loginProviders = (['microsoft', 'google'] as const)
    .filter(id => mode === 'demo' || socialProviders.includes(id));
  const avatar = (size: number) => (
    <TaoAvatar size={size} state={avatarState} theme={t} still={still} testID="tao-avatar"
      label={tts ? (voice.on ? tr('avatar.mute') : tr('avatar.listen')) : 'Tao'}
      pressed={tts ? voice.on : undefined} onPress={tts ? () => { void toggleVoice(); } : undefined} />
  );

  /**
   * The text of a line is content, of the user or of an old conversation, in any language: its direction is the one of its
   * own letters, not of the interface, and it is always plain text (nothing in it is a link or a command).
   */
  const ownDirection = Platform.OS === 'web' ? ({ dir: 'auto' } as object) : {};

  function lineView(m: Line, centered: boolean) {
    // Read back from a saved conversation: at once, without animation, and not announced as if Tao had just said it.
    if (m.restored) return m.from === 'user' ? (
      <View key={m.id} testID="chat-user" style={[styles.userRow]}>
        <View style={[styles.userBubble, { backgroundColor: t.user, borderColor: t.line }, web({ backgroundImage: t.userGradient })]}>
          <Text {...ownDirection} style={[styles.userText, { color: t.text }]}>{m.text}</Text>
        </View>
      </View>
    ) : (
      <View key={m.id} testID="chat-tao" style={styles.taoLine}>
        <Text {...ownDirection} style={[styles.line, { color: t.text, fontFamily: display }]}>{m.text}</Text>
      </View>
    );
    if (m.from === 'user') return (
      <Appear key={m.id} still={still} delay={0} style={styles.userRow}>
        <View testID="chat-user" style={[styles.userBubble, { backgroundColor: t.user, borderColor: t.line }, web({ backgroundImage: t.userGradient })]}>
          <Text {...ownDirection} style={[styles.userText, { color: t.text }]}>{m.text}</Text>
        </View>
      </Appear>
    );
    const size = m.hero ? (centered ? (compact ? styles.heroCompact : styles.hero) : styles.greeting)
      : centered ? styles.lead : styles.line;
    const textStyle = [size, {
      color: centered && !m.hero ? t.subtle : t.text, fontFamily: display, textAlign: centered ? 'center' as const : 'left' as const
    }];
    if (m.hero && Platform.OS === 'web') return (
      <View key={m.id} testID="chat-tao" accessibilityLiveRegion="polite"
        style={centered ? styles.centered : styles.taoLine}>
        <SmokeText text={m.text} delay={m.start - Date.now()} still={still} glow={t.glow} style={textStyle} />
      </View>
    );
    return (
      <Appear key={m.id} still={still} delay={m.start - Date.now()}>
        <View testID="chat-tao" accessibilityLiveRegion="polite" style={centered ? styles.centered : styles.taoLine}>
          <Typewriter text={m.text} start={m.start} ms={m.ms} style={textStyle} />
        </View>
      </Appear>
    );
  }

  if (welcome) return (
    <View testID="chat-home" style={styles.fill}>
      <ScrollView showsVerticalScrollIndicator={false}
        contentContainerStyle={[styles.welcome, { paddingHorizontal: compact ? 22 : 32 }]}>
        {avatar(compact ? 112 : 144)}
        <View style={styles.welcomeText}>
          {messages.map(m => isWidget(m) ? null : lineView(m, true))}
        </View>
        {(mode === 'signed-out' || mode === 'demo') && messages.length > 0 && (
          <View key={'login-' + lastId} style={styles.loginWrap}>
            <LoginButtons t={t} providers={[...loginProviders]} still={still} delay={pause()}
              onLogin={idp => mode === 'demo' ? demoLogin(idp) : onLogin(idp)} />
          </View>
        )}
        {messages.length > 0 && (
          <View style={styles.languageWrap}>
            <Pressable testID="language-open" accessibilityRole="button" aria-expanded={languageOpen}
              accessibilityLabel={tr('language.label')} onPress={() => setLanguageOpen(open => !open)}>
              <Text style={[styles.linkText, { color: t.subtle }]}>{'\u{1F310} ' + localeInfo(locale).name}</Text>
            </Pressable>
            {languageOpen && <LanguagePicker theme={t} onPick={() => setLanguageOpen(false)} />}
          </View>
        )}
      </ScrollView>
    </View>
  );

  return (
    <View testID="chat-home" style={styles.fill}>
      <View style={styles.stage}>
        {avatar(compact ? 46 : 58)}
        <Text testID="tao-status" numberOfLines={1} style={[styles.status, { color: t.subtle }]}>{status}</Text>
        <AgentRail voices={railVoices} p={t} still={still} onPick={focusAgent} />
      </View>
      <ScrollView ref={scroller} style={styles.fill} onContentSizeChange={follow}
        contentContainerStyle={[styles.column, { paddingHorizontal: compact ? 16 : 24 }]}>
        {messages.map(m => isWidget(m) && m.widget === 'agent' && hidden(m.voice) ? null : isWidget(m) ? (
          <Appear key={m.id} still={still} delay={pause() + (m.widget === 'agent' ? Math.max(0, railVoices.findIndex(v => v.id === m.voice.id)) * AGENT_TURN_MS : 0)}
            style={styles.widget} onLayout={e => {
            widgetTops.current.set(m.id, e.nativeEvent.layout.y);
            if (scrollTarget.current === m.id) follow();
          }}>
            {m.widget === 'today' && (api || demo) && (
              <TodayPanel api={api ?? demo!} providers={providers} p={t} demo={!api} suggestions={preActions}
                onBrainstorm={showRoom} />
            )}
            {m.widget === 'briefing' && api && <BriefingPanel api={api} p={t} onSuggestions={setPreActions} />}
            {m.widget === 'room' && (api || demo) && (
              <RoomPanel api={api} target={m.room} alive={chat.current.alive} p={t} />
            )}
            {m.widget === 'agent' && (
              <AgentVoiceCard voice={shownVoice(m.voice)} p={t} still={still} assemble
                note={!api && m.voice.id === railVoices[railVoices.length - 1]?.id ? tr('agents.simulatedNote') : undefined}
                onWork={work} onDismiss={dismiss} />
            )}
          </Appear>
        ) : lineView(m, false))}

        {step && step.input !== 'none' && (
          <Appear key={'step-' + lastId} still={still} delay={pause()}>
            <View testID="setup-step" style={styles.chips}>
              {step.choices.map(choice => {
                const selected = picks.includes(choice.id);
                return <Chip key={choice.id} testID={'setup-choice-' + choice.id} t={t} selected={selected}
                  label={(selected ? '✓ ' : '') + choice.label}
                  onPress={() => step.input === 'multi'
                    ? setPicks(list => selected ? list.filter(x => x !== choice.id) : [...list, choice.id])
                    : reply(choice.id, choice.label)} />;
              })}
              {step.input === 'multi' && (
                <Chip testID="setup-confirm" label={tr('chat.confirm')} t={t} primary disabled={picks.length === 0}
                  onPress={() => reply(picks, step.choices.filter(c => picks.includes(c.id)).map(c => c.label).join(', '))} />
              )}
            </View>
          </Appear>
        )}

        {askSpeech && !busy && (
          <Appear key={'speech-' + lastId} still={still} delay={pause()}>
            <View style={styles.chips}>
              <Chip testID="voice-consent-accept" label={tr('speech.accept')} t={t} primary
                onPress={() => { void acceptSpeech(); }} />
              <Chip testID="voice-consent-decline" label={tr('speech.decline')} t={t} onPress={declineSpeech} />
            </View>
          </Appear>
        )}

        {queue && queue.length > 0 && !busy && (
          <Appear key={'queue-' + lastId} still={still} delay={pause()}>
            <View style={styles.chips}>
              <Chip testID="connect-now" label={tr('chat.connectNow')} t={t} primary onPress={() => { void connectFirst(); }} />
              <Chip testID="connect-later" label={tr('chat.connectLater')} t={t} onPress={() => nextInQueue(true)} />
            </View>
          </Appear>
        )}

        {inviteOpen && !busy && (
          <Appear key={'invite-' + lastId} still={still} delay={pause()}>
            <View testID="conversations-invite" style={styles.chips}>
              <Chip testID="conversations-invite-enable" label={tr('conversations.accept')} t={t} primary
                onPress={() => { void acceptConversations(); }} />
              <Chip testID="conversations-invite-later" label={tr('update.later')} t={t} onPress={() => answerLater('later')} />
              <Chip testID="conversations-invite-never" label={tr('update.never')} t={t} onPress={() => answerLater('never')} />
            </View>
          </Appear>
        )}

        {rosterInviteOpen && !busy && (
          <Appear key={'roster-invite-' + lastId} still={still} delay={pause()}>
            <View testID="roster-invite" style={styles.chips}>
              <Chip testID="roster-invite-enable" label={tr('roster.accept')} t={t} primary
                onPress={() => { void acceptRoster(); }} />
              <Chip testID="roster-invite-later" label={tr('update.later')} t={t} onPress={() => answerRosterLater('later')} />
              <Chip testID="roster-invite-never" label={tr('update.never')} t={t} onPress={() => answerRosterLater('never')} />
            </View>
          </Appear>
        )}

        {!setup && !queue && !askSpeech && !inviteOpen && !rosterInviteOpen && (hintList.length > 0 || keeping) && (
          <Appear key={'hints-' + lastId} still={still} delay={pause()}>
            <View style={styles.chips}>
              {hintList.map(h => (
                <Chip key={h.id} t={t} label={h.label} primary={h.id === 'setup' && !settings?.onboardingCompletedAt}
                  testID={h.id === 'setup' && (mode === 'demo' || !settings?.onboardingCompletedAt) ? 'setup-start' : 'chat-hint-' + h.id}
                  onPress={() => act(h.id, h.label)} />
              ))}
              {keeping && <Chip testID="chat-hint-history" t={t} label={tr('history.title')} onPress={onOpenHistory} />}
            </View>
          </Appear>
        )}
      </ScrollView>

      {notices.length > 0 && (
        <View testID="conversations-status" accessibilityRole="alert" accessibilityLiveRegion="polite"
          style={[styles.statusStrip, { backgroundColor: t.card2, borderColor: t.border, marginHorizontal: compact ? 12 : 24 }]}>
          {notices.map(notice => (
            <View key={notice.key} style={styles.statusRow}>
              <Text style={[styles.statusText, { color: t.text }]}>{tr(notice.key)}</Text>
              <View style={styles.chips}>
                {notice.retry && <Chip testID="conversations-retry" label={tr('conversations.retry')} t={t}
                  onPress={() => syncRef.current?.retry()} />}
                {notice.history && <Chip testID="conversations-status-history" label={tr('history.title')} t={t} onPress={onOpenHistory} />}
              </View>
            </View>
          ))}
        </View>
      )}

      <View style={[styles.dock, { paddingHorizontal: compact ? 12 : 24 }]}>
        <View style={[styles.composer, { backgroundColor: t.surface, borderColor: focused || listening ? t.accent : t.border },
          web({ backdropFilter: 'blur(18px)', WebkitBackdropFilter: 'blur(18px)' })]}>
          {voice.router.speechToText && (
            <Pressable testID="chat-mic" accessibilityRole="button" aria-pressed={listening}
              accessibilityLabel={listening ? tr('composer.micStop') : tr('composer.micStart')} disabled={busy && !listening}
              onPress={() => { void toggleMic(); }}
              style={[styles.round, { backgroundColor: listening ? t.accent : t.card2 }]}>
              <MicGlyph color={listening ? t.accentText : t.text} />
            </Pressable>
          )}
          <TextInput testID="chat-input" value={input} onChangeText={setInput} onSubmitEditing={() => submitText(input)}
            onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} editable={!busy && !listening}
            placeholder={listening ? tr('composer.listening') : step?.input === 'text' ? step.placeholder
              : voice.router.speechToText ? tr('composer.voice') : tr('composer.text')}
            placeholderTextColor={t.subtle} style={[styles.input, { color: t.text }, web({ outlineStyle: 'none' })]} />
          <Pressable testID="chat-send" accessibilityRole="button" accessibilityLabel={tr('composer.send')} disabled={busy}
            onPress={() => submitText(input)} style={[styles.round, { backgroundColor: t.accent, opacity: busy ? 0.5 : 1 }]}>
            <Text style={[styles.sendGlyph, { color: t.accentText }]}>↑</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

/** Fades and lifts a message in when its turn comes. */
function Appear({ delay, still, style, onLayout, children }: {
  delay: number;
  still: boolean;
  style?: StyleProp<ViewStyle>;
  onLayout?: (event: LayoutChangeEvent) => void;
  children: ReactNode;
}) {
  const shown = useRef(new Animated.Value(still ? 1 : 0)).current;
  useEffect(() => {
    if (still) { shown.setValue(1); return; }
    const animation = Animated.timing(shown, {
      toValue: 1, duration: 360, delay: Math.max(0, delay), easing: Easing.out(Easing.cubic), useNativeDriver
    });
    animation.start();
    return () => animation.stop();
  }, []);
  return (
    <Animated.View onLayout={onLayout} style={[style, {
      opacity: shown, transform: [{ translateY: shown.interpolate({ inputRange: [0, 1], outputRange: [10, 0] }) }]
    }]}>
      {children}
    </Animated.View>
  );
}

function Typewriter({ text, start, ms, style }: { text: string; start: number; ms: number; style: StyleProp<TextStyle> }) {
  const [shown, setShown] = useState(() => ms <= 0 || Date.now() >= start + ms ? text.length : 0);
  useEffect(() => {
    if (shown >= text.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const progress = (Date.now() - start) / ms;
      const count = progress <= 0 ? 0 : Math.min(text.length, Math.ceil(progress * text.length));
      setShown(count);
      if (count < text.length) timer = setTimeout(tick, 30);
    };
    tick();
    return () => clearTimeout(timer);
  }, [text, start, ms]);
  // The rest of the line is already laid out but transparent: no reflow, full text for screen readers.
  return <Text style={style}>{text.slice(0, shown)}<Text style={styles.ghost}>{text.slice(shown)}</Text></Text>;
}

/** Each agent speaks after the one before it, so the face of each is seen assembling. */
const AGENT_TURN_MS = 750;

const hovered = (state: unknown) => (state as { hovered?: boolean }).hovered === true;

function LoginButtons({ t, providers, still, delay, onLogin }: {
  t: Theme;
  providers: ConnectorProviderId[];
  still: boolean;
  /** Milliseconds until Tao has finished speaking. */
  delay: number;
  onLogin: (idp?: ConnectorProviderId) => void;
}) {
  const tr = useT();
  const dark = t.mode === 'dark';
  const face = { backgroundColor: dark ? '#131314' : '#FFFFFF', borderColor: dark ? '#8E918F' : '#747775' };
  const ink = { color: dark ? '#E3E3E3' : '#1F1F1F' };
  // Each button dissolves in a beat after the previous one, then keeps pulsing.
  const step = 220;
  return (
    <View style={styles.login}>
      {providers.map((id, i) => (
        <Emerge key={id} theme={t} still={still} delay={delay + i * step} pulse={999}>
          <Pressable testID={'chat-login-' + id} accessibilityRole="button" onPress={() => onLogin(id)}
            style={state => [styles.brandButton, face, hovered(state) ? styles.lift : null]}>
            {id === 'microsoft' ? <MicrosoftMark /> : <GoogleMark />}
            <Text style={[styles.brandText, ink]}>{tr('login.continueWith', { provider: providerLabel[id] })}</Text>
          </Pressable>
        </Emerge>
      ))}
      {providers.length === 0 && (
        <Emerge theme={t} still={still} delay={delay} pulse={999}>
          <Pressable testID="chat-login" accessibilityRole="button" onPress={() => onLogin()}
            style={state => [styles.primary, { backgroundColor: t.accent }, hovered(state) ? styles.lift : null]}>
            <Text style={[styles.primaryText, { color: t.accentText }]}>{tr('login.signIn')}</Text>
          </Pressable>
        </Emerge>
      )}
    </View>
  );
}

function Chip({ label, onPress, t, primary, selected, disabled, testID }: {
  label: string; onPress: () => void; t: Theme; primary?: boolean; selected?: boolean; disabled?: boolean;
  testID?: string;
}) {
  return (
    <Pressable testID={testID} accessibilityRole="button" onPress={onPress} disabled={disabled} aria-pressed={selected}
      style={state => [styles.chip, {
        backgroundColor: primary ? t.user : selected ? t.card2 : t.surface,
        borderColor: primary || selected ? t.accent : t.border, opacity: disabled ? 0.45 : 1
      }, web({ backdropFilter: 'blur(14px)', WebkitBackdropFilter: 'blur(14px)' }),
      hovered(state) && !disabled ? styles.lift : null]}>
      <Text style={[styles.chipText, { color: primary ? t.accent : t.text }]}>{label}</Text>
    </Pressable>
  );
}

function MicGlyph({ color }: { color: string }) {
  return (
    <View style={styles.mic}>
      <View style={{ width: 8, height: 12, borderRadius: 4, borderWidth: 2, borderColor: color }} />
      <View style={{ width: 14, height: 7, marginTop: -4, borderWidth: 2, borderTopWidth: 0, borderColor: color,
        borderBottomLeftRadius: 7, borderBottomRightRadius: 7 }} />
      <View style={{ width: 2, height: 3, backgroundColor: color }} />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  welcome: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingTop: 12, paddingBottom: 56 },
  welcomeText: { alignItems: 'center', maxWidth: 560, gap: 12, marginTop: 4 },
  centered: { alignItems: 'center' },
  stage: { alignItems: 'center' },
  status: { fontFamily: mono, fontSize: 9, letterSpacing: 1.8, textTransform: 'uppercase', minHeight: 12, marginTop: -2, marginBottom: 6 },
  column: { width: '100%', maxWidth: 720, alignSelf: 'center', paddingTop: 6, paddingBottom: 28, gap: 14 },
  taoLine: { alignSelf: 'stretch', paddingRight: 28 },
  hero: { fontSize: 62, lineHeight: 68, letterSpacing: -2.4, fontWeight: '200' },
  heroCompact: { fontSize: 48, lineHeight: 54, letterSpacing: -1.8, fontWeight: '200' },
  greeting: { fontSize: 34, lineHeight: 40, letterSpacing: -1, fontWeight: '200' },
  lead: { fontSize: 19, lineHeight: 29, fontWeight: '300', letterSpacing: -0.1 },
  line: { fontSize: 19, lineHeight: 29, fontWeight: '300', letterSpacing: -0.1 },
  ghost: { opacity: 0 },
  userRow: { alignItems: 'flex-end' },
  userBubble: { borderWidth: 1, borderRadius: 20, borderBottomRightRadius: 6, paddingHorizontal: 16, paddingVertical: 10, maxWidth: '82%' },
  userText: { fontFamily: display, fontSize: 15, lineHeight: 21, fontWeight: '400' },
  widget: { alignSelf: 'stretch' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 15, paddingVertical: 9 },
  chipText: { fontFamily: display, fontSize: 13, fontWeight: '500', letterSpacing: 0.2 },
  lift: { transform: [{ translateY: -1 }] },
  loginWrap: { width: '100%', alignItems: 'center' },
  languageWrap: { marginTop: 36, alignItems: 'center', gap: 14, maxWidth: 560 },
  login: { width: '100%', maxWidth: 340, gap: 12, marginTop: 30 },
  brandButton: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 12, borderWidth: 1,
    borderRadius: 999, minHeight: 52, paddingHorizontal: 22, boxShadow: '0 10px 30px rgba(0,0,0,0.18)' },
  brandText: { fontFamily: display, fontSize: 15, fontWeight: '500' },
  primary: { borderRadius: 999, minHeight: 52, alignItems: 'center', justifyContent: 'center' },
  primaryText: { fontFamily: display, fontSize: 15, fontWeight: '600' },
  textButton: { alignItems: 'center', paddingVertical: 8 },
  linkText: { fontSize: 13, textDecorationLine: 'underline' },
  statusStrip: { width: '100%', maxWidth: 720, alignSelf: 'center', borderWidth: 1, borderRadius: 18, paddingHorizontal: 14, paddingVertical: 10, gap: 8 },
  statusRow: { gap: 8 },
  statusText: { fontSize: 13, lineHeight: 19 },
  dock: { paddingTop: 6, paddingBottom: 18 },
  composer: { width: '100%', maxWidth: 720, alignSelf: 'center', flexDirection: 'row', alignItems: 'center', gap: 8,
    borderWidth: 1, borderRadius: 999, paddingVertical: 6, paddingHorizontal: 8 },
  input: { flex: 1, fontFamily: display, fontSize: 16, fontWeight: '300', minHeight: 40, paddingHorizontal: 8 },
  round: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  sendGlyph: { fontWeight: '800', fontSize: 17 },
  mic: { alignItems: 'center' }
});

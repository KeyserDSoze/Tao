# Architettura di Tao

Stato: v0.5 (prima release on-prem). Decisioni: [ADR 0098](../adr/0098-tao-pivot-onprem-first-release.md),
[0099](../adr/0099-work-connectors-and-daily-deck.md), [0100](../adr/0100-assistant-briefing-openai-compatible.md),
[0101](../adr/0101-chat-first-scripted-setup-and-delegations.md),
[0102](../adr/0102-immersive-chat-ai-router-and-browser-speech.md),
[0103](../adr/0103-internationalization-21-languages.md).

## Vista d'insieme

```mermaid
flowchart TB
  subgraph Host on-prem
    N[nginx :59800] -->|/| WEB[Expo web statico]
    N -->|/api/| API[Tao.Api .NET 10]
    N -->|/auth/| KC[Keycloak 26 /auth]
    KC --> PG[(PostgreSQL 17 + pgvector)]
    API -->|tao_app, FORCE RLS| PG
    RW[Retention worker\nruolo tao_retention] -->|solo EXECUTE purge| PG
    API -.profilo ollama.-> OL[Ollama]
  end
  CF[Cloudflare Tunnel] --> N
  API --> MS[Microsoft Graph]
  API --> GG[Google APIs]
  API -.opt-in.-> LLM[Modello OpenAI-compatibile]
```

- **Un'unica origine**: web, API e login sulla stessa porta; nessun CORS in produzione, cookie
  Keycloak di prima parte, CSP stretta (`script-src 'self'` + hash dello script di idratazione Expo).
- **Keycloak** in modalità produzione con `--http-relative-path=/auth`, hostname = `TAO_PUBLIC_URL/auth`,
  console admin solo su `localhost:59801`. Il realm `tao` emette `tenant_id` (costante
  dell'installazione) e l'audience `tao-api`. Il servizio one-shot `keycloak-config` (kcadm,
  idempotente) abilita o disabilita a ogni avvio l'accesso con Google/Microsoft (`TAO_SOCIAL_LOGIN`)
  con il flusso di primo accesso che crea l'utente alla prima volta (ADR 0104) e senza form di password (ADR 0105).
- **API** valida i JWT (issuer pubblico, metadata via rete interna `http://keycloak:8080`).

## Backend: moduli

| Progetto | Responsabilità |
|---|---|
| `Tao.Domain` | `MemoryEntry`, `ConsentGrant` (scopi `memory.capture`, `assistant.briefing`, `assistant.agents`, `assistant.conversations`, `speech.browser`, `mcp.access`, `notifications.push`), le regole della chat persistita (`Conversations/ConversationRules`), `WorkItem`, chiavi delle carte, priorità deterministica, decisioni di triage, `UserSettings` (account dichiarati, deleghe, modalità dell'agente) |
| `Tao.Application` | casi d'uso e porte: `MemoryCatalog`, `ConsentService`, `PersonalDataService`, `ConversationService`, `ConnectorService`, `SettingsService`, `TodayService`, `DailyBriefingService`, `McpServer` e `CardMinimization` (ciò che può uscire verso un'AI), `IMcpAccessAudit`, `IEnvelopeEncryption`, `IConnectorProvider`, `ISettingsStore`, `IChatModel` |
| `Tao.Infrastructure` | PostgreSQL (migrazioni embedded, `PostgresActorScope`, guardie di runtime), connettori Graph/Google, modello OpenAI-compatibile, cifratura AES-256-GCM a busta, embeddings |
| `Tao.Api` | minimal API `/api/v1`, OIDC/JWT, limiti (rate per attore/tenant, budget body JSON, Kestrel), `Cache-Control: no-store`, retention worker |

## Dati e isolamento

- Tre identità PostgreSQL distinte: **owner** (migrazioni), **`tao_app`** (API, senza BYPASSRLS,
  senza TRUNCATE, non owner), **`tao_retention`** (solo `EXECUTE` sulle funzioni di purge e di claim dei promemoria del registro). L'API
  verifica queste proprietà all'avvio e si rifiuta di partire se non valgono.
- **Il container API on-prem non riceve la password dell'owner.** Le migrazioni e i `GRANT` li
  applica il servizio one-shot `migrate` (stessa immagine, `Tao.Api --migrate-only`), l'unico
  servizio applicativo con `POSTGRES_PASSWORD`; `api` parte solo dopo `service_completed_successfully`,
  senza `Database__MigrationConnectionString`. In quel caso l'API non migra: legge il registro
  `tao_schema_migrations` (sola lettura per `tao_app`), rifiuta di partire se manca una migrazione o
  un checksum è cambiato, e verifica i ruoli come sempre. Se la variabile è presente (cloud Azure,
  sviluppo, CI) l'API migra all'avvio come prima.
- Ogni tabella personale ha **FORCE RLS** su `tenant_id`/`owner_sub` letti dai GUC
  `tao.tenant_id`/`tao.owner_sub`, impostati per transazione da `PostgresActorScope` con i valori
  del JWT. Le scritture concorrenti dello stesso attore sono serializzate da un advisory lock.
- Tabelle personali: `consent_grants`, `memory_entries`, `connector_accounts`, `connector_authorizations`,
  `triage_decisions`, `connector_actions`, `user_settings`, `assistant_usage`, `reminders`, `push_subscriptions`,
  `conversations`, `conversation_messages`, `agents`, `agent_lines` (il roster degli agenti, vedi [agent-roster.md](agent-roster.md)), `mcp_access_audit` (la cronologia degli accessi MCP: nessun contenuto, il ruolo dell'API la aggiunge e la legge ma non la modifica).
  Non personali (dichiarate con il motivo): `push_settings` (la chiave VAPID del server, sigillata) e
  `tao_schema_migrations` (il registro delle migrazioni). L'elenco vive in un solo punto, il **registro dei
  descrittori** `PersonalTableRegistry` (`Tao.Infrastructure/PersonalTableRegistry.cs`): per ogni tabella come si
  esporta (`Full`/`Reduced`/`Never` con motivo), l'ordine di cancellazione, la retention (funzione di purge e
  finestra, o il motivo per cui non c'è), i privilegi del ruolo dell'API, le colonne sigillate con il loro scopo e i
  test che lo provano. Ne derivano `PostgresRuntimeGuard.PersonalTables`, i `GRANT` del migratore a entrambi i
  ruoli, i passi di cancellazione e le verifiche dei ruoli all'avvio; l'export resta scritto a mano e un test
  controlla che le sue chiavi coincidano con quelle del registro.
- **Test sullo schema** (`PersonalTableSchemaTests`, PostgreSQL reale): dopo tutte le migrazioni ogni tabella del
  schema `public` deve essere nel registro; ogni tabella con `tenant_id`/`owner_sub` deve essere personale, con FORCE
  RLS, una policy di scope dell'attore e nessuna policy più larga; ogni colonna `sealed_*` e ogni funzione
  `SECURITY DEFINER` devono essere dichiarate; i `GRANT` dei due ruoli devono essere esattamente quelli del registro.
  Un test non-DB (`PersonalTableRegistryTests`) controlla anche che questi documenti nominino ogni tabella e ogni
  scopo di sigillatura.
- **Sigillatura**: payload delle note, impostazioni, verifier PKCE, credenziali OAuth, testo dei promemoria, sottoscrizioni push, titoli e righe delle conversazioni sono buste
  AES-256-GCM (DEK per record, KEK dal key ring `TAO1`), AAD = tenant + owner + scopo + id della riga.
  Il key ring è un file montato in sola lettura (`docker/secrets/envelope.keyring.json`).
- **Retention**: note 30 giorni, decisioni 30 giorni, audit 180 giorni, autorizzazioni OAuth
  10 minuti, uso dell'assistente 35 giorni, promemoria una tantum eseguiti 30 giorni, dispositivi push dopo 5
  errori o 120 giorni senza successo, conversazioni 90 giorni dopo l'ultima riga, cronologia degli accessi MCP 180 giorni (dettaglio in [retention.md](retention.md)); purge a lotti `SKIP LOCKED`
  ogni 15 minuti tramite funzioni `SECURITY DEFINER`.
- Migrazioni `NNNN_name.sql` append-only con checksum; una migrazione già applicata non si modifica.

### Aggiungere una tabella personale

Checklist (il numero della migrazione segue l'ultima esistente):

1. **Migrazione** append-only `NNNN_name.sql`: colonne `tenant_id varchar(128)` e `owner_sub varchar(255)`,
   `ENABLE` e `FORCE ROW LEVEL SECURITY`, policy `<tabella>_actor_scope` (`FOR ALL TO PUBLIC`, `USING` e
   `WITH CHECK` su `tao.tenant_id`/`tao.owner_sub`), contenuti personali in colonne `sealed_*` (`bytea`), `expires_at`
   se le righe scadono. Se serve una purge: policy `<tabella>_retention_owner` solo per il proprietario e funzione
   `SECURITY DEFINER` con `SET search_path = pg_catalog, pg_temp` e `REVOKE ALL ... FROM PUBLIC`.
2. **Descrittore** in `PersonalTableRegistry.Personal` (la posizione è l'ordine di cancellazione), con export,
   retention, contatore della ricevuta, colonne sigillate e relativo scopo (nuova costante in `SealingPurposes`,
   usata anche dallo store) e i test. Una nuova funzione `SECURITY DEFINER` va in `WorkerFunctions`; una tabella senza
   `tenant_id`/`owner_sub` (non personale) in `NonPersonal`, con il motivo. Da qui derivano guardia, `GRANT`,
   cancellazione e verifica dei ruoli.
3. **Export**: la sezione in `PostgresPersonalDataService.WriteExportAsync`, con la chiave dichiarata nel descrittore
   (`PersonalTableEvidenceTests` fallisce se le chiavi dell'export divergono dal registro).
4. **Test su PostgreSQL reale**: export, cancellazione e accesso cross-actor (un altro soggetto e un altro tenant non
   vedono nulla), più la retention se c'è. Il descrittore riporta i nomi `Classe.Metodo` dei test; un test li
   risolve per riflessione.
5. **Documenti**: il nome della tabella (tra apici inversi) in questo file, in
   [privacy-data-rights.md](privacy-data-rights.md) e in [retention.md](retention.md), gli scopi di sigillatura in
   [envelope-encryption.md](envelope-encryption.md).
6. Esegui `PersonalTableSchemaTests`: se manca qualcosa, il messaggio dice cosa.

## Flussi principali

1. **Login**: Authorization Code + PKCE S256 dal browser (oidc-client-ts), token solo in memoria.
   I bottoni Google/Microsoft passano `kc_idp_hint` a Keycloak; l'API vede sempre e solo il JWT
   del realm `tao`.
2. **Configurazione guidata** (senza AI): uno script fisso nel client (`setupFlow.ts`) compone le
   impostazioni; `PUT /api/v1/settings` le valida nel dominio e le salva sigillate in
   `user_settings` (un documento per attore). I collegamenti `connectedAccountId` vengono accettati
   solo se puntano ad account dello stesso attore e dello stesso provider.
3. **Note**: consenso `memory.capture` → cattura → payload sigillato → timeline paginata (keyset).
   **Roster degli agenti**: consenso `assistant.roster` → `/api/v1/agents` → un agente per carta (chiave sigillata) e una riga scritta dal modello al giorno (sigillata), vedi [agent-roster.md](agent-roster.md); revocare il consenso li cancella tutti.
   **Conversazioni**: consenso `assistant.conversations` → `/api/v1/conversations` → righe di testo sigillate (`conversations`, `conversation_messages`), vedi [conversations.md](conversations.md); revocare il consenso le cancella tutte nella stessa transazione.
4. **Connettori**: vedi [connectors.md](connectors.md). Lettura live, nessuna copia dei contenuti.
5. **Oggi**: `GET /api/v1/today` interroga in parallelo ogni account, chiedendo al provider solo le
   categorie delegate (account senza deleghe di lettura: stato `paused`, nessuna chiamata), unisce,
   deduplica, assegna la priorità e allega le decisioni; `POST /api/v1/today/decisions` salva la
   decisione ed eventualmente completa il task alla fonte (solo con delega `tasks.complete`, conferma
   esplicita e audit). `GET /api/v1/today/recap` conta le decisioni degli ultimi giorni per gli
   spunti della chat.
6. **Piano del giorno**: vedi [assistant.md](assistant.md).
7. **Server MCP**: `POST /api/v1/mcp` (token con audience `tao-mcp` o web) serve strumenti di sola lettura ad altre AI. Il consenso
   `mcp.access` è controllato a ogni chiamata, l'output passa da `CardMinimization` (la stessa regola del piano del giorno: niente
   link, indirizzi, IBAN, IP, identificativi del provider né chiavi di carta) e ogni chiamata a uno strumento lascia una riga senza
   contenuto in `mcp_access_audit` prima che la risposta esca; l'utente la legge con `GET /api/v1/privacy/mcp-access` (token API).
   Vedi [security.md](security.md#server-mcp-cosa-esce-e-cosa-resta-traccia).
8. **Diritti**: export JSON in streaming e cancellazione transazionale di tutte le tabelle
   personali; prima della cancellazione l'API revoca (best effort) i grant dei provider.

## Frontend

Expo SDK 58 + Expo Router, un'unica base di codice per web (export statico), iOS e Android.
Modalità: **stessa origine** (gateway, `EXPO_PUBLIC_TAO_SAME_ORIGIN=true`), **cloud** con
issuer/API espliciti, **demo** (Pages, nessun backend, deck sintetico, niente salvato).
Quattro viste: **chat** (`ChatHome`, la home; deck, piano del giorno e brainstorming compaiono come widget nella
chat), **impostazioni** (`SettingsPanel`, avatar in alto a destra: account, deleghe per account,
`ConnectionsPanel`, consenso alle conversazioni), **note e privacy** (timeline, consensi, export, cancellazione),
**storico** (`HistoryPanel`). La chat resta
montata mentre si cambia vista. Dalla 0.7.0 la chat mostra anche gli **agenti con un volto**: una scheda per ognuna
delle prime tre carte aperte di Oggi (widget `agent` dello store, mai salvato) e una fila di volti sotto il simbolo; il
volto è una funzione pura del seme (`brickAvatar.ts`) e le etichette dicono da dove viene la riga (vedi
[agent-voices.md](agent-voices.md), [ADR 0115](../adr/0115-agent-chat-and-brick-avatars.md)). Logica pura e testata con Vitest: `setupFlow.ts` (domande e
risposte ammesse), `chatScript.ts` (parole chiave, saluto, spunti). Rotta `/connections/callback`
per i popup OAuth.

- **Conversazione** (`conversation.ts`, `useConversation.ts`, `chatBoot.ts`): un reducer puro più uno store sottile.
  Ogni messaggio ha una provenienza (`script` = testo fisso dell'app o parole dell'utente, `ai` = modello del server,
  `agent` = agente della stanza) e, per gli agenti, un `agentId`. Al posto del booleano `live` c'è un **epoch di
  sessione** (`sessionEpoch.ts`): ogni flusso asincrono tiene un biglietto della sessione in cui è nato, e dopo logout,
  cambio utente o di lingua le sue scritture sono no-op (un booleano si rimette a `true` dal nuovo effetto e la risposta
  vecchia lo troverebbe vivo). Gli id restano monotoni anche dopo un reset (la voce legge solo righe più nuove).
- **Conversazioni persistite** ([conversations.md](conversations.md)): `conversations.ts` (DTO, lettori stretti, pulizia
  del testo, limiti), `conversationSync.ts` (motore: coda ordinata, ripetizioni con verifica prima di riscrivere, ripresa,
  epoch), `conversationRecorder.ts` (guarda lo store e accoda le righe salvabili; mappatura da e verso il server),
  `conversationBoot.ts` (consensi → accensione → ripresa), `conversationHistory.ts` (elenco, paging, rinomina, cancella),
  `conversationInvite.ts` e `conversationStatus.ts` (regole pure di invito e avvisi). Un motore per sessione di chat,
  legato all'epoch dello store: cambiare conversazione, utente o lingua (se non c'è nulla da conservare) chiude il motore e
  ne apre un altro. Solo con una sessione firmata: la demo non ne crea.
- **Viste e indirizzo** (`viewRouting.ts`, `useViewSelection.ts`): `?view=settings`, `?view=privacy` (la vista
  *note e privacy*) e `?view=history` (lo storico delle conversazioni, solo con una sessione; nella demo si torna alla
  chat); la chat non ha parametro. L'indirizzo porta **solo** quel token: nessuna chiave di carta, id o dato
  personale; il resto della query si scarta. Si usano `history.pushState`/`replaceState` su `pathname + search`, quindi la
  base `/Tao` di Pages resta; il tasto indietro passa da una vista all'altra e la chat resta montata. Il primo stato è
  sempre «chat» (stessa idratazione dell'export statico) e `?view=` si legge in un effetto. Dopo il login OIDC il
  parametro si perde (il redirect ripulisce la query). Nessuna rotta statica nuova: `/privacy`, `/terms` e
  `/connections/callback` non cambiano.
- **Build web e CSP** (`scripts/build-web.mjs`): `expo export -p web` → `seo.mjs` → `release.mjs` → `csp.mjs`. L'ultimo
  passo scrive in ogni pagina HTML esportata una CSP in un tag `<meta>` (hash degli script inline, `connect-src` ristretto
  a `'self'` più API e issuer OIDC della build cloud) e `<meta name="referrer" content="no-referrer">`: è l'unica strada
  su GitHub Pages, che non manda intestazioni. Il gateway non cambia: la sua immagine esporta con `npx expo export`
  direttamente e la CSP resta l'intestazione di nginx. La meta non protegge dal clickjacking (`frame-ancestors` non vale
  in un meta) né dà le altre intestazioni; dettagli, concessioni e come cambiare gli host in
  [security.md](security.md#pagine-statiche-su-github-pages-csp-in-un-tag-meta). Gli e2e del demo falliscono su qualunque
  violazione della CSP (`e2e/csp-guard.ts`).
- **Brainstorming** (`RoomPanel.tsx`, `roomFlow.ts`, `roomView.ts`, `demoRoom.ts`): vedi [agents-room.md](agents-room.md#interfaccia).

## Limiti noti## Limiti noti

- Nessuna alta disponibilità: un solo host, backup a cura dell'operatore (epic #221).
- Lettura live: nessuna sincronizzazione delta, nessun webhook e nessuna rubrica (ADR 0108); le
  liste seguono la paginazione fino a un tetto.
- Key ring su file, senza HSM/Key Vault; rotazione manuale via rewrap.

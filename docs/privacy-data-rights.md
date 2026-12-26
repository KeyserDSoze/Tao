# Privacy e diritti sui dati

Tao tratta dati personali dell'utente e, attraverso email, chat e riunioni, anche dati di terzi.
Principi: consenso per scopo, minimizzazione, conservazione limitata, accesso e cancellazione.

## Cosa conserva Tao

| Dato | Base | Conservazione | Protezione |
|---|---|---|---|
| Note (`memory_entries`) | consenso `memory.capture` per sorgente | 30 giorni | sigillate, FORCE RLS |
| Consensi (`consent_grants`) | registro delle scelte | fino a cancellazione | FORCE RLS |
| Account collegati (`connector_accounts`) | azione esplicita "Collega" | fino a scollegamento o cancellazione | token e identità sigillati |
| Autorizzazioni OAuth in corso (`connector_authorizations`) | flusso di collegamento | 10 minuti | verifier sigillato, state solo come hash |
| Decisioni sulle carte (`triage_decisions`) | uso del deck | 30 giorni | solo chiave e decisione, niente contenuti |
| Audit azioni (`connector_actions`) | scritture confermate | 180 giorni | azione, esito, ora |
| Impostazioni e deleghe (`user_settings`) | configurazione guidata, compilata dall'utente | fino a cancellazione | documento sigillato, FORCE RLS |
| Uso dell'assistente (`assistant_usage`) | limite giornaliero di piani e token | 35 giorni | giorno, numero di chiamate, token; nessun testo; FORCE RLS |
| Promemoria (`reminders`) | creazione esplicita da parte dell'utente | i promemoria una tantum già eseguiti 30 giorni dopo la creazione; gli altri fino a cancellazione | testo sigillato, FORCE RLS |
| Cronologia degli accessi MCP (`mcp_access_audit`) | server MCP: una riga per ogni chiamata a uno strumento (anche rifiutata), così l'utente vede quale AI ha letto la sua giornata | 180 giorni (da 30 a 1095 con `Mcp:AuditRetentionDays`) | strumento, client, numero di elementi, esito e ora; nessun contenuto; FORCE RLS; l'API la aggiunge e la legge ma non la modifica |
| Dispositivi per le notifiche (`push_subscriptions`) | consenso `notifications.push` e iscrizione dal browser | 5 invii falliti o 120 giorni senza un invio riuscito | endpoint e chiavi sigillati, FORCE RLS |
| Agenti (`agents`, `agent_lines`) | consenso dedicato `assistant.roster`; un seme per il volto, il tipo e la chiave della carta (sigillata) e una riga al giorno scritta dal modello su titolo e orari della carta, mai su testo o controparte | la riga 30 giorni dopo la scrittura, un agente non usato 90; revocare il consenso, congedare o cancellare li elimina subito | chiave e riga sigillate, FORCE RLS; nessun contenuto di carta salvato |
| Conversazioni (`conversations`, `conversation_messages`) | consenso dedicato `assistant.conversations`; solo le righe di testo della chat, mai il contenuto dei widget né delle carte | 90 giorni dopo l'ultima riga; revocare il consenso, o cancellare, le elimina subito | titolo e testo sigillati, FORCE RLS; non vanno al modello né a un profilo |

Contenuti di calendario, email e attività **non vengono salvati**: sono letti al momento. La chat si salva solo
con il consenso `assistant.conversations` (le righe di testo che l'utente vede, cifrate, mai il contenuto dei widget).
Il piano del giorno AI non viene salvato. La configurazione guidata e la chat sono script fissi:
non inviano nulla a modelli AI e chiedono solo quali account e strumenti usi, non i loro contenuti.
Le deleghe limitano ciò che Tao chiede ai provider: le categorie non delegate non vengono lette.

## Export

`GET /api/v1/privacy/export` (pulsante "Esporta i miei dati") produce un JSON con note (decifrate),
consensi, impostazioni (decifrate), account collegati (identità e scope, **mai i token**),
autorizzazioni in corso (solo provider e scadenza), decisioni e audit, uso dell'assistente, promemoria (testo
decifrato), conversazioni (titoli e righe decifrati, nelle due liste `conversations` e `conversationMessages`), agenti (chiave della carta e riga decifrate, nelle liste `agents` e `agentLines`; la ricevuta ha il contatore `deletedAgents`),
dispositivi per le notifiche (solo il servizio push e le date, **mai l'indirizzo né le chiavi**) e la cronologia degli
accessi MCP (strumento, client, numero di elementi, esito, ora e scadenza di ogni chiamata).
Lo stream non viene messo in cache (`no-store`). Ogni tabella personale dichiara nel registro
(`PersonalTableRegistry`) se è esportata per intero, in forma ridotta o mai, e perché.

## Cancellazione

`POST /api/v1/privacy/erase` con conferma esplicita: l'API revoca prima, quando possibile, i grant
presso i provider (Google), poi cancella in un'unica transazione tutte le righe dell'utente in ogni tabella
personale del registro, a partire dal registro dei consensi. La ricevuta riporta i conteggi (`deletedConversations` conta
le conversazioni).

Revocare il consenso `assistant.conversations` cancella tutte le conversazioni dell'utente nella stessa transazione
della revoca; rinnovarlo non cancella nulla. Cancellare una conversazione, o tutte, non richiede alcun consenso.
Anche la revoca di `assistant.roster` cancella tutti gli agenti e le loro righe nella stessa transazione, e congedare un agente non richiede alcun consenso.

Non inclusi: backup dell'operatore, log dell'host, dati presso Microsoft/Google (la posta resta
nella tua casella) e consensi dati alle app presso i provider (per Microsoft rimuovili da
myapps.microsoft.com).

## Terzi

- Le carte mostrano nomi e anteprime di messaggi altrui solo all'utente che le riceve.
- Verso l'AI vanno solo campi minimizzati e con consenso dedicato; gli indirizzi email non vengono inviati.
- Un'altra AI collegata al server MCP (consenso `mcp.access`) riceve titoli, orari, il nome dell'interlocutore e una breve anteprima, redatti
  con la stessa regola del piano del giorno: mai link, indirizzi e-mail, IBAN, IP, identificativi del provider né l'indirizzo degli account
  collegati. Ogni accesso resta nella cronologia dell'utente (`GET /api/v1/privacy/mcp-access`, export, cancellazione con l'account).
  Il consenso `mcp.access` è oggi unico per tutti i client MCP, non per singolo client.
- Tao non invia messaggi a terzi automaticamente e non registra chiamate.

Per un uso in azienda valutare informativa ai colleghi e DPIA con il proprio DPO.

## Aggiungere una tabella personale

Per ogni nuova tabella con dati personali vale la checklist di [architecture.md](architecture.md#aggiungere-una-tabella-personale):
migrazione con FORCE RLS, descrittore nel registro (export, cancellazione, retention, sigillatura) e test su
PostgreSQL reale con accesso cross-actor. Una tabella con `tenant_id` o `owner_sub` che non è nel registro fa
fallire il test sullo schema; le tabelle non personali (`push_settings`, `tao_schema_migrations`) sono dichiarate
nel registro con il motivo.

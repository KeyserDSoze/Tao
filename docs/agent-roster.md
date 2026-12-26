# Roster degli agenti (contratto)

Issue [#300](https://github.com/KeyserDSoze/Tao/issues/300), epic [#255](https://github.com/KeyserDSoze/Tao/issues/255),
decisione in [ADR 0115](../adr/0115-agent-chat-and-brick-avatars.md) (§2, §4, §7) e in [ADR 0114](../adr/0114-agentic-organization.md).
Parte visiva già fatta: [agent-voices.md](agent-voices.md) (la 0.7.0 ha agenti solo nella sessione, derivati dal mazzo di Oggi).

Questa fetta rende gli agenti **persistenti e utente-propri** e fa scrivere **al modello** la loro riga, solo con un consenso
dedicato. **Non** ha esecuzioni in background e **non** ha la creazione automatica dell'Organizzatore (#288, #289): un agente
nasce solo perché l'app, durante una sessione dell'utente, lo chiede per una carta che l'utente vede; la riga si scrive solo
quando l'app, in una sessione dell'utente, la chiede.

Questo documento è il **contratto** tra server e app: lo seguono entrambi i lati. Se un lato deve scostarsi, lo scrive nel
proprio report e il contratto si corregge qui, non in silenzio.

## Che cosa è un agente

Un record dell'utente: un **seme** opaco per il volto, una **cosa** (la chiave di una carta di Oggi) e **una riga** (l'ultima
cosa che ha detto). È in sola lettura: non ha strumenti, non scrive, non invia, non cambia nulla su un provider. Il nome non si
salva: l'app lo ricava dal seme (`agentNameOf`). Il contenuto della carta **non** si salva: il server la rilegge ogni volta dallo
snapshot di Oggi dell'utente (come la Stanza) e l'app non manda mai testo di carte.

## Consenso

Finalità `assistant.roster`, sorgente `assistant`. Dedicato, come `assistant.conversations` e `assistant.agents`: non è implicato
da altri consensi e non ne implica altri (la Stanza, `assistant.agents`, resta un'altra cosa e non serve per il roster). Durata
massima 90 giorni come tutti. **Revocarlo cancella tutti gli agenti e le loro righe** nello stesso passaggio.

Testo per l'utente: «Tieni i miei agenti: ognuno resta legato a una cosa della mia giornata, con un nome e un volto fissi, e
scrive la sua riga con il modello. Al modello vanno solo il titolo e gli orari della carta, mai il testo. La riga resta cifrata
30 giorni; posso congedare un agente o cancellare tutto quando voglio.»

## Dati

- `agents`: `id` (uuid generato dal server), `tenant_id`, `owner_sub`, `seed` (16 cifre esadecimali minuscole, **non** è un dato
  personale), `subject_kind` (`event` | `mail` | `task` | `chat`, non sensibile), `sealed_subject` (la chiave della carta,
  **sigillata**, finalità `agent.subject`), `created_at`, `updated_at` (ultimo uso: creazione o riga scritta),
  `line_claimed_at` (prenotazione di una riga in corso, vedi sotto).
- `agent_lines`: `agent_id` (chiave primaria: **una sola riga per agente**, la nuova sostituisce la vecchia), `tenant_id`,
  `owner_sub`, `sealed_text` (**sigillato**, finalità `agent.line`), `created_at`.
- AAD della sigillatura: tenant + proprietario + finalità + id della riga (per la riga è `agent_id`). Nessun testo in chiaro,
  nessun fallback. Chiave esterna **composita** `(agent_id, tenant_id, owner_sub)` → `agents` con `ON DELETE CASCADE`.
- FORCE RLS actor-scoped, `PostgresActorScope`, voci in `PersonalTableRegistry` (export, cancellazione, retention), migrazione
  `0012_agent_roster.sql` (append-only; allarga `ck_consent_purpose`).
- **Retention** (default proposti, da confermare): una **riga** scade 30 giorni dopo la scrittura; un **agente** non usato
  (`updated_at`) per 90 giorni scade con la sua riga. Una riga scaduta non esiste più per l'utente anche prima della pulizia.
  Funzione `tao_purge_stale_agents(batch, idle_days, line_days)`; le finestre sono argomenti, non costanti della funzione.

## Limiti

| Cosa | Limite | Errore |
|---|---|---|
| Agenti per utente | 5 | 409 `agent_limit` |
| Agenti per la stessa cosa | 1 (creare di nuovo restituisce quello che c'è) | |
| Seme | `^[0-9a-f]{16}$` | 400 `invalid_seed` |
| Chiave della carta | quella di `WorkItemKey` (≤ 512) | 400 `invalid_item` |
| Riga dell'agente | 1–160 caratteri UTF-16 dopo la pulizia, una riga, niente link, indirizzi o IBAN | 502 `line_rejected` |
| Righe scritte | **una per agente per giorno UTC**: una seconda richiesta lo stesso giorno non chiama il modello e restituisce quella che c'è | |
| Budget | ogni riga prenota una chiamata e i token dal budget giornaliero dell'utente (lo stesso della Stanza e del piano) | 429 `assistant_budget_exceeded` |

## API

Tutto sotto `/api/v1/agents`, con token valido (tenant e soggetto **solo** dal JWT), `Cache-Control: no-store`, errori con codici
stabili e senza contenuti. Senza il consenso: **403** `roster_consent_required` su ogni percorso tranne le cancellazioni (si può
sempre cancellare). I percorsi `/api/v1/agents/room…` (la Stanza) non cambiano.

| Metodo | Percorso | Corpo / query | Risposta |
|---|---|---|---|
| GET | `/agents` | | `200 { items: Agent[], max: 5 }`, dal meno al più recente per `createdAt` |
| POST | `/agents` | `{ key, seed, from?, to? }` | `201 Agent` (nuovo) o `200 Agent` (c'era già per quella carta); 404 `card_not_found` se la carta non è nello snapshot dell'utente per la finestra |
| POST | `/agents/{id}/line` | `{ from?, to?, timeZone?, language }` | `200 { agent: Agent, refreshed: boolean }` |
| DELETE | `/agents/{id}` | | `204` (anche se non esiste: idempotente) |
| DELETE | `/agents` | | `204`, cancella tutti gli agenti dell'utente |

`from`/`to` sono la finestra del mazzo (come per la Stanza; default: le 12 ore passate e le 36 successive). `language` è un codice
di `AssistantLanguages` (come la Stanza), `timeZone` un id IANA come per la Stanza.

```ts
type Agent = {
  id: string;
  seed: string;               // 16 hex, per brickAvatar
  kind: 'event' | 'mail' | 'task' | 'chat';
  key: string;                // la chiave della carta (decifrata solo per l'utente stesso); mai nell'URL
  createdAt: string;
  updatedAt: string;
  line?: { text: string; at: string };   // assente se non c'è o se è scaduta
};
```

Un agente di un altro utente o tenant risponde **404** `agent_not_found`, identico a uno inesistente. Un id che non è un UUID è
404 (per le cancellazioni 204).

### Come si scrive la riga

`POST /agents/{id}/line` non è un'esecuzione in background: avviene perché l'app lo chiede, in una sessione dell'utente. Il server:

1. ricontrolla il consenso; se la riga di **oggi (UTC)** c'è già, la restituisce con `refreshed: false` senza chiamare il modello;
2. prenota la riga (`line_claimed_at`, una sola richiesta alla volta per agente: le altre ottengono lo stato corrente con
   `refreshed: false`); la prenotazione scade dopo 2 minuti;
3. rilegge la carta dallo snapshot di Oggi (404 `card_not_found` se non c'è più: l'agente «riposa», l'app non lo mostra);
4. **minimizza**: al modello vanno solo tipo, titolo (ripulito e senza link o indirizzi), orari locali e i due flag importante/non
   letto; **mai** controparte né anteprima; la chiave e il nome non vanno al modello;
5. prenota una chiamata e i token dal budget (429 / 409 `assistant_not_configured` / 502 `model_*` come la Stanza);
6. chiede un oggetto JSON `{"line": string}`, lo legge in modo rigido, lo ripulisce con `UntrustedText.Check` (un testo che
   punta fuori da Tao **non si ripara, si rifiuta**: 502 `line_rejected`, la chiamata resta pagata e non si salva nulla);
7. in una transazione breve ricontrolla il consenso e che l'agente esista ancora, sigilla e sostituisce la riga, sposta
   `updated_at`.

Il testo della carta è input non fidato: viaggia nei dati del prompt, mai nelle istruzioni. La riga è testo semplice, etichettata
**AI** dall'app, mai un link, un pulsante o un'azione, mai eseguita.

## App

- **Senza** il consenso: nulla cambia rispetto alla 0.7.0 (agenti nella sessione, frasi fisse «Promemoria»). L'app fa **una sola**
  richiesta in più, `GET /consents` (già la fa per le conversazioni), e non chiama mai `/agents` tranne le cancellazioni.
- **Invito**: una sola volta, in chat, sotto gli agenti della sessione, con le stesse tre scelte degli altri inviti (ora / dopo /
  mai; `localStorage` `tao.roster.invite` per «mai», `sessionStorage` per «dopo»). Non compare nella stessa sessione di un altro
  invito (conversazioni, notifiche): un invito alla volta. Si concede e si revoca dalle impostazioni come le conversazioni
  (revocare cancella tutto, due passi). Scadenza richiesta: 89 giorni.
- **Con** il consenso: `GET /agents`; gli agenti il cui `key` è tra le carte aperte del mazzo (al massimo tre, i primi del
  mazzo) sono le schede. Per le prime carte aperte senza agente, fino a tre schede, l'app **crea** (`POST /agents` con un seme
  nuovo, scelto per non somigliare ai volti già presenti: `newAvatarSeed`) e lo **annuncia** in chat (la riga di Tao dice che ha
  messo degli agenti, con «Congeda» su ogni scheda). Un agente il cui `key` **non** è più tra le carte aperte, **a mazzo
  caricato con successo**, si cancella (`DELETE`): non c'è più nulla su cui lavori. Se il mazzo non si è caricato l'app non
  cancella nulla.
- **Riga**: se l'agente ha `line` di oggi (UTC), la scheda la mostra con l'etichetta **AI**; altrimenti mostra la frase fissa
  («Promemoria») e l'app chiede `POST /agents/{id}/line`, una alla volta (non in parallelo), e quando arriva sostituisce la
  frase. Su 409 `assistant_not_configured`, 429, 502 e 404 `card_not_found` **non** mostra errori: resta la frase fissa. Una
  riga non diventa mai «AI» se non l'ha scritta il modello.
- «Lavoraci» apre la Stanza come prima (consenso `assistant.agents` e anteprima del costo, a parte). «Congeda» chiama
  `DELETE /agents/{id}` e toglie scheda e volto.
- 403 `roster_consent_required` (consenso revocato altrove): l'app torna agli agenti della sessione e lo dice una volta.
- Mai chiavi di carte, id di agenti o testo nell'URL. La demo non fa nessuna chiamata a `/agents` né a `/consents`.

## Implementazione lato server

Il contratto sopra non cambia; qui c'è come lo realizza il server (issue #300).

**Dove sta il codice**

| Strato | File |
|---|---|
| Dominio | `Tao.Domain/Agents/RosterRules.cs` (limiti, seme, soggetto, nomi sul filo, freschezza e scadenza della riga, prenotazione), `ConsentGrant.AssistantRoster` |
| Applicazione | `Tao.Application/Agents/RosterModels.cs` (`RosterAgent`, `RosterLine`, porta `IAgentRosterStore`, eccezioni) e `RosterService.cs` (il caso d'uso, il prompt e la lettura rigida della risposta) |
| Persistenza | `Tao.Infrastructure/PostgresAgentRosterStore.cs`, migrazione `0012_agent_roster.sql`, voci `agents` e `agent_lines` in `PersonalTableRegistry` |
| API | `Tao.Api/RosterEndpoints.cs` (`MapTaoRoster()`), nello stesso gruppo `/api/v1/agents` della Stanza |

**Schema** (`0012_agent_roster.sql`, append-only; allarga `ck_consent_purpose` con tutte le finalità finora accettate più
`assistant.roster`, e un test confronta l'elenco del dominio con il CHECK dello schema):

- `agents`: `id`, `tenant_id`, `owner_sub`, `seed` (CHECK `^[0-9a-f]{16}$`), `subject_kind` (CHECK sui quattro tipi),
  `sealed_subject` (bytea), `created_at`, `updated_at`, `line_claimed_at`. `UNIQUE (id, tenant_id, owner_sub)`.
- `agent_lines`: `agent_id` (chiave primaria), `tenant_id`, `owner_sub`, `sealed_text` (bytea), `created_at`. Chiave esterna
  **composita** `(agent_id, tenant_id, owner_sub)` → `agents`, con `ON DELETE CASCADE`: i controlli di chiave esterna aggirano RLS,
  e con una chiave semplice un utente potrebbe attaccare una riga a un agente altrui.
- FORCE RLS su `tenant_id`/`owner_sub` letti dai GUC di `PostgresActorScope`; sigillatura con `IEnvelopeEncryption` (finalità
  `agent.subject` e `agent.line`, AAD = tenant + proprietario + finalità + id dell'agente); nessun fallback in chiaro. Il ruolo
  dell'API ha `SELECT`, `INSERT`, `UPDATE` e `DELETE` (la riga si sostituisce con un `INSERT … ON CONFLICT DO UPDATE`).

**Consenso e atomicità.** Il servizio chiede `IConsentGuard` (sorgente `assistant`, finalità `assistant.roster`) a ogni chiamata
tranne le cancellazioni, **dopo** aver validato l'input. Ogni scrittura lo ricontrolla nella propria transazione: lock dell'attore
(lo stesso di consensi, export e cancellazione) e `FOR SHARE` sul grant. La revoca prende lo stesso lock e, nella stessa
transazione, cancella gli agenti dell'attore (le righe vanno in cascata): ciò che nasce nello stesso istante o è già cancellato o
viene rifiutato con `roster_consent_required`. Quali tabelle spariscono alla revoca lo dichiara il registro (`ErasedWhenRevoked`).

**Tetto e unicità.** I cinque agenti si contano **sotto il lock dell'attore**; poiché la chiave della carta è sigillata, "lo stesso
agente per la stessa carta" si decide aprendo le (al massimo cinque) chiavi dell'attore. Un agente scaduto (90 giorni senza uso)
non esiste più per l'utente e non conta per il tetto, anche prima della pulizia.

**La riga: prenotazione, freschezza, scrittura.** `ClaimLineAsync` fa tutto in una transazione sotto il lock dell'attore e con
l'orologio del database: se la riga di oggi (UTC) c'è, `Fresh`; se un'altra richiesta ha una prenotazione aperta (meno di 2 minuti),
`Busy`; altrimenti marca `line_claimed_at` e risponde `Claimed`. Il servizio rilegge la carta, prenota la chiamata dal budget,
chiama il modello **fuori da ogni lock e da ogni transazione**, ripulisce la risposta e solo allora `SaveLineAsync` (transazione
breve: consenso, sostituzione della riga, `updated_at`, prenotazione tolta). Ogni uscita che non scrive libera la prenotazione.
Un test lancia dieci richieste insieme e una sola ottiene la prenotazione.

**Prompt.** Le istruzioni dicono cosa fare e che la carta è **non fidata**; i dati sono un oggetto JSON con l'ora locale e la
vista della carta limitata a `Title | Times` (tipo e due flag compresi: nient'altro). Il testo della carta passa da
`UntrustedText.ForPrompt` (link, indirizzi e IBAN diventano segnaposto). Niente chiave, controparte, anteprima, seme, nome né id
di account. La risposta è un oggetto `{"line": string}` letto in modo rigido; `UntrustedText.Check` la ripulisce e **rifiuta**
(non ripara) un testo che punta fuori da Tao.

**Scadenza.** `tao_purge_stale_agents(batch, idle_days, line_days)` (ruolo `tao_retention`, `SECURITY DEFINER`, lotti `SKIP LOCKED`):
prima le righe più vecchie di `line_days`, poi gli agenti non usati da `idle_days` (la riga se ne va con loro). Il job di retention
la chiama ogni 15 minuti con 90 e 30. Le finestre sono argomenti della funzione, non costanti della funzione.

**Export e cancellazione.** L'export (`GET /api/v1/privacy/export`) ha due liste, `agents` (id, seme, tipo, chiave della carta,
date) e `agentLines` (id dell'agente, riga, data), con chiavi e righe **decifrate** (solo per l'utente stesso). La cancellazione
dell'account le rimuove e la ricevuta ha il contatore `deletedAgents` (gli agenti, non le righe).

**Cosa non fa.** Niente esecuzioni in background né creazione automatica; non salva il contenuto delle carte (solo la chiave,
sigillata); non manda al modello controparti né anteprime; non usa le righe altrove; non cifra il seme né il tipo (non sono
sensibili); non è un backup.

**Prove** (PostgreSQL reale, ruolo API con FORCE RLS, ruolo `tao_retention`): `AgentRosterPersistenceTests` (sigillatura e AAD, accesso
tra utenti e tra tenant anche a livello di database, consenso per finalità e sorgente, tetto sotto concorrenza, prenotazione e
freschezza, scadenza prima della pulizia, export, cancellazione, retention con il tempo invecchiato dall'amministratore, revoca anche
in corsa con le scritture), `ApiAgentRosterTests` (consenso, forme, codici stabili, 404 indistinguibile, `no-store`, budget condiviso,
nessun contenuto di carta al modello, export, ricevuta, revoca), `ConsentPurposeSchemaTests` (dominio contro CHECK), più i test di
dominio `RosterRulesTests` e `RosterServiceTests` (minimizzazione, prompt, risposta rifiutata, una riga al giorno, budget, errori).

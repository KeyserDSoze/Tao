# Conversazioni persistite (contratto)

Issue [#281](https://github.com/KeyserDSoze/Tao/issues/281), epic [#255](https://github.com/KeyserDSoze/Tao/issues/255),
decisione in [ADR 0114](../adr/0114-agentic-organization.md) (punti 4 e 8 e l'amendment del 2026-12-23).

Oggi la chat è solo stato di React: si perde a ogni ricarica e al cambio lingua, e non c'è nulla da cui capire la persona.
Questa funzione conserva, **solo con un consenso dedicato**, le righe di testo della chat sul server, sigillate. Non
manda nulla al modello, non costruisce il profilo (è #282, con il suo consenso) e non salva il contenuto delle carte.

Questo documento è il **contratto** tra server e app: lo seguono entrambi i lati. Se un lato deve scostarsi, lo scrive
nel proprio report e il contratto si corregge qui, non in silenzio.

## Che cosa si salva e che cosa no

- Si salvano le **righe di testo**: ciò che l'utente scrive e ciò che Tao o l'assistente rispondono in testo, con la
  provenienza (`user`, `script`, `ai`, `agent`) e l'id dell'agente se c'è.
- **Non** si salva il contenuto dei widget (mazzo di oggi, esito della Stanza, piano del giorno, anteprime di carte,
  elenchi di connessioni): contengono dati dei connettori, che restano dove sono. Una riga che annuncia un widget si salva
  solo come il testo che l'utente vede accanto, mai come payload.
- Senza consenso la chat resta solo in memoria, come oggi. La demo statica (Pages) non salva mai nulla.

## Consenso

Finalità `assistant.conversations`, sorgente `assistant` (come `assistant.briefing` e `assistant.agents`). Non è implicata
da altri consensi e non ne implica altri. **Revocarla cancella tutte le conversazioni dell'utente** nello stesso
passaggio. Testo per l'utente: «Conserva le mie conversazioni su questo account, cifrate. Niente viene mandato al modello
per questo e puoi cancellarle quando vuoi.»

## Dati

- `conversations`: `id` (uuid generato dal server), `tenant_id`, `owner_sub`, titolo **sigillato** (finalità
  `conversation.title`), `created_at`, `updated_at`, `message_count`.
- `conversation_messages`: `id`, `conversation_id`, `tenant_id`, `owner_sub`, `seq` (ordine), ruolo, provenienza, `agent_id`
  (slug, opzionale, non sensibile), testo **sigillato** (finalità `conversation.message`), `created_at`.
- AAD della sigillatura: tenant + proprietario + finalità + id della riga (come le altre tabelle). Nessun testo in chiaro,
  nessun fallback.
- FORCE RLS actor-scoped, `PostgresActorScope`, voce in `PersonalTableRegistry` (export, cancellazione, retention), nuova
  migrazione `0010_conversations.sql` (append-only).
- **Retention**: una conversazione scade 90 giorni dopo l'ultima riga (`updated_at`); cancellazione a cascata dei
  messaggi. È un default proposto: la finestra è un parametro della funzione di purge, non scolpita in giro.

## Limiti

| Cosa | Limite | Errore |
|---|---|---|
| Testo di una riga | 4000 caratteri, non vuoto, nessun carattere di controllo o invisibile (salvo `\n` e `\t`) | 400 `invalid_message` |
| Titolo | 80 caratteri, opzionale (se manca il server usa «Conversazione» e l'app può aggiornarlo con `PATCH`) | 400 `invalid_title` |
| Righe per conversazione | 500 | 409 `conversation_full` |
| Conversazioni per utente | 50 | 409 `conversation_limit` |
| Pagina | `limit` 1–100, default 20 per l'elenco e 100 per le righe | |

## API

Tutto sotto `/api/v1`, con token valido (tenant e soggetto **solo** dal JWT), `Cache-Control: no-store`, errori con codici
stabili e senza contenuti. Senza il consenso: **403** `conversations_consent_required` su ogni percorso tranne le
cancellazioni (si può sempre cancellare).

| Metodo | Percorso | Corpo / query | Risposta |
|---|---|---|---|
| GET | `/conversations` | `limit`, `before` (cursore opaco) | `200 { items: ConversationSummary[], next: string \| null }`, dalla più recente |
| POST | `/conversations` | `{ title?: string }` | `201 ConversationSummary` |
| GET | `/conversations/{id}` | `limit`, `before` (cursore opaco) | `200 { conversation: ConversationSummary, messages: Message[], next: string \| null }`, righe in ordine cronologico; `next` porta alle più vecchie |
| PATCH | `/conversations/{id}` | `{ title: string }` | `200 ConversationSummary` |
| POST | `/conversations/{id}/messages` | `{ role, provenance, agentId?, text }` | `201 Message` |
| DELETE | `/conversations/{id}` | | `204` (anche se non esiste: idempotente) |
| DELETE | `/conversations` | | `204`, cancella tutte le conversazioni dell'utente |

```ts
type ConversationSummary = { id: string; title: string; createdAt: string; updatedAt: string; messageCount: number };
type Message = {
  id: string; seq: number; role: 'user' | 'assistant';
  provenance: 'user' | 'script' | 'ai' | 'agent'; agentId?: string; text: string; createdAt: string;
};
```

Una conversazione di un altro utente risponde **404** `conversation_not_found`, come una inesistente (nessuna differenza
osservabile). `provenance: 'user'` si accompagna a `role: 'user'`; le altre a `role: 'assistant'`.

## App

- Con il consenso, l'app crea una conversazione alla prima riga, aggiunge le righe di testo man mano e, alla riapertura,
  riprende l'ultima (o la scelta dallo storico). Senza consenso non fa chiamate a `/conversations`.
- Lo storico elenca le conversazioni, apre, rinomina e cancella (una o tutte); dice a chiare lettere che sono cifrate e
  per quanto restano.
- Il cambio lingua **non** azzera più la chat di una conversazione persistita (sì, resta in memoria come oggi per chi non
  ha dato il consenso).
- Il consenso si dà e si revoca dalle impostazioni e si propone una volta, in chat, con le stesse tre scelte degli altri
  inviti (ora / dopo / mai).
- Se il server risponde 403 `conversations_consent_required` (consenso revocato altrove) l'app torna alla chat in
  memoria e lo dice.
- Mai chiavi di carte, id di conversazione o testo nell'URL.

### Realizzazione nell'app (v0.6.0)

Dettagli di realizzazione dell'app (v0.6.0). Il contratto sopra non cambia; dove l'app lo applica in un modo preciso, è
scritto qui.

**Flusso**

- Senza consenso l'app fa **una sola** richiesta, `GET /consents`, e non chiama mai `/conversations` (tranne le
  cancellazioni dallo storico). Con il consenso attivo (`assistant.conversations`) accende il salvataggio e riprende
  l'ultima conversazione (`GET /conversations?limit=1`, poi `GET /conversations/{id}` a pagine da 100, al massimo 6:
  oltre, le righe più vecchie restano sul server e l'app lo dice).
- Si salvano **solo le righe di testo**, una alla volta e in ordine. Il widget (mazzo, piano, esito della Stanza) non si
  salva mai; non si salvano nemmeno le righe che l'app dice a ogni apertura (saluto, spunti del giorno, benvenuto, l'invito
  stesso, gli avvisi sul salvataggio) né quelle rilette da una conversazione: all'apertura si rigenerano.
- Mappatura: le parole dell'utente sono `role: 'user', provenance: 'user'` (in memoria l'app le marca `script`, perché
  «non è output di un modello»: la convenzione resta nella chat e non esce dalla pagina); le righe di Tao sono
  `role: 'assistant'` con `script`, `ai` o `agent` e l'`agentId` se c'è, con qualunque provenienza. Il verso inverso
  (`lineFromStored`) riporta `user`→utente e le altre alla provenienza salvata; le righe rilette sono marcate `restored`:
  non si risalvano, non si leggono ad alta voce e non si annunciano come nuove.
- La conversazione si **crea alla prima riga dell'utente** (non alla prima riga in assoluto): se Tao parla da solo non resta
  nulla. Le righe di Tao già accodate si salvano subito dopo, nell'ordine. Il titolo è la prima riga dell'utente pulita, al
  massimo 80 unità UTF-16, con «…» e senza spezzare una coppia surrogata; su `invalid_title` si riprova senza titolo.
- Il consenso si propone una volta, in chat, dopo il saluto: una riga di Tao (che dice «cifrate, niente al modello,
  cancellabili» e i 90 giorni) e tre scelte (ora / più tardi / mai). «Mai» sta in `localStorage`
  (`tao.conversations.invite`), «più tardi» in `sessionStorage`: è l'unica cosa che l'app scrive nel browser, e solo la
  parola della risposta. La scadenza richiesta è di 89 giorni (il massimo del server è 90: un giorno di margine per un
  orologio che corre) contro i 30 degli altri consensi. Revocare dalle impostazioni cancella tutto (due passi) e vale come
  «mai».
- Il cambio lingua non azzera la chat se tiene una conversazione salvata; se non c'è nulla da conservare, riparte nella
  lingua nuova come prima.
- Se il server risponde 403 `conversations_consent_required` l'app torna alla chat in memoria e lo dice (barra sopra il
  campo di scrittura, senza «riprova»: è una scelta, non un guasto).

**Testo di una riga** (prima di accodare)

- `\r\n`, `\r`, U+2028 e U+2029 diventano `\n`; restano `\n`, `\t` e U+200C/U+200D. Si tolgono i caratteri di controllo,
  lo zero-width space (U+200B), i segni bidi (U+061C, U+200E/F, U+202A–E, U+2066–9), i caratteri tag (U+E0000–E007F), il BOM,
  l'uso privato e le surrogate spaiate, poi `trim`. Se non resta nulla la riga non si invia e non è un errore.
- La lunghezza (4000) si conta in unità UTF-16, dopo la pulizia. Una riga più lunga **non si taglia**: non si salva e l'app
  lo dice («alcune righe non sono state salvate»). Se il server rifiuta comunque (`invalid_message`) la riga non si riscrive
  di nascosto: si salta, si conta e la coda prosegue.
- L'`agentId` va nel JSON solo se è lo slug del contratto (`^[a-z][a-z0-9-]{1,40}$`); altrimenti si omette e la riga si
  salva lo stesso.

**Errori e ripetizioni**

- Un guasto di rete o un 5xx si ripete 3 volte (pause di 0,5 s, 2 s, 6 s: 4 tentativi), poi il salvataggio si ferma, la
  chat prosegue in memoria e una barra dice «non riesco a salvare» con «Riprova a salvare», che riparte dalla riga rimasta.
  Dopo un 5xx o una mancata risposta l'app **legge la conversazione prima di riscrivere** (la riga potrebbe essere
  arrivata): così non si duplica. Anche una creazione senza risposta si cerca prima di rifarla.
- 404 `conversation_not_found` e 409 `conversation_full`: si apre una conversazione nuova (al massimo 2 volte per riga);
  409 `conversation_limit`: la barra lo dice e porta allo storico per cancellarne; 401 o sessione cambiata: il motore finisce
  in silenzio e non scrive mai per l'utente successivo.
- `invalid_page` (400, limite o cursore non valido) è un errore di caricamento con una frase generica: il paging si ferma,
  non si richiede all'infinito.
- Una rinomina non sposta `updatedAt`: l'elenco non si riordina. Un titolo vuoto non si può inviare (l'app non lo
  permette; il server risponde 400 `invalid_title`).

**Storico** (`?view=history`, solo con una sessione)

- Elenca (20 per pagina, «Mostra altre»), apre, rinomina, cancella una (con conferma) o tutte (con conferma) e avvia una
  nuova. Titoli e testi sono testo semplice con `dir="auto"` e mai link; i titoli dentro una frase dell'app sono isolati
  (FSI/PDI) per non riordinare le parole intorno. Stati: caricamento, spento (senza consenso, nessuna chiamata a
  `/conversations`), vuoto, errore con «Riprova». Dice a chiare lettere che le conversazioni sono cifrate, non vanno al
  modello e restano 90 giorni dall'ultima riga.
- L'indirizzo porta solo il token `history`: mai un id di conversazione o testo. Nella demo `?view=history` non esiste e si
  torna alla chat (replace).
- Aprire, avviare una nuova, cancellare quella in corso o tutte, revocare il consenso: la chat cambia sessione (e svuota lo
  schermo dove serve). Ciò che è ancora in coda ha fino a 2,5 s per essere salvato prima di lasciare la conversazione.

**Demo (Pages)**: nessuna chiamata a `/conversations` né a `/consents`, nessun invito, nessuna voce dello storico, nessun
interruttore nelle impostazioni, nessun `localStorage`/`sessionStorage` per la chat.

## Implementazione lato server

Il contratto sopra non cambia; qui c'è come lo realizza il server (issue #281, ramo del lato server).

**Dove sta il codice**

| Strato | File |
|---|---|
| Dominio | `Tao.Domain/Conversations/ConversationRules.cs` (limiti, validazione, ruolo/provenienza), `ConsentGrant.AssistantConversations` |
| Applicazione | `Tao.Application/Conversations/Conversations.cs`: `ConversationService`, porta `IConversationStore`, cursori `ConversationListCursor` (`l1.…`) e `MessageCursor` (`m1.…`) |
| Persistenza | `Tao.Infrastructure/PostgresConversationStore.cs`, migrazione `0010_conversations.sql`, voci in `PersonalTableRegistry` |
| API | `Tao.Api/ConversationEndpoints.cs` (`MapTaoConversations()`) |

**Schema** (`0010_conversations.sql`, append-only; allarga anche `ck_consent_purpose` con tutte le finalità finora accettate più
`assistant.conversations`, e un test confronta l'elenco del dominio con il CHECK dello schema):

- `conversations`: `id`, `tenant_id`, `owner_sub`, `sealed_title` (bytea), `created_at`, `updated_at`, `message_count`
  (0–500). `updated_at` è l'ora dell'**ultima riga**: una rinomina non la sposta, quindi non allunga la scadenza.
- `conversation_messages`: `id`, `conversation_id`, `tenant_id`, `owner_sub`, `seq` (1–500, unico per conversazione), `role`,
  `provenance` (con un CHECK che le tiene coerenti), `agent_id`, `sealed_text`, `created_at`. Una riga non si modifica mai:
  il ruolo dell'API ha solo `SELECT`, `INSERT` e `DELETE`.
- Chiave esterna **composita** `(conversation_id, tenant_id, owner_sub)` → `conversations`, con `ON DELETE CASCADE`: i controlli
  di chiave esterna aggirano RLS, e con una chiave semplice un utente potrebbe aggiungere righe a una conversazione altrui.
- FORCE RLS su `tenant_id`/`owner_sub` letti dai GUC di `PostgresActorScope`; sigillatura con `IEnvelopeEncryption` (finalità
  `conversation.title` e `conversation.message`, AAD = tenant + proprietario + finalità + id della riga); nessun fallback in chiaro.

**Consenso e atomicità.** Il servizio chiede `IConsentGuard` (sorgente `assistant`, finalità `assistant.conversations`) a ogni
chiamata tranne le cancellazioni, **dopo** aver validato l'input. Ogni scrittura lo ricontrolla nella propria transazione:
lock dell'attore (lo stesso di consensi, export e cancellazione) e `FOR SHARE` sul grant. La revoca prende lo stesso lock e,
nella stessa transazione, cancella tutte le conversazioni dell'attore: ciò che nasce nello stesso istante o è già cancellato o
viene rifiutato con `conversations_consent_required`. Quali tabelle spariscono alla revoca lo dichiara il registro
(`ErasedWhenRevoked`); un rinnovo del grant non è una revoca. Revocare un grant con un'altra sorgente non cancella nulla.

**Numerazione e limiti.** `seq` si assegna con un solo `UPDATE conversations SET message_count = message_count + 1 … WHERE
message_count < 500 RETURNING message_count`: blocca la riga della conversazione, quindi due righe aggiunte insieme prendono due
numeri diversi e il limite fa parte della condizione, non di un controllo precedente (`UNIQUE (conversation_id, seq)` e il CHECK
di `message_count` sono la rete di sicurezza). Il limite di 50 conversazioni si conta sotto il lock dell'attore.

**Scadenza.** Una conversazione la cui ultima riga ha più di 90 giorni **non esiste più** per l'utente (non si elenca, non si apre,
non si scrive, non conta per il limite) anche prima della pulizia; la rimuove `tao_purge_stale_conversations(batch, giorni)`
(ruolo `tao_retention`, `SECURITY DEFINER`, lotti `SKIP LOCKED`), chiamata ogni 15 minuti dal job di retention con 90. Le righe
vanno con la conversazione (cascata). La finestra è un argomento della funzione, non una costante della funzione.

**Validazione** (`ConversationRules`; nessuna scansione a tempo, nessun rifiuto di link o indirizzi: è testo dell'utente):

- Testo: non vuoto (non solo spazi), al massimo 4000 caratteri **UTF-16** (come `String.length` in JavaScript), invariato
  (nessun trim). Sono rifiutati i caratteri di controllo (`\r` compreso), i separatori di riga e paragrafo, i caratteri di
  formattazione invisibili (zero width space, bidirezionali, tag, BOM), quelli a uso privato e le surrogate spaiate: stessa regola
  del testo non fidato delle carte, **con due eccezioni** per la chat, `\n` e `\t` consentiti, e il joiner/non-joiner a larghezza
  zero (U+200D, U+200C), senza i quali non si scrivono il persiano, le scritture indiche e molte sequenze emoji.
- Ruolo e provenienza: `user` ↔ `user`; `assistant` ↔ `script` | `ai` | `agent`; ogni altra combinazione, anche con maiuscole, è
  `invalid_message`. `agentId`, se c'è, è uno slug (`^[a-z][a-z0-9-]{1,40}$`, come gli id degli agenti), con qualunque provenienza.
- Titolo: tolti gli spazi ai lati, 1–80 caratteri, su una riga, senza caratteri di controllo o invisibili. In creazione un titolo
  assente, nullo o fatto di soli spazi diventa «Conversazione»; in `PATCH` un titolo vuoto è `invalid_title`.

**Forme e codici.** Come nel contratto, con questi dettagli:

- `agentId` manca dal JSON quando non c'è (non è `null`); `next` c'è sempre, `null` se non c'è altro.
- `limit` fuori da 1–100 o non numerico, e un cursore non valido (o di un altro elenco), sono **400 `invalid_page`**.
- Un id che non è un UUID è **404 `conversation_not_found`** (per le cancellazioni resta 204). Il corpo del 404 è identico per
  una conversazione inesistente e per una di un altro utente o tenant.
- Un corpo non JSON, con un tipo sbagliato (per esempio `"role": 5`) o che non è un oggetto è un 400 del framework, senza codice;
  un `Content-Type` diverso da JSON è 415 e un corpo oltre i 64 KiB è 413 (i limiti di `/api/v1`, uguali per tutti).
- `POST` risponde `201` con `Location: /api/v1/conversations/{id}` (per le righe, quella della conversazione).
- Il browser da un'altra origine (Pages → API) può usare `PATCH`: è stato aggiunto ai metodi CORS.
- Rate limit per attore e per tenant: quelli di `/api/v1`, nessuno specifico.

**Export e cancellazione.** L'export (`GET /api/v1/privacy/export`) ha due liste, `conversations` (id, titolo, date, numero di
righe) e `conversationMessages` (id, `conversationId`, `seq`, ruolo, provenienza, `agentId`, testo, data), con titoli e testi
**decifrati** (solo per l'utente stesso, come note e promemoria). La cancellazione dell'account le rimuove e la ricevuta ha il
contatore `deletedConversations` (le conversazioni, non le righe).

**Log.** Nessun titolo né testo arriva ai log: gli errori hanno codici fissi e il servizio non registra nulla di ciò che riceve (un
test cattura ogni messaggio di log durante richieste valide, rifiutate e non autorizzate).

**Cosa non fa.** Non manda nulla al modello, non costruisce profili, non salva il contenuto dei widget né delle carte, non usa le
righe altrove (#282 avrà il suo consenso), non cifra la provenienza né l'agente (non sono sensibili) e non è un backup: con il
consenso scaduto i dati restano nascosti (403) fino alla scadenza dei 90 giorni o alla cancellazione.

**Prove** (PostgreSQL reale, ruolo API con FORCE RLS, ruolo `tao_retention`): `ConversationPersistenceTests` (sigillatura e AAD,
accesso tra utenti e tra tenant anche a livello di database, numerazione e limiti sotto concorrenza, paginazione, export,
cancellazione, retention con il tempo invecchiato dall'amministratore, revoca anche in corsa con le scritture),
`ApiConversationTests` (consenso, forme, codici, 404 indistinguibile, `no-store`, limiti del corpo, log, export, ricevuta, revoca),
`ConsentPurposeSchemaTests` (dominio contro CHECK), più i test di dominio `ConversationRulesTests`, `ConversationServiceTests`
e `ConversationConsentTests`.

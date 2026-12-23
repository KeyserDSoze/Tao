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

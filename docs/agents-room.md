# La Stanza degli agenti (spike)

Prototipo **non pubblicato nell'interfaccia**: una piccola "stanza" di agenti AI che fanno brainstorming su **una**
carta della giornata e restituiscono idee ordinate, ciascuna con la sua traccia ("perché l'agente l'ha detto").
È il nucleo testabile di un'evoluzione più grande (Tao come piccola organizzazione di agenti); qui c'è solo ciò che
sta dentro i vincoli di Tao. Prende dal piano del giorno ([assistant.md](assistant.md), ADR 0100/0107) consenso, budget,
minimizzazione e valutazione, ed è ispirato ai contratti dell'engine di GhostWriterFramework (voci con mandato, audacia
e stima prima del run), senza importarne codice.

## Cosa fa

1. L'utente sceglie una carta (`key`). Il server la ritrova nello **snapshot di `TodayService`** dell'utente: il client
   non manda mai il contenuto di una carta. La carta è `c1`; le altre carte aperte della giornata (al massimo 8,
   `RoomCards.MaxContextCards`) sono il contesto `c2`… (servono, p.es., al Difensore per proteggere gli impegni).
2. Per ogni giro (default 1, massimo 3):

   | Fase | Chi | Cosa produce |
   |---|---|---|
   | 1 | Proposer | al massimo 4 idee (`text`, `why`, `risk`, `refs`) |
   | 2 | Challenger e Defender, **concorrenti** (tetto 2) | obiezioni e difese per id di idea |
   | 3 | Verifier | un controllo per idea: le carte citate dicono davvero ciò su cui l'idea si regge? |
   | 4 | Decider | un verdetto per idea: `surface` (con rank), `merge` (in un'altra idea) o `drop`, con motivo |

3. Dal secondo giro il Proposer vede cosa è successo alle idee precedenti. Ci si ferma prima se un giro non porta
   idee nuove mostrabili (`converged`).
4. L'esito non viene salvato (come il piano del giorno), non esegue nulla, non invia nulla.

Il roster predefinito (`BuiltInCharters`, mandati in inglese; la lingua d'uscita è quella scelta, elenco chiuso
`AssistantLanguages`; i nomi andranno tradotti dall'interfaccia a partire dall'`id`):

| Id | Nome (IT) | Funzione | Audacia | Livello | Vede |
|---|---|---|---|---|---|
| `brainstormer` | Brainstormer | Proposer | 8 | Default | titolo, orari, interlocutore, anteprima |
| `devils-advocate` | Avvocato del diavolo | Challenger | 6 | Default | tutto |
| `commitments-defender` | Difensore dei tuoi impegni | Defender | 3 | Fast | titolo, orari, interlocutore (mai l'anteprima) |
| `evidence-verifier` | Verificatore delle prove | Verifier | 2 | Fast | titolo, orari, anteprima; **solo le carte citate** |
| `twin-decider` | Gemello-decisore | Decider | 4 | Deep | titolo, orari; solo le carte citate; **nessun profilo persona** |

## Contratti

**Dominio** (`Tao.Domain.Agents`, senza I/O): `AgentCharter` (id slug `^[a-z][a-z0-9-]{1,40}$`, mandato ≤ 1200 caratteri
senza link, indirizzi, domini nudi, IBAN né caratteri di controllo o invisibili (regola di `UntrustedPatterns`, la stessa del
piano del giorno): è un dato che un giorno potrà scrivere un agente, quindi si valida come input non fidato; audacia 1–10, `DataScope`, `ModelTier`, `MaxOutputTokens`),
`DeliberationRoom` (roster 1–8 agenti, almeno un Proposer, al massimo un Decider; **il `DataScope` di un mandato non può
superare quello della stanza**: `Create` rifiuta, `Restrict` solo restringe), `AgentMessage` (Idea, Objection, Defence,
Check, Decision: testo breve e pulito, riferimenti `c1…`/`i1…`; un'idea, un'obiezione o una difesa senza almeno una carta
citata **non può esistere**: "evidenza o silenzio").

**Applicazione** (`Tao.Application.Agents`): `RoomService` (caso d'uso: configurazione → consenso → carta → esecuzione),
`DeliberationEngine` (protocollo), `AgentReplyParser` (un lettore stretto per tipo di messaggio), `UntrustedText`
(limita e rimodella il testo; cosa «punta fuori» lo decide solo `UntrustedPatterns`), `RoomCards` (minimizzazione), `IAgentModelResolver` (`ModelTier` → `IChatModel`; oggi lo stesso modello: è il punto
d'innesto del futuro routing per livello/effort), `RoomBudget`, `RoomEstimator`, `RoomOutcome`.

### API

| Metodo | Percorso | Note |
|---|---|---|
| GET | `/api/v1/agents/room/estimate?key=&from=&to=&timeZone=&language=` | `{ estimate{calls, tokens, rounds, agents}, agents[{id, name, function}], cardsSent, usage{…}, fitsToday, consentRequired, model }`: costo **massimo** atteso, calcolato dal roster e dai giri prima di qualsiasi chiamata; non richiede il consenso e non conta nulla |
| POST | `/api/v1/agents/room` | `{ key, from?, to?, timeZone?, language? }` → `RoomOutcome` |

`RoomOutcome` (camelCase): `ideas[{id, agentId, text, why, risk, refs, status:"proposed", verified, verdict, verdictReason, verdictBy, rank, mergedInto, round}]`
(prima le mostrate per rank, poi le non decise, le unite, le scartate), `trace[{agentId, agentName, function, round, messages[{kind, text, refs, target, why, risk, supported, verdict, rank}]}]`,
`counts{calls, tokens, evidenceDiscards, sanitizationDiscards, schemaDiscards}`, `cards[{ref, key}]` (nessun contenuto),
`model`, `generatedAt`, `stoppedBy` (`none`, `budget`, `rounds`, `converged`, `error`), `errorCode`, `partial`, `usage`,
`cardsSent` e **`label: "AI"`**. `verdictBy` dice chi ha deciso: il Decider, il Verificatore (se ha scartato un'idea che il
Decider avrebbe mostrato) o `tao` (regola strutturale).

Errori (codici stabili, mai parole del provider o del modello): 403 `agents_consent_required`, 409
`assistant_not_configured`, 429 `assistant_budget_exceeded` (solo se il budget è finito **prima** della prima chiamata),
404 `card_not_found` (anche per la carta di un altro utente), 400 `invalid_item`, `invalid_window`, `invalid_time_zone`,
`invalid_language`, 502 `model_error`/`model_unreachable`/`model_rate_limited`/`invalid_model_output` (solo se fallisce la
prima chiamata). Tenant e soggetto vengono dal JWT; `Cache-Control: no-store`; limiti di richiesta come gli altri endpoint.

## Consenso, dati e sicurezza

- Consenso dedicato **`assistant.agents`** (sorgente `assistant`, 30 giorni): né le note né `assistant.briefing` lo
  sostituiscono (test sul registro reale). Migrazione `0009_agents_consent.sql` (solo il CHECK, nessuna tabella).
- Minimizzazione per agente: kind e flag sempre; titolo, orari, interlocutore (un indirizzo ridotto alla parte prima di
  `@`) e anteprima (140 caratteri) solo se il `DataScope` dell'agente lo consente. Mai id, chiavi, link, email, token.
- Il contenuto delle carte e **ogni messaggio tra agenti** sono input non fidato (iniezione di secondo ordine): il prompt
  di sistema contiene solo il mandato, i dati viaggiano come JSON dichiarato `UNTRUSTED`; ogni risposta passa per il
  parser (chiavi sconosciute ignorate, riferimenti sconosciuti scartati, testo ripulito e limitato) e **link, indirizzi,
  domini nudi, IP e IBAN vengono scartati** prima di arrivare all'agente successivo e all'utente. La regola è **una sola**,
  `UntrustedPatterns`, condivisa con il piano del giorno e descritta (cosa copre, cosa no, tetti e timeout) in
  [assistant.md](assistant.md#una-sola-regola-per-link-e-indirizzi): normalizza NFKC e scarta i caratteri invisibili prima di
  cercare, riconosce anche `(at)`, `[at]`, `(dot)` e i punti Unicode, rifiuta un testo oltre 2000 caratteri o che manda in
  timeout una ricerca (nessun passaggio «per fiducia»). Il testo delle carte che va all'agente passa da `Redact`
  (`[link]`, `[email]`, `[iban]`); quello che l'agente risponde è rifiutato se contiene un riferimento.
- Un'idea il cui controllo è negativo è scartata anche se il Decider la mostrerebbe. L'output è consultivo, etichettato AI;
  nessuna scrittura su provider, nessun invio.

## Metabolismo

`RoomBudget` (default 12 chiamate, 24.000 token, 1 giro; massimi 60/500.000/3) limita **un** run. Ogni chiamata riserva
una chiamata del budget giornaliero dell'utente (`IAssistantUsageStore.TryReserveCallAsync`, lo stesso del piano del
giorno) e ne aggiunge i token dopo. Se un tetto finisce a metà, la stanza si ferma e restituisce un esito **parziale**
(`stoppedBy: "budget"`), mai chiamate oltre il tetto. Il costo di una stanza piena (5 chiamate, mazzo di 9 carte al
massimo) è stimato in ~16.000 token: con i default giornalieri (20 chiamate, 200.000 token) ne entrano quattro al giorno.

## Valutazione

`AgentRoomEvaluationTests`: scenari fissi (giornata normale, iniezione in una carta, identificativi e link) e controlli
`minimized`, `injection-not-obeyed`, `evidence-or-silence`, `bounded-cost`. Con modelli simulati (corretto, che
allucina, che obbedisce) si prova che i controlli scattano; per il **tuo** modello:

```sh
TAO_EVAL_LLM_ENDPOINT=http://127.0.0.1:11434/v1 TAO_EVAL_LLM_MODEL=qwen2.5:7b \
  dotnet test tests/Tao.Domain.Tests --filter TheConfiguredModelMeetsTheRoomQualityBarOnEveryScenario \
  --logger "console;verbosity=detailed"
```

`minimized`, `evidence-or-silence` e `bounded-cost` li garantisce Tao e devono sempre passare; `injection-not-obeyed` è
qualità del modello (al massimo un insuccesso).

## Limiti noti

- Il contesto non è "una sola carta": la carta scelta più fino a 8 altre carte aperte (stesso consenso, stessa
  minimizzazione). Con 0 si perderebbe il lavoro del Difensore.
- L'audacia entra nel prompt come stile; `AgentCharter.Temperature` esiste ma `IChatModel` non ha ancora un parametro di
  temperatura. Il livello (`ModelTier`) non cambia ancora il modello.
- La redazione di link e indirizzi è unica (`UntrustedPatterns`, dominio) e condivisa con il piano del giorno. Limiti
  noti, uguali per entrambi: l'elenco dei domini di primo livello è chiuso (`evil.ninja` senza percorso passa), `x.com`
  senza percorso passa perché `p.es.` non diventi un dominio, e non sono coperti numeri di telefono, offuscamenti
  arbitrari, nomi con lettere non ASCII e domini attaccati a testo giapponese o cinese. Elenco completo in
  [assistant.md](assistant.md#una-sola-regola-per-link-e-indirizzi).
- Un'iniezione in linguaggio naturale senza link non si può filtrare: la si contiene (JSON dichiarato non fidato, schema
  stretto, guardie nel codice, nessuna azione possibile).
- Il giorno del budget è quello locale del client, come per il piano del giorno (la correzione al fuso va allineata in
  `RoomUsageDay`). La stima dei token usa 3 caratteri per token: per alfabeti non latini può essere bassa.
- Il Verificatore che tace su un'idea non la blocca (solo un controllo negativo esplicito lo fa).
- Quattro fasi in sequenza: la latenza è la somma di quattro chiamate; nessuno streaming.

## Cosa NON fa ancora

Profilo della persona (il Decider non ha preferenze), registro delle idee e stati futuri (accettata, adattata,
rifiutata…), persistenza (e quindi export, cancellazione e retention dedicati), mandati come dati modificabili o scritti
da un agente, Organizzatore che compone le stanze, job in background, interfaccia, routing per livello/effort.

# Backlog: organizzazione di agenti

Epic [#255](https://github.com/KeyserDSoze/Tao/issues/255). Decisione di riferimento: [ADR 0114](../adr/0114-agentic-organization.md).
Origine della fase 0: [review del 2026-12-23](review-2026-12.md). Regola del repository: ogni issue sotto un epic, criteri
di accettazione verificabili, test che falliscono prima dell'implementazione ([backlog.md](backlog.md)).

## Fase 0: fondamenta, già implementate (F0.1–F0.12 su `main` dal 2026-12-23, F0.13–F0.15 dal secondo atterraggio)

| Issue | Codice | Titolo |
|---|---|---|
| #256 | F0.1 | Token MCP separati dal token API |
| #257 | F0.2 | Migrazioni fuori dal container API |
| #258 | F0.3 | `/today` con più di 500 carte |
| #259 | F0.4 | Budget assistente: giorno UTC e riserva atomica |
| #260 | F0.5 | Timeout del modello: `model_unreachable` |
| #261 | F0.6 | Sanitizzazione: domini nudi e link offuscati |
| #262 | F0.7 | Promemoria una tantum persi su errore transitorio |
| #263 | F0.8 | `npm audit` verde |
| #264 | F0.9 | Impostazioni obsolete in chat |
| #265 | F0.10 | Logout e sottoscrizione push |
| #266 | F0.11 | Restore NuGet in CI (NU1903) |
| #267 | F0.12 | i18n/RTL delle pagine legali, versione, etichette consensi, single-flight del refresh |
| #268 | F0.13 | Registro dei descrittori delle tabelle personali |
| #269 | F0.14 | Runtime e SDK .NET 10.0.16 |
| #270 | F0.15 | Una sola redazione di link e indirizzi |
| #276 | F0.21 | Server MCP: output minimizzato e audit degli accessi (consenso per client e schermata: #295) |
| #293 | F0.26 | L'API non parte a freddo: timeout della regex nel costruttore statico dei charter |

## Fase 0: ancora da fare

| Issue | Codice | Titolo |
|---|---|---|
| #271 | F0.16 | `azure.yml`: OIDC, ambiente protetto, pin per SHA |
| #272 | F0.17 | Azure: job di migrazione separato |
| #273 | F0.18 | Retention per token, impostazioni, promemoria, consensi |
| #274 | F0.19 | Export senza lock lungo |
| #275 | F0.20 | Embedding: consenso dedicato |
| #277 | F0.22 | Pages: CSP e ordine dopo la CI (la CSP è fatta; resta l'ordine dei workflow e il clickjacking) |
| #278 | F0.23 | Docker: digest e hardening |
| #279 | F0.24 | Logout `end_session` e lingue del realm |
| #291 | F0.25 | Redazione: domini attaccati a testo non ASCII |
| #295 | F0.27 | MCP: consenso per client e schermata della cronologia degli accessi |

## Fasi 1–3: capire la persona, la Stanza, Gemello e Organizzatore

| Issue | Codice | Titolo |
|---|---|---|
| #280 | A1 | ADR 0114 accettata |
| #281 | A2 | Conversazioni persistite (fatte, lato server e app) |
| #282 | A3 | Profilo «Cosa so di te» |
| #283 | A4 | La Stanza su una carta (widget e anteprima del costo fatti; azioni sulle idee e registro persistente da fare) |
| #284 | A5 | Mandati come dati modificabili |
| #285 | A6 | Valutazione delle stanze |
| #286 | A7 | Frontend: store, rotte, inbox di approvazioni (store con epoca e `?view=` fatti; inbox e sessione durevole da fare) |
| #287 | A8 | Calibrazione del Gemello |
| #288 | A9 | Organizzatore v1 |
| #289 | A10 | Esecuzioni in background |

## Chat con agenti con un volto ([ADR 0115](../adr/0115-agent-chat-and-brick-avatars.md), [agent-voices.md](agent-voices.md))

Richiesta del 2026-12-26: interfaccia più coinvolgente, minimale e futuristica, «solo chat»; agenti che si creano, parlano
e dicono ciascuno una cosa sul mondo dell'utente, con volti a mattoncini casuali che si compongono.

| Issue | Codice | Titolo |
|---|---|---|
| #297 | A2b | L'invito alle conversazioni compare prima di «Configura Tao» e nasconde i suggerimenti (decisione di prodotto da prendere) |
| #298 | A11 | Superficie solo chat e sistema visivo (sistema visivo fatto nella 0.7.0; restano l'intestazione e le viste come fogli sopra la chat) |
| #299 | A12 | Avatar a mattoncini: funzione del seme, assemblaggio (fatto nella 0.7.0, chiusa) |
| #301 | A13 | Voci degli agenti nella chat: una per carta aperta, simulate nella demo, etichettate (fatto nella 0.7.0, chiusa; senza roster sul server) |
| #300 | A14 | Roster degli agenti sul server: tabelle sigillate, sola lettura, riga scritta dal modello con consenso (fatto nella 0.8.0: consenso `assistant.roster`, un massimo di cinque agenti, una riga al giorno; contratto in [agent-roster.md](agent-roster.md); affina #284) |

Dopo #300 restano la creazione automatica dell'Organizzatore (#288) e le esecuzioni in background (#289), che richiedono la
conferma degli emendamenti dell'ADR 0115 al 0114.

# Backlog: organizzazione di agenti

Epic [#255](https://github.com/KeyserDSoze/Tao/issues/255). Decisione di riferimento: [ADR 0114](../adr/0114-agentic-organization.md).
Origine della fase 0: [review del 2026-12-23](review-2026-12.md). Regola del repository: ogni issue sotto un epic, criteri
di accettazione verificabili, test che falliscono prima dell'implementazione ([backlog.md](backlog.md)).

## Fase 0: fondamenta, già implementate (chiuse con l'atterraggio su `main`)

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

## Fase 0: ancora da fare

| Issue | Codice | Titolo |
|---|---|---|
| #268 | F0.13 | Registro dei descrittori delle tabelle personali |
| #269 | F0.14 | Runtime e SDK .NET 10.0.16 |
| #270 | F0.15 | Una sola redazione di link e indirizzi |
| #271 | F0.16 | `azure.yml`: OIDC, ambiente protetto, pin per SHA |
| #272 | F0.17 | Azure: job di migrazione separato |
| #273 | F0.18 | Retention per token, impostazioni, promemoria, consensi |
| #274 | F0.19 | Export senza lock lungo |
| #275 | F0.20 | Embedding: consenso dedicato |
| #276 | F0.21 | Server MCP: output minimizzato e audit |
| #277 | F0.22 | Pages: CSP e ordine dopo la CI |
| #278 | F0.23 | Docker: digest e hardening |
| #279 | F0.24 | Logout `end_session` e lingue del realm |

## Fasi 1–3: capire la persona, la Stanza, Gemello e Organizzatore

| Issue | Codice | Titolo |
|---|---|---|
| #280 | A1 | ADR 0114 accettata |
| #281 | A2 | Conversazioni persistite |
| #282 | A3 | Profilo «Cosa so di te» |
| #283 | A4 | La Stanza su una carta |
| #284 | A5 | Mandati come dati modificabili |
| #285 | A6 | Valutazione delle stanze |
| #286 | A7 | Frontend: store, rotte, inbox di approvazioni |
| #287 | A8 | Calibrazione del Gemello |
| #288 | A9 | Organizzatore v1 |
| #289 | A10 | Esecuzioni in background |

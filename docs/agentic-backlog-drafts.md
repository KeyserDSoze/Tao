# Bozze di epic e issue: organizzazione di agenti

Non sono ancora su GitHub (`gh` non è autenticato su questo computer). Numeri `#TBD` da assegnare alla creazione.
Regola del repository: ogni issue sotto un epic, criteri di accettazione verificabili, test che falliscono prima
dell'implementazione ([backlog.md](backlog.md)). Decisione di riferimento: [ADR 0114](../adr/0114-agentic-organization.md).

## Epic #TBD — Organizzazione di agenti (release R2→R3)

Tao capisce la persona, genera agenti che brainstormano sugli eventi dell'utente e propone da sé come riorganizzarsi,
sotto approvazione. Riallinea sotto di sé gli epic #227 (memoria giornaliera), #228 (flussi di business) e #229 (stile
comunicativo); dipende da #240 (token MCP separati).

Criterio di uscita: una settimana d'uso reale con una stanza avviata da una carta, un profilo confermato dall'utente,
calibrazione del Gemello visibile, tutte le tabelle nuove con test su PostgreSQL reale (incluso accesso cross-actor).

## Fase 0 — Fondamenta (dalla review del 2026-12-23, [review-2026-12.md](review-2026-12.md))

| Bozza | Titolo | Criteri di accettazione (estratto) |
|---|---|---|
| F0.1 | Token MCP separati dal token API | un token solo-MCP riceve 403 su consents, settings, today/decisions, privacy/erase e export; 200 su `/api/v1/mcp`; il token del web client non cambia; test su tutte le rotte sensibili |
| F0.2 | Migrazioni fuori dal container API | a runtime l'API non riceve la password del superuser; servizio one-shot `migrate`; `PostgresRuntimeGuard` ancora verificato; smoke dello stack |
| F0.3 | `/today` con più di 500 carte | nessun 500 con 1200 carte, decisioni lette a blocchi; test su PostgreSQL reale |
| F0.4 | Budget assistente: giorno UTC, controllo atomico dei token | nessun aggiramento col `timeZone`; test del confine di giorno; docs/assistant.md e ADR 0107 aggiornati |
| F0.5 | Timeout del modello → `model_unreachable` | nessun 500; la cancellazione del chiamante continua a propagarsi |
| F0.6 | Sanitizzazione: domini nudi e offuscamenti | `evil.com/login`, `hxxp`, `[.]` rimossi in ingresso e in uscita senza falsi positivi su orari, versioni e sigle |
| F0.7 | Promemoria una tantum su errore transitorio | su 429/5xx/timeout il promemoria viene ritentato entro la finestra; log senza contenuti |
| F0.8 | `npm audit` verde | `npm audit --audit-level=high` esce 0 senza `--force`; CI non indebolita |
| F0.9 | Stato delle impostazioni obsoleto in chat | una delega revocata non torna attiva dopo «Collega ora»; test Vitest |
| F0.10 | Logout e sottoscrizione push | dopo il logout il dispositivo non riceve push dell'utente precedente |
| F0.11 | Registro dei descrittori delle tabelle personali | tabella, export, erase, retention e grant in un solo posto; un test scansiona lo schema e fallisce per una tabella con `tenant_id` assente dal registro |
| F0.12 | `azure.yml`: OIDC federato, ambiente protetto, pin per SHA | azione manuale dell'operatore e della sottoscrizione Azure; nessun Owner con segreto a lunga vita |

## Fase 1 — Capire la persona

| Bozza | Titolo | Criteri di accettazione (estratto) |
|---|---|---|
| A1 | ADR 0114 accettata | decisioni aperte chiuse (retention del profilo, cache eventi, inbox) |
| A2 | Conversazioni persistite | consenso `assistant.conversations`; messaggi sigillati, FORCE RLS, export, erase, retention; il cambio di lingua non azzera la chat; test cross-actor |
| A3 | Profilo «Cosa so di te» | consenso `assistant.profile`; affermazioni con prove, confidenza, stato; vista per vedere, modificare, confermare, cancellare; revoca del consenso cancella; esclusioni di categoria con test; nessun profilo di terzi |

## Fase 2 — La Stanza

| Bozza | Titolo | Criteri di accettazione (estratto) |
|---|---|---|
| A4 | La Stanza su una carta (da spike a funzione) | consenso `assistant.agents`; endpoint senza contenuto dal client; evidenza o silenzio; esito parziale a budget finito; etichetta AI; anteprima del costo; registro delle idee persistente con stato e storia |
| A5 | Mandati come dati | roster modificabile dall'utente; validazione del mandato come testo non fidato; il perimetro non si allarga mai |
| A6 | Valutazione delle stanze | scenari fissi (normale, iniezione tra agenti, evidenza mancante, costo limitato) come ADR 0107, anche con `TAO_EVAL_LLM_*` in locale |
| A7 | Frontend: store della conversazione, routing delle viste, inbox di approvazioni | deep link a una proposta; token e sessione durevole per aprire un'approvazione da notifica; widget agente con provenienza |

## Fase 3 — Gemello e Organizzatore

| Bozza | Titolo | Criteri di accettazione (estratto) |
|---|---|---|
| A8 | Calibrazione del Gemello | previsione registrata prima della scelta e confrontata dopo; punteggio visibile; nessun gradino di autonomia senza soglia e consenso |
| A9 | Organizzatore v1 | `OrgChangeSet` versionati e reversibili; solo proposte; modalità ombra contro la stanza-seme; tetto agli agenti e al costo; privilegio solo restringibile |
| A10 | Esecuzioni in background | amendment all'ADR 0114 e tabella `agent_runs` con claim `SECURITY DEFINER` sul modello dei promemoria; consenso ricontrollato a ogni run |

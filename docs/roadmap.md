# Roadmap

Il backlog operativo è su GitHub (epic #221–#230); qui la sequenza e il perché.

## R1 — Prima release on-prem (in corso)

Obiettivo: usare Tao ogni mattina sul proprio server per smistare la giornata di lavoro.

| Epic | Stato |
|---|---|
| #221 Installazione on-prem: gateway, Keycloak, Cloudflare Tunnel, backup | gateway, setup, accesso Google/Microsoft (ADR 0104, 0105), backup, ripristino e aggiornamento fatti (prova su PostgreSQL reale) |
| #222 Connettori Microsoft 365 e Google Workspace | lettura con paginazione limitata, nomi dei contatti risolti dalla stessa lettura, completamento task, account multipli e deleghe per account fatti; delta/webhook e rubrica sono scelte da prendere (ADR 0108), CRM da fare |
| #223 Deck "Oggi" | fatto, dentro la chat iniziale con configurazione guidata; annulla, scorciatoie da tastiera e coda per domani fatti (ADR 0106) |
| #224 Piano del giorno (AI) | prima versione, budget giornaliero per utente e valutazione ripetibile del modello fatti (ADR 0107) |

Criterio di uscita: una settimana d'uso reale con almeno un account collegato, backup provato,
nessun dato personale nei log, test verdi in CI.

Pronto per la messa online (ADR 0109): `docker/preflight.sh`, `docker/smoke.sh`, log senza query string,
profilo `tunnel` e backup pianificato. Mancano la settimana d'uso reale e una CI verde (le Actions di
GitHub non girano).

## R2 — Assistente sempre con te

| Epic | Idea |
|---|---|
| #225 Voce in cuffia | ascoltare le carte e smistarle a voce mentre corri, push-to-talk |
| #226 Ping e notifiche | promemoria e carte urgenti con quiet hours |
| #227 Memoria giornaliera | diario da mail, chat, Teams, transcript, CRM con consenso e retention |
| #228 Flussi di business | logiche spiegate dall'utente che generano pre-azioni e azioni confermate |
| #229 Stile comunicativo | profilo opt-in, modificabile, per bozze nel tuo tono (mai diagnosi) |
| #239 Integrazioni | catalogo, server MCP (senza autenticazione, chiave, OAuth), API dirette e WhatsApp; «cosa posso allacciare?» in chat (ADR 0111, [studio](integrations.md)) |
| #240 IdP e MCP di Tao | server MCP di sola lettura su `/api/v1/mcp` (consenso `mcp.access`), poi identity provider OpenIddict solo social che sostituisce Keycloak, DCR e consenso per client (ADR 0112) |
| #248 App e promemoria | PWA installabile, versione e aggiornamenti con note di rilascio, promemoria come notifiche push (ADR 0113) |
| #255 Organizzazione di agenti | profilo della persona, stanze di agenti che brainstormano sugli eventi, Gemello calibrato, Organizzatore che propone la propria riorganizzazione; riallinea #227, #228, #229 ([ADR 0114](../adr/0114-agentic-organization.md), [idea](agentic-organization.md)); agenti con un volto nella chat, avatar a mattoncini e roster che cresce da solo ([ADR 0115](../adr/0115-agent-chat-and-brick-avatars.md), [agent-voices](agent-voices.md); la 0.7.0 ha la parte solo-app, la 0.8.0 il roster sul server con consenso proprio: [agent-roster](agent-roster.md)) |

## R3 — Ovunque

| Epic | Idea |
|---|---|
| #230 Desktop e mobile | dashboard completa, client Mac/Windows, app iOS/Android |

## Principi che non cambiano

- Lettura prima della scrittura; ogni azione su un'app esterna è confermata e registrata.
- Consenso per scopo, minimizzazione, export e cancellazione per ogni nuovo dato.
- L'AI propone, l'utente decide; l'output AI è sempre etichettato.
- Test reali (PostgreSQL, browser) prima di dichiarare una funzione pronta.

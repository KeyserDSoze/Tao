# Conservazione e pulizia automatica

| Tabella | Scadenza | Calcolo |
|---|---|---|
| `memory_entries` | 30 giorni | da `received_at` (orario del server); un retry idempotente non la estende |
| `triage_decisions` | 30 giorni | dall'ultima decisione sulla carta |
| `connector_actions` | 180 giorni | dalla richiesta dell'azione |
| `assistant_usage` | 35 giorni | dal giorno del contatore (solo chiamate e token, mai testi) |
| `mcp_access_audit` | 180 giorni | dalla chiamata allo strumento MCP; finestra configurabile con `Mcp:AuditRetentionDays` (da 30 a 1095, solo per le righe nuove); nessun contenuto, solo strumento, client, numero di elementi ed esito |
| `connector_authorizations` | 10 minuti | dall'avvio del collegamento; consumata al primo uso |
| `reminders` | 30 giorni | solo i promemoria una tantum già eseguiti, dalla creazione; quelli ricorrenti o ancora da eseguire restano fino a cancellazione |
| `push_subscriptions` | 5 errori o 120 giorni | 5 invii falliti, oppure 120 giorni senza un invio riuscito |
| `conversations` | 90 giorni | dall'ultima riga (`updated_at`); una rinomina non sposta la scadenza; la finestra è un argomento della funzione di purge |
| `agents` | 90 giorni | dall'ultimo uso (`updated_at`: creazione o riga scritta); la riga se ne va con l'agente; le finestre sono argomenti della funzione di purge |
| `agent_lines` | 30 giorni | dalla scrittura della riga (una sola per agente: la nuova sostituisce la vecchia); se ne va anche con il suo agente (`ON DELETE CASCADE`) |
| `conversation_messages` | con la conversazione | le righe se ne vanno con la loro conversazione (`ON DELETE CASCADE`), non hanno una scadenza propria |

Senza scadenza automatica oggi (restano fino a cancellazione o scollegamento): `consent_grants` (il registro
delle scelte), `connector_accounts` (finché l'account non è scollegato) e `user_settings`. Il registro
`PersonalTableRegistry` (`src/backend/Tao.Infrastructure/PersonalTableRegistry.cs`) dichiara per ogni tabella la
funzione di purge e la finestra, oppure il motivo per cui non c'è.

Le righe scadute non sono più restituite dalle letture anche prima della pulizia (una conversazione oltre i 90
giorni non si elenca, non si apre e non conta per il limite di 50); l'export include quelle ancora presenti con la
loro scadenza.

## Worker

- Gira nel processo API (`RetentionSweepService`): subito all'avvio, poi ogni 15 minuti.
- Usa il ruolo `tao_retention`, distinto da API e migrazioni, che ha **solo** `EXECUTE` sulle sei funzioni
  `SECURITY DEFINER` del registro: `tao_purge_expired_memories(integer)`, `tao_purge_expired_work_state(integer)`,
  `tao_purge_stale_notifications(integer)`, `tao_purge_stale_conversations(integer, integer)`, `tao_purge_stale_agents(integer, integer, integer)` (righe e agenti: prende le due finestre in giorni, il job passa 90 e 30),
  `tao_purge_expired_mcp_audit(integer)` (cinque purge con SQL fisso, lotti 1–500, `FOR UPDATE SKIP LOCKED`: più istanze
  sono sicure; quella delle conversazioni prende anche la finestra in giorni, 1–3650, e il job di pulizia le passa 90) e
  `tao_claim_due_reminders(integer, integer)` (il claim dei promemoria in scadenza,
  che restituisce solo identificativi). All'avvio l'API verifica che il ruolo possa eseguire **tutte** le funzioni
  del registro e non possa leggere né modificare le tabelle personali; verifica anche che il ruolo dell'API non ne
  esegua nessuna.
- I log riportano solo conteggi aggregati.

## Limiti

- La durata di 30 giorni è una scelta di prodotto, non un obbligo normativo: valutala per il tuo uso
  (GDPR art. 5(1)(e)).
- Backup, log dell'host e dati presso i provider seguono le loro regole.
- Se l'API è spenta la pulizia è rimandata, ma le righe scadute restano invisibili.

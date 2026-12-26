# Cifratura a busta (envelope encryption)

## Contratto

- `Tao.Application.IEnvelopeEncryption`: `Seal`, `Open`, `Rewrap` con
  `EncryptionScope(TenantId, OwnerSubject, Purpose, RecordId)`.
- `Tao.Infrastructure.AesGcmEnvelopeEncryption`: AES-256-GCM, DEK casuale per payload, nonce 96 bit,
  tag 128 bit, DEK cifrata con la KEK attiva del key ring.
- **AAD** = tenant, soggetto, scopo e id del record (codificati con lunghezza), con separazione di
  dominio tra dati e wrapping. Un ciphertext usato con un altro scope o un'altra riga non si apre.
- Formato `TAO1`: magic/versione (4 byte), lunghezza e id KEK, nonce e tag del wrapping, DEK cifrata,
  nonce e tag dei dati, ciphertext. Limiti: 1 MiB per payload, 16 chiavi nel ring.

## Scopi in uso

| Scopo | Record | Contenuto |
|---|---|---|
| `memory.payload` | id nota | testo originale, JSON normalizzato, sommario, tag |
| `connector.authorization` | hash dello state OAuth | verifier PKCE |
| `connector.credentials` | id account collegato | token OAuth, scope, identità (id, nome, email) |
| `user.settings` | un record per attore | impostazioni e deleghe della configurazione guidata |
| `reminder.text` | id promemoria | testo del promemoria |
| `push.subscription` | id sottoscrizione | endpoint e chiavi della sottoscrizione Web Push |
| `push.vapid` | chiave del server (`_system`) | chiave VAPID del server: non è un dato personale |
| `conversation.title` | id della conversazione | titolo della conversazione |
| `conversation.message` | id della riga | testo di una riga della chat (provenienza, ruolo e id dell'agente restano in chiaro) |
| `agent.subject` | id dell'agente | la chiave della carta su cui lavora un agente (seme e tipo restano in chiaro: non sono dati personali) |
| `agent.line` | id dell'agente | la riga scritta dal modello per un agente |

Le colonne sigillate sono dichiarate nel registro `PersonalTableRegistry` (`memory_entries.sealed_payload`,
`connector_authorizations.sealed_verifier`, `connector_accounts.sealed_credentials`, `user_settings.sealed_settings`,
`reminders.sealed_text`, `push_subscriptions.sealed_subscription`, `conversations.sealed_title`,
`conversation_messages.sealed_text`, `agents.sealed_subject`, `agent_lines.sealed_text`, `push_settings.sealed_vapid_key`) e gli scopi sono le
costanti di `SealingPurposes`: un test sullo schema fallisce se una colonna `sealed_*` non è dichiarata.

La cronologia degli accessi MCP (`mcp_access_audit`) non ha colonne sigillate: non contiene alcun contenuto personale, solo il nome dello
strumento, l'identificativo del client del token, il numero di elementi, l'esito e le date; i `CHECK` del database rifiutano altro.

Restano in chiaro (servono a indici e RLS): tenant, soggetto, sorgente e id esterno delle note,
timestamp, embedding, provider e id esterno degli account, chiavi delle carte e decisioni, ripetizione, orario e
fuso dei promemoria, hash dell'endpoint e date delle sottoscrizioni, ruolo, provenienza, id dell'agente (uno slug), ordine
e date delle righe di conversazione e il numero di righe di ciascuna.

## Key ring

File JSON montato in sola lettura (`Crypto:KeyRingPath`, in compose `docker/secrets/envelope.keyring.json`):

```json
{ "activeKeyId": "k1", "keys": { "k1": "<base64 di 32 byte casuali>" } }
```

`docker/setup.*` lo genera con `openssl rand -base64 32` / `RandomNumberGenerator`. Senza key ring
l'API non parte. **Fanne il backup separatamente dal database**: senza di esso note e credenziali non
sono recuperabili; insieme al dump del DB, invece, danno accesso a tutto.

## Rotazione

1. Aggiungi una nuova chiave al ring (nuovo id) e impostala come `activeKeyId`: le nuove scritture
   usano la nuova KEK, le vecchie restano leggibili finché la vecchia chiave è nel ring.
2. Esegui `Rewrap` sui record esistenti (cambia solo il wrapping della DEK; il ciphertext resta).
   Uno strumento di rewrap in blocco non è ancora disponibile (epic #222).
3. Rimuovi la vecchia chiave solo quando nessun record e nessun backup ne dipende.

Riferimenti: OWASP [Cryptographic Storage](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html)
e [Key Management](https://cheatsheetseries.owasp.org/cheatsheets/Key_Management_Cheat_Sheet.html) cheat sheet.

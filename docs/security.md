# Sicurezza

Modello: un'installazione personale/di team su un host on-prem, esposta tramite Cloudflare Tunnel.
Questo documento descrive i controlli presenti su `main` e i rischi residui; non è una certificazione.

## Superficie esposta

| Ingresso | Protezione |
|---|---|
| `:59800` (nginx) | legato a `127.0.0.1` di default; header di sicurezza (CSP stretta, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy` con `microphone=(self)` per la dettatura nel browser, camera e geolocalizzazione negate), HSTS solo dietro tunnel HTTPS; console Keycloak `/auth/admin` e realm `master` bloccati (404) |
| `:59801` | console admin Keycloak, solo host |
| `/api/v1/*` | JWT obbligatorio (issuer, audience `tao-api`, firma, scadenza), `sub` e `tenant_id` unici; un token solo-MCP (audience `tao-mcp`) è accettato soltanto su `/api/v1/mcp`, ovunque altrove 403; rate limit per attore e per tenant; budget del body JSON (dimensione, tempo, concorrenza); limiti header Kestrel; `Cache-Control: no-store` |

## Identità e autorizzazione

- Keycloak in modalità produzione, registrazione disattivata, client pubblico `tao-web` con PKCE S256.
- **Accesso solo con Google/Microsoft** (`TAO_SOCIAL_LOGIN`, ADR 0104 e 0105): non esiste una
  password Tao. Con un provider abilitato il browser flow del realm (`tao-social-only-browser`) ha
  solo il redirect al provider scelto dall'app (`kc_idp_hint`): nessun form di login. Il primo
  accesso crea l'utente in Keycloak con l'e-mail del provider e gli accessi successivi lo
  riconoscono. Se l'e-mail appartiene già a un utente, il collegamento di un secondo provider
  richiede una prova (accesso col provider già collegato, o verifica e-mail con SMTP): `trustEmail`
  è disattivato, quindi un'e-mail dichiarata dal provider non basta a prendere un account. Il
  client secret di ogni app serve a Keycloak per riscattare il codice presso il provider; i token ID
  Google sono verificati con le chiavi pubbliche di Google, l'identità Microsoft viene da Graph
  `/me`. `GOOGLE_HOSTED_DOMAIN` limita Google a un dominio Workspace; Microsoft usa il tenant di
  `MICROSOFT_TENANT` (default `organizations`). Senza provider configurati resta il login standard
  di Keycloak. Gli utenti restano solo in Keycloak, nessuna tabella utenti Tao. L'API non cambia:
  accetta solo JWT del realm `tao`.
  `GET /api/login-options` (pubblico) espone solo l'elenco dei provider abilitati.
- **Token MCP separati dai token API** (ADR 0112, Amendment). Un client MCP riceve un token con
  audience `tao-mcp` (configurabile con `Auth:McpAudience`, deve differire da `Auth:Audience`) e
  *non* `tao-api`. L'API lo accetta soltanto su `/api/v1/mcp`: la policy di default di ogni altro
  endpoint (consensi, impostazioni, decisioni, export, cancellazione, …) rifiuta con 403 i token
  che non hanno l'audience `tao-api`. Quindi un client MCP «di sola lettura» non può darsi da solo
  `mcp.access`/`assistant.briefing` né modificare dati. Il token web (`tao-web`, audience `tao-api`)
  continua a funzionare ovunque, MCP compreso. Keycloak: lo scope `tao-mcp-audience` (audience
  `tao-mcp` + `sub` + `tenant_id`) va assegnato al client MCP **al posto di** `tao-api-audience`,
  che non è più uno scope di default del realm (`docker/keycloak/configure.sh` lo toglie anche dai
  realm già installati). Azione manuale: nei client creati a mano prima di questa modifica
  togliere `tao-api-audience` dai default client scope.
- Tenant e soggetto arrivano **solo** dal token validato; nessun parametro li sovrascrive.
- Ogni query passa da `PostgresActorScope` (GUC per transazione) e da **FORCE RLS**; il ruolo
  dell'API non è owner, non ha BYPASSRLS né TRUNCATE (verificato all'avvio). Test su PostgreSQL
  reale coprono l'accesso cross-tenant e cross-utente per ogni tabella.
- **Tre identità PostgreSQL, e l'API ne usa solo due.** `tao` (superuser/owner: migrazioni e
  `GRANT`) è nel solo servizio one-shot `migrate` del compose; il container `api` riceve `tao_app`
  e `tao_retention` e non ha alcuna credenziale che aggirerebbe RLS, quindi un'API compromessa non
  può disattivare FORCE RLS né leggere altre righe. Il container `api` non parte se `migrate`
  fallisce. `POSTGRES_PASSWORD` resta nei soli servizi `db`, `db-bootstrap`, `migrate` e backup/ripristino. Nel cloud Azure
  l'API riceve ancora `Database__MigrationConnectionString` (migra all'avvio): è un rischio
  residuo finché non esiste un job di migrazione separato.

## Segreti e cifratura

- Segreti generati da `docker/setup.*`; `docker/.env` e `docker/secrets/` non sono versionati.
- Busta AES-256-GCM (`TAO1`): DEK casuale per record, KEK dal key ring, AAD = tenant + owner +
  scopo + id riga, quindi un ciphertext spostato in un'altra riga non si apre (test dedicato).
  Sigillati: contenuti delle note, impostazioni e deleghe, verifier PKCE, token OAuth e identità
  degli account collegati, testo dei promemoria, sottoscrizioni push, titoli e righe delle conversazioni.
- I token OAuth non lasciano mai il server: non sono nel browser, nei log o nell'export.

## Conversazioni persistite

- Consenso dedicato `assistant.conversations`, controllato dal server a ogni chiamata tranne le cancellazioni; ogni
  scrittura lo ricontrolla nella propria transazione (lock dell'attore + `FOR SHARE` sul grant), così una revoca,
  che cancella tutte le conversazioni dell'utente sotto lo stesso lock, non può essere scavalcata (test di corsa).
- Titolo e testo sigillati (`conversation.title`, `conversation.message`), AAD con l'id della riga; FORCE RLS; la chiave
  esterna composita `(conversation_id, tenant_id, owner_sub)` impedisce a una riga di puntare a una conversazione di
  un altro attore (i controlli di chiave esterna aggirano RLS: senza, un utente potrebbe scrivere nella chat altrui).
- Una conversazione di un altro utente è un 404 identico a una inesistente. Errori con codici stabili, senza titoli né
  testi; il testo non va nei log (test con un provider di log che cattura tutto). Il testo è validato senza scansioni a
  tempo (la chat dell'utente può contenere link): solo lunghezza e caratteri di controllo o invisibili.
- Nessun invio al modello, nessun profilo, nessun uso del contenuto altrove: è una funzione di sola conservazione.

## Connettori

- OAuth con PKCE e client secret lato server; state casuale da 256 bit salvato come SHA-256,
  monouso, 10 minuti, legato all'utente che l'ha generato (un callback di un altro utente fallisce).
- Il popup consegna `{state, code}` solo alla stessa origine (BroadcastChannel/postMessage con
  controllo di origine e di state); il codice viene rimosso dall'URL e non viene salvato.
- Lettura di default; l'unica scrittura richiede conferma per singola azione e produce audit.
- **Deleghe per account** (impostazioni): il server le applica prima di chiamare il provider. Le
  categorie non delegate non vengono richieste; il completamento senza delega `tasks.complete` o in
  modalità `read_only` risponde 403 `delegation_required` senza contattare il provider. Le
  impostazioni sono validate nel dominio (orari, etichette senza caratteri di controllo, al massimo
  10 account, deleghe ammesse per provider) e possono riferirsi solo ad account dello stesso utente.
- I link provenienti dai provider sono aperti solo se `https:` senza credenziali.
- I corpi di errore dei provider non vengono mai mostrati o loggati; i log `HttpClient` sono a
  livello Warning per non registrare URL con identificativi.

## AI

- Consenso dedicato, dati minimizzati, contenuto delle carte dichiarato non affidabile,
  output vincolato a JSON con riferimenti noti, nessuna esecuzione automatica.
- Endpoint del modello HTTPS (HTTP solo loopback/host privato); errori senza dettagli del provider.

## Supply chain

Lockfile npm e NuGet con restore bloccato, audit HIGH/CRITICAL in CI, CodeQL, Dependabot mensile,
SDK .NET e immagini Docker fissati per digest.

Advisory sulle dipendenze di build di Expo (non finiscono nel bundle dell'app): `cross-spawn`
è aggiornato nel lockfile alla 7.1.2, `plist` è portato a `^5.0.1` con un `overrides` mirato in
`src/mobile/package.json` (`simple-plist`, usato da `xcode` per `expo prebuild`, fissa `^3.0.5`).
`plist` 5 è solo ESM: il test `dependency-security.test.ts` verifica la versione nel lockfile e che
`simple-plist` continui a funzionare in CommonJS. Restano 3 advisory *moderate* su `minimatch 10.x`
(tramite `@expo/fingerprint`): sotto la soglia del gate, il fix richiede un salto di major e va
valutato con l'aggiornamento dell'SDK Expo. Mai `npm audit fix --force` (porterebbe a Expo 52).

## Rischi residui e azioni consigliate

| Rischio | Mitigazione suggerita |
|---|---|
| Host compromesso = key ring + DB | disco cifrato, utente dedicato, backup cifrati, aggiornamenti |
| Account Keycloak con password debole | non ci sono password Tao con l'accesso social; MFA sul provider, Cloudflare Access davanti al tunnel |
| Account Google/Microsoft dell'utente compromesso | chi controlla l'account esterno entra in Tao: tenere MFA sul provider, restringere con `GOOGLE_HOSTED_DOMAIN`/`MICROSOFT_TENANT` |
| Furto del token di sessione nel browser | token solo in memoria, scadenze brevi, CSP; non usare estensioni non fidate |
| Prompt injection da email/chat | output solo consultivo; nessuna azione automatica (mantenere) |
| Nessun backup automatico | runbook in epic #221 |
| CI GitHub non eseguita (budget Actions esaurito) | ripristinare il budget e verificare i workflow su `main` |

Segnalazioni di vulnerabilità: aprire una issue privata/advisory su GitHub senza dati reali.

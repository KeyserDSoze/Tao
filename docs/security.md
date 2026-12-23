# Sicurezza

Modello: un'installazione personale/di team su un host on-prem, esposta tramite Cloudflare Tunnel.
Questo documento descrive i controlli presenti su `main` e i rischi residui; non è una certificazione.

## Superficie esposta

| Ingresso | Protezione |
|---|---|
| `:59800` (nginx) | legato a `127.0.0.1` di default; header di sicurezza (CSP stretta, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy` con `microphone=(self)` per la dettatura nel browser, camera e geolocalizzazione negate), HSTS solo dietro tunnel HTTPS; console Keycloak `/auth/admin` e realm `master` bloccati (404) |
| `:59801` | console admin Keycloak, solo host |
| `/api/v1/mcp` | server MCP per altre AI: token con audience `tao-mcp` (o web), consenso `mcp.access` a ogni chiamata, output minimizzato e cronologia degli accessi (vedi [Server MCP](#server-mcp-cosa-esce-e-cosa-resta-traccia)); solo POST |
| `/api/v1/*` | JWT obbligatorio (issuer, audience `tao-api`, firma, scadenza), `sub` e `tenant_id` unici; un token solo-MCP (audience `tao-mcp`) è accettato soltanto su `/api/v1/mcp`, ovunque altrove 403; rate limit per attore e per tenant; budget del body JSON (dimensione, tempo, concorrenza); limiti header Kestrel; `Cache-Control: no-store` |
| Bundle statico su GitHub Pages (`/Tao` o dominio proprio) | non può inviare intestazioni: ogni pagina esportata porta una CSP e una Referrer-Policy in tag `<meta>` (sezione sotto); niente `frame-ancestors`, quindi la pagina si può incorniciare |

## Pagine statiche su GitHub Pages (CSP in un tag meta)

Pages non permette intestazioni di risposta. Il gateway on-prem manda la sua CSP da nginx; l'export statico
pubblicato su Pages, quando è collegato a un cloud (`EXPO_PUBLIC_TAO_API_URL` e `EXPO_PUBLIC_TAO_OIDC_ISSUER` a
build time), la porta invece in un tag `<meta http-equiv="Content-Security-Policy">` in ogni pagina HTML
(`index`, `/privacy`, `/terms`, `/connections/callback`, più le pagine tecniche di Expo), insieme a
`<meta name="referrer" content="no-referrer">`. Li scrive `src/mobile/scripts/csp.mjs`, ultimo passo di
`npm run build:web` (dopo SEO e versione: calcola gli hash sull'HTML finale, quindi nessun passo può riscriverlo dopo).
La build dell'immagine del gateway (`docker/Dockerfile.web`) non passa da `build:web` e il suo HTML non cambia
(nessun tag meta, una sola CSP: l'intestazione di nginx).

```text
default-src 'self'; script-src 'self' 'sha256-<hydration>'; style-src 'self' 'unsafe-inline';
img-src 'self' data:; font-src 'self'; connect-src 'self' <origine API> <origine issuer OIDC>;
object-src 'none'; base-uri 'self'; form-action 'self'
```

| Direttiva | Perché |
|---|---|
| `script-src 'self'` + hash | nessun `'unsafe-inline'` né `'unsafe-eval'`. L'unico script inline dell'export è il flag di idratazione di Expo Router (`globalThis.__EXPO_ROUTER_HYDRATE__=true;`), ammesso per hash, lo stesso che nginx fissa. Il blocco JSON-LD della SEO non è eseguibile e la CSP non lo governa. |
| `style-src 'unsafe-inline'` | concessione necessaria: il render statico di React Native Web emette attributi `style` e un blocco `<style>` che non si coprono con un hash (gli attributi richiedono `'unsafe-hashes'` e un hash ciascuno). Verificato: senza, la pagina genera violazioni «Applying inline style». Lo stile non esegue script. |
| `connect-src` | solo la pagina stessa e, per una build cloud, l'origine dell'API e quella dell'issuer OIDC (discovery, chiavi, token e revoca di Keycloak stanno sull'origine dell'issuer). Il browser non chiama mai un modello: l'AI gira nell'API, la dettatura usa la Web Speech API del browser (il riconoscimento lo fa il browser, non la pagina: la CSP della pagina non lo governa) e le sottoscrizioni push passano dal servizio push del browser. Nessun `*`. Una build demo, o con configurazione incompleta o non ammessa, ha solo `'self'`. |
| `img-src 'self' data:` | l'icona di Google è un'immagine `data:`; nessuna immagine remota, né `blob:`. |
| `font-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'` | nessun font esterno, nessun plugin, nessun `<base>` iniettato, nessun form verso altre origini. Il login esce con una navigazione verso Keycloak, che la CSP non limita. |

Referrer: `no-referrer`, come il gateway (e come le risposte dell'API, ADR 0072). Keycloak e l'API non hanno bisogno
del Referer: CORS manda sempre `Origin`. L'indirizzo della pagina non finisce così verso i provider.

**Cosa NON protegge.** `frame-ancestors` (e quindi il clickjacking) non è valido in un tag meta: il browser lo
ignora, e `X-Frame-Options` è un'intestazione. Su Pages la pagina può essere incorniciata da un altro sito; a
differenza del gateway (`frame-ancestors 'none'` + `X-Frame-Options: DENY`) qui non c'è rimedio lato server. Non ci
sono neppure `Permissions-Policy` e `nosniff`; HSTS e `Cache-Control` sono quelli che decide Pages. La CSP
meta governa solo ciò che il browser legge dopo di lei: per questo sta subito dopo il `charset`, prima di ogni script,
stile e link. Il service worker è uno script a sé: la sua risposta non ha una CSP propria (Pages non la può mandare).

**Aggiornare la lista degli host.** Non c'è un elenco da tenere a mano: `connect-src` si ricava a build time dalle
stesse variabili che il bundle legge (`EXPO_PUBLIC_TAO_API_URL`, `EXPO_PUBLIC_TAO_OIDC_ISSUER`,
`EXPO_PUBLIC_TAO_OIDC_CLIENT_ID`; in Pages sono le variabili di repository `TAO_CLOUD_API_URL` e `TAO_CLOUD_ISSUER`).
Cambiare cloud vuol dire cambiare quelle variabili e ripubblicare: la CSP segue. Se invece il browser dovesse
chiamare un host nuovo (un motore vocale su un altro dominio, un IdP che serve token o chiavi da un'origine diversa
dall'issuer, un servizio di telemetria), l'app si romperebbe in silenzio con «Refused to connect»: va aggiunto in
`contentSecurityPolicy` di `scripts/csp.mjs`, con una riga in questa tabella e un test in `tests/mobile-unit/csp.test.ts`.
Gli e2e del demo falliscono su qualunque violazione (`e2e/csp-guard.ts`), ma non vedono un cloud reale: dopo una
modifica ai flussi di rete, provare una build collegata a un cloud.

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

## Server MCP: cosa esce e cosa resta traccia

Il server MCP (`POST /api/v1/mcp`, [ADR 0112](../adr/0112-own-identity-provider-and-mcp-server.md)) serve **un'altra AI**: è il punto
in cui i dati dell'utente escono da Tao verso un terzo. Per questo vale la stessa regola del piano del giorno
([ADR 0107](../adr/0107-assistant-budget-and-evaluation.md)), in un solo posto (`CardMinimization`, usata da `DailyBriefingService`
e dagli strumenti MCP) e con una sola regola di redazione (`UntrustedPatterns.Redact`, vedi [assistant.md](assistant.md#una-sola-regola-per-link-e-indirizzi)).

| Strumento | Esce | NON esce |
|---|---|---|
| `get_today` | per ogni carta: posizione nella risposta (`c1`, `c2`, …), tipo, titolo (redatto, al massimo 200 caratteri), interlocutore (ridotto, al massimo 80), anteprima (redatta, al massimo 140), inizio, fine e scadenza, importante, non letto, priorità deterministica (non è AI), decisione dell'utente; per ogni account: provider, etichetta (redatta, al massimo 80) e stato | link web della carta, indirizzi e-mail, IBAN, IP, domini, identificativi del provider (id di messaggio, di thread, di evento), la chiave della carta (contiene l'id esterno e l'id dell'account), l'indirizzo dell'account collegato, il corpo completo, token e credenziali |
| `list_connections` | provider, etichetta redatta, data del collegamento, catalogo dei provider e capacità | id interno dell'account, indirizzo e-mail dell'account, token |
| `get_recap` | conteggi per giorno | qualunque contenuto |
| `list_integrations` | il catalogo statico delle integrazioni | — |

- **Interlocutore ridotto**: un indirizzo e-mail nudo diventa la sola parte prima di `@` (`organizer@acme.test` → `organizer`), un nome
  con un indirizzo dentro lo ha sostituito (`Mario Rossi <[email]>`), e anche la parte prima di `@` passa dalla regola
  (`www.evil.com/login@x.test` → `[link]`).
- **Redazione**: link, domini nudi, IP, e-mail (anche `(at)`, `[.]`, a larghezza intera, con caratteri invisibili) e IBAN diventano
  `[link]`, `[email]`, `[iban]`; i testi sono prima ripuliti da caratteri di controllo, invisibili e a capo. Se il motore va in
  timeout il campo diventa `[link]` (fallisce chiuso). Il controllo gira nel percorso della richiesta, **mai all'avvio** (review 2026-12, M14).
- **Perché l'anteprima c'è**: è quello che il piano del giorno manda al modello con il consenso `assistant.briefing`; il consenso
  `mcp.access` ha lo stesso peso (un'altra AI legge la giornata) e una regola identica evita che le due vie divergano. Titolo,
  nome e anteprima possono ancora contenere nomi di persone e parole di contenuto: non sono riferimenti che «puntano fuori» e il
  consenso li copre. Se il rischio non è accettabile, la riduzione si stringe in un solo punto (`CardMinimization`) e vale per entrambe le vie.
- **Limiti noti** (quelli di `UntrustedPatterns`): domini con TLD fuori elenco e senza percorso, numeri di telefono, nomi non ASCII
  (IDN, omografi), IBAN in minuscolo, travestimenti arbitrari. Il testo delle carte resta dichiarato non affidabile in ogni risposta.
- Gli errori dei provider non arrivano mai al client: restano `status` codificati (`ok`, `paused`, `reconnect_required`, `unavailable`)
  e un fallimento è solo `tool_failed`.

**Cronologia degli accessi** (`mcp_access_audit`, migrazione `0011`). Ogni `tools/call` a uno strumento che Tao offre lascia **una riga**,
anche se rifiutata per mancanza del consenso `mcp.access` (`consent_required`) o finita male (`error`, anche per argomenti non validi):

| Campo | Contenuto |
|---|---|
| `id`, `tenant_id`, `owner_sub` | dal token validato; mai dal corpo, dagli header o dalla query |
| `occurred_at` | istante (orario del database) |
| `tool` | il nome dello strumento di Tao (`get_today`, …); un nome sconosciuto non è mai scritto: non è un accesso ai dati |
| `client_id` | il client del token: claim `azp`, altrimenti `client_id` (un solo valore); ASCII visibile, al massimo 128 caratteri, altrimenti vuoto. Un client non può darsi un nome dal corpo né dalla query |
| `item_count` | quanti elementi conteneva la risposta (0 se rifiutata o fallita) |
| `outcome` | `ok`, `consent_required`, `error` |
| `expires_at` | 180 giorni (`Mcp:AuditRetentionDays`, da 30 a 1095) |

- **Nessun contenuto**: non ci sono colonne per argomenti, testi, carte o risposte (un test confronta l'elenco esatto delle colonne) e
  i `CHECK` del database rifiutano nomi, client ed esiti fuori formato.
- **Scritta prima della risposta**: se la riga non si può scrivere, l'accesso «non avviene»: il client riceve solo `tool_failed` e
  nessun dato. `initialize`, `tools/list`, `ping`, strumenti sconosciuti e richieste malformate non toccano dati e non lasciano righe.
- **Isolamento**: FORCE RLS per attore (`PostgresActorScope`), come ogni tabella personale; l'utente B non vede le righe di A.
- **Non modificabile dall'API**: il ruolo dell'API ha `SELECT`, `INSERT` e `DELETE` (niente `UPDATE`, niente `TRUNCATE`): una riga non si
  riscrive. Il `DELETE` serve alla cancellazione dell'account (`POST /api/v1/privacy/erase`); a livello di database non si distingue da una
  cancellazione fatta da un'API compromessa, quindi è un registro **a prova di modifica ma non di cancellazione** da parte dell'API
  (un registro a prova di API compromessa richiederebbe un ruolo o un sistema esterno).
- **Pulizia**: la funzione `SECURITY DEFINER` `tao_purge_expired_mcp_audit(integer)`, eseguibile solo da `tao_retention`
  ([retention.md](retention.md)).
- **Lettura**: `GET /api/v1/privacy/mcp-access?limit=&before=` (da 1 a 50, cursore opaco) con il **token API**; il token MCP (audience `tao-mcp`)
  riceve 403, quindi un client non può leggere cosa ha lasciato. Non sta sotto `/api/v1/mcp`. L'app non la mostra ancora. Compare
  anche nell'export (`mcpAccessAudit`).
- **Non è ancora fatto**: il consenso `mcp.access` è **globale**, non per client; il consenso per client resta nel piano dell'ADR 0112 (passo 3).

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
| Un client MCP autorizzato legge titoli, nomi e anteprime brevi della giornata | consenso `mcp.access` revocabile, output minimizzato, cronologia degli accessi; il consenso è globale (non per client) finché non c'è il consenso per client |
| Un'API compromessa cancella la cronologia degli accessi MCP | il ruolo dell'API non può modificare le righe, ma può cancellarle (serve alla cancellazione dell'account); per una prova più forte, un registro esterno |
| Pagina su Pages incorniciabile da altri siti (clickjacking), senza intestazioni di sicurezza | i tag meta non portano `frame-ancestors`: usare il gateway per dati reali; Pages resta una demo o un client del cloud con token in memoria e conferma per ogni scrittura |
| Prompt injection da email/chat | output solo consultivo; nessuna azione automatica (mantenere) |
| Nessun backup automatico | runbook in epic #221 |
| CI GitHub non eseguita (budget Actions esaurito) | ripristinare il budget e verificare i workflow su `main` |

Segnalazioni di vulnerabilità: aprire una issue privata/advisory su GitHub senza dati reali.

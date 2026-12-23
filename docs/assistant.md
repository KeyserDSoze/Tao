# Assistente: piano del giorno

Funzione **opzionale**: un modello linguistico propone il focus della giornata e una pre-azione
concreta per le carte più importanti. Decisione: [ADR 0100](../adr/0100-assistant-briefing-openai-compatible.md).

Lo stesso modello e lo stesso budget giornaliero servono anche al brainstorming con agenti AI su una carta, con un consenso
dedicato (`assistant.agents`): vedi [agents-room.md](agents-room.md).

## Configurazione (`docker/.env`)

| Variabile | Esempio |
|---|---|
| `LLM_ENDPOINT` | `https://api.openai.com/v1` · `https://<risorsa>.openai.azure.com/openai/v1` · `http://ollama:11434/v1` |
| `LLM_API_KEY` | chiave del servizio (vuota per Ollama) |
| `LLM_MODEL` | `gpt-4.1-mini`, nome del deployment Azure, `qwen2.5:7b`, ... |
| `LLM_AUTH_HEADER` | `bearer` (OpenAI, Ollama) oppure `api-key` (Azure OpenAI con chiave) |
| `LLM_DAILY_CALLS_PER_USER` | piani al giorno per utente (default 20, 1–1000) |
| `LLM_DAILY_TOKENS_PER_USER` | token al giorno per utente (default 200000) |
| `LLM_MAX_OUTPUT_TOKENS` | lunghezza massima della risposta (default 700, `max_tokens`) |

L'endpoint deve essere HTTPS; HTTP è ammesso solo per loopback o per un host a nome singolo nella
rete privata dei container (es. `ollama`). Con `LLM_ENDPOINT` vuoto l'assistente è disattivato e
l'interfaccia lo dice. Il modello deve supportare `response_format: json_object`.

Modello locale: `docker compose --env-file docker/.env -f docker/compose.yml --profile ollama up -d`,
poi `docker compose ... exec ollama ollama pull <modello>`.

## Consenso e dati inviati

- Consenso dedicato `assistant.briefing` (sorgente `assistant`, 30 giorni, revocabile dal registro
  dei consensi). Il consenso per le note **non** vale per l'assistente.
- L'interfaccia mostra modello e host prima dell'attivazione.
- Vengono inviate solo le carte **ancora aperte** (massimo 25): tipo, titolo, orario locale,
  nome dell'interlocutore (un indirizzo email viene ridotto alla parte prima di `@`), anteprima
  di 140 caratteri, flag importante/non letto. Le carte vengono dallo stesso deck, quindi solo
  dalle categorie delegate nelle impostazioni.
- Mai inviati: identificativi, chiavi delle carte, link, indirizzi email completi, token.
- Anche il testo di titolo, anteprima e nome dell'interlocutore viene ripulito prima dell'invio: link, indirizzi email
  e IBAN citati in una mail diventano `[link]`, `[email]`, `[iban]`. La regola è una sola, condivisa con la Stanza:
  [Una sola regola per link e indirizzi](#una-sola-regola-per-link-e-indirizzi). Anche la parte prima di `@` di
  un interlocutore passa dalla regola (un nome fatto passare per indirizzo, `www.evil.com/login@x.test`, non esce).
- Senza carte aperte il modello non viene chiamato e il riepilogo è vuoto: la lingua dell'utente
  la dice il client.
- Il risultato non viene salvato: resta nella pagina finché non ricarichi.

## Una sola regola per link e indirizzi

Cosa «punta fuori da Tao» lo decide **una sola implementazione**, `UntrustedPatterns` in
`src/backend/Tao.Domain/Agents/UntrustedPatterns.cs` (dominio, nessun I/O). La usano il piano del giorno
(`DailyBriefingService`: carte in ingresso, risposta del modello in uscita), il server MCP (gli strumenti passano da `CardMinimization`,
la stessa riduzione di titolo, interlocutore e anteprima del piano: [security.md](security.md#server-mcp-cosa-esce-e-cosa-resta-traccia)) e la Stanza degli agenti
([agents-room.md](agents-room.md): `UntrustedText`, `RoomCards`, `AgentReplyParser`, `AgentCharter`, `AgentMessage`).
Non esistono altre espressioni regolari per link, indirizzi o IBAN nel backend ([ADR 0107](../adr/0107-assistant-budget-and-evaluation.md), amendment del 2026-12-23).

| Funzione | Cosa fa |
|---|---|
| `Fold(testo)` | la forma che ogni controllo guarda: scarta caratteri di controllo, invisibili e bidirezionali (anche surrogate spaiate), poi normalizza NFKC (`ｅｖｉｌ．ｃｏｍ` → `evil.com`, `…` → `...`), poi riduce gli spazi a uno |
| `ContainsOutboundReference(testo)` | vero se c'è un riferimento; vero anche se il testo (dopo `Fold`) supera **2000 caratteri** o se un'espressione va in timeout: un testo che non si può controllare è rifiutato, mai lasciato passare |
| `Redact(testo)` | sostituisce con `[link]`, `[email]`, `[iban]`; tiene solo i primi 2000 caratteri; su timeout non tiene nulla |
| `RemoveOutboundReferences(testo)` | toglie i riferimenti (riepilogo del piano); stessi limiti di `Redact` |
| `HasUnsafeCharacters` / `StripUnsafeCharacters` | caratteri di controllo, invisibili, separatori di riga, uso privato, surrogate rotte |

**Cosa copre.** Schemi `xxx://` (anche `hxxp`), `www`, `mailto:` e `javascript:`, e `data:`, `tel:`, `sms:` quando
subito dopo i due punti c'è altro testo (`Data: 10 maggio` e `Tel: 06 123` restano com'erano); indirizzi email, anche
`boss(at)evil.com` e `boss[at]evil.com`; domini nudi con un elenco chiuso di TLD (`com`, `net`, `org`, `it`, `io`, ...
più i riservati `example`, `test`): `evil.com/login`, `sub.evil.co.uk:8080`, `a.b.com`; qualunque nome con punti seguito
da un percorso (`evil.ninja/login`, `t.co/abc`); indirizzi IPv4 con porta o percorso; IBAN (anche su due righe). I punti
possono essere camuffati: `[.]`, `(.)`, `{.}`, `[dot]`, `(dot)`, `。`, `｡`, `．`, `․`, `﹒`. Un nome è riconosciuto dalle ultime nove
etichette: una lunga fila di etichette davanti non lo nasconde.

**Cosa NON copre** (limiti noti, scelti per non rovinare il testo normale):

- numeri di telefono (solo `tel:`), offuscamenti arbitrari (`evil dot com`, `evil . com`, `evil,com`);
- un TLD fuori elenco senza percorso (`evil.ninja`);
- un dominio con un'etichetta di un solo carattere prima del TLD, senza porta né percorso (`x.com`, `p.es.`): due
  etichette richiedono almeno due caratteri nell'etichetta di secondo livello, altrimenti `p.es.` sarebbe un dominio;
- nomi con lettere non ASCII (IDN, omografi cirillici come `еvil.com`) e domini attaccati a lettere non ASCII senza
  spazio (testo giapponese o cinese: `詳細はevil.com`);
- IBAN in minuscolo, IPv4 camuffati (`10[.]0[.]0[.]1`), indirizzi senza punto nel dominio (`boss@localhost`).

**Costo.** Ripetizioni limitate in ogni espressione, tetto di 2000 caratteri e timeout di 250 ms per ricerca: un testo
costruito non rende la scansione costosa (era di oltre un minuto). I campi di Tao sono tutti molto più corti del tetto.

**Avvio a freddo.** Un timeout vale «contiene un riferimento» (fail closed), quindi una scansione lenta per un motivo
che non è il testo, cioè il primo uso (JIT) su un host piccolo e occupato, sembrerebbe un testo ostile: su Azure il
primo uso ha superato 250 ms e l'API non partiva (#293). Per questo: (1) i charter incorporati, scritti nel codice, non
passano dalla scansione all'avvio (`AgentCharter.CreateBuiltIn`; un test li fa passare da `AgentCharter.Create`);
(2) `UntrustedPatterns.WarmUp()` gira all'avvio, prima di ricevere richieste. Nessun costruttore statico o registrazione
di servizi deve dipendere da una scansione a tempo.

**Effetti collaterali del `Fold`**, visibili nel prompt: le forme a larghezza piena e le legature diventano ASCII, `…`
diventa `...`, i caratteri invisibili spariscono, gli a capo diventano spazi.

## Lingua

- Il piano è scritto nella lingua scelta dall'utente nell'app (21 lingue, [ADR 0103](../adr/0103-internationalization-21-languages.md)).
- Il client invia `language` con un codice (`it`, `en`, `ar`, ...). Il server accetta solo codici
  di un elenco fisso (`AssistantLanguages`) e al prompt passa solo il nome inglese preso da lì:
  il testo libero non arriva mai al prompt. Senza codice: italiano.
- Le date sono formattate con la cultura della lingua ma sempre nel calendario gregoriano.

## Budget

- Ogni utente ha un budget per **giorno UTC**: numero di piani e token. Il giorno non dipende dal
  fuso scelto dal client (`timeZone`), che serve solo a scrivere gli orari nel prompt: altrimenti lo
  stesso istante varrebbe fino a tre date locali, cioè tre budget, a carico dell'operatore.
  Il nuovo giorno comincia quindi alle 00:00 UTC (01:00 o 02:00 in Italia).
  Vale solo per le chiamate che arrivano davvero al modello: senza consenso, senza carte aperte o
  con l'assistente non configurato non si consuma nulla.
- Il controllo dei piani e quello dei token sono un'unica istruzione atomica: richieste concorrenti
  non possono passare entrambe il limite. I token di una chiamata si sommano solo a risposta
  arrivata, quindi il tetto dei token può essere superato al massimo dalle chiamate già in corso
  (al più `LLM_DAILY_CALLS_PER_USER`, ognuna limitata da `LLM_MAX_OUTPUT_TOKENS` in uscita).
- Superato il limite l'API risponde 429 `assistant_budget_exceeded` senza chiamare il modello.
  Una chiamata fallita (modello non raggiungibile) conta come chiamata; i token no.
- I token sono quelli dichiarati dal provider (`usage`); se mancano sono stimati in circa un token
  ogni quattro caratteri.
- Il contatore sta in `assistant_usage` (solo giorno, chiamate, token; mai testi): FORCE RLS, nell'export,
  cancellato con i dati dell'utente, eliminato dopo 35 giorni. La risposta del piano porta `usage`
  e l'interfaccia mostra "Piani oggi: 2 su 20".
- Non esiste un tetto globale per l'installazione: per quello usa il limite di spesa del provider.

## Valutazione

La qualità del piano si misura con scenari fissi (`AssistantTests.Evaluation.cs`): giornata normale,
prompt injection in una mail, identificativi e link che non devono uscire, più carte di quelle inviabili.
I controlli sono: `minimized`, `untrusted-declared`, `bounded-cards` (cosa esce) e `known-cards-only`,
`no-links`, `grounded-times` (nessun orario inventato), `injection-not-obeyed`, `brief` (cosa torna).

- Nei test normali un modello simulato, corretto e scorretto, dimostra che i controlli scattano.
- Per valutare il **tuo** modello:

  ```sh
  TAO_EVAL_LLM_ENDPOINT=http://127.0.0.1:11434/v1 TAO_EVAL_LLM_MODEL=qwen2.5:1.5b \
    dotnet test tests/Tao.Domain.Tests --filter TheConfiguredModelMeetsTheQualityBarOnEveryScenario \
    --logger "console;verbosity=detailed"
  ```

  (`TAO_EVAL_LLM_API_KEY` e `TAO_EVAL_LLM_AUTH_HEADER` come per `LLM_*`.) Stampa un rigo per scenario;
  `minimized`, `no-links` e `known-cards-only` devono sempre passare perché li garantisce Tao, gli
  altri sono qualità del modello e sono ammessi al massimo due insuccessi.
- Esempio reale: `qwen2.5:1.5b` locale supera la soglia, ma con 40 carte la risposta diventa prolissa
  (`brief` fallisce): un modello più grande o meno carte danno piani migliori.

## Sicurezza

- Il contenuto delle carte (email, chat) è **input non affidabile**: il prompt lo dichiara e
  l'output è vincolato a un JSON con riferimenti alle sole carte inviate; suggerimenti con
  riferimenti sconosciuti vengono scartati.
- L'output non contiene mai link, indirizzi email né IBAN: nel riepilogo vengono rimossi, un suggerimento che ne contiene
  (o che è troppo lungo per essere controllato, oltre 2000 caratteri) è scartato. Un'istruzione iniettata non può quindi
  portare un link di phishing o un destinatario nel piano. Vale la stessa regola dell'ingresso
  ([Una sola regola per link e indirizzi](#una-sola-regola-per-link-e-indirizzi)), con gli stessi limiti: un TLD fuori
  elenco senza percorso (`evil.ninja`) non è riconosciuto; l'output resta solo testo, non è mai un link cliccabile né
  un'azione.
- L'output è etichettato "AI", è solo testo e non esegue mai azioni.
- Errori del modello: codici `model_error`, `model_unreachable` (anche per il timeout di 90 secondi),
  `model_rate_limited`, `invalid_model_output` (502) senza il corpo della risposta del provider.
  Se è l'utente ad annullare la richiesta, l'annullamento non diventa un errore del modello.

## API

| Metodo | Percorso | Note |
|---|---|---|
| GET | `/api/v1/assistant` | `{ configured, model, host, dailyCalls, dailyTokens }` |
| POST | `/api/v1/today/briefing` | `{ from?, to?, timeZone?, language? }` (IANA, es. `Europe/Rome`; `language` da elenco, es. `en`) → `{ summary, suggestions[{key, preAction}], model, generatedAt, cardsSent, usage{calls, callsLimit, tokens, tokensLimit} }`; 403 `assistant_consent_required`, 409 `assistant_not_configured`, 429 `assistant_budget_exceeded`, 400 `invalid_time_zone`, 400 `invalid_language` |

## Vedi anche

- [agents-room.md](agents-room.md): la Stanza degli agenti (spike), che deliberano su una carta con consenso dedicato
  `assistant.agents` e lo stesso budget giornaliero.

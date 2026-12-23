# Organizzazione di agenti

Stato: **proposta** ([ADR 0114](../adr/0114-agentic-organization.md)). Il prototipo del nucleo (la Stanza) è sul branch locale
`spike/agent-room`, descritto in `docs/agents-room.md` su quel branch.

## L'idea in breve

Tao non deve restare «un modello che legge il mazzo». Deve capire la persona da ciò che le sue conversazioni, le note e
le integrazioni mostrano, e farne nascere una piccola organizzazione di agenti che ragionano insieme sugli accadimenti
dell'utente, diventano col tempo più simili a lui e propongono, da sé, come riorganizzarsi. L'utente resta l'autorità: ogni
decisione strutturale è una proposta, ogni azione verso un'app esterna resta confermata una per una.

## Cosa si riprende da Narrarium

Narrarium (`GhostWriterFramework`) ha un'organizzazione di agenti già rodata. Si portano i **contratti**, non il codice.

| Narrarium | In Tao |
|---|---|
| Director, sostituto dell'autore, con autonomia `full` / `ask-on-critical` / `ask-always` | **Gemello**: tiene il profilo, prevede le scelte dell'utente, gli chiede quando conta |
| Provocateurs (audacia 1–10) e Guardians | **Sfidanti** e **Difensori**: «e se…?» sull'evento; difesa di impegni, valori e confini dell'utente |
| Auditors: ogni finding cita il testo | **Verificatori**: «evidenza o silenzio», ogni messaggio cita una carta o un fatto del profilo |
| Readers ciechi con rubrica | Valutatori che non vedono il profilo, per smascherare l'adulazione |
| Researchers `internal` / `ai-only` / `deep` | Prima solo `internal` sui dati dell'utente; il web solo con consenso |
| Segreti con soglia per agente (`threshold` / `author`) | Perimetro dati nel mandato di ogni agente |
| `bible/ideas.yml`: idee con stato e storia | Registro delle idee: proposta → accettata / adattata / rifiutata → attuata → verificata |
| Squadre `create` / `validate`, Complete / Light / Minimal | Stanze per tipo di evento, a costi diversi |
| Stima prima del run, limiti, budget | Anteprima del costo e tetti per run |
| ChangeSet e snapshot con undo | Ogni cambio di organizzazione è versionato e reversibile |
| `directorMayApprove`, `stopAfter`, `confirmEach` | Scala dell'autonomia con consenso per ogni gradino |

## Architettura minima, indipendente dal dominio

Cinque primitive e un ciclo riflessivo. I ruoli hanno il nome della loro **funzione** (proponi, sfida, difendi, verifica,
decidi), non quello di un reparto aziendale: un'organizzazione artificiale non deve assomigliare a una azienda umana.

1. **Mandato (charter)**: scopo, perimetro dati, tipo di output, livello di modello ed effort, budget, autonomia. Gli
   agenti sono dati.
2. **Registro delle prove**: memoria condivisa con provenienza e stati.
3. **Protocollo di deliberazione**: messaggi tipizzati, round limitati, stop per convergenza, stallo o budget.
4. **Diritti di decisione**: l'umano è la radice; l'autonomia cresce solo con calibrazione misurata e consenso.
5. **Metabolismo**: token, denaro e **attenzione dell'utente** (quante proposte può leggere in un giorno).
6. **Organizzatore (ciclo riflessivo)**: un processo periodico, non un agente permanente. Legge i segnali di fitness e
   propone: creare un agente per una lacuna, fondere due ridondanti, ritirarne uno mai accettato, cambiare modello o
   effort, ricablare quali stanze trattano quali eventi.

**Seme minimo**: Osservatore, Stanza a quattro ruoli (proponente, sfidante, verificatore, gemello-decisore),
Organizzatore. Il resto emerge dalle lacune.

**Fitness esterna**: le decisioni reali dell'utente (swipe sul deck, idee accettate, adattate o rifiutate, modifiche alle
bozze). Un modello che giudica un altro modello deriva verso l'adulazione. Una nuova topologia deve battere la stanza-seme
(controllo fisso) su idee accettate per euro e per unità di attenzione, in modalità ombra su eventi nuovi, prima di
essere proposta.

**Guardrail dell'auto-organizzazione**: un agente nuovo non può avere un perimetro più largo di quello dei consensi
(privilegio solo restringibile); tetto agli agenti attivi e al costo; nessun agente con strumenti di scrittura; le
modifiche strutturali sono proposte da approvare.

## Capire la persona

- **Profilo dichiarativo** («Cosa so di te»): affermazioni con prove collegate, confidenza e stato (`dedotta` →
  `confermata` / `rifiutata`). Si vede, si modifica, si cancella. Revocare il consenso cancella a cascata.
- **Esclusioni per regola**: salute, diagnosi psicologiche, categorie particolari. Il profilo di stile comunicativo
  (#229) è opt-in e modificabile.
- **Terzi**: nessun agente imita altre persone. L'interlocutore di un evento può essere ragionato solo dai dati
  dell'utente, come ipotesi etichettata, senza salvare un profilo del terzo.

## «Sempre più simile all'utente», in modo misurabile

Il Gemello registra una previsione prima della scelta dell'utente e la confronta dopo. La **calibrazione** («prevede il
74% delle tue decisioni») è mostrata all'utente. Scala dell'autonomia: suggerisce → pre-ordina il deck → scrive bozze nel
tuo tono (solo testo) → prepara un'azione da confermare con un tocco. Ogni gradino richiede una soglia di calibrazione
**e** un consenso esplicito. L'invio automatico di messaggi resta vietato.

## Metriche

- idee accettate o adattate su idee mostrate, per tipo di evento;
- costo (chiamate, token, euro) per idea accettata;
- calibrazione del Gemello;
- carico di attenzione: proposte mostrate al giorno contro proposte lette;
- scarti per «evidenza mancante» e per sanitizzazione (qualità e sicurezza del protocollo).

## Sequenza

0. Fondamenta: i bug ad alta priorità della review ([review-2026-12.md](review-2026-12.md)) e il registro delle tabelle
   personali con test sullo schema.
1. ADR 0114 accettata.
2. Conversazione persistita e profilo.
3. La Stanza su un singolo evento (spike già sul branch `spike/agent-room`).
4. Mandati come dati modificabili e roster dell'utente.
5. Calibrazione del Gemello e scala dell'autonomia.
6. Organizzatore: proposte, modalità ombra, poi ricablaggio.

Le bozze delle issue sono in [agentic-backlog-drafts.md](agentic-backlog-drafts.md).

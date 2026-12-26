# Agenti con un volto: voci nella chat e avatar a mattoncini

Decisione: [ADR 0115](../adr/0115-agent-chat-and-brick-avatars.md) (proposta). Issue: #298 (superficie solo chat e sistema
visivo), #299 (avatar), #301 (voci nella chat), #300 (roster sul server, non fatto). Epic [#255](https://github.com/KeyserDSoze/Tao/issues/255).

La chat è l'unica schermata. Dopo l'accesso, o nella demo, Tao presenta **fino a tre agenti**: ognuno ha un nome, un volto
fatto di blocchi e una riga su una sola cosa della tua giornata. «Lavoraci» apre la [Stanza](agents-room.md) su quella carta;
«Congeda» toglie l'agente.

## Cosa c'è oggi (v0.7.0, solo app)

| Parte | Dove | Note |
|---|---|---|
| Sistema visivo | `components/themeTokens.ts`, `theme.ts`, `Backdrop.tsx` | quasi nero `#04050A`, un solo accento (`#4DF0D2`; chiaro `#0A7F6D`), linee sottili, carattere leggero (`display`) e `mono` per le etichette; griglia di punti e un bagliore. Il contrasto di testo e accento è un test (`theme-contrast.test.ts`, AA per il testo piccolo, nei due temi) |
| Avatar | `services/brickAvatar.ts`, `components/BrickAvatar.tsx` | funzione pura del seme (vedi sotto); disegnato con `View`, senza dipendenze nuove; si compone con un'animazione breve, fermo con il movimento ridotto |
| Voci | `services/agentVoices.ts` | un agente per ognuna delle prime tre carte ancora aperte del mazzo di Oggi; il nome e il seme derivano dalla chiave della carta |
| Chat | `components/ChatHome.tsx`, `AgentVoiceCard.tsx`, `AgentRail.tsx` | una scheda per agente (widget `agent` dello store della conversazione, mai salvato) e una fila di volti sotto il simbolo di Tao: toccarne uno porta alla sua scheda |

### Da dove viene la riga, e come si chiama

Nessuna chiamata al modello all'apertura: la riga è scelta così, **e l'etichetta dice sempre da dove viene**.

| Caso | Riga | Etichetta |
|---|---|---|
| Piano del giorno con suggerimento per quella carta (consenso `assistant.briefing`, già calcolato) | il suggerimento del modello | **AI** |
| Accesso reale, senza suggerimento | frase fissa con il titolo della carta | **Promemoria** |
| Demo | frase fissa con il titolo della carta | **Simulato**, più una nota («Agenti simulati: nella demo non lavorano davvero e non salvano nulla») |

Una frase fissa non è mai etichettata AI (regola del repository: nessuna euristica presentata come AI). La riga è testo
semplice: niente link, niente pulsanti, mai eseguita. I contenuti delle carte restano input non affidabile (il suggerimento
passa dalla stessa sanitizzazione del piano).

### Avatar

`brickAvatar(seed)` è deterministico: stesso seme, stessa figura su ogni dispositivo. Una tela di 16×22 unità, testa,
occhi, bocca, corpo, emblema e accessorio scelti da insiemi curati, 12 colori di palette con un controllo di contrasto tra
volto e occhi. Generatore: FNV-1a per il seme e mulberry32 per la sequenza. L'animazione parte da `assemblyPlan` /
`blockTimeline` (puri e testati; l'easing è campionato, così gira sul driver nativo). Lo stile è «come i mattoncini», ma
**originale**: nessun nome, logo o minifigure di terzi, e nessuna persona reale rappresentata.

Il seme non porta dati personali: oggi è derivato dalla chiave della carta (`seedFromText`) perché non c'è ancora un record
dell'agente; con il roster sul server (#300) sarà casuale alla creazione.

## Cosa non c'è ancora

- **Roster persistente sul server** (#300): tabelle sigillate con FORCE RLS in `PersonalTableRegistry`, export, retention,
  cancellazione, test cross-attore. Qui gli agenti vivono solo nella sessione.
- **Riga scritta dal modello per agente**, con budget e consenso `assistant.agents` (#300).
- **Creazione automatica da parte dell'Organizzatore** (#288) ed **esecuzioni in background** (#289): richiedono la conferma
  degli emendamenti dell'ADR 0115 al 0114 (§6 e §7) e i punti aperti elencati lì (approvazione prima o annuncio dopo,
  tetto di 5 agenti attivi, conservazione 30 giorni per le righe e 90 per un agente mai usato, una esecuzione al giorno).
- «Congeda» vale per la sessione; non si salva nulla.
- **Intestazione e viste come fogli** (resto di #298): l'intestazione è più leggera (marchio e accesso) ma c'è ancora, e note,
  impostazioni, storico e collegamenti restano viste con il tasto indietro, non fogli sopra la chat.
- La fila dei volti sta sotto il simbolo di Tao, non sopra il campo di scrittura come dice #301.

## Invarianti

- Nessun agente scrive, invia o cambia qualcosa: «Lavoraci» apre la Stanza, che ha la sua anteprima del costo e la sua
  conferma.
- Nulla lascia il browser per le voci: nessuna richiesta nuova, nessun modello chiamato all'apertura.
- Con `prefers-reduced-motion` gli agenti ci sono, già composti.
- Le 19 chiavi `agents.*` sono nei 21 cataloghi; le 19 lingue diverse da italiano e inglese **non sono state riviste da
  madrelingua**. Le etichette `agents.tag.*` non devono mai leggersi come AI, tranne `agents.tag.ai`.

## Test

- `tests/mobile-unit/brick-avatar.test.ts`: funzione pura del seme, figure che non cambiano tra una release e l'altra
  (snapshot dorati: cambiare il generatore è una decisione visibile), quasi ogni seme ha un volto suo, ogni pezzo
  dell'insieme è usato, geometria dentro la tela, ornamenti mai sovrapposti, colori dalla palette e volto leggibile sulla
  testa, seme casuale e senza dati personali, nessuna somiglianza con gli agenti già presenti, piano di assemblaggio dal
  basso e linea del tempo di ogni blocco.
- `tests/mobile-unit/agent-voices.test.ts`: massimo tre voci sulle carte più importanti ancora aperte, nomi e semi stabili
  e distinti, nessuna carta al posto di quella scartata, etichette (AI solo se il modello ha scritto la riga, mai per una
  frase fissa, mai nella demo), titoli e suggerimenti trattati come testo non affidabile (niente link né caratteri
  nascosti, lunghezza limitata).
- `tests/mobile-unit/conversation.test.ts`: il widget `agent` è uno per agente e non viene salvato.
- `tests/mobile-unit/theme-contrast.test.ts`: contrasto nei due temi.
- `src/mobile/e2e/agents-demo.spec.ts` (solo export statico): tre agenti con volto, nome e «Simulato»; «Lavoraci» apre la
  Stanza; «Congeda» toglie scheda e volto; movimento ridotto; lo stesso volto dopo un ricaricamento; nessuna richiesta
  fuori dall'origine.

# ADR 0114 — A personal organization of agents that understands the person, brainstorms on their events and proposes its own redesign

- Date: 2026-12-23
- Status: proposed (nothing of this is implemented on `main`; the spike lives on the local branch `spike/agent-room`)

## Context

Tao today is one model call over a deck of cards: the daily plan (ADR 0100, 0107). The chat is a fixed script with no
persistence (ADR 0101, 0102), the output of the model is never saved, notes expire after 30 days, and there is no
background execution except the reminder dispatcher (ADR 0113). The R2 epics already point further: daily memory
(#227), business flows (#228), a communication-style profile (#229), MCP for other AIs (#239, #240).

The owner wants the next step to be an *organization* of cooperating agents that

1. builds an understanding of the person from the chats with Tao, the notes and the integrations;
2. generates agents that work with one another, behave more and more like the person, and brainstorm on what happens to
   them;
3. ideally designs itself: which agents exist, what they may do, which model and effort they use, how they collaborate,
   and whether that structure should change.

`GhostWriterFramework` (Narrarium) has run an agent society in production for a long time: a Director that stands in for
the author, Provocateurs and Guardians, Auditors that must quote evidence, blind simulated Readers, Researchers, a
journal of ideas with a decision lifecycle, squads (lineups) with `create` and `validate` stages, estimates before a
run, budgets, checkpoints and an autonomy ladder. Its contracts transfer well; its code does not (TypeScript over git
files, no consent, no sealing, no RLS).

A review of Tao on 2026-12-23 (docs/review-2026-12.md) found that several current weaknesses would be multiplied by
agents: an MCP token that is a full API token, the migration superuser password inside the API container, a daily
budget that can be bypassed with the time zone, output sanitation that misses bare domains. They are prerequisites.

## Decision

**1. Agents are data, not code.** An agent is a *charter*: stable id, name, a function, a mandate (its prompt, validated
as untrusted text), audacity (1–10), a data scope (which card fields and which persona claims it may see), a model tier
(fast, default, deep) with an effort, an output cap, a budget and an autonomy level. A charter may never widen the data
scope of the room or of its parent: privilege can only narrow. Built-in charters ship with Tao; the user can edit them
and add their own.

**2. Roles are named by epistemic function, not by company department.** The seed vocabulary is *propose, challenge,
defend, verify, decide*, plus two processes that are not standing personas: *observe* (build the understanding of the
person) and *organize* (review and propose structure). Domain roles ("the negotiator") appear only when a gap shows
the need (see 6).

**3. The Room is the one collaboration protocol.** Typed JSON messages (idea, objection, defence, check, decision) with
references to the cards or claims they rest on; bounded rounds; stop on convergence, plateau, budget or cap. *Evidence
or silence*: a message without a valid reference is dropped and counted. Every hop treats the previous agent's output
as untrusted input (second-order injection). Agents have no tools that write anywhere. A cost estimate is shown before
a run. Output is labelled AI and never executed; any write on a provider keeps the existing per-action confirmation and
audit row (ADR 0099). Contracts are ported from Narrarium, not its code.

**4. The persona ledger ("What I know about you").** The understanding of the person is a set of *claims* (fact,
preference, routine, relation, communication style, decision pattern), each with evidence references, a confidence and
a status (`inferred` → `confirmed` | `rejected`). The user sees, edits, confirms and deletes every claim; revoking the
consent deletes them. Excluded by rule and by a classifier: health, psychological diagnoses and any special category
of data ("never diagnoses", AGENTS.md). Retention (proposed): an inferred claim expires with its evidence (30 days)
unless confirmed; a confirmed claim stays until deleted and is re-confirmed every 180 days; evidence references expire
with the sources. Claims are sealed (AES-256-GCM, AAD with tenant, owner, purpose, row id), actor-scoped with FORCE RLS.

**5. "More and more like the person" is measured, and autonomy follows the measure.** The Twin (the Director of the
society) records a *prediction* before the user decides a card or an idea, and compares it afterwards; the calibration
(share of decisions predicted) is shown to the user. The autonomy ladder is: suggest → pre-sort the deck → draft in the
user's voice (text only) → prepare an action for one-tap confirmation. A step is unlocked only by a measured
calibration threshold **and** an explicit consent for that scope. Automatic sending of messages stays forbidden.

**6. The organization proposes its own redesign; the user decides.** The *Organizer* is a periodic process, not a
standing agent. From fitness signals it proposes an `OrgChangeSet`: create an agent for a gap, merge redundant ones,
retire one never accepted, retune model or effort, rewire which rooms handle which kinds of events. Every change is a
versioned, reversible proposal with its evidence and estimated cost; **nothing structural is applied without the user's
approval** (decided with the owner on 2026-12-23). Guardrails: privilege monotonicity, a cap on active agents and on
cost, and a fixed *seed room* kept as a control: a new topology must beat the seed on accepted ideas per euro and per
unit of attention in shadow mode on new events before it is proposed.

The fitness signal is external on purpose: the user's real decisions (card swipes, ideas accepted, adapted or rejected,
edits to drafts). Models grading models drift toward flattery; the user's decisions do not. Blind evaluators that do not
see the persona are part of the room to expose sycophancy toward the user.

**7. The first versions run on request, not in the background.** A room starts from a card or from the chat, inside the
HTTP request (owner decision, 2026-12-23). Background runs (a morning room) need a follow-up amendment: an `agent_runs`
table claimed by a `SECURITY DEFINER` function like `tao_claim_due_reminders` (identifiers only, content read in the
actor's own scope), which restates "tenant and subject only from the validated JWT" as "from a JWT, or from a row
created under a validated JWT with consent re-checked at every run".

**8. Consent purposes.** `assistant.agents` (rooms on cards), `assistant.profile` (building and keeping the persona
ledger) and `assistant.conversations` (keeping the chat). None is implied by `assistant.briefing` or `memory.capture`.
Each purpose is its own append-only migration of `ck_consent_purpose` plus a domain whitelist entry.

**9. Third parties.** No agent models or imitates a person other than the user. Counterparts of an event may be
reasoned about only from the user's own data, as labelled hypotheses, and no stored profile of a third party is kept.

**10. Prerequisite work before any new personal table.** A single registry of personal-table descriptors (table,
export, erasure, retention, grants) with a test that scans the schema for tenant-scoped tables missing from it; the
review counted four to six manual touch points per table today.

## Planned tables (none created yet)

`agent_charters`, `conversations` and `conversation_messages`, `persona_claims`, `room_runs` and the idea journal
(`agent_ideas` with status history), `org_change_sets`, `agent_usage`. Every one: sealed content, FORCE RLS, in
`PostgresRuntimeGuard.PersonalTables`, in the export, the erasure and the retention job, with PostgreSQL tests
that include cross-actor access.

## Alternatives considered

- **Use the Narrarium engine as a sidecar.** Rejected: a second runtime over git files, no consent, sealing or RLS;
  it would need a rewrite of its storage to satisfy AGENTS.md.
- **A hand-designed fixed roster only.** Kept as the seed and the control group, but alone it answers none of the
  self-design questions and ages with the user.
- **An "HR agent" that hires and fires.** Rejected as a model: it copies a human org chart. The function (gap analysis
  and resource allocation) survives as the periodic Organizer.
- **The Organizer applies low-risk changes by itself** (model, effort). Rejected for now; may be revisited once
  calibration and the shadow evaluation have run for a while.
- **Fine-tuning a model on the user.** Rejected: retention, erasure and export become impossible to honour.
- **Agents that send messages or write to providers on their own.** Out of scope; contradicts ADR 0099.

## Consequences

- A room costs 6–12 model calls: the budget needs per-run limits and a global ceiling, not only "20 calls a day".
- Quality depends on the configured model, and a small local model may not sustain a multi-agent protocol; the
  evaluation harness (ADR 0107) is extended to rooms.
- The persona ledger adds a long-lived class of data and a new retention policy; DPIA and the privacy texts
  (/privacy, /terms in 21 languages) need updating before release.
- The client needs a conversation store, view routing and an approvals inbox before it can show any of this;
  today views are `useState`, tokens live in memory only, and a push notification cannot open a proposal.
- `IChatModel` stays single-turn JSON; routing by tier and effort goes behind `IAgentModelResolver`.

## Open questions

- Which retention and re-confirmation periods for confirmed claims are acceptable in the privacy texts.
- Whether the Twin's predictions may use the connectors' content beyond the cards of the day (needs the event cache
  discussed in ADR 0108).
- How the approvals inbox reaches the user when the app is closed (durable session for push, ADR 0113).

## Amendment 2026-12-23: choices for the first phase (proposed defaults, to be confirmed by the owner)

The status of this ADR stays *Proposed*. These are the choices the first implementation (conversations, issue #281) rests
on; each can be changed by amending this section.

- **Retention of a conversation:** 90 days after its last message; the user can delete one or all at any time; revoking
  `assistant.conversations` deletes all of them in the same step. The window is a parameter of the purge function.
- **Persona claims (from #282):** as proposed in decision 4 (an inferred claim expires with its evidence after 30 days,
  a confirmed one is re-confirmed every 180 days).
- **Event cache (open question 2):** none in the first versions. The Twin's predictions use only the cards of the day that
  the user already sees; the cache is decided with calibration (#287).
- **Approvals inbox (open question 3):** in-app first. A push notification, when it exists, carries a generic "something
  to review" and never content; opening it needs a signed-in session, so a durable session is part of #286.
- **What a conversation keeps:** only the text lines the user sees, with their provenance. The payload of widgets (cards,
  plans, room outcomes) is never stored: it belongs to the connectors' data and stays there.
- **Migration numbers** are assigned per branch to avoid collisions: 0010 conversations, 0011 MCP access audit. A migration
  that widens `ck_consent_purpose` lists every purpose accepted so far.


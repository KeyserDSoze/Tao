# ADR 0115 — A chat-only surface where agents are voices with a face, each working on one thing of the user's world

- Date: 2026-12-26
- Status: proposed. Amends ADR 0114 in two places (§6 creation of agents, §7 background runs), both scoped below.
  Nothing of §2–§7 is implemented yet; the visual system and the avatars (§1, §3) are the first slice.

## Context

On 2026-12-26 the owner asked for a much more engaging, futuristic and minimal interface, "little stuff, only chat",
where agents create themselves, talk to the user and each says one thing about the user's world and works on it, with
avatars built at random from blocks. In the same session the owner chose a roster that grows by itself over a roster
that only appears on request, and lines written by the model under consent over fixed phrases.

Today the app is already a single chat with a header and a few sheets (ADR 0101, 0102), the Room (ADR 0114) has five
role agents with no face and no persistence, and every agent runs inside an HTTP request.

## Decisions

**1. The surface is the conversation.** No navigation bar and no full header. Today, notes, settings, connections,
history and the Room open as sheets over the chat and are reached from the chat (words, chips, one menu glyph). One
visual system in `theme.ts`: dark first, one accent, hairlines, small monospace labels, light glass, reduced motion and
contrast respected. This changes no data and no consent.

**2. An agent is a persistent, read-only voice tied to one thing.** A user-owned record: a name, an avatar seed, a
*subject* (one thing from the user's own data: a card of today, a note, a reminder), a charter built from the existing
`AgentCharter` rules (validated as untrusted text, scope only narrowing, no write tool), a state (`active`, `resting`,
`retired`) and what it last said. An agent has no authority outside the app: it never sends, writes to a provider,
changes a setting or acts on its own line.

**3. The avatar is a pure function of an opaque seed.** `brickAvatar(seed)` picks head, eyes, mouth, body, emblem,
accessory and colors from a curated palette; the same seed gives the same avatar on every device. The seed is random at
creation and carries no personal data; the avatar represents no real person and uses no third-party mark or character.
It is drawn with views (no new dependency), assembles with a short animation when the agent is created, and is still
under reduced motion. Naming a style "like building blocks" is a style, not a brand: no LEGO name, logo or minifigure.

**4. What an agent says.** One short line about its subject, written by the model from minimized data (the same
minimization as the daily plan) only with the consent `assistant.roster` (see §7); labelled as AI; plain text, no link, button or
action (`plain` + `UntrustedPatterns`, as in the Room); never executed. Without the consent, and in the public demo,
the app shows a fixed phrase with the title of the thing, labelled as a reminder and **never** as AI (repository rule:
no deterministic heuristic presented as AI). Two gestures only: "work on it" (opens the Room on that subject, which has
its own cost preview and its own call) and "dismiss".

**5. The roster grows by itself, inside a fence (amends 0114 §6).** The Organizer may *create* an agent for a thing of
the user's world without a prior approval, only if all of these hold: the subject comes from the user's own data under a
consent that is in force *now*; the agent's scope is a subset of the consents (privilege monotonic); the number of active
agents is under a cap (default 5, proposed); the daily model budget of the user has room; the agent is read-only. Every
creation is *shown* in the chat ("a new agent works on X") with "keep" and "dismiss"; dismissing retires the agent and
erases what it stored at once. Everything else structural (merge, retire for low fitness, change model or effort, rewire
rooms) stays a proposal the user approves, exactly as 0114 §6.
*Reading to confirm with the owner:* "creates itself" is read as "created without asking first, announced and
reversible", not as "created silently". If the owner wants a prior approval for each creation, the only change is one
step in the flow.

**6. Background runs (amends 0114 §7).** Writing the line of an agent costs a model call, so it must not happen each time
the app opens. A run is claimed from `agent_runs` by a `SECURITY DEFINER` function in the style of
`tao_claim_due_reminders` (identifiers only; content is read and written in the actor's own scope under `PostgresActorScope`);
"tenant and subject only from the validated JWT" is restated as "from a JWT, or from a row created under a validated
JWT with the consent re-checked at every run". A run is skipped when any consent it needs is revoked, when the daily
budget is spent, or when the subject changed less than a minimum interval ago (default: one run per agent per day).
Output is stored sealed and expires with the retention below. The first slice has **no** background run.

**7. Data.** New tables `agents`, `agent_runs`, `agent_lines` (names provisional). Every one: sealed content
(`IEnvelopeEncryption`, AAD = tenant + owner + purpose + row id), FORCE RLS, declared in `PersonalTableRegistry`
(grants, erasure, runtime guard), export and retention, with PostgreSQL tests that include cross-actor access.
Revoking the consent deletes the roster and its lines in the same transaction. Retention (proposed, to confirm):
lines 30 days; a retired agent at once; an unused agent resting for 90 days is retired. The seed is not personal data
but is stored with the agent and goes with it.

*Refinement when the server roster was designed (#300, [docs/agent-roster.md](../docs/agent-roster.md)).* The roster has
its **own consent**, `assistant.roster`, and not `assistant.agents`: the Room (`assistant.agents`) is a one-off, user-started
deliberation that stores nothing; the roster keeps a record per agent and writes a line with the model on every day the
user opens the app, which is a different processing and must be refusable alone (the repository already keeps one purpose
per feature: briefing, agents, conversations). The first slice has two tables, `agents` (seed, kind, sealed subject key)
and `agent_lines` (one sealed line per agent, replaced by the next one); there is no `agent_runs` yet because there is no
background run. The subject's card content is never stored (the server rereads it from the user's snapshot each time), and
only the title and the times of the card, never its text or counterpart, reach the model. An agent whose card is no longer
open is retired by the app at once; the 90 days only catch the ones the app never got to retire.

**8. Third parties and prompt injection are unchanged.** An agent may reason about a counterpart only from the user's
own data, as a labelled hypothesis, and stores no profile of a third party (0114 §9). The text of a card is untrusted
input to every agent call; an agent has no tool that a hostile card could turn into an action.

## Phasing

1. Visual system and chat-only surface (#298), brick avatars (#299), agent voices with simulated, labelled content in the
   demo and avatars on the Room's five roles (#301). Client only, no new personal data.
2. Server roster with sealed tables and the agent's line by the model under consent (#300, refines #284).
3. Automatic creation by the Organizer (#288) and background runs (#289), with their own migrations and tests.

## Consequences

- The first slice is demonstrable without any server change, and carries the risk of looking like an agent product while
  the agents are simulated: the demo says so, in the interface, every time.
- A background process that reads personal data and calls a model is new in this codebase; it widens the attack surface
  and the cost surface, hence the cap, the budget, the per-run consent re-check and the no-write rule.
- Each agent line is a new place where model output meets the user: the same sanitization and the same "evidence or
  silence" stance as the Room apply, and the answer to "why this?" must be the subject it points at.
- New strings in 21 languages: the fixed phrases and labels are few; the model writes the lines in the user's language.

## Open points for the owner

- Prior approval or announcement for each created agent (§5).
- Cap of active agents (5), retention of lines (30 days) and of unused agents (90 days) (§7).
- One run per agent per day, or per change of the subject (§6).

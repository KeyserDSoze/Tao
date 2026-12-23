# ADR 0107 — Assistant: daily budget, redaction and a repeatable evaluation

- Date: 2026-11-26
- Status: accepted (implemented on `main`)

## Context

The daily plan (ADR 0100) calls a model the operator pays for, with no limit, an unbounded answer and
no way to tell whether a given model is good enough. An evaluation also showed a privacy gap: card
titles and previews were sent as they were, so a link, an e-mail address or an IBAN quoted in a mail
reached the model although the documentation promised otherwise.

## Decision

- **Per-user daily budget.** Calls (default 20) and tokens (default 200000) per local day of the user,
  and a maximum answer size (`max_tokens`, default 700). They are checked only when a model call is
  really about to happen, and the answer carries `usage` so the UI shows "Plans today: 2 of 20".
  Beyond the limit the API answers 429 `assistant_budget_exceeded` without calling the model.
- **Counters in PostgreSQL, not in memory.** `assistant_usage` (migration 0006) holds day, calls and
  tokens only. It is a personal table: FORCE RLS, in the export, erased with the user, purged after 35
  days by the bounded retention function. The call is reserved with one atomic upsert, so concurrent
  requests cannot overshoot the limit.
- **Real token counts when the provider reports them** (`usage`), otherwise about four characters per
  token. A failed call keeps its reserved call and adds no tokens.
- **Redaction before sending.** Links, e-mail addresses and IBANs in titles, previews and counterpart
  names become `[link]`, `[email]`, `[iban]`.
- **Nothing risky comes back.** Links and addresses are removed from the summary and a suggestion
  containing one is dropped, so an injected instruction cannot place a phishing link or a recipient
  in the plan.
- **Repeatable evaluation.** Fixed scenarios and eight checks (what leaves Tao, what comes back) are
  tested against scripted good and bad models in the normal suite, and run against the operator's
  real model with `TAO_EVAL_LLM_*` (skipped otherwise). Minimization and the output guard are enforced
  by Tao and must always pass; the rest measures the model.

## Alternatives considered

- **In-memory counters.** Rejected: a restart resets the budget, and the counters would not follow the
  user's export and erasure.
- **A global installation cap.** Not done: RLS keeps one user from seeing another's rows, and the
  provider's own spending limit is the right tool for that.
- **Scoring answers with a second model.** Rejected: it sends the content to a model again and makes
  the evaluation non-deterministic and paid.

## Consequences

- The first request of the day may be refused when the daily token budget is spent by one large plan.
- `IChatModel.CompleteJsonAsync` now takes the answer size and returns the provider's usage.
- A small local model passes the bar on ordinary scenarios but turns verbose with many cards: the
  evaluation shows it, which is the point.

## Amendment 2026-12-23 — the budget day is the UTC day; calls and tokens are reserved together

**Finding.** The budget day was the user's *local* day, taken from the `timeZone` the client sends. The
same instant is up to three local dates (UTC-12 … UTC+14), so a client could pick another zone and obtain
another budget row for the same instant, multiplying the operator's spend. The token check also read the
counter first and reserved the call afterwards, so two concurrent requests could both pass it.

**Decision.**

- The budget is charged to the **UTC day** (`DateOnly` of `TimeProvider.GetUtcNow()`). `timeZone` only
  shapes how times are written in the prompt. The new day starts at 00:00 UTC.
- `IAssistantUsageStore.TryReserveCallAsync` takes the daily token limit as well, and the PostgreSQL
  upsert refuses the reservation when either `calls >= maxCalls` or `tokens >= maxTokens`, in one
  statement under the per-actor lock. The separate read-then-reserve is gone. Tokens are still added
  after the answer (real usage or estimate), so the token cap can be overshot by the calls already in
  flight, which the call cap bounds.
- Existing rows keep their day; no migration. Rows written for a non-UTC "local" day simply age out
  (35 days). On the day of the change a user may see one extra budget window.

**Consequences.** Users far from UTC see the daily budget reset at an unusual local hour. The explanation is
in `docs/assistant.md`.

**Amendment (same day): "no links" covers bare domains.** The redaction and the output guard only knew
`http(s)://`, `www.` and e-mail addresses, so `evil.com/login` passed in both directions. They now also
catch bare domains with a closed list of TLDs (so `9.30`, `v1.2`, `S.p.A.` and file names stay), IPv4
with a port or path, any dotted name followed by a path, `hxxp`, and disguised dots (`[.]`, `(dot)`,
full-width dots, `(at)`). Redaction runs addresses first, then links, domains, IPs and IBANs. The scan sees
only a bounded prefix of each text because the domain pattern is quadratic on crafted chains of disguised
dots. Residual risk: a domain on a TLD outside the list and without a path is not recognised.

## Amendment 2026-12-23 (F0.15, #270) — one redaction rule, shared with the room

**Finding (review M5, M13).** The redaction of links, addresses and bank details existed twice and the two
copies had drifted. The daily plan (`DailyBriefingService`) knew `(at)`, `[at]`, `(dot)`, Unicode full stops and
the scan limits but did not fold full-width forms or drop invisible characters, so `evil<ZWSP>.com` or
`ｅｖｉｌ．ｃｏｍ` slipped through in both directions. The room (`UntrustedPatterns`) folded and stripped but missed
`(at)`, `[at]`, `(dot)`, `U+3002`, domains with an unknown TLD followed by a path, and read `p.es.` and `Tel:` as
a domain or a link.

**Decision.** One implementation in the domain, `Tao.Domain.Agents.UntrustedPatterns` (no I/O), with the union of the
guarantees, used by the plan (cards in, answer out) and by the room (`UntrustedText`, `RoomCards`, `AgentReplyParser`,
`AgentCharter`, `AgentMessage`). The private patterns and limits in `Assistant.cs` are gone. The TLD list was already
identical in both (75 entries). The rule: fold first (drop control, invisible and bidirectional characters, NFKC,
collapse whitespace), then look for schemes, `www`, `mailto`/`javascript`/`data`/`tel`/`sms`, addresses, bare domains,
IPv4 and IBANs, with disguised dots. One scan limit of 2000 characters, bounded repetitions, a 250 ms timeout, fail closed.
Order of replacement stays as in the first amendment: addresses, links, domains, IPs, IBANs.

**What changes of the promises above.**

- "The scan sees only a bounded prefix of each text" becomes: a *check* refuses a text it cannot scan (more than 2000
  characters after folding, or a timeout), a *redaction* keeps only the first 2000 characters (nothing on a timeout).
  Before, cards were scanned up to 1000 characters and the answer up to 2000, and what lay beyond was ignored; a
  suggestion longer than 2000 characters is now dropped instead of checked on a prefix.
- What comes back also carries no IBAN and no `tel:`/`sms:` reference (the answer used to be cleaned of links and
  addresses only). A suggestion is checked on its folded form and that form is what is shown.
- The part of the counterpart before `@` is redacted too; it used to go out as written (`www.evil.com/login@x.test`).
- `data:`, `tel:` and `sms:` count only when something follows the colon, so `Data: 10 maggio` and `Tel: 06 123` are no
  longer replaced by `[link]` (the plan used to do it for `data:`, the room for all three).
- Card text reaches the model folded: full-width forms and ligatures become ASCII, `…` becomes `...`, invisible
  characters disappear.

**Consequences.** A bare domain whose label before the TLD is a single character (`x.com`) is recognised only with a
port or a path (`t.co/abc` is); the room used to flag it, but then `p.es.` could not be told from a domain and the plan
could not keep it. Three or more labels always count (`a.b.com`). A name is recognised from its last nine labels. Known
residual risks, unchanged and now documented in one place (`docs/assistant.md`): TLDs outside the list without a path,
non-ASCII names (IDN, homographs) and domains glued to non-ASCII letters (`詳細はevil.com`), phone numbers, arbitrary
disguises, lowercase IBANs, defanged IPs. The timeout branch cannot be reached by any text within the scan limit that
the cost tests know of; it exists as a guard and has no deterministic test.


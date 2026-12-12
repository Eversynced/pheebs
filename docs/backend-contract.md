# Backend contract

Pheebs is backend-agnostic: the client holds a base URL and a per-developer token, nothing else.
Anything that answers the three required routes is a Pheebs backend. Four more are optional:
`/ingest/batch`, which takes queued events in bulk, `/otel`, which is deprecated, and two read by `pheebs insights`:
`/insights`, the engineer's own report, and `/insights/team`, the same model across a team for a
manager.

[`openapi.yaml`](../openapi.yaml) at the repo root is the normative schema, and
[`examples/backend-node/`](../examples/backend-node/) is a working implementation
with no dependencies. This document covers what a schema cannot express: why each route behaves
the way it does, and the failure semantics a correct implementation has to honor.

Read it before implementing, because three of these are easy to get backwards.

## The routes

| Route | Auth | Blocking? |
|---|---|---|
| `POST /ingest` | `Bearer <token>` | No, sent from a background process. The fallback when `/ingest/batch` is not served |
| `POST /ingest/batch` | `Bearer <token>` | No, sent from a background process. Optional |
| `POST /validate-token` | none | Yes, at token-set time |
| `POST /classify-prompt` | `Bearer <token>` | Yes, ~2.5s budget |
| `POST /otel/v1/{traces,metrics,logs}` | `Bearer <token>` | No. Deprecated, optional |
| `GET /insights` | `Bearer <token>` | Optional, read by `pheebs insights` |
| `GET /insights/team` | `Bearer <token>`, manager | Optional, read by `pheebs insights --team` |

Every route answers `405` on a wrong method rather than `404`. Most frameworks conflate the two
unless told otherwise, which leaves a caller unable to tell an unknown path from a wrong verb.

## `/ingest`

One event envelope per request. Required: `timestamp`, `source`, `event`, `codebase`, `ai_tool`,
`session_id`, `version`; everything else is per-event and open-ended, so store extras generically
rather than pinning a column per field.

**The client strips `developer` and `logPath` before sending.** Identity is stamped server-side
from the token. A backend that trusts a client-supplied `developer` is letting any token claim any
identity — so ignore that field if it ever appears.

**Only these statuses change what the client does:**

- `401` / `403` — the token was rejected. The client drops a marker that `pheebs doctor` surfaces
  to tell the developer to re-set their token, and the event stays queued.
- `429` and a redirect: the client keeps the event and tries again later. It never follows a
  redirect, because that would send events to a host the developer did not configure.

Everything else, **including 422 and 5xx**, is final for that event, with one exception: the
first event sent here after a 404 or 405 from `/ingest/batch` stays queued until this route gives
a verdict on it, since until then the client cannot tell a missing route from a passing fault. The client sends from a
detached background process, so nothing is printed; `pheebs doctor` shows the last problem. The
client never retries a send that may have reached `/ingest`, because nothing on this route
promises it can tell a resend from a new event. It resends only an event the backend cannot have
stored: a connection that never opened, a 429, a redirect, or a rejected token.
This route is what the client falls back to when `/ingest/batch` is not served.

Clients written against contract 1.6.0 send `event_id` on every envelope, a UUIDv7 that stays the
same across resends; older clients omit it. Store it as a unique key if you can; a backend that
ignores it keeps it as an extra field.

Contract 1.7.0 adds the model a Claude Code subagent ran on. An `Agent` call's
`tool_use_completed` carries `subagent_model`, with `requested_model` and `agent_type` beside it.
Claude fills in the call's `model` itself, so `requested_model` does not show that a person chose
the model; count `subagent_model` for every subagent. `agent_type` now also rides on that event,
so count subagents on `subagent_spawned`, never on `agent_type` being set, or each one counts
twice.

Contract 1.8.0 classifies every segment of a chained shell command. A check anywhere in the
chain sets `tool_intent`, so `npm test && git push` is `test_run`, and `vcs_action` now rides on
any row where a write ran. Find commits and pushes by `vcs_action`: a query on
`tool_intent = 'vcs'` misses every chained one. A chain also carries `command_sequence`, its
segments' tags and operators in order, such as `test_run && push`.

Contract 1.9.0 adds `worktree` to `vcs_action`, set when a shell command runs `git worktree add`.
It is not a ship. Count commits, pushes and PRs by listing `commit`, `push` and `pr_create`, never
as `vcs_action != 'other'`, or every worktree creation reads as shipped work. A chain reports its
strongest action, so `git worktree add ../x && git commit` is `commit`, and `command_sequence`
still shows the `worktree` segment.

`worktree` is seen only when `git worktree add` is typed in a shell. Claude Code `--worktree`
creates a worktree without a shell command, so it never sets it. Any count is a lower bound: read its absence as unknown, never as no worktree use.

Contract 1.10.0 adds the `session_token_usage` event: the tokens a Claude Code session used,
summed by model from the transcript after the session ends, so cost and session fit do not need
the OTel exporter. It carries `model`, `from_subagent`, `input_tokens`, `output_tokens`, and when
the transcript has them `cache_read_tokens`, `cache_write_tokens` and `reasoning_tokens`, plus
`usage_source: "transcript"`. Four rules for reading it:

- **Each event is a delta, never a running total.** One session sends several events for the same
  model: a resumed session adds one per resume, and a session whose end was never seen is read
  after it goes quiet. Sum them. A resend of the same read carries the same `event_id`, so a
  backend stores it once.
- **Absent is not zero.** `cache_read_tokens`, `cache_write_tokens` and `reasoning_tokens` are
  absent when the transcript has none. `input_tokens` leaves out both cache reads and cache
  writes, so the total input is `input_tokens + cache_read_tokens + cache_write_tokens`. Whether `reasoning_tokens` is part of `output_tokens` is not verified, so do
  not add or subtract it.
- **It is a floor, and some sessions send nothing.** Only Claude Code sessions are read; no other
  tool sends this event. A session's total can sit below what the agent's own cost line reports
  (the cause is not established). A session that never ended and never went quiet long enough is
  not read yet. A session resumed after the client was installed sends only the usage written after
  the client first saw it, never the history already in its file.
- **A request is counted once, by the session file read first.** A resumed, forked or background
  session's file starts with a copy of older lines, and the same request can sit in two files. Only
  the file read first counts it, so the total across sessions stays a floor, but one session's
  total can be too high and another's too low: a background session that ends before its parent can
  carry tokens the parent made, when its copy of a line names no requester. Do not read one
  session's total as only what that session spent.

Contract 1.11.0 deprecates Cursor and Codex. The client captures Claude Code only, so it always
sends `ai_tool: claude_code`, and nothing is removed from the schema. A backend may still hold or
receive the deprecated values, because an older client keeps sending them and an event queued
before the upgrade is still sent:

- `ai_tool` values `cursor` and `codex`.
- Events `tool_invoked`, `compaction_completed` and `permission_requested`.
- Properties `rule_attachment_count`, `fast_mode`, `status`, `failure_type`, `permission_type`,
  `approved`, `conversation_id` and `generation_id`, each marked `deprecated: true`.

A backend written for 1.10.0 needs no change, and one that validates strictly should keep
accepting these. The repo scan is unchanged, so `artifact_type` keeps `codex_skills` and
`cursor_commands`: they describe files in a repository, not the agent in use.

Contract 1.12.0 deprecates `/otel`: see [`/otel`](#otel-deprecated-optional). A backend written
for 1.11.0 needs no change.

## `/ingest/batch` (optional)

`{ "events": [envelope, ...], "droppedSinceLastSend": n }`, at most 500 events. The client writes
each event to a queue on disk and a short-lived background process sends the queue here, so no
hook waits on the network to deliver an event.

**This route must be idempotent on `event_id`.** The client retries a batch on 408, 425, 429, 499,
any 5xx and a network error, and a crash between your commit and its acknowledgement always
resends. Storing an id you already hold must be a no-op. Accepting duplicates and deduplicating at
query time is not equivalent: every count over the events table would silently inflate.

Answer `200 {"accepted", "duplicates", "rejected": [{"index", "reason"}]}`; a 2xx without a
numeric `accepted` is not taken as delivery, and the batch is retried. Validate each
envelope before storing it, and report one that fails in `rejected`: the client drops it and never
retries it. A failure that is not about one envelope, such as a storage error, is a 5xx, and the
client retries the whole batch. A partial store followed by a 5xx is safe, because the retry's
already-stored ids land as duplicates.

Stamp identity from the token as on `/ingest`. A batch is one token, so it never mixes identities.

`droppedSinceLastSend` counts events the client dropped from its queue unsent because a cap was
hit. It is a count, never the events; log it to see client-side loss.

Not serving the route is conformant. On a 404 or 405 the client tries the first event on `/ingest`,
and only once it gets a verdict there falls back to one `/ingest` request per event, never resending one
that may have arrived (see [`/ingest`](#ingest)), and asks again a day later. `413` halves its batch
size; a single event still too large is dropped, and `pheebs doctor` reports it.

## `/validate-token`

Unauthenticated — the token being validated travels in the body. Returns `allowed` plus, when
allowed, `id`, `developer`, `tenant`, `role`, `opt_out`, `prompt_collection`, and on rejection a
`reason`.

`role` is `engineer` or `manager`, and it is **display only on every route**. The client caches it
to decide whether to offer `pheebs insights --team`; `/insights/team` resolves the role from the
token's own record on every call regardless. Absent means `engineer`, so a backend with no notion
of roles hands out no team views.

`opt_out` does two things in the current client. It changes a message printed by
`pheebs config set token`, and it stops `classify local`, which has no backend to refuse the
developer. The client caches it and narrows it only: an opt-out reaches the machine on
revalidation, and an opt-in waits for `pheebs config set token`. It does not suppress ingest, and
it does not gate backend classification. There, `prompt_collection: false` is the only response
field that stops prompt text being sent. If you mean to stop capture for a developer, enforce it
server-side.

**A 5xx is not a verdict.** The client treats it as "backend unreachable" and degrades offline,
preserving any identity it had already resolved. A `4xx` is a real rejection and the token is not
stored. Getting these backwards means a transient blip locks developers out of their own identity.

`reason` is read **only from a 2xx body**: `validateToken` maps any non-ok status below 500 to
`{allowed:false, reason:"unknown"}` without reading the body, so a `403 {"reason":"revoked"}` is
discarded and the developer sees the generic rejection. Send `revoked` in a 200 verdict.

One more asymmetry worth knowing: the client does **not** read `allowed` on this route — it
branches on `reason === "revoked"` and on the presence of `id`. A rejection must therefore **omit
`id`**, or the token is stored as valid and its identity used on every event.

`prompt_collection` is the consent gate for the next route. It is cached locally at token-set time.
A session start revalidates the token at most every 12 hours, bounded at 2 seconds, and that
refresh **only narrows**: a revoke reaches the machine within the TTL, but a grant waits until the
developer re-runs `pheebs config set token`. A machine that never starts a session, or never reaches
the backend, keeps the cached value. **Enforce consent again on every `/classify-prompt` call; that
is the only gate that actually revokes.**

The same revalidation resolves the `id` of a token stored while the backend was unreachable, and
deletes a revoked token from the machine along with the exporter config that carries it, so expect
`/validate-token` calls from hooks, not only from `pheebs config set token`. Only `revoked` deletes the token. A 2xx without an `id` drops the cached
identity and consent; a non-2xx answer keeps them, since a proxy sends those as often as the
backend does, and is retried after an hour.

## `/classify-prompt`

Takes `{ "prompt": "..." }`, returns `{ "allowed": bool, "result": { "label", ... } }`.

This is the only route that receives raw developer content, and it carries obligations the others
do not:

- **Answer within 2.5 seconds.** The client aborts at `CLASSIFY_TIMEOUT_MS` and degrades to
  `unclassified`. A slow classifier is not a broken one, but it is a useless one.
- **Enforce consent again, server-side.** The client already checks the token's
  `prompt_collection` before sending, but a client check is not a control. Return
  `allowed: false` and the client records `unclassified`.
- **Do not persist the prompt.** The client stores only the returned label and promises its users
  that Pheebs does not keep the text. A backend that logs prompts breaks that promise on the
  client's behalf.
- Hold the model credential yourself. The client ships none, by design.

Any degraded response — non-2xx, `allowed: false`, a missing `result.label`, a timeout — lands the
same way: `prompt_intent: "unclassified"`, no error surfaced, no blocking.

A client set to `classify local` never calls this route. Its Claude Code prompt events still carry
`prompt_intent`, `requests_verification` and `task_scope`, under a `classifier_version` of the form
`claude-code:<model>@<codebook>`. A backend that only trusts labels from versions it has gated
needs to admit that version too, or it will ignore every local label.

### `result.task_scope`

Optional, and additive: `mechanical`, `bounded`, `cross_cutting`, `open_ended`, or `n/a`. It sizes
the work a prompt asks for, and only task-shaped and repair-shaped prompts are sized. A backend
that does not size tasks omits the field and stays conformant.

**The client forwards it onto the prompt event**, beside `prompt_intent`, and never derives it
locally: sizing a task from the prompt on-machine is the keyword-rule approach a classifier exists
to replace. A value off the enum is copied through rather than dropped or corrected, the same rule
`prompt_intent` follows — the client is not a second opinion on a table it does not own. Absent
whenever the classifier degraded, so absence is not `n/a`.

It describes work, not models. Naming a tier here (`use_haiku`) would bake a mapping that changes
with every model release into the label on the prompt, where it cannot be revised. Which model is
enough for which scope belongs in a consumer's table, next to prices that also change.

Absence is not `n/a`. A field missing because the classifier degraded and a field set to `n/a`
because the prompt was not a task are different facts, and a backend that collapses them will
report scope coverage it does not have.

## `/otel` (deprecated, optional)

Contract 1.12.0 deprecates this route. The client no longer configures the agent's exporter, and
an older client removes the config it wrote the next time it runs. Token usage and the model per
message come from `session_token_usage`, read from the session transcript. A client older than
that keeps exporting until it updates, so a backend can stop serving the route once it no longer
needs those exports; the clients that still send are the only ones affected.

An OTLP/HTTP passthrough. An older client configured the agent's native OpenTelemetry exporter to point
here with the Pheebs token as the bearer, and the proxy swaps in the real upstream credential
before forwarding.

The point is that **no observability credential ships in the client**. Pheebs is installed on
developer machines; an upstream metrics credential sitting in a config file there is a credential
you cannot rotate. [`test/no-secrets.test.ts`](../test/no-secrets.test.ts) enforces this.

## `/insights` (optional)

`GET /insights?days=30` with the developer's token. Answers a map of sections:

```json
{
  "days": 30,
  "sections": {
    "repertoire": { "enabled": true, "sessions": 62, "coverage_index": { "recurring": 9, "applicable": 23 } },
    "judgement_signals": {
      "enabled": true,
      "verification_coverage": { "value": 0.62, "unit": "share", "team_median": 0.48 },
      "model_fit": {
        "value": 0.35,
        "unit": "share",
        "sessions": 66,
        "split": { "fit": 23, "over_provisioned": 41, "under_powered": 2 },
        "priced": { "available": false, "reason": "not_implemented" }
      }
    }
  }
}
```

`pheebs insights` reads it and renders whatever arrives. A backend that answers
`{"days": 30, "sections": {}}` forever is conformant: the command then reports that this backend
produces no sections, which is the honest answer rather than an error.

Two things the client does with the response are worth knowing before you implement it. It renders
an unavailable section as a single line, mapping your `reason` code to its own fixed wording (a
code it does not recognise reads as "not available"), so a section you cannot compute
costs the reader one line and never shows a zero. And it draws `trend` as a sparkline only from two points
up: a single-week series gets no chart and is named under the table instead, with the signal's own
`value` shown above. Send the history you have rather than padding it to a fixed length.

**Sections, not one report, and the map is open.** New views get added over time, so a consumer
must ignore a section it does not recognize rather than failing on it. A missing section means
"this backend does not produce it"; a section present with `enabled: false` means "it produces it,
but not for you right now", and says why in `reason`. Anything added later lands as another
section and breaks nobody.

The two defined today are the AI Proficiency Model's own division, not an invention of this
contract: **`repertoire`** is Layer 1, which practices the engineer uses; **`judgement_signals`**
is Layer 2, what happens to AI output before it ships and whether the model behind it was the one
the work called for. Pricing is not a third. It hangs off `model_fit` as `priced`, because it
renders that signal rather than standing beside it.

That division also tells you what each part costs to build, which matters more than the naming
if you are implementing this yourself:

| Part | What it takes | Realistic for a self-hoster |
|---|---|---|
| `repertoire` | Rollups of events you already store | Yes, today, with nothing else |
| `judgement_signals` | A prompt classifier, except for `verification_coverage` | Partly. One signal computes without one, though it undercounts |
| `model_fit.priced` | Per-session token telemetry and a price table, on top of those labels | The most work, and leaving it unavailable is a fine answer |

So a backend built on nothing but the ingest stream can answer `repertoire` in full and one signal
of `judgement_signals`, and say `not_implemented` for the rest without being any less conformant.

**They are gated differently, which is why availability is per section.** `repertoire` needs only a
valid token: it shows a developer their own telemetry back. `judgement_signals` needs classifier
labels for four of its five, which in turn need the tenant's `prompt_collection` consent, since a
label descends from reading a prompt. Only `verification_coverage` survives without either, and it
undercounts. One flag over the whole report would hide views the caller is entitled to.

`reason` is deliberately specific rather than a bare `false`. `no_consent` is not a secret from the
caller, since `/validate-token` already hands the same client its tenant's `prompt_collection`, and
an unexplained `false` is indistinguishable from a broken backend. `insufficient_data` is the
honest answer for a developer with too few sessions, and must never be rendered as a zero.

**The caller's own data, never anyone else's.** Identity comes from the token, as on
`/validate-token`. No peer comparison, no leaderboard. The one exception is `team_median` on a
judgement signal, which answers "is this normal here" without naming anyone.

### The `repertoire` section

Layer 1: sessions, active weeks, the coverage index as its two parts, the competency profile with
a state per competency, artifact breadth, and how sessions compact.

The coverage index ships as `recurring` over `applicable` rather than a percentage, so the consumer
renders the share and the denominator and the backend does not decide the rounding. A competency
state of `n/a` means the harness cannot do it and it leaves the denominator; `insufficient_data`
means it cannot be judged yet. Collapsing those two overstates coverage for one engineer and
understates it for another.

`artifact_breadth` is a raw count, deliberately. No cutoff has been calibrated, and putting an
arbitrary threshold in a contract makes it permanent.

### The `judgement_signals` section

Layer 2: verification coverage, pushback rate, refinement-to-repair, wholesale-accept, and
model-fit. Rates and ratios that move in both directions, with no levels and no ranking.

Each carries `value` and `unit`, and optionally `team_median` and a `trend` of weekly values
oldest first.

**`unit` is required, and it is not decoration.** The five signals do not agree on one: four are
shares and `refinement_to_repair` is a ratio, so a renderer that assumes percentages prints a
healthy `2.1 : 1` as `210%`. `share` renders as a percentage, `ratio` as `2.1 : 1`, `count` as a
whole number, and a unit a consumer does not recognize prints as the raw value rather than a
guess. **`trend` is not decoration**: a rate
printed alone reads as a verdict, and these are meant to be read as direction. A four-week
deployment reports four points rather than a padded series, because padding invents history.

**`wholesale_accept` carries its session counts beside the rate.** `value` is the share of
AI-edited lines that shipped unchallenged, weighted by `lines_changed`, because a count of
sessions treats a rename and a rewrite as the same thing. `sessions` is every AI-edited session
in the window, with no change-size threshold to clear, and `unchallenged` is the subset that
shipped with no pushback, no repair and no verification. Both are required together, the same
reasoning as `model_fit`'s `split`: a numerator without its denominator is a number nobody can
place.

**`model_fit` is the fifth, and it carries a `split` as well as a rate.** `value` is the share of
sessions that ran on the class their work called for, over `sessions`; `split` breaks the same
count into `fit`, `over_provisioned` and `under_powered`. All three are required together, because
a split that reports one direction is an argument rather than a signal.

It counts **complete sessions only** — every prompt in the session that should carry a scope
does — since one dropped label silently lowers the whole session, and a session left out is not
the same as a session that missed. **A miss in either direction is a miss.** Over-provisioning is
what `priced` below puts a figure on; under-powering never carries one.

Only `verification_coverage` computes without a classifier: its verification family is detected
from what actually ran, so tool events alone are enough. A `requests_verification` prompt counts
toward it too, so a backend without a classifier undercounts this signal rather than producing the
same number by another route. The other four need prompt labels, so a backend without them omits
those fields rather than reporting a zero.

**`repair_attribution` sits beside the five, and is not a sixth.** It carries no rate, no trend and
no median: `sessions` counts the repair-heavy sessions in the window and `split` says how many of
them read which way. `context` is little context or direction before the work on a model at or
above it, `model` is normal context on a model below the work, and `task_difficulty` is normal
context and a sufficient model on mostly `open_ended` work. All three are required together, the
same reasoning as `model_fit`'s `split`.

**There is no default reading.** A repair-heavy session that matches none of the three, including
every one with no `model_fit` verdict to compare against, gets no reading, so `split` sums to at
most `sessions` and the difference is the sessions with none. Leave the block out when no session
was repair-heavy: there is nothing to attribute, and zeros would read as a finding.

It is correlational, and its thresholds are yours and provisional, which is why the contract
names the readings and not the cutoffs. One session says little; a pattern over weeks says
something. Render it with no dollar figure and no instruction.

#### `model_fit.priced`

The same sessions the signal counts, rendered in dollars at API list price: sessions by recommended
class, savings per cheaper model, an effort-suggestion count, cache behavior, and the distribution
of work sizes. A backend that cannot price any of it still reports the fit rate, which is the
measurement; this is one way of drawing it.

It carries its own `available` and `reason` rather than the section's `enabled`, because the
section can be on while pricing is off. It needs no consent flag of its own: `model_fit` already
needs a scope label per prompt, so a tenant without `prompt_collection` has no fit rate for this
to price.

Only the over-provisioned half of the signal reaches a figure. An under-powered session is counted
in `split` and priced nowhere, because the stronger model is the arm nobody ran.

**Every figure carries `basis`, which reads `API list-price equivalent, estimated upper bound`,
and both halves are load-bearing.** *List-price equivalent*: on a seat-based plan the true saving
is zero, so the number is a comparison and not money back. *Estimated upper bound*: the cheaper
model was never run, so nobody knows how many tokens it would have spent, and a weaker model that
needs three more turns can cost more than the estimate claims it saves. Render it next to the
number, not in a footnote. The schema requires it whenever pricing is available.

A saving can also be negative. Cache-read pricing does not scale with the model tier, so on a
cache-heavy session a cheaper model can cost more. Do not assume the figure is positive. A row
summed over zero sessions is zero, though, never negative.

The local report (`pheebs insights --local`) is stricter. It prices a model priced by tier at its
cheapest tier for what ran and its dearest for a cheaper candidate, so tiering never overstates a
saving, and it lists only a saving above zero. It also carries `undecided`, `unpriced` and
`price_data`, which are local only and not part of this contract. So is `with_unlabeled` on
`pushback_rate` and `wholesale_accept`, which counts the sessions that also have a prompt without a
local label, and on `repair_attribution`, which counts the sessions left out that would be
repair-heavy if those prompts were repairs.

**Claude Code only.** The numbers come from joining per-session token counts to prices, and
only Claude Code emits that telemetry. For a developer whose log has no such sessions there is
nothing to compute, and `available: false` with `insufficient_data` beats a report of zeros, which
reads as "you saved nothing" rather than "we cannot see this".

## `/insights/team` (optional, manager-only)

`GET /insights/team?days=30` with a manager's token. Same shape as `/insights` with one addition,
the cohort it answered for:

```json
{
  "days": 30,
  "team": { "kind": "tenant", "engineers": 9, "name": "Dunder Mifflin" },
  "sections": {
    "repertoire": {
      "enabled": true,
      "adoption_funnel": {
        "enabled": true,
        "practices": [{ "name": "Models", "unobserved": 2, "adopted": 2, "recurring": 5 }]
      },
      "practice_heatmap": {
        "enabled": true,
        "competencies": ["Models", "Artifacts"],
        "engineers": [
          { "developer": "michael", "competencies": [
            { "name": "Models", "state": "recurring" },
            { "name": "Artifacts", "state": "recurring" }
          ] }
        ],
        "engineers_named": 8,
        "engineers_withheld": 1
      },
      "team_stats": { "enabled": false, "reason": "not_implemented" }
    },
    "judgement_signals": {
      "enabled": true,
      "signals_by_engineer": {
        "enabled": true,
        "signals": [{ "key": "model_fit", "unit": "share" }],
        "engineers": [{ "developer": "michael", "signals": [{ "key": "model_fit", "value": 0.78 }] }],
        "median": [{ "key": "model_fit", "value": 0.55 }],
        "engineers_named": 8,
        "engineers_withheld": 1
      },
      "dollar_savings": { "enabled": false, "reason": "not_implemented" }
    }
  }
}
```

**Why a separate route rather than a mode on `/insights`.** `/insights` promises the caller's own
data and nothing else, in this document and in the schema. Two of the eight team views name
individuals. Adding a mode would have made that promise conditional on a query parameter, and a
promise with an exception in it is not one a reader can rely on. The naming lives behind its own
path, its own role check and its own status code instead, so each route says one true thing.

**Manager-only, enforced on the backend, every call.** The role lives on the token's record, and
the route resolves it the same way it resolves identity. Nothing the developer controls on their
machine grants it: not the cached `role` from `/validate-token`, not a config key, not a flag. The
client hiding `--team` from an engineer is a courtesy, and you should assume a client that does not.

A backend that serves this route but has no way to mark a token a manager answers `403` to every
caller, which is right rather than a gap — no token on it is a manager's. One that does not serve
team views at all answers `404`, and the client reports an unavailable route. Both beat `401`,
which sends a manager off to fix a token that is fine.

**Who appears by name.** A developer with `opt_out` set is never a row in `practice_heatmap` or
`signals_by_engineer`. They still count everywhere that names nobody — the funnel, the team stats,
and the medians — because dropping them from an aggregate misstates the team without protecting
anyone. Those two views carry `engineers_named` and `engineers_withheld` so a manager can tell a
nine-row table over a team of nine from the same table over a team of twelve. `engineers_withheld`
is a count and never a list; naming who was withheld defeats withholding them.

Note what that means for the median on `signals_by_engineer`: it is computed over the whole cohort,
not over the rows shown. It answers "is this normal here", and a median over a filtered team
answers a different question while looking identical.

**Availability is per view, not just per section.** The eight views do not cost the same to build.
`practice_heatmap` needs the event stream; `signals_by_engineer` needs classifier labels;
`dollar_savings` needs a price table and per-session token counts on top of those. Each view
carries its own `enabled` and `reason`, so a backend reports the seven it can rather than dropping
the section. The same three reasons apply, and `insufficient_data` still must never render as a
zero.

**Parts, not percentages**, as everywhere else here. `adoption_funnel` sends three engineer counts
per practice, not a recurring share, and may add a fourth, `insufficient_data`, for engineers whose
state cannot be judged yet, so the rows sum to `engineers`. `team_stats` sends counts against stated denominators —
`team.engineers` for the reuse stats, its own `repos` for the repo stats. `wholesale_watch` sends
unchallenged over total for this window and the one before, rather than two shares and a delta: a
share that moved from 31% to 38% over a shrinking team is not the movement those numbers suggest.

`dollar_savings` is the exec rendering of `model_fit`, not a dimension beside it, and it carries
the same `basis` under the same rule: render it next to every figure. Its `coverage` splits the
window four ways — complete, incomplete, no telemetry, unpriced — and they do not collapse into
each other. A session with no usage telemetry is not a session whose model is missing from your
price table; the first is a gap in what reached you, the second is one you can close this afternoon.

`repair_attribution` is the engineer's block summed across the team, under the same caveats. It
names nobody, so opted-out developers count in it. Unlike the engineer's, it is sent with zeros
when the team had labeled work and none of it was repair-heavy, since that is a statement about the
team; a team with no labeled work answers `insufficient_data`.

**A cohort smaller than the tenant is not defined today, and does not need to be.** Every response
names what it answered for, so a backend can grow a selector later, a client reading tenant-wide
reports keeps reading correctly, and one that wants a sub-team asks for it already knowing the
shape of the answer.

## Building one

Start from [`examples/backend-node/server.js`](../examples/backend-node/server.js) — it implements
all three required routes, serves the optional `/ingest/batch` idempotently on `event_id`, answers
`/insights` with `enabled: false`, leaves `/insights/team` unimplemented so it falls through to a
`404`, appends to JSONL, and runs with `node server.js`. Point a client at it:

```bash
pheebs config set base-url http://localhost:8787
pheebs config set token pheebs_local
```

It is a teaching implementation: tokens are not real, storage is a file, and there is no
authentication worth the name. Do not deploy it.

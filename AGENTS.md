# AGENTS.md

Canonical agent context for this repository. `CLAUDE.md` imports this file.

## What Pheebs is

Pheebs captures how developers interact with AI coding agents. It registers hooks
in Claude Code, turns each hook payload into a generic event,
writes it to a local JSONL log, and optionally sends it to a backend the user
configures. It ships local-only: `DEFAULT_BASE_URL` is the empty string, so an
install that is never pointed at a backend sends no event. Prompt classification
is the one thing that leaves the machine by default (invariant 1).

The pipeline, the event envelope, and the contract are described in
[`docs/architecture.md`](./docs/architecture.md). Read it before changing what
gets emitted. Do not restate it here or in the README.

## What mistakes cost

This is a privacy-sensitive tool that runs inside other people's coding sessions.
The failure modes are not equal, and three of them are unrecoverable:

- **Leaking content.** Prompt text, source, or file paths reaching disk or the
  network is a breach of the promise in [`PRIVACY.md`](./PRIVACY.md). It cannot be
  taken back once shipped.
- **Breaking the user's session.** A hook that throws, hangs, or blocks makes the
  user's agent worse. They will uninstall, and they will be right to.
- **Corrupting the measurement.** An event that encodes our interpretation rather
  than a fact poisons every consumer downstream, including consumers that do not
  exist yet. A wrong number is worse than a missing one, because it is trusted.

## Invariants

Binding on any change. If a change cannot hold all of these, it is the wrong
change.

1. **Never persist or transmit prompt or session content anywhere except the
   user-configured sink.** Raw payloads, shell command strings, tool responses,
   diffs, and file paths may be read in-process to derive a small tag or an
   integer, then must be discarded. The single exception is prompt
   classification, on by default and switched off with `config set classify off`.
   It sends the prompt, and the last 600 characters of the agent's previous
   message text, nowhere but the developer's own configured model provider or
   gateway (on Anthropic, the account stored with `claude /login`) through a
   headless `claude -p`, and stores the returned label rather than the text. No
   Pheebs backend receives either. It needs no backend or token, but honors the
   developer's opt-out. The account is the session's own unless the session
   authenticates some other way (an env key or an `apiKeyHelper`, which the child
   does not use). Where one is set, classification that is only on by default runs
   nothing; only `config set classify local` sends then, and it warns. It runs on
   Claude Code prompts only.

   Paths the client wrote to itself are not session content and are covered
   separately: `~/.pheebs/installs.json` records the agent config files `init`
   created, because nothing else can find them once the default scope spreads the
   hooks across repos. It stays on disk owner-only (0600, an ACL on Windows),
   never enters an event, and never crosses the network. Nothing else may join
   it: a path that came from a payload is still read-and-discard.
2. **Hooks never break or slow the user's session.** Remote failures degrade
   silently, never throw into the hook. Claude Code runs its hooks with
   `"async": true`, but the agent can still wait on the process, so any
   network call a hook makes is bounded by a timeout. Ingest leaves the hook
   path entirely: the hook queues the event and a detached flusher sends it.
   The local JSONL log is the durable copy.
3. **Contract changes require a version bump and a doc update.** A change to
   `openapi.yaml` or to the event envelope lands together with
   [`docs/backend-contract.md`](./docs/backend-contract.md) and a version bump.
   A backend written against the old contract must be able to tell.

## The schema rule

Pheebs is the generic, unbiased event layer. Every model built on top is a
consumer, never a driver of the schema.

- **Never emit goal-shaped metrics.** No `tier_3_detected`, no scores, no
  verdicts. Emit facts and let the consumer compose them. A field that only makes
  sense to one consumer's scoring model does not belong in an event.
- **Prefer the raw component over a pre-judged rollup.** A derived tag such as
  `tool_intent` or `role` is a convenience, allowed only while it stays coarse,
  generic, and privacy-preserving, and only while the field it derives from is
  still emitted. `role` is legitimate because `agent_type` ships beside it.
- **Where measurement is capped by principle, say so.** Never invent a proxy.
  Some things are unmeasurable by design (no prompt text, no paths) and some by a
  vendor's hook surface. Document them as out of scope rather than faking
  coverage.
- **Absent is not zero.** `lines_changed` stays unset on an unrecognized shape and
  `rule_attachment_count` is omitted for a rule-less list, because a `0` would be
  indistinguishable from a surface that does not populate the field.
- **Classification tables are table-only.** `classifyRole` maps known agent types
  through `AGENT_ROLES` with a `generate` default and never infers from a name, so
  a `generate` agent is never falsely credited with a review pass. Extend the
  table; do not add a heuristic.

## Commands

```bash
npm run build                      # wipes dist/, then tsc → dist/
npm run lint                       # Biome
npm run format                     # Biome, writes changes
npm run typecheck                  # tsc --noEmit
npm test                           # Vitest
npm run test:coverage              # Vitest with v8 coverage

pheebs hook <event>                # Claude Code hook, reads JSON from stdin
pheebs hook-cursor|hook-codex <event>  # No-ops kept so an old Cursor or Codex install never fails
pheebs init                        # Register Claude Code hooks, project-local
pheebs init --global               # User-level config instead
pheebs doctor [--global|--project] # Verify hooks (both scopes by default)
pheebs scan                        # Scan repo for AI-config artifacts
pheebs uninstall                   # Clear hooks and any old exporter config, including an old Cursor or Codex install
pheebs insights [--days N|--json]  # The caller's own report from the backend /insights
pheebs insights --team [--days N|--json]  # A manager's team report, computed here from the team's events
pheebs insights --local [--days N|--json] # Repertoire and verification coverage from the local log, no request; the default with no backend
pheebs insights --explain [term]   # What a report term means, or the list of terms; reads no log, makes no request
pheebs config list|set|unset       # base-url | auto-update | classify | token
pheebs flush                       # Send the queued events now (hooks start it with --linger)
```

Biome (`biome.json`) lints and formats; Vitest (`vitest.config.ts`) runs
`test/*.test.ts`. The CLI is tested end to end against the built `dist/cli.js`,
so run `npm run build` before the CLI tests mean anything.

## Key paths

| Path | What it owns |
| --- | --- |
| `src/cli.ts` | Entry point. Dispatches hook commands and `init` / `doctor` / `scan` / `config` / `insights`. |
| `src/hooks/types.ts` | Shared types, `AI_TOOLS`, and the `EVENTS` enumeration of every event name. |
| `src/hooks/definitions.ts` | `ALL_DEFINITIONS`, `getHookDefinitionsForTool`, `isPheebsEntry` (which also matches an old `hook-cursor` or `hook-codex` entry), `buildHooksConfig`. |
| `src/hooks/definitions.claude.ts` | The hook registrations. `PreModelSwitch` is deliberately unregistered: it fires ahead of a gate that can cancel the switch. |
| `src/hooks/handler.ts` | `handleHookEvent`. Validates the event, reads stdin, runs the extractor, derives tags, writes the entry. Drops a payload that carries `cursor_version`, because Cursor also runs the hooks in `.claude/settings.json`. The place where capture decisions live. |
| `src/hooks/intent.ts` | `tool_intent` and the `vcs_action` sub-tag from tool names and shell commands. Ordered keyword table is the single place to extend. |
| `src/hooks/role.ts` | `classifyRole` over the `AGENT_ROLES` table. |
| `src/scanner.ts` | Project-scoped scan for AI-config artifacts. Records presence and counts, never paths or contents, never user-level config, never git history. |
| `src/commands/init.ts` | Hook registration, merging and deduplicating into Claude Code's settings file. |
| `src/commands/uninstall.ts` | Clears hooks and any old exporter config from both derived scopes (including `~/.claude` when `CLAUDE_CONFIG_DIR` points elsewhere and it holds a pheebs hook) plus every recorded install, and an old Cursor or Codex install through `src/legacy.ts`. Best-effort per file, and forgets only the paths it actually cleared. |
| `src/legacy.ts` | Where an old Cursor or Codex install is cleared: their config paths and the removal of pheebs entries (and Codex's `[otel]` table) from them. Writes no hook. The scanner still reads their repo files. |
| `src/commands/doctor.ts` | Presence check via `isPheebsEntry`. Checks both scopes unless one is named, because either is a real install and a double install fails the check. |
| `src/commands/path.ts` | `resolveSettingsPath(project)`, the one place Claude Code config-file locations are resolved, and `claudeConfigDir`, the one reader of `CLAUDE_CONFIG_DIR` (empty is unset, relative resolves against the cwd). `userSettingsPaths` adds `~/.claude` for `uninstall` and the OTel cleanup when it holds a pheebs hook. |
| `src/otel.ts`, `src/otel-cleanup.ts` | Removal only: the OTel env an older `init` wrote into Claude Code's settings, found through the registry plus the derived paths. Runs at a session start, on `init`, `uninstall`, and a change to the endpoint or token. Delete both once no supported client version can have written it. `--no-otel` is an accepted no-op. |
| `src/backend-config.ts` | `~/.pheebs/config.json`. `hasBackend()` is the gate every network path checks. |
| `src/installs.ts` | `~/.pheebs/installs.json`, the paths `init` wrote. Project-local is the default scope, so the hooks live in a file per repo and nothing else knows where those are. Local only, never part of an event. |
| `src/transport.ts`, `src/transports/http.ts` | The one seam for backend calls. Ingest queues to the outbox and starts a detached flusher, never touching the network on the hook path. |
| `src/outbox.ts` | `~/.pheebs/outbox/`, the send queue: one file per event renamed into place, capped, scoped to the backend and token it was captured for, with a single-flusher lock. Holds only the stripped envelope. |
| `src/flusher.ts` | `pheebs flush`. Batches to `/ingest/batch` with backoff on 429, 5xx, proxy timeouts and network errors; falls back to one `/ingest` per event on a backend without the batch route, never resending one that may have arrived. |
| `src/event-id.ts` | The UUIDv7 `event_id` every event carries, so a backend can store a resend once. |
| `src/token.ts` | Token at `~/.pheebs/.token` (owner-only: 0600, an ACL on Windows), validation, cached identity, `opt_out` and `role`. A session start revalidates the token at most every 12 hours, bounded at 2 seconds: it runs after the event is written, resolves the id of a token stored offline, deletes a revoked one (and discards its send queue), retries an unanswered check after an hour, refreshes the role, and only ever narrows `opt_out`, so an opt-in still waits for `config set token`. The cached role only decides whether `--help` mentions `--team`; the backend decides who is answered. |
| `src/classify.ts` | Prompt classification: on unless `classify` is `off`, skipped for an opted-out developer, degrades to `prompt_intent: "unclassified"`. |
| `src/classify-local.ts`, `src/codebook.ts` | The classifier: a headless `claude -p` of the developer's own, with hooks, settings, MCP, transcripts and telemetry switched off in the child, and a pinned model. The codebook's hash is pinned to `CODEBOOK_VERSION`. |
| `src/shell-auth.ts` | The names of shell credentials Claude Code strips from hooks, recorded in `~/.pheebs/alternate-auth.json` by commands run in the shell and read by the prompt hook. Names only, and never removed once recorded. |
| `src/transcript-context.ts` | The end of the agent's previous message, read from a bounded tail of the transcript for classification. Never persisted or logged. |
| `src/insights.ts` | `fetchInsights(days)`, and `getReport`, the one authenticated `GET` every report route goes through. Redirects are manual, because a followed one would draw a report from a host the developer never configured, and the body is capped at 4 MB, because the 10s abort does not bound a fast link. Every failure returns a printable message. |
| `src/insights-normalize.ts` | The single boundary against an untrusted `/insights` response: shape guards, range checks, own-property lookups, control, ANSI and bidi stripping, bounded rows and string lengths. Also escapes the raw body for `--json`. |
| `src/insights-render.ts` | The report as pure functions over a normalized `Report`, guarding nothing itself. Sparklines, gauges and aligned tables per [`docs/ai-proficiency-model.md`](./docs/ai-proficiency-model.md). An unavailable section prints one reason line, never a zero; a trend under two points gets no chart; block glyphs fall back to ASCII. Emits no colour, so the output is identical piped, in CI, and to a reader who cannot distinguish red from green. |
| `src/insights-team.ts` | `fetchTeamReport(days)`: reads the roster, walks each named developer's events from core's `teamSince`, and has core compute the team views. Parses both answers strictly and refuses the whole report on a broken one, because a figure over part of a team reads as one over all of it. Bounds the pages, their total size and the total time, counts opted-out developers without a handle, and writes nothing to disk. |
| `src/insights-team-normalize.ts`, `src/insights-team-render.ts` | The same two halves for the team report, reusing the engineer report's primitives. Availability is per view, so a view that is off prints its reason; counts print beside the denominator the report states; the heatmap and the engineer table withhold opted-out developers by count, never by name. |
| `src/commands/insights.ts` | `pheebs insights [--days N] [--json] [--team \| --local]` and `pheebs insights --explain [term]`. Argument parsing (both `--days` spellings) and render options (terminal width, falling back to 80 off a TTY). Computes nothing itself: the backend produces the engineer's numbers, core computes the team's from its events, or the local log does when there is no backend or `--local` is given. |
| `src/explain.ts` | The glossary `--explain` prints, copied from [`docs/ai-proficiency-model.md`](./docs/ai-proficiency-model.md) because the package does not ship the docs: change the doc first, and `test/insights-explain.test.ts` fails until the copy matches. |
| `src/insights-local.ts`, the `@eversynced/pheebs-core` package | The report without a backend: `insights-local.ts` reads the log from disk, and `buildLocalReport` in [`@eversynced/pheebs-core`](https://github.com/Eversynced/pheebs-core), which does no I/O, computes the `repertoire` section under the registry's practice definitions and the model's window and placement rules, verification coverage and the Tokens section (counts from the session transcripts, no dollars), in the contract's shape so normalize and render draw it unchanged. Split-phase delivery reads the session's model timeline and counts a change whose model it cannot resolve as undecided, never as a miss. Verification coverage counts a request for a check only when its prompt carries a label under a gated classifier version, and counts the checks the agent ran either way, so it never needs the gate. The signals built on prompt labels count only labels the local classifier wrote (`COMPATIBLE_LOCAL_VERSIONS`), and the model signals read usage that `src/local-usage.ts` adds to the log when nothing is sent. |
| `src/usage-sessions.ts` | `~/.pheebs/sessions/`: one record per Claude Code session the hook has seen, holding the tool, session id, codebase, a hash of the backend endpoint, when Pheebs first saw the session and the last hook's time, and no path (the only file a hook writes; gone after 30 idle days), and `usage-state.json`, the flusher's one file under a lock: byte offsets per session (180 days) and digests of the requests already counted so a copied history is not counted twice (180 days, 250,000 at most), all for one endpoint and reset when it changes. Written owner-only, local only, never part of an event. |
| `src/local-usage.ts` | The usage read when nothing is sent: the `local` endpoint key a hook records a session under, and `readLocalUsage`, which `pheebs insights` runs to write a session's usage events into the local log, never to the network or the outbox. |
| `src/prices.ts` | The `Pricer` that core's priced block calls, over the list prices bundled in `@pydantic/genai-prices` (pinned exactly, no request). Strips the context-window suffix, adds cache back into the library's input total, prices a tiered model at its cheapest tier for the low bound and its dearest for the high one, and gives no price to a model it does not know. `PRICE_DATA_AS_OF` is the pinned release's day, checked against the pin by a test. |
| `src/transcript-locate.ts`, `src/transcript-usage.ts`, `src/usage-collect.ts` | Finding a transcript from its session id, in bounded searches of the agents' config directories (nothing is stored), the readers that sum a transcript's tokens by model into integers, and the flusher step that queues `session_token_usage` for sessions that ended or went quiet. The transcript is read in-process and discarded. |
| `src/config.ts` | Codebase id resolution: env override, git remote `org/repo`, then `local/<folder-name>`. Directory name only, never a full path. |
| `src/developer-id.ts` | The local `developer` label: the stored token id, falling back to a hashed git email, cached per session in `~/.pheebs/.developer-handles.json` so `git` is not spawned on every event. Resolved without a network call. |

## Scope

`init` defaults to project-local and `--global` selects user-level; `doctor` checks
both unless one is named, because either is a real install. The default is
project-local because a user-level install fires in every repo on the machine, the
developer's personal code included, and each of those sessions sends its
`org/repo` slug as `codebaseId`. Per-repo opt-in is the only gate the client
has short of the per-developer `opt_out` on the token. Claude Code merges the two
settings files rather than overriding, so both installs present means every hook
fires twice; `init` detects that and offers to remove the user-level copy, and `doctor` fails
on it.

Because the default scope writes a file per repo, `init` records every path it writes in
`~/.pheebs/installs.json` (`src/installs.ts`). Without that record, `uninstall` and the OTel cleanup reach only the current
directory, and every other repo keeps its hooks and any exporter config an older version wrote.

## Old Cursor and Codex installs

Claude Code is the only supported agent. `pheebs hook-cursor` and `pheebs hook-codex`,
which an old Cursor or Codex install still calls, exit 0 silently without
reading stdin, writing, or sending, and `init`, `doctor` and `scan` refuse
`--cursor` and `--codex` with a pointer to `pheebs uninstall`, which clears the old
hooks and Codex's exporter table. Old log lines with a Cursor or Codex `ai_tool`
are still read as they are, by `insights --local` and the readers under it.

## Before trusting a payload assumption

Vendor hook docs are young and drift, and assumptions about which fields a
payload carries are often wrong.
[`docs/spike-findings-ledger.md`](./docs/spike-findings-ledger.md) is the
append-only record of what has been empirically verified.

- Check the ledger before trusting a doc, or the absence of a field, for any
  payload assumption. If it is not there, verify it, then add an entry.
- After any spike that confirms, contradicts, or refines a payload belief, record
  it using the entry template in that file.
- If the finding changes what a detector can claim, update
  [`docs/ai-proficiency-model-practice-and-signal-registry.md`](./docs/ai-proficiency-model-practice-and-signal-registry.md)
  and cite the ledger.
- The privacy line applies to findings too: describe payload shape, never real
  prompt text, source, or file paths.

## Conventions

- **ESM project.** `"type": "module"`; lifecycle scripts in `scripts/` are CJS
  (`.cjs`) for Node compatibility.
- **Comments explain why, never what.** No ticket IDs or tracker links in source
  or comments, the sole exception being a ticket inside a `TODO`/`FIXME` that
  exists to be removed. [`CONTRIBUTING.md`](./CONTRIBUTING.md) is the binding
  rule, including for generated code. Read it before writing or reviewing here.
- **Docs.** [`docs/documentation-rules.md`](./docs/documentation-rules.md) says
  which file owns what. Link, never duplicate.
- The consumer lens lives in
  [`docs/ai-proficiency-model.md`](./docs/ai-proficiency-model.md) and its
  registry. Read them to know what a detector is for, never as a schema spec.

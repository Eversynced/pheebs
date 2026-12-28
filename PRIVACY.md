# Privacy

Pheebs runs inside your coding agent and watches everything you do with it. That is an
uncomfortable amount of access, so this document says exactly what it records, what it cannot
record, and where it goes — in enough detail that you can check the claims against the source.

Three facts up front, because they determine everything else:

1. **Out of the box, no telemetry leaves your machine.** No backend endpoint ships with the client
   (`DEFAULT_BASE_URL` is the empty string in [`src/backend-config.ts`](./src/backend-config.ts)).
   Until someone sets one, Pheebs writes JSONL to `~/.pheebs/logs/` and sends no event, no prompt,
   and nothing else anywhere.

   One thing does still contact the network, and it carries no telemetry. We would rather name it
   than let you find it:
   - **Self-update**: **off by default.** If you opt in with `pheebs config set auto-update on`,
     a session start checks npm for a newer release once a day
     ([`src/auto-update.ts`](./src/auto-update.ts)). Left alone, it never runs — `pheebs doctor`
     tells you when a newer version exists instead.
   - **Local classification**: **off by default.** If you opt in with
     `pheebs config set classify local`, each Claude Code prompt, with the end of the agent's
     previous message, goes through your own `claude -p` to whichever model provider your Claude
     Code uses (Anthropic by default, or Bedrock or Vertex when configured), with or without a
     backend. Only the label is stored. See [Local mode](#local-mode).
2. **One feature sends raw text off your machine, and only one:** prompt classification. It is
   gated on consent (or, in local mode, sent only through your own Claude Code), disableable, and
   described in full below. In local mode it also sends the end of the agent's previous message.
   Everything else is derived locally and sent as a short tag.
3. **Pheebs captures Claude Code sessions only.** No other agent is recorded.

## Three setups

Which of these you run decides what is written and what is sent. The first is the default.

| Setup | Written on your machine | Sent off it |
|---|---|---|
| **Local only** (no backend endpoint; `pheebs insights --local` reads the log) | The event log in `~/.pheebs/logs/`, your settings in `~/.pheebs/config.json`, the paths `pheebs init` wrote in `~/.pheebs/installs.json`, small state files (a developer-handle cache and, if you opt in to self-update, an update-check timestamp), a record per session and one read-state file in `~/.pheebs/sessions/`, and the token counts `pheebs insights` reads from finished sessions' transcripts (integers and a model id, as rows in the log). | Nothing, unless you opt in to self-update or `classify local` (see above). |
| **Local plus backend** (endpoint and token set) | Everything above (with a backend, the background process writes the token rows to the log as it queues them), plus the send queue in `~/.pheebs/outbox/` and your token in `~/.pheebs/.token`. | Each event's envelope and tags (see [The envelope](#the-envelope)) in batches, the token counts as `session_token_usage` events, a token check at session start (about every 12 hours, sooner after an unanswered check), when you set the token and when you switch to `classify local`, and the `pheebs insights` request. No prompt text. |
| **Backend with prompt classification** (as above, and your tenant has `prompt_collection` consent) | The same as the second row. The prompt text is not written, only the label that comes back. | Everything in the second row, and each prompt's text to the backend's `/classify-prompt`, which answers one label. See [Prompt classification](#prompt-classification--the-one-exception). |

A token stored without an endpoint is kept in `~/.pheebs/.token` and never used. An endpoint without a token writes and sends the same as this setup: the log only, no send queue and no request to the endpoint, prompt classification included. Only `pheebs insights` differs: it stops with an error asking for a token, and `pheebs insights --local` still reads the log. `pheebs config set classify local` is a fourth choice, independent of the three: the prompt and the
end of the agent's previous message go to a headless `claude -p` of your own, and the Pheebs
backend gets neither. See [Local mode](#local-mode).

## What a row looks like

Every event is one JSON line. This is a row exactly as [`src/logger.ts`](./src/logger.ts) writes it, from a `Bash` tool call
running `npm test`:

```json
{"source":"hook","event":"tool_use_completed","developer":"unknown","codebase":"test/local-only",
 "ai_tool":"claude_code","session_id":"smoke-1","timestamp":"2026-08-25T16:44:00.830Z",
 "version":"0.15.0","tool_name":"Bash","duration_ms":12,"tool_intent":"test_run"}
```

The command was `npm test`. What is recorded is `tool_intent: "test_run"` — the string `npm test`
never appears in the row and never leaves the process.

## The envelope

Present on every event:

| Field | What it is |
|---|---|
| `timestamp` | ISO time |
| `source` | always `hook` |
| `event` | one of 16 event names (see [`src/hooks/types.ts`](./src/hooks/types.ts)) |
| `developer` | your token's id once the token has been validated, otherwise `dev-XXXXXX` (a truncated hash of your git email), otherwise `unknown`. Resolved locally, with no network call ([`src/developer-id.ts`](./src/developer-id.ts)) |
| `codebase` | `PHEEBS_CODEBASE_ID` if set, else `org/repo` from your git remote, else `local/<folder-name>` (no remote, or started outside a repo), else `unknown` |
| `ai_tool` | `claude_code`. Rows written by an earlier version can also say `cursor` or `codex`, and are still read |
| `session_id` | the agent's own session identifier |
| `version` | the Pheebs version that wrote the row |
| `event_id` | a random, time-ordered id for this one event, so a backend can store a resend once |

`developer` is only ever the local label. When a backend is configured, the server stamps identity
from your token and ignores the client-supplied value — the client strips `developer` before
sending ([`src/transports/http.ts`](./src/transports/http.ts)).

### The send queue

With a backend and a token set, each event is also written to `~/.pheebs/outbox/` until it is
sent, and a short-lived background process, `pheebs flush`, sends the queue in batches. The queue
holds exactly what the network receives, the envelope with `developer` stripped, and nothing the
local log does not already hold. It is owner-only on macOS and Linux (files 0600, directory
0700); on Windows it inherits your profile folder's permissions. Sent events are deleted, the
queue is discarded if you point Pheebs at a different backend or token, or unset either, and
`pheebs uninstall` removes it.

## What is never recorded

- **Source code and file contents.** Nothing reads the contents of a file you are editing. (The
  repo scan does parse your *agent config* files, such as `.claude/settings.json`, in-process, to
  answer "are hooks configured?" as a boolean. Nothing from them is persisted.)
- **File paths.** Not the file being edited, not the working directory.
- **Prompt text**, except through classification (below). `prompt_length` — a character count —
  is recorded instead.
- **Command strings.** A shell command is read in-process to derive a tag and then discarded.
- **Tool output.** A Claude Code `tool_response` is read to count changed lines and never persisted.
- **Git history, authorship, or diffs.** The repo scan uses git only to locate the repo root.

The one path-derived value in the whole system is the **name** of your working directory — not
its path — used as a `codebase` label when no git remote resolves. `/home/you/secret-project`
records as `local/secret-project`.

## Derived tags: raw in, small string out

Several fields are computed from something sensitive. The bargain is the same each time: the raw
value is read in-process, a short tag is derived, and only the tag is persisted.

| Tag | Derived from | Possible values |
|---|---|---|
| `tool_intent` | the shell command or tool name | `test_run`, `build`, `typecheck`, `lint`, `vcs`, `read`, `edit`, `other` |
| `vcs_action` | a `vcs` command | `worktree`, `commit`, `push`, `pr_create`, `other` |
| `command_sequence` | a chained shell command | each segment's tag joined by its operators, such as `test_run && push`; absent for a single command |
| `command_name` | a leading `/command`, or `tool_input.skill` | the command or skill name |
| `mcp_server_name` | the `mcp__<server>__<method>` tool name (Claude Code) | the server name only |
| `role` | the sub-agent's `agent_type` | `review`, `generate` |

`git commit -m "fix the auth bug"` records `tool_intent: "vcs"` and `vcs_action: "commit"`. The
message is not recorded. `npm test && git push` also records `command_sequence: "test_run && push"`.
That is tags and the operators between them, never the command text.

## The repo scan

On session start, Pheebs scans the repo for AI-config artifacts and emits one `artifact_found`
event per type found, carrying `artifact_type`, `count`, and `last_modified_bucket` — never paths,
never contents, never who wrote them. It is **project-scoped**: it never reads `~/.claude/` or any
other user-level config. Outside a git repo it does nothing.

## Per-event fields

Beyond the envelope, each event carries fields specific to it. These are copied from the agent's
hook payload by the three extractors in [`src/hooks/handler.ts`](./src/hooks/handler.ts).

**Common:** `tool_name`, `duration_ms`, `prompt_length`, `agent_type`, `agent_id`,
`stop_hook_active`, `trigger_type`, `reason`, `model`, `start_source`, `expansion_type`,
`is_interrupt`.

**Claude Code also:** `permission_mode` and `effort` (on every event), `command_source`,
`background_task_count`, `session_cron_count`, on a mid-session model switch `from_model`,
`to_model` and `switch_source` (two model ids and the vendor's own coarse reason for the switch —
never the surrounding cache or cost estimates the same payload carries), and on background tasks
`task_id`, `task_subject`, `teammate_name`, and on the Agent tool's `tool_use_completed` the model the
subagent ran on (`subagent_model`, read from the result's `resolvedModel`), the call's own `model`
(`requested_model`) and its `agent_type`. Each model id is kept only if it is a short model-id token,
and the subagent's prompt and output in the same response are never read.

**Session token usage:** for Claude Code, after a session ends or goes quiet, the
background process reads the agent's transcript on your machine, adds up the tokens by model, and
queues one `session_token_usage` event per model with `model`, `from_subagent`, `input_tokens`,
`output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens` and
`usage_source`. Only integers and the model id leave the transcript; its text, tool output and
paths are read past and dropped. No transcript path is stored: a hook records only the session id,
tool, codebase, timestamps (including when it first saw the session, so usage from before you installed is never counted) and a hash of the backend address in `~/.pheebs/sessions/` (owner-only on
macOS and Linux, your profile folder's permissions on Windows, local, never sent, removed after 30
idle days, and by `pheebs uninstall`), and the background process finds the file
from the session id. With no backend and token the record is made too, marked as local, and nothing is sent: `pheebs insights` reads the transcript on your machine and writes the same integers and model id into your local log, so the model-fit signals have usage to read. One state file beside the records (byte positions per session, named by a hash, and digests of request ids, with no id, text or path) is kept 180 days, names the backend address (a hash) it was built for, so a resumed session is not counted twice and a copied history is skipped, and `pheebs uninstall` removes it too.

> **Two of these are free text.** `task_subject` and `teammate_name` (Claude Code background
> tasks) are recorded **verbatim** — a task subject is a human- or model-written title, e.g.
> `"Set up Biome (lint + format)"`. Everything else above is an identifier, an enum, a boolean, or
> a number. If that is not acceptable for your repo, do not enable Pheebs on it; there is no
> per-field switch today.

Note that `agent_type` is stored as well as being the input to the derived `role` tag — the raw
field ships beside the tag deliberately, so a consumer is not locked into our classification.

## Old installs

An older version of `pheebs init` also wrote an OpenTelemetry export into Claude Code's settings,
pointed at the backend with your token in its headers. Current versions remove it. A session start,
and setting or clearing the endpoint or clearing the token, sweep every file they know about
([`src/otel-cleanup.ts`](./src/otel-cleanup.ts)). `pheebs init` and `pheebs uninstall` clean the
settings file they handle ([`src/otel.ts`](./src/otel.ts)). `--no-otel` is still accepted and does
nothing.

## Prompt classification — the one exception

On `prompt_submitted`, Pheebs can send your prompt to a backend `/classify-prompt` route, which
returns a single intent label. This is the only feature that sends raw text off your machine.

**In the default mode it requires all of:** classification enabled (default on), a backend endpoint configured, a
stored token, and that token's tenant carrying `prompt_collection` consent
([`src/classify.ts`](./src/classify.ts)). No prompt text is sent unless every one of them holds.

The two failure shapes differ, and the difference is checkable in your own log:

- **Classification off** — the event carries no `prompt_intent` field at all.
- **On, but missing an endpoint, a token, or consent** — the event records
  `prompt_intent: "unclassified"`, and still no prompt text is sent.

What is stored is the label — `prompt_intent`, plus optional `requests_verification`,
`classifier_version` and `task_scope` (how large the classifier judged the task, never which model
should do it). **The prompt text itself is never written to your log and never stored by
Pheebs.**

Turn it off completely:

```bash
pheebs config set classify off
```

That is a client-side switch: with classification off, `classifyPrompt` returns before reading
your token or contacting anything.

### Local mode

```bash
pheebs config set classify local
```

The prompt goes to a headless `claude -p` on your machine, and from there to whichever model
provider your Claude Code uses: Anthropic by default, under your `/login` account, or Bedrock or
Vertex when configured. With it goes the end of the agent's previous message: up to the last 600 characters
of its text, which can contain code, file paths or anything else the agent wrote. Pheebs reads it
from the last 1 MB of the session's transcript
([`src/transcript-context.ts`](./src/transcript-context.ts)), without tool calls or tool results.
Pheebs writes neither to disk; only the label is stored.

An `ANTHROPIC_API_KEY` in the environment is removed from the child, because headless Claude
Code would use it even where you declined it. So on the default provider both reach the account your session used unless
the session itself authenticates some other way: an approved env key, or an `apiKeyHelper` in
settings, which the child does not load; `pheebs config set classify local` warns when it finds
either. Pheebs's backend never receives them, so the tenant's `prompt_collection` consent is not
required. Your opt-out still is: an opted-out token
gets `prompt_intent: "unclassified"` and nothing is run ([`src/classify-local.ts`](./src/classify-local.ts)).

- **Claude Code only.** Nothing from any other agent is sent anywhere.
- **No second transcript, no telemetry.** The child runs with `--no-session-persistence`, and
  hooks, settings, MCP servers and telemetry are switched off in it, so the classification
  call is not exported as your own usage.
- **Managed settings still apply.** Policy settings an organization deploys load in the child
  too, so a managed hook or a managed telemetry `env` block runs there as it does in your session.
- **Windows needs the native `claude.exe`.** An npm-installed `claude.cmd` cannot be started
  without a shell, so every prompt records `unclassified`.
- **The label still reaches your backend**, as `prompt_intent` on the event, with a
  `classifier_version` that starts `claude-code:`.

Be precise about what the guarantee is worth. With consent enabled, the honest sentence is not
"prompt text never leaves the machine" — it is "prompt text leaves the machine, reaches the
backend you configured, is classified into one word, and is not persisted by Pheebs." What the
backend does with it is a property of that backend. If you run your own, that is your call to
make; if you use someone else's, ask them.

## The insights command

With a backend configured, `pheebs insights` makes one authenticated `GET /insights` to it and
renders the report in your terminal ([`src/insights.ts`](./src/insights.ts)). It is the only
outbound request that reads rather than writes: no event is emitted, no hook path runs, and
nothing is added to `~/.pheebs/logs/`. The response is held in memory for as long as it takes to
print it.

With no backend endpoint set, or with `--local`, the command makes no request at all. It reads
`~/.pheebs/logs/` and computes the repertoire, the judgement signals, the token counts and
verification coverage on your machine ([`src/insights-local.ts`](./src/insights-local.ts) reads the
log and [`@eversynced/pheebs-core`](https://github.com/Eversynced/pheebs-core) computes the report).
What it reads is held in memory to count. When the log is the source, meaning no backend endpoint or
no token, it also adds the token counts and model ids it reads from the transcripts of finished
sessions to the log, as `session_token_usage` rows. With an endpoint and a token set, the background
process has already written them and `--local` adds nothing.

## See it for yourself

The local JSONL is the durable copy and it is plain text. Read it:

```bash
tail -qn 20 "$(ls -t ~/.pheebs/logs/*.jsonl | head -1)"
```

(`-q` suppresses the filename headers `tail` would otherwise print — those headers are absolute
paths, which is exactly what this document says Pheebs does not record. The `ls -t` picks the most
recent log rather than 20 lines from every file you have ever had.)

On Windows, in PowerShell, the same check reads the newest log and prints no file name:

```powershell
Get-Content -Tail 20 (Get-ChildItem ~/.pheebs/logs/*.jsonl | Sort-Object LastWriteTime | Select-Object -Last 1).FullName
```

Nothing is sent through the event transport that is not in those rows, minus `developer`, which
the client strips so the server can stamp identity from your token. (An old install's export is
covered under [Old installs](#old-installs).)
If a row looks wrong, that is a bug worth reporting.

Two checks in the test suite back this up: [`test/no-secrets.test.ts`](./test/no-secrets.test.ts)
fails if a backend credential or a hardcoded backend host is introduced into `src/`, and the
transport tests assert that with no endpoint configured, neither an event nor a prompt
produces a request.

## Reporting a problem

If Pheebs records something this document says it does not, treat it as a security issue and
follow [`SECURITY.md`](./SECURITY.md).

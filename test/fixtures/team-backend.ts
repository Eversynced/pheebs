import { COMPATIBLE_LOCAL_VERSIONS } from "../../src/classify-local.js";

// A backend that only stores and serves events, as a pure function from a request to an answer, so
// the unit tests put it behind `fetch` and the CLI tests behind a socket. The clock is `AS_OF`, a
// fixed day in the past: a report that read the local clock instead would find no events.

export const AS_OF = "2026-03-31T12:00:00.000Z";

export type Row = Record<string, unknown>;
export type Reply = { status: number; body: string };

const DAY = 86_400_000;

export function daysBack(n: number): string {
  return new Date(Date.parse(AS_OF) - n * DAY).toISOString();
}

/** A session with one labeled request, `edits` edits of ten lines and, unless told not to, a test run. */
export function session(
  id: string,
  ago: number,
  { edits = 1, tested = true, codebase = "dunder/api" } = {},
): Row[] {
  const start = Date.parse(daysBack(ago));
  const row = (at: number, fields: Row): Row => ({
    timestamp: new Date(start + at * 60_000).toISOString(),
    session_id: id,
    ai_tool: "claude_code",
    codebase,
    version: "2.0.0",
    ...fields,
  });
  return [
    row(0, {
      event: "prompt_submitted",
      prompt_intent: "task",
      task_scope: "bounded",
      requests_verification: false,
      classifier_version: COMPATIBLE_LOCAL_VERSIONS[0],
    }),
    ...Array.from({ length: edits }, (_, i) =>
      row(i + 1, {
        event: "tool_use_completed",
        tool_name: "Edit",
        tool_intent: "edit",
        lines_changed: 10,
      }),
    ),
    ...(tested
      ? [
          row(edits + 1, {
            event: "tool_use_completed",
            tool_name: "Bash",
            tool_intent: "test_run",
          }),
        ]
      : []),
  ];
}

export interface Team {
  developers: Record<string, Row[]>;
  /** Opted-out developers: counted on the roster and never served, whoever asks for them. */
  withheld: Record<string, Row[]>;
  pageSize: number;
}

export const DUNDER: Team = {
  developers: {
    jim: [...session("j-1", 50, { tested: false }), ...session("j-2", 3, { tested: false })],
    pam: [
      ...session("p-1", 20),
      ...session("p-2", 10, { edits: 3 }),
      ...session("p-3", 2, { codebase: "dunder/web" }),
    ],
    dwight: [],
  },
  withheld: { toby: session("t-1", 2) },
  pageSize: 2,
};

const FIRST_DAY = "2025-11-04";

export function rosterOf(team: Team, days = 30): Record<string, unknown> {
  const developers = Object.keys(team.developers).sort();
  const withheld = Object.keys(team.withheld).length;
  return {
    as_of: AS_OF,
    days,
    team: { kind: "tenant", engineers: developers.length + withheld, name: "Dunder Mifflin" },
    developers,
    client_versions: Object.fromEntries(
      developers.map((handle) => [
        handle,
        team.developers[handle].length > 0
          ? [{ ai_tool: "claude_code", version: "2.0.0", first_day: FIRST_DAY }]
          : [],
      ]),
    ),
    withheld,
  };
}

export const NOT_FOUND: Reply = { status: 404, body: '{"error":"Not found"}' };

export function reply(payload: unknown, status = 200): Reply {
  return { status, body: JSON.stringify(payload) };
}

/** Answers both team routes as the contract says, and anything else with a 404. */
export function answer(team: Team, url: URL): Reply {
  if (url.pathname === "/insights/team/roster") {
    return reply(rosterOf(team, Number(url.searchParams.get("days") ?? 30)));
  }
  if (url.pathname !== "/insights/team/events") return NOT_FOUND;

  const developer = url.searchParams.get("developer") ?? "";
  const since = url.searchParams.get("since") ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) return reply({ error: "Bad request" }, 400);
  if (!Object.hasOwn(team.developers, developer)) return NOT_FOUND;

  const after = url.searchParams.get("after");
  const from = after === null ? 0 : Number(after.split(":")[1]);
  if (after !== null && after !== `${developer}:${from}`) return reply({ error: "Bad" }, 400);

  const events = team.developers[developer]
    .filter((row) => String(row.timestamp).slice(0, 10) >= since)
    .slice(from, from + team.pageSize);
  return reply({
    developer,
    events,
    ...(events.length > 0 && { next: `${developer}:${from + events.length}` }),
  });
}

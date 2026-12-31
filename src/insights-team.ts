// The team report, computed here from a backend that only stores and serves events: the roster says
// whose events a manager may read, the events route serves them a page at a time, and core computes
// every view. Nothing read is written anywhere. Both answers are untrusted, and one that breaks the
// contract refuses the whole report: a figure over part of a team reads as one over all of it.

import {
  type ClientVersion,
  type TeamJudgementSection,
  type TeamRepertoireSection,
  teamJudgement,
  teamRepertoire,
  teamSince,
} from "@eversynced/pheebs-core";
import { teamEventsUrl, teamRosterUrl } from "./backend-config.js";
import { COMPATIBLE_LOCAL_VERSIONS } from "./classify-local.js";
import { getReport, type Route, wrongShape } from "./insights.js";
import { count, isRecord, text } from "./insights-normalize.js";
import { PRICE_DATA_AS_OF, pricer } from "./prices.js";

export interface TeamPayload {
  days: number;
  team: { kind: string; engineers: number; name?: string };
  sections: { repertoire: TeamRepertoireSection; judgement_signals: TeamJudgementSection };
}

export type TeamReportResult = { ok: true; payload: TeamPayload } | { ok: false; error: string };

export interface ReadLimits {
  bytes: number;
  ms: number;
}

// Each page is bounded on its own, but not how many there are. A million events is about 290 MB,
// and core needs some 2 GB of memory for them.
const LIMITS: ReadLimits = { bytes: 300 * 1024 * 1024, ms: 5 * 60_000 };

const MAX_DAYS = 365;
const MAX_ENGINEERS = 1000;
const MAX_HANDLE = 200;
const MAX_PAGE = 1000;
const MAX_CURSOR = 2048;
const PARALLEL_WALKS = 4;

// Distinct from a rejected token on purpose: sending a manager off to fix a token that is fine
// would be a loop with no end, and an engineer cannot fix this by setting a different token.
const FORBIDDEN =
  "Team views are for managers, and this token is not a manager's. Ask an admin for a manager token.";

const ROSTER: Route = {
  url: teamRosterUrl,
  path: "/insights/team/roster",
  forbidden: FORBIDDEN,
};

const EVENTS: Route = {
  url: teamEventsUrl,
  path: "/insights/team/events",
  forbidden: FORBIDDEN,
  // A developer who opted out or left since the roster. Saying who would name an opt-out.
  notFound:
    "The backend no longer serves someone on the team it listed. Run the command again to read the team as it is now.",
};

const TOO_MUCH = "This team has more events than one report can read. Try a smaller --days.";

interface Roster {
  today: Date;
  days: number;
  /** Null when the manager's token has no team. */
  team: TeamPayload["team"] | null;
  developers: string[];
  clientVersions: Map<string, ClientVersion[]>;
  withheld: number;
}

function clockOf(value: unknown): Date | undefined {
  // Years a report can be about: core's date arithmetic throws near the ends of the calendar.
  if (typeof value !== "string" || !/^2\d{3}-\d{2}-\d{2}T/.test(value)) return undefined;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

function handlesOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || new Set(value).size !== value.length) return undefined;
  return value.every((h) => typeof h === "string" && h.trim() !== "" && h.length <= MAX_HANDLE)
    ? value
    : undefined;
}

function isClientVersion(value: unknown): value is ClientVersion {
  return (
    isRecord(value) &&
    typeof value.ai_tool === "string" &&
    typeof value.version === "string" &&
    typeof value.first_day === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value.first_day)
  );
}

function clientVersionsOf(
  value: unknown,
  developers: string[],
): Map<string, ClientVersion[]> | undefined {
  if (!isRecord(value)) return undefined;
  const versions = new Map<string, ClientVersion[]>();
  for (const developer of developers) {
    const list = Object.hasOwn(value, developer) ? value[developer] : undefined;
    if (!Array.isArray(list) || !list.every(isClientVersion)) return undefined;
    versions.set(developer, list);
  }
  return versions;
}

function parseRoster(raw: unknown): Roster | undefined {
  if (!isRecord(raw)) return undefined;
  const today = clockOf(raw.as_of);
  const days = count(raw.days);
  const developers = handlesOf(raw.developers);
  const withheld = count(raw.withheld);
  if (!today || !days || days > MAX_DAYS || !developers || withheld === undefined) return undefined;

  const clientVersions = clientVersionsOf(raw.client_versions, developers);
  if (!clientVersions) return undefined;
  const roster = { today, days, developers, clientVersions, withheld };
  if (raw.team === null) return { ...roster, team: null };

  const engineers = developers.length + withheld;
  if (!isRecord(raw.team) || raw.team.engineers !== engineers || engineers > MAX_ENGINEERS) {
    return undefined;
  }
  const name = text(raw.team.name).trim();
  return {
    ...roster,
    team: { kind: text(raw.team.kind).trim() || "unknown", engineers, ...(name && { name }) },
  };
}

function parsePage(
  raw: unknown,
  developer: string,
): { events: unknown[]; next?: string } | undefined {
  if (!isRecord(raw) || raw.developer !== developer) return undefined;
  const { events, next } = raw;
  if (!Array.isArray(events) || events.length > MAX_PAGE) return undefined;
  if (next === undefined) return { events };
  // An empty page ends the walk, so one that carries a cursor would never let it end.
  const usable = typeof next === "string" && next !== "" && next.length <= MAX_CURSOR;
  return usable && events.length > 0 ? { events, next } : undefined;
}

type Read<T> = { ok: true; value: T } | { ok: false; error: string };

/** What every walk of one report draws on together. */
interface Budget {
  bytes: number;
  deadline: number;
}

async function readEvents(
  developer: string,
  since: string,
  budget: Budget,
): Promise<Read<unknown[]>> {
  const rows: unknown[] = [];
  const cursors = new Set<string>();
  let after: string | undefined;
  do {
    if (budget.bytes <= 0 || Date.now() > budget.deadline) return { ok: false, error: TOO_MUCH };
    const res = await getReport(EVENTS, { developer, since, ...(after && { after }) });
    if (!res.ok) return res;
    budget.bytes -= res.body.length;

    const page = parsePage(res.payload, developer);
    if (!page || (page.next && cursors.has(page.next))) {
      return { ok: false, error: wrongShape(EVENTS) };
    }
    for (const row of page.events) rows.push(row);
    after = page.next;
    if (after) cursors.add(after);
  } while (after);
  return { ok: true, value: rows };
}

async function readTeam(
  developers: string[],
  since: string,
  limits: ReadLimits,
): Promise<Read<Map<string, unknown[]>>> {
  const budget = { bytes: limits.bytes, deadline: Date.now() + limits.ms };
  const events = new Map<string, unknown[]>(developers.map((developer) => [developer, []]));
  const waiting = [...developers];
  let error: string | undefined;

  const walk = async () => {
    for (let next = waiting.shift(); next !== undefined && !error; next = waiting.shift()) {
      const read = await readEvents(next, since, budget);
      if (read.ok) events.set(next, read.value);
      else error ??= read.error;
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_WALKS }, walk));
  return error ? { ok: false, error } : { ok: true, value: events };
}

/** The team report for a manager. Every failure is one message to print. */
export async function fetchTeamReport(
  days?: number,
  limits: ReadLimits = LIMITS,
): Promise<TeamReportResult> {
  const answer = await getReport(ROSTER, days === undefined ? {} : { days: String(days) });
  if (!answer.ok) return answer;
  const roster = parseRoster(answer.payload);
  if (!roster) return { ok: false, error: wrongShape(ROSTER) };
  if (!roster.team) {
    return { ok: false, error: "Your token has no team, so there is no team report." };
  }

  const { today } = roster;
  const since = teamSince(roster.days, today);
  const read = await readTeam(roster.developers, since, limits);
  if (!read.ok) return read;

  // Core counts the cohort by its keys, and the roster only counts who opted out. A blank key
  // stands for each of them: no handle is blank, and core never puts a withheld key in a row.
  const events = read.value;
  for (let i = 1; i <= roster.withheld; i++) events.set(" ".repeat(i), []);

  const options = {
    days: roster.days,
    today,
    since,
    withheld: (developer: string) => developer.trim() === "",
    clientVersions: (developer: string) => roster.clientVersions.get(developer) ?? [],
    // Only labels the developer's own classifier wrote count, as in the local report.
    gatedClassifiers: new Set(COMPATIBLE_LOCAL_VERSIONS),
    prices: { pricer, asOf: PRICE_DATA_AS_OF },
  };
  return {
    ok: true,
    payload: {
      days: roster.days,
      team: roster.team,
      sections: {
        repertoire: teamRepertoire(events, options),
        judgement_signals: teamJudgement(events, options),
      },
    },
  };
}

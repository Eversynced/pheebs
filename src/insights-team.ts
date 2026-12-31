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
// Well past the longest a client sends, a `command_sequence` of 32 commands.
const MAX_VALUE = 1000;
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

const TOO_MUCH = "This team has more events than one report can read.";
const TOO_SLOW = "The backend took too long to serve this team's events.";

interface Roster {
  today: Date;
  days: number;
  team: TeamPayload["team"] | null;
  developers: string[];
  clientVersions: Map<string, ClientVersion[]>;
  withheld: number;
}

function clockOf(value: unknown): Date | undefined {
  // Years a report can be about: core's date arithmetic throws near the ends of the calendar.
  // A time without its zone would be read in the manager's own and move every window.
  if (typeof value !== "string" || !/^2\d{3}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return undefined;
  }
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
    if (!Array.isArray(list)) return undefined;
    // An entry that is not one is left out rather than refused: it comes from that developer's own
    // events, so it would let one of them switch the whole team's report off. Without it they read
    // as not judged yet, never as someone who did not do a thing.
    versions.set(developer, list.filter(isClientVersion));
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

type Row = Record<string, unknown>;

// Every field the contract serves is a short scalar. A nested value is dropped here because a
// million of them exhausts memory well inside the size limit, and a deep one overflows core's
// stack. A long string is dropped because `--json` prints the names core reports whole.
function isServable(value: unknown): boolean {
  return typeof value === "string" ? value.length <= MAX_VALUE : typeof value !== "object";
}

function servableOf(event: Row): Row {
  return Object.fromEntries(Object.entries(event).filter(([, value]) => isServable(value)));
}

function parsePage(raw: unknown, developer: string): { events: Row[]; next?: string } | undefined {
  if (!isRecord(raw) || raw.developer !== developer) return undefined;
  const { events, next } = raw;
  if (!Array.isArray(events) || events.length > MAX_PAGE || !events.every(isRecord))
    return undefined;
  // The empty page is the only one without a cursor. A page of events without one was cut short,
  // and an empty page with one would never let the walk end.
  if (events.length === 0) return next === undefined ? { events: [] } : undefined;
  if (typeof next !== "string" || next === "" || next.length > MAX_CURSOR) return undefined;
  return { events: events.map(servableOf), next };
}

/** One report's read of a team, shared by every walk so that a limit or a failure stops them all. */
interface TeamRead {
  since: string;
  bytes: number;
  deadline: number;
  error?: string;
}

/** The page after `after`, or undefined once `read.error` says why there is none. */
async function readPage(developer: string, after: string | undefined, read: TeamRead) {
  if (read.bytes <= 0) read.error ??= TOO_MUCH;
  if (Date.now() > read.deadline) read.error ??= TOO_SLOW;
  if (read.error) return undefined;

  const res = await getReport(EVENTS, { developer, since: read.since, ...(after && { after }) });
  if (!res.ok) {
    read.error ??= res.error;
    return undefined;
  }
  read.bytes -= Buffer.byteLength(res.body);
  const page = parsePage(res.payload, developer);
  if (!page) read.error ??= wrongShape(EVENTS);
  return page;
}

/** One developer's events, or whatever part was read by the time `read.error` was set. */
async function readEvents(developer: string, read: TeamRead): Promise<Row[]> {
  const rows: Row[] = [];
  const cursors = new Set<string>();
  let page = await readPage(developer, undefined, read);
  while (page?.next) {
    if (cursors.has(page.next)) {
      read.error ??= wrongShape(EVENTS);
      break;
    }
    cursors.add(page.next);
    for (const row of page.events) rows.push(row);
    page = await readPage(developer, page.next, read);
  }
  return rows;
}

async function readTeam(developers: string[], read: TeamRead): Promise<Map<string, Row[]>> {
  const events = new Map<string, Row[]>();
  const waiting = [...developers];
  const walk = async () => {
    for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
      events.set(next, await readEvents(next, read));
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_WALKS }, walk));
  return events;
}

// A team's clients update at different times, so a label counts whichever version wrote it.
function classifiersOf(events: Map<string, Row[]>): Set<string> {
  const versions = new Set<string>();
  for (const rows of events.values()) {
    for (const { classifier_version } of rows) {
      if (typeof classifier_version === "string") versions.add(classifier_version);
    }
  }
  return versions;
}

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
  const read: TeamRead = { since, bytes: limits.bytes, deadline: Date.now() + limits.ms };
  const events = await readTeam(roster.developers, read);
  if (read.error) return { ok: false, error: read.error };

  // Core counts the cohort by its keys, and the roster only counts who opted out. A blank key
  // stands for each of them: no handle is blank, and core never puts a withheld key in a row.
  for (let i = 1; i <= roster.withheld; i++) events.set(" ".repeat(i), []);

  const options = {
    days: roster.days,
    today,
    since,
    withheld: (developer: string) => developer.trim() === "",
    // Events carry no platform, but only Claude Code on PowerShell has this tool, and there core does
    // not read a missing test run as none.
    windows: (developer: string) =>
      events.get(developer)?.some((row) => row.tool_name === "PowerShell") ?? false,
    clientVersions: (developer: string) => roster.clientVersions.get(developer) ?? [],
    gatedClassifiers: classifiersOf(events),
    prices: { pricer, asOf: PRICE_DATA_AS_OF },
  };
  try {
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
  } catch {
    // Core skips a row it cannot read, but one session of over 100,000 events overflows its stack.
    return { ok: false, error: "This team's events could not be turned into a report." };
  }
}

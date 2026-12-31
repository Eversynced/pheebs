// Target: test/insights-team.test.ts
import { teamJudgement, teamRepertoire } from "@eversynced/pheebs-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPATIBLE_LOCAL_VERSIONS } from "../src/classify-local.js";
import { PRICE_DATA_AS_OF, pricer } from "../src/prices.js";
import {
  AS_OF,
  answer,
  DUNDER,
  NOT_FOUND,
  type Reply,
  type Row,
  reply,
  rosterOf,
  session,
  type Team,
} from "./fixtures/team-backend.js";

let backend = true;
let token: string | undefined = "pheebs_x";

vi.mock("../src/backend-config.js", async (original) => ({
  ...(await original<typeof import("../src/backend-config.js")>()),
  hasBackend: () => backend,
  teamRosterUrl: () => "https://api.test/insights/team/roster",
  teamEventsUrl: () => "https://api.test/insights/team/events",
}));
vi.mock("../src/token.js", async (original) => ({
  ...(await original<typeof import("../src/token.js")>()),
  readStoredToken: () => (token ? { token } : undefined),
}));

const { fetchTeamReport } = await import("../src/insights-team.js");

let requests: { url: URL; init: RequestInit }[];

function serve(handler: (url: URL) => Reply | Response): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL, init: RequestInit) => {
      requests.push({ url, init });
      const res = handler(url);
      return res instanceof Response ? res : new Response(res.body, { status: res.status });
    }),
  );
}

const isRoster = (url: URL) => url.pathname.endsWith("/roster");

/** The team as served, with the roster's or one developer's answer replaced. */
function serveWith(over: { roster?: unknown; events?: (url: URL) => Reply | Response }): void {
  serve((url) => {
    if (isRoster(url)) return "roster" in over ? reply(over.roster) : answer(DUNDER, url);
    return over.events ? over.events(url) : answer(DUNDER, url);
  });
}

async function errorOf(...args: Parameters<typeof fetchTeamReport>): Promise<string> {
  const result = await fetchTeamReport(...args);
  if (result.ok) throw new Error("expected a failure");
  expect(result.error).not.toMatch(/\n|pheebs_x|toby/);
  return result.error;
}

const eventRequests = () => requests.filter(({ url }) => !isRoster(url));

beforeEach(() => {
  backend = true;
  token = "pheebs_x";
  requests = [];
  serve((url) => answer(DUNDER, url));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchTeamReport: the requests", () => {
  it("asks for the roster, then each named developer's events, as the manager", async () => {
    await fetchTeamReport();
    expect(String(requests[0].url)).toBe("https://api.test/insights/team/roster");
    const asked = new Set(eventRequests().map(({ url }) => url.searchParams.get("developer")));
    expect([...asked].sort()).toEqual(["dwight", "jim", "pam"]);
    for (const { init } of requests) {
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer pheebs_x");
      expect(init.redirect).toBe("manual");
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("reads back from the roster's clock over the window the roster used", async () => {
    serveWith({ roster: rosterOf(DUNDER, 30) });
    await fetchTeamReport(90);
    expect(requests[0].url.search).toBe("?days=90");
    // 61 days before 2026-03-31: this window of 30, and the one before it.
    for (const { url } of eventRequests()) expect(url.searchParams.get("since")).toBe("2026-01-29");
  });

  it("walks a developer's pages until one comes back without a cursor", async () => {
    await fetchTeamReport();
    const pam = eventRequests().filter(({ url }) => url.searchParams.get("developer") === "pam");
    // 11 events, two a page, and the empty page that ends the walk.
    expect(pam.map(({ url }) => url.searchParams.get("after"))).toEqual([
      null,
      ...[2, 4, 6, 8, 10, 11].map((n) => `pam:${n}`),
    ]);
  });

  it("does not call out with no endpoint or no token", async () => {
    backend = false;
    expect(await errorOf()).toContain("config set base-url");
    backend = true;
    token = undefined;
    expect(await errorOf()).toContain("config set token");
    expect(requests).toEqual([]);
  });
});

describe("fetchTeamReport: the report", () => {
  it("is what core computes from every page, with the opted-out developer only counted", async () => {
    const result = await fetchTeamReport();
    if (!result.ok) throw new Error(result.error);

    const events = new Map<string, Row[]>([...Object.entries(DUNDER.developers), ["(out)", []]]);
    const options = {
      days: 30,
      today: new Date(AS_OF),
      since: "2026-01-29",
      withheld: (developer: string) => developer === "(out)",
      clientVersions: (developer: string) =>
        DUNDER.developers[developer]?.length
          ? [{ ai_tool: "claude_code", version: "2.0.0", first_day: "2025-11-04" }]
          : [],
      gatedClassifiers: new Set(COMPATIBLE_LOCAL_VERSIONS),
      prices: { pricer, asOf: PRICE_DATA_AS_OF },
    };
    expect(result.payload).toEqual({
      days: 30,
      team: { kind: "tenant", engineers: 4, name: "Dunder Mifflin" },
      sections: {
        repertoire: teamRepertoire(events, options),
        judgement_signals: teamJudgement(events, options),
      },
    });
  });

  it("carries the figures the events hold", async () => {
    const result = await fetchTeamReport();
    if (!result.ok) throw new Error(result.error);
    const { repertoire, judgement_signals: judgement } = result.payload.sections;

    expect(judgement.signals_by_engineer).toMatchObject({
      engineers: [
        { developer: "jim", signals: [{ key: "verification_coverage", value: 0 }] },
        { developer: "pam", signals: [{ key: "verification_coverage", value: 1 }] },
      ].map(({ developer, signals }) => ({
        developer,
        signals: expect.arrayContaining(signals),
      })),
      engineers_withheld: 1,
    });
    // jim's session 50 days back is in the window before this one, so that comparison is drawn.
    expect(judgement.wholesale_watch).toMatchObject({
      lines: {
        this_window: { unchallenged: 10, total: 60 },
        last_window: { unchallenged: 10, total: 10 },
      },
    });
    expect(judgement.dollar_savings).toMatchObject({ enabled: true });
    // The roster's first-seen days are what make Evals judgeable: the events alone go back 20 days.
    expect(repertoire).toMatchObject({
      adoption_funnel: {
        practices: expect.arrayContaining([
          { name: "Evals", unobserved: 0, adopted: 0, recurring: 1, insufficient_data: 3 },
        ]),
      },
      practice_heatmap: { engineers_named: 3, engineers_withheld: 1 },
    });
  });

  it("reports a team whose every developer opted out without naming or asking for any", async () => {
    const out: Team = { ...DUNDER, developers: {}, withheld: { toby: session("t-1", 2) } };
    serve((url) => answer(out, url));
    const result = await fetchTeamReport();
    if (!result.ok) throw new Error(result.error);
    expect(result.payload.team.engineers).toBe(1);
    expect(result.payload.sections.repertoire).toEqual({
      enabled: false,
      reason: "insufficient_data",
    });
    expect(eventRequests()).toEqual([]);
  });

  it("ignores a handle the roster does not name, wherever else it appears", async () => {
    const roster = rosterOf(DUNDER);
    serveWith({
      roster: {
        ...roster,
        withheld_developers: ["toby"],
        client_versions: { ...(roster.client_versions as object), toby: [] },
      },
    });
    const result = await fetchTeamReport();
    if (!result.ok) throw new Error(result.error);
    expect(JSON.stringify(result.payload)).not.toContain("toby");
    expect(requests.some(({ url }) => url.search.includes("toby"))).toBe(false);
  });

  it("skips an event that is not one rather than failing the report", async () => {
    serveWith({
      events: (url) => {
        const page = JSON.parse(answer(DUNDER, url).body);
        const junk = [null, 7, "x", [], {}, { timestamp: "no" }, { timestamp: 1, event: {} }];
        return reply({ ...page, events: [...page.events, ...(page.next ? junk : [])] });
      },
    });
    const result = await fetchTeamReport();
    if (!result.ok) throw new Error(result.error);
    expect(result.payload.sections.judgement_signals.wholesale_watch).toMatchObject({
      lines: { this_window: { unchallenged: 10, total: 60 } },
    });
  });
});

describe("fetchTeamReport: a roster that cannot be read", () => {
  const good = rosterOf(DUNDER);
  const versions = good.client_versions as Record<string, unknown>;

  it.each([
    ["a list", []],
    ["an insights report", { days: 30, sections: {} }],
    ["no clock", { ...good, as_of: undefined }],
    ["a clock that is not a date", { ...good, as_of: "today" }],
    ["a clock with no usable year", { ...good, as_of: "0000-01-01T00:00:00Z" }],
    ["a day that does not exist", { ...good, as_of: "2026-13-41T00:00:00Z" }],
    ["a window of no days", { ...good, days: 0 }],
    ["a window past a year", { ...good, days: 366 }],
    ["part of a day", { ...good, days: 1.5 }],
    ["a team that is not one", { ...good, team: "Dunder" }],
    ["developers that are not a list", { ...good, developers: { pam: 1 } }],
    ["a handle that is not text", { ...good, developers: ["jim", "pam", 7] }],
    ["a blank handle", { ...good, developers: ["jim", "pam", "  "] }],
    ["an endless handle", { ...good, developers: ["jim", "pam", "x".repeat(201)] }],
    ["one handle twice", { ...good, developers: ["jim", "pam", "pam"] }],
    ["a negative withheld count", { ...good, withheld: -1 }],
    ["a cohort past any team", { ...good, withheld: 1e9 }],
    ["a size that is not its parts", { ...good, team: { kind: "tenant", engineers: 9 } }],
    ["no client versions", { ...good, client_versions: undefined }],
    ["a developer without client versions", { ...good, client_versions: { pam: [], jim: [] } }],
    [
      "a client version with no day",
      { ...good, client_versions: { ...versions, pam: [{ ai_tool: "a", version: "1" }] } },
    ],
    [
      "a first day that is not a day",
      {
        ...good,
        client_versions: { ...versions, pam: [{ ai_tool: "a", version: "1", first_day: "" }] },
      },
    ],
  ])("refuses %s before asking for any events", async (_, roster) => {
    serveWith({ roster });
    expect(await errorOf()).toBe(
      "That endpoint did not answer with a Pheebs /insights/team/roster report.",
    );
    expect(eventRequests()).toEqual([]);
  });

  it("says so when the manager's token has no team", async () => {
    serveWith({
      roster: { ...good, team: null, developers: [], client_versions: {}, withheld: 0 },
    });
    expect(await errorOf()).toBe("Your token has no team, so there is no team report.");
  });
});

describe("fetchTeamReport: events that cannot be read", () => {
  const page = { developer: "pam", events: [{ event: "x" }], next: "c-1" };
  const pages = (body: unknown) => (url: URL) =>
    url.searchParams.get("developer") === "pam" ? reply(body) : answer(DUNDER, url);

  it.each([
    ["a list", []],
    ["another developer's page", { ...page, developer: "jim" }],
    ["events that are not a list", { ...page, events: {} }],
    ["more events than a page holds", { ...page, events: Array(1001).fill({}) }],
    ["a cursor that is not text", { ...page, next: 7 }],
    ["a blank cursor", { ...page, next: "" }],
    ["an endless cursor", { ...page, next: "x".repeat(2049) }],
    ["a cursor on an empty page", { ...page, events: [] }],
    ["the same cursor again", page],
  ])("refuses %s", async (_, body) => {
    serveWith({ events: pages(body) });
    expect(await errorOf()).toBe(
      "That endpoint did not answer with a Pheebs /insights/team/events report.",
    );
  });

  it("does not follow a redirect", async () => {
    serveWith({
      events: () =>
        new Response("", { status: 302, headers: { location: "https://elsewhere.test/" } }),
    });
    expect(await errorOf()).toContain("redirected");
  });

  it("stops reading a page past the size cap", async () => {
    serveWith({ events: () => new Response("x".repeat(5 * 1024 * 1024)) });
    expect(await errorOf()).toContain("too large");
  });

  it("stops a walk that never ends, by size and by time", async () => {
    let n = 0;
    serveWith({
      events: (url) =>
        reply({ developer: url.searchParams.get("developer"), events: [{}], next: `c-${n++}` }),
    });
    const tooMuch = "This team has more events than one report can read. Try a smaller --days.";
    expect(await errorOf(30, { bytes: 10_000, ms: 60_000 })).toBe(tooMuch);
    expect(await errorOf(30, { bytes: 1e9, ms: 50 })).toBe(tooMuch);
  });

  it("asks to run again when a developer is gone since the roster, without saying who", async () => {
    serveWith({
      events: (url) =>
        url.searchParams.get("developer") === "pam" ? NOT_FOUND : answer(DUNDER, url),
    });
    const error = await errorOf();
    expect(error).toContain("Run the command again");
    expect(error).not.toContain("pam");
  });
});

describe("fetchTeamReport: refusals", () => {
  const FORBIDDEN =
    "Team views are for managers, and this token is not a manager's. Ask an admin for a manager token.";

  it.each([
    [401, "Your token was rejected. Re-run `pheebs config set token <token>`."],
    [403, FORBIDDEN],
    [404, "This backend does not serve /insights/team/roster."],
    [405, "This backend does not serve /insights/team/roster."],
    [500, "The backend answered 500."],
  ])("answers a %i on the roster in one line, and asks no more", async (status, message) => {
    serve(() => reply({ error: "relation tokens does not exist" }, status));
    expect(await errorOf()).toBe(message);
    expect(requests).toHaveLength(1);
  });

  it.each([
    [401, "Your token was rejected. Re-run `pheebs config set token <token>`."],
    [403, FORBIDDEN],
    [500, "The backend answered 500."],
  ])("answers a %i partway through in one line", async (status, message) => {
    serveWith({ events: () => reply({ error: "x" }, status) });
    expect(await errorOf()).toBe(message);
  });

  it("reports a backend that drops the connection", async () => {
    serveWith({
      events: () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(await errorOf()).toBe("Could not reach the backend.");
  });
});

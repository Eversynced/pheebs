import { teamJudgement, teamRepertoire } from "@eversynced/pheebs-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPATIBLE_LOCAL_VERSIONS } from "../src/classify-local.js";
import { PRICE_DATA_AS_OF, pricer } from "../src/prices.js";
import {
  AS_OF,
  answer,
  DUNDER,
  daysBack,
  NOT_FOUND,
  type Reply,
  type Row,
  reply,
  rosterOf,
  SCRANTON,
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

function serveWith(over: { roster?: unknown; events?: (url: URL) => Reply | Response }): void {
  serve((url) => {
    if (isRoster(url)) return "roster" in over ? reply(over.roster) : answer(DUNDER, url);
    return over.events ? over.events(url) : answer(DUNDER, url);
  });
}

async function payloadOf(...args: Parameters<typeof fetchTeamReport>) {
  const result = await fetchTeamReport(...args);
  if (!result.ok) throw new Error(result.error);
  return result.payload;
}

async function errorOf(...args: Parameters<typeof fetchTeamReport>): Promise<string> {
  const result = await fetchTeamReport(...args);
  if (result.ok) throw new Error("expected a failure");
  expect(result.error).not.toMatch(/\n|pheebs_x|toby/);
  return result.error;
}

/** A repertoire whose funnel has this row for Evals, the practice the fixtures' test runs show. */
const evals = (unobserved: number, recurring: number, insufficient_data: number) => ({
  adoption_funnel: {
    practices: expect.arrayContaining([
      { name: "Evals", unobserved, adopted: 0, recurring, insufficient_data },
    ]),
  },
});

const eventRequests = () => requests.filter(({ url }) => !isRoster(url));

beforeEach(() => {
  backend = true;
  token = "pheebs_x";
  requests = [];
  serve((url) => answer(DUNDER, url));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

describe("fetchTeamReport: how it reads", () => {
  it("reads a few developers at a time, and every one of them", async () => {
    let open = 0;
    let most = 0;
    const asked = new Set<string | null>();
    vi.stubGlobal("fetch", async (url: URL) => {
      if (!isRoster(url)) asked.add(url.searchParams.get("developer"));
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 1));
      open--;
      const { status, body } = answer(SCRANTON, url);
      return new Response(body, { status });
    });
    await payloadOf();
    expect([...asked].sort()).toEqual(Object.keys(SCRANTON.developers));
    expect(most).toBe(4);
  });

  it("stops every walk once one of them fails", async () => {
    const team: Team = { ...SCRANTON, pageSize: 1 };
    serve((url) =>
      url.searchParams.get("developer") === "andy" ? reply({}, 500) : answer(team, url),
    );
    expect(await errorOf()).toBe("The backend answered 500.");
    // The failed one, and at most the two pages each of the other three had time to ask for.
    expect(eventRequests().length).toBeLessThanOrEqual(7);
  });
});

describe("fetchTeamReport: the report", () => {
  it("draws figures for every view over the window the roster answered", async () => {
    serve((url) => (isRoster(url) ? reply(rosterOf(SCRANTON, 90)) : answer(SCRANTON, url)));
    const payload = await payloadOf(365);
    expect(eventRequests()[0].url.searchParams.get("since")).toBe("2025-10-01");
    expect(payload.days).toBe(90);
    expect(payload.team.engineers).toBe(8);
    const { repertoire, judgement_signals: judgement } = payload.sections;
    // Six developers with five sessions each inside 90 days, but ryan, who has four. andy's ran
    // on a model at 7.50 a session and the others' on one at 3.00.
    expect(judgement.dollar_savings).toMatchObject({
      coverage: { complete: 29, incomplete: 0, no_telemetry: 0, unpriced: 0 },
      spend: 5 * 7.5 + 24 * 3,
      opportunity: 5 * 4.5,
    });
    expect(judgement.signals_by_engineer).toMatchObject({
      median: expect.arrayContaining([{ key: "verification_coverage", value: 1 }]),
      engineers_named: 6,
      engineers_withheld: 2,
    });
    expect(judgement.median_movement).toMatchObject({
      signals: expect.arrayContaining([
        { key: "model_fit", unit: "share", trend: [1, 1, 1, 1, 1] },
      ]),
    });
    expect(judgement.wholesale_watch).toMatchObject({
      sessions: {
        this_window: { unchallenged: 5, total: 29 },
        last_window: { unchallenged: 1, total: 5 },
      },
    });
    // Not judged: ryan, first seen on his client 23 days ago, and the two who opted out.
    expect(repertoire).toMatchObject({
      ...evals(1, 4, 3),
      practice_heatmap: { engineers_named: 6, engineers_withheld: 2 },
    });
  });

  it("goes back 366 days at most, which a midnight during the read still allows", async () => {
    serve((url) => (isRoster(url) ? reply(rosterOf(SCRANTON, 365)) : answer(SCRANTON, url)));
    expect((await payloadOf(365)).days).toBe(365);
    expect(eventRequests()[0].url.searchParams.get("since")).toBe("2025-03-30");
  });

  it("reads missing test runs on PowerShell as not judged, never as none", async () => {
    const kelly = SCRANTON.developers.kelly;
    const row = { ...kelly[1], tool_name: "PowerShell", tool_intent: "other" };
    const team: Team = {
      ...SCRANTON,
      developers: { ...SCRANTON.developers, kelly: [...kelly, row] },
    };
    serve((url) => answer(team, url));
    const { repertoire } = (await payloadOf()).sections;
    expect(repertoire).toMatchObject(evals(0, 4, 4));
  });

  it("leaves out a client version that is not one, so its developer is not judged", async () => {
    const roster = rosterOf(SCRANTON);
    const bad = [
      { ai_tool: "claude_code", version: "2.0.0" },
      { ai_tool: "claude_code", version: "2.0.0", first_day: "-infinity" },
      { ai_tool: 7, version: "2.0.0", first_day: "2025-11-04" },
      null,
    ];
    serve((url) =>
      isRoster(url)
        ? reply({
            ...roster,
            client_versions: { ...(roster.client_versions as object), oscar: bad },
          })
        : answer(
            {
              ...SCRANTON,
              developers: {
                ...SCRANTON.developers,
                oscar: SCRANTON.developers.oscar.filter(
                  (row) => String(row.timestamp) >= daysBack(27),
                ),
              },
            },
            url,
          ),
    );
    const { repertoire } = (await payloadOf()).sections;
    expect(repertoire).toMatchObject(evals(1, 3, 4));
  });

  it("drops a name too long to be one, and keeps the longest a client sends", async () => {
    const [prompt] = session("p-1", 2);
    const skill = (command_name: string) => ({ ...prompt, command_name });
    const long = "x".repeat(1000);
    serve((url) =>
      answer({ ...DUNDER, developers: { pam: [skill(long), skill(`${long}x`)] } }, url),
    );
    expect((await payloadOf()).sections.repertoire).toMatchObject({
      team_stats: { skill_reuse: [{ name: long, engineers: 1 }] },
    });
  });

  it("reads a full page of a thousand events", async () => {
    const pam = Array.from({ length: 250 }, (_, i) => session(`p-${i}`, 2, { edits: 2 })).flat();
    const team: Team = { ...DUNDER, developers: { pam }, pageSize: 1000 };
    serve((url) => answer(team, url));
    const { judgement_signals: judgement } = (await payloadOf()).sections;
    expect(eventRequests()).toHaveLength(2);
    expect(judgement.wholesale_watch).toMatchObject({
      sessions: { this_window: { unchallenged: 0, total: 250 } },
    });
  });

  it("answers in one line when core cannot compute over what was served", async () => {
    const [prompt, edit] = session("long", 2);
    const team: Team = {
      ...DUNDER,
      developers: { pam: [...session("p-1", 2), prompt, ...Array(130_000).fill(edit)] },
      pageSize: 1000,
    };
    serve((url) => answer(team, url));
    expect(await errorOf()).toBe("This team's events could not be turned into a report.");
  });

  it("is what core computes from every page, with the opted-out developer only counted", async () => {
    const payload = await payloadOf();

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
    expect(payload).toEqual({
      days: 30,
      team: { kind: "tenant", engineers: 4, name: "Dunder Mifflin" },
      sections: {
        repertoire: teamRepertoire(events, options),
        judgement_signals: teamJudgement(events, options),
      },
    });
  });

  it("counts a label whichever classifier version wrote it", async () => {
    const labeled = (id: string, prompt_intent: string, classifier_version?: string) =>
      session(id, 2).map((row) =>
        row.event === "prompt_submitted" ? { ...row, prompt_intent, classifier_version } : row,
      );
    const pam = [
      ...labeled("p-1", "pushback", "claude-code:claude-haiku-4-5@cb3"),
      ...labeled("p-2", "task", "claude-code:claude-haiku-5-5@cb4"),
      // A run that failed records an intent and no version, which is not a label.
      ...labeled("p-3", "unclassified"),
    ];
    serve((url) => answer({ ...DUNDER, developers: { pam } }, url));

    const { judgement_signals } = (await payloadOf()).sections;
    expect(judgement_signals.signals_by_engineer).toMatchObject({
      engineers: [
        {
          developer: "pam",
          signals: expect.arrayContaining([
            expect.objectContaining({ key: "pushback_rate", value: 0.5 }),
          ]),
        },
      ],
    });
  });

  it("carries the figures the events hold", async () => {
    const payload = await payloadOf();
    const { repertoire, judgement_signals: judgement } = payload.sections;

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
      ...evals(0, 1, 3),
      practice_heatmap: { engineers_named: 3, engineers_withheld: 1 },
    });
  });

  it("reports a team whose every developer opted out without naming or asking for any", async () => {
    const out: Team = { ...DUNDER, developers: {}, withheld: { toby: session("t-1", 2) } };
    serve((url) => answer(out, url));
    const payload = await payloadOf();
    expect(payload.team.engineers).toBe(1);
    expect(payload.sections.repertoire).toEqual({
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
    const payload = await payloadOf();
    expect(JSON.stringify(payload)).not.toContain("toby");
    expect(requests.some(({ url }) => url.search.includes("toby"))).toBe(false);
  });

  it("skips an event that is not one rather than failing the report", async () => {
    serveWith({
      events: (url) => {
        const page = JSON.parse(answer(DUNDER, url).body);
        const junk = [{}, { timestamp: "no" }, { timestamp: "DEEP" }];
        const res = reply({ ...page, events: [...page.events, ...(page.next ? junk : [])] });
        return {
          ...res,
          body: res.body.replace('"DEEP"', "[".repeat(20_000) + "]".repeat(20_000)),
        };
      },
    });
    const payload = await payloadOf();
    expect(payload.sections.judgement_signals.wholesale_watch).toMatchObject({
      lines: { this_window: { unchallenged: 10, total: 60 } },
    });
  });
});

describe("fetchTeamReport: a roster that cannot be read", () => {
  const good = rosterOf(DUNDER);
  const versions = good.client_versions as Record<string, unknown>;
  const withHandle = (handle: unknown) => ({
    ...good,
    developers: ["jim", "pam", handle],
    client_versions: { ...versions, [String(handle)]: [] },
  });

  it.each([
    ["a list", []],
    ["an insights report", { days: 30, sections: {} }],
    ["no clock", { ...good, as_of: undefined }],
    ["a clock that is not a date", { ...good, as_of: "today" }],
    ["a clock with no zone", { ...good, as_of: "2026-03-31T12:00:00" }],
    ["a clock with no usable year", { ...good, as_of: "0000-01-01T00:00:00Z" }],
    ["a day that does not exist", { ...good, as_of: "2026-13-41T00:00:00Z" }],
    ["a window of no days", { ...good, days: 0 }],
    ["a window past a year", { ...good, days: 366 }],
    ["part of a day", { ...good, days: 1.5 }],
    ["a team that is not one", { ...good, team: "Dunder" }],
    ["developers that are not a list", { ...good, developers: { pam: 1 } }],
    ["a handle that is not text", withHandle(7)],
    ["a blank handle", withHandle("  ")],
    ["an endless handle", withHandle("x".repeat(201))],
    ["one handle twice", { ...good, developers: ["jim", "pam", "pam"] }],
    ["a negative withheld count", { ...good, withheld: -1 }],
    [
      "a cohort past any team",
      { ...good, withheld: 998, team: { kind: "tenant", engineers: 1001 } },
    ],
    ["a size that is not its parts", { ...good, team: { kind: "tenant", engineers: 9 } }],
    ["no client versions", { ...good, client_versions: undefined }],
    ["a developer without client versions", { ...good, client_versions: { pam: [], jim: [] } }],
    [
      "client versions that are not a list",
      { ...good, client_versions: { ...versions, pam: { ai_tool: "claude_code" } } },
    ],
  ])("refuses %s before asking for any events", async (_, roster) => {
    serveWith({ roster });
    expect(await errorOf()).toBe(
      "That endpoint did not answer with a Pheebs /insights/team/roster report.",
    );
    expect(eventRequests()).toEqual([]);
  });

  it("accepts the roster the refused ones are made from, up to its limits", async () => {
    serve((url) => {
      if (isRoster(url)) {
        const team = { kind: "tenant", engineers: 1000 };
        return reply({ ...withHandle("x".repeat(200)), days: 365, withheld: 997, team });
      }
      return reply({ developer: url.searchParams.get("developer"), events: [] });
    });
    expect((await payloadOf()).team).toEqual({ kind: "tenant", engineers: 1000 });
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
  // The walk would end well after the first page, so only that page can be what is refused.
  const firstPage = (body: unknown) => (url: URL) => {
    if (url.searchParams.get("developer") !== "pam") return answer(DUNDER, url);
    return reply(url.searchParams.has("after") ? { developer: "pam", events: [] } : body);
  };

  it("reads the page the refused ones are made from", async () => {
    serveWith({ events: firstPage(page) });
    expect((await payloadOf()).days).toBe(30);
  });

  it.each([
    ["a list", []],
    ["another developer's page", { ...page, developer: "jim" }],
    ["events that are not a list", { ...page, events: {} }],
    ["an event that is not one", { ...page, events: [{ event: "x" }, "{}"] }],
    ["more events than a page holds", { ...page, events: Array(1001).fill({}) }],
    ["a cursor that is not text", { ...page, next: 7 }],
    ["a blank cursor", { ...page, next: "" }],
    ["an endless cursor", { ...page, next: "x".repeat(2049) }],
    ["a cursor on an empty page", { ...page, events: [] }],
    ["a page of events with no cursor", { ...page, next: undefined }],
  ])("refuses %s", async (_, body) => {
    serveWith({ events: firstPage(body) });
    expect(await errorOf()).toBe(
      "That endpoint did not answer with a Pheebs /insights/team/events report.",
    );
  });

  it("refuses a cursor it has already followed", async () => {
    serveWith({
      events: (url) =>
        url.searchParams.get("developer") === "pam" ? reply(page) : answer(DUNDER, url),
    });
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
    expect(await errorOf(30, { bytes: 10_000, ms: 60_000 })).toBe(
      "This team has more events than one report can read.",
    );
    expect(await errorOf(30, { bytes: 1e9, ms: 50 })).toBe(
      "The backend took too long to serve this team's events.",
    );
  });

  it("holds the whole team, not each developer, to one size", async () => {
    let served = 0;
    serve((url) => {
      const res = answer({ ...SCRANTON, pageSize: 5 }, url);
      if (!isRoster(url)) served += res.body.length;
      return res;
    });
    await payloadOf();
    expect(await errorOf(30, { bytes: served / 2, ms: 60_000 })).toContain("more events");
  });

  it("counts the size in bytes, not in characters", async () => {
    const events = [{ codebase: "\u65e5".repeat(900) }];
    serveWith({
      events: (url) =>
        url.searchParams.has("after") || url.searchParams.get("developer") !== "pam"
          ? reply({ developer: url.searchParams.get("developer"), events: [] })
          : reply({ developer: "pam", events, next: "c-1" }),
    });
    expect(await errorOf(30, { bytes: 2000, ms: 60_000 })).toContain("more events");
  });

  it("gives up at 300 MB or five minutes unless told otherwise", async () => {
    let n = 0;
    const filler = "x".repeat(4_000_000);
    const endless = (url: URL) => {
      const developer = url.searchParams.get("developer");
      return new Response(
        `{"developer":"${developer}","events":[{"x":"${filler}"}],"next":"c-${n++}"}`,
      );
    };
    serveWith({ events: endless });
    expect(await errorOf()).toContain("more events");
    expect(n).toBeGreaterThanOrEqual(78);
    expect(n).toBeLessThanOrEqual(83);

    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    serve((url) => {
      if (!isRoster(url)) now += 4 * 60_000;
      return answer({ ...DUNDER, developers: { pam: [] } }, url);
    });
    await payloadOf();
    serve((url) => {
      if (!isRoster(url)) now += 6 * 60_000;
      return answer({ ...DUNDER, developers: { pam: session("p-1", 2) } }, url);
    });
    expect(await errorOf()).toContain("took too long");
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

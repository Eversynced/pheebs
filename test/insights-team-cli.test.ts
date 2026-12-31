import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  answer,
  DUNDER,
  type Reply,
  reply,
  SCRANTON,
  session,
  type Team,
} from "./fixtures/team-backend.js";

// The built CLI against a stub backend over a real socket, so the requests it makes are observed
// rather than assumed. The stub is in-process, which is why the CLI is spawned asynchronously.

const run = promisify(execFile);
const cliPath = join(import.meta.dirname, "..", "dist", "cli.js");
const TOKEN = "pheebs_secret_value_1234";

let server: Server;
let baseUrl: string;
const homes: string[] = [];

let respond: (url: URL) => Reply;
let requests: { url: string; auth: string | undefined; method: string }[];

function home(token: object | null): string {
  const dir = mkdtempSync(join(tmpdir(), "pheebs-team-home-"));
  homes.push(dir);
  mkdirSync(join(dir, ".pheebs"), { recursive: true });
  writeFileSync(join(dir, ".pheebs", "config.json"), JSON.stringify({ baseUrl }));
  if (token) writeFileSync(join(dir, ".pheebs", ".token"), JSON.stringify(token));
  return dir;
}

type Result = { stdout: string; stderr: string; status: number };

async function cli(dir: string, ...args: string[]): Promise<Result> {
  try {
    const { stdout, stderr } = await run(process.execPath, [cliPath, ...args], {
      encoding: "utf-8",
      env: { ...process.env, HOME: dir, USERPROFILE: dir },
    });
    return { stdout, stderr, status: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", status: e.code ?? 1 };
  }
}

let manager: string;
let engineer: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({
      url: req.url ?? "",
      auth: req.headers.authorization,
      method: req.method ?? "",
    });
    const { status, body } = respond(new URL(req.url ?? "", baseUrl));
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  manager = home({ token: TOKEN, id: "tok-1", developer: "michael", role: "manager" });
  engineer = home({ token: TOKEN, id: "tok-2", developer: "jim", role: "engineer" });
});

afterAll(() => {
  server?.close();
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
  respond = (url) => answer(DUNDER, url);
});

describe("pheebs insights --team: the requests", () => {
  it("reads the roster and the events, and nothing else, with the stored token", async () => {
    await cli(manager, "insights", "--team");
    expect(requests[0].url).toBe("/insights/team/roster");
    expect(requests.length).toBeGreaterThan(1);
    for (const { url, auth, method } of requests.slice(1)) {
      expect(url).toMatch(/^\/insights\/team\/events\?developer=\w+&since=2026-01-29(&after=|$)/);
      expect([auth, method]).toEqual([`Bearer ${TOKEN}`, "GET"]);
    }
  });

  it("passes the window through in either spelling", async () => {
    await cli(manager, "insights", "--team", "--days", "28");
    await cli(manager, "insights", "--days=7", "--team");
    expect(requests.map((r) => r.url).filter((url) => url.includes("roster"))).toEqual([
      "/insights/team/roster?days=28",
      "/insights/team/roster?days=7",
    ]);
  });

  it("refuses a bad window without calling out", async () => {
    const { status, stderr } = await cli(manager, "insights", "--team", "--days", "0");
    expect(status).toBe(1);
    expect(stderr).toContain("--days takes a whole number");
    expect(requests).toEqual([]);
  });

  it("still asks the backend when the cached role says engineer, because the backend decides", async () => {
    respond = () => reply({ error: "Forbidden" }, 403);
    await cli(engineer, "insights", "--team");
    expect(requests).toHaveLength(1);
  });

  it("leaves plain `insights` on /insights", async () => {
    respond = () => reply({ days: 30, sections: {} });
    await cli(manager, "insights");
    expect(requests.map((r) => r.url)).toEqual(["/insights"]);
  });
});

describe("pheebs insights --team: output", () => {
  it("draws every team view from events alone", async () => {
    const { stdout, stderr, status } = await cli(manager, "insights", "--team");
    expect([status, stderr]).toEqual([0, ""]);
    expect(stdout).toContain("Your team, last 30 days");
    expect(stdout).toContain("Dunder Mifflin (tenant, 4 engineers)");
    for (const view of [
      "Adoption funnel",
      "Practice heatmap",
      "Team stats",
      "Signals by engineer",
      "Median movement",
      "Wholesale watch",
      "Dollar savings",
      "Repair attribution",
    ]) {
      expect(stdout).toContain(view);
    }
    expect(stdout).toMatch(/Evals\s+0 \/ 4\s+0 \/ 4\s+1 \/ 4\s+3 \/ 4/);
    expect(stdout).toMatch(/pam\s+100%/);
    expect(stdout).toMatch(/Lines that shipped unchallenged\s+10 of 60\s+10 of 10/);
    expect(stdout).toContain("API list-price equivalent, estimated upper bound");
  });

  it("draws a trend and a dollar figure where the events hold them", async () => {
    respond = (url) => answer(SCRANTON, url);
    const { stdout } = await cli(manager, "insights", "--team");
    expect(stdout).toContain("Team median, weekly");
    expect(stdout).toContain("Opportunity: $18.00");
    expect(stdout).toContain("6 named, 2 withheld (opted out)");
  });

  it("counts an opted-out developer and never names or asks for them", async () => {
    const { stdout } = await cli(manager, "insights", "--team");
    const json = await cli(manager, "insights", "--team", "--json");
    expect(stdout).toContain("Engineers: 3 named, 1 withheld (opted out)");
    expect(stdout + json.stdout).not.toContain("toby");
    expect(requests.some((r) => r.url.includes("toby"))).toBe(false);
  });

  it("prints the computed report with --json", async () => {
    const { stdout, status } = await cli(manager, "insights", "--team", "--json");
    expect(status).toBe(0);
    const report = JSON.parse(stdout);
    expect(Object.keys(report)).toEqual(["days", "team", "sections"]);
    expect(report.team).toEqual({ kind: "tenant", engineers: 4, name: "Dunder Mifflin" });
    expect(Object.keys(report.sections)).toEqual(["repertoire", "judgement_signals"]);
    expect(report.sections.judgement_signals.signals_by_engineer.engineers_withheld).toBe(1);
  });

  it("leaves nothing of what it read on disk", async () => {
    const fresh = home({ token: TOKEN, id: "tok-1", developer: "michael", role: "manager" });
    const files = () =>
      readdirSync(fresh, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map(({ parentPath, name }) => [name, readFileSync(join(parentPath, name), "utf-8")])
        .sort();
    const before = files();
    await cli(fresh, "insights", "--team");
    expect(files()).toEqual(before);
  });

  it("prints no control character a handle, a repo or the team's name carries", async () => {
    const evil = "\u001b]52;c;AAAA\u0007\u009b2J\r\u202e";
    const team: Team = {
      ...DUNDER,
      developers: { [`pam${evil}`]: session("p-1", 2, { codebase: `dunder/api${evil}` }) },
    };
    respond = (url) => {
      const res = answer(team, url);
      return { ...res, body: res.body.replace("Dunder Mifflin", "Dunder\\u001b[2J\\u202e") };
    };
    for (const args of [[], ["--json"]]) {
      const { stdout, status } = await cli(manager, "insights", "--team", ...args);
      expect(status).toBe(0);
      expect(stdout).toContain("pam");
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the characters under test
      expect(stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
    }
  });
});

describe("pheebs insights --team: refusals", () => {
  async function fail(status: number, body = '{"error":"x"}') {
    respond = () => ({ status, body });
    const result = await cli(manager, "insights", "--team");
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^pheebs: .*\n$/);
    expect(result.stderr).not.toContain(TOKEN);
    return result.stderr;
  }

  it("says plainly that a 403 is a role matter and who can fix it", async () => {
    const stderr = await fail(403, '{"error":"Forbidden"}');
    expect(stderr).toContain("not a manager's");
    expect(stderr).toContain("Ask an admin for a manager token");
    expect(stderr).not.toContain("config set token");
  });

  it("reports a 401 as a rejected token", async () => {
    expect(await fail(401, '{"error":"Unauthorized"}')).toContain("token was rejected");
  });

  it("reports a 404 as a route this backend does not serve", async () => {
    expect(await fail(404)).toContain("This backend does not serve /insights/team/roster.");
  });

  it("reports the status for a 500 without leaking the body", async () => {
    const stderr = await fail(500, "relation dev_tokens does not exist");
    expect(stderr).toContain("The backend answered 500.");
    expect(stderr).not.toContain("dev_tokens");
  });

  it("answers a malformed and an oversized response in one line", async () => {
    expect(await fail(200, "<html>")).toContain("not JSON");
    expect(await fail(200, '{"days":30,"sections":{}}')).toContain("did not answer with a Pheebs");
    expect(await fail(200, "x".repeat(5 * 1024 * 1024))).toContain("too large");
  });

  it("names a missing token rather than calling out", async () => {
    const { status, stderr } = await cli(home(null), "insights", "--team");
    expect(status).toBe(1);
    expect(stderr).toContain("config set token");
    expect(requests).toEqual([]);
  });
});

describe("--help and the cached role", () => {
  it("mentions --team to a manager only", async () => {
    expect((await cli(manager, "--help")).stdout).toContain("--team");
    expect((await cli(engineer, "--help")).stdout).not.toContain("--team");
    expect((await cli(home({ token: TOKEN }), "--help")).stdout).not.toContain("--team");
    expect((await cli(home(null), "--help")).stdout).not.toContain("--team");
  });

  it("does not touch the backend to decide", async () => {
    await cli(manager, "--help");
    expect(requests).toEqual([]);
  });
});

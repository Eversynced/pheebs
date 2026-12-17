import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCAL_CLASSIFIER_VERSION } from "../src/classify-local.js";
import { PRICE_DATA_AS_OF } from "../src/prices.js";

// End to end through the built CLI with no backend: a hook records the session, and the local
// report reads its transcript into the log and judges the model signals from it.
// These read the report of the unreleased core, so they need it installed.

const cliPath = join(import.meta.dirname, "..", "dist", "cli.js");
const SESSION = "sess-0001-abcd";

let home: string;
let logs: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pheebs-home-"));
  logs = mkdtempSync(join(tmpdir(), "pheebs-logs-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(logs, { recursive: true, force: true });
});

function configureBackend({ withToken }: { withToken: boolean }): void {
  mkdirSync(join(home, ".pheebs"), { recursive: true });
  writeFileSync(
    join(home, ".pheebs", "config.json"),
    JSON.stringify({ baseUrl: "http://127.0.0.1:9" }),
  );
  if (withToken)
    writeFileSync(join(home, ".pheebs", ".token"), JSON.stringify({ token: "pheebs_x" }));
}

function pheebs(args: string[], input?: unknown, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    input: input === undefined ? undefined : JSON.stringify(input),
    encoding: "utf-8",
    timeout: 30_000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PHEEBS_LOG_PATH: logs,
      PHEEBS_CODEBASE_ID: "test/local",
      PHEEBS_DEBUG: "",
      ...env,
    },
  });
}

// A transcript line is counted only if it is newer than the session's first hook, so a session
// is started before its transcript has anything in it.
function startSession(): void {
  pheebs(["hook", "session_started"], { session_id: SESSION });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
}

function transcript(model = "claude-opus-5-5", input = 11, output = 7): void {
  mkdirSync(join(home, ".claude", "projects", "proj"), { recursive: true });
  const line = JSON.stringify({
    type: "assistant",
    timestamp: new Date().toISOString(),
    requestId: "r1",
    message: {
      id: "m1",
      model,
      content: [{ type: "text", text: "CANARY-prompt-text" }],
      usage: { input_tokens: input, output_tokens: output },
    },
  });
  writeFileSync(join(home, ".claude", "projects", "proj", `${SESSION}.jsonl`), `${line}\n`);
}

function prompts(version: string): void {
  const at = (i: number) => new Date(Date.now() - 60_000 + i * 1000).toISOString();
  const rows = [
    { event: "prompt_submitted", prompt_intent: "task", task_scope: "bounded" },
    { event: "prompt_submitted", prompt_intent: "approval" },
  ].map((r, i) =>
    JSON.stringify({
      ...r,
      classifier_version: version,
      timestamp: at(i),
      source: "hook",
      ai_tool: "claude_code",
      session_id: SESSION,
      codebase: "test/local",
      developer: "d",
    }),
  );
  writeFileSync(join(logs, "test--local-2026-01-01.jsonl"), `${rows.join("\n")}\n`);
}

const report = () => JSON.parse(pheebs(["insights", "--local", "--json"]).stdout);
const logged = () =>
  readdirSync(logs)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(join(logs, f), "utf-8").trim().split("\n"))
    .map((l) => JSON.parse(l));
const usageRows = () => logged().filter((r) => r.event === "session_token_usage");

describe.skipIf(process.platform === "win32")("pheebs insights --local without a backend", () => {
  it("reads the session's usage into the log and judges the model fit from it", () => {
    startSession();
    transcript();
    prompts(LOCAL_CLASSIFIER_VERSION);
    pheebs(["hook", "session_end"], { session_id: SESSION });
    const signals = report().sections.judgement_signals;
    expect(usageRows()).toHaveLength(1);
    expect(usageRows()[0]).toMatchObject({ model: "claude-opus-5-5", input_tokens: 11 });
    expect(typeof usageRows()[0].developer).toBe("string");
    expect(signals.model_fit).toMatchObject({
      value: 0,
      sessions: 1,
      split: { fit: 0, over_provisioned: 1, under_powered: 0 },
    });
    expect(signals.pushback_rate).toBeDefined();
  });

  it("writes a session's usage once, even when the read state is lost", () => {
    startSession();
    transcript();
    prompts(LOCAL_CLASSIFIER_VERSION);
    pheebs(["hook", "session_end"], { session_id: SESSION });
    report();
    report();
    expect(usageRows()).toHaveLength(1);
    rmSync(join(home, ".pheebs", "sessions", "usage-state.json"), { force: true });
    report();
    expect(usageRows()).toHaveLength(1);
  });

  it("prices the model fit from the bundled prices, with the date they are as of", () => {
    startSession();
    transcript("claude-opus-5-5", 1_000_000, 100_000);
    prompts(LOCAL_CLASSIFIER_VERSION);
    pheebs(["hook", "session_end"], { session_id: SESSION });
    const priced = report().sections.judgement_signals.model_fit.priced;
    expect(priced.savings).toEqual([{ model: "claude-sonnet-5-5", usd: 3, sessions: 1 }]);
    expect(priced.unpriced).toBe(0);
    expect(priced.price_data.as_of).toBe(PRICE_DATA_AS_OF);
    expect(priced.basis).toContain("list-price");
  });

  it("draws the priced block as text, with the date of the prices", () => {
    startSession();
    transcript("claude-opus-5-5", 1_000_000, 100_000);
    prompts(LOCAL_CLASSIFIER_VERSION);
    pheebs(["hook", "session_end"], { session_id: SESSION });
    const out = pheebs(["insights", "--local"]).stdout.replace(/\s+/g, " ");
    expect(out).toContain("Could have run cheaper");
    expect(out).toMatch(/claude-sonnet-5-5\s+\$?3(\.00)?\b/);
    expect(out).toContain(`Prices as of ${PRICE_DATA_AS_OF}`);
    expect(out).not.toContain("needs a backend");
  });

  it("draws the Tokens section from the transcript, and carries it in --json", () => {
    startSession();
    transcript("claude-opus-5-5", 1_200_000, 310_000);
    pheebs(["hook", "session_end"], { session_id: SESSION });
    expect(report().sections.tokens).toMatchObject({
      enabled: true,
      sessions: 1,
      by_model: [{ model: "claude-opus-5-5", input: 1_200_000, output: 310_000 }],
    });
    const out = pheebs(["insights", "--local"]).stdout;
    expect(out).toMatch(/claude-opus-5-5\s+1\.2M\s+310k/);
    expect(out).toMatch(/Sessions counted\s+1/);
    expect(out).not.toContain("CANARY-prompt-text");
  });

  it("says why the Tokens section is empty when no session has been recorded", () => {
    prompts(LOCAL_CLASSIFIER_VERSION);
    expect(report().sections.tokens).toEqual({ enabled: false, reason: "no_usage" });
    expect(pheebs(["insights", "--local"]).stdout).toContain("Tokens: no token usage");
  });

  it("trusts only the local classifier's labels", () => {
    startSession();
    transcript();
    prompts("some-backend-classifier@v9");
    pheebs(["hook", "session_end"], { session_id: SESSION });
    expect(report().sections.judgement_signals.unavailable).toMatchObject({
      pushback_rate: "needs_classifier_gate",
      model_fit: "needs_classifier_gate",
      repair_attribution: "needs_classifier_gate",
    });
  });

  it("says no_usage for the model signals when no session has been recorded", () => {
    prompts(LOCAL_CLASSIFIER_VERSION);
    expect(report().sections.judgement_signals.unavailable).toMatchObject({
      model_fit: "no_usage",
      repair_attribution: "insufficient_data",
    });
    expect(existsSync(join(home, ".pheebs", "sessions"))).toBe(false);
  });

  it("leaves the usage read to the flusher when a backend and token are set", () => {
    transcript();
    prompts(LOCAL_CLASSIFIER_VERSION);
    configureBackend({ withToken: true });
    // A session the backend's flusher has yet to read, recorded by an earlier hook.
    const sessions = join(home, ".pheebs", "sessions");
    mkdirSync(sessions, { recursive: true });
    const key = createHash("sha256").update(`claude_code\n${SESSION}`).digest("hex").slice(0, 32);
    const at = Date.now() - 3600_000;
    writeFileSync(
      join(sessions, `${key}.json`),
      JSON.stringify({
        tool: "claude_code",
        session_id: SESSION,
        codebase: "test/local",
        ended: true,
        endpoint: "aaaaaaaaaaaaaaaa",
        touched_at: at,
        first_seen: at - 1000,
      }),
    );
    const state = join(sessions, "usage-state.json");
    const kept = `${JSON.stringify({ v: 1, endpoint: "aaaaaaaaaaaaaaaa", marks: {}, claims: {} })}\n`;
    writeFileSync(state, kept);
    report();
    expect(usageRows()).toHaveLength(0);
    // The local pass would rebuild the state for its own key, dropping the backend's marks.
    expect(readFileSync(state, "utf-8")).toBe(kept);
  });

  it("treats a backend with no token as local, since nothing is sent", () => {
    startSession();
    transcript();
    prompts(LOCAL_CLASSIFIER_VERSION);
    configureBackend({ withToken: false });
    pheebs(["hook", "session_end"], { session_id: SESSION });
    report();
    expect(usageRows()).toHaveLength(1);
  });

  it("records no session in debug mode", () => {
    pheebs(["hook", "session_end"], { session_id: SESSION }, { PHEEBS_DEBUG: "1" });
    expect(existsSync(join(home, ".pheebs", "sessions"))).toBe(false);
  });
});

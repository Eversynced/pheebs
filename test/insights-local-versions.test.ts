import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const OLDER = "claude-code:older-model@cb4";

// No older compatible version exists, so one is added to the list to pin that the report reads all of it.
vi.mock("../src/classify-local.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/classify-local.js")>();
  return { ...actual, COMPATIBLE_LOCAL_VERSIONS: [...actual.COMPATIBLE_LOCAL_VERSIONS, OLDER] };
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pheebs-versions-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("PHEEBS_LOG_PATH", dir);
  // The config path is fixed at import, so a module loaded earlier would read the real home.
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function signalsFor(classifierVersion: string) {
  const row = (event: string, fields: Record<string, unknown>) =>
    JSON.stringify({
      timestamp: new Date().toISOString(),
      source: "hook",
      ai_tool: "claude_code",
      session_id: "s-1",
      event,
      ...fields,
    });
  const lines = [
    row("prompt_submitted", { prompt_intent: "pushback", classifier_version: classifierVersion }),
    row("tool_use_completed", { tool_intent: "edit" }),
  ];
  writeFileSync(join(dir, "log.jsonl"), `${lines.join("\n")}\n`);
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += chunk;
    return true;
  });
  const { runInsights } = await import("../src/commands/insights.js");
  await runInsights(["--local", "--json"]);
  return JSON.parse(out).sections.judgement_signals;
}

describe("pheebs insights --local: which classifier versions count", () => {
  it("counts a label from an older compatible version", async () => {
    expect((await signalsFor(OLDER)).pushback_rate).toMatchObject({ value: 1 });
  });

  it.each([
    "claude-code:claude-haiku-5-5@cb3",
    "some-backend-classifier@v9",
  ])("leaves out a label from %s", async (version) => {
    const signals = await signalsFor(version);
    expect(signals.pushback_rate).toBeUndefined();
    expect(signals.unavailable.pushback_rate).toBe("needs_classifier_gate");
  });
});

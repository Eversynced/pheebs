import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CODEBOOK } from "../src/codebook.js";
import { cliPath, runHookRows, withPath } from "./hook-runner.js";

// A stand-in `claude` that records how it was started and answers like `claude -p` does, so these
// run the real spawn, pipes and env of the built CLI. POSIX only: Windows cannot spawn a script
// without a shell, the same limit a real npm `claude.cmd` hits there.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");
const stripped = Object.keys(process.env).filter(
  (k) => k.startsWith("OTEL_") || k === "ANTHROPIC_API_KEY" || k === "CLAUDE_CODE_ENABLE_TELEMETRY",
);
fs.appendFileSync(
  process.env.FAKE_CLAUDE_CALLS,
  JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stripped,
    guard: process.env.PHEEBS_LOCAL_CLASSIFIER }) + "\\n",
);
if (process.env.FAKE_CLAUDE_MODE === "exit-early") process.exit(0);
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.FAKE_CLAUDE_CALLS + ".stdin", input);
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: "result", structured_output: {
      label: input ? "repair" : "unclassified", requests_verification: false, task_scope: "bounded" } }));
  }, Number(process.env.FAKE_CLAUDE_DELAY_MS ?? 0));
});
`;

const PROMPT = "the login page throws a 500 on an empty password";

describe.skipIf(process.platform === "win32")("classify local through the built CLI", () => {
  let dir: string;
  let calls: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "pheebs-fake-claude-"));
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "claude"), FAKE_CLAUDE);
    chmodSync(join(dir, "bin", "claude"), 0o755);
    calls = join(dir, "calls.jsonl");
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function run(
    args: string[],
    prompt: string,
    extraEnv: NodeJS.ProcessEnv = {},
    payload: Record<string, unknown> = {},
    config: object = { classify: false, classifyLocally: true },
  ) {
    rmSync(calls, { force: true });
    rmSync(`${calls}.stdin`, { force: true });
    const [row] = runHookRows(args, { session_id: "s1", prompt, ...payload }, undefined, {
      path: extraEnv.PATH ?? `${join(dir, "bin")}${delimiter}${process.env.PATH}`,
      extraEnv: {
        FAKE_CLAUDE_CALLS: calls,
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
        CLAUDE_CODE_ENABLE_TELEMETRY: "1",
        ANTHROPIC_API_KEY: "sk-declined",
        ...extraEnv,
      },
      setupHome: (home) => {
        mkdirSync(join(home, ".pheebs"));
        writeFileSync(join(home, ".pheebs", "config.json"), JSON.stringify(config));
      },
    }).filter((r) => r.event === "prompt_submitted");
    const recorded = existsSync(calls)
      ? readFileSync(calls, "utf-8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l))
      : [];
    return { row, recorded };
  }

  it("labels a Claude Code prompt through an isolated child that keeps the text off the event", () => {
    const { row, recorded } = run(["hook", "prompt_submitted"], PROMPT);
    expect(row).toMatchObject({
      prompt_intent: "repair",
      task_scope: "bounded",
      classifier_version: "claude-code:claude-haiku-5-5@cb4",
    });
    expect(JSON.stringify(row)).not.toContain("login page");

    const [{ argv, cwd, stripped, guard }] = recorded;
    const flagValue = (flag: string) => argv[argv.indexOf(flag) + 1];
    expect(flagValue("--system-prompt")).toBe(CODEBOOK);
    expect(flagValue("--output-format")).toBe("json");
    expect(flagValue("--setting-sources")).toBe("");
    expect(argv).toContain("--no-session-persistence");
    expect(argv).not.toContain(PROMPT);
    expect(realpathSync(cwd)).toBe(realpathSync(tmpdir()));
    expect(stripped).toEqual([]);
    expect(guard).toBe("1");
  });

  it("degrades to unclassified, quietly, on a machine without claude on the PATH", () => {
    const empty = join(dir, "empty");
    mkdirSync(empty, { recursive: true });
    const { row } = run(["hook", "prompt_submitted"], PROMPT, { PATH: empty, PHEEBS_DEBUG: "" });
    expect(row.prompt_intent).toBe("unclassified");
    expect(JSON.stringify(row)).not.toContain("login page");
  });

  it("runs no claude by default when a session key would be ignored", () => {
    const { row, recorded } = run(["hook", "prompt_submitted"], PROMPT, {}, {}, {});
    expect(row.prompt_intent).toBe("unclassified");
    expect(recorded).toEqual([]);
  });

  it("stays on when an older client stored `on`, and off when switched off", () => {
    const argv = ["hook", "prompt_submitted"];
    const noKey = { ANTHROPIC_API_KEY: "" };
    expect(run(argv, PROMPT, noKey, {}, { classify: true }).row.prompt_intent).toBe("repair");
    const off = run(argv, PROMPT, {}, {}, { classify: false });
    expect(off.row).not.toHaveProperty("prompt_intent");
    expect(off.recorded).toEqual([]);
  });

  it("sends the previous message from the transcript and keeps it off the event", () => {
    const transcript = join(dir, "transcript.jsonl");
    writeFileSync(
      transcript,
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { content: [{ type: "text", text: "Drop the zebra column?" }] },
      }),
    );
    const { row, recorded } = run(
      ["hook", "prompt_submitted"],
      "yes",
      {},
      {
        transcript_path: transcript,
      },
    );
    expect(readFileSync(`${calls}.stdin`, "utf-8")).toContain("Drop the zebra column?");
    expect(recorded[0].argv.join(" ")).not.toContain("zebra");
    expect(JSON.stringify(row)).not.toContain("zebra");
  });

  it("still labels the prompt when the transcript is missing", () => {
    const { row } = run(
      ["hook", "prompt_submitted"],
      PROMPT,
      {},
      {
        transcript_path: join(dir, "gone.jsonl"),
      },
    );
    expect(row.prompt_intent).toBe("repair");
    expect(readFileSync(`${calls}.stdin`, "utf-8")).toContain("(none)");
  });

  it("stamps the prompt when it was submitted, not when classification finished", () => {
    const before = Date.now();
    const { row } = run(["hook", "prompt_submitted"], PROMPT, { FAKE_CLAUDE_DELAY_MS: "2000" });
    expect(row.prompt_intent).toBe("repair");
    expect(Date.parse(String(row.timestamp)) - before).toBeLessThan(1500);
  });

  it("survives a child that exits without reading a large prompt", () => {
    const { row } = run(["hook", "prompt_submitted"], "x".repeat(4 * 1024 * 1024), {
      FAKE_CLAUDE_MODE: "exit-early",
      // Debug echoes the payload to stderr, which would overflow the runner's buffer at this size.
      PHEEBS_DEBUG: "",
    });
    expect(row.prompt_intent).toBe("unclassified");
  });

  it("warns on switching to local that a key or helper is set, without printing either", () => {
    const home = mkdtempSync(join(tmpdir(), "pheebs-home-"));
    try {
      mkdirSync(join(home, ".claude"));
      writeFileSync(
        join(home, ".claude", "settings.json"),
        JSON.stringify({ apiKeyHelper: "/opt/helper-secret.sh" }),
      );
      const env = withPath(
        {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          CLAUDE_CONFIG_DIR: "",
          ANTHROPIC_API_KEY: "sk-key-secret",
          ANTHROPIC_AUTH_TOKEN: "",
          FAKE_CLAUDE_CALLS: calls,
        },
        `${join(dir, "bin")}${delimiter}${process.env.PATH}`,
      );
      const out = execFileSync(process.execPath, [cliPath, "config", "set", "classify", "local"], {
        encoding: "utf-8",
        env,
      });
      expect(out).toContain("ANTHROPIC_API_KEY and apiKeyHelper");
      expect(out).not.toContain("secret");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

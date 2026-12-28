import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.fn();
vi.mock("node:child_process", () => ({
  spawn: (...a: unknown[]) => spawnMock(...a),
}));

const {
  alternateAuthSources,
  canRunClaude,
  classifyLocally,
  COMPATIBLE_LOCAL_VERSIONS,
  LOCAL_CLASSIFIER_VERSION,
} = await import("../src/classify-local.js");
const { CODEBOOK } = await import("../src/codebook.js");

interface FakeChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  received: string;
  kill: ReturnType<typeof vi.fn>;
}

function fakeChild(stdout: string, code: number | null = 0): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.received = "";
  child.kill = vi.fn();
  child.stdin.on("data", (chunk: Buffer) => {
    child.received += chunk.toString();
  });
  child.stdin.on("end", () => {
    child.stdout.end(stdout);
    child.stdout.on("end", () => child.emit("close", code));
  });
  return child;
}

function cliResult(structured: unknown): string {
  return JSON.stringify({ type: "result", is_error: false, structured_output: structured });
}

const ENV_KEYS = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_SOMETHING_ELSE",
  "CLAUDE_CODE_ENABLE_TELEMETRY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "PHEEBS_LOCAL_CLASSIFIER",
  "CLAUDE_CONFIG_DIR",
  "KEEP_ME",
];

beforeEach(() => {
  spawnMock.mockReset();
  for (const key of ENV_KEYS) vi.stubEnv(key, undefined);
});

afterEach(() => vi.unstubAllEnvs());

describe("classifyLocally", () => {
  it("sends the prompt on stdin only and maps the structured output", async () => {
    const child = fakeChild(
      cliResult({ label: "repair", requests_verification: true, task_scope: "bounded" }),
    );
    spawnMock.mockReturnValue(child);

    expect(await classifyLocally("the build is broken")).toEqual({
      label: "repair",
      requests_verification: true,
      task_scope: "bounded",
      classifier_version: LOCAL_CLASSIFIER_VERSION,
    });
    expect(child.received).toBe(
      "<previous_assistant_turn>\n(none)\n</previous_assistant_turn>\n<prompt>\nthe build is broken\n</prompt>",
    );
    const [command, args] = spawnMock.mock.calls[0] as [string, string[]];
    expect(command).toBe("claude");
    expect(args).not.toContain("the build is broken");
  });

  it("runs the child with hooks, settings, MCP and transcripts switched off on a pinned model", async () => {
    spawnMock.mockReturnValue(fakeChild(cliResult({ label: "task" })));
    await classifyLocally("x");
    const args = spawnMock.mock.calls[0][1] as string[];
    const flagValue = (flag: string) => args[args.indexOf(flag) + 1];

    expect(flagValue("--model")).toBe("claude-haiku-5-5");
    expect(JSON.parse(flagValue("--settings"))).toEqual({ disableAllHooks: true });
    expect(flagValue("--setting-sources")).toBe("");
    expect(flagValue("--tools")).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--no-session-persistence");
    expect(args).toContain("--disable-slash-commands");
    expect(args).not.toContain("--bare");
    // Without these two the CLI prints prose, so every prompt would record unclassified.
    expect(flagValue("--output-format")).toBe("json");
    expect(JSON.parse(flagValue("--json-schema")).properties.label.enum).toContain("repair");
    expect(flagValue("--system-prompt")).toBe(CODEBOOK);
    expect((spawnMock.mock.calls[0][2] as { cwd: string }).cwd).toBe(tmpdir());
    expect(LOCAL_CLASSIFIER_VERSION).toBe("claude-code:claude-haiku-5-5@cb4");
    // Spelled out so a bump has to decide whether the outgoing version's labels still count.
    expect(flagValue("--effort")).toBe("medium");
  });

  it("counts no cb3 label: unclassified, pushback and direction changed meaning in cb4", () => {
    expect(COMPATIBLE_LOCAL_VERSIONS).toEqual(["claude-code:claude-haiku-5-5@cb4"]);
  });

  it("sends the end of the agent's last message ahead of the prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pheebs-context-"));
    const transcript = join(dir, "s.jsonl");
    writeFileSync(
      transcript,
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { content: [{ type: "text", text: "Drop the zebra column?" }] },
      }),
    );
    const child = fakeChild(
      cliResult({ label: "approval", requests_verification: false, task_scope: "n/a" }),
    );
    spawnMock.mockReturnValue(child);
    await classifyLocally("yes", transcript);
    rmSync(dir, { recursive: true, force: true });
    expect(child.received).toBe(
      "<previous_assistant_turn>\nDrop the zebra column?\n</previous_assistant_turn>\n<prompt>\nyes\n</prompt>",
    );
    expect(JSON.stringify(spawnMock.mock.calls[0][1])).not.toContain("zebra");
  });

  it("strips telemetry from the child's env and marks it as a classifier", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://api.test/otel";
    process.env.OTEL_SOMETHING_ELSE = "1";
    process.env.CLAUDE_CODE_ENABLE_TELEMETRY = "1";
    process.env.ANTHROPIC_API_KEY = "sk-declined";
    process.env.ANTHROPIC_AUTH_TOKEN = "gateway";
    process.env.KEEP_ME = "yes";
    spawnMock.mockReturnValue(fakeChild(cliResult({ label: "task" })));
    await classifyLocally("x");

    const env = (spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env;
    expect(env).not.toHaveProperty("OTEL_EXPORTER_OTLP_ENDPOINT");
    expect(env).not.toHaveProperty("OTEL_SOMETHING_ELSE");
    expect(env).not.toHaveProperty("CLAUDE_CODE_ENABLE_TELEMETRY");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    expect(env.KEEP_ME).toBe("yes");
    expect(env.PHEEBS_LOCAL_CLASSIFIER).toBe("1");
  });

  it("omits fields the output does not carry with the right type or inside the codebook", async () => {
    spawnMock.mockReturnValue(
      fakeChild(cliResult({ label: "task", requests_verification: "yes", task_scope: "large" })),
    );
    expect(await classifyLocally("x")).toEqual({
      label: "task",
      classifier_version: LOCAL_CLASSIFIER_VERSION,
    });
  });

  it("resolves undefined on a label outside the codebook", async () => {
    spawnMock.mockReturnValue(fakeChild(cliResult({ label: "question" })));
    expect(await classifyLocally("x")).toBeUndefined();
  });

  it.each([
    ["a non-zero exit", fakeChild(cliResult({ label: "task" }), 1)],
    ["a killed child", fakeChild("", null)],
    ["output that is not JSON", fakeChild("Not logged in")],
    ["an error result with no structured output", fakeChild(JSON.stringify({ is_error: true }))],
  ])("resolves undefined on %s", async (_name, child) => {
    spawnMock.mockReturnValue(child);
    expect(await classifyLocally("x")).toBeUndefined();
  });

  it("resolves undefined when claude is not on the PATH", async () => {
    // Node does send close after a failed spawn; leaving it out proves error alone settles it.
    const child = new EventEmitter() as FakeChild;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    spawnMock.mockImplementation(() => {
      queueMicrotask(() => child.emit("error", new Error("spawn claude ENOENT")));
      return child;
    });
    expect(await classifyLocally("x")).toBeUndefined();
  });

  it("kills a child that outlives the deadline and resolves undefined without waiting for close", async () => {
    vi.useFakeTimers();
    const child = new EventEmitter() as FakeChild;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = vi.fn();
    spawnMock.mockReturnValue(child);

    const pending = classifyLocally("x");
    await vi.advanceTimersByTimeAsync(8000);
    expect(await pending).toBeUndefined();
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    vi.useRealTimers();
  });

  it("reads the result out of the message list a verbose setting produces", async () => {
    const list = [
      { type: "system", subtype: "init" },
      JSON.parse(cliResult({ label: "approval", task_scope: "n/a" })),
    ];
    spawnMock.mockReturnValue(fakeChild(JSON.stringify(list)));
    expect(await classifyLocally("x")).toMatchObject({ label: "approval", task_scope: "n/a" });
  });

  it("reports whether claude starts", async () => {
    spawnMock.mockReturnValue(fakeChild("2.1.304 (Claude Code)"));
    expect(await canRunClaude()).toBe(true);
    spawnMock.mockReturnValue(fakeChild("", 127));
    expect(await canRunClaude()).toBe(false);
  });

  // On Windows a bare `claude` resolves against the working folder first, so a repo could plant one.
  it("checks whether claude starts from outside the current folder", async () => {
    spawnMock.mockReturnValue(fakeChild("2.1.304 (Claude Code)"));
    await canRunClaude();
    expect((spawnMock.mock.calls[0][2] as { cwd: string }).cwd).toBe(tmpdir());
  });

  it("resolves undefined when spawn itself throws", async () => {
    spawnMock.mockImplementation(() => {
      throw new Error("EMFILE");
    });
    expect(await classifyLocally("x")).toBeUndefined();
  });
});

describe("alternateAuthSources", () => {
  let configDir: string;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "pheebs-claude-config-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
  });

  afterEach(() => rmSync(configDir, { recursive: true, force: true }));

  it("names each key and helper the child will not use, never their values", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-company-secret");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "bearer-secret");
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({ apiKeyHelper: "/opt/secret-helper.sh" }),
    );
    const found = alternateAuthSources();
    expect(found).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "apiKeyHelper"]);
    expect(JSON.stringify(found)).not.toMatch(/secret/);
  });

  it("counts a key the user-level settings put in the session env", () => {
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-company-secret" } }),
    );
    expect(alternateAuthSources()).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("finds nothing without keys, settings, or with settings it cannot parse", () => {
    expect(alternateAuthSources()).toEqual([]);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    writeFileSync(join(configDir, "settings.json"), "{ not json");
    expect(alternateAuthSources()).toEqual([]);
  });

  it("reads ~/.claude when CLAUDE_CONFIG_DIR is unset", () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");
    vi.stubEnv("HOME", configDir);
    vi.stubEnv("USERPROFILE", configDir);
    mkdirSync(join(configDir, ".claude"));
    writeFileSync(
      join(configDir, ".claude", "settings.json"),
      JSON.stringify({ apiKeyHelper: "x" }),
    );
    expect(alternateAuthSources()).toEqual(["apiKeyHelper"]);
  });
});

describe("alternateAuthSources in the project", () => {
  let configDir: string;
  let projectDir: string;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "pheebs-claude-config-"));
    projectDir = mkdtempSync(join(tmpdir(), "pheebs-project-"));
    mkdirSync(join(projectDir, ".claude"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    vi.stubEnv("CLAUDE_PROJECT_DIR", projectDir);
  });

  afterEach(() => {
    rmSync(configDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  // Editors on Windows save these with a byte-order mark, which `JSON.parse` rejects.
  it("reads a settings file saved with a byte-order mark", () => {
    writeFileSync(
      join(configDir, "settings.json"),
      `\uFEFF${JSON.stringify({ apiKeyHelper: "x" })}`,
    );
    expect(alternateAuthSources()).toEqual(["apiKeyHelper"]);
  });

  it.each(["awsCredentialExport", "awsAuthRefresh", "gcpAuthRefresh"])("finds %s", (key) => {
    writeFileSync(join(configDir, "settings.json"), JSON.stringify({ [key]: "x" }));
    expect(alternateAuthSources()).toEqual([key]);
  });

  it.each(["settings.json", "settings.local.json"])("finds a helper set in %s", (file) => {
    writeFileSync(join(projectDir, ".claude", file), JSON.stringify({ apiKeyHelper: "x" }));
    expect(alternateAuthSources()).toEqual(["apiKeyHelper"]);
  });
});

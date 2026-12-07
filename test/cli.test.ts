import { execFileSync, execSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { systemExe } from "../src/windows.js";
import { cliPath, runHookRows, withPath } from "./hook-runner.js";

type RunResult = { stdout: string; stderr: string; status: number };

function runCli(...args: string[]): RunResult {
  try {
    const stdout = execFileSync(process.execPath, [cliPath, ...args], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, stderr: "", status: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; status?: number };
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", status: e.status ?? 1 };
  }
}

describe("CLI dispatch", () => {
  it("prints the version with --version", () => {
    const { stdout, status } = runCli("--version");
    expect(status).toBe(0);
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("prints help with --help and with no args", () => {
    for (const args of [["--help"], []]) {
      const { stdout, status } = runCli(...args);
      expect(status).toBe(0);
      expect(stdout).toContain("pheebs <command>");
      expect(stdout).toContain("Commands:");
    }
  });

  it("exits 1 with the help text on an unknown command", () => {
    const { stderr, status } = runCli("random-command");
    expect(status).toBe(1);
    expect(stderr).toContain("Unknown command: random-command");
    // The unknown-command error reuses the single HELP source, so it lists all commands.
    expect(stderr).toContain("config <cmd>");
    expect(stderr).toContain("pheebs <command>");
  });
});

describe("hook stdin", () => {
  it("logs a payload that arrives with a UTF-8 byte order mark", () => {
    // A Windows PowerShell pipe can prepend one: the 2026-10-05 BOM entry in the findings ledger.
    const payload = { session_id: "s3", tool_name: "Bash", tool_input: { command: "npm test" } };
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const rows = runHookRows(
      ["hook", "tool_use_completed"],
      payload,
      Buffer.concat([bom, Buffer.from(JSON.stringify(payload))]),
    );
    const toolRow = rows.find((r) => r.event === "tool_use_completed");
    expect(toolRow?.tool_intent).toBe("test_run");
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Poll a condition for up to five seconds, blocking, and return its last value.
function waitFor<T>(probe: () => T): T {
  let value = probe();
  for (let i = 0; !value && i < 50; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    value = probe();
  }
  return value;
}

describe("Claude Code hook given a Cursor payload", () => {
  const cursorStart = {
    hook_event_name: "sessionStart",
    conversation_id: "c-1",
    generation_id: "g-1",
    cursor_version: "9.9.9",
    model: "synthetic-model",
  };

  it("logs nothing for a Cursor session start", () => {
    expect(runHookRows(["hook", "session_started"], cursorStart)).toEqual([]);
  });

  it("logs nothing for a Cursor tool event", () => {
    const rows = runHookRows(["hook", "tool_use_completed"], {
      hook_event_name: "postToolUse",
      conversation_id: "c-1",
      cursor_version: "9.9.9",
      tool_name: "Shell",
    });
    expect(rows).toEqual([]);
  });

  it("drops a camelCase event name even without cursor_version", () => {
    const rows = runHookRows(["hook", "session_started"], {
      ...cursorStart,
      cursor_version: undefined,
    });
    expect(rows).toEqual([]);
  });

  it("drops a payload with cursor_version even if the event name is PascalCase", () => {
    const rows = runHookRows(["hook", "session_started"], {
      hook_event_name: "SessionStart",
      session_id: "s-1",
      cursor_version: "9.9.9",
    });
    expect(rows).toEqual([]);
  });

  // A configured backend that nothing listens on, with the debug sink off, so a hook that
  // does not drop the event leaves a file in the send queue.
  function queuedFiles(payload: Record<string, unknown>): string[] {
    const home = mkdtempSync(join(tmpdir(), "pheebs-home-"));
    try {
      runHookRows(["hook", "session_started"], payload, undefined, {
        home,
        extraEnv: { PHEEBS_DEBUG: "" },
        setupHome: (dir) => {
          mkdirSync(join(dir, ".pheebs"), { recursive: true });
          writeFileSync(
            join(dir, ".pheebs", "config.json"),
            JSON.stringify({ baseUrl: "http://127.0.0.1:1" }),
          );
          writeFileSync(
            join(dir, ".pheebs", ".token"),
            JSON.stringify({ token: "pheebs_e2e", id: "tok-e2e" }),
          );
        },
      });
      const root = join(home, ".pheebs", "outbox");
      if (!existsSync(root)) return [];
      const list = () =>
        readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
      const files = list();
      // A flusher outlives its hook by design: wait for the one this run started to take its
      // lock, then stop it and wait until it is gone, or it keeps writing into the directory
      // being removed.
      if (files.some((e) => e.name.endsWith(".json"))) {
        const lockOf = () => list().find((e) => e.name === "flush.lock");
        const lock = waitFor(lockOf);
        const pid =
          lock && Number(readFileSync(join(lock.parentPath, lock.name), "utf-8").split("\n")[0]);
        if (pid) {
          try {
            process.kill(pid);
          } catch {}
          waitFor(() => !isAlive(pid));
        }
      }
      return files.filter((e) => e.name.endsWith(".json")).map((e) => e.name);
    } finally {
      // The detached flusher can still be writing to the outbox here, which fails with
      // ENOTEMPTY or EBUSY on Windows until it lets go.
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  it("queues nothing for a Cursor payload, but does for a Claude Code one", () => {
    expect(queuedFiles({ ...cursorStart })).toEqual([]);
    expect(
      queuedFiles({ hook_event_name: "SessionStart", session_id: "s-3" }).length,
    ).toBeGreaterThan(0);
  });

  it("does not throw on JSON stdin that is not an object", () => {
    for (const input of ["42", "true", '"x"']) {
      expect(() => runHookRows(["hook", "session_started"], undefined, input)).not.toThrow();
    }
  });

  it("still logs a Claude Code payload", () => {
    const rows = runHookRows(["hook", "session_started"], {
      hook_event_name: "SessionStart",
      session_id: "s-1",
      source: "startup",
    });
    expect(rows.some((r) => r.event === "session_started" && r.ai_tool === "claude_code")).toBe(
      true,
    );
  });

  it("still logs a PascalCase payload that carries no cursor_version", () => {
    const rows = runHookRows(["hook", "tool_use_completed"], {
      hook_event_name: "PostToolUse",
      session_id: "s-2",
      tool_name: "Bash",
    });
    expect(rows.some((r) => r.event === "tool_use_completed")).toBe(true);
  });
});

// A `gh` that leaves a marker when run, ahead of the real one on PATH, so a test proves no
// process asked GitHub for a handle rather than only that none was recorded.
function fakeGh(): { path: string; marker: string; cleanup: () => void } {
  const bin = mkdtempSync(join(tmpdir(), "pheebs-fake-gh-"));
  const marker = join(bin, "gh-ran");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho ran > "${marker}"\necho octocat\n`, {
    mode: 0o755,
  });
  writeFileSync(join(bin, "gh.cmd"), `@echo ran> "${marker}"\r\n@echo octocat\r\n`);
  const path = `${bin}${delimiter}${process.env.PATH ?? process.env.Path ?? ""}`;
  return { path, marker, cleanup: () => rmSync(bin, { recursive: true, force: true }) };
}

const GIT_EMAIL_ENV = {
  // Command-line-level git config, so neither the runner's nor the repo's email leaks in.
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "user.email",
  GIT_CONFIG_VALUE_0: "dev@example.com",
};
const GIT_EMAIL_LABEL = `dev-${createHash("sha256").update("dev@example.com").digest("hex").substring(0, 6)}`;

describe("developer identity", () => {
  // Without this, a shim the shell cannot find would make every "gh never ran" check pass.
  it("runs the fake gh when something does invoke it", () => {
    const gh = fakeGh();
    try {
      execSync("gh", { env: withPath({ ...process.env }, gh.path), stdio: "ignore" });
      expect(existsSync(gh.marker)).toBe(true);
    } finally {
      gh.cleanup();
    }
  });

  it("stamps the stored token id on hook events and artifact_found, never running gh", () => {
    const gh = fakeGh();
    try {
      const rows = runHookRows(["hook", "session_started"], { session_id: "id-1" }, undefined, {
        path: gh.path,
        setupHome: (home) => {
          mkdirSync(join(home, ".pheebs"), { recursive: true });
          writeFileSync(
            join(home, ".pheebs", ".token"),
            JSON.stringify({ token: "pheebs_e2e", id: "tok-e2e", developer: "octocat" }),
          );
        },
      });
      expect(rows.some((r) => r.event === "session_started")).toBe(true);
      expect(rows.some((r) => r.event === "artifact_found")).toBe(true);
      for (const row of rows) expect(row.developer).toBe("tok-e2e");
      expect(JSON.stringify(rows)).not.toContain("octocat");
      expect(existsSync(gh.marker)).toBe(false);
    } finally {
      gh.cleanup();
    }
  });

  it("stamps a hashed git email without a token, never running gh", () => {
    const gh = fakeGh();
    try {
      const rows = runHookRows(["hook", "session_started"], { session_id: "id-2" }, undefined, {
        path: gh.path,
        extraEnv: GIT_EMAIL_ENV,
      });
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.developer).toBe(GIT_EMAIL_LABEL);
      expect(JSON.stringify(rows)).not.toContain("octocat");
      expect(existsSync(gh.marker)).toBe(false);
    } finally {
      gh.cleanup();
    }
  });

  describe("in doctor", () => {
    let home: string;
    let cwd: string;
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "pheebs-home-"));
      cwd = mkdtempSync(join(tmpdir(), "pheebs-cwd-"));
      mkdirSync(join(home, ".claude"), { recursive: true });
    });
    afterEach(() => {
      for (const dir of [home, cwd]) rmSync(dir, { recursive: true, force: true });
    });

    it("names the git-email label without a token, never running gh", () => {
      const gh = fakeGh();
      try {
        const result = runIn(cwd, home, ["doctor"], {
          path: gh.path,
          extraEnv: GIT_EMAIL_ENV,
        });
        expect(result.stdout).toContain(`Developer on events: ${GIT_EMAIL_LABEL}`);
        expect(existsSync(gh.marker)).toBe(false);
      } finally {
        gh.cleanup();
      }
    });

    it("names the token id events carry, not the developer name the token line shows", () => {
      mkdirSync(join(home, ".pheebs"), { recursive: true });
      writeFileSync(
        join(home, ".pheebs", ".token"),
        JSON.stringify({ token: "pheebs_e2e", id: "tok-e2e", developer: "octocat" }),
      );
      const result = runIn(cwd, home, ["doctor"]);
      expect(result.stdout).toContain("Pheebs token: octocat");
      expect(result.stdout).toContain("Developer on events: tok-e2e");
    });
  });
});

// spawnSync rather than the execFileSync helper above: the scope assertions below are about
// warnings, which land on stderr even when the command succeeds.
function runIn(
  cwd: string,
  home: string,
  args: string[],
  { path, extraEnv }: { path?: string; extraEnv?: NodeJS.ProcessEnv } = {},
): RunResult {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv };
  if (path !== undefined) withPath(env, path);
  const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf-8", cwd, env });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status ?? 1 };
}

// The scope default is what `pheebs init` picks with no flags, so it is only meaningful
// end-to-end: run the built CLI in a throwaway HOME + cwd and see which file it wrote.
describe("init and doctor scope", () => {
  let home: string;
  let cwd: string;

  // doctor looks for Claude Code as a binary on PATH or a ~/.claude marker. A PATH that resolves
  // nothing keeps the developer's own binary out of the check, leaving the marker below as the
  // only signal.
  const noBin = () => join(home, "no-bin");
  const runScoped = (...args: string[]) => runIn(cwd, home, args, { path: noBin() });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pheebs-home-"));
    cwd = mkdtempSync(join(tmpdir(), "pheebs-cwd-"));
    mkdirSync(join(home, ".claude"), { recursive: true });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it("writes project-local settings by default", () => {
    const result = runScoped("init", "--no-otel");

    expect(result.stdout).toContain("project-level");
    expect(existsSync(join(cwd, ".claude", "settings.local.json"))).toBe(true);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
  });

  it("writes user-level settings with --global", () => {
    const result = runScoped("init", "--global", "--no-otel");

    expect(result.stdout).toContain("user-level");
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(true);
    expect(existsSync(join(cwd, ".claude", "settings.local.json"))).toBe(false);
  });

  it("warns that events fire twice when a user-level install is also present", () => {
    runScoped("init", "--global", "--no-otel");
    const result = runScoped("init", "--no-otel");

    expect(result.stderr).toContain("fires twice");
    expect(result.stderr).toContain("pheebs uninstall");
  });

  it("does not warn about a user-level install when there is none", () => {
    const result = runScoped("init", "--no-otel");

    expect(result.stderr).not.toContain("fires twice");
  });

  it("does not claim it wrote OTel config when no backend makes it inert", () => {
    const result = runScoped("init");

    expect(result.stdout).not.toContain("wrote OTel config");
    expect(result.stderr).toContain("no backend endpoint is set");
  });

  it("reports OTel written once the endpoint and token are both set", () => {
    runScoped("config", "set", "base-url", "https://example.invalid");
    runScoped("config", "set", "token", "pheebs_test_token");
    const result = runScoped("init");

    expect(result.stdout).toContain("wrote OTel config");
    expect(result.stderr).not.toContain("stays inactive");
  });

  it("includes project-local settings in the default check", () => {
    runScoped("init", "--no-otel");
    const result = runScoped("doctor");

    expect(result.stdout).toContain(join(cwd, ".claude", "settings.local.json"));
  });

  it("reports a user-level-only install as healthy instead of sending you to init", () => {
    runScoped("init", "--global", "--no-otel");
    const result = runScoped("doctor");

    expect(result.stdout).toContain(join(home, ".claude", "settings.json"));
    expect(result.stdout).not.toContain("not found");
  });

  it("fails on a double install rather than reporting one scope healthy", () => {
    runScoped("init", "--global", "--no-otel");
    runScoped("init", "--no-otel");
    const result = runScoped("doctor");

    expect(result.stdout).toContain("every event fires twice");
  });

  it("does not count a settings file Claude Code wrote itself as an install", () => {
    // A permissions-only .claude/settings.local.json is Claude Code's own. Counting it would
    // report a double install against someone who has one, and the remedy it prints,
    // `pheebs uninstall`, would clear the real one.
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    writeFileSync(
      join(cwd, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }),
    );
    runScoped("init", "--global", "--no-otel");

    const result = runScoped("doctor");

    // On the report rather than the exit code: doctor also exits 1 when `pheebs` is missing
    // from PATH, which it always is on the empty PATH these tests run with.
    expect(result.stdout).not.toContain("every event fires twice");
    expect(result.stdout).toContain(join(home, ".claude", "settings.json"));
    expect(result.stdout).not.toContain(join(cwd, ".claude", "settings.local.json"));
  });

  it("names both paths when nothing is registered in either scope", () => {
    const result = runScoped("doctor");

    expect(result.stdout).toContain("also checked");
  });

  it("names the emptied file after an uninstall rather than printing undefined", () => {
    runScoped("init", "--no-otel");
    runScoped("uninstall");
    const result = runScoped("doctor");

    expect(result.stdout).toContain("also checked");
    expect(result.stdout).not.toContain("undefined");
  });

  it("keeps the rest of a settings file saved with a UTF-8 byte order mark", () => {
    // Windows PowerShell's `-Encoding UTF8` writes one: the 2026-10-05 BOM entry in the ledger.
    const settingsPath = join(cwd, ".claude", "settings.local.json");
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    writeFileSync(
      settingsPath,
      `\uFEFF${JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } })}`,
    );

    const result = runScoped("init", "--no-otel");

    expect(result.stderr).not.toContain("malformed");
    expect(JSON.parse(readFileSync(settingsPath, "utf-8")).permissions).toEqual({
      allow: ["Bash(ls:*)"],
    });
  });

  it("uninstalls from a settings file saved with a UTF-8 byte order mark", () => {
    runScoped("init", "--no-otel");
    const settingsPath = join(cwd, ".claude", "settings.local.json");
    writeFileSync(settingsPath, `﻿${readFileSync(settingsPath, "utf-8")}`);

    const result = runScoped("uninstall");

    expect(result.stderr).not.toContain("malformed");
    expect(readFileSync(settingsPath, "utf-8")).not.toContain("pheebs hook");
  });

  it("reports the last logged event on a PATH with no tail", () => {
    const logs = join(home, "logs");
    mkdirSync(logs);
    const rows = [
      { event: "session_started", timestamp: "2026-10-05T09:42:02.938Z" },
      { event: "turn_ended", timestamp: "2026-10-05T09:50:10.000Z" },
    ];
    writeFileSync(
      join(logs, "a-2026-10-05.jsonl"),
      rows.map((r) => `${JSON.stringify(r)}\n`).join(""),
    );

    const result = runIn(cwd, home, ["doctor"], {
      path: noBin(),
      extraEnv: { PHEEBS_LOG_PATH: logs },
    });

    expect(result.stdout).toContain("Last event: turn_ended at 2026-10-05T09:50:10.000Z");
  });

  it("restricts to one scope when the scope is named", () => {
    runScoped("init", "--global", "--no-otel");
    const result = runScoped("doctor", "--project");

    expect(result.stdout).toContain("not found");
    expect(result.stdout).not.toContain("also checked");
  });
});

describe("CLAUDE_CONFIG_DIR", () => {
  let home: string;
  let cwd: string;
  let configDir: string;

  const run = (...args: string[]) =>
    runIn(cwd, home, args, {
      path: join(home, "no-bin"),
      extraEnv: { CLAUDE_CONFIG_DIR: configDir },
    });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pheebs-home-"));
    cwd = mkdtempSync(join(tmpdir(), "pheebs-cwd-"));
    configDir = join(home, ".claude-other");
    mkdirSync(configDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it("init --global writes there and leaves ~/.claude alone", () => {
    run("init", "--global", "--no-otel");

    expect(existsSync(join(configDir, "settings.json"))).toBe(true);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
  });

  it("doctor --global finds the install", () => {
    run("init", "--global", "--no-otel");
    const result = run("doctor", "--global");

    expect(result.stdout).toContain(join(configDir, "settings.json"));
    expect(result.stdout).not.toContain("not found");
  });

  it("uninstall clears it", () => {
    run("init", "--global", "--no-otel");
    run("uninstall");

    expect(readFileSync(join(configDir, "settings.json"), "utf-8")).not.toContain("pheebs hook");
  });

  it("warns about the doubled install when the project copy sits beside it", () => {
    run("init", "--global", "--no-otel");
    const result = run("init", "--no-otel");

    expect(result.stderr).toContain(join(configDir, "settings.json"));
  });

  it("uninstall also clears an install made under ~/.claude before the variable was set", () => {
    runIn(cwd, home, ["init", "--global", "--no-otel"], { path: join(home, "no-bin") });
    const settingsPath = join(home, ".claude", "settings.json");
    expect(readFileSync(settingsPath, "utf-8")).toContain("pheebs hook");
    // A registry entry would reach it anyway, so forget it to prove the derived path does.
    rmSync(join(home, ".pheebs", "installs.json"), { force: true });

    run("uninstall");

    expect(readFileSync(settingsPath, "utf-8")).not.toContain("pheebs hook");
  });

  it("leaves another account's ~/.claude alone when it holds no pheebs hook", () => {
    const foreign = join(home, ".claude", "settings.json");
    mkdirSync(join(home, ".claude"), { recursive: true });
    const original = JSON.stringify({
      hooks: { Stop: [{ hooks: [{ command: "foreign" }] }] },
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://mine.invalid" },
    });
    writeFileSync(foreign, original);

    run("uninstall");

    expect(readFileSync(foreign, "utf-8")).toBe(original);
  });

  it("resolves a relative value against the working directory", () => {
    runIn(cwd, home, ["init", "--global", "--no-otel"], {
      path: join(home, "no-bin"),
      extraEnv: { CLAUDE_CONFIG_DIR: "rel-config" },
    });

    expect(existsSync(join(cwd, "rel-config", "settings.json"))).toBe(true);
  });

  it("config set writes the exporter env into the file there", () => {
    run("init", "--global", "--no-otel");
    run("config", "set", "base-url", "https://example.invalid");
    run("config", "set", "token", "pheebs_test_token");
    run("init", "--global");

    const env = JSON.parse(readFileSync(join(configDir, "settings.json"), "utf-8")).env;
    expect(env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe("1");

    run("config", "set", "base-url", "https://other.invalid");
    const resynced = JSON.parse(readFileSync(join(configDir, "settings.json"), "utf-8")).env;
    expect(resynced.OTEL_EXPORTER_OTLP_ENDPOINT).toContain("https://other.invalid");
  });

  it("falls back to ~/.claude when the variable is empty, as Claude Code does", () => {
    runIn(cwd, home, ["init", "--global", "--no-otel"], {
      path: join(home, "no-bin"),
      extraEnv: { CLAUDE_CONFIG_DIR: "" },
    });

    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(true);
  });
});

describe("init from $HOME", () => {
  let home: string;

  const runFromHome = (...args: string[]) => runIn(home, home, args);

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pheebs-home-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("still reports the doubled install for Claude Code, whose paths differ", () => {
    runFromHome("init", "--global", "--no-otel");
    const result = runFromHome("init", "--no-otel");

    expect(result.stderr).toContain("fires twice");
  });

  it("still keeps the token out of git when $HOME is a dotfiles repo", () => {
    execFileSync("git", ["init", "-q"], { cwd: home, stdio: "ignore" });
    runFromHome("config", "set", "base-url", "https://example.invalid");
    runFromHome("config", "set", "token", "pheebs_test_token");

    const result = runFromHome("init");

    expect(result.stderr).toContain(".git/info/exclude");
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: home, encoding: "utf-8" });
    expect(status).not.toContain("settings.local.json");
  });
});

// The default scope puts hooks and the token in a file per repo, so the commands that clear
// or rewrite them have to reach repos they were not run from.
describe("installs outside the current directory", () => {
  let home: string;
  let repoA: string;
  let repoB: string;

  const run = (cwd: string, ...args: string[]) => runIn(cwd, home, args);

  const settingsOf = (repo: string) => join(repo, ".claude", "settings.local.json");

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pheebs-home-"));
    // Resolved, because the CLI records the path it runs in and the platform temp folder can
    // sit behind a symlink (macOS's /var).
    repoA = realpathSync(mkdtempSync(join(tmpdir(), "pheebs-repo-a-")));
    repoB = realpathSync(mkdtempSync(join(tmpdir(), "pheebs-repo-b-")));
  });

  afterEach(() => {
    for (const dir of [home, repoA, repoB]) rmSync(dir, { recursive: true, force: true });
  });

  it("records every path init writes", () => {
    run(repoA, "init", "--no-otel");
    run(repoB, "init", "--no-otel");

    const registry = JSON.parse(readFileSync(join(home, ".pheebs", "installs.json"), "utf-8"));
    expect(registry.map((e: { path: string }) => e.path).sort()).toEqual(
      [settingsOf(repoA), settingsOf(repoB)].sort(),
    );
  });

  it("uninstall clears a repo it was not run from", () => {
    run(repoA, "init", "--no-otel");
    run(repoB, "init", "--no-otel");

    run(home, "uninstall");

    expect(JSON.parse(readFileSync(settingsOf(repoA), "utf-8")).hooks).toBeUndefined();
    expect(JSON.parse(readFileSync(settingsOf(repoB), "utf-8")).hooks).toBeUndefined();
  });

  it("clearing the endpoint strips the exporter config from every repo, not just this one", () => {
    run(home, "config", "set", "base-url", "https://example.invalid");
    run(home, "config", "set", "token", "pheebs_test_token");
    run(repoA, "init");
    run(repoB, "init");

    // Precondition: the token really did land in a repo-local file.
    expect(readFileSync(settingsOf(repoA), "utf-8")).toContain("pheebs_test_token");

    run(home, "config", "unset", "base-url");

    for (const repo of [repoA, repoB]) {
      const env = JSON.parse(readFileSync(settingsOf(repo), "utf-8")).env ?? {};
      expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
      expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
    }
  });

  it("clearing the token strips the exporter config from every repo", () => {
    run(home, "config", "set", "base-url", "https://example.invalid");
    run(home, "config", "set", "token", "pheebs_test_token");
    run(repoA, "init");
    run(repoB, "init");
    expect(readFileSync(settingsOf(repoA), "utf-8")).toContain("pheebs_test_token");

    run(home, "config", "unset", "token");

    for (const repo of [repoA, repoB]) {
      expect(readFileSync(settingsOf(repo), "utf-8")).not.toContain("pheebs_test_token");
    }
  });

  it("never turns OTel on in a repo that installed with --no-otel", () => {
    // The resync re-applies the gate with enabled=true. If it does not first check that the
    // file already opted in, `config set base-url` writes the token into a repo that
    // deliberately kept it out.
    run(repoA, "init", "--no-otel");
    run(home, "config", "set", "token", "pheebs_test_token");

    run(home, "config", "set", "base-url", "https://example.invalid");

    const settings = JSON.parse(readFileSync(settingsOf(repoA), "utf-8"));
    expect(settings.env).toBeUndefined();
  });

  it("strips a stale endpoint from an install that predates the registry", () => {
    run(home, "config", "set", "base-url", "https://example.invalid");
    run(home, "config", "set", "token", "pheebs_test_token");
    run(repoA, "init");
    expect(readFileSync(settingsOf(repoA), "utf-8")).toContain("pheebs_test_token");

    // Every v1.0.0 `init --project` install has no registry entry; the current directory has
    // to be reached anyway.
    rmSync(join(home, ".pheebs", "installs.json"), { force: true });
    run(repoA, "config", "unset", "base-url");

    const env = JSON.parse(readFileSync(settingsOf(repoA), "utf-8")).env ?? {};
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
  });

  it("keeps the registry entry for a repo it could not clear", () => {
    run(repoA, "init", "--no-otel");
    run(repoB, "init", "--no-otel");
    writeFileSync(settingsOf(repoB), "{ not json");

    run(home, "uninstall");

    const registry = JSON.parse(readFileSync(join(home, ".pheebs", "installs.json"), "utf-8"));
    const paths = registry.map((e: { path: string }) => e.path);
    expect(paths).toContain(settingsOf(repoB));
    expect(paths).not.toContain(settingsOf(repoA));
  });

  it("restricts a token-bearing settings file to its owner", () => {
    run(home, "config", "set", "base-url", "https://example.invalid");
    run(home, "config", "set", "token", "pheebs_test_token");
    run(repoA, "init");

    if (process.platform === "win32") {
      // No mode bits on Windows: owner-only is a protected ACL, read as SDDL so accounts are
      // compared by SID rather than by locale-dependent names. SYSTEM and Administrators may keep
      // access, as root does under 0600 and as Windows OpenSSH allows for a private key.
      const sid = execFileSync(systemExe("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
        encoding: "utf-8",
      }).match(/S-1-\d+(?:-\d+)+/)?.[0];
      const saved = join(home, "acl.txt");
      execFileSync(systemExe("icacls.exe"), [settingsOf(repoA), "/save", saved]);
      const raw = readFileSync(saved);
      const sddl = raw.includes(0) ? raw.toString("utf16le") : raw.toString("utf-8");
      const dacl = sddl.match(/D:([A-Z]*)((?:\([^)]*\))+)/);
      const aces = [...(dacl?.[2] ?? "").matchAll(/\(([^)]*)\)/g)].map((m) => m[1].split(";"));
      // SDDL writes the built-in Administrator account, which hosted CI runs as, as `LA`.
      const isUser = (who: string) => who === sid || (who === "LA" && !!sid?.endsWith("-500"));
      expect(dacl?.[1], sddl).toContain("P");
      expect(
        aces.filter((ace) => ace[1].includes("ID")),
        sddl,
      ).toEqual([]);
      expect(
        aces.filter((ace) => !isUser(ace[5]) && ace[5] !== "SY" && ace[5] !== "BA"),
        sddl,
      ).toEqual([]);
      expect(
        aces.some((ace) => isUser(ace[5]) && ace[2] === "FA"),
        sddl,
      ).toBe(true);
    } else {
      expect(statSync(settingsOf(repoA)).mode & 0o077).toBe(0);
    }
  });

  it("keeps a token-bearing project config out of git", () => {
    execFileSync("git", ["init", "-q"], { cwd: repoA, stdio: "ignore" });
    run(home, "config", "set", "base-url", "https://example.invalid");
    run(home, "config", "set", "token", "pheebs_test_token");

    const result = run(repoA, "init");

    expect(result.stderr).toContain(".git/info/exclude");
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoA,
      encoding: "utf-8",
    });
    expect(status).not.toContain(".claude");
  });
});

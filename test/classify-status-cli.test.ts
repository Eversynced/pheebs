import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cliPath, withPath } from "./hook-runner.js";

// Answers `npm view` with FAKE_LATEST and accepts `npm install`, so `update` never reaches the
// registry or the machine's global packages. POSIX only, like the other script stand-ins.
const FAKE_NPM = `#!/bin/sh
[ "$1" = view ] && echo "$FAKE_LATEST"
exit 0
`;

const FAKE_CLAUDE = `#!/bin/sh
cat > /dev/null
echo '{"type":"result","structured_output":{"label":"repair"}}'
`;

const LOCAL = { classify: false, classifyLocally: true };

describe.skipIf(process.platform === "win32")("classify state outside the hook", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pheebs-status-"));
    mkdirSync(join(home, "bin"));
    mkdirSync(join(home, ".pheebs"));
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, "bin", "npm"), FAKE_NPM);
    chmodSync(join(home, "bin", "npm"), 0o755);
    writeFileSync(join(home, "bin", "claude"), FAKE_CLAUDE);
    chmodSync(join(home, "bin", "claude"), 0o755);
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function childEnv(extraEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return withPath(
      { ...process.env, HOME: home, USERPROFILE: home, FAKE_LATEST: "0.0.1", ...extraEnv },
      `${join(home, "bin")}${delimiter}${process.env.PATH}`,
    );
  }

  function run(command: string, config: object, extraEnv: NodeJS.ProcessEnv = {}): string {
    writeFileSync(join(home, ".pheebs", "config.json"), JSON.stringify(config));
    const { stdout } = spawnSync(process.execPath, [cliPath, ...command.split(" ")], {
      cwd: home,
      encoding: "utf-8",
      env: childEnv(extraEnv),
    });
    // The prompt library wraps long lines behind a gutter.
    return stdout.replace(/[\s│]+/g, " ");
  }

  /** The label a prompt gets from a hook, which never has the shell's OAuth token. */
  function promptIntent(): string {
    const logs = mkdtempSync(join(home, "logs-"));
    spawnSync(process.execPath, [cliPath, "hook", "prompt_submitted"], {
      cwd: home,
      input: JSON.stringify({ session_id: "s1", prompt: "fix it" }),
      env: childEnv({ PHEEBS_LOG_PATH: logs, CLAUDECODE: "1" }),
    });
    const [file] = readdirSync(logs);
    return JSON.parse(readFileSync(join(logs, file), "utf-8")).prompt_intent;
  }

  const OAUTH = { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-secret" };

  it.each([
    "doctor",
    "init",
    "update",
    "config set auto-update off",
  ])("`%s` records a shell token for good, so the hook keeps holding back", (command) => {
    expect(run(command, {}, OAUTH)).not.toContain("secret");
    expect(promptIntent()).toBe("unclassified");

    run(command, {});
    expect(promptIntent()).toBe("unclassified");
  });

  it.each([
    "doctor",
    "update",
  ])("`%s` says classification is off for a token seen earlier, and names the way back", (command) => {
    run("doctor", {}, OAUTH);
    const out = run(command, {});
    expect(out).toContain("classification is off because CLAUDE_CODE_OAUTH_TOKEN was seen");
    expect(out).toContain("pheebs config set classify local");

    run("config set classify local", {});
    expect(promptIntent()).toBe("repair");
  });

  it("records the token on an update that fails", () => {
    run("update", {}, { ...OAUTH, FAKE_LATEST: "not a version" });
    expect(promptIntent()).toBe("unclassified");
  });

  it("says so when the hook could not be told about the token", () => {
    mkdirSync(join(home, ".pheebs", "alternate-auth.json", "in-the-way"), { recursive: true });
    const out = run("doctor", {}, OAUTH);
    expect(out).toContain("could not record CLAUDE_CODE_OAUTH_TOKEN");
  });

  it.each([
    "doctor",
    "init",
  ])("records the token on `%s` while classification is off", (command) => {
    run(command, { classify: false }, OAUTH);
    writeFileSync(join(home, ".pheebs", "config.json"), "{}");
    expect(promptIntent()).toBe("unclassified");
  });

  it("classifies with a recorded token once local is chosen", () => {
    expect(run("config set classify local", {}, OAUTH)).toContain(
      "CLAUDE_CODE_OAUTH_TOKEN was seen, but local classification ignores it",
    );
    expect(promptIntent()).toBe("repair");
  });

  it.each([
    "config set classify local",
    "doctor",
    "update",
  ])("`%s` does not call a token that left the shell set", (command) => {
    run("doctor", {}, OAUTH);
    const out = run(command, LOCAL);
    expect(out).toContain("CLAUDE_CODE_OAUTH_TOKEN was seen");
    expect(out).not.toContain("is set");
  });

  it.each(["doctor", "update"])("`%s` shows a held back default as held back", (command) => {
    run("doctor", {}, OAUTH);
    expect(run(command, {})).toContain("Prompt classification: local (default, held back)");
  });

  const KEY = { ANTHROPIC_API_KEY: "sk-key-secret" };
  const SKIPPED = "so prompts record unclassified";
  const IGNORED = "local classification ignores it";

  const HELD = "local (default, held back)";

  describe.each(["doctor", "update"])("%s", (command) => {
    it.each([
      ["local (default)", {}],
      ["local (default)", { classify: true }],
      ["local (set by you)", LOCAL],
      ["off", { classify: false }],
    ])("shows %s for %o", (state, config) => {
      const out = run(command, config);
      expect(out).toContain(`Prompt classification: ${state}`);
      expect(out).not.toContain("ANTHROPIC_API_KEY");
    });

    it("says default classification is held back by a session key", () => {
      const out = run(command, {}, KEY);
      expect(out).toContain(`Prompt classification: ${HELD}`);
      expect(out).toContain("ANTHROPIC_API_KEY is set");
      expect(out).toContain(SKIPPED);
      expect(out).not.toContain("secret");
    });

    it("says a chosen local classification ignores the key", () => {
      const out = run(command, LOCAL, KEY);
      expect(out).toContain(IGNORED);
      expect(out).not.toContain(SKIPPED);
    });

    it("says nothing about a key when classification is off", () => {
      expect(run(command, { classify: false }, KEY)).not.toContain("ANTHROPIC_API_KEY");
    });
  });

  it("shows the state once after installing a newer version", () => {
    const out = run("update", {}, { ...KEY, FAKE_LATEST: "999.0.0" });
    expect(out).toContain("updated to v999.0.0");
    expect(out.split("Prompt classification:")).toHaveLength(2);
    expect(out.split("ANTHROPIC_API_KEY is set")).toHaveLength(2);
  });

  it("warns at install instead of saying prompts are classified", () => {
    const out = run("init", {}, KEY);
    expect(out).toContain(SKIPPED);
    expect(out).not.toContain("is classified by your own");
  });
});

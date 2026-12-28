import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function run(command: string, config: object, extraEnv: NodeJS.ProcessEnv = {}): string {
    writeFileSync(join(home, ".pheebs", "config.json"), JSON.stringify(config));
    const env = withPath(
      { ...process.env, HOME: home, USERPROFILE: home, FAKE_LATEST: "0.0.1", ...extraEnv },
      `${join(home, "bin")}${delimiter}${process.env.PATH}`,
    );
    const { stdout } = spawnSync(process.execPath, [cliPath, command], {
      cwd: home,
      encoding: "utf-8",
      env,
    });
    // The prompt library wraps long lines behind a gutter.
    return stdout.replace(/[\s│]+/g, " ");
  }

  const KEY = { ANTHROPIC_API_KEY: "sk-key-secret" };
  const SKIPPED = "so prompts record unclassified";
  const IGNORED = "local classification ignores it";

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

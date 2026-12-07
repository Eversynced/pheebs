import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeConfigDir, resolveSettingsPath, userSettingsPaths } from "../src/commands/path.js";
import { buildHooksConfig } from "../src/hooks/definitions.js";

describe("resolveSettingsPath", () => {
  it("resolves the user-level path under the home directory", () => {
    expect(resolveSettingsPath(false)).toEqual({
      path: join(homedir(), ".claude", "settings.json"),
      level: "user-level",
    });
  });

  it("resolves the project-level path under the cwd", () => {
    expect(resolveSettingsPath(true)).toEqual({
      path: join(process.cwd(), ".claude", "settings.local.json"),
      level: "project-level",
    });
  });
});

describe("claudeConfigDir", () => {
  const home = join(tmpdir(), "h");

  it("defaults to ~/.claude", () => {
    expect(claudeConfigDir({}, home)).toBe(join(home, ".claude"));
  });

  it("uses CLAUDE_CONFIG_DIR when set", () => {
    const dir = join(tmpdir(), "other");
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: dir }, home)).toBe(dir);
  });

  it("treats an empty value as unset, as Claude Code does", () => {
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "" }, home)).toBe(join(home, ".claude"));
  });

  it("resolves a relative value against the working directory", () => {
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "rel" }, home)).toBe(join(process.cwd(), "rel"));
  });
});

describe("resolveSettingsPath with CLAUDE_CONFIG_DIR", () => {
  let home = "";

  afterEach(() => {
    vi.unstubAllEnvs();
    if (home) rmSync(home, { recursive: true, force: true });
    home = "";
  });

  it("puts the user-level file there and leaves the project level alone", () => {
    const dir = join(tmpdir(), "other");
    vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
    expect(resolveSettingsPath(false).path).toBe(join(dir, "settings.json"));
    expect(resolveSettingsPath(true).path).toBe(
      join(process.cwd(), ".claude", "settings.local.json"),
    );
  });

  it("lists ~/.claude after the active file only when it holds a pheebs hook", () => {
    home = mkdtempSync(join(tmpdir(), "pheebs-path-"));
    const active = join(tmpdir(), "other", "settings.json");
    const fallback = join(home, ".claude", "settings.json");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CLAUDE_CONFIG_DIR", dirname(active));
    mkdirSync(dirname(fallback), { recursive: true });
    writeFileSync(
      fallback,
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: "foreign" }] }] } }),
    );
    expect(userSettingsPaths()).toEqual([active]);

    writeFileSync(fallback, JSON.stringify({ hooks: buildHooksConfig() }));
    expect(userSettingsPaths()).toEqual([active, fallback]);
  });

  it("lists one file when the variable is unset", () => {
    expect(userSettingsPaths()).toEqual([join(homedir(), ".claude", "settings.json")]);
  });
});

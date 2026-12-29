import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alternateAuthSources } from "../src/classify-local.js";
import { rememberShellAuth } from "../src/shell-auth.js";

const TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";

let home: string;
let marker: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pheebs-shell-auth-"));
  marker = join(home, ".pheebs", "alternate-auth.json");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, ".claude"));
  vi.stubEnv("CLAUDE_PROJECT_DIR", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("the record of a token exported in the shell", () => {
  it("keeps the kind, never the value, and holds after the variable is gone", () => {
    vi.stubEnv(TOKEN, "sk-ant-oat-secret");
    rememberShellAuth();
    expect(JSON.parse(readFileSync(marker, "utf-8"))).toEqual({ kinds: [TOKEN] });
    if (process.platform !== "win32") expect(statSync(marker).mode & 0o777).toBe(0o600);

    vi.stubEnv(TOKEN, "");
    expect(alternateAuthSources()).toEqual([TOKEN]);
  });

  it("is cleared by a shell that no longer has the token", () => {
    vi.stubEnv(TOKEN, "sk-ant-oat-secret");
    rememberShellAuth();
    vi.stubEnv(TOKEN, "");
    rememberShellAuth();
    expect(existsSync(marker)).toBe(false);
    expect(alternateAuthSources()).toEqual([]);
  });

  // The background update runs from a hook, which never sees the token.
  it("survives a run inside Claude Code, which strips the token", () => {
    vi.stubEnv(TOKEN, "sk-ant-oat-secret");
    rememberShellAuth();
    vi.stubEnv(TOKEN, "");
    vi.stubEnv("CLAUDECODE", "1");
    rememberShellAuth();
    expect(alternateAuthSources()).toEqual([TOKEN]);
  });

  it("holds back when the record is there but unreadable", () => {
    vi.stubEnv(TOKEN, "sk-ant-oat-secret");
    rememberShellAuth();
    vi.stubEnv(TOKEN, "");
    writeFileSync(marker, "{ half");
    expect(alternateAuthSources()).toEqual([TOKEN]);
  });

  it("does not throw when it cannot be written", () => {
    writeFileSync(join(home, ".pheebs"), "not a folder");
    vi.stubEnv(TOKEN, "sk-ant-oat-secret");
    expect(() => rememberShellAuth()).not.toThrow();
  });

  it("is found in the settings env, which the hook can read", () => {
    expect(alternateAuthSources()).toEqual([]);
    vi.stubEnv("CLAUDE_CONFIG_DIR", home);
    writeFileSync(join(home, "settings.json"), JSON.stringify({ env: { [TOKEN]: "x" } }));
    expect(alternateAuthSources()).toEqual([TOKEN]);
  });
});

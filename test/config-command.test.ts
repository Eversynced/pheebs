import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readFileSyncMock = vi.fn();
const writeFileSyncMock = vi.fn();

vi.mock("node:fs", () => ({
  readFileSync: (...a: unknown[]) => readFileSyncMock(...a),
  writeFileSync: (...a: unknown[]) => writeFileSyncMock(...a),
  existsSync: () => true,
  mkdirSync: vi.fn(),
  chmodSync: vi.fn(),
  unlinkSync: vi.fn(),
}));

const setTokenMock = vi.fn();
const clearStoredTokenMock = vi.fn();
const readStoredTokenMock = vi.fn();
const revalidateMock = vi.fn();
const optOutStatusMock = vi.fn();
vi.mock("../src/token.js", () => ({
  optOutStatus: () => optOutStatusMock(),
  revalidateStoredTokenIfStale: (...a: unknown[]) => revalidateMock(...a),
  setToken: (...a: unknown[]) => setTokenMock(...a),
  clearStoredToken: (...a: unknown[]) => clearStoredTokenMock(...a),
  readStoredToken: (...a: unknown[]) => readStoredTokenMock(...a),
  tokenLast4: (t: string) => t.slice(-4),
}));

const stripMock = vi.fn();
vi.mock("../src/otel-cleanup.js", () => ({
  stripOtelConfigs: () => stripMock(),
}));

const canRunClaudeMock = vi.fn();
const alternateAuthSourcesMock = vi.fn();
vi.mock("../src/classify-local.js", () => ({
  canRunClaude: () => canRunClaudeMock(),
  alternateAuthSources: () => alternateAuthSourcesMock(),
}));

vi.mock("../src/shell-auth.js", () => ({
  rememberShellAuth: () => [],
  rememberedShellAuth: () => [],
}));

const removeOutboxMock = vi.fn(() => true);
vi.mock("../src/outbox.js", () => ({ removeOutbox: () => removeOutboxMock() }));

const { runConfig } = await import("../src/commands/config.js");

let config: object;
let logs: string[];

// `config set base-url` also strips old OTel config from the agents, so more than one file is
// written; pick the pheebs config rather than whichever write happened to land last.
function written(): Record<string, unknown> {
  const call = [...writeFileSyncMock.mock.calls]
    .reverse()
    .find((c) => String(c[0]).endsWith("config.json"));
  if (!call) throw new Error("no config.json write");
  return JSON.parse(call[1] as string);
}

beforeEach(() => {
  config = { baseUrl: "https://cfg.test" };
  logs = [];
  readFileSyncMock.mockReset();
  readFileSyncMock.mockImplementation(() => JSON.stringify(config));
  writeFileSyncMock.mockReset();
  setTokenMock.mockReset();
  clearStoredTokenMock.mockReset();
  readStoredTokenMock.mockReset();
  readStoredTokenMock.mockReturnValue(undefined);
  revalidateMock.mockReset();
  revalidateMock.mockResolvedValue(false);
  optOutStatusMock.mockReset();
  optOutStatusMock.mockReturnValue("clear");
  canRunClaudeMock.mockReset();
  canRunClaudeMock.mockResolvedValue(true);
  alternateAuthSourcesMock.mockReset();
  alternateAuthSourcesMock.mockReturnValue([]);
  removeOutboxMock.mockClear();
  vi.spyOn(console, "log").mockImplementation((m?: unknown) => {
    logs.push(String(m));
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit:${code}`);
  }) as (code?: number) => never);
});

afterEach(() => vi.restoreAllMocks());

describe("config set", () => {
  it("sets a boolean toggle", async () => {
    await runConfig(["set", "classify", "off"]);
    expect(written()).toMatchObject({ baseUrl: "https://cfg.test", classify: false });
  });

  it.each(["local", "on", "true"])("stores local for `set classify %s`", async (value) => {
    await runConfig(["set", "classify", value]);
    // `classify: false` is what an older client reads, so it sends nothing.
    expect(written()).toMatchObject({
      baseUrl: "https://cfg.test",
      classify: false,
      classifyLocally: true,
    });
    expect(logs).toContain("pheebs: classify set to local");
  });

  it("leaves local mode when classify is set off", async () => {
    config = { classify: false, classifyLocally: true };
    await runConfig(["set", "classify", "off"]);
    expect(written()).toEqual({ classify: false });
  });

  it("rejects an unknown classify value", async () => {
    await expect(runConfig(["set", "classify", "remote"])).rejects.toThrow("exit:1");
    expect(writeFileSyncMock).not.toHaveBeenCalled();
  });

  it("forces a narrowing revalidation, never setToken, when switching to local", async () => {
    optOutStatusMock.mockReturnValue("opted_out");
    await runConfig(["set", "classify", "local"]);
    expect(revalidateMock).toHaveBeenCalledWith({ force: true });
    expect(setTokenMock).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain("opted out");
  });

  it("warns when switching to local cannot confirm the opt-out", async () => {
    optOutStatusMock.mockReturnValue("unknown");
    await runConfig(["set", "classify", "local"]);
    expect(logs.join("\n")).toContain("could not confirm");
  });

  it("does not promise a later check when there is no backend to ask", async () => {
    optOutStatusMock.mockReturnValue("unchecked");
    await runConfig(["set", "classify", "local"]);
    expect(logs.join("\n")).toContain("no backend is configured");
  });

  it("warns when switching to local cannot start claude", async () => {
    canRunClaudeMock.mockResolvedValue(false);
    await runConfig(["set", "classify", "local"]);
    expect(logs.join("\n")).toContain("could not run `claude`");
  });

  it("warns that a key or helper the session may use is not the account local mode runs on", async () => {
    alternateAuthSourcesMock.mockReturnValue(["ANTHROPIC_API_KEY", "apiKeyHelper"]);
    await runConfig(["set", "classify", "local"]);
    expect(logs.join("\n")).toContain("ANTHROPIC_API_KEY and apiKeyHelper");
    expect(logs.join("\n")).toContain(
      "the end of the agent's previous message go through your own `claude -p` to whatever model provider or gateway",
    );
    expect(logs.join("\n")).toContain("(on Anthropic, the account stored by `claude /login`)");
  });

  it("lists three credentials as a sentence", async () => {
    alternateAuthSourcesMock.mockReturnValue([
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "apiKeyHelper",
    ]);
    await runConfig(["set", "classify", "local"]);
    expect(logs.join("\n")).toContain(
      "ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN and apiKeyHelper are set",
    );
  });

  it("does not warn about other credentials when there are none", async () => {
    await runConfig(["set", "classify", "local"]);
    expect(logs.join("\n")).not.toContain("model provider");
  });

  it("says so when switching to local finds the token revoked, and pulls it from OTel", async () => {
    revalidateMock.mockResolvedValue(true);
    stripMock.mockReset();
    await runConfig(["set", "classify", "local"]);
    expect(logs.join("\n")).toContain("revoked");
    expect(stripMock).toHaveBeenCalledOnce();
  });

  it("rejects local for a toggle that has no local mode", async () => {
    await expect(runConfig(["set", "auto-update", "local"])).rejects.toThrow("exit:1");
    expect(writeFileSyncMock).not.toHaveBeenCalled();
  });

  it("rejects a non on/off value for a toggle", async () => {
    await expect(runConfig(["set", "auto-update", "maybe"])).rejects.toThrow("exit:1");
    expect(writeFileSyncMock).not.toHaveBeenCalled();
  });

  it("sets and trims a valid base-url", async () => {
    await runConfig(["set", "base-url", "https://api.test/"]);
    expect(written()).toMatchObject({ baseUrl: "https://api.test" });
  });

  it("rejects a malformed base-url", async () => {
    await expect(runConfig(["set", "base-url", "nope"])).rejects.toThrow("exit:1");
    expect(writeFileSyncMock).not.toHaveBeenCalled();
  });

  it("delegates token to setToken (validated)", async () => {
    setTokenMock.mockResolvedValue({ status: "set", message: "Token set for octocat (…c1d4)." });
    await runConfig(["set", "token", "pheebs_abc123"]);
    expect(setTokenMock).toHaveBeenCalledWith("pheebs_abc123");
    expect(writeFileSyncMock).not.toHaveBeenCalled(); // token lives in its own file
  });

  it("rejects a token without the pheebs_ prefix", async () => {
    await expect(runConfig(["set", "token", "nope"])).rejects.toThrow("exit:1");
    expect(setTokenMock).not.toHaveBeenCalled();
  });
});

describe("config unset", () => {
  it("removes a config key", async () => {
    config = { baseUrl: "https://cfg.test", classify: false };
    await runConfig(["unset", "classify"]);
    expect(written()).not.toHaveProperty("classify");
    expect(written()).toMatchObject({ baseUrl: "https://cfg.test" });
  });

  it("leaves local mode on unset classify", async () => {
    config = { classify: false, classifyLocally: true };
    await runConfig(["unset", "classify"]);
    expect(written()).toEqual({});
  });

  it("clears the token", async () => {
    clearStoredTokenMock.mockReturnValue(true);
    await runConfig(["unset", "token"]);
    expect(clearStoredTokenMock).toHaveBeenCalledOnce();
    expect(removeOutboxMock).toHaveBeenCalledOnce();
  });

  it("says so when the send queue could not be removed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    removeOutboxMock.mockReturnValueOnce(false);
    await runConfig(["unset", "token"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("send queue"));
  });
});

describe("config get / list", () => {
  it.each([
    ["nothing stored", {}],
    ["the old remote `on`", { classify: true }],
  ])("shows classify as local with %s", async (_name, stored) => {
    config = stored;
    await runConfig(["list"]);
    await runConfig(["get", "classify"]);
    expect(logs.join("\n")).toMatch(/classify\s+local/);
    expect(logs).toContain("local");
  });

  it("prints the resolved base-url", async () => {
    await runConfig(["get", "base-url"]);
    expect(logs).toContain("https://cfg.test");
  });

  it("lists all settings and the token identity", async () => {
    readStoredTokenMock.mockReturnValue({ token: "pheebs_c1d4", developer: "octocat" });
    await runConfig(["list"]);
    const out = logs.join("\n");
    expect(out).toContain("base-url");
    expect(out).toContain("auto-update");
    expect(out).toContain("classify");
    expect(out).toContain("octocat");
  });

  it("exits non-zero on an unknown subcommand", async () => {
    await expect(runConfig(["bogus"])).rejects.toThrow("exit:1");
  });
});

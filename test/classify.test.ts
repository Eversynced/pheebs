import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readFileSyncMock = vi.fn();
const existsSyncMock = vi.fn();

vi.mock("node:fs", () => ({
  readFileSync: (...a: unknown[]) => readFileSyncMock(...a),
  existsSync: (...a: unknown[]) => existsSyncMock(...a),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  chmodSync: vi.fn(),
  unlinkSync: vi.fn(),
}));

const classifyLocallyMock = vi.fn();
const alternateAuthSourcesMock = vi.fn();
vi.mock("../src/classify-local.js", () => ({
  classifyLocally: (...a: unknown[]) => classifyLocallyMock(...a),
  alternateAuthSources: () => alternateAuthSourcesMock(),
}));

const { classifyPrompt } = await import("../src/classify.js");

let storedToken: object | null = null;
let cfg: object = {};

function withStored(value: object | null): void {
  storedToken = value;
}

beforeEach(() => {
  readFileSyncMock.mockReset();
  existsSyncMock.mockReset();
  storedToken = null;
  cfg = {};
  readFileSyncMock.mockImplementation((p: unknown) => {
    const path = String(p);
    if (path.endsWith("config.json")) return JSON.stringify(cfg);
    if (path.endsWith(".token") && storedToken !== null) return JSON.stringify(storedToken);
    throw new Error("ENOENT");
  });
  vi.stubGlobal("fetch", vi.fn());
  alternateAuthSourcesMock.mockReset();
  alternateAuthSourcesMock.mockReturnValue([]);
  classifyLocallyMock.mockReset();
  classifyLocallyMock.mockResolvedValue({
    label: "repair",
    requests_verification: false,
    task_scope: "bounded",
    classifier_version: "claude-code:claude-haiku-5-5@cb4",
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("classifyPrompt: off / no-op", () => {
  it("returns undefined and runs nothing when classify is off in config", async () => {
    cfg = { classify: false };
    expect(await classifyPrompt("build me a thing", "claude_code")).toBeUndefined();
    expect(classifyLocallyMock).not.toHaveBeenCalled();
  });

  it("returns undefined for an empty prompt", async () => {
    expect(await classifyPrompt("", "claude_code")).toBeUndefined();
    expect(classifyLocallyMock).not.toHaveBeenCalled();
  });
});

describe("classifyPrompt: local", () => {
  it.each([
    ["no stored setting", {}],
    ["the old remote `on`", { classify: true }],
    ["an explicit local", { classify: false, classifyLocally: true }],
  ])("classifies on-machine under %s", async (_name, stored) => {
    cfg = stored;
    expect(await classifyPrompt("the build is broken", "claude_code")).toMatchObject({
      prompt_intent: "repair",
    });
    expect(classifyLocallyMock).toHaveBeenCalled();
  });

  it("classifies on-machine without a backend or a token", async () => {
    withStored(null);
    expect(await classifyPrompt("the build is broken", "claude_code")).toEqual({
      prompt_intent: "repair",
      requests_verification: false,
      task_scope: "bounded",
      classifier_version: "claude-code:claude-haiku-5-5@cb4",
    });
    expect(classifyLocallyMock).toHaveBeenCalledWith("the build is broken", undefined);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["no stored setting", {}],
    ["the old remote `on`", { classify: true }],
    ["an older client's `on` after local", { classify: true, classifyLocally: true }],
  ])("runs nothing under %s when a session credential is ignored", async (_name, stored) => {
    cfg = stored;
    alternateAuthSourcesMock.mockReturnValue(["ANTHROPIC_API_KEY"]);
    expect(await classifyPrompt("the build is broken", "claude_code")).toEqual({
      prompt_intent: "unclassified",
    });
    expect(classifyLocallyMock).not.toHaveBeenCalled();
  });

  it("classifies despite an ignored credential when local was chosen", async () => {
    cfg = { classify: false, classifyLocally: true };
    alternateAuthSourcesMock.mockReturnValue(["apiKeyHelper"]);
    expect(await classifyPrompt("the build is broken", "claude_code")).toMatchObject({
      prompt_intent: "repair",
    });
  });

  it("makes no request for classification with a backend and a token configured", async () => {
    cfg = { baseUrl: "https://api.test" };
    withStored({ token: "pheebs_x", opt_out: false });
    await classifyPrompt("the build is broken", "claude_code");
    expect(classifyLocallyMock).toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("classifies with a token whose opt-out no backend can state", async () => {
    withStored({ token: "pheebs_x" });
    await classifyPrompt("the build is broken", "claude_code");
    expect(classifyLocallyMock).toHaveBeenCalled();
  });

  it("does not classify when the token file is there but unreadable, as mid-write", async () => {
    existsSyncMock.mockReturnValue(true);
    expect(await classifyPrompt("the build is broken", "claude_code")).toEqual({
      prompt_intent: "unclassified",
    });
    expect(classifyLocallyMock).not.toHaveBeenCalled();
  });

  it.each([
    "cursor",
    "codex",
  ] as const)("returns unclassified on %s without classifying", async (tool) => {
    expect(await classifyPrompt("the build is broken", tool)).toEqual({
      prompt_intent: "unclassified",
    });
    expect(classifyLocallyMock).not.toHaveBeenCalled();
  });

  it("waits for a backend's answer before classifying a token whose opt-out is unknown", async () => {
    cfg = { baseUrl: "https://api.test" };
    withStored({ token: "pheebs_x" });
    expect(await classifyPrompt("the build is broken", "claude_code")).toEqual({
      prompt_intent: "unclassified",
    });
    expect(classifyLocallyMock).not.toHaveBeenCalled();

    withStored({ token: "pheebs_x", opt_out: false });
    await classifyPrompt("the build is broken", "claude_code");
    expect(classifyLocallyMock).toHaveBeenCalled();
  });

  it("returns unclassified for an opted-out developer without classifying", async () => {
    withStored({ token: "pheebs_x", opt_out: true });
    expect(await classifyPrompt("the build is broken", "claude_code")).toEqual({
      prompt_intent: "unclassified",
    });
    expect(classifyLocallyMock).not.toHaveBeenCalled();
  });

  it("returns unclassified when the local run fails", async () => {
    classifyLocallyMock.mockResolvedValue(undefined);
    expect(await classifyPrompt("the build is broken", "claude_code")).toEqual({
      prompt_intent: "unclassified",
    });
  });
});

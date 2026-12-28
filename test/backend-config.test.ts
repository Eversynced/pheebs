import { beforeEach, describe, expect, it, vi } from "vitest";

const existsSyncMock = vi.fn();
const readFileSyncMock = vi.fn();
const writeFileSyncMock = vi.fn();
const mkdirSyncMock = vi.fn();
const chmodSyncMock = vi.fn();

vi.mock("node:fs", () => ({
  existsSync: (...a: unknown[]) => existsSyncMock(...a),
  readFileSync: (...a: unknown[]) => readFileSyncMock(...a),
  writeFileSync: (...a: unknown[]) => writeFileSyncMock(...a),
  mkdirSync: (...a: unknown[]) => mkdirSyncMock(...a),
  chmodSync: (...a: unknown[]) => chmodSyncMock(...a),
}));

const {
  DEFAULT_BASE_URL,
  autoUpdateEnabled,
  baseUrl,
  classifyMode,
  ensureConfig,
  ingestUrl,
  validateUrl,
  classifyModeFields,
} = await import("../src/backend-config.js");

function withConfig(config: object | null): void {
  if (config === null) {
    readFileSyncMock.mockImplementation(() => {
      throw new Error("ENOENT");
    });
  } else {
    readFileSyncMock.mockReturnValue(JSON.stringify(config));
  }
}

beforeEach(() => {
  for (const m of [
    existsSyncMock,
    readFileSyncMock,
    writeFileSyncMock,
    mkdirSyncMock,
    chmodSyncMock,
  ]) {
    m.mockReset();
  }
  existsSyncMock.mockReturnValue(true);
  withConfig(null);
});

describe("baseUrl", () => {
  it("resolves to no backend when nothing is configured", () => {
    expect(baseUrl()).toBe(DEFAULT_BASE_URL);
    expect(baseUrl()).toBe("");
  });

  it("uses the stored config base URL", () => {
    withConfig({ baseUrl: "https://example.test" });
    expect(baseUrl()).toBe("https://example.test");
  });

  it("trims trailing slashes", () => {
    withConfig({ baseUrl: "https://cfg.test/" });
    expect(baseUrl()).toBe("https://cfg.test");
  });

  it("ignores a malformed configured URL and falls back to no backend", () => {
    withConfig({ baseUrl: "  not a url  " });
    expect(baseUrl()).toBe(DEFAULT_BASE_URL);
  });

  it("never writes when resolving (hot path)", () => {
    baseUrl();
    expect(writeFileSyncMock).not.toHaveBeenCalled();
  });
});

describe("autoUpdateEnabled / classifyMode", () => {
  it("auto-update is off unless explicitly enabled", () => {
    expect(autoUpdateEnabled()).toBe(false);
    withConfig({ autoUpdate: true });
    expect(autoUpdateEnabled()).toBe(true);
  });

  it("classify is local unless switched off, whatever an older client stored", () => {
    existsSyncMock.mockReturnValue(false);
    expect(classifyMode()).toBe("local");
    withConfig({ classify: true });
    expect(classifyMode()).toBe("local");
    withConfig({ classify: false, classifyLocally: true });
    expect(classifyMode()).toBe("local");
    withConfig({ classify: true, classifyLocally: true });
    expect(classifyMode()).toBe("local");
    withConfig({ classify: false });
    expect(classifyMode()).toBe("off");
  });

  // A hook can read the file while `config set classify off` is writing it.
  it("classify is off when the config file is there but unreadable", () => {
    withConfig(null);
    expect(classifyMode()).toBe("off");
  });

  // An older client reads anything but `classify: false` as send-to-backend.
  it("stores local so that an older client sends nothing", () => {
    expect(classifyModeFields("local")).toEqual({ classify: false, classifyLocally: true });
    expect(classifyModeFields("off")).toEqual({ classify: false, classifyLocally: undefined });
  });
});

describe("route builders", () => {
  it("append their signal paths to the base", () => {
    withConfig({ baseUrl: "https://api.test" });
    expect(ingestUrl()).toBe("https://api.test/ingest");
    expect(validateUrl()).toBe("https://api.test/validate-token");
  });
});

describe("ensureConfig", () => {
  it("materializes an empty config when the file is absent", () => {
    withConfig(null);
    ensureConfig();
    expect(writeFileSyncMock).toHaveBeenCalledOnce();
    expect(JSON.parse(writeFileSyncMock.mock.calls[0][1] as string)).toEqual({});
  });

  it("is a no-op when a config already exists", () => {
    withConfig({ baseUrl: "https://existing.test" });
    ensureConfig();
    expect(writeFileSyncMock).not.toHaveBeenCalled();
  });
});

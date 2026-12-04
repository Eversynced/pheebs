import { afterEach, describe, expect, it, vi } from "vitest";
import { stripOtelConfigs } from "../src/otel-cleanup.js";

afterEach(() => vi.restoreAllMocks());

describe("stripOtelConfigs", () => {
  it("does not throw when the working directory is gone", () => {
    // `config set` calls it unguarded, and a hook must never throw into the session.
    vi.spyOn(process, "cwd").mockImplementation(() => {
      throw new Error("ENOENT: uv_cwd");
    });

    expect(() => stripOtelConfigs()).not.toThrow();
  });
});

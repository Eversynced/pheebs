import { describe, expect, it } from "vitest";
import { hasClaudeOtel, stripClaudeOtelEnv } from "../src/otel.js";

const OLD_ENV = {
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
  OTEL_TRACES_EXPORTER: "otlp",
  OTEL_EXPORTER_OTLP_ENDPOINT: "https://old.test/otel",
  OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer pheebs_secret",
  OTEL_RESOURCE_ATTRIBUTES: "service.instance.id=tok-1",
};

describe("stripClaudeOtelEnv", () => {
  it("removes every key an older version wrote and drops an env left empty", () => {
    const settings: Record<string, unknown> = { env: { ...OLD_ENV } };

    expect(stripClaudeOtelEnv(settings)).toBe(true);
    expect(settings.env).toBeUndefined();
  });

  it("keeps env the developer set themselves", () => {
    const settings: Record<string, unknown> = { env: { ...OLD_ENV, MY_VAR: "keep" } };

    stripClaudeOtelEnv(settings);

    expect(settings.env).toEqual({ MY_VAR: "keep" });
  });

  it("leaves a developer's own OTel setup alone", () => {
    const own = {
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example/v1",
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer their-key",
    };
    const settings: Record<string, unknown> = { env: { ...own } };

    expect(stripClaudeOtelEnv(settings)).toBe(false);
    expect(settings.env).toEqual(own);
  });

  it("does not throw on a null or non-object env", () => {
    expect(stripClaudeOtelEnv({ env: null })).toBe(false);
    expect(stripClaudeOtelEnv({ env: "x" })).toBe(false);
  });

  it("reports false and leaves the settings alone when there is nothing to strip", () => {
    const settings: Record<string, unknown> = { env: { MY_VAR: "keep" }, hooks: {} };

    expect(stripClaudeOtelEnv(settings)).toBe(false);
    expect(settings).toEqual({ env: { MY_VAR: "keep" }, hooks: {} });
    expect(stripClaudeOtelEnv({})).toBe(false);
  });
});

describe("hasClaudeOtel", () => {
  it("is true only when a key pheebs wrote is present", () => {
    expect(hasClaudeOtel({ env: { ...OLD_ENV } })).toBe(true);
    expect(hasClaudeOtel({ env: { MY_VAR: "1" } })).toBe(false);
    expect(hasClaudeOtel({ env: { CLAUDE_CODE_ENABLE_TELEMETRY: "1" } })).toBe(false);
    // A user's own collector at a path that happens to end in /otel.
    expect(hasClaudeOtel({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://c.example/otel" } })).toBe(
      false,
    );
    expect(hasClaudeOtel({})).toBe(false);
  });
});

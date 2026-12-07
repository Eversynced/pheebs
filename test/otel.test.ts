import { describe, expect, it } from "vitest";
import { stripClaudeOtelEnv } from "../src/otel.js";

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

  it("reports false and leaves the settings alone when nothing proves the env was ours", () => {
    const settings: Record<string, unknown> = {
      env: {
        MY_VAR: "keep",
        CLAUDE_CODE_ENABLE_TELEMETRY: "1",
        // A user's own collector at a path that happens to end in /otel.
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://c.example/otel",
      },
      hooks: {},
    };
    const before = structuredClone(settings);

    expect(stripClaudeOtelEnv(settings)).toBe(false);
    expect(settings).toEqual(before);
    expect(stripClaudeOtelEnv({})).toBe(false);
  });
});

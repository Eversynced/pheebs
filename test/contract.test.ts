import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { EVENTS } from "../src/hooks/types.js";

const spec = readFileSync(join(import.meta.dirname, "..", "openapi.yaml"), "utf-8");

function envelopeEventEnum(): string[] {
  return parse(spec).components.schemas.EventEnvelope.properties.event.enum;
}

describe("openapi.yaml", () => {
  // Events only Cursor and Codex produced. The client no longer sends them, but a backend may still
  // hold or receive them, so the schema keeps them marked deprecated.
  const DEPRECATED_EVENTS = ["tool_invoked", "compaction_completed", "permission_requested"];

  it("parses as YAML", () => {
    expect(parse(spec).openapi).toBe("3.1.0");
  });

  it("lists every event the client emits, and the deprecated ones, and nothing else", () => {
    expect(envelopeEventEnum().sort()).toEqual(
      [...Object.values(EVENTS), ...DEPRECATED_EVENTS].sort(),
    );
  });

  it("drops /classify-prompt and deprecates prompt_collection", () => {
    expect(spec).toContain("Two routes are required: `/ingest` and `/validate-token`.");
    expect(spec).not.toMatch(/\n {2}\/classify-prompt:/);
    expect(spec).not.toContain("ClassifyResponse");
    expect(spec).toMatch(/\n {8}prompt_collection:\n(?: {10}.*\n)*? {10}deprecated: true\n/);
  });

  it("marks /otel deprecated and optional, and says so in the contract doc", () => {
    expect(spec).toMatch(
      /\n {2}\/otel\/v1\/\{signal\}:\n {4}post:\n(?: {6}.*\n)*? {6}deprecated: true\n/,
    );
    const doc = readFileSync(
      join(import.meta.dirname, "..", "docs", "backend-contract.md"),
      "utf-8",
    );
    expect(doc).toContain("Contract 1.12.0 deprecates `/otel`");
    expect(doc).toContain("## `/otel` (deprecated, optional)");
  });

  it("says in the contract doc that 1.14.0 leaves opted-out developers out of team numbers", () => {
    const doc = readFileSync(
      join(import.meta.dirname, "..", "docs", "backend-contract.md"),
      "utf-8",
    );
    expect(doc).toContain("Contract 1.14.0 keeps opted-out developers out");
  });

  it("documents the team event routes as optional, and drops /insights/team", () => {
    expect(spec).toContain('\n  version: "1.15.0"\n');
    expect(spec).toContain("\n  /insights/team/roster:\n");
    expect(spec).toContain("\n  /insights/team/events:\n");
    expect(spec).not.toMatch(/\n {2}\/insights\/team:/);
    expect(spec).not.toContain("TeamInsightsResponse");
    const doc = readFileSync(
      join(import.meta.dirname, "..", "docs", "backend-contract.md"),
      "utf-8",
    );
    expect(doc).toContain("Contract 1.15.0 adds `/insights/team/roster`");
    expect(doc).not.toContain("`GET /insights/team`");
    expect(doc).not.toContain("still count in the funnel");
    expect(spec).not.toContain("still count in the funnel");
  });

  it("serves each developer's client versions on the roster, and leaves the window to the client", () => {
    const { paths, components } = parse(spec);
    const roster = components.schemas.TeamRoster;
    expect(roster.required).toContain("client_versions");
    const versions = roster.properties.client_versions;
    expect(versions.type).toBe("object");
    expect(versions.additionalProperties.type).toBe("array");
    const item = versions.additionalProperties.items;
    expect([...item.required].sort()).toEqual(["ai_tool", "first_day", "version"]);
    expect(item.properties).toMatchObject({
      ai_tool: { type: "string" },
      version: { type: "string" },
      first_day: { type: "string", format: "date" },
    });

    expect(roster.required).not.toContain("since");
    expect(roster.properties).not.toHaveProperty("since");

    const since = paths["/insights/team/events"].get.parameters.find(
      (parameter: { name: string }) => parameter.name === "since",
    );
    expect(since).toMatchObject({ in: "query", required: true, schema: { format: "date" } });
    expect(since.description.replace(/\s+/g, " ")).toContain(
      "Not after today, and at most 367 days before it.",
    );
  });

  it("carries the version that deprecated Cursor and Codex, and marks what they produced", () => {
    const deprecated = [
      "rule_attachment_count",
      "fast_mode",
      "status",
      "failure_type",
      "permission_type",
      "approved",
      "conversation_id",
      "generation_id",
    ];
    for (const field of deprecated) {
      expect(spec).toMatch(
        new RegExp(`\\n {8}${field}:\\n(?: {10}.*\\n)*? {10}deprecated: true\\n`),
      );
    }
    expect(spec.split("Deprecated in 1.11.0:").length - 1).toBe(deprecated.length);
    const doc = readFileSync(
      join(import.meta.dirname, "..", "docs", "backend-contract.md"),
      "utf-8",
    );
    const start = doc.indexOf("Contract 1.11.0");
    expect(start).toBeGreaterThan(-1);
    const paragraph = doc.slice(start, doc.indexOf("\n## ", start));
    for (const name of [...deprecated, ...DEPRECATED_EVENTS, "cursor", "codex"]) {
      expect(paragraph).toContain(`\`${name}\``);
    }
  });

  it("keeps the Cursor and Codex ai_tool values a backend may still receive", () => {
    expect(spec).toContain("\n          enum: [claude_code, cursor, codex]\n");
    expect(spec).toContain("`cursor` and `codex` are deprecated in 1.11.0");
    expect(spec).toContain("`permission_requested` are deprecated in\n            1.11.0");
  });

  it("documents the subagent model fields an Agent call carries", () => {
    expect(spec).toContain("\n        subagent_model:\n");
    expect(spec).toContain("\n        requested_model:\n");
  });

  it("documents the fields a session_token_usage event carries", () => {
    for (const field of ["reasoning_tokens", "from_subagent", "usage_source"]) {
      expect(spec).toContain(`\n        ${field}:\n`);
    }
    expect(spec).toContain("\n            - session_token_usage\n");
    expect(spec).toContain("\n          const: transcript\n");
    expect(
      readFileSync(join(import.meta.dirname, "..", "docs", "backend-contract.md"), "utf-8"),
    ).toContain("Contract 1.10.0");
  });

  it("says input_tokens leaves out cache reads and cache writes, and how the total is formed", () => {
    const total = "input_tokens + cache_read_tokens + cache_write_tokens";
    const doc = readFileSync(
      join(import.meta.dirname, "..", "docs", "backend-contract.md"),
      "utf-8",
    );
    expect(spec).toContain(total);
    expect(doc).toContain(total);
  });

  it("says a request in two session files is counted once, by the file read first", () => {
    const doc = readFileSync(
      join(import.meta.dirname, "..", "docs", "backend-contract.md"),
      "utf-8",
    );
    expect(spec).toContain("only the file read first counts it");
    expect(doc).toContain("the file read first counts it");
  });

  it("documents command_sequence beside the fields a chain changes", () => {
    expect(spec).toContain("\n        command_sequence:\n");
  });

  it("documents the batch route and the id it deduplicates on", () => {
    expect(spec).toContain("\n  /ingest/batch:\n");
    expect(spec).toContain("\n        event_id:\n");
  });
});

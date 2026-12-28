import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { previousAssistantText } from "../src/transcript-context.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pheebs-transcript-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const PAST = "2026-01-01T00:00:00.000Z";

function assistant(content: unknown[], extra: Record<string, unknown> = {}) {
  return JSON.stringify({ type: "assistant", timestamp: PAST, message: { content }, ...extra });
}

const text = (value: string) => ({ type: "text", text: value });

function read(...lines: string[]) {
  const path = join(dir, "s.jsonl");
  writeFileSync(path, `${lines.join("\n")}\n`);
  return previousAssistantText(path);
}

describe("previousAssistantText", () => {
  it("takes the last assistant text, past tool calls, tool results and thinking", () => {
    expect(
      read(
        assistant([text("an earlier answer")]),
        assistant([text("the last answer")]),
        assistant([{ type: "thinking", thinking: "private" }]),
        assistant([{ type: "tool_use", name: "Bash", input: { command: "ls" } }]),
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", content: "output" }] },
        }),
      ),
    ).toBe("the last answer");
  });

  it("joins the text blocks of a message and leaves its other blocks out", () => {
    const tool = { type: "tool_use", name: "Bash", input: {}, text: "not text" };
    expect(read(assistant([text("first"), tool, text("second")]))).toBe("first\nsecond");
  });

  it("skips a subagent's message", () => {
    expect(
      read(assistant([text("mine")]), assistant([text("theirs")], { isSidechain: true })),
    ).toBe("mine");
  });

  it("skips an API error line", () => {
    expect(
      read(assistant([text("mine")]), assistant([text("an error")], { isApiErrorMessage: true })),
    ).toBe("mine");
  });

  it("skips a synthetic placeholder line", () => {
    const placeholder = JSON.stringify({
      type: "assistant",
      timestamp: PAST,
      message: { model: "<synthetic>", content: [text("a placeholder")] },
    });
    expect(read(assistant([text("mine")]), placeholder)).toBe("mine");
  });

  it("skips a message written after the hook started, which answers this prompt", () => {
    const later = new Date(Date.now() + 60_000).toISOString();
    expect(
      read(assistant([text("before")]), assistant([text("after")], { timestamp: later })),
    ).toBe("before");
  });

  it("keeps only the last 600 characters", () => {
    expect(read(assistant([text(`${"a".repeat(100)}${"b".repeat(600)}`)]))).toBe("b".repeat(600));
  });

  it("reads only the last megabyte of the file", () => {
    const filler = JSON.stringify({ type: "user", message: { content: "x".repeat(1024 * 1024) } });
    expect(read(assistant([text("too far back")]), filler)).toBeUndefined();
    expect(read(filler, assistant([text("near the end")]))).toBe("near the end");
  });

  it("steps over garbled and unexpected lines", () => {
    expect(
      read(
        assistant([text("kept")]),
        "null",
        JSON.stringify({ type: "assistant", message: { content: "a string" } }),
        '{"type":"assistant","mess',
      ),
    ).toBe("kept");
  });

  it.each([
    ["garbled", ["not json", "{"]],
    ["without an assistant turn", [JSON.stringify({ type: "user", message: { content: "hi" } })]],
    ["empty", []],
  ])("finds nothing in a transcript that is %s", (_name, lines) => {
    expect(read(...lines)).toBeUndefined();
  });

  it("finds nothing, without throwing, when the file is missing or is a folder", () => {
    expect(previousAssistantText(join(dir, "gone.jsonl"))).toBeUndefined();
    expect(previousAssistantText(dir)).toBeUndefined();
  });
});

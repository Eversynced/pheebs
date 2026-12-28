import { closeSync, fstatSync, openSync, readSync } from "node:fs";

// A transcript grows without bound and the classifier has a deadline. The message wanted here
// ended the previous turn, so it sits near the end of the file.
const TAIL_BYTES = 1024 * 1024;
const CONTEXT_CHARS = 600;

function assistantText(line: string): string | undefined {
  try {
    const entry = JSON.parse(line);
    if (entry?.type !== "assistant" || entry.isSidechain) return undefined;
    // Claude Code writes API errors and placeholder replies as assistant lines of its own.
    if (entry.isApiErrorMessage || entry.message.model === "<synthetic>") return undefined;
    // The hook runs beside the session, so the reply to this very prompt may already be there.
    if (Date.parse(entry.timestamp) > performance.timeOrigin) return undefined;
    const text = entry.message.content
      .filter((block: { type?: unknown }) => block?.type === "text")
      .map((block: { text?: unknown }) => block.text)
      .join("\n")
      .trim();
    return text || undefined;
  } catch {
    // The first line of a tail is usually cut in half, and the last can still be being written.
    return undefined;
  }
}

/**
 * The end of the agent's last message in a Claude Code transcript, or undefined when there is
 * none to read. Session content: the caller may hand it to the local classifier and nothing else.
 */
export function previousAssistantText(path: string): string | undefined {
  try {
    const fd = openSync(path, "r");
    try {
      const { size } = fstatSync(fd);
      const tail = Buffer.alloc(Math.min(size, TAIL_BYTES));
      const read = readSync(fd, tail, 0, tail.length, size - tail.length);
      const lines = tail.toString("utf-8", 0, read).split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const text = assistantText(lines[i]);
        if (text) return text.slice(-CONTEXT_CHARS);
      }
      return undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

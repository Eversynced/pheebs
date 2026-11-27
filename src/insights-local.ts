import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
// The window a backend reports when none is asked for, so `days` reads the same from either source.
// Verification coverage runs over it; `repertoire` runs over the model's own four weeks regardless.
export const DEFAULT_DAYS = 30;

/**
 * Every event in the log directory. A line that is not JSON, or a file that cannot be read, is
 * skipped: one bad line is not a reason to report nothing, and the log is written by hooks that
 * can be killed mid-write.
 */
export function readLogRows(dir: string): unknown[] {
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort();
  } catch {
    return [];
  }

  const rows: unknown[] = [];
  for (const file of files) {
    let content: string;
    try {
      content = readFileSync(join(dir, file), "utf-8");
    } catch {
      continue;
    }
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {}
    }
  }
  return rows;
}

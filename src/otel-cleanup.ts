import { readFileSync, writeFileSync } from "node:fs";
import { stripBom } from "./bom.js";
import { resolveSettingsPath } from "./commands/path.js";
import { AI_TOOLS } from "./hooks/definitions.js";
import { listInstalls } from "./installs.js";
import { legacyCodexPaths, stripLegacyCodexOtel } from "./legacy.js";
import { stripClaudeOtelEnv } from "./otel.js";
import { replaceFileAtomically } from "./pheebs-store.js";

/**
 * Remove OTel config an older version wrote, from every file pheebs knows about.
 *
 * That config carries the pheebs token and points the agent's exporter at a backend, so it has
 * to go from repos the command was not run from too. Project-local is the default scope, so the
 * registry is the only record of where those are; the user-level and current-directory paths are
 * derived on top of it, so an install that predates the registry is still reached.
 *
 * Best-effort per file: a malformed or unwritable one is skipped rather than aborting the
 * command the user actually asked for, or a hook.
 */
export function stripOtelConfigs(): void {
  const targets = new Set<string>([
    resolveSettingsPath(false).path,
    resolveSettingsPath(true).path,
  ]);

  const legacyCodex = new Set(legacyCodexPaths());

  for (const { tool, path } of listInstalls()) {
    if (tool === AI_TOOLS.CLAUDE_CODE) targets.add(path);
    else if (tool === "codex") legacyCodex.add(path);
  }

  for (const path of legacyCodex) {
    try {
      stripLegacyCodexOtel(path);
    } catch {}
  }

  for (const path of targets) stripClaudeFile(path);
}

function stripClaudeFile(path: string): void {
  try {
    const raw = stripBom(readFileSync(path, "utf-8"));
    // Nearly every file has none of it, and this runs at each session start: skip the parse.
    if (!raw.includes("Bearer pheebs_")) return;
    const settings = JSON.parse(raw) as Record<string, unknown>;
    if (!stripClaudeOtelEnv(settings)) return;
    const text = `${JSON.stringify(settings, null, 2)}\n`;
    try {
      replaceFileAtomically(path, text);
    } catch {
      // A writable file in a directory we cannot add to: the rename route is closed, the file is not.
      writeFileSync(path, text);
    }
  } catch {}
}

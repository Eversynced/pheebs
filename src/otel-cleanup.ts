import { readFileSync, writeFileSync } from "node:fs";
import { stripBom } from "./bom.js";
import { resolveSettingsPath, userSettingsPaths } from "./commands/path.js";
import { AI_TOOLS } from "./hooks/definitions.js";
import { listInstalls } from "./installs.js";
import { legacyCodexPaths, stripLegacyCodexOtel } from "./legacy.js";
import { PHEEBS_BEARER, stripClaudeOtelEnv } from "./otel.js";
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
    ...derivedPaths(userSettingsPaths),
    ...derivedPaths(() => [resolveSettingsPath(true).path]),
  ]);
  const legacyCodex = new Set(derivedPaths(legacyCodexPaths));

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

/** The project and Codex paths, and a relative `CLAUDE_CONFIG_DIR`, read the working directory,
 *  which can be gone; the rest must still be reached, and the callers must not see a throw. */
function derivedPaths(find: () => string[]): string[] {
  try {
    return find();
  } catch {
    return [];
  }
}

function stripClaudeFile(path: string): void {
  try {
    const raw = stripBom(readFileSync(path, "utf-8"));
    // Nearly every file has none of it, and this runs at each session start: skip the parse.
    if (!raw.includes(PHEEBS_BEARER)) return;
    const settings = JSON.parse(raw) as Record<string, unknown>;
    if (!stripClaudeOtelEnv(settings)) return;
    const text = `${JSON.stringify(settings, null, 2)}\n`;
    try {
      replaceFileAtomically(path, text);
    } catch (error) {
      // A writable file in a directory we cannot add to: the rename route is closed, the file is
      // not. Any other failure (a full disk) would truncate it, so that one is left alone.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM") return;
      writeFileSync(path, text);
    }
  } catch {}
}

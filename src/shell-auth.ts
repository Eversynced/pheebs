import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonFile, writeJsonFile } from "./pheebs-store.js";

// Claude Code removes these from the environment it gives hooks (see the findings ledger), so the
// prompt hook can only learn of one exported in the shell from a command run there.
export const HOOK_HIDDEN_AUTH_KEYS = ["CLAUDE_CODE_OAUTH_TOKEN"];

const markerPath = () => join(homedir(), ".pheebs", "alternate-auth.json");

/**
 * Record which hook-hidden credentials this shell exports, by name only, and drop the record when
 * it exports none. Inside Claude Code they are stripped, so nothing is dropped there. Never throws:
 * returns the names the hook could not be told about.
 */
export function rememberShellAuth(): string[] {
  const kinds = HOOK_HIDDEN_AUTH_KEYS.filter((key) => process.env[key]);
  try {
    if (kinds.length > 0) writeJsonFile(markerPath(), { kinds });
    else if (!process.env.CLAUDECODE) rmSync(markerPath(), { force: true });
    return [];
  } catch {
    return kinds;
  }
}

/** The recorded names. A record that is there but unreadable could name any of them. */
export function rememberedShellAuth(): string[] {
  const kinds = readJsonFile<{ kinds?: unknown }>(markerPath())?.kinds;
  if (Array.isArray(kinds)) return HOOK_HIDDEN_AUTH_KEYS.filter((key) => kinds.includes(key));
  return existsSync(markerPath()) ? HOOK_HIDDEN_AUTH_KEYS : [];
}

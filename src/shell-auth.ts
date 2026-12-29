import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonFile, writeJsonFile } from "./pheebs-store.js";

// Claude Code removes these from the environment it gives hooks (see the findings ledger), so the
// prompt hook can only learn of one exported in the shell from a command run there.
export const HOOK_HIDDEN_AUTH_KEYS = ["CLAUDE_CODE_OAUTH_TOKEN"];

const markerPath = () => join(homedir(), ".pheebs", "alternate-auth.json");

/**
 * Record which hook-hidden credentials this shell exports, by name only. Names are only ever added:
 * a shell without one says nothing about the sessions that have it. Never throws: returns the names
 * the hook could not be told about.
 */
export function rememberShellAuth(): string[] {
  const kinds = HOOK_HIDDEN_AUTH_KEYS.filter((key) => process.env[key]);
  if (kinds.length === 0) return [];
  try {
    const recorded = readJsonFile<{ kinds?: unknown }>(markerPath())?.kinds;
    const earlier = Array.isArray(recorded) ? recorded : rememberedShellAuth();
    writeJsonFile(markerPath(), { kinds: [...new Set([...earlier, ...kinds])] });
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

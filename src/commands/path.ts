import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stripBom } from "../bom.js";
import { isPheebsEntry } from "../hooks/definitions.js";

const CLAUDE_DIR = ".claude";
const CLAUDE_CONFIG_FILENAME = "settings.json";
const CLAUDE_PROJECT_CONFIG_FILENAME = "settings.local.json";

/**
 * The directory Claude Code keeps user-level config in. An empty value means unset and a
 * relative one resolves against the working directory, as Claude Code does (see
 * docs/spike-findings-ledger.md). Anything else registers hooks in a file it never loads.
 */
export function claudeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const configured = env.CLAUDE_CONFIG_DIR;
  return configured ? resolve(configured) : join(home, CLAUDE_DIR);
}

function holdsPheebsHook(path: string): boolean {
  try {
    const config = JSON.parse(stripBom(readFileSync(path, "utf-8"))) as { hooks?: unknown };
    // Arrays only, the shape `uninstall` can remove: a hook it cannot remove would leave the file
    // rewritten and the hook in place.
    return Object.values(config.hooks ?? {}).some(
      (entries) => Array.isArray(entries) && entries.some(isPheebsEntry),
    );
  } catch {
    return false;
  }
}

/** The active user-level file, plus `~/.claude` when it holds a pheebs hook: an install made
 *  before the variable was set keeps its hooks and exporter token there. A `~/.claude` without
 *  one belongs to another account, whose own exporter settings must stay untouched. */
export function userSettingsPaths(): string[] {
  const active = join(claudeConfigDir(), CLAUDE_CONFIG_FILENAME);
  const fallback = join(homedir(), CLAUDE_DIR, CLAUDE_CONFIG_FILENAME);
  if (active === fallback || !existsSync(fallback) || !holdsPheebsHook(fallback)) return [active];
  return [active, fallback];
}

export function resolveSettingsPath(project: boolean): { path: string; level: string } {
  const base = project ? join(process.cwd(), CLAUDE_DIR) : claudeConfigDir();
  const file = project ? CLAUDE_PROJECT_CONFIG_FILENAME : CLAUDE_CONFIG_FILENAME;
  return { path: join(base, file), level: project ? "project-level" : "user-level" };
}

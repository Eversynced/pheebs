import { homedir } from "node:os";
import { join, resolve } from "node:path";

const CLAUDE_DIR = ".claude";
const CLAUDE_CONFIG_FILENAME = "settings.json";
const CLAUDE_PROJECT_CONFIG_FILENAME = "settings.local.json";

/**
 * The directory Claude Code keeps user-level config in. An empty value means unset and a
 * relative one resolves against the working directory, as Claude Code does (see the 2026-12-04
 * entry in docs/spike-findings-ledger.md). Anything else registers hooks in a file it never loads.
 */
export function claudeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const configured = env.CLAUDE_CONFIG_DIR;
  return configured ? resolve(configured) : join(home, CLAUDE_DIR);
}

/** Every user-level file an install could be in: the active one, and `~/.claude` for an install
 *  made before the variable was set. Claude Code ignores the second then, but it can still hold
 *  hooks and an exporter token that `uninstall` and the OTel resync must reach. */
export function userSettingsPaths(): string[] {
  const active = join(claudeConfigDir(), CLAUDE_CONFIG_FILENAME);
  const fallback = join(homedir(), CLAUDE_DIR, CLAUDE_CONFIG_FILENAME);
  return active === fallback ? [active] : [active, fallback];
}

export function resolveSettingsPath(project: boolean): { path: string; level: string } {
  const base = project ? join(process.cwd(), CLAUDE_DIR) : claudeConfigDir();
  const file = project ? CLAUDE_PROJECT_CONFIG_FILENAME : CLAUDE_CONFIG_FILENAME;
  return { path: join(base, file), level: project ? "project-level" : "user-level" };
}

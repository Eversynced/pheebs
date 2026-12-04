import { homedir } from "node:os";
import { join, resolve } from "node:path";

const CLAUDE_DIR = ".claude";
const CLAUDE_CONFIG_FILENAME = "settings.json";
const CLAUDE_PROJECT_CONFIG_FILENAME = "settings.local.json";

/**
 * The directory Claude Code keeps user-level config in. It reads `CLAUDE_CONFIG_DIR` with a
 * truthiness test, so an empty value means unset, and uses a relative value as given, which
 * its own working directory resolves. Anything else would register hooks in a file the agent
 * never loads. Checked against the Claude Code 2.1.337 binary, not its docs, which do not say.
 */
export function claudeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const configured = env.CLAUDE_CONFIG_DIR;
  return configured ? resolve(configured) : join(home, CLAUDE_DIR);
}

export function resolveSettingsPath(project: boolean): { path: string; level: string } {
  const base = project ? join(process.cwd(), CLAUDE_DIR) : claudeConfigDir();
  const file = project ? CLAUDE_PROJECT_CONFIG_FILENAME : CLAUDE_CONFIG_FILENAME;
  return { path: join(base, file), level: project ? "project-level" : "user-level" };
}

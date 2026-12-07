import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { systemExe } from "../windows.js";
import { claudeConfigDir } from "./path.js";

/** False on any failure, so a lookup tool that is itself missing reads as not installed. Windows
 *  has no `which` outside Git Bash; `where` with a `$PATH:` prefix searches PATH alone, so a file
 *  of the same name in the current folder does not count. */
export function commandExists(name: string): boolean {
  try {
    if (process.platform === "win32") {
      execFileSync(systemExe("where.exe"), [`$PATH:${name}`], { stdio: "pipe", windowsHide: true });
    } else {
      execFileSync("which", [name], { stdio: "pipe" });
    }
    return true;
  } catch {
    return false;
  }
}

export function isClaudeCodeInstalled(): boolean {
  return (
    commandExists("claude") ||
    existsSync(claudeConfigDir()) ||
    existsSync(join(homedir(), ".claude"))
  );
}

import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

// A developer who runs a second Claude account has CLAUDE_CONFIG_DIR exported, and every test
// that expects the default ~/.claude path would follow it. Tests that want it set it themselves.
delete process.env.CLAUDE_CONFIG_DIR;

// A credential the classifier's child ignores turns default classification off, and a session
// running these tests may carry one, or name a project whose settings do.
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
// Marks an environment Claude Code built, where the OAuth token is missing whatever the shell has.
delete process.env.CLAUDECODE;

// Classification is on by default, so a test that submits a prompt would otherwise run the
// developer's own `claude`, on their account. The stub cannot shadow a `claude.exe`, so folders
// holding one are dropped.
const searchPath = (process.env.PATH ?? "")
  .split(delimiter)
  .filter((dir) => !existsSync(join(dir, "claude.exe")));
process.env.PATH = [join(import.meta.dirname, "fixtures", "failing-claude"), ...searchPath].join(
  delimiter,
);

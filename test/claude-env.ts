import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

// A developer who runs a second Claude account has CLAUDE_CONFIG_DIR exported, and every test
// that expects the default ~/.claude path would follow it. Tests that want it set it themselves.
delete process.env.CLAUDE_CONFIG_DIR;

// Classification is on by default, so a test that submits a prompt would otherwise run the
// developer's own `claude`, on their account. The stub cannot shadow a `claude.exe`, so folders
// holding one are dropped.
const searchPath = (process.env.PATH ?? "")
  .split(delimiter)
  .filter((dir) => !existsSync(join(dir, "claude.exe")));
process.env.PATH = [join(import.meta.dirname, "fixtures", "failing-claude"), ...searchPath].join(
  delimiter,
);

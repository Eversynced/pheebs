import { delimiter, join } from "node:path";

// A developer who runs a second Claude account has CLAUDE_CONFIG_DIR exported, and every test
// that expects the default ~/.claude path would follow it. Tests that want it set it themselves.
delete process.env.CLAUDE_CONFIG_DIR;

// Classification is on by default, so a test that submits a prompt would otherwise run the
// developer's own `claude`, on their account.
process.env.PATH = `${join(import.meta.dirname, "fixtures", "failing-claude")}${delimiter}${process.env.PATH}`;

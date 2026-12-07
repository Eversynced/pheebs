// A developer who runs a second Claude account has CLAUDE_CONFIG_DIR exported, and every test
// that expects the default ~/.claude path would follow it. Tests that want it set it themselves.
delete process.env.CLAUDE_CONFIG_DIR;

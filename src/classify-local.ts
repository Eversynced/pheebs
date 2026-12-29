import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripBom } from "./bom.js";
import {
  CODEBOOK,
  CODEBOOK_VERSION,
  INTENT_SCHEMA,
  LABELS,
  MODEL,
  TASK_SCOPES,
} from "./codebook.js";
import { claudeConfigDir, resolveSettingsPath } from "./commands/path.js";
import { RECURSION_GUARD_ENV } from "./hooks/types.js";
import { PHEEBS_OTEL_KEYS } from "./otel.js";
import { HOOK_HIDDEN_AUTH_KEYS, rememberedShellAuth } from "./shell-auth.js";
import { previousAssistantText } from "./transcript-context.js";

/** One classification verdict. */
export interface ClassifyResult {
  label: string;
  requests_verification?: boolean;
  classifier_version: string;
  task_scope?: string;
}

const LOCAL_CLASSIFY_TIMEOUT_MS = 8000;

export const LOCAL_CLASSIFIER_VERSION = `claude-code:${MODEL}@${CODEBOOK_VERSION}`;

// Versions whose labels the local report still counts: the same label set with the same meaning as
// the current codebook, so a bump does not hide the history already in the log. On a bump, keep the
// outgoing version here as a literal only if both still hold.
export const COMPATIBLE_LOCAL_VERSIONS: readonly string[] = [LOCAL_CLASSIFIER_VERSION];

// `--bare` would skip hooks too, but it refuses the subscription login this path exists to use,
// so hooks, settings, MCP servers, and skills are each switched off by name instead.
const ARGS = [
  "-p",
  "--model",
  MODEL,
  "--effort",
  "medium",
  "--system-prompt",
  CODEBOOK,
  "--json-schema",
  JSON.stringify(INTENT_SCHEMA),
  "--output-format",
  "json",
  "--tools",
  "",
  "--setting-sources",
  "",
  "--settings",
  JSON.stringify({ disableAllHooks: true }),
  "--strict-mcp-config",
  "--no-session-persistence",
  "--disable-slash-commands",
];

// The hook inherits the session's settings env, telemetry switch included. A child that kept it
// would export its own token usage under the developer's identity and inflate every cost figure.
//
// An env API key goes too: headless `claude -p` uses one without the approval an interactive
// session asks for, so a key the developer declined would receive the prompt. Without it the
// child uses the login stored on the machine.
const AUTH_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const STRIPPED_KEYS = new Set([...PHEEBS_OTEL_KEYS, ...AUTH_KEYS]);

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("OTEL_") || STRIPPED_KEYS.has(key)) continue;
    env[key] = value;
  }
  // The child runs from the temp folder, so a relative value would resolve there, not where the
  // session read it.
  if (env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = claudeConfigDir();
  env[RECURSION_GUARD_ENV] = "1";
  return env;
}

// Checked against the enums: this client owns the codebook, so a value outside it is a failed run.
function parse(stdout: string): ClassifyResult | undefined {
  try {
    const parsed = JSON.parse(stdout);
    // A `verbose` the child still reads from the legacy global config turns the output into the
    // whole message list, with the result as its last entry.
    const result = Array.isArray(parsed)
      ? parsed.filter((message) => message?.type === "result").at(-1)
      : parsed;
    const out = result?.structured_output;
    if (!LABELS.includes(out?.label)) return undefined;
    return {
      label: out.label,
      ...(typeof out.requests_verification === "boolean"
        ? { requests_verification: out.requests_verification }
        : {}),
      ...(TASK_SCOPES.includes(out.task_scope) ? { task_scope: out.task_scope } : {}),
      classifier_version: LOCAL_CLASSIFIER_VERSION,
    };
  } catch {
    return undefined;
  }
}

interface ClaudeRun {
  code: number | null;
  stdout: string;
}

// Resolves undefined on a spawn error or the deadline, and never rejects.
function runClaude(
  args: string[],
  { input = "", cwd, env }: { input?: string; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ClaudeRun | undefined> {
  return new Promise((resolve) => {
    let stdout = "";
    try {
      const child = spawn("claude", args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
      // Not spawn's `timeout`: that sends SIGTERM and then waits for `close`, which a child
      // ignoring the signal never sends. Destroying stdout lets the hook exit even while a
      // grandchild still holds the pipe.
      const deadline = setTimeout(() => {
        child.kill("SIGKILL");
        child.stdout.destroy();
        resolve(undefined);
      }, LOCAL_CLASSIFY_TIMEOUT_MS);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.on("error", () => {
        clearTimeout(deadline);
        resolve(undefined);
      });
      child.on("close", (code) => {
        clearTimeout(deadline);
        resolve({ code, stdout });
      });
      // A child that dies before reading stdin raises EPIPE here, which must not crash the hook.
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    } catch {
      resolve(undefined);
    }
  });
}

export async function classifyLocally(
  prompt: string,
  transcriptPath?: string,
): Promise<ClassifyResult | undefined> {
  const previous = (transcriptPath && previousAssistantText(transcriptPath)) || "(none)";
  const input = `<previous_assistant_turn>\n${previous}\n</previous_assistant_turn>\n<prompt>\n${prompt}\n</prompt>`;
  // Run outside the repo so the child picks up no project CLAUDE.md, which would change what the
  // codebook is classifying against.
  const run = await runClaude(ARGS, { input, cwd: tmpdir(), env: childEnv() });
  return run?.code === 0 ? parse(run.stdout) : undefined;
}

// Only whether `claude` starts here. A provider whose model ids differ still fails per prompt.
export async function canRunClaude(): Promise<boolean> {
  // A bare `claude` on Windows resolves against the working folder first, so a repo could plant one.
  return (await runClaude(["--version"], { cwd: tmpdir() }))?.code === 0;
}

// Settings that hand a session its credentials by running a command, which the child never does.
const HELPER_KEYS = ["apiKeyHelper", "awsCredentialExport", "awsAuthRefresh", "gcpAuthRefresh"];

interface AuthSettings {
  [key: string]: unknown;
  env?: Record<string, unknown>;
}

function readAuthSettings(path: () => string): AuthSettings {
  try {
    return JSON.parse(stripBom(readFileSync(path(), "utf-8"))) ?? {};
  } catch {
    return {};
  }
}

// The credentials a session may authenticate with that the child never uses, by name only: a
// developer whose sessions run on a company key would otherwise have work prompts classified on
// a personal `/login` without knowing. The settings `env` counts because the session exports it.
// Runs on the prompt hook, so it only reads a few small files and never throws.
export function alternateAuthSources(): string[] {
  const projectDir = () => join(process.env.CLAUDE_PROJECT_DIR || process.cwd(), ".claude");
  const settings = [
    () => resolveSettingsPath(false).path,
    () => join(projectDir(), "settings.json"),
    () => join(projectDir(), "settings.local.json"),
  ].map(readAuthSettings);
  const remembered = rememberedShellAuth();
  const found = [...AUTH_KEYS, ...HOOK_HIDDEN_AUTH_KEYS].filter(
    (key) =>
      process.env[key] || remembered.includes(key) || settings.some((file) => file.env?.[key]),
  );
  return [...found, ...HELPER_KEYS.filter((key) => settings.some((file) => file[key]))];
}

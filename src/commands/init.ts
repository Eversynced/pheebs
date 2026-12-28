import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  cancel,
  confirm,
  intro,
  isCancel,
  log,
  outro,
  password,
  select,
  text,
} from "@clack/prompts";
import {
  baseUrl,
  classifyMode,
  ensureConfig,
  isHttpUrl,
  localChosen,
  readConfig,
  writeConfig,
} from "../backend-config.js";
import { stripBom } from "../bom.js";
import {
  AI_TOOLS,
  buildHooksConfig,
  getHookDefinitionsForTool,
  isPheebsEntry,
  TOOL_LABELS,
} from "../hooks/definitions.js";
import { recordInstall } from "../installs.js";
import { stripClaudeOtelEnv } from "../otel.js";
import { setToken } from "../token.js";
import { resolveSettingsPath } from "./path.js";

type InitResult = {
  definitionCount: number;
  hookTypeCount: number;
  settingsPath: string;
  level: string;
};

function applyInitTo(settingsPath: string, level: string): InitResult {
  const definitions = getHookDefinitionsForTool(AI_TOOLS.CLAUDE_CODE);
  const hookKeys = [...new Set(definitions.map((d) => d.hookKey))];

  mkdirSync(dirname(settingsPath), { recursive: true });

  let settings: Record<string, unknown> = {};

  if (existsSync(settingsPath)) {
    try {
      const raw = stripBom(readFileSync(settingsPath, "utf-8"));
      settings = JSON.parse(raw);
    } catch {
      console.warn(`pheebs: existing ${settingsPath} is malformed, starting fresh`);
      settings = {};
    }
  }

  const existingHooks = (settings.hooks as Record<string, unknown[] | undefined>) ?? {};
  const pheebsHooks = buildHooksConfig();

  for (const key of hookKeys) {
    const existing = Array.isArray(existingHooks[key]) ? (existingHooks[key] as unknown[]) : [];
    const nonPheebs = existing.filter((entry) => !isPheebsEntry(entry));
    existingHooks[key] = [...nonPheebs, ...pheebsHooks[key]];
  }

  settings.hooks = existingHooks;

  // Re-running init on an install from an older version is the one place the developer asks
  // for this file to be rewritten, so it also drops the exporter config that version wrote.
  stripClaudeOtelEnv(settings);

  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

  return {
    definitionCount: definitions.length,
    hookTypeCount: hookKeys.length,
    settingsPath,
    level,
  };
}

export function applyInit(project: boolean): InitResult {
  const { path: settingsPath, level } = resolveSettingsPath(project);
  return applyInitTo(settingsPath, level);
}

/** A user-level install keeps firing alongside a project-local one, doubling every event, so
 *  both init paths have to spot it before writing a second copy. */
export function hasUserLevelInstall(): boolean {
  const { path: userPath } = resolveSettingsPath(false);
  if (!existsSync(userPath)) return false;

  let config: Record<string, unknown>;
  try {
    const raw = stripBom(readFileSync(userPath, "utf-8"));
    config = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return false;
  }

  const hooks = config.hooks as Record<string, unknown> | undefined;
  if (!hooks) return false;

  return Object.values(hooks).some((entries) =>
    (Array.isArray(entries) ? entries : [entries]).some(isPheebsEntry),
  );
}

// Classification is on without being asked for, so an install says where prompts go.
const CLASSIFY_NOTICE =
  "pheebs: each prompt, with the end of the agent's previous message, is classified by your own `claude -p`; only the label is stored. Turn it off with `pheebs config set classify off`.";

async function announceClassification(print: (message: string) => void): Promise<void> {
  if (classifyMode() === "off") return;
  const { classificationStatus } = await import("../classify-status.js");
  const { warning } = classificationStatus();
  // With a default held back by the warning, the notice would claim prompts are classified.
  if (!warning || localChosen()) print(CLASSIFY_NOTICE);
  if (warning) print(warning);
}

export async function runInit(options?: { project?: boolean }): Promise<void> {
  // Materialize config.json so settings are visible and hand-editable after a non-interactive init.
  ensureConfig();

  const project = options?.project ?? true;

  if (project && hasUserLevelInstall()) {
    const { path: userPath } = resolveSettingsPath(false);
    console.warn(
      `pheebs: hooks are also registered user-level in ${userPath}, so every event fires twice. Run \`pheebs uninstall\` (it clears every scope) and then init again.`,
    );
  }

  const result = applyInit(project);
  recordInstall(AI_TOOLS.CLAUDE_CODE, result.settingsPath);

  console.log(
    `pheebs: wrote ${result.definitionCount} hook entries across ${result.hookTypeCount} hook types to ${result.settingsPath} (${result.level})`,
  );
  await announceClassification(console.log);

  const { runArtifactScan } = await import("../scanner.js");
  runArtifactScan(AI_TOOLS.CLAUDE_CODE);
}

export async function runInitInteractive(): Promise<void> {
  intro("pheebs init");

  const scope = await select<boolean>({
    message: "Where should hooks be registered?",
    options: [
      { value: true, label: "Project-local", hint: "this repo only" },
      { value: false, label: "User-level", hint: "applies everywhere" },
    ],
    initialValue: true,
  });
  if (isCancel(scope)) return cancel("Aborted, nothing was changed.");

  // No endpoint ships, so blank is the default answer and leaves the install local-only.
  const endpoint = await text({
    message: "Backend endpoint URL (leave blank to keep pheebs local-only)",
    initialValue: baseUrl(),
    validate: (value) => {
      if (value && !isHttpUrl(value)) return "Must be a valid http(s) URL.";
    },
  });
  if (isCancel(endpoint)) return cancel("Aborted, nothing was changed.");
  if (endpoint !== baseUrl()) {
    // A blank answer is an explicit choice of local-only, so it has to drop a previously
    // configured endpoint. Treating it as "no input" would silently keep sending.
    const cfg = readConfig() ?? {};
    if (endpoint) {
      cfg.baseUrl = endpoint.replace(/\/+$/, "");
    } else {
      delete cfg.baseUrl;
    }
    writeConfig(cfg);
  } else {
    ensureConfig();
  }

  // Token: provisions identity and authenticates the backend. Optional; can be set later.
  const token = await password({
    message: "Pheebs API token (leave blank to skip)",
    validate: (value) => {
      if (value && !/^pheebs_.+/.test(value)) return "Must be a Pheebs token (pheebs_…).";
    },
  });
  if (isCancel(token)) return cancel("Aborted, nothing was changed.");
  if (token) {
    const outcome = await setToken(token);
    if (outcome.status === "rejected") log.warn(`pheebs: ${outcome.message}`);
    else log.success(`pheebs: ${outcome.message}`);
  }

  if (scope && hasUserLevelInstall()) {
    const remove = await confirm({
      message: "pheebs is also installed user-level, so every event fires twice. Remove it?",
      initialValue: true,
    });
    if (isCancel(remove)) return cancel("Aborted, nothing was changed.");
    if (remove) {
      const { removeFromJsonConfig } = await import("./uninstall.js");
      removeFromJsonConfig(resolveSettingsPath(false).path);
    }
  }

  const result = applyInit(scope);
  recordInstall(AI_TOOLS.CLAUDE_CODE, result.settingsPath);
  log.success(
    `${TOOL_LABELS[AI_TOOLS.CLAUDE_CODE]}: ${result.definitionCount} hooks across ${result.hookTypeCount} types → ${result.settingsPath} (${result.level})`,
  );

  await announceClassification((message) => log.info(message));

  outro("Done ✓");
}

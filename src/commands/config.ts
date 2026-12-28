import {
  autoUpdateEnabled,
  type BackendConfig,
  baseUrl,
  classifyMode,
  classifyModeFields,
  hasBackend,
  isHttpUrl,
  readConfig,
  writeConfig,
} from "../backend-config.js";
import { stripOtelConfigs } from "../otel-cleanup.js";
import { removeOutbox } from "../outbox.js";
import {
  clearStoredToken,
  optOutStatus,
  readStoredToken,
  revalidateStoredTokenIfStale,
  setToken,
  tokenLast4,
} from "../token.js";

const USAGE = `pheebs config <command>

Commands:
  list                 Show all settings and where each comes from
  get <key>            Print one setting's value
  set <key> <value>    Change a setting
  unset <key>          Reset a setting to its default (clears the token)

Keys:
  base-url             Backend endpoint URL
  auto-update          Background self-update: on | off
  classify             Classify prompt intent through your own \`claude -p\`: local (default) | off
                       ("on" means local)
  token                Your Pheebs API token (validated on set)`;

export function otherAuthWarning(found: string[]): string | undefined {
  if (found.length === 0) return undefined;
  const [verb, pronoun] = found.length === 1 ? ["is", "it"] : ["are", "them"];
  const names = `${found.slice(0, -1).join(", ")}${found.length > 1 ? " and " : ""}${found.at(-1)}`;
  return `pheebs: ${names} ${verb} set, but local classification ignores ${pronoun}. Each prompt and the end of the agent's previous message go through your own \`claude -p\` to whatever model provider or gateway your Claude Code is configured to use (on Anthropic, the account stored by \`claude /login\`), which may not be the account your sessions use.`;
}

export async function runConfig(args: string[]): Promise<void> {
  switch (args[0]) {
    case "list":
      return runList();
    case "get":
      return runGet(args[1]);
    case "set":
      return runSet(args[1], args[2]);
    case "unset":
      return runUnset(args[1]);
    default:
      console.error(USAGE);
      process.exit(1);
  }
}

function parseBool(value: string): boolean | undefined {
  if (["on", "true", "1", "yes"].includes(value)) return true;
  if (["off", "false", "0", "no"].includes(value)) return false;
  return undefined;
}

function source(present: boolean): string {
  return present ? "config" : "default";
}

function baseUrlSummary(): string {
  return hasBackend() ? baseUrl() : "not set (local-only)";
}

function tokenSummary(): string {
  const stored = readStoredToken();
  if (!stored) return "not set";
  const who = stored.developer ?? stored.id ?? "set";
  return `${who} (…${tokenLast4(stored.token)})`;
}

function runList(): void {
  const cfg = readConfig() ?? {};
  console.log(`base-url     ${baseUrlSummary()}  (${source(cfg.baseUrl !== undefined)})`);
  console.log(
    `auto-update  ${autoUpdateEnabled() ? "on" : "off"}  (${source(cfg.autoUpdate !== undefined)})`,
  );
  console.log(`classify     ${classifyMode()}  (${source(cfg.classify !== undefined)})`);
  console.log(`token        ${tokenSummary()}`);
}

function runGet(key: string | undefined): void {
  switch (key) {
    case "base-url":
      // `get` stays machine-readable for scripts; the prose summary belongs to `list`.
      console.log(baseUrl());
      return;
    case "auto-update":
      console.log(autoUpdateEnabled() ? "on" : "off");
      return;
    case "classify":
      console.log(classifyMode());
      return;
    case "token":
      console.log(tokenSummary());
      return;
    default:
      console.error(`pheebs: unknown key "${key ?? ""}". Run \`pheebs config\` for the list.`);
      process.exit(1);
  }
}

function updateConfig(patch: Partial<BackendConfig>): void {
  writeConfig({ ...(readConfig() ?? {}), ...patch });
}

async function runSet(key: string | undefined, value: string | undefined): Promise<void> {
  if (value === undefined) {
    console.error(`Usage: pheebs config set ${key ?? "<key>"} <value>`);
    process.exit(1);
  }

  if (key === "token") {
    if (!/^pheebs_.+/.test(value)) {
      console.error("pheebs: that does not look like a Pheebs token (expected pheebs_<value>).");
      process.exit(1);
    }
    const outcome = await setToken(value);
    if (outcome.status === "rejected") {
      console.error(`pheebs: ${outcome.message}`);
      process.exit(1);
    }
    console.log(`pheebs: ${outcome.message}`);
    return;
  }

  if (key === "base-url") {
    if (!isHttpUrl(value)) {
      console.error("pheebs: base-url must be a valid http(s) URL.");
      process.exit(1);
    }
    const trimmed = value.replace(/\/+$/, "");
    updateConfig({ baseUrl: trimmed });
    // An older install's OTel exporter still points at the old host.
    stripOtelConfigs();
    console.log(`pheebs: base-url set to ${trimmed}`);
    return;
  }

  if (key === "classify" && (value === "local" || parseBool(value) === true)) {
    updateConfig(classifyModeFields("local"));
    // Imported here so other `config` commands never load the spawn path and the codebook.
    const { alternateAuthSources, canRunClaude } = await import("../classify-local.js");
    // The opt-out gates local mode, and a token stored before it was cached carries none, so ask
    // the backend now rather than classify an opted-out developer until the revalidation TTL.
    // Revalidation, not setToken: switching modes must never clear a cached opt-out.
    const [revoked, claudeRuns] = await Promise.all([
      revalidateStoredTokenIfStale({ force: true }),
      canRunClaude(),
    ]);
    if (revoked) stripOtelConfigs();
    console.log("pheebs: classify set to local");
    if (!claudeRuns) {
      console.log("pheebs: could not run `claude` here, so prompts will record unclassified.");
    }
    const warning = otherAuthWarning(alternateAuthSources());
    if (warning) console.log(warning);
    if (revoked) {
      console.log(
        "pheebs: the stored token was revoked and has been removed. Ask an admin for a new one.",
      );
    }
    const optOut = optOutStatus();
    if (optOut === "opted_out") {
      console.log("pheebs: this token is opted out, so prompts will record unclassified.");
    } else if (optOut === "unknown") {
      console.log(
        "pheebs: could not confirm your classification opt-out with the backend, so prompts record unclassified until it answers.",
      );
    } else if (optOut === "unchecked") {
      console.log(
        "pheebs: no backend is configured, so your classification opt-out cannot be checked.",
      );
    }
    return;
  }

  if (key === "classify") {
    if (parseBool(value) !== false) {
      console.error(`pheebs: classify must be "local" or "off".`);
      process.exit(1);
    }
    updateConfig(classifyModeFields("off"));
    console.log("pheebs: classify set to off");
    return;
  }

  if (key === "auto-update") {
    const on = parseBool(value);
    if (on === undefined) {
      console.error(`pheebs: ${key} must be "on" or "off".`);
      process.exit(1);
    }
    updateConfig({ autoUpdate: on });
    console.log(`pheebs: ${key} set to ${on ? "on" : "off"}`);
    return;
  }

  console.error(`pheebs: unknown key "${key ?? ""}". Run \`pheebs config\` for the list.`);
  process.exit(1);
}

function discardQueue(): void {
  if (!removeOutbox()) {
    console.warn("pheebs: could not remove the send queue in ~/.pheebs/outbox; delete it by hand");
  }
}

function unsetConfigKey(...fields: (keyof BackendConfig)[]): void {
  const cfg = readConfig();
  if (!cfg) return; // nothing stored yet — defaults already apply; don't create an empty file
  for (const field of fields) delete cfg[field];
  writeConfig(cfg);
}

function runUnset(key: string | undefined): void {
  switch (key) {
    case "token": {
      const removed = clearStoredToken();
      // An older install's exporter config still carries the token just cleared.
      stripOtelConfigs();
      // With no token no flusher runs to send or expire the queue, so it goes now rather than
      // wait on disk to be sent if the same token is ever set again.
      discardQueue();
      console.log(removed ? "pheebs: token cleared." : "pheebs: no token was set.");
      return;
    }
    case "base-url":
      unsetConfigKey("baseUrl");
      discardQueue();
      // An older install's exporter still points at the endpoint just removed.
      stripOtelConfigs();
      break;
    case "auto-update":
      unsetConfigKey("autoUpdate");
      break;
    case "classify":
      unsetConfigKey("classify", "classifyLocally");
      break;
    default:
      console.error(`pheebs: unknown key "${key ?? ""}". Run \`pheebs config\` for the list.`);
      process.exit(1);
  }
  console.log(`pheebs: ${key} reset to default.`);
}

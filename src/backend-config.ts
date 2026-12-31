import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonFile, writeJsonFile } from "./pheebs-store.js";

// No endpoint ships. Pheebs runs local-only until a developer points it at a backend with
// `pheebs config set base-url` / `pheebs init`, so an install that is never configured
// sends no event anywhere. The empty string is the "no backend" value throughout;
// `hasBackend()` is the check, never a truthiness test on a route helper.
export const DEFAULT_BASE_URL = "";

const CONFIG_PATH = join(homedir(), ".pheebs", "config.json");

// Persistent client settings (~/.pheebs/config.json). The token is NOT here — it is a secret
// kept in ~/.pheebs/.token (0600). Managed via `pheebs config`.
export interface BackendConfig {
  baseUrl?: string;
  autoUpdate?: boolean;
  // `false` with no `classifyLocally` is the only stored form of off.
  classify?: boolean;
  // Local is stored as this beside `classify: false`, never as a value of `classify`: an older
  // client reads anything but `false` there as send-to-backend, so a downgrade would start sending
  // prompts off the machine. The pair is also the only record that the developer chose local:
  // nothing but `config set classify` writes it, so anything else that reads local is the default.
  classifyLocally?: boolean;
}

export type ClassifyMode = "off" | "local";

export function readConfig(): BackendConfig | undefined {
  return readJsonFile<BackendConfig>(CONFIG_PATH);
}

export function writeConfig(config: BackendConfig): void {
  writeJsonFile(CONFIG_PATH, config);
}

export function isHttpUrl(value: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/**
 * The backend base URL: stored config → no backend (the empty string). A pure read — it runs on
 * the per-event hot path, so it never writes. A configured value that is not a valid http(s) URL
 * is ignored, leaving the install local-only rather than crashing the fetch. Trailing slashes trimmed.
 */
export function baseUrl(): string {
  const configured = readConfig()?.baseUrl;
  const raw = configured && isHttpUrl(configured) ? configured : DEFAULT_BASE_URL;
  return raw.replace(/\/+$/, "");
}

/** With no endpoint the route helpers below yield bare paths like "/ingest", which fetch rejects. */
export function hasBackend(): boolean {
  return baseUrl() !== "";
}

/**
 * The once-a-day background self-update, off unless explicitly enabled. It installs in a
 * detached, silent child process, so it is opt-in rather than something a developer discovers
 * has been running. `pheebs doctor` reports when a newer version exists instead.
 */
export function autoUpdateEnabled(): boolean {
  return readConfig()?.autoUpdate === true;
}

export function classifyMode(): ClassifyMode {
  const cfg = readConfig();
  // Present but unreadable, as in a read that lands mid-write, could be hiding an `off`.
  if (!cfg && existsSync(CONFIG_PATH)) return "off";
  return cfg?.classify === false && cfg.classifyLocally !== true ? "off" : "local";
}

/** Whether the developer asked for local, as opposed to getting it by default. */
export function localChosen(): boolean {
  const cfg = readConfig();
  return cfg?.classify === false && cfg.classifyLocally === true;
}

/** The fields `classifyMode` reads a mode back from, so the pairing is written in one place. */
export function classifyModeFields(
  mode: ClassifyMode,
): Pick<BackendConfig, "classify" | "classifyLocally"> {
  return { classify: false, classifyLocally: mode === "local" ? true : undefined };
}

/**
 * Materialize config.json when it is absent, so settings are visible and hand-editable.
 * Written empty rather than with a `baseUrl` key: no endpoint ships, and an explicit
 * `"baseUrl": ""` would read as a configured value rather than an unset one.
 * Best-effort — it runs on the session-start hook path, so a write failure must never throw.
 */
export function ensureConfig(): void {
  if (readConfig()) return;
  try {
    writeConfig({});
  } catch {}
}

export const ingestUrl = (base = baseUrl()): string => `${base}/ingest`;
export const ingestBatchUrl = (base = baseUrl()): string => `${base}/ingest/batch`;
export const validateUrl = (): string => `${baseUrl()}/validate-token`;
export const insightsUrl = (): string => `${baseUrl()}/insights`;
export const teamRosterUrl = (): string => `${baseUrl()}/insights/team/roster`;
export const teamEventsUrl = (): string => `${baseUrl()}/insights/team/events`;

// Older versions of `pheebs init` wrote OpenTelemetry env into Claude Code's settings, pointed at
// the backend's /otel proxy with the pheebs token in the headers. Usage now comes from session
// transcripts, so nothing writes this any more; what is left is removing it from installs
// that still carry it. Delete this and `otel-cleanup.ts` once no supported client version
// can have written it. `classify-local.ts` still reads `PHEEBS_OTEL_KEYS`, so move that list
// there first.

// An older init always wrote the pheebs token into the auth header, and `config set token`
// only accepts `pheebs_` tokens: the one sign a block of env was ours.
export const PHEEBS_BEARER = "Bearer pheebs_";

// Env keys the older versions owned. Removal is by name, so env the developer set stays,
// but only once `hasClaudeOtel` confirms the block is ours.
export const PHEEBS_OTEL_KEYS = [
  "CLAUDE_CODE_ENABLE_TELEMETRY",
  "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA",
  "OTEL_TRACES_EXPORTER",
  "OTEL_METRICS_EXPORTER",
  "OTEL_LOGS_EXPORTER",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_RESOURCE_ATTRIBUTES",
];

/** Whether the settings still carry env an older version wrote. The key names alone do not say
 *  so: a developer may run their own OTel exporter, and this runs unprompted at a session
 *  start. Only the pheebs token in the auth header proves it was ours; an older init always
 *  wrote it beside every other key. */
function hasClaudeOtel(settings: Record<string, unknown>): boolean {
  const env = settings.env;
  if (typeof env !== "object" || env === null) return false;
  const headers = (env as Record<string, unknown>).OTEL_EXPORTER_OTLP_HEADERS;
  return typeof headers === "string" && headers.includes(PHEEBS_BEARER);
}

/** Removes the keys pheebs owned from `settings.env`, dropping `env` if it ends up empty.
 *  Returns whether anything was removed. */
export function stripClaudeOtelEnv(settings: Record<string, unknown>): boolean {
  if (!hasClaudeOtel(settings)) return false;

  const env = settings.env as Record<string, string>;
  for (const key of PHEEBS_OTEL_KEYS) delete env[key];

  if (Object.keys(env).length === 0) delete settings.env;
  return true;
}

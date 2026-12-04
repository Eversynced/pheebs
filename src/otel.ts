// Older versions of `pheebs init` wrote OpenTelemetry env into Claude Code's settings, pointed at
// the backend's /otel proxy with the pheebs token in the headers. Usage now comes from session
// transcripts, so nothing writes this any more; what is left is removing it from installs
// that still carry it. Delete this and `otel-cleanup.ts` once no supported client version
// can have written it.

// Static env keys the older versions owned. Removal is exact, so env the developer set stays.
const CLAUDE_OTEL_BASE_KEYS = [
  "CLAUDE_CODE_ENABLE_TELEMETRY",
  "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA",
  "OTEL_TRACES_EXPORTER",
  "OTEL_METRICS_EXPORTER",
  "OTEL_LOGS_EXPORTER",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE",
];

export const PHEEBS_OTEL_KEYS = [
  ...CLAUDE_OTEL_BASE_KEYS,
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_RESOURCE_ATTRIBUTES",
];

/** Whether the settings still carry env an older version wrote. */
export function hasClaudeOtel(settings: Record<string, unknown>): boolean {
  const env = settings.env as Record<string, string> | undefined;
  return env !== undefined && PHEEBS_OTEL_KEYS.some((key) => key in env);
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

import { baseUrl, hasBackend } from "./backend-config.js";
import { resolveLogPath } from "./config.js";
import { getDeveloperHandle } from "./developer-id.js";
import { appendLocalLogEntry, type LogEntry } from "./logger.js";
import { endpointKey } from "./outbox.js";
import { readStoredToken } from "./token.js";
import { collectUsage } from "./usage-collect.js";
import { PHEEBS_VERSION } from "./version.js";

/**
 * Names the sessions recorded while nothing is sent anywhere. It is no address, so it never equals
 * a backend's `endpointKey`, and the flusher skips these records the way it skips another backend's.
 */
export const LOCAL_ENDPOINT = "local";

/**
 * The key a hook records a session under: the backend's when events are sent there, since only
 * then does the flusher read the transcript, and `local` otherwise, for `readLocalUsage`.
 */
export function usageEndpoint(): string {
  return hasBackend() && readStoredToken() ? endpointKey(baseUrl()) : LOCAL_ENDPOINT;
}

/**
 * Runs from the report, never from a hook. An event whose id the log already holds is skipped: the state is rebuilt from
 * nothing after a switch between a backend and none, and the same transcript then names the same
 * events again.
 */
export async function readLocalUsage(rows: readonly unknown[]): Promise<number> {
  const seen = new Set<string>();
  for (const row of rows) {
    const id = (row as { event_id?: unknown } | null)?.event_id;
    if (typeof id === "string") seen.add(id);
  }
  let written = 0;
  await collectUsage({
    endpoint: LOCAL_ENDPOINT,
    version: PHEEBS_VERSION,
    deliver: (event) => {
      const entry = event as LogEntry;
      if (seen.has(entry.event_id as string)) return;
      appendLocalLogEntry(
        { ...entry, developer: getDeveloperHandle(entry.session_id) },
        { codebaseId: entry.codebase, logPath: resolveLogPath() },
      );
      written += 1;
    },
  });
  return written;
}

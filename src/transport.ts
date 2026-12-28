import type { LogEntry } from "./logger.js";
import { DebugTransport } from "./transports/debug.js";
import { HttpTransport } from "./transports/http.js";

// The seam for event ingest: swapping the transport swaps the backend.
export interface RemoteTransport {
  send(entry: LogEntry): void;
}

export function getTransport(): RemoteTransport {
  if (process.env.PHEEBS_DEBUG) {
    return new DebugTransport();
  }
  return new HttpTransport();
}

import type { LogEntry } from "../logger.js";
import type { RemoteTransport } from "../transport.js";

// In debug mode events are not sent. They are still captured in the local JSONL log.
export class DebugTransport implements RemoteTransport {
  send(_entry: LogEntry): void {}
}

import { createWriteStream, type WriteStream } from "node:fs";
import type { BrokerInvocationLogEntry } from "./brokerProvider.js";

// A separate stream owns asynchronous pipe errors; logging never owns fd 2.
let sink: WriteStream | undefined;
let disabled = false;
export function writeBrokerDiagnostic(entry: BrokerInvocationLogEntry): void {
  if (disabled) return;
  try {
    sink ??= createWriteStream("/dev/stderr", { fd: 2, autoClose: false });
    if (sink.listenerCount("error") === 0) {
      sink.on("error", () => { disabled = true; });
    }
    if (sink.writableLength > 16384) return;
    const { event, traceId, elapsedMs, budgetMs, status, code } = entry;
    const line = JSON.stringify({ event, traceId, elapsedMs, budgetMs, status, code });
    if (line.length > 4096) return;
    sink.write(line + "\n", error => { if (error) disabled = true; });
  } catch { disabled = true; }
}

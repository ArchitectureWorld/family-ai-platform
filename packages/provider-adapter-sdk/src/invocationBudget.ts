import { createHash } from "node:crypto";

/** End-to-end budget includes admission, execution, cleanup and result return. */
export const CHAT_INVOCATION_TOTAL_MS = 120000;

export function brokerExecutionBudget(totalMs: number, configuredGraceMs: number) {
  if (!Number.isInteger(totalMs) || totalMs < 1 || totalMs > 300000 ||
      !Number.isInteger(configuredGraceMs) || configuredGraceMs < 0 || configuredGraceMs > 5000) {
    throw new Error("INVALID_INVOCATION_BUDGET");
  }
  const reserve = Math.min(2000, Math.max(1, Math.floor(totalMs / 4)));
  const terminationGraceMs = Math.min(configuredGraceMs, Math.floor(reserve / 2));
  return {
    executionMs: totalMs - reserve,
    terminationGraceMs,
    returnMarginMs: reserve - terminationGraceMs
  };
}

/** Diagnostic correlation only; never an authentication or session credential. */
export function invocationTraceId(invocationRef: string, correlationRef: string) {
  return "trace:" + createHash("sha256")
    .update("broker-invocation:v1\0" + invocationRef + "\0" + correlationRef)
    .digest("hex").slice(0, 32);
}

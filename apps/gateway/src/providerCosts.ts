import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { z } from "zod";

export interface ProviderCostsConfig { filePath: string; familyRef: string }
const timestamp = z.string().datetime();
const amount = z.object({ value: z.number().finite().min(-1e12).max(1e12), currency: z.enum(["USD", "CNY"]) });
const accountSchema = z.object({
  accountId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  displayName: z.string().min(1).max(80).regex(/^[\p{L}\p{N} _().+\-]+$/u),
  provider: z.enum(["openai", "deepseek", "openrouter"]),
  status: z.enum(["ready", "not_configured", "unavailable", "permission_required"]),
  remainingCredit: amount.nullable(),
  monthlySpend: amount.extend({periodStart: timestamp, periodEnd: timestamp}).nullable(),
  collectedAt: timestamp.nullable(),
  problemCode: z.enum(["credentials_missing", "permission_required", "upstream_unavailable", "invalid_response"]).nullable()
}).refine(account => account.status === "ready"
  ? account.collectedAt !== null && account.problemCode === null && (account.remainingCredit !== null || account.monthlySpend !== null)
  : account.remainingCredit === null && account.monthlySpend === null && account.collectedAt === null && account.problemCode !== null)
  .refine(account => account.provider !== "openai" || account.remainingCredit === null)
  .refine(account => !account.monthlySpend || Date.parse(account.monthlySpend.periodStart) < Date.parse(account.monthlySpend.periodEnd));
const snapshotSchema = z.object({protocolVersion: z.literal(1), sampledAt: timestamp, accounts: z.array(accountSchema).max(32)})
  .refine(snapshot => new Set(snapshot.accounts.map(account => account.accountId)).size === snapshot.accounts.length);
const MAX_BYTES = 64 * 1024;
const TTL_MS = 15 * 60 * 1000;
const FUTURE_TOLERANCE_MS = 5_000;
function empty(sourceState: "unavailable" | "not_configured") {
  return {protocolVersion: 1 as const, sourceState, sampledAt: null, accounts: []};
}

/** This is a read-only admin projection, never a credential source or chat input. */
export async function readProviderCosts(config: ProviderCostsConfig | undefined, now: Date) {
  if (!config) return empty("not_configured");
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(config.filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES || (stat.mode & 0o077) !== 0 ||
        typeof process.getuid !== "function" || stat.uid !== process.getuid()) return empty("unavailable");
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const read = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (read.bytesRead === 0) break;
      bytes += read.bytesRead;
    }
    if (bytes > MAX_BYTES) return empty("unavailable");
    const parsed = snapshotSchema.safeParse(JSON.parse(buffer.subarray(0, bytes).toString("utf8")));
    if (!parsed.success) return empty("unavailable");
    const snapshot = parsed.data;
    const times = [snapshot.sampledAt, ...snapshot.accounts.flatMap(account => account.collectedAt ? [account.collectedAt] : [])].map(Date.parse);
    if (times.some(time => time > now.getTime() + FUTURE_TOLERANCE_MS)) return empty("unavailable");
    const stale = times.some(time => now.getTime() - time > TTL_MS);
    return {...snapshot, sourceState: stale ? "stale" as const : "ready" as const};
  } catch {
    return empty("unavailable");
  } finally {
    await handle?.close().catch(() => {});
  }
}

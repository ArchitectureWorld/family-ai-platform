import { mkdtempSync, rmSync, writeFileSync, symlinkSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildGatewayApp } from "../src/app.js";
import { readProviderCosts } from "../src/providerCosts.js";
import { loadGatewayConfig } from "../src/config.js";
const now = new Date("2026-11-17T08:00:00Z");
const deviceToken = "provider-cost-test-bootstrap-long-enough";
const sample = () => ({ protocolVersion: 1, sampledAt: now.toISOString(), accounts: [{
  accountId: "openai-main", displayName: "OpenAI 家庭账户", provider: "openai", status: "ready",
  remainingCredit: null, monthlySpend: { value: 12.34, currency: "USD", periodStart: "2026-11-01T00:00:00.000Z", periodEnd: "2026-11-17T08:00:00.000Z" },
  collectedAt: now.toISOString(), problemCode: null
}] });
type Entry = {entrySessionRef: string; token: string};
const headers = (e: Entry) => ({authorization: `Bearer ${e.token}`, "x-entry-session-ref": e.entrySessionRef});
describe("provider account costs are a bounded admin-only projection", () => {
  let directory: string; let app: Awaited<ReturnType<typeof buildGatewayApp>>; let admin: Entry; let personal: Entry;
  let config: {filePath: string; familyRef: string};
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "provider-costs-"));
    config = {filePath: join(directory, "snapshot.json"), familyRef: "family:unbound"};
    app = await buildGatewayApp({databasePath: join(directory, "gateway.sqlite"), databaseOpenRequest: {intent: "test-create-or-existing", simulate: "migrate-create-or-existing"}, deviceToken, mode: "test", now: () => now, providerCosts: config});
    const response = await app.inject({method: "POST", url: "/api/v1/onboarding/family", headers: {authorization: `Bearer ${deviceToken}`, "x-device-ref": "device:test"}, payload: {familyName: "测试家庭", ownerName: "管理员", deviceName: "浏览器"}});
    expect(response.statusCode).toBe(201);
    admin = response.json().entries.admin; personal = response.json().entries.personal; config.familyRef = response.json().family.familyRef;
    writeFileSync(config.filePath, JSON.stringify(sample()), {mode: 0o600});
  });
  afterEach(async () => { await app?.close(); rmSync(directory, {recursive: true, force: true}); });
  const read = () => app.inject({method: "GET", url: "/api/v1/admin/provider-costs", headers: headers(admin)});
  it("returns monthly spend without pretending it is remaining credit", async () => {
    const response = await read(); expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({...sample(), sourceState: "ready"});
    expect(response.headers["cache-control"]).toBe("no-store");
  });
  it("denies unauthenticated and personal sessions before touching the source", async () => {
    Object.defineProperty(config, "filePath", {get() {throw Error("SECRET_SOURCE_READ");}});
    expect((await app.inject({method:"GET",url:"/api/v1/admin/provider-costs"})).statusCode).toBe(401);
    expect((await app.inject({method:"GET",url:"/api/v1/admin/provider-costs",headers:headers(personal)})).statusCode).toBe(403);
  });
  it("denies another family before touching the source", async () => {
    config.familyRef = "family:another"; Object.defineProperty(config, "filePath", {get() {throw Error("SECRET_SOURCE_READ");}});
    const response = await read(); expect(response.statusCode).toBe(403); expect(response.body).not.toContain("SECRET_SOURCE_READ");
  });
  it("strips unknown and raw fields at every level", async () => {
    const value = sample(); Object.assign(value, {secret: "SECRET"}); Object.assign(value.accounts[0]!, {key: "SECRET", rawError: "SECRET"}); Object.assign(value.accounts[0]!.monthlySpend, {raw: "SECRET"});
    writeFileSync(config.filePath, JSON.stringify(value)); const response = await read(); expect(response.json()).toEqual({...sample(), sourceState:"ready"}); expect(response.body).not.toContain("SECRET");
  });
  it("marks older account data stale even when snapshot was rewritten recently", async () => {
    const value = sample(); value.accounts[0]!.collectedAt = "2026-11-17T07:00:00.000Z"; writeFileSync(config.filePath, JSON.stringify(value));
    expect((await read()).json().sourceState).toBe("stale");
  });
  it.each(["future", "nan", "duplicate", "inconsistent", "huge", "symlink"])("fails closed for %s data", async kind => {
    const value = sample();
    if (kind === "future") value.sampledAt = "2026-11-18T00:00:00.000Z";
    if (kind === "nan") (value.accounts[0]!.monthlySpend as any).value = "NaN";
    if (kind === "duplicate") value.accounts.push(value.accounts[0]!);
    if (kind === "inconsistent") value.accounts[0]!.monthlySpend = null as any;
    writeFileSync(config.filePath, kind === "huge" ? " ".repeat(65537) : JSON.stringify(value));
    if (kind === "symlink") { const target = config.filePath; config.filePath += ".link"; symlinkSync(target, config.filePath); }
    expect((await read()).json()).toEqual({protocolVersion:1, sourceState:"unavailable", sampledAt:null, accounts:[]});
  });
  it("rejects a billing cache exposed to other local users", async () => {
    chmodSync(config.filePath, 0o644);
    expect((await read()).json()).toEqual({protocolVersion: 1, sourceState: "unavailable", sampledAt: null, accounts: []});
  });
  it("shows unavailable rather than zero for a missing source", async () => {
    rmSync(config.filePath); expect((await read()).json().sourceState).toBe("unavailable");
  });
});
describe("provider-cost configuration", () => {
  it("returns explicit not configured with no source", async () => {
    expect(await readProviderCosts(undefined, now)).toEqual({protocolVersion: 1, sourceState: "not_configured", sampledAt: null, accounts: []});
  });
  it("accepts a complete bound source configuration", () => {
    expect(loadGatewayConfig({GATEWAY_DEVICE_TOKEN: deviceToken, GATEWAY_MODE: "test", FAMILY_AI_PROVIDER_COSTS_FILE: "/tmp/provider-costs.json", FAMILY_AI_PROVIDER_COSTS_FAMILY_REF: "family:test"}).providerCosts).toEqual({filePath: "/tmp/provider-costs.json", familyRef: "family:test"});
  });
  it("fails closed when file and family are not configured together", () => {
    expect(() => loadGatewayConfig({GATEWAY_DEVICE_TOKEN: deviceToken, GATEWAY_MODE: "test", FAMILY_AI_PROVIDER_COSTS_FILE: "/tmp/costs.json"})).toThrow(/Provider costs/);
    expect(() => loadGatewayConfig({GATEWAY_DEVICE_TOKEN: deviceToken, GATEWAY_MODE: "test", FAMILY_AI_PROVIDER_COSTS_FILE: "relative.json", FAMILY_AI_PROVIDER_COSTS_FAMILY_REF: "family:test"})).toThrow(/Provider costs/);
  });
});

import { pathToFileURL, fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it, vi, afterEach } from "vitest";
const directory = fileURLToPath(new URL("../admin-public/", import.meta.url));
const moduleUrl = pathToFileURL(join(directory, "admin-provider-costs.js")).href;
const apiUrl = pathToFileURL(join(directory, "admin-api.js")).href;
const now = new Date("2026-11-17T08:00:00Z");
const snapshot = () => ({ protocolVersion: 1, sourceState: "ready", sampledAt: now.toISOString(), accounts: [{
  accountId: "openai-family", displayName: "家庭 OpenAI", provider: "openai", status: "ready",
  remainingCredit: null, monthlySpend: { value: 12.34, currency: "USD", periodStart: "2026-11-01T00:00:00Z", periodEnd: "2026-12-01T00:00:00Z" },
  collectedAt: now.toISOString(), problemCode: null
}] });
class Element extends EventTarget {
  children: Element[] = []; ownText = ""; className = ""; disabled = false;
  attributes = new Map<string, string>();
  constructor(readonly tagName: string) { super(); }
  set textContent(value: string) { this.ownText = value; this.children = []; }
  get textContent(): string { return this.ownText + this.children.map(child => child.textContent).join(" "); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  append(...nodes: Element[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Element[]) { this.children = nodes; this.ownText = ""; }
}
const documentRef = { createElement: (tag: string) => new Element(tag), hidden: false };
afterEach(() => vi.useRealTimers());

describe("provider cost admin display", () => {
  it("uses authenticated same-origin API and strips unknown secret fields", async () => {
    const { createAdminApi } = await import(apiUrl);
    const value = snapshot(); Object.assign(value.accounts[0]!, { token: "PRIVATE" });
    const fetchImpl = vi.fn(async () => ({ status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => value }));
    const api = createAdminApi({ cookieSession: true, fetchImpl });
    expect(await api.providerCosts()).toEqual(snapshot());
    expect(fetchImpl).toHaveBeenCalledWith("/api/v1/admin/provider-costs", expect.objectContaining({ method: "GET" }));
  });
  it("shows unknown balance distinctly from UTC monthly spend", async () => {
    const { createProviderCostsMonitor } = await import(moduleUrl);
    vi.useFakeTimers(); const root = new Element("section");
    const monitor = createProviderCostsMonitor({ root, api: { providerCosts: async () => snapshot() }, documentRef, now: () => now });
    await monitor.ready;
    for (const text of ["模型账户与额度", "剩余 Credit", "未知", "Monthly spend", "12.34", "USD", "UTC", "2026-11"]) expect(root.textContent).toContain(text);
    expect(root.textContent).not.toContain("0.00 USD"); monitor.destroy(); expect(root.textContent).toBe("");
  });
  it("identifies OpenAI organization-wide costs without claiming an invoice amount", async () => {
    const { createProviderCostsMonitor } = await import(moduleUrl);
    vi.useFakeTimers(); const root = new Element("section");
    const monitor = createProviderCostsMonitor({ root, api: { providerCosts: async () => snapshot() }, documentRef, now: () => now });
    await monitor.ready;
    expect(root.textContent).toContain("组织级 Costs");
    expect(root.textContent).toContain("不等同最终账单金额");
    monitor.destroy();
  });
  it("marks stale cached amounts and never presents them as current", async () => {
    const { createProviderCostsMonitor } = await import(moduleUrl);
    vi.useFakeTimers(); const root = new Element("section");
    const monitor = createProviderCostsMonitor({ root, api: { providerCosts: async () => ({ ...snapshot(), sourceState: "stale" }) }, documentRef, now: () => now });
    await monitor.ready; expect(root.textContent).toContain("已过期"); expect(root.textContent).toContain("上次记录"); monitor.destroy();
  });
  it("rejects malformed, duplicate and non-finite values, strips unknown fields", async () => {
    const { normalizeProviderCostsResponse } = await import(moduleUrl);
    const value = snapshot();
    expect(() => normalizeProviderCostsResponse({ ...value, accounts: [value.accounts[0], value.accounts[0]] })).toThrow();
    value.accounts[0]!.monthlySpend.value = Infinity;
    expect(() => normalizeProviderCostsResponse(value)).toThrow();
    value.accounts[0]!.monthlySpend.value = 0;
    Object.assign(value.accounts[0]!, { rawError: "private" });
    expect(JSON.stringify(normalizeProviderCostsResponse(value))).not.toContain("private");
  });
  it("rejects inconsistent account states, oversized amounts and invented OpenAI balance", async () => {
    const { normalizeProviderCostsResponse } = await import(moduleUrl);
    const variants = [
      { remainingCredit: { value: 5, currency: "USD" } },
      { problemCode: "credentials_missing" },
      { monthlySpend: { ...snapshot().accounts[0]!.monthlySpend, value: 1e13 } },
      { status: "unavailable", remainingCredit: null, monthlySpend: null, problemCode: "upstream_unavailable" },
      { status: "not_configured", collectedAt: null, remainingCredit: null, monthlySpend: null, problemCode: null }
    ];
    for (const change of variants) {
      const value = snapshot(); Object.assign(value.accounts[0]!, change);
      expect(() => normalizeProviderCostsResponse(value)).toThrow();
    }
  });
  it("shows the exact UTC spend cutoff instead of implying a complete day", async () => {
    const { createProviderCostsMonitor } = await import(moduleUrl);
    vi.useFakeTimers(); const root = new Element("section");
    const value = snapshot(); value.accounts[0]!.monthlySpend.periodEnd = "2026-11-17T08:23:45Z";
    const monitor = createProviderCostsMonitor({ root, api: { providerCosts: async () => value }, documentRef, now: () => now });
    await monitor.ready;
    expect(root.textContent).toContain("2026-11-17 08:23:45 UTC"); monitor.destroy();
  });
  it("does not call a cached prior-month period this month's spend across UTC midnight", async () => {
    const { createProviderCostsMonitor } = await import(moduleUrl);
    vi.useFakeTimers(); const root = new Element("section"); const value = snapshot();
    value.sampledAt = "2026-11-30T23:59:00Z";
    value.accounts[0]!.collectedAt = value.sampledAt;
    value.accounts[0]!.monthlySpend.periodEnd = value.sampledAt;
    const monitor = createProviderCostsMonitor({ root, api: { providerCosts: async () => value }, documentRef, now: () => new Date("2026-12-01T00:01:00Z") });
    await monitor.ready;
    expect(root.textContent).not.toContain("本月支出");
    expect(root.textContent).toContain("月度支出");
    expect(root.textContent).toContain("2026-11-30 23:59:00 UTC"); monitor.destroy();
  });
  it("refreshes only the cache every 30 seconds, aborts and clears on destruction", async () => {
    const { createProviderCostsMonitor } = await import(moduleUrl);
    vi.useFakeTimers(); const root = new Element("section"); const providerCosts = vi.fn(async () => snapshot());
    const monitor = createProviderCostsMonitor({ root, api: { providerCosts }, documentRef, now: () => now });
    await monitor.ready; await vi.advanceTimersByTimeAsync(30000); expect(providerCosts).toHaveBeenCalledTimes(2);
    monitor.destroy(); await vi.advanceTimersByTimeAsync(30000); expect(providerCosts).toHaveBeenCalledTimes(2); expect(root.textContent).toBe("");
  });
  it("stops polling on expired authorization without rendering raw errors", async () => {
    const { createProviderCostsMonitor } = await import(moduleUrl);
    vi.useFakeTimers(); const root = new Element("section"); const onAuthenticationError = vi.fn();
    const providerCosts = vi.fn(async () => { throw { status: 403, message: "SECRET" }; });
    const monitor = createProviderCostsMonitor({ root, api: { providerCosts }, documentRef, onAuthenticationError, now: () => now });
    await monitor.ready; expect(onAuthenticationError).toHaveBeenCalledOnce(); expect(root.textContent).not.toContain("SECRET");
    await vi.advanceTimersByTimeAsync(60000); expect(providerCosts).toHaveBeenCalledOnce(); monitor.destroy();
  });
  it("never fills missing configuration with zero balances", async () => {
    const { createProviderCostsMonitor } = await import(moduleUrl);
    vi.useFakeTimers(); const root = new Element("section");
    const monitor = createProviderCostsMonitor({ root, api: { providerCosts: async () => ({ protocolVersion: 1, sourceState: "not_configured", sampledAt: null, accounts: [] }) }, documentRef });
    await monitor.ready; expect(root.textContent).toContain("尚未接入"); expect(root.textContent).not.toContain("0.00 USD"); monitor.destroy();
  });
});

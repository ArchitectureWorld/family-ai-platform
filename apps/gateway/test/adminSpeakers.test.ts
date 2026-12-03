import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { readSpeakerMonitor } from "../src/speakerMonitor.js";
import { pathToFileURL, fileURLToPath } from "node:url";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
const directory = fileURLToPath(new URL("../admin-public/", import.meta.url));
const moduleUrl = pathToFileURL(join(directory, "admin-speakers.js")).href;
const apiUrl = pathToFileURL(join(directory, "admin-api.js")).href;
const now = new Date("2026-09-27T08:00:00Z");
const snapshot = () => ({ protocolVersion: 1, sourceState: "ready", sampledAt: now.toISOString(), speakers: [{
  speakerId: "112233aabbcc", displayName: "客厅 DIY", room: "客厅", board: "diy-n16r8",
  usbConnected: true, transport: "wifi", serviceState: "running", linkState: "connected", phase: "listening",
  runtimeUpdatedAt: now.toISOString(), firmware: "V4", volumePercent: 45,
  capabilities: { wifi: true, aec: false, duplex: false }, problemCode: null
}] });
class Element extends EventTarget {
  children: Element[] = [];
  ownText = "";
  className = "";
  attributes = new Map<string, string>();
  hidden = false;
  disabled = false;
  parentElement: Element | null = null;
  constructor(readonly tagName: string) { super(); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  querySelector(selector: string): Element | null { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector: string): Element[] {
    const match = selector.match(/^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/u);
    const result: Element[] = [];
    const visit = (node: Element) => {
      for (const child of node.children) {
        if (match ? (match[2] === undefined ? child.attributes.has(match[1]!) : child.getAttribute(match[1]!) === match[2]) : child.tagName === selector) result.push(child);
        visit(child);
      }
    };
    visit(this); return result;
  }
  contains(node: Element | null): boolean { return node === this || this.children.some(child => child.contains(node)); }
  focus() { if (!this.disabled && !this.hidden) documentRef.activeElement = this; }
  click() { if (!this.disabled) { this.focus(); this.dispatchEvent(new Event("click")); } }
  set textContent(value: string) { this.ownText = value; this.children = []; }
  get textContent(): string { return this.ownText + this.children.map(child => child.textContent).join(" "); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  append(...nodes: Element[]) { for (const node of nodes) { node.parentElement = this; this.children.push(node); } }
  replaceChildren(...nodes: Element[]) { for (const child of this.children) child.parentElement = null; this.children = []; this.append(...nodes); this.ownText = ""; }
}
const documentRef = { activeElement: null as Element | null, createElement: (tag: string) => new Element(tag) };
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
const temporaryDirectories: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  documentRef.activeElement = null;
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("speaker API and devices page", () => {
  it("uses the same-origin cookie API and removes unapproved response keys", async () => {
    const { createAdminApi } = await import(apiUrl);
    const value = snapshot(); Object.assign(value.speakers[0]!, { transcript: "PRIVATE" });
    const fetchImpl = vi.fn(async () => ({ status: 200, headers: new Headers({ "content-type": "application/json" }), json: async () => value }));
    const api = createAdminApi({ cookieSession: true, fetchImpl });
    expect(await api.speakers()).toEqual(snapshot());
    expect(fetchImpl).toHaveBeenCalledWith("/api/v1/admin/speakers", expect.objectContaining({ method: "GET" }));
    expect(fetchImpl.mock.calls[0]?.[1]).not.toHaveProperty("headers.Authorization");
  });

  it("renders independent USB, Wi-Fi, voice, capabilities and timestamps using text only", async () => {
    const { createSpeakerMonitor } = await import(moduleUrl);
    vi.useFakeTimers();
    const root = new Element("section");
    const monitor = createSpeakerMonitor({ root, api: { speakers: async () => snapshot() }, documentRef, now: () => now });
    await monitor.ready;
    for (const text of ["USB 已插入", "Wi-Fi 已连接", "正在聆听", "V4", "45%", "无 AEC", "半双工", "客厅", "2026"]) expect(root.textContent).toContain(text);
    expect(root.querySelector('[data-speaker-details="112233aabbcc"]')?.hidden).toBe(true);
    expect(root.querySelector('[data-speaker-toggle="112233aabbcc"]')?.tagName).toBe("button");
    monitor.destroy();
    expect(root.textContent).toBe("");
  });

  it("keeps device details collapsed by default and expands independently only on click", async () => {
    const { createSpeakerMonitor } = await import(moduleUrl);
    vi.useFakeTimers();
    const root = new Element("section");
    const value = snapshot();
    value.speakers.push({ ...value.speakers[0]!, speakerId: "aabbcc112233", displayName: "卧室 DIY", linkState: "disconnected" });
    const monitor = createSpeakerMonitor({ root, documentRef, api: { speakers: async () => value }, now: () => now });
    await monitor.ready;
    const toggle = root.querySelector('[data-speaker-toggle="112233aabbcc"]');
    const panel = root.querySelector('[data-speaker-details="112233aabbcc"]');
    expect(toggle?.tagName).toBe("button");
    expect(toggle?.textContent).toContain("客厅 DIY");
    expect(toggle?.querySelector("[data-status-dot]")?.getAttribute("data-status-dot")).toBe("working");
    expect(root.querySelector('[data-speaker-toggle="aabbcc112233"]')?.querySelector("[data-status-dot]")?.getAttribute("aria-label")).toBe("离线");
    expect(toggle?.getAttribute("aria-controls")).toBe("speaker-details-112233aabbcc");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(panel?.hidden).toBe(true);
    toggle?.dispatchEvent(new Event("mouseenter"));
    expect(panel?.hidden).toBe(true);
    toggle?.click();
    expect(root.querySelector('[data-speaker-details="112233aabbcc"]')?.hidden).toBe(false);
    expect(root.querySelector('[data-speaker-toggle="112233aabbcc"]')?.getAttribute("aria-expanded")).toBe("true");
    expect(root.querySelector('[data-speaker-details="aabbcc112233"]')?.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(root.querySelector('[data-speaker-details="112233aabbcc"]')?.hidden).toBe(false);
    expect(root.querySelector('[data-speaker-details="aabbcc112233"]')?.hidden).toBe(true);
    expect(documentRef.activeElement).toBe(root.querySelector('[data-speaker-toggle="112233aabbcc"]'));
    root.querySelector('[data-speaker-toggle="112233aabbcc"]')?.click();
    expect(root.querySelector('[data-speaker-details="112233aabbcc"]')?.hidden).toBe(true);
    monitor.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["listening", "connected", null, 0, "working"],
    ["processing", "connected", null, 0, "working"],
    ["speaking", "connected", null, 0, "working"],
    ["waiting_for_wake", "connected", null, 0, "idle"],
    ["stopped", "disconnected", null, 0, "offline"],
    ["unknown", "unknown", null, 0, "offline"],
    ["listening", "connected", "identity_mismatch", 0, "error"],
    ["processing", "connected", "upstream_unavailable", 0, "error"],
    ["reconnecting", "disconnected", "disconnected", 0, "offline"],
    ["stopped", "disconnected", "service_stopped", 0, "offline"],
    ["unknown", "unknown", "telemetry_stale", 0, "offline"],
    ["unknown", "unknown", "telemetry_unavailable", 0, "offline"],
    ["listening", "connected", "identity_mismatch", 30001, "offline"]
  ])("projects device %s/%s problem %s age %i as %s", async (phase, linkState, problemCode, age, state) => {
    const { createSpeakerMonitor } = await import(moduleUrl);
    vi.useFakeTimers();
    const value = snapshot();
    Object.assign(value.speakers[0]!, { phase, linkState, problemCode });
    const root = new Element("section");
    const monitor = createSpeakerMonitor({ root, documentRef, api: { speakers: async () => value }, now: () => new Date(now.getTime() + Number(age)) });
    await monitor.ready;
    const dot = root.querySelector('[data-speaker-toggle="112233aabbcc"]')?.querySelector("[data-status-dot]");
    expect(dot?.getAttribute("data-status-dot")).toBe(state);
    expect(dot?.getAttribute("aria-label")).toBeTruthy();
    expect(dot?.getAttribute("title")).toBe(dot?.getAttribute("aria-label"));
    expect(root.querySelector('[data-speaker-details="112233aabbcc"]')?.hidden).toBe(true);
    monitor.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps untouched details collapsed across automatic refresh", async () => {
    const { createSpeakerMonitor } = await import(moduleUrl);
    vi.useFakeTimers();
    const root = new Element("section");
    const monitor = createSpeakerMonitor({ root, documentRef, api: { speakers: async () => snapshot() }, now: () => now });
    await monitor.ready;
    await vi.advanceTimersByTimeAsync(10000);
    expect(root.querySelector('[data-speaker-details="112233aabbcc"]')?.hidden).toBe(true);
    expect(root.querySelector('[data-speaker-toggle="112233aabbcc"]')?.getAttribute("aria-expanded")).toBe("false");
    monitor.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refreshes every five seconds and never overlaps or keeps green data after TTL while a request hangs", async () => {
    const { createSpeakerMonitor } = await import(moduleUrl);
    vi.useFakeTimers(); vi.setSystemTime(now);
    let calls = 0;
    const root = new Element("section");
    const monitor = createSpeakerMonitor({ root, documentRef, api: { speakers: async () => {
      if (++calls === 1) return snapshot();
      return new Promise(() => {});
    } } });
    await monitor.ready;
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(30000);
    expect(calls).toBe(2);
    expect(root.textContent).toContain("采集已过期");
    expect(root.querySelector('[data-speaker-toggle="112233aabbcc"]')?.querySelector("[data-status-dot]")?.getAttribute("aria-label")).toBe("状态未知");
    expect(root.textContent).not.toContain("Wi-Fi 已连接");
    expect(root.textContent).not.toContain("正在聆听");
    monitor.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("destroys polling on exit and ignores the late response", async () => {
    const { createSpeakerMonitor } = await import(moduleUrl);
    vi.useFakeTimers();
    let resolve!: (value: unknown) => void;
    const root = new Element("section");
    const monitor = createSpeakerMonitor({ root, documentRef, api: { speakers: () => new Promise(done => { resolve = done; }) } });
    monitor.destroy(); resolve(snapshot()); await monitor.ready;
    expect(root.textContent).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([401, 403])("clears previous data and stops polling on authorization error %i", async status => {
    const { createSpeakerMonitor } = await import(moduleUrl);
    vi.useFakeTimers();
    let calls = 0;
    const onAuthenticationError = vi.fn();
    const root = new Element("section");
    const monitor = createSpeakerMonitor({ root, documentRef, now: () => now, onAuthenticationError, api: { speakers: async () => {
      if (++calls === 1) return snapshot();
      throw Object.assign(new Error("PRIVATE_ERROR"), { status });
    } } });
    await monitor.ready; await vi.advanceTimersByTimeAsync(5000); await flush();
    expect(root.textContent).not.toContain("客厅 DIY");
    expect(root.textContent).not.toContain("PRIVATE_ERROR");
    expect(root.textContent).toContain("管理员授权已失效");
    expect(onAuthenticationError).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    monitor.destroy();
  });

  it.each([
    ["identity_mismatch", "设备身份不匹配"],
    ["telemetry_stale", "运行状态已过期"]
  ])("keeps the collector fault %s visible while suppressing active state without a heartbeat", async (problemCode, label) => {
    const { createSpeakerMonitor } = await import(moduleUrl);
    vi.useFakeTimers();
    const root = new Element("section");
    const value = snapshot();
    Object.assign(value.speakers[0]!, { runtimeUpdatedAt: null, problemCode, linkState: "unknown", phase: "unknown" });
    const directory = mkdtempSync(join(tmpdir(), "speaker-fault-projection-"));
    temporaryDirectories.push(directory);
    const config = { filePath: join(directory, "snapshot.json"), familyRef: "family:test" };
    writeFileSync(config.filePath, JSON.stringify(value));
    const monitor = createSpeakerMonitor({ root, documentRef, now: () => now,
      api: { speakers: () => readSpeakerMonitor(config, now) } });
    await monitor.ready;
    expect(root.textContent).toContain(label);
    expect(root.textContent).not.toContain("运行状态暂不可用");
    expect(root.textContent).not.toContain("Wi-Fi 已连接");
    expect(root.textContent).not.toContain("运行中");
    monitor.destroy();
  });

  it.each(["stale", "unavailable", "not_configured"])("renders explicit source state %s without active voice or green connection", async sourceState => {
    const { createSpeakerMonitor } = await import(moduleUrl);
    vi.useFakeTimers();
    const root = new Element("section");
    const value = { ...snapshot(), sourceState };
    if (sourceState !== "stale") { value.speakers = []; value.sampledAt = null as unknown as string; }
    const monitor = createSpeakerMonitor({ root, documentRef, now: () => now, api: { speakers: async () => value } });
    await monitor.ready;
    expect(root.textContent).toContain({ stale: "采集已过期", unavailable: "暂时无法获取", not_configured: "尚未配置" }[sourceState]!);
    expect(root.textContent).not.toContain("Wi-Fi 已连接");
    expect(root.textContent).not.toContain("正在聆听");
    monitor.destroy();
  });
});

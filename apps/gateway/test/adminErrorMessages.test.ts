import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
const adminPublic = fileURLToPath(new URL("../admin-public/", import.meta.url));

describe("Admin pairing error guidance", () => {
  it.each([
    ["PAIRING_TARGET_INACTIVE", "请先为该成员分配可用的个人助理，再生成配对码。"],
    ["PAIRING_INVALID", "配对入口的 HTTPS 配置有误，请检查成员入口配置后重新生成配对码。"],
    ["ADMIN_PAIRING_ORIGIN_INVALID", "成员入口链接配置有误，请检查 HTTPS 入口地址后重试。"]
  ])("explains %s without exposing error details", (code, expected) => {
    const source = readFileSync(join(adminPublic, "admin.js"), "utf8");
    const body = source.slice(source.indexOf("function errorText(error) {"), source.indexOf("function renderFamilySetup"));
    class AdminApiError extends Error { constructor(readonly code: string) { super("private /srv/provider"); } }
    const errorText = new Function("AdminApiError", `${body}; return errorText;`)(AdminApiError);
    expect(errorText(new AdminApiError(code))).toBe(expected);
    if (code === "ADMIN_PAIRING_ORIGIN_INVALID") expect(errorText(new Error(code))).toBe(expected);
    expect(errorText(new Error("private /srv/provider"))).toBe("暂时无法完成操作，请稍后重试。");
  });
});

it("replaces pending pairing content with an actionable error and usable retry and close controls", async () => {
  const source = readFileSync(join(adminPublic, "admin.js"), "utf8");
  const body = source.slice(source.indexOf("async function openPairing(api, member) {"), source.indexOf("async function renderManagement"));
  class Node {
    children: Node[] = [];
    listeners = new Map<string, () => void>();
    constructor(readonly name: string, readonly options: { text?: string; attributes?: Record<string, string> } = {}) {}
    append(...nodes: Node[]) { this.children.push(...nodes); }
    replaceChildren(...nodes: Node[]) { this.children = nodes; }
    addEventListener(event: string, callback: () => void) { this.listeners.set(event, callback); }
    get textContent(): string { return (this.options.text ?? "") + this.children.map(child => child.textContent).join(""); }
  }
  let dialog: Node | undefined;
  let closeCount = 0;
  let createCount = 0;
  const openPairing = new Function("element", "openDialog", "closePairingDialog", "errorText", `let activePairingDialog = null; ${body}; return openPairing;`)(
    (name: string, options: ConstructorParameters<typeof Node>[1]) => new Node(name, options),
    (node: Node) => { dialog = node; },
    () => { closeCount += 1; },
    () => "请先为该成员分配可用的个人助理，再生成配对码。"
  );
  const api = { createPairing: async () => { createCount += 1; throw new Error("PAIRING_TARGET_INACTIVE"); } };
  await openPairing(api, { personRef: "person:alice", displayName: "Alice" });
  expect(dialog?.textContent).not.toContain("正在生成");
  expect(dialog?.textContent).toContain("请先为该成员分配可用的个人助理");
  const controls = dialog!.children[0]!.children;
  const close = controls.find(node => node.options.text === "关闭");
  const retry = controls.find(node => node.options.text === "重试生成配对码");
  expect(close?.listeners.has("click")).toBe(true);
  expect(retry?.listeners.has("click")).toBe(true);
  await retry?.listeners.get("click")?.();
  expect(createCount).toBe(2);
  close?.listeners.get("click")?.();
  expect(closeCount).toBe(3);
});

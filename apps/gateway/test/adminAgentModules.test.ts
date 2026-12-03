import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const adminPublic = fileURLToPath(new URL("../admin-public/", import.meta.url));
const agentsModuleUrl = pathToFileURL(join(adminPublic, "admin-agents.js")).href;
const apiModuleUrl = pathToFileURL(join(adminPublic, "admin-api.js")).href;
const token = `${"A".repeat(42)}A`;

async function agentsModule() {
  return import(`${agentsModuleUrl}?test=${Date.now()}-${Math.random()}`);
}

async function apiModule() {
  return import(`${apiModuleUrl}?test=${Date.now()}-${Math.random()}`);
}

class TestElement extends EventTarget {
  readonly children: TestElement[] = [];
  readonly attributes = new Map<string, string>();
  parentElement: TestElement | null = null;
  value = "";
  disabled = false;
  hidden = false;
  selected = false;
  private text = "";

  constructor(
    readonly tagName: string,
    readonly ownerDocument: TestDocument
  ) {
    super();
  }

  get textContent() {
    return this.children.length > 0
      ? this.children.map((child) => child.textContent).join("")
      : this.text;
  }

  set textContent(value: string) {
    this.replaceChildren();
    this.text = String(value ?? "");
  }

  get options() {
    return this.children.filter((child) => child.tagName === "option");
  }

  append(...nodes: TestElement[]) {
    for (const node of nodes) {
      node.parentElement?.removeChild(node);
      node.parentElement = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: TestElement[]) {
    for (const child of this.children) child.parentElement = null;
    this.children.splice(0);
    this.text = "";
    this.append(...nodes);
  }

  removeChild(node: TestElement) {
    const index = this.children.indexOf(node);
    if (index >= 0) this.children.splice(index, 1);
    node.parentElement = null;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === "value") this.value = value;
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  querySelector(selector: string): TestElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): TestElement[] {
    const attributeSelector = selector.match(
      /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/u
    );
    const matches = (node: TestElement) =>
      attributeSelector !== null
        ? attributeSelector[2] === undefined
          ? node.attributes.has(attributeSelector[1]!)
          : node.attributes.get(attributeSelector[1]!) === attributeSelector[2]
        : node.tagName === selector.toLowerCase();
    const result: TestElement[] = [];
    const visit = (node: TestElement) => {
      for (const child of node.children) {
        if (matches(child)) result.push(child);
        visit(child);
      }
    };
    visit(this);
    return result;
  }

  contains(node: TestElement | null): boolean {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  private isHiddenFromView(): boolean {
    let current: TestElement | null = this;
    while (current !== null) {
      if (current.hidden) return true;
      current = current.parentElement;
    }
    return false;
  }

  focus() {
    if (!this.disabled && !this.isHiddenFromView()) {
      this.ownerDocument.activeElement = this;
    }
  }

  keydown(key: string) {
    const event = new Event("keydown", { cancelable: true });
    Object.defineProperty(event, "key", { value: key });
    this.dispatchEvent(event);
    return event;
  }

  click() {
    if (!this.disabled) {
      this.focus();
      this.dispatchEvent(new Event("click", { cancelable: true }));
    }
  }
}

class TestDocument {
  activeElement: TestElement | null = null;

  createElement(tagName: string) {
    return new TestElement(tagName.toLowerCase(), this);
  }
}

const catalog = {
  protocolVersion: 1,
  agents: [
    {
      agentRef: "agent:hermes-jarvis",
      displayName: "家庭管家",
      system: true,
      runtime: "available",
      runtimeLabel: "可用"
    },
    {
      agentRef: "agent:hermes-zzh",
      displayName: "助理甲",
      system: false,
      runtime: "available",
      runtimeLabel: "可用"
    },
    {
      agentRef: "agent:hermes-nsy",
      displayName: "助理乙",
      system: false,
      runtime: "unavailable",
      runtimeLabel: "不可用"
    }
  ]
};

const rawCatalog = {
  protocolVersion: 1,
  agents: catalog.agents.map((agent) => ({
    agentRef: agent.agentRef,
    displayName: agent.displayName,
    status: agent.runtime === "available" ? "idle" : "problem",
    statusLabel: agent.runtime === "available" ? "空闲" : "有问题",
    activeTurnCount: 0,
    lastCheckedAt: "2026-07-28T10:00:00.000Z",
    publicProblem: agent.runtime === "available"
      ? null
      : "Agent 当前无法连接。"
  }))
};

const mounted = {
  protocolVersion: 1,
  personRef: "person:alice",
  defaultAgentRef: null,
  mountedAgents: [{
    assignmentRef: "assignment:alice-zzh",
    agentRef: "agent:hermes-zzh",
    displayName: "助理甲",
    providerProfileRef: "provider-profile:private",
    isDefault: false,
    status: "working",
    statusLabel: "工作中"
  }]
};

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("Admin member Agent controls", () => {
  it("renders only assigned personal assistant cards and puts unassigned choices in the add dialog", async () => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    const hostileMounts = {
      ...mounted,
      mountedAgents: [
        ...mounted.mountedAgents,
        {
          agentRef: "agent:hermes-jarvis",
          displayName: "Jarvis /srv/private/runtime",
          providerProfileRef: "provider-profile:private-jarvis",
          isDefault: true,
          status: "working",
          statusLabel: "工作中"
        }
      ]
    };
    const api = {
      agents: vi.fn(async () => ({
        ...catalog,
        agents: catalog.agents.map((agent) => ({
          ...agent,
          providerProfileRef: "provider-profile:private",
          home: "/srv/private/runtime",
          profile: "profile_b",
          serviceToken: "secret"
        }))
      })),
      memberAgentMounts: vi.fn(async () => hostileMounts),
      mountAgent: vi.fn(),
      unmountAgent: vi.fn(),
      setDefaultAgent: vi.fn()
    };
    const controller = renderMemberAgentControls({
      documentRef,
      root: card,
      personRef: "person:alice",
      api,
      confirmImpl: () => true
    });
    await controller.ready;

    expect(card.querySelectorAll("[data-agent-card]").map(node => node.getAttribute("data-agent-card"))).toEqual(["agent:hermes-zzh"]);
    expect(card.querySelector('[data-agent-group="system"]')).toBeNull();
    expect(card.querySelector('[data-agent-group="unassigned"]')).toBeNull();
    expect(card.textContent).not.toContain("Hermes Profile");
    card.querySelector("[data-add-agent-trigger]")?.click();
    expect(card.querySelector('[data-add-agent-menu]')?.getAttribute('aria-modal')).toBe('true');
    expect(card.querySelector('[data-add-agent-menu]')?.textContent).toContain("不会创建独立的 Hermes Profile");
    expect(card.querySelector('[data-mount-agent="agent:hermes-nsy"]')?.disabled).toBe(true);
    expect(card.querySelector('[data-set-default-agent="agent:hermes-zzh"]')).not.toBeNull();
    expect(card.querySelector("[data-default-agent]")).toBeNull();
    expect(card.querySelector("[data-save-default-agent]")).toBeNull();
    expect(card.textContent).not.toContain("provider-profile:private");
    expect(card.textContent).not.toContain("/srv/private");
    expect(card.textContent).not.toContain("serviceToken");
  });

  it("allows an assigned unavailable personal Agent to be removed safely", async () => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    let serverMounts = {
      ...mounted,
      mountedAgents: [{
        ...mounted.mountedAgents[0],
        assignmentRef: "assignment:alice-nsy",
        agentRef: "agent:hermes-nsy",
        displayName: "hostile raw profile profile_b",
        status: "problem",
        statusLabel: "有问题"
      }]
    };
    const api = {
      agents: vi.fn(async () => catalog),
      memberAgentMounts: vi.fn(async () => serverMounts),
      mountAgent: vi.fn(),
      unmountAgent: vi.fn(async (_personRef: string, agentRef: string) => {
        serverMounts = { ...serverMounts, mountedAgents: [] };
        expect(agentRef).toBe("agent:hermes-nsy");
      }),
      setDefaultAgent: vi.fn()
    };
    const controller = renderMemberAgentControls({
      documentRef,
      root: card,
      personRef: "person:alice",
      api,
      confirmImpl: () => true
    });
    await controller.ready;

    const remove = card.querySelector('[data-remove-agent="agent:hermes-nsy"]');
    expect(remove?.disabled).toBe(false);
    expect(card.textContent).not.toContain("hostile raw profile profile_b");
    remove?.click();
    await flush();
    await flush();
    expect(api.unmountAgent).toHaveBeenCalledWith(
      "person:alice",
      "agent:hermes-nsy"
    );
    expect(card.querySelector('[data-remove-agent="agent:hermes-nsy"]')).toBeNull();
    expect(card.querySelector('[data-mount-agent="agent:hermes-nsy"]')?.disabled)
      .toBe(true);
  });

  it.each([
    ["missing", catalog.agents.slice(0, 2)],
    ["duplicate", [...catalog.agents, catalog.agents[2]]],
    ["renamed", catalog.agents.map((agent) => agent.agentRef === "agent:hermes-nsy" ? { ...agent, displayName: "新名字" } : agent)],
    ["unexpected", [...catalog.agents, { ...catalog.agents[2], agentRef: "agent:unknown" }]]
  ])("fails closed for %s first-release catalog drift", async (_kind, agents) => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    const controller = renderMemberAgentControls({
      documentRef,
      root: card,
      personRef: "person:alice",
      api: {
        agents: vi.fn(async () => ({ protocolVersion: 1, agents })),
        memberAgentMounts: vi.fn(async () => mounted),
        mountAgent: vi.fn(),
        unmountAgent: vi.fn(),
        setDefaultAgent: vi.fn()
      }
    });
    await controller.ready;

    expect(card.textContent).toContain("无法确认当前 Agent 配置");
    expect(card.querySelectorAll("[data-agent-card]")).toHaveLength(0);
    expect(card.querySelector("[data-mount-agent]")).toBeNull();
    expect(card.querySelector("[data-remove-agent]")).toBeNull();
    expect(card.querySelector("[data-save-default-agent]")).toBeNull();
    expect(card.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("filters only this member's active mounts and renders safe, accessible status controls", async () => {
    const { availableAgentOptions, renderMemberAgentControls } = await agentsModule();
    const addOptions = availableAgentOptions(catalog.agents, mounted.mountedAgents);
    expect(addOptions.map((option: { agentRef: string }) => option.agentRef))
      .toEqual(["agent:hermes-nsy"]);
    expect(
      availableAgentOptions(catalog.agents, [])
        .map((option: { agentRef: string }) => option.agentRef)
    ).toEqual(["agent:hermes-zzh", "agent:hermes-nsy"]);

    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    const controller = renderMemberAgentControls({
      documentRef,
      root: card,
      personRef: "person:alice",
      api: {
        agents: vi.fn(async () => catalog),
        memberAgentMounts: vi.fn(async () => mounted),
        mountAgent: vi.fn(),
        unmountAgent: vi.fn(),
        setDefaultAgent: vi.fn()
      },
      confirmImpl: () => true
    });
    await controller.ready;

    expect(card.querySelector("[data-remove-agent]")?.querySelector("svg")).not.toBeNull();
    expect(card.querySelector("[data-remove-agent]")?.tagName).toBe("button");
    expect(card.querySelector("[data-remove-agent]")?.getAttribute("aria-label"))
      .toBe("取消该成员对 助理甲 的授权");
    expect(card.querySelector("[data-status-dot]")?.getAttribute("aria-label")).toBe("状态未知或已过期");
    expect(card.textContent).toContain("不可用");
    expect(card.textContent).not.toContain("provider-profile:private");
    expect(card.textContent).not.toContain("Session");
    const addTrigger = card.querySelector("[data-add-agent-trigger]");
    const addMenu = card.querySelector("[data-add-agent-menu]");
    expect(addTrigger?.textContent).toBe("添加助理");
    expect(addTrigger?.getAttribute("aria-haspopup")).toBe("dialog");
    expect(addTrigger?.getAttribute("aria-expanded")).toBe("false");
    expect(addMenu?.getAttribute("role")).toBe("dialog");
    expect(addMenu?.hidden).toBe(true);
    addTrigger?.click();
    expect(card.querySelector("[data-add-agent-menu]")?.hidden).toBe(false);
    expect(card.querySelector("[data-add-agent-trigger]")?.getAttribute("aria-expanded"))
      .toBe("true");
    expect(
      card.querySelectorAll("[data-mount-agent]")
        .map((option) => option.getAttribute("data-mount-agent"))
    ).toEqual(["agent:hermes-nsy"]);
    expect(documentRef.activeElement?.getAttribute("data-mount-agent"))
      .toBeNull();
    expect(documentRef.activeElement?.getAttribute("data-agent-dialog-close"))
      .toBe("");
    expect(card.querySelector("[data-default-agent-badge]")).toBeNull();
  });

  it("uses an accessible add dialog and returns Escape focus to its trigger", async () => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    const controller = renderMemberAgentControls({
      documentRef,
      root: card,
      personRef: "person:alice",
      api: {
        agents: vi.fn(async () => catalog),
        memberAgentMounts: vi.fn(async () => mounted),
        mountAgent: vi.fn(),
        unmountAgent: vi.fn(),
        setDefaultAgent: vi.fn()
      },
      confirmImpl: () => true
    });
    await controller.ready;

    const trigger = card.querySelector("[data-add-agent-trigger]");
    expect(trigger?.getAttribute("aria-haspopup")).toBe("dialog");
    trigger?.click();

    const menu = card.querySelector("[data-add-agent-menu]");
    const option = card.querySelector("[data-mount-agent]");
    expect(menu?.getAttribute("role")).toBe("dialog");
    expect(option?.getAttribute("role")).toBeNull();
    expect(option?.tagName).toBe("button");
    expect(option?.disabled).toBe(true);
    expect(documentRef.activeElement)
      .toBe(card.querySelector("[data-agent-dialog-close]"));

    const escape = option?.keydown("Escape");
    expect(escape?.defaultPrevented).toBe(true);
    expect(card.querySelector("[data-add-agent-menu]")?.hidden).toBe(true);
    expect(card.querySelector("[data-add-agent-trigger]")?.getAttribute("aria-expanded"))
      .toBe("false");
    expect(documentRef.activeElement?.getAttribute("data-add-agent-trigger")).toBe("");
  });

  it("names the member and assistant on the icon authorization control", async () => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    const controller = renderMemberAgentControls({ documentRef, root: card, personRef: "person:alice", personDisplayName: "Alice", api: {
      agents: async () => catalog, memberAgentMounts: async () => mounted,
      mountAgent: vi.fn(), unmountAgent: vi.fn(), setDefaultAgent: vi.fn()
    } });
    await controller.ready;
    const remove = card.querySelector("[data-remove-agent]");
    expect(remove?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(remove?.getAttribute("aria-label")).toBe("取消Alice对 助理甲 的授权");
    expect(remove?.getAttribute("title")).toBe(remove?.getAttribute("aria-label"));
  });

  it("preserves member card disclosure on refresh and leaves cancelled nested actions independent", async () => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const cardRoot = documentRef.createElement("article");
    const api = { agents: async () => catalog, memberAgentMounts: async () => mounted, mountAgent: vi.fn(), unmountAgent: vi.fn(), setDefaultAgent: vi.fn() };
    const confirmImpl = vi.fn(() => false);
    const controller = renderMemberAgentControls({ documentRef, root: cardRoot, personRef: "person:alice", api, confirmImpl });
    await controller.ready;
    const card = cardRoot.querySelector("[data-agent-card]");
    expect(card?.getAttribute("aria-expanded")).toBe("false");
    card?.click();
    expect(card?.getAttribute("aria-expanded")).toBe("true");
    await controller.refresh();
    expect(cardRoot.querySelector("[data-agent-card]")?.getAttribute("aria-expanded")).toBe("true");
    cardRoot.querySelector("[data-agent-card]")?.click();
    cardRoot.querySelector("[data-set-default-agent]")?.click();
    cardRoot.querySelector("[data-remove-agent]")?.click();
    expect(confirmImpl).toHaveBeenCalledTimes(2);
    expect(api.setDefaultAgent).not.toHaveBeenCalled();
    expect(api.unmountAgent).not.toHaveBeenCalled();
    expect(cardRoot.querySelector("[data-agent-card]")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows precise availability and refreshes read-only without disrupting an open dialog", async () => {
    const fixedNow = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-10T10:00:00.000Z"));
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    const api = {
      agents: vi.fn(async () => ({ ...catalog, agents: catalog.agents.map(agent => ({ ...agent, status: "working", statusLabel: "工作中", availabilityLabel: "处理中", lastCheckedAt: "2026-10-10T10:00:00.000Z" })) })),
      memberAgentMounts: vi.fn(async () => mounted), mountAgent: vi.fn(), unmountAgent: vi.fn(), setDefaultAgent: vi.fn()
    };
    const controller = renderMemberAgentControls({ documentRef, root: card, personRef: "person:alice", api });
    await controller.ready;
    expect(card.querySelector("[data-status-dot]")?.getAttribute("data-status-dot")).toBe("working");
    expect(card.querySelector("[data-member-agent-diagnostic]")?.getAttribute("open")).toBeNull();
    expect(card.querySelector("[data-agent-card]")?.textContent).toContain("最近检查：");
    card.querySelector("[data-agent-status-refresh]")?.click();
    await flush(); await flush();
    expect(api.agents).toHaveBeenCalledTimes(2);
    card.querySelector("[data-add-agent-trigger]")?.click();
    expect(card.querySelector("[data-agent-status-refresh]")?.disabled).toBe(true);
    card.querySelector("[data-agent-status-refresh]")?.click();
    expect(api.agents).toHaveBeenCalledTimes(2);
    expect(api.mountAgent).not.toHaveBeenCalled();
    fixedNow.mockRestore();
  });

  it.each(["close", "cancel", "escape"])("dismisses the add dialog via %s without writes and restores focus", async (method) => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    const api = {
      agents: vi.fn(async () => catalog), memberAgentMounts: vi.fn(async () => mounted),
      mountAgent: vi.fn(), unmountAgent: vi.fn(), setDefaultAgent: vi.fn()
    };
    const controller = renderMemberAgentControls({ documentRef, root: card, personRef: "person:alice", api });
    await controller.ready;
    card.querySelector("[data-add-agent-trigger]")?.click();
    if (method === "escape") card.querySelector("[data-add-agent-menu]")?.keydown("Escape");
    else card.querySelector(`[data-agent-dialog-${method}]`)?.click();
    expect(card.querySelector("[data-add-agent-menu]")?.hidden).toBe(true);
    expect(documentRef.activeElement).toBe(card.querySelector("[data-add-agent-trigger]"));
    expect(api.mountAgent).not.toHaveBeenCalled();
    expect(api.unmountAgent).not.toHaveBeenCalled();
    expect(api.setDefaultAgent).not.toHaveBeenCalled();
    expect(card.textContent).not.toContain("Hermes Profile");
  });

  it("keeps unknown initial state unavailable and mutation-free until reload succeeds", async () => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    let unavailable = true;
    const api = {
      agents: vi.fn(async () => {
        if (unavailable) throw new Error("private initial failure");
        return catalog;
      }),
      memberAgentMounts: vi.fn(async () => mounted),
      mountAgent: vi.fn(),
      unmountAgent: vi.fn(),
      setDefaultAgent: vi.fn()
    };
    const controller = renderMemberAgentControls({
      documentRef,
      root: card,
      personRef: "person:alice",
      api,
      confirmImpl: () => true
    });
    await controller.ready;

    expect(card.textContent).toContain("无法确认当前 Agent 配置");
    expect(card.textContent).not.toContain("尚未挂载");
    expect(card.textContent).not.toContain("private initial failure");
    expect(card.querySelector("[data-add-agent-trigger]")).toBeNull();
    expect(card.querySelector("[data-default-agent]")).toBeNull();
    expect(card.querySelector("[data-save-default-agent]")).toBeNull();
    expect(documentRef.activeElement?.getAttribute("data-agent-refresh-retry"))
      .toBe("");

    unavailable = false;
    card.querySelector("[data-agent-refresh-retry]")?.click();
    await flush();
    await flush();
    expect(card.textContent).toContain("助理甲");
    expect(card.querySelector("[data-add-agent-trigger]")).not.toBeNull();
    expect(api.mountAgent).not.toHaveBeenCalled();
    expect(api.unmountAgent).not.toHaveBeenCalled();
    expect(api.setDefaultAgent).not.toHaveBeenCalled();
  });

  it("keeps the mounted control pending, deduplicates clicks, and refreshes server state", async () => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    let resolveUnmount!: () => void;
    const unmountPending = new Promise<void>((resolve) => {
      resolveUnmount = resolve;
    });
    let serverMounts: typeof mounted | { mountedAgents: never[] } = mounted;
    const api = {
      agents: vi.fn(async () => catalog),
      memberAgentMounts: vi.fn(async () => serverMounts),
      mountAgent: vi.fn(),
      unmountAgent: vi.fn(async () => {
        await unmountPending;
        serverMounts = {
          ...mounted,
          mountedAgents: []
        };
      }),
      setDefaultAgent: vi.fn()
    };
    const controller = renderMemberAgentControls({
      documentRef,
      root: card,
      personRef: "person:alice",
      api,
      confirmImpl: () => true
    });
    await controller.ready;

    const remove = card.querySelector("[data-remove-agent]");
    remove?.click();
    remove?.click();
    await flush();
    expect(api.unmountAgent).toHaveBeenCalledTimes(1);
    expect(card.querySelector("[data-remove-agent]")).not.toBeNull();
    expect(card.textContent).toContain("正在取消该成员授权");

    resolveUnmount();
    await flush();
    await flush();
    expect(api.memberAgentMounts).toHaveBeenCalledTimes(2);
    expect(card.querySelector("[data-remove-agent]")).toBeNull();
    expect(card.textContent).toContain("尚未分配个人助理");
    expect(card.textContent).toContain("Agent 配置已更新");
    expect(card.querySelector('[role="status"]')?.getAttribute("aria-live"))
      .toBe("polite");
    expect(card.querySelector("[data-default-agent-badge]")).toBeNull();
  });

  it("retries only refresh after a successful mutation and restores focus", async () => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    let mountReads = 0;
    const removedState = { ...mounted, mountedAgents: [] };
    const api = {
      agents: vi.fn(async () => catalog),
      memberAgentMounts: vi.fn(async () => {
        mountReads += 1;
        if (mountReads === 2) throw new Error("private refresh failure");
        return mountReads === 1 ? mounted : removedState;
      }),
      mountAgent: vi.fn(),
      unmountAgent: vi.fn(async () => undefined),
      setDefaultAgent: vi.fn()
    };
    const controller = renderMemberAgentControls({
      documentRef,
      root: card,
      personRef: "person:alice",
      api,
      confirmImpl: () => true
    });
    await controller.ready;

    card.querySelector("[data-remove-agent]")?.click();
    expect(documentRef.activeElement?.getAttribute("data-focus-key"))
      .toBe("pending");
    expect(card.querySelector('[role="status"]')?.getAttribute("aria-live"))
      .toBe("polite");
    await flush();
    await flush();
    expect(api.unmountAgent).toHaveBeenCalledTimes(1);
    expect(card.textContent).toContain("无法确认当前 Agent 配置");
    expect(card.textContent).not.toContain("尚未挂载");
    expect(card.querySelector("[data-add-agent-trigger]")).toBeNull();
    expect(documentRef.activeElement?.getAttribute("data-agent-refresh-retry"))
      .toBe("");

    card.querySelector("[data-agent-refresh-retry]")?.click();
    await flush();
    await flush();
    expect(api.unmountAgent).toHaveBeenCalledTimes(1);
    expect(api.memberAgentMounts).toHaveBeenCalledTimes(3);
    expect(card.textContent).toContain("尚未分配个人助理");
    expect(documentRef.activeElement?.getAttribute("data-focus-key"))
      .toBe("add-menu");
  });

  it("sets a card default only after confirmation and keeps it stable on refresh", async () => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    let serverMounts = {
      ...mounted, defaultAgentRef: "agent:hermes-zzh",
      mountedAgents: [
        { ...mounted.mountedAgents[0], isDefault: true },
        { ...mounted.mountedAgents[0], agentRef: "agent:hermes-nsy", displayName: "助理乙", isDefault: false }
      ]
    };
    const confirmImpl = vi.fn(() => true);
    const api = {
      agents: vi.fn(async () => ({ ...catalog, agents: catalog.agents.map(agent => ({ ...agent, runtime: "available", runtimeLabel: "可用" })) })), memberAgentMounts: vi.fn(async () => serverMounts),
      mountAgent: vi.fn(), unmountAgent: vi.fn(),
      setDefaultAgent: vi.fn(async (_personRef: string, agentRef: string) => {
        serverMounts = { ...serverMounts, defaultAgentRef: agentRef, mountedAgents: serverMounts.mountedAgents.map(agent => ({ ...agent, isDefault: agent.agentRef === agentRef })) };
      })
    };
    const controller = renderMemberAgentControls({ documentRef, root: card, personRef: "person:alice", api, confirmImpl });
    await controller.ready;
    expect(card.querySelector('[data-default-agent-badge="agent:hermes-zzh"]')).not.toBeNull();
    expect(card.querySelector('[data-set-default-agent="agent:hermes-zzh"]')).toBeNull();
    card.querySelector('[data-set-default-agent="agent:hermes-nsy"]')?.click();
    await flush(); await flush();
    expect(confirmImpl).toHaveBeenCalledTimes(1);
    expect(api.setDefaultAgent).toHaveBeenCalledWith("person:alice", "agent:hermes-nsy");
    expect(card.querySelectorAll("[data-default-agent-badge]").map(node => node.getAttribute("data-default-agent-badge"))).toEqual(["agent:hermes-nsy"]);
    expect(card.querySelector('[data-set-default-agent="agent:hermes-zzh"]')).not.toBeNull();
    expect(card.querySelector("[data-default-agent]")).toBeNull();
    expect(card.querySelector("[data-save-default-agent]")).toBeNull();
    await controller.refresh();
    expect(card.querySelector('[data-default-agent-badge="agent:hermes-nsy"]')).not.toBeNull();
    expect(api.setDefaultAgent).toHaveBeenCalledTimes(1);
  });

  it.each(["cancelled", "failed"])("retains the server default when setting another card is %s", async (outcome) => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    const serverMounts = {
      ...mounted, defaultAgentRef: "agent:hermes-zzh",
      mountedAgents: [
        { ...mounted.mountedAgents[0], isDefault: true },
        { ...mounted.mountedAgents[0], agentRef: "agent:hermes-nsy", displayName: "助理乙", isDefault: false }
      ]
    };
    const api = {
      agents: vi.fn(async () => ({ ...catalog, agents: catalog.agents.map(agent => ({ ...agent, runtime: "available", runtimeLabel: "可用" })) })), memberAgentMounts: vi.fn(async () => serverMounts),
      mountAgent: vi.fn(), unmountAgent: vi.fn(), setDefaultAgent: vi.fn(async () => { throw new Error("private provider /srv/path"); })
    };
    const controller = renderMemberAgentControls({ documentRef, root: card, personRef: "person:alice", api, confirmImpl: () => outcome !== "cancelled" });
    await controller.ready;
    card.querySelector('[data-set-default-agent="agent:hermes-nsy"]')?.click();
    await flush(); await flush();
    expect(api.setDefaultAgent).toHaveBeenCalledTimes(outcome === "cancelled" ? 0 : 1);
    expect(card.querySelector('[data-default-agent-badge="agent:hermes-zzh"]')).not.toBeNull();
    expect(card.querySelector('[data-default-agent-badge="agent:hermes-nsy"]')).toBeNull();
    expect(card.textContent).not.toContain("配置已更新");
    expect(card.textContent).not.toContain("private provider");
    if (outcome === "failed") expect(card.querySelector("[data-agent-retry]")).not.toBeNull();
  });

  it("shows a bounded error and retries the failed mutation", async () => {
    const { renderMemberAgentControls } = await agentsModule();
    const documentRef = new TestDocument();
    const card = documentRef.createElement("article");
    let mountAttempts = 0;
    let serverMounts: typeof mounted | { mountedAgents: never[] } = { mountedAgents: [] };
    const api = {
      agents: vi.fn(async () => catalog),
      memberAgentMounts: vi.fn(async () => serverMounts),
      mountAgent: vi.fn(async () => {
        mountAttempts += 1;
        if (mountAttempts === 1) throw new Error("private provider path");
        serverMounts = mounted;
      }),
      unmountAgent: vi.fn(),
      setDefaultAgent: vi.fn()
    };
    const controller = renderMemberAgentControls({
      documentRef,
      root: card,
      personRef: "person:alice",
      api,
      confirmImpl: () => true
    });
    await controller.ready;
    expect(card.querySelector('[data-agent-group="assigned"]')?.textContent).toContain("尚未分配个人助理。");
    expect(card.querySelector('[data-agent-group="assigned"]')?.querySelector('[data-agent-card]')).toBeNull();
    card.querySelector("[data-add-agent-trigger]")?.click();
    card.querySelector('[data-mount-agent="agent:hermes-zzh"]')?.click();
    await flush();

    expect(card.textContent).toContain("暂时无法完成");
    expect(card.textContent).not.toContain("private provider path");
    expect(card.querySelector('[role="alert"]')?.getAttribute("aria-live"))
      .toBe("polite");
    expect(documentRef.activeElement?.getAttribute("data-focus-key"))
      .toBe("mutation-retry");
    card.querySelector("[data-agent-retry]")?.click();
    await flush();
    await flush();
    expect(api.mountAgent).toHaveBeenCalledTimes(2);
    expect(api.memberAgentMounts).toHaveBeenCalledTimes(3);
    expect(card.querySelector("[data-remove-agent]")).not.toBeNull();
  });
});

describe("Admin Agent API client", () => {
  it.each(["catalog", "mounts"])(
    "fails the %s boundary closed for an unknown status with no label",
    async (boundary) => {
      const { createAdminApi } = await apiModule();
      const { renderMemberAgentControls } = await agentsModule();
      const hostileCatalog = structuredClone(rawCatalog);
      hostileCatalog.agents[0]!.status = "unknown";
      delete (hostileCatalog.agents[0] as { statusLabel?: string }).statusLabel;
      const hostileMounts = {
        protocolVersion: 1,
        personRef: "person:alice",
        defaultAgentRef: null,
        mountedAgents: [{
          agentRef: "agent:hermes-zzh",
          displayName: "助理甲",
          isDefault: false,
          status: "unknown"
        }]
      };
      const api = createAdminApi({
        credential: {
          kind: "entry",
          entrySessionRef: "entry-session:preview-admin",
          token
        },
        fetchImpl: async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === "/api/v1/admin/agents") {
            return Response.json(
              boundary === "catalog" ? hostileCatalog : rawCatalog
            );
          }
          if (url === "/api/v1/admin/members/person%3Aalice/agent-mounts") {
            return Response.json(
              boundary === "mounts" ? hostileMounts : mounted
            );
          }
          return Response.json({ code: "UNEXPECTED" }, { status: 500 });
        }
      });

      if (boundary === "catalog") {
        await expect(api.agents()).rejects.toMatchObject({
          code: "ADMIN_AGENTS_INVALID",
          status: 502
        });
      } else {
        await expect(api.memberAgentMounts("person:alice")).rejects.toMatchObject({
          code: "ADMIN_AGENT_MOUNTS_INVALID",
          status: 502
        });
      }

      const documentRef = new TestDocument();
      const root = documentRef.createElement("article");
      const controller = renderMemberAgentControls({
        documentRef,
        root,
        personRef: "person:alice",
        api
      });
      await controller.ready;

      expect(root.textContent).toContain("无法确认当前 Agent 配置");
      expect(root.textContent).not.toContain("运行状态：可用");
      expect(root.querySelector("[data-mount-agent]")).toBeNull();
      expect(root.querySelector("[data-remove-agent]")).toBeNull();
      expect(root.querySelector("[data-save-default-agent]")).toBeNull();
      expect(root.querySelector('[role="alert"]')).not.toBeNull();
    }
  );

  it("uses encoded POST, DELETE, and PUT paths without sending private Provider data", async () => {
    const { createAdminApi } = await apiModule();
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      requests.push({ url, init });
      if (url === "/api/v1/admin/agents") return Response.json(rawCatalog);
      return Response.json(mounted, {
        status: init.method === "POST" ? 201 : 200
      });
    });
    const api = createAdminApi({
      fetchImpl,
      credential: {
        kind: "entry",
        entrySessionRef: "entry-session:preview-admin",
        token
      }
    });

    await api.agents();
    await api.memberAgentMounts("person:alice");
    await api.mountAgent("person:alice", "agent:hermes-nsy");
    await api.unmountAgent("person:alice", "agent:hermes-zzh");
    await api.setDefaultAgent("person:alice", null);

    expect(requests.map(({ url, init }) => [url, init.method])).toEqual([
      ["/api/v1/admin/agents", "GET"],
      ["/api/v1/admin/members/person%3Aalice/agent-mounts", "GET"],
      ["/api/v1/admin/members/person%3Aalice/agent-mounts", "POST"],
      ["/api/v1/admin/members/person%3Aalice/agent-mounts/agent%3Ahermes-zzh", "DELETE"],
      ["/api/v1/admin/members/person%3Aalice/default-agent", "PUT"]
    ]);
    expect(JSON.parse(String(requests[2]!.init.body))).toEqual({
      agentRef: "agent:hermes-nsy"
    });
    expect(requests[3]!.init.body).toBeUndefined();
    expect(JSON.parse(String(requests[4]!.init.body))).toEqual({
      agentRef: null
    });
    const serializedRequests = JSON.stringify(requests);
    expect(serializedRequests).not.toContain("providerProfileRef");
    expect(serializedRequests).not.toContain("externalSessionRef");
    expect(serializedRequests).not.toContain("provider-profile:private");

    await expect(api.memberAgentMounts("person:alice/../../private"))
      .rejects.toThrow("ADMIN_PERSON_REF_INVALID");
    await expect(api.mountAgent("person:alice", "agent:bad/ref"))
      .rejects.toThrow("ADMIN_AGENT_REF_INVALID");
  });

  it("rejects status values outside the public catalog enum", async () => {
    const { createAdminApi } = await apiModule();
    const api = createAdminApi({
      credential: {
        kind: "entry",
        entrySessionRef: "entry-session:preview-admin",
        token
      },
      fetchImpl: async () => Response.json({
        ...rawCatalog,
        agents: rawCatalog.agents.map((agent, index) =>
          index === 0 ? { ...agent, status: "disabled" } : agent
        )
      })
    });
    await expect(api.agents()).rejects.toMatchObject({
      code: "ADMIN_AGENTS_INVALID",
      status: 502
    });
  });
});


describe("assistant status dots", () => {
  const checked = "2026-10-10T10:00:00.000Z";
  it.each([
    ["idle", "可响应", 0, "idle", "在线空闲"],
    ["working", "处理中", 0, "working", "正在工作中"],
    ["problem", "连接异常", 0, "error", "连接异常"],
    ["problem", "任务超时", 0, "error", "任务超时"],
    ["problem", "最近任务失败", 0, "error", "最近任务失败"],
    ["problem", "尚未接入", 0, "offline", "离线（尚未接入）"],
    ["unknown", "状态待确认", 0, "offline", "状态待确认"],
    ["idle", "可响应", 30001, "offline", "状态未知或已过期"]
  ])("maps %s/%s at age %i to an accessible %s dot", async (status, availabilityLabel, age, state, label) => {
    const { agentDotState, statusDot } = await agentsModule();
    const projected = agentDotState({ status, availabilityLabel, lastCheckedAt: checked }, Date.parse(checked) + Number(age));
    expect(projected).toEqual({ state, label });
    const dot = statusDot(new TestDocument(), projected.state, projected.label);
    expect(dot.getAttribute("data-status-dot")).toBe(state);
    expect(dot.getAttribute("role")).toBe("img");
    expect(dot.getAttribute("aria-label")).toBe(label);
    expect(dot.getAttribute("title")).toBe(label);
  });
  it("keeps unobserved status gray and a fresh observation valid through 30 seconds", async () => {
    const { agentDotState } = await agentsModule();
    expect(agentDotState({ status: "idle" }, Date.parse(checked)).state).toBe("offline");
    expect(agentDotState({ status: "idle", lastCheckedAt: checked }, Date.parse(checked) + 30000).state).toBe("idle");
  });
});

it("toggles shared card disclosures by blank click or keyboard and ignores nested actions", async () => {
  const { bindCardDisclosure } = await agentsModule();
  const doc = new TestDocument();
  const card = doc.createElement("article");
  const panel = doc.createElement("div");
  const button = doc.createElement("button");
  card.append(button, panel);
  bindCardDisclosure({ card, panel, id: "test-panel", label: "助理甲", expanded: false });
  expect(panel.hidden).toBe(true);
  card.click();
  expect(panel.hidden).toBe(false);
  const nested = new Event("click");
  Object.defineProperty(nested, "target", { value: button });
  card.dispatchEvent(nested);
  expect(panel.hidden).toBe(false);
  card.keydown("Enter");
  expect(panel.hidden).toBe(true);
  card.keydown(" ");
  expect(panel.hidden).toBe(false);
});

it("uses current health for the dot and confines failed-call evidence to folded diagnostics", async () => {
  const {agentDotState, appendAgentDiagnostics} = await agentsModule();
  const documentRef = new TestDocument();
  const panel = documentRef.createElement("div");
  const checkedAt = new Date().toISOString();
  const agent = {status: "idle", statusLabel: "空闲", healthStatus: "online", lastCheckedAt: checkedAt,
    healthCheckedAt: checkedAt, recentInvocation: {status: "failed", completedAt: checkedAt, errorCode: "PROVIDER_TIMEOUT", publicError: "调用超时。", source: "gateway_invocation_history"}};
  expect(agentDotState(agent).state).toBe("idle");
  appendAgentDiagnostics(documentRef, panel, agent, agentDotState(agent));
  expect(panel.textContent).toContain("最近调用：失败");
  expect(panel.textContent).toContain("调用超时。");
  expect(panel.textContent).toContain("调用记录");
  expect(panel.textContent).toContain(new Date(checkedAt).toLocaleString("zh-CN"));
  expect(agentDotState({...agent,healthStatus: "offline",status: "problem"}).state).toBe("offline");
  expect(agentDotState({...agent,healthStatus: "unknown",status: "problem"}).state).toBe("offline");
  expect(agentDotState({...agent,healthStatus: "degraded",status: "problem"}).state).toBe("error");
  expect(agentDotState({...agent,status: "working"}).state).toBe("working");
});

it("does not render raw private failure fields from an untrusted diagnostic object", async () => {
  const {appendAgentDiagnostics,agentDotState} = await agentsModule();
  const doc = new TestDocument(), panel = doc.createElement("div");
  const checkedAt = new Date().toISOString();
  const agent = {status:"idle",lastCheckedAt:checkedAt,healthStatus:"online",recentInvocation:{status:"failed",completedAt:checkedAt,errorCode:"/home/private/token",publicError:"SENTINEL_PRIVATE_SECRET",source:"provider-profile:private"}};
  appendAgentDiagnostics(doc,panel,agent,agentDotState(agent));
  expect(panel.textContent).not.toMatch(/SENTINEL_PRIVATE|provider-profile:|\/home|token/);
  expect(agentDotState({...agent,lastCheckedAt:new Date(Date.now()+6000).toISOString()}).state).toBe("offline");
});

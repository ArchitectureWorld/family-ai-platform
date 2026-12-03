const SAFE_ERROR_TEXT = "暂时无法完成 Agent 配置，请稍后重试。";
const UNAVAILABLE_TEXT = "无法确认当前 Agent 配置。请重新加载后再操作。";
const REUSE_NOTE =
  "同一个 Agent 可以提供给多个成员；如果它连接的是同一个 Hermes Profile，Hermes 内部记忆也可能共享。分配助理不会创建独立的 Hermes Profile。";
const APPROVED_AGENTS = Object.freeze([
  Object.freeze({ agentRef: "agent:hermes-jarvis", displayName: "家庭管家", system: true }),
  Object.freeze({ agentRef: "agent:hermes-zzh", displayName: "助理甲", system: false }),
  Object.freeze({ agentRef: "agent:hermes-nsy", displayName: "助理乙", system: false })
]);
const PERSONAL_AGENT_REFS = new Set([
  "agent:hermes-zzh",
  "agent:hermes-nsy"
]);

function element(documentRef, name, { className, text, attributes = {} } = {}) {
  const node = documentRef.createElement(name);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  for (const [key, value] of Object.entries(attributes)) {
    node.setAttribute(key, value);
  }
  return node;
}

export function bindCardDisclosure({ card, panel, id, label, expanded = false, toggle = null, onChange = () => {} }) {
  panel.setAttribute("id", id);
  card.setAttribute("tabindex", "0");
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", `${label}，按 Enter 或空格展开详情`);
  card.setAttribute("aria-controls", id);
  const setOpen = (open) => {
    panel.hidden = !open;
    card.setAttribute("aria-label", `${label}，按 Enter 或空格${open ? "收起" : "展开"}详情`);
    card.setAttribute("aria-expanded", String(open));
    toggle?.setAttribute("aria-expanded", String(open));
    onChange(open);
  };
  setOpen(expanded);
  const nestedAction = (target) => {
    for (let node = target; node && node !== card; node = node.parentElement) {
      if (["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"].includes(node.tagName?.toUpperCase())) return true;
    }
    return false;
  };
  card.addEventListener("click", event => {
    if (!nestedAction(event.target)) setOpen(panel.hidden);
  });
  card.addEventListener("keydown", event => {
    if (event.target !== card || !["Enter", " "].includes(event.key)) return;
    event.preventDefault();
    setOpen(panel.hidden);
  });
  toggle?.addEventListener("click", () => setOpen(panel.hidden));
}

export function statusDot(documentRef, state, label) {
  return element(documentRef, "span", { className: `status-dot status-dot-${state}`, attributes: { role: "img", "aria-label": label, title: label, "data-status-dot": state } });
}
export function agentDotState(agent, now = Date.now()) {
  if (!agent.lastCheckedAt || !Number.isFinite(Date.parse(agent.lastCheckedAt)) || now - Date.parse(agent.lastCheckedAt) > 30000 || Date.parse(agent.lastCheckedAt) - now > 5000) return { state: "offline", label: "状态未知或已过期" };
  if (agent.healthStatus === "degraded") return { state: "error", label: "当前运行异常" };
  if (agent.healthStatus === "unknown") return { state: "offline", label: "状态待确认" };
  if (agent.healthStatus === "offline") return { state: "offline", label: "离线" };
  if (agent.availabilityLabel === "尚未接入") return { state: "offline", label: "离线（尚未接入）" };
  if (agent.statusLabel === "有问题" || agent.status === "problem") return { state: "error", label: agent.availabilityLabel ?? "报错" };
  if (agent.statusLabel === "工作中" || agent.status === "working") return { state: "working", label: "正在工作中" };
  if (agent.statusLabel === "空闲" || agent.status === "idle") return { state: "idle", label: "在线空闲" };
  return { state: "offline", label: agent.availabilityLabel ?? "状态未知" };
}

export function availableAgentOptions(catalog, mountedAgents) {
  const mounted = new Set(mountedAgents.map((agent) => agent.agentRef));
  return catalog.filter((agent) =>
    PERSONAL_AGENT_REFS.has(agent.agentRef) && !mounted.has(agent.agentRef)
  );
}

export function appendAgentDiagnostics(documentRef, panel, agent, dot) {
  panel.append(element(documentRef, "p", { text: `运行状态：${dot.label}` }));
  if (agent.lastCheckedAt) panel.append(element(documentRef, "p", { text: `最近检查：${new Date(agent.lastCheckedAt).toLocaleString("zh-CN")}` }));
  if (agent.healthCheckedAt) panel.append(element(documentRef, "p", { text: `运行探测：${new Date(agent.healthCheckedAt).toLocaleString("zh-CN")}（仅运行可用性）` }));
  if (agent.publicProblem) panel.append(element(documentRef, "p", { text: agent.publicProblem }));
  const recent = agent.recentInvocation;
  if (recent) {
    panel.append(element(documentRef, "p", { text: `最近调用：${({ none: "暂无记录", succeeded: "成功", failed: "失败" })[recent.status] ?? "待确认"}` }));
    if (recent.completedAt) panel.append(element(documentRef, "p", { text: `调用时间：${new Date(recent.completedAt).toLocaleString("zh-CN")} · 来源：调用记录` }));
    if (recent.status === "failed") {
      const errors = { PROVIDER_TIMEOUT: "调用超时。", PROVIDER_UNAVAILABLE: "调用暂不可用。", PROVIDER_RESPONSE_INVALID: "调用结果无效。", PROVIDER_CANCELLED: "调用已取消。", PROVIDER_SESSION_NOT_FOUND: "调用会话已失效。" };
      panel.append(element(documentRef, "p", { text: Object.hasOwn(errors, recent.errorCode) ? errors[recent.errorCode] : "最近一次调用失败。" }));
    }
  }
  const failure = agent.lastFailure;
  if (failure && !(recent?.status === "failed" && recent.completedAt === failure.completedAt)) {
    panel.append(element(documentRef, "p", { text: `最近失败：${new Date(failure.completedAt).toLocaleString("zh-CN")} · 来源：调用记录` }));
    const errors = { PROVIDER_TIMEOUT: "调用超时。", PROVIDER_UNAVAILABLE: "调用暂不可用。", PROVIDER_RESPONSE_INVALID: "调用结果无效。", PROVIDER_CANCELLED: "调用已取消。", PROVIDER_SESSION_NOT_FOUND: "调用会话已失效。" };
    panel.append(element(documentRef, "p", { text: Object.hasOwn(errors, failure.errorCode) ? errors[failure.errorCode] : "最近一次调用失败。" }));
  }
}

function approvedCatalog(catalog) {
  if (!Array.isArray(catalog) || catalog.length !== APPROVED_AGENTS.length) {
    throw new Error("ADMIN_AGENT_CATALOG_UNAVAILABLE");
  }
  const byRef = new Map();
  for (const agent of catalog) {
    const approved = APPROVED_AGENTS.find(
      (candidate) => candidate.agentRef === agent?.agentRef
    );
    if (
      approved === undefined ||
      byRef.has(agent.agentRef) ||
      agent.displayName !== approved.displayName ||
      agent.system !== approved.system ||
      !["available", "unavailable"].includes(agent.runtime) ||
      agent.runtimeLabel !== (agent.runtime === "available" ? "可用" : "不可用")
    ) {
      throw new Error("ADMIN_AGENT_CATALOG_UNAVAILABLE");
    }
    byRef.set(agent.agentRef, {
      agentRef: approved.agentRef,
      displayName: approved.displayName,
      system: approved.system,
      runtime: agent.runtime,
      runtimeLabel: agent.runtimeLabel,
      availabilityLabel: ["可响应", "在线空闲", "处理中", "尚未接入", "连接异常", "任务超时", "最近任务失败", "状态待确认"].includes(agent.availabilityLabel) ? agent.availabilityLabel : undefined,
      statusLabel: ({ idle: "空闲", working: "工作中", not_started: "未启动", problem: "有问题" })[agent.status] === agent.statusLabel ? agent.statusLabel : undefined,
      lastCheckedAt: typeof agent.lastCheckedAt === "string" && Number.isFinite(Date.parse(agent.lastCheckedAt)) ? agent.lastCheckedAt : null,
      healthStatus: ["online", "degraded", "offline", "unknown"].includes(agent.healthStatus) ? agent.healthStatus : undefined,
      healthCheckedAt: agent.healthCheckedAt ?? null,
      recentInvocation: agent.recentInvocation,
      lastFailure: agent.lastFailure,
      publicProblem: typeof agent.publicProblem === "string" && agent.publicProblem.length <= 300 && !/[\\/]|provider-profile:|token|secret/iu.test(agent.publicProblem) ? agent.publicProblem : null
    });
  }
  return APPROVED_AGENTS.map((approved) => {
    const agent = byRef.get(approved.agentRef);
    if (agent === undefined) throw new Error("ADMIN_AGENT_CATALOG_UNAVAILABLE");
    return agent;
  });
}

export function renderMemberAgentControls({
  documentRef = document,
  root,
  personRef,
  personDisplayName = "该成员",
  api,
  confirmImpl = (message) => window.confirm(message)
}) {
  let stateKnown = false;
  let catalog = [];
  let mounts = null;
  let busy = false;
  let pendingMessage = "";
  let successMessage = "";
  let menuOpen = false;
  const expandedAgents = new Set();
  let mutationRetry = null;
  let pendingMutation = null;

  const focusFallbacks = [
    "refresh-retry",
    "mutation-retry",
    "add-menu",
    "status-refresh"
  ];

  const focusByKey = (preferredKey) => {
    const keys = preferredKey === null
      ? []
      : [preferredKey, ...focusFallbacks.filter((key) => key !== preferredKey)];
    for (const key of keys) {
      const target = root.querySelector(`[data-focus-key="${key}"]`);
      let hidden = false;
      for (let current = target; current !== null; current = current.parentElement) {
        if (current.hidden) {
          hidden = true;
          break;
        }
        if (current === root) break;
      }
      if (target !== null && !target.disabled && !hidden) {
        target.focus();
        if (documentRef.activeElement === target) return;
      }
    }
  };

  const control = (node) => {
    node.disabled = busy;
    return node;
  };

  const feedbackNode = () => {
    const feedback = element(documentRef, "div", {
      className: "agent-feedback",
      attributes: {
        role: mutationRetry === null ? "status" : "alert",
        "aria-live": "polite"
      }
    });
    if (busy) {
      feedback.setAttribute("tabindex", "-1");
      feedback.setAttribute("data-focus-key", "pending");
      feedback.append(element(documentRef, "span", {
        text: pendingMessage
      }));
    } else if (mutationRetry !== null) {
      const retry = element(documentRef, "button", {
        className: "text-button",
        text: "重试",
        attributes: {
          type: "button",
          "data-agent-retry": "",
          "data-focus-key": "mutation-retry"
        }
      });
      retry.addEventListener("click", () => {
        if (busy || mutationRetry === null) return;
        const descriptor = mutationRetry;
        void runMutation(descriptor);
      });
      feedback.append(
        element(documentRef, "span", { text: SAFE_ERROR_TEXT }),
        retry
      );
    } else if (successMessage !== "") {
      feedback.append(element(documentRef, "span", { text: successMessage }));
    }
    return feedback;
  };

  const renderUnknown = (section) => {
    if (busy) {
      section.append(feedbackNode());
      return;
    }
    const retry = element(documentRef, "button", {
      className: "secondary-button",
      text: "重新加载",
      attributes: {
        type: "button",
        "data-agent-refresh-retry": "",
        "data-agent-retry": "",
        "data-focus-key": "refresh-retry"
      }
    });
    retry.addEventListener("click", () => {
      if (busy) return;
      void reloadState({
        pendingText: "正在重新加载 Agent 配置…",
        pendingFocus: true,
        successFocus: pendingMutation?.descriptor.focusKey ?? "refresh-retry"
      });
    });
    const unavailable = element(documentRef, "div", {
      className: "agent-unavailable",
      attributes: { role: "alert" }
    });
    unavailable.append(
      element(documentRef, "p", { text: UNAVAILABLE_TEXT }),
      retry
    );
    section.append(unavailable);
  };

  const renderKnown = (section) => {
    const personalMounts = mounts.mountedAgents.filter((mount) =>
      PERSONAL_AGENT_REFS.has(mount.agentRef)
    );
    const mountsByRef = new Map(
      personalMounts.map((mount) => [mount.agentRef, mount])
    );
    const assignedGroup = element(documentRef, "section", {
      attributes: { "data-agent-group": "assigned", "aria-label": "已分配的个人助理" }
    });
    const cards = element(documentRef, "div", { className: "agent-card-list" });
    for (const agent of catalog.filter(candidate => mountsByRef.has(candidate.agentRef))) {
      const mount = mountsByRef.get(agent.agentRef);
      const dot = agentDotState(agent);
      const card = element(documentRef, "article", {
        className: `agent-card agent-runtime-${agent.runtime}${dot.state === "error" ? " agent-status-problem" : ""}`,
        attributes: { "data-agent-card": agent.agentRef }
      });
      const heading = element(documentRef, "div", { className: "agent-card-heading" });
      const name = element(documentRef, "h5");
      name.append(statusDot(documentRef, dot.state, dot.label), element(documentRef, "span", { text: agent.displayName }));
      heading.append(name);
      if (mounts.defaultAgentRef === agent.agentRef) {
        heading.append(element(documentRef, "span", {
          className: "agent-default-badge", text: "默认助理",
          attributes: { "data-default-agent-badge": agent.agentRef, "data-focus-key": `default:${agent.agentRef}`, tabindex: "-1" }
        }));
      } else {
        const setDefault = control(element(documentRef, "button", {
          className: "secondary-button agent-set-default", text: "设为默认",
          attributes: { type: "button", "data-set-default-agent": agent.agentRef, "data-focus-key": `default:${agent.agentRef}`, "aria-label": `将 ${agent.displayName} 设为默认助理` }
        }));
        setDefault.addEventListener("click", () => {
          if (busy || !confirmImpl(`将 ${agent.displayName} 设为默认助理？仅用于新会话，已有会话保持原助理；不可用时不会自动切换。`)) return;
          const agentRef = agent.agentRef;
          void runMutation({ action: () => api.setDefaultAgent(personRef, agentRef), applied: current => current.defaultAgentRef === agentRef, focusKey: `default:${agentRef}`, pendingMessage: "正在设置默认助理…" });
        });
        heading.append(setDefault);
      }
      const metadata = element(documentRef, "div", { className: "agent-card-metadata" });
      const body = element(documentRef, "div", { className: "agent-card-body" });
      card.append(heading);
      const diagnostics = element(documentRef, "div", { attributes: { "data-member-agent-diagnostic": agent.agentRef } });
      appendAgentDiagnostics(documentRef, diagnostics, agent, dot);
      metadata.append(diagnostics);
      const remove = control(element(documentRef, "button", {
        className: "agent-remove-button",

        attributes: {
          type: "button",
          "data-remove-agent": agent.agentRef,
          "data-focus-key": `remove:${agent.agentRef}`,
          "aria-label": `取消${personDisplayName}对 ${agent.displayName} 的授权`,
          title: `取消${personDisplayName}对 ${agent.displayName} 的授权`
        }
      }));
      const icon = documentRef.createElementNS?.("http://www.w3.org/2000/svg", "svg") ?? documentRef.createElement("svg");
      icon.setAttribute("viewBox", "0 0 10 10");
      icon.setAttribute("aria-hidden", "true");
      icon.setAttribute("focusable", "false");
      icon.innerHTML = '<circle cx="5" cy="5" r="5" fill="currentColor"/><path d="M3.5 3.5 6.5 6.5 M6.5 3.5 3.5 6.5" stroke="white" stroke-width="1.1" stroke-linecap="round"/>';
      remove.append(icon);
      remove.addEventListener("click", () => {
        if (busy || !confirmImpl(`取消${personDisplayName}对 ${agent.displayName} 的授权？这不会删除平台助理。`)) return;
        const agentRef = agent.agentRef;
        void runMutation({
          action: () => api.unmountAgent(personRef, agentRef),
          applied: current => !current.mountedAgents.some(currentMount => currentMount.agentRef === agentRef),
          focusKey: `remove:${agentRef}`,
          pendingMessage: "正在取消该成员授权…"
        });
      });
      heading.append(remove);
      body.append(metadata);
      card.append(body);
      card.setAttribute("data-focus-key", `card:${agent.agentRef}`);
      bindCardDisclosure({ card, panel: body, id: `member-agent-details-${personRef.replace(/[^a-z0-9_-]/giu, "-")}-${agent.agentRef.replace(/[^a-z0-9_-]/giu, "-")}`, label: agent.displayName, expanded: expandedAgents.has(agent.agentRef), onChange: open => { if (open) expandedAgents.add(agent.agentRef); else expandedAgents.delete(agent.agentRef); } });
      cards.append(card);
    }
    assignedGroup.append(cards);
    if (cards.children.length === 0) assignedGroup.append(element(documentRef, "p", { text: "尚未分配个人助理。" }));
    section.append(assignedGroup);
    const refreshStatus = control(element(documentRef, "button", {
      className: "text-button",
      text: "刷新状态",
      attributes: { type: "button", "data-agent-status-refresh": "", "data-focus-key": "status-refresh" }
    }));
    refreshStatus.disabled = busy || menuOpen;
    refreshStatus.addEventListener("click", () => {
      if (busy || menuOpen) return;
      successMessage = "";
      void reloadState({ pendingText: "正在刷新助理状态…", pendingFocus: true, successFocus: "status-refresh" });
    });
    const toolbar = element(documentRef, "div", { className: "agent-toolbar" });
    toolbar.append(refreshStatus);

    const options = availableAgentOptions(catalog, personalMounts);
    const addControl = element(documentRef, "div", {
      className: "agent-add-menu"
    });
    const menuId = `agent-add-${personRef.replace(/[^a-z0-9_-]/giu, "-")}`;
    const closeAddPopover = (event) => {
      if (event.key !== "Escape" || !menuOpen) return;
      event.preventDefault();
      menuOpen = false;
      render("add-menu");
    };
    const addTrigger = control(element(documentRef, "button", {
      className: "agent-add-trigger",
      text: "添加助理",
      attributes: {
        type: "button",
        "data-add-agent-trigger": "",
        "data-focus-key": "add-menu",
        "aria-label": "添加助理",
        "aria-haspopup": "dialog",
        "aria-controls": menuId,
        "aria-expanded": String(menuOpen)
      }
    }));
    if (options.length === 0) addTrigger.disabled = true;
    addTrigger.addEventListener("click", () => {
      if (busy || options.length === 0) return;
      menuOpen = !menuOpen;
      render(menuOpen ? "dialog-close" : "add-menu");
    });
    addTrigger.addEventListener("keydown", closeAddPopover);

    const addMenu = element(documentRef, "dialog", {
      className: "agent-add-popover",
      attributes: {
        id: menuId,
        "data-add-agent-menu": "",
        "aria-label": "添加个人助理",
        role: "dialog",
        "aria-modal": "true"
      }
    });
    addMenu.hidden = !menuOpen;
    const dismissDialog = () => {
      if (busy) return;
      menuOpen = false;
      render("add-menu");
    };
    const closeDialog = control(element(documentRef, "button", {
      className: "text-button",
      text: "关闭",
      attributes: { type: "button", "data-agent-dialog-close": "", "data-focus-key": "dialog-close", "aria-label": "关闭添加助理窗口" }
    }));
    closeDialog.addEventListener("click", dismissDialog);
    closeDialog.addEventListener("keydown", closeAddPopover);
    addMenu.addEventListener("cancel", event => { event.preventDefault(); dismissDialog(); });
    addMenu.addEventListener("keydown", event => {
      closeAddPopover(event);
      if (event.key !== "Tab") return;
      const controls = Array.from(addMenu.querySelectorAll("button")).filter(button => !button.disabled);
      const index = controls.indexOf(documentRef.activeElement);
      event.preventDefault();
      controls[(index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus();
    });
    addMenu.append(closeDialog, element(documentRef, "h4", { text: "添加个人助理" }));
    if (menuOpen) addMenu.append(element(documentRef, "p", { className: "agent-reuse-note", text: REUSE_NOTE }));
    for (const agent of options) {
      const option = control(element(documentRef, "button", {
        className: `agent-add-option agent-runtime-${agent.runtime}`,
        text: `${agent.displayName} · ${agent.availabilityLabel ?? agent.statusLabel ?? agent.runtimeLabel}`,
        attributes: {
          type: "button",
          "data-mount-agent": agent.agentRef,
          "data-focus-key": `add:${agent.agentRef}`
        }
      }));
      if (agent.runtime !== "available") option.disabled = true;
      option.addEventListener("keydown", closeAddPopover);
      option.addEventListener("click", () => {
        if (busy || !confirmImpl(`为该成员添加 ${agent.displayName}？${REUSE_NOTE}`)) return;
        const agentRef = agent.agentRef;
        menuOpen = false;
        void runMutation({
          action: () => api.mountAgent(personRef, agentRef),
          applied: (current) =>
            current.mountedAgents.some((mount) => mount.agentRef === agentRef),
          focusKey: `add:${agentRef}`,
          pendingMessage: "正在添加 Agent…"
        });
      });
      addMenu.append(option);
    }
    const cancel = control(element(documentRef, "button", { className: "secondary-button", text: "取消", attributes: { type: "button", "data-agent-dialog-cancel": "" } }));
    cancel.addEventListener("click", dismissDialog);
    cancel.addEventListener("keydown", closeAddPopover);
    addMenu.append(cancel);
    addControl.append(addTrigger, addMenu);
    toolbar.append(addControl);
    section.append(toolbar, feedbackNode());

  };

  const render = (preferredFocusKey = null) => {
    const currentFocusKey = root.contains(documentRef.activeElement)
      ? documentRef.activeElement?.getAttribute("data-focus-key")
      : null;
    const section = element(documentRef, "section", {
      className: "member-agent-controls",
      attributes: { "aria-label": "成员 Agent 配置" }
    });
    section.append(element(documentRef, "h4", {
      className: "member-agent-title",
      text: "个人助理"
    }));

    if (stateKnown) renderKnown(section);
    else renderUnknown(section);

    root.replaceChildren(section);
    if (menuOpen) {
      const dialog = root.querySelector("[data-add-agent-menu]");
      if (typeof dialog?.showModal === "function") dialog.showModal();
      else dialog?.setAttribute("open", "");
    }
    focusByKey(preferredFocusKey ?? currentFocusKey);
  };

  const readSnapshot = async () => {
    const [catalogResult, mountResult] = await Promise.all([
      api.agents(),
      api.memberAgentMounts(personRef)
    ]);
    return {
      catalog: approvedCatalog(catalogResult.agents),
      mounts: mountResult
    };
  };

  const reloadState = async ({
    pendingText = "正在加载 Agent 配置…",
    pendingFocus = false,
    successFocus = null
  } = {}) => {
    busy = true;
    pendingMessage = pendingText;
    mutationRetry = null;
    menuOpen = false;
    render(pendingFocus ? "pending" : null);
    try {
      const snapshot = await readSnapshot();
      catalog = snapshot.catalog;
      mounts = snapshot.mounts;
      stateKnown = true;
      busy = false;
      pendingMessage = "";

      let resolvedFocus = successFocus;
      if (pendingMutation !== null) {
        const { descriptor, outcome } = pendingMutation;
        if (outcome === "ambiguous" && !descriptor.applied(mounts)) {
          mutationRetry = descriptor;
          successMessage = "";
          resolvedFocus = "mutation-retry";
        } else {
          mutationRetry = null;
          successMessage = "Agent 配置已更新。";
          resolvedFocus = descriptor.focusKey;
        }
        pendingMutation = null;
      }
      render((!documentRef.activeElement || documentRef.activeElement === documentRef.body || root.contains(documentRef.activeElement)) ? resolvedFocus : null);
      return true;
    } catch {
      stateKnown = false;
      catalog = [];
      mounts = null;
      busy = false;
      pendingMessage = "";
      successMessage = "";
      mutationRetry = null;
      menuOpen = false;
      render((!documentRef.activeElement || documentRef.activeElement === documentRef.body || root.contains(documentRef.activeElement)) ? "refresh-retry" : null);
      return false;
    }
  };

  const runMutation = async (descriptor) => {
    if (busy || !stateKnown) return;
    busy = true;
    pendingMessage = descriptor.pendingMessage;
    successMessage = "";
    mutationRetry = null;
    menuOpen = false;
    render("pending");

    let outcome;
    try {
      await descriptor.action();
      outcome = "success";
    } catch {
      outcome = "ambiguous";
    }
    pendingMutation = { descriptor, outcome };
    await reloadState({
      pendingText: outcome === "success"
        ? "正在刷新 Agent 配置…"
        : "正在确认 Agent 配置结果…",
      pendingFocus: true,
      successFocus: descriptor.focusKey
    });
  };

  const updateStatuses = (agents) => {
    if (!stateKnown || busy) return;
    catalog = agents === null
      ? catalog.map(agent => ({ ...agent, lastCheckedAt: null }))
      : approvedCatalog(agents);
    for (const card of root.querySelectorAll("[data-agent-card]")) {
      const agent = catalog.find(candidate => candidate.agentRef === card.getAttribute("data-agent-card"));
      if (!agent) continue;
      const state = agentDotState(agent);
      const dot = card.querySelector("[data-status-dot]");
      dot.className = `status-dot status-dot-${state.state}`;
      for (const [name, value] of Object.entries({
        "data-status-dot": state.state, "aria-label": state.label, title: state.label
      })) dot.setAttribute(name, value);
      card.className = `agent-card agent-runtime-${agent.runtime}${state.state === "error" ? " agent-status-problem" : ""}`;
      const diagnostics = card.querySelector("[data-member-agent-diagnostic]");
      diagnostics.replaceChildren();
      appendAgentDiagnostics(documentRef, diagnostics, agent, state);
    }
  };

  return Object.freeze({
    ready: reloadState(),
    updateStatuses,
    refresh: () => {
      successMessage = "";
      return reloadState({
        pendingText: "正在重新加载 Agent 配置…",
        pendingFocus: true,
        successFocus: "add-menu"
      });
    }
  });
}


export function createMemberCountRefresh({ root, api, onError = () => {}, onAuthenticationError = () => {}, shouldRefresh = () => true }) {
  let destroyed = false;
  let pending = false;
  const destroy = () => { destroyed = true; clearInterval(timer); };
  const refresh = async () => {
    if (destroyed || pending || !shouldRefresh()) return;
    pending = true;
    try {
      const result = await api.members();
      if (destroyed) return;
      const counts = new Map(result.members.map(member => [member.personRef, member.activePersonalDeviceCount]));
      for (const label of root.querySelectorAll("[data-member-device-count]")) {
        const count = counts.get(label.getAttribute("data-member-device-count"));
        if (!Number.isInteger(count) || count < 0) throw new Error("ADMIN_MEMBER_COUNT_INVALID");
      }
      for (const label of root.querySelectorAll("[data-member-device-count]")) {
        label.textContent = `${label.getAttribute("data-member-role-label")} · ${counts.get(label.getAttribute("data-member-device-count"))} 个已配对个人终端`;
      }
      onError("");
    } catch (error) {
      if (destroyed) return;
      if ([401, 403].includes(error?.status) || ["ENTRY_SESSION_INVALID", "ENTRY_SESSION_EXPIRED", "DEVICE_REVOKED", "PREVIEW_ADMIN_ENTRY_INVALID"].includes(error?.code)) {
        destroy();
        onAuthenticationError();
      } else onError("个人终端数量暂时无法刷新，当前显示上次结果。");
    } finally { pending = false; }
  };
  const timer = setInterval(() => { void refresh(); }, 5000);
  return Object.freeze({ destroy, refresh });
}

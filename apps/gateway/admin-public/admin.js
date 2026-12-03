import { createDshModelSettings } from "./admin-dsh-models.js";
import { createProviderCostsMonitor } from "./admin-provider-costs.js";
import { adminLoginState, showAdminAccountForm } from "./admin-login.js";
import { createSpeakerMonitor } from "./admin-speakers.js";
import {
  ADMIN_CLEAN_PATH,
  captureAdminHandoff,
  clearLegacyStoredAdminCredential
} from "./admin-entry.js";
import { AdminApiError, createAdminApi } from "./admin-api.js";
import { applyAdminShellState } from "./admin-layout.js";
import { renderMemberAgentControls, statusDot, agentDotState, bindCardDisclosure, createMemberCountRefresh, appendAgentDiagnostics } from "./admin-agents.js";
import { createAdminWorkspace } from "./admin-workspace.js";
import {
  createPairingDismissalGuard,
  memberHandoffUrl,
  pairingCountdown,
  pairingQrSvg
} from "./admin-pairing.js";
import { qrSvg } from "./qr.js";

const states = new Map(
  [...document.querySelectorAll("[data-state]")]
    .map(element => [element.dataset.state, element])
);
const adminShell = document.querySelector(".admin-shell");
const setupRoot = document.querySelector("#family-setup-root");
const summaryRoot = document.querySelector("#family-summary");
const membersRoot = document.querySelector("#member-management-root");
const adminPageButtons = [...document.querySelectorAll("[data-admin-page]")];
const membersPage = document.querySelector("#admin-members-page");
const overviewPage = document.querySelector("#admin-overview-page");
const workspacePage = document.querySelector("#admin-workspace-page");
let activePairingDialog = null;
let activePairingTimer = null;
let activePairingDismissal = null;
let activeWorkspace = null;
let activeSpeakers = null;
let activeDshModels = null;
const dshModelsPage = document.querySelector("#admin-dsh-models-page");
function destroyDshModelSettings() { activeDshModels?.destroy(); activeDshModels = null; }
let activeProviderCosts = null;
const providerCostsPage = document.querySelector("#admin-provider-costs-page");
function destroyProviderCostsMonitor() {
  activeProviderCosts?.destroy();
  activeProviderCosts = null;
}
const devicesPage = document.querySelector("#admin-devices-page");
function destroySpeakerMonitor() {
  activeSpeakers?.destroy();
  activeSpeakers = null;
}
let activeManagementApi = null;
let activeMemberCountRefresh = null;
let activeMemberAgentControls = [];
function stopMemberCountRefresh() { activeMemberCountRefresh?.destroy(); activeMemberCountRefresh = null; activeMemberAgentControls = []; }
const agentsPage = document.querySelector("#admin-agents-page");
let directoryTimer = null;
let directoryGeneration = 0;
let directoryRead = 0;
function stopAgentDirectory() {
  directoryGeneration += 1;
  if (directoryTimer !== null) window.clearInterval(directoryTimer);
  directoryTimer = null;
}
async function refreshAgentDirectory() {
  const generation = directoryGeneration;
  const read = ++directoryRead;
  try {
    const result = await activeManagementApi.agents();
    if (generation !== directoryGeneration || read !== directoryRead || agentsPage.hidden) return;
    for (const controls of activeMemberAgentControls) controls.updateStatuses(result.agents);
    const opened = new Set([...agentsPage.querySelectorAll('[data-platform-agent][aria-expanded="true"]')].map(node => node.dataset.platformAgent));
    const focused = document.activeElement?.getAttribute("data-platform-agent");
    const cards = element("div", { className: "platform-agent-grid" });
    for (const agent of result.agents) {
      const dot = agentDotState(agent);
      const card = element("article", { className: `platform-agent-card${dot.state === "error" ? " agent-status-problem" : ""}`, attributes: { "data-platform-agent": agent.agentRef } });
      const name = element("h3"); name.append(statusDot(document, dot.state, dot.label), element("span", { text: agent.displayName }));
      card.append(name);

      const details = element("div", { attributes: { "data-agent-diagnostic": agent.agentRef } });
      details.append(element("p", { text: `${agent.activeTurnCount} 个进行中任务` }));
      appendAgentDiagnostics(document, details, agent, dot);
      details.append(element("p", { className: "eyebrow", text: agent.system ? "平台系统助理" : "可分配助理" }));
      card.append(details);
      bindCardDisclosure({ card, panel: details, id: `platform-agent-details-${agent.agentRef.replace(/[^a-z0-9_-]/giu, "-")}`, label: agent.displayName, expanded: opened.has(agent.agentRef) });
      cards.append(card);
    }
    const refresh = element("button", { className: "secondary-button", text: "刷新运行状态", attributes: { type: "button" } });
    refresh.addEventListener("click", () => refreshAgentDirectory());
    const header = element("div", { className: "overview-section-heading" });
    header.append(element("h2", { text: "平台 Agent" }), refresh);
    agentsPage.replaceChildren(header, element("p", { className: "overview-section-note", text: "全局目录；成员授权在左侧“添加助理”中管理。同一助理可能共享记忆。" }), cards);
    if (focused) agentsPage.querySelector(`[data-platform-agent="${focused}"]`)?.focus();
  } catch {
    if (generation !== directoryGeneration || read !== directoryRead || agentsPage.hidden) return;
    for (const controls of activeMemberAgentControls) controls.updateStatuses(null);
    const retry = element("button", { className: "secondary-button", text: "重新检查状态", attributes: { type: "button" } });
    retry.addEventListener("click", () => refreshAgentDirectory());
    agentsPage.replaceChildren(element("h2", { text: "Agent管理" }), element("p", { text: "暂时无法确认运行状态；上次状态不能作为当前结论。", attributes: { role: "alert" } }), retry);
  }
}

function destroyAdminWorkspace() {
  activeWorkspace?.destroy();
  activeWorkspace = null;
}

export function showAdminState(name) {
  if (!states.has(name)) throw new Error("ADMIN_STATE_INVALID");
  if (name !== "management") {
    destroyAdminWorkspace();
    destroySpeakerMonitor();
    destroyProviderCostsMonitor();
    destroyDshModelSettings();
    stopAgentDirectory();
    stopMemberCountRefresh();
    activeManagementApi = null;
  }
  applyAdminShellState(adminShell, name);
  for (const [stateName, element] of states) {
    element.hidden = stateName !== name;
  }
}

function showAdminPage(name) {
  if (!["members", "agents", "workspace", "devices", "provider-costs", "dsh-models"].includes(name)) {
    throw new Error("ADMIN_PAGE_INVALID");
  }
  // Older members/agents/devices callers all enter the same overview.
  const overview = !["workspace", "provider-costs", "dsh-models"].includes(name);
  name = overview ? "members" : name;
  overviewPage.hidden = !overview;
  stopAgentDirectory();
  agentsPage.hidden = !overview;
  devicesPage.hidden = !overview;
  membersPage.hidden = !overview;
  if (overview && activeManagementApi) {
    void refreshAgentDirectory();
    directoryTimer = window.setInterval(() => { if (!document.hidden) void refreshAgentDirectory(); }, 10000);
    if (activeSpeakers === null) {
      activeSpeakers = createSpeakerMonitor({ root: devicesPage, api: activeManagementApi, onAuthenticationError: () => showAdminState("recovery-required") });
      void activeSpeakers.ready;
    }
  } else destroySpeakerMonitor();
  providerCostsPage.hidden = name !== "provider-costs";
  if (name === "provider-costs" && activeManagementApi) {
    if (activeProviderCosts === null) {
      activeProviderCosts = createProviderCostsMonitor({ root: providerCostsPage, api: activeManagementApi, onAuthenticationError: () => showAdminState("recovery-required") });
      void activeProviderCosts.ready;
    }
  } else destroyProviderCostsMonitor();
  dshModelsPage.hidden = name !== "dsh-models";
  if (name === "dsh-models" && activeManagementApi) {
    if (activeDshModels === null) activeDshModels = createDshModelSettings({root:dshModelsPage,api:activeManagementApi,onAuthenticationError:()=>showAdminState("recovery-required")});
    void activeDshModels.ready;
  } else destroyDshModelSettings();
  workspacePage.hidden = name !== "workspace";
  if (name === "workspace" && activeWorkspace === null && activeManagementApi) {
    activeWorkspace = createAdminWorkspace({
      root: workspacePage,
      api: activeManagementApi
    });
    void activeWorkspace.ready;
  } else if (name !== "workspace") {
    destroyAdminWorkspace();
  }
  for (const button of adminPageButtons) {
    const selected = button.dataset.adminPage === name;
    button.setAttribute("aria-selected", String(selected));
    button.classList.toggle("is-selected", selected);
  }
}

for (const button of adminPageButtons) {
  button.addEventListener("click", () => showAdminPage(button.dataset.adminPage));
}

function element(name, { className, text, attributes = {} } = {}) {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  for (const [key, value] of Object.entries(attributes)) {
    node.setAttribute(key, value);
  }
  return node;
}

function labeledInput(labelText, name, autocomplete) {
  const label = element("label", { className: "field" });
  label.append(element("span", { text: labelText }));
  label.append(element("input", {
    attributes: {
      name,
      autocomplete,
      maxlength: "80",
      required: ""
    }
  }));
  return label;
}

function messageNode() {
  return element("p", {
    className: "form-message",
    attributes: { role: "status", "aria-live": "polite" }
  });
}

function errorText(error) {
  if (
    (error instanceof AdminApiError && error.code === "ADMIN_PAIRING_ORIGIN_INVALID") ||
    (error instanceof Error && error.message === "ADMIN_PAIRING_ORIGIN_INVALID")
  ) {
    return "成员入口链接配置有误，请检查 HTTPS 入口地址后重试。";
  }
  if (error instanceof AdminApiError) {
    if (error.code === "PAIRING_TARGET_INACTIVE") {
      return "请先为该成员分配可用的个人助理，再生成配对码。";
    }
    if (error.code === "PAIRING_INVALID") {
      return "配对入口的 HTTPS 配置有误，请检查成员入口配置后重新生成配对码。";
    }
    if (error.code === "PREVIEW_ADMIN_ENTRY_INVALID") {
      return "管理员入口已失效，请重新启动预览。";
    }
    if (
      error.code === "ADMIN_ACCESS_MODE_RESPONSE_INVALID" ||
      error.code === "ADMIN_PREVIEW_ACCESS_RESPONSE_INVALID"
    ) {
      return "管理员入口暂时不可用，请检查预览状态。";
    }
    if (["ENTRY_SESSION_INVALID", "ENTRY_SESSION_EXPIRED", "DEVICE_REVOKED"].includes(error.code)) {
      return "管理员入口已失效，请重新生成入口后再试。";
    }
    if (error.code === "REQUEST_INVALID") return "请检查填写的名称和成员角色。";
    if (error.code === "ADMIN_ACTIVATION_CODE_INVALID") return "激活码格式不正确。";
    if (error.code === "ADMIN_ACTIVATION_INVALID") return "激活码无效、已使用或已锁定，请重新生成。";
  }
  return "暂时无法完成操作，请稍后重试。";
}

function renderFamilySetup(bootstrapCredential) {
  setupRoot.replaceChildren();
  const form = element("form", { className: "form-grid" });
  const feedback = messageNode();
  const submit = element("button", {
    className: "primary-button",
    text: "创建家庭并进入管理",
    attributes: { type: "submit" }
  });
  form.append(
    labeledInput("家庭名称", "familyName", "organization"),
    labeledInput("管理员姓名", "ownerName", "name"),
    labeledInput("管理设备名称", "deviceName", "off"),
    submit,
    feedback
  );
  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    feedback.textContent = "正在创建家庭…";
    try {
      const data = new FormData(form);
      const result = await createAdminApi({
        credential: bootstrapCredential
      }).createFamily({
        familyName: data.get("familyName"),
        ownerName: data.get("ownerName"),
        deviceName: data.get("deviceName")
      });
      let persistenceWarning = "";
      try {
        await createAdminApi({
          credential: result.adminCredential
        }).persistPreviewCredential();
      } catch {
        persistenceWarning = "家庭已创建，但管理员入口未能持久保存；请保持当前标签页并重新启动预览。";
      }
      await renderManagement(result.adminCredential, persistenceWarning);
    } catch (error) {
      feedback.textContent = errorText(error);
      submit.disabled = false;
    }
  });
  setupRoot.append(form);
  showAdminState("create-family");
}

function roleLabel(role) {
  return new Map([
    ["owner", "管理员"],
    ["adult", "成人"],
    ["child", "孩子"],
    ["elder", "长辈"]
  ]).get(role) ?? "成员";
}

function memberCard(member, api, onPair) {
  const card = element("article", { className: "member-card" });
  const summary = element("div", { className: "member-card-summary" });
  const identity = element("div");
  identity.append(
    element("h3", { text: member.displayName }),
    element("p", {
      text: `${roleLabel(member.familyRole)} · ${Number.isInteger(member.activePersonalDeviceCount) && member.activePersonalDeviceCount >= 0 ? member.activePersonalDeviceCount : "待确认"} 个已配对个人终端`,
      attributes: { "data-member-device-count": member.personRef, "data-member-role-label": roleLabel(member.familyRole) }
    })
  );
  const pair = element("button", {
    className: "secondary-button",
    text: "生成配对码",
    attributes: {
      type: "button",
      "data-pair-person-ref": member.personRef
    }
  });
  pair.addEventListener("click", onPair);
  summary.append(identity, pair);
  const agentRoot = element("div", {
    className: "member-agent-root",
    attributes: {
      "data-member-agent-ref": member.personRef
    }
  });
  card.append(summary, agentRoot);
  activeMemberAgentControls.push(renderMemberAgentControls({
    root: agentRoot,
    personRef: member.personRef,
    personDisplayName: member.displayName,
    api
  }));
  return card;
}

function closePairingDialog() {
  const dismissal = activePairingDismissal;
  activePairingDismissal = null;
  if (dismissal !== null) void dismissal.revoke();
  if (activePairingTimer !== null) {
    window.clearInterval(activePairingTimer);
    activePairingTimer = null;
  }
  if (activePairingDialog !== null) {
    activePairingDialog.remove();
    activePairingDialog = null;
  }
}

function openDialog(dialog) {
  document.body.append(dialog);
  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
  }
}

async function openPairing(api, member) {
  closePairingDialog();
  const dialog = element("dialog", {
    className: "pairing-dialog",
    attributes: { "aria-label": `为 ${member.displayName} 生成配对码` }
  });
  activePairingDialog = dialog;
  const content = element("div", { className: "pairing-content" });
  const close = element("button", {
    className: "icon-button",
    text: "关闭",
    attributes: { type: "button", "aria-label": "关闭配对窗口" }
  });
  close.addEventListener("click", closePairingDialog);
  content.append(
    close,
    element("p", { className: "eyebrow", text: "成员配对" }),
    element("h2", { text: member.displayName }),
    element("p", { text: "正在生成五分钟有效的配对码…" })
  );
  dialog.append(content);
  dialog.addEventListener("cancel", event => {
    event.preventDefault();
    closePairingDialog();
  });
  openDialog(dialog);

  try {
    let result = await api.createPairing(member.personRef);
    if (activePairingDialog !== dialog) {
      await createPairingDismissalGuard({
        pairing: result.pairing,
        revokePairing: pairingRef => api.revokePairing(pairingRef)
      }).revoke();
      return;
    }

    const render = () => {
      if (activePairingDialog !== dialog) return;
      if (activePairingTimer !== null) {
        window.clearInterval(activePairingTimer);
        activePairingTimer = null;
      }
      const pairing = result.pairing;
      let dismissal = createPairingDismissalGuard({
        pairing,
        revokePairing: pairingRef => api.revokePairing(pairingRef)
      });
      activePairingDismissal = dismissal;
      const handoff = memberHandoffUrl(window.location.origin, pairing);
      const code = element("p", {
        className: "pairing-code",
        text: pairing.code,
        attributes: { "aria-label": `配对码 ${pairing.code}` }
      });
      const countdown = element("p", {
        className: "pairing-countdown",
        attributes: { role: "timer" }
      });
      const qr = element("div", {
        className: "pairing-qr",
        attributes: { "aria-label": "成员端配对二维码" }
      });
      qr.innerHTML = pairingQrSvg(handoff, qrSvg);
      const memberLink = element("a", {
        className: "primary-button action-link",
        text: window.location.origin === "https://10.80.110.84:18444"
          ? "打开工作台（输入上方配对码）"
          : "在本机进入成员端",
        attributes: { href: handoff }
      });
      const revoke = element("button", {
        className: "secondary-button",
        text: "撤销配对码",
        attributes: { type: "button" }
      });
      const renew = element("button", {
        className: "text-button",
        text: "生成新码",
        attributes: { type: "button" }
      });
      const feedback = messageNode();
      const disable = message => {
        memberLink.removeAttribute("href");
        memberLink.setAttribute("aria-disabled", "true");
        revoke.disabled = true;
        qr.replaceChildren();
        feedback.textContent = message;
      };
      const updateCountdown = () => {
        const state = pairingCountdown(pairing.expiresAt);
        countdown.textContent = state.expired
          ? "配对码已过期"
          : `剩余 ${state.label}`;
        if (state.expired) {
          dismissal.disarm();
          if (activePairingDismissal === dismissal) {
            activePairingDismissal = null;
          }
          if (activePairingTimer !== null) {
            window.clearInterval(activePairingTimer);
            activePairingTimer = null;
          }
          disable("此配对码已失效，请生成新码。");
        }
      };
      revoke.addEventListener("click", async () => {
        revoke.disabled = true;
        feedback.textContent = "正在撤销…";
        dismissal.disarm();
        try {
          await api.revokePairing(pairing.pairingRef);
          if (activePairingDismissal === dismissal) {
            activePairingDismissal = null;
          }
          disable("配对码已撤销。");
        } catch (error) {
          const retryDismissal = createPairingDismissalGuard({
            pairing,
            revokePairing: pairingRef => api.revokePairing(pairingRef)
          });
          if (activePairingDialog === dialog) {
            dismissal = retryDismissal;
            activePairingDismissal = dismissal;
            feedback.textContent = errorText(error);
            revoke.disabled = false;
          } else {
            void retryDismissal.revoke();
          }
        }
      });
      renew.addEventListener("click", async () => {
        renew.disabled = true;
        feedback.textContent = "正在生成新码…";
        dismissal.disarm();
        let previousRevoked = pairingCountdown(pairing.expiresAt).expired;
        try {
          if (!previousRevoked) {
            await api.revokePairing(pairing.pairingRef);
            previousRevoked = true;
          }
          result = await api.createPairing(member.personRef);
          if (activePairingDialog !== dialog) {
            await createPairingDismissalGuard({
              pairing: result.pairing,
              revokePairing: pairingRef => api.revokePairing(pairingRef)
            }).revoke();
            return;
          }
          render();
        } catch (error) {
          if (!previousRevoked) {
            const retryDismissal = createPairingDismissalGuard({
              pairing,
              revokePairing: pairingRef => api.revokePairing(pairingRef)
            });
            if (activePairingDialog === dialog) {
              dismissal = retryDismissal;
              activePairingDismissal = dismissal;
            } else {
              void retryDismissal.revoke();
            }
          } else if (activePairingDismissal === dismissal) {
            activePairingDismissal = null;
          }
          if (activePairingDialog === dialog) {
            feedback.textContent = errorText(error);
            renew.disabled = false;
          }
        }
      });
      content.replaceChildren(
        close,
        element("p", { className: "eyebrow", text: "成员配对" }),
        element("h2", { text: member.displayName }),
        element("p", { text: "在成员设备输入配对码，或扫描二维码。" }),
        code,
        countdown,
        qr,
        element("div", { className: "pairing-actions" })
      );
      content.lastElementChild.append(memberLink, revoke, renew, feedback);
      updateCountdown();
      if (activePairingTimer === null) {
        activePairingTimer = window.setInterval(updateCountdown, 1000);
      }
    };
    render();
  } catch (error) {
    if (activePairingDialog !== dialog) return;
    const retry = element("button", {
      className: "secondary-button",
      text: "重试生成配对码",
      attributes: { type: "button" }
    });
    retry.addEventListener("click", () => openPairing(api, member));
    content.replaceChildren(
      close,
      element("p", { className: "eyebrow", text: "成员配对" }),
      element("h2", { text: member.displayName }),
      element("p", {
        className: "form-message",
        text: errorText(error),
        attributes: { role: "alert", "aria-live": "polite" }
      }),
      retry
    );
  }
}

async function renderManagement(credential, persistenceWarning = "") {
  stopMemberCountRefresh();
  const api = credential?.cookieSession === true
    ? createAdminApi({ cookieSession: true })
    : createAdminApi({ credential });
  destroyAdminWorkspace();
  destroySpeakerMonitor();
  destroyProviderCostsMonitor();
  activeManagementApi = api;
  const [context, memberResult] = await Promise.all([
    api.context(),
    api.members()
  ]);

  summaryRoot.replaceChildren();
  summaryRoot.append(
    element("p", {
      className: "family-name",
      text: context.family.displayName
    }),
    element("p", {
      className: "family-meta",
      text: `${context.person.displayName} · 家庭管理员`
    })
  );
  if (persistenceWarning) {
    summaryRoot.append(element("p", {
      className: "form-message",
      text: persistenceWarning,
      attributes: { role: "status" }
    }));
  }

  if (credential?.cookieSession === true) {
    const account=await api.account();
    if(!account.configured) {
      const setupButton=element("button",{text:"设置管理员账号",className:"primary-button",attributes:{type:"button"}});
      setupButton.addEventListener("click",()=>showPasswordLogin("setup"));summaryRoot.append(setupButton);
    }
    const logoutButton = element("button", {
      className: "primary-button",
      text: "退出管理员",
      attributes: { type: "button" }
    });
    const logoutFeedback = messageNode();
    logoutButton.addEventListener("click", async () => {
      logoutButton.disabled = true;
      try {
        await api.logout();
        showPasswordLogin();
      } catch (error) {
        logoutFeedback.textContent = errorText(error);
        logoutButton.disabled = false;
      }
    });
    summaryRoot.append(logoutButton, logoutFeedback);
  }

  membersRoot.replaceChildren();
  const list = element("div", {
    className: "member-list",
    attributes: { "aria-label": "家庭成员" }
  });
  for (const member of memberResult.members) {
    list.append(memberCard(member, api, () => openPairing(api, member)));
  }

  const form = element("form", { className: "member-form" });
  const nameField = labeledInput("新成员姓名", "displayName", "name");
  const roleField = element("label", { className: "field" });
  const select = element("select", {
    attributes: { name: "familyRole", required: "" }
  });
  for (const [value, text] of [
    ["adult", "成人"],
    ["child", "孩子"],
    ["elder", "长辈"]
  ]) {
    select.append(element("option", { text, attributes: { value } }));
  }
  roleField.append(element("span", { text: "成员角色" }), select);
  const feedback = messageNode();
  const submit = element("button", {
    className: "primary-button",
    text: "添加成员",
    attributes: { type: "submit" }
  });
  form.append(nameField, roleField, submit, feedback);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = true;
    feedback.textContent = "正在添加成员…";
    try {
      const data = new FormData(form);
      await api.addMember({
        displayName: data.get("displayName"),
        familyRole: data.get("familyRole")
      });
      feedback.textContent = "成员已添加。";
      await renderManagement(credential);
    } catch (error) {
      feedback.textContent = errorText(error);
      submit.disabled = false;
    }
  });

  membersRoot.append(
    element("h3", { className: "section-title", text: "家庭成员" }),
    list,
    element("h3", { className: "section-title", text: "添加成员" }),
    form
  );
  const countFeedback = element("p", { className: "form-message", attributes: { role: "status", "aria-live": "polite" } });
  countFeedback.hidden = true;
  membersRoot.append(countFeedback);
  activeMemberCountRefresh = createMemberCountRefresh({
    root: membersRoot, api, shouldRefresh: () => !document.hidden,
    onError: message => { countFeedback.textContent = message; countFeedback.hidden = message === ""; },
    onAuthenticationError: () => showAdminState("recovery-required")
  });
  showAdminPage("members");
  showAdminState("management");
}

async function openPreviewCredential() {
  const api = createAdminApi();
  const access = await api.adminAccessMode();
  if (access.mode !== "preview-auto") throw new Error("ADMIN_ACCESS_MODE_INVALID");
  return api.openPreviewAccess();
}

function showPasswordLogin(mode="login") {
  showAdminState("recovery-required");
  const root=document.querySelector('[data-state="recovery-required"]');
  showAdminAccountForm({root,api:createAdminApi({cookieSession:true}),mode,onSuccess:()=>renderManagement({cookieSession:true})});
}
function showLoginFailure(error) {
  const state=adminLoginState(error);
  if(state==="login") {showPasswordLogin();return;}
  showAdminState("recovery-required");
  const root=document.querySelector('[data-state="recovery-required"]');root.replaceChildren();
  root.append(element("p",{text:state==="forbidden"?"当前身份没有管理员权限。":"管理服务暂时无法连接，请重试。"}));
  const retry=element("button",{text:"重试",attributes:{type:"button"}});retry.addEventListener("click",()=>start());root.append(retry);
}

async function start() {
  showAdminState("initializing");
  clearLegacyStoredAdminCredential(window);
  const rawFragment = window.location.hash;
  const hasQuery = window.location.search !== "";
  if (rawFragment !== "" || hasQuery) {
    window.history.replaceState(null, "", ADMIN_CLEAN_PATH);
  }

  try {
    if (hasQuery) throw new Error("ADMIN_QUERY_FORBIDDEN");

    const webMode = await createAdminApi().adminWebMode();
    if (webMode.mode === "production") {
      try {
        await renderManagement({ cookieSession: true });
        return;
      } catch (error) {
        showLoginFailure(error);
        return;
      }
    }

    const credential = rawFragment !== ""
      ? captureAdminHandoff(rawFragment)
      : undefined;

    const status = await createAdminApi({ credential }).onboardingStatus();
    if (!status.initialized) {
      if (credential?.kind !== "bootstrap") throw new Error("ADMIN_BOOTSTRAP_REQUIRED");
      renderFamilySetup(credential);
      return;
    }
    if (credential?.kind === "entry") {
      try {
        await renderManagement(credential);
        return;
      } catch {}
    }
    credential = await openPreviewCredential();
    await renderManagement(credential);
  } catch (error) {
    showLoginFailure(error);
  }
}

window.addEventListener("pagehide", () => { destroyAdminWorkspace(); destroySpeakerMonitor(); destroyProviderCostsMonitor(); stopAgentDirectory(); stopMemberCountRefresh(); });

start();

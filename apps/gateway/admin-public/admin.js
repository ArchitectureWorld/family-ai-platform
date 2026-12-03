import { createDispatchPanel } from "./admin-dispatch.js";
import { createSpeakerMonitor } from "./admin-speakers.js";
import {
  ADMIN_CLEAN_PATH,
  captureAdminHandoff,
  clearLegacyStoredAdminCredential
} from "./admin-entry.js";
import { AdminApiError, createAdminApi } from "./admin-api.js";
import { applyAdminShellState } from "./admin-layout.js";
import { renderMemberAgentControls } from "./admin-agents.js";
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
const activationForm = document.querySelector("#admin-activation-form");
const activationCodeInput = document.querySelector("#admin-activation-code");
const activationFeedback = document.querySelector("#admin-activation-feedback");
const adminPageButtons = [...document.querySelectorAll("[data-admin-page]")];
const membersPage = document.querySelector("#admin-members-page");
const workspacePage = document.querySelector("#admin-workspace-page");
let activePairingDialog = null;
let activePairingTimer = null;
let activePairingDismissal = null;
let activeWorkspace = null;
let activeSpeakers = null;
let activeDispatch = null;
const dispatchPage = document.querySelector("#admin-dispatch-page");
const dispatchButton = document.querySelector('[data-admin-page="dispatch"]');
function closeDispatch(){activeDispatch?.destroy();activeDispatch=null;}

const devicesPage = document.querySelector("#admin-devices-page");
function destroySpeakerMonitor() {
  activeSpeakers?.destroy();
  activeSpeakers = null;
}
let activeManagementApi = null;

function destroyAdminWorkspace() {
  activeWorkspace?.destroy();
  activeWorkspace = null;
}

export function showAdminState(name) {
  if (!states.has(name)) throw new Error("ADMIN_STATE_INVALID");
  if (name !== "management") {
    destroyAdminWorkspace();
    destroySpeakerMonitor();
    closeDispatch();
    if(dispatchButton)dispatchButton.hidden=true;
    activeManagementApi = null;
  }
  applyAdminShellState(adminShell, name);
  for (const [stateName, element] of states) {
    element.hidden = stateName !== name;
  }
}

function showAdminPage(name) {
  if (!["members", "workspace", "devices", "dispatch"].includes(name)) {
    throw new Error("ADMIN_PAGE_INVALID");
  }
  devicesPage.hidden = name !== "devices";
  dispatchPage.hidden = name !== "dispatch";
  if(name==="dispatch"){
    if(!activeDispatch&&activeManagementApi)activeDispatch=createDispatchPanel({root:dispatchPage,api:activeManagementApi});
  }else closeDispatch();
  if (name === "devices" && activeSpeakers === null && activeManagementApi) {
    activeSpeakers = createSpeakerMonitor({
      root: devicesPage,
      api: activeManagementApi,
      onAuthenticationError: () => showAdminState("recovery-required")
    });
    void activeSpeakers.ready;
  } else if (name !== "devices") destroySpeakerMonitor();
  membersPage.hidden = name !== "members";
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
  if (error instanceof AdminApiError) {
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
      text: `${roleLabel(member.familyRole)} · ${member.activePersonalDeviceCount ?? 0} 台个人设备`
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
  renderMemberAgentControls({
    root: agentRoot,
    personRef: member.personRef,
    api
  });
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
        text: "在本机进入成员端",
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
    content.append(element("p", { className: "form-message", text: errorText(error) }));
  }
}

async function renderManagement(credential, persistenceWarning = "") {
  const api = credential?.cookieSession === true
    ? createAdminApi({ cookieSession: true })
    : createAdminApi({ credential });
  destroyAdminWorkspace();
  destroySpeakerMonitor();
  activeManagementApi = api;
  if(dispatchButton)void api.dispatchPilot().then(()=>{
    if(activeManagementApi===api)dispatchButton.hidden=false;
  }).catch(()=>{});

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
        showProductionActivation("已退出管理员。");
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
  showAdminPage("members");
  showAdminState("management");
}

async function openPreviewCredential() {
  const api = createAdminApi();
  const access = await api.adminAccessMode();
  if (access.mode !== "preview-auto") throw new Error("ADMIN_ACCESS_MODE_INVALID");
  return api.openPreviewAccess();
}

function showProductionActivation(message = "请输入本机 operator 刚生成的一次性激活码。") {
  showAdminState("recovery-required");
  if (activationForm) activationForm.hidden = false;
  if (activationFeedback) activationFeedback.textContent = message;
  activationCodeInput?.focus();
}

activationForm?.addEventListener("submit", async event => {
  event.preventDefault();
  const submit = activationForm.querySelector("button[type=submit]");
  if (submit) submit.disabled = true;
  if (activationFeedback) activationFeedback.textContent = "正在激活管理员设备…";
  try {
    await createAdminApi({ cookieSession: true }).activate(activationCodeInput?.value ?? "");
    if (activationCodeInput) activationCodeInput.value = "";
    await renderManagement({ cookieSession: true });
  } catch (error) {
    if (activationFeedback) activationFeedback.textContent = errorText(error);
    if (submit) submit.disabled = false;
  }
});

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
      if (rawFragment !== "") {
        showProductionActivation();
        return;
      }
      try {
        await renderManagement({ cookieSession: true });
        return;
      } catch (error) {
        showProductionActivation(errorText(error));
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
  } catch {
    showAdminState("recovery-required");
  }
}

window.addEventListener("pagehide", () => { destroyAdminWorkspace(); destroySpeakerMonitor(); });

start();

const SOURCES = { ready: "每 30 秒刷新已采集的缓存，不触发模型调用", stale: "采集数据已过期，金额仅为上次记录", unavailable: "暂时无法读取费用数据", not_configured: "尚未接入账单采集，余额与支出均未知" };
const PROVIDERS = { openai: "OpenAI", deepseek: "DeepSeek", openrouter: "OpenRouter" };
const STATES = { ready: "已采集", not_configured: "尚未接入", unavailable: "暂不可用", permission_required: "需要账单读取授权" };
const PROBLEMS = { credentials_missing: "尚未配置账单凭据", permission_required: "账单读取权限不足", upstream_unavailable: "账单服务暂不可用", invalid_response: "账单响应无法验证" };
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const time = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
const has = (object, key) => typeof key === "string" && Object.hasOwn(object, key);
const MAX_AGE_MS = 15 * 60 * 1000;

export function normalizeProviderCostsResponse(value) {
  const invalid = () => { throw new Error("ADMIN_PROVIDER_COSTS_RESPONSE_INVALID"); };
  const money = (input, monthly = false) => {
    if (input === null) return null;
    if (!record(input) || !Number.isFinite(input.value) || Math.abs(input.value) > 1e12 || !["USD", "CNY"].includes(input.currency)) invalid();
    if (monthly && (!time(input.periodStart) || !time(input.periodEnd) || Date.parse(input.periodStart) >= Date.parse(input.periodEnd))) invalid();
    return { value: input.value, currency: input.currency, ...(monthly ? { periodStart: input.periodStart, periodEnd: input.periodEnd } : {}) };
  };
  if (!record(value) || value.protocolVersion !== 1 || !has(SOURCES, value.sourceState) ||
      !(value.sampledAt === null || time(value.sampledAt)) || !Array.isArray(value.accounts) || value.accounts.length > 32) invalid();
  if (["ready", "stale"].includes(value.sourceState) ? value.sampledAt === null : (value.sampledAt !== null || value.accounts.length !== 0)) invalid();
  const accounts = value.accounts.map(a => {
    if (!record(a) || typeof a.accountId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(a.accountId) ||
        typeof a.displayName !== "string" || !/^[\p{L}\p{N} _().+\-]{1,80}$/u.test(a.displayName) ||
        !has(PROVIDERS, a.provider) || !has(STATES, a.status) || !(a.collectedAt === null || time(a.collectedAt)) ||
        !(a.problemCode === null || has(PROBLEMS, a.problemCode))) invalid();
    const remainingCredit = money(a.remainingCredit);
    const monthlySpend = money(a.monthlySpend, true);
    if (a.status !== "ready" && (remainingCredit !== null || monthlySpend !== null || a.collectedAt !== null || a.problemCode === null)) invalid();
    if (a.status === "ready" && (a.collectedAt === null || a.problemCode !== null || (remainingCredit === null && monthlySpend === null))) invalid();
    if (a.provider === "openai" && remainingCredit !== null) invalid();
    return { accountId: a.accountId, displayName: a.displayName, provider: a.provider, status: a.status, remainingCredit, monthlySpend, collectedAt: a.collectedAt, problemCode: a.problemCode };
  });
  if (new Set(accounts.map(a => a.accountId)).size !== accounts.length) invalid();
  return { protocolVersion: 1, sourceState: value.sourceState, sampledAt: value.sampledAt, accounts };
}

export function createProviderCostsMonitor({ root, api, documentRef = document, now = () => new Date(),
  setIntervalImpl = globalThis.setInterval, clearIntervalImpl = globalThis.clearInterval, onAuthenticationError = () => {} }) {
  let destroyed = false; let pending = false; let snapshot = null; let timer = null;
  const abort = new AbortController();
  const node = (tag, text, className) => {
    const result = documentRef.createElement(tag);
    if (text !== undefined) result.textContent = text;
    if (className) result.className = className;
    return result;
  };
  const format = amount => amount === null ? "未知 / 未接入" : `${amount.value.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 6 })} ${amount.currency}`;
  const utc = value => `${new Date(value).toISOString().slice(0, 19).replace("T", " ")} UTC`;
  function render(message) {
    const heading = node("div", undefined, "overview-section-heading");
    heading.append(node("h2", "模型账户与额度"));
    const refresh = node("button", "刷新缓存", "secondary-button");
    refresh.setAttribute("type", "button"); refresh.disabled = pending || destroyed;
    refresh.addEventListener("click", () => { void update(); }); heading.append(refresh);
    const localStale = snapshot?.sampledAt && now().getTime() - Date.parse(snapshot.sampledAt) > MAX_AGE_MS;
    const source = localStale ? "stale" : snapshot?.sourceState ?? "unavailable";
    const status = node("p", message ?? SOURCES[source], "overview-section-note"); status.setAttribute("role", "status");
    const cards = node("div", undefined, "provider-cost-grid");
    for (const a of snapshot?.accounts ?? []) {
      const stale = source === "stale" || (a.collectedAt !== null && now().getTime() - Date.parse(a.collectedAt) > MAX_AGE_MS);
      const card = node("article", undefined, "provider-cost-card");
      card.append(node("h3", a.displayName), node("p", `${PROVIDERS[a.provider]} · ${stale ? "已过期，仅供参考" : STATES[a.status]}`, "overview-section-note"));
      card.append(node("p", `${stale ? "上次记录 · " : ""}剩余 Credit`, "eyebrow"), node("p", format(a.remainingCredit), "provider-credit-amount"));
      card.append(node("p", `${stale ? "上次记录 · " : ""}Monthly spend · 月度支出`), node("p", format(a.monthlySpend), "provider-spend-amount"));
      if (a.monthlySpend) card.append(node("p", `${utc(a.monthlySpend.periodStart)} 至 ${utc(a.monthlySpend.periodEnd)}（截至此时，结束时间不含）`, "overview-section-note"));
      if (a.provider === "openai") card.append(node("p", "OpenAI 组织级 Costs 包含该组织其他应用用量，不等同最终账单金额，也不是剩余额度；订阅额度不在此推算。", "overview-section-note"));
      card.append(node("p", `采集时间：${a.collectedAt ?? "尚无成功采集"}`, "overview-section-note"));
      if (a.problemCode) card.append(node("p", PROBLEMS[a.problemCode], "provider-cost-warning"));
      cards.append(card);
    }
    root.replaceChildren(heading, status, node("p", "按模型账户统计，同一账户可被多个助理共用；不会重复计入每个助理，也不会将账单数据送给模型。", "overview-section-note"), cards);
    if (source === "ready" && snapshot.accounts.length === 0) root.append(node("p", "尚未登记模型账户。"));
  }
  function stop() { if (timer !== null) clearIntervalImpl(timer); timer = null; abort.abort(); }
  async function update() {
    if (destroyed) return;
    render();
    if (pending) return;
    pending = true;
    try {
      const value = await api.providerCosts({ signal: abort.signal });
      if (destroyed) return;
      snapshot = normalizeProviderCostsResponse(value);
      pending = false; render();
    } catch (error) {
      if (destroyed) return;
      pending = false; snapshot = null;
      if (error?.status === 401 || error?.status === 403) {
        stop(); destroyed = true; render("管理员授权已失效，请重新进入管理页面。"); onAuthenticationError();
      } else render("暂时无法读取费用数据，请稍后重试。");
    } finally { pending = false; }
  }
  timer = setIntervalImpl(() => { if (!documentRef.hidden) void update(); }, 30000);
  return { ready: update(), destroy() { destroyed = true; stop(); snapshot = null; root.replaceChildren(); } };
}

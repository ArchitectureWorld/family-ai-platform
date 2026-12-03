import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const adminPublic = fileURLToPath(new URL("../admin-public/", import.meta.url));
const entryModuleUrl = pathToFileURL(join(adminPublic, "admin-entry.js")).href;
const apiModuleUrl = pathToFileURL(join(adminPublic, "admin-api.js")).href;
const pairingModuleUrl = pathToFileURL(join(adminPublic, "admin-pairing.js")).href;
const layoutModuleUrl = pathToFileURL(join(adminPublic, "admin-layout.js")).href;
const token = `${"A".repeat(42)}A`;

async function entryModule() {
  return import(`${entryModuleUrl}?test=${Date.now()}-${Math.random()}`);
}

async function apiModule() {
  return import(`${apiModuleUrl}?test=${Date.now()}-${Math.random()}`);
}

async function pairingModule() {
  return import(`${pairingModuleUrl}?test=${Date.now()}-${Math.random()}`);
}

async function layoutModule() {
  return import(`${layoutModuleUrl}?test=${Date.now()}-${Math.random()}`);
}

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key)
  };
}

describe("Admin Web entry boundary", () => {
  it("captures exact entry and bootstrap fragments and rejects ambiguous material", async () => {
    const { captureAdminHandoff } = await entryModule();

    expect(
      captureAdminHandoff(
        `#entrySessionRef=entry-session%3Apreview-admin&token=${token}`
      )
    ).toEqual({
      kind: "entry",
      entrySessionRef: "entry-session:preview-admin",
      token
    });
    expect(
      captureAdminHandoff(
        `#deviceRef=device%3Atest&bootstrapToken=${token}`
      )
    ).toEqual({
      kind: "bootstrap",
      deviceRef: "device:test",
      token
    });

    for (const value of [
      "",
      `?entrySessionRef=entry-session%3Apreview-admin&token=${token}`,
      `#entrySessionRef=entry-session%3Apreview-admin&token=${token}&extra=1`,
      `#entrySessionRef=entry-session%3Apreview-admin&token=${token}&token=${token}`,
      `#deviceRef=device%3Atest&bootstrapToken=${token}&token=${token}`,
      "#entrySessionRef=entry-session%3Apreview-admin&token=short",
      `#entrySessionRef=person%3Awrong-kind&token=${token}`
    ]) {
      expect(() => captureAdminHandoff(value), value).toThrow("ADMIN_HANDOFF_INVALID");
    }
  });

  it("keeps current-page credentials usable without exposing storage read or write APIs", async () => {
    const entry = await entryModule();
    expect(entry).not.toHaveProperty("readStoredAdminCredential");
    expect(entry).not.toHaveProperty("writeStoredAdminCredential");
    const credential = entry.captureAdminHandoff(
      `#entrySessionRef=entry-session%3Apreview-admin&token=${token}`
    );

    expect(entry.adminHeaders(credential)).toEqual({
      Authorization: `Bearer ${token}`,
      "X-Entry-Session-Ref": "entry-session:preview-admin"
    });
    expect(entry.adminHeaders({
      kind: "bootstrap",
      deviceRef: "device:test",
      token
    })).toEqual({
      Authorization: `Bearer ${token}`,
      "X-Device-Ref": "device:test"
    });
  });

  it("clears only the exact legacy sessionStorage key without reading credential material", async () => {
    const { clearLegacyStoredAdminCredential } = await entryModule();
    const storage = memoryStorage({
      "family-ai.admin.credential": `legacy-${token}`,
      "family-ai.admin.unrelated": "preserve-me"
    });
    const getItem = vi.spyOn(storage, "getItem");
    const setItem = vi.spyOn(storage, "setItem");

    expect(clearLegacyStoredAdminCredential({ sessionStorage: storage })).toBe(true);
    expect(storage.getItem("family-ai.admin.credential")).toBeNull();
    expect(storage.getItem("family-ai.admin.unrelated")).toBe("preserve-me");
    expect(getItem).toHaveBeenCalledTimes(2);
    expect(setItem).not.toHaveBeenCalled();
  });

  it("fails closed when legacy storage cannot be accessed or cleared", async () => {
    const { clearLegacyStoredAdminCredential } = await entryModule();
    const leakingWindow = {
      get sessionStorage(): never {
        throw new Error(`storage-private-${token}`);
      }
    };
    const leakingStorage = {
      removeItem(): never {
        throw new Error(`remove-private-${token}`);
      }
    };

    expect(clearLegacyStoredAdminCredential(leakingWindow)).toBe(false);
    expect(clearLegacyStoredAdminCredential({ sessionStorage: leakingStorage })).toBe(false);
  });

  it("emits the formal authentication headers for current-page bootstrap flow", async () => {
    const { adminHeaders } = await entryModule();
    const credential = {
      kind: "entry",
      entrySessionRef: "entry-session:preview-admin",
      token
    };

    expect(adminHeaders(credential)).toEqual({
      Authorization: `Bearer ${token}`,
      "X-Entry-Session-Ref": "entry-session:preview-admin"
    });
    expect(adminHeaders({
      kind: "bootstrap",
      deviceRef: "device:test",
      token
    })).toEqual({
      Authorization: `Bearer ${token}`,
      "X-Device-Ref": "device:test"
    });
  });
});

describe("Admin Web responsive state", () => {
  it("widens only the management state", async () => {
    const { applyAdminShellState } = await layoutModule();
    const classes = new Set<string>();
    const shell = {
      classList: {
        toggle(name: string, force: boolean) {
          if (force) classes.add(name);
          else classes.delete(name);
        }
      }
    };

    applyAdminShellState(shell, "management");
    expect([...classes]).toEqual(["is-management"]);

    for (const state of [
      "initializing",
      "create-family",
      "recovery-required"
    ]) {
      applyAdminShellState(shell, state);
      expect([...classes], state).toEqual([]);
    }
    expect(() => applyAdminShellState(null, "management"))
      .toThrow("ADMIN_SHELL_INVALID");
  });
});

describe("Admin Web API client", () => {
  it("normalizes only the exact approved Agent catalog and strips private fields", async () => {
    const { createAdminApi } = await apiModule();
    const approved = [
      ["agent:hermes-jarvis", "家庭管家", "idle", "空闲"],
      ["agent:hermes-zzh", "助理甲", "working", "工作中"],
      ["agent:hermes-nsy", "助理乙", "problem", "有问题"]
    ].map(([agentRef, displayName, status, statusLabel]) => ({
      agentRef,
      displayName,
      status,
      statusLabel,
      activeTurnCount: 0,
      lastCheckedAt: "2026-08-28T12:00:00.000Z",
      publicProblem: status === "problem" ? "Agent 当前无法连接。" : null,
      providerProfileRef: "provider-profile:private",
      home: "/srv/private/runtime",
      profile: "profile_b",
      serviceToken: "secret"
    }));
    const api = createAdminApi({
      credential: { kind: "entry", entrySessionRef: "entry-session:preview-admin", token },
      fetchImpl: async () => Response.json({ protocolVersion: 1, agents: approved })
    });

    expect(await api.agents()).toMatchObject({
      protocolVersion: 1,
      agents: [
        { agentRef: "agent:hermes-jarvis", displayName: "家庭管家", system: true, runtime: "available", runtimeLabel: "可用" },
        { agentRef: "agent:hermes-zzh", displayName: "助理甲", system: false, runtime: "available", runtimeLabel: "可用" },
        { agentRef: "agent:hermes-nsy", displayName: "助理乙", system: false, runtime: "unavailable", runtimeLabel: "不可用" }
      ]
    });
    const catalog = await api.agents();
    expect(catalog.agents[0]).toMatchObject({ status: "idle", availabilityLabel: "在线空闲", lastCheckedAt: "2026-08-28T12:00:00.000Z", publicProblem: null });
    expect(catalog.agents[1]).toMatchObject({ status: "working", availabilityLabel: "处理中" });
    expect(catalog.agents[2]).toMatchObject({ status: "problem", availabilityLabel: "连接异常", publicProblem: "Agent 当前无法连接。" });
    for (const [problem, label, runtime] of [
      ["Agent 尚未配置。", "尚未接入", "unavailable"],
      ["Agent 当前无法连接。", "连接异常", "unavailable"],
      ["Agent 任务执行超时。", "任务超时", "available"],
      ["Agent 最近一次调用失败。", "最近任务失败", "available"]
    ]) {
      const classified = createAdminApi({ credential: { kind: "entry", entrySessionRef: "entry-session:preview-admin", token }, fetchImpl: async () => Response.json({ protocolVersion: 1, agents: approved.map(agent => ({ ...agent, status: "problem", statusLabel: "有问题", publicProblem: problem })) }) });
      expect((await classified.agents()).agents[1]).toMatchObject({ availabilityLabel: label, runtime, publicProblem: problem });
    }
    expect(JSON.stringify(await api.agents())).not.toMatch(
      /providerProfileRef|home|profile|serviceToken|private/u
    );

    for (const agents of [
      approved.slice(0, 2),
      [...approved, approved[2]],
      approved.map((agent) => agent.agentRef === "agent:hermes-nsy" ? { ...agent, displayName: "新名字" } : agent),
      [...approved, { ...approved[2], agentRef: "agent:unexpected" }]
    ]) {
      const driftedApi = createAdminApi({
        credential: { kind: "entry", entrySessionRef: "entry-session:preview-admin", token },
        fetchImpl: async () => Response.json({ protocolVersion: 1, agents })
      });
      await expect(driftedApi.agents()).rejects.toMatchObject({
        code: "ADMIN_AGENTS_INVALID",
        status: 502
      });
    }
  });

  it("uses public status plus strict bootstrap and family-admin requests", async () => {
    const { createAdminApi, normalizeDisplayName, normalizeFamilyRole } = await apiModule();
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      requests.push({ url, init });
      if (url === "/api/v1/onboarding/status") {
        return Response.json({ initialized: false });
      }
      if (url === "/api/v1/onboarding/family") {
        return Response.json({
          family: { familyRef: "family:preview", displayName: "我的家庭" },
          owner: { personRef: "person:owner", displayName: "管理员" },
          device: { deviceRef: "device:preview-admin", displayName: "管理电脑" },
          entries: {
            admin: {
              entrySessionRef: "entry-session:preview-admin",
              token
            },
            personal: {
              entrySessionRef: "entry-session:preview-personal",
              token: `${"B".repeat(42)}A`
            }
          }
        }, { status: 201 });
      }
      if (url === "/api/v1/portal/context") {
        return Response.json({
          protocolVersion: 1,
          audience: "family_admin",
          entrySessionRef: "entry-session:preview-admin",
          family: { familyRef: "family:preview", displayName: "我的家庭" },
          person: { personRef: "person:owner", displayName: "管理员" },
          membership: { familyRole: "owner" },
          device: { deviceRef: "device:preview-admin", displayName: "管理电脑" }
        });
      }
      if (url === "/api/v1/admin/preview-entry" && init.method === "POST") {
        return Response.json({ persisted: true });
      }
      if (url === "/api/v1/admin/members" && (init.method ?? "GET") === "GET") {
        return Response.json({
          members: [{
            personRef: "person:owner",
            displayName: "管理员",
            familyRole: "owner",
            status: "active",
            entryStatus: "active",
            activePersonalDeviceCount: 1
          }]
        });
      }
      if (url === "/api/v1/admin/members" && init.method === "POST") {
        return Response.json({
          member: {
            personRef: "person:child",
            displayName: "小明",
            familyRole: "child",
            status: "active",
            entryStatus: "unclaimed",
            activePersonalDeviceCount: 0
          }
        }, { status: 201 });
      }
      return Response.json({ code: "UNEXPECTED" }, { status: 500 });
    });

    expect(normalizeDisplayName("  小明  ")).toBe("小明");
    expect(normalizeFamilyRole("child")).toBe("child");
    expect(() => normalizeDisplayName("   ")).toThrow("ADMIN_DISPLAY_NAME_INVALID");
    expect(() => normalizeFamilyRole("owner")).toThrow("ADMIN_FAMILY_ROLE_INVALID");

    const bootstrapApi = createAdminApi({
      fetchImpl,
      credential: { kind: "bootstrap", deviceRef: "device:test", token }
    });
    expect(await bootstrapApi.onboardingStatus()).toEqual({ initialized: false });
    const initialized = await bootstrapApi.createFamily({
      familyName: "我的家庭",
      ownerName: "管理员",
      deviceName: "管理电脑"
    });
    expect(initialized.adminCredential).toEqual({
      kind: "entry",
      entrySessionRef: "entry-session:preview-admin",
      token
    });

    const entryApi = createAdminApi({
      fetchImpl,
      credential: initialized.adminCredential
    });
    expect(await entryApi.persistPreviewCredential()).toEqual({ persisted: true });
    expect((await entryApi.context()).audience).toBe("family_admin");
    expect((await entryApi.members()).members).toHaveLength(1);
    expect((await entryApi.addMember({
      displayName: " 小明 ",
      familyRole: "child"
    })).member.personRef).toBe("person:child");

    expect(requests[0]).toMatchObject({
      url: "/api/v1/onboarding/status",
      init: { method: "GET" }
    });
    expect(requests[0]!.init.headers).toBeUndefined();
    expect(requests[1]!.init.headers).toMatchObject({
      Authorization: `Bearer ${token}`,
      "X-Device-Ref": "device:test",
      "Content-Type": "application/json"
    });
    for (const request of requests.slice(2)) {
      expect(request.init.headers).toMatchObject({
        Authorization: `Bearer ${token}`,
        "X-Entry-Session-Ref": "entry-session:preview-admin"
      });
    }
    expect(requests[2]).toMatchObject({
      url: "/api/v1/admin/preview-entry",
      init: { method: "POST" }
    });
  });

  it("discovers Preview auto mode and opens direct access without a code or credential", async () => {
    const { createAdminApi } = await apiModule();
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      requests.push({ url, init });
      return url === "/api/v1/admin/access-mode"
        ? Response.json({ mode: "preview-auto" })
        : Response.json({
            adminCredential: {
              kind: "entry",
              entrySessionRef: "entry-session:preview-admin",
              token
            }
          });
    });

    const api = createAdminApi({ fetchImpl });
    await expect(api.adminAccessMode()).resolves.toEqual({ mode: "preview-auto" });
    const credential = await api.openPreviewAccess();
    expect(credential).toEqual({
      kind: "entry",
      entrySessionRef: "entry-session:preview-admin",
      token
    });
    expect(requests).toEqual([
      {
        url: "/api/v1/admin/access-mode",
        init: { method: "GET" }
      },
      {
        url: "/api/v1/admin/preview-access",
        init: { method: "POST" }
      }
    ]);

    const malformedModeApi = createAdminApi({
      fetchImpl: async () => Response.json({ mode: "password" })
    });
    await expect(malformedModeApi.adminAccessMode())
      .rejects.toMatchObject({
        name: "AdminApiError",
        code: "ADMIN_ACCESS_MODE_RESPONSE_INVALID",
        status: 502
      });

    const malformedCredentialApi = createAdminApi({
      fetchImpl: async () => Response.json({
        adminCredential: {
          kind: "entry",
          entrySessionRef: "entry-session:preview-admin",
          token: "short"
        }
      })
    });
    await expect(malformedCredentialApi.openPreviewAccess())
      .rejects.toMatchObject({
        name: "AdminApiError",
        code: "ADMIN_PREVIEW_ACCESS_RESPONSE_INVALID",
        status: 502
      });
  });

  it("supports cookie-backed production activation without serializing credentials", async () => {
    const { createAdminApi } = await apiModule();
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      requests.push({ url: String(input), init });
      return Response.json({ activated: true });
    });
    const api = createAdminApi({ fetchImpl, cookieSession: true });
    await expect(api.activate("ABCDE-FGHJK")).resolves.toEqual({ activated: true });
    expect(requests).toEqual([{
      url: "/api/v1/admin/activate",
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Family-AI-Web-Request": "1"
        },
        body: JSON.stringify({ code: "ABCDE-FGHJK" })
      }
    }]);
    expect(JSON.stringify(requests)).not.toContain(token);
  });

  it("logs out the cookie-backed administrator without sending an Entry token", async () => {
    const { createAdminApi } = await apiModule();
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      requests.push({ url: String(input), init });
      return Response.json({ loggedOut: true });
    });
    const api = createAdminApi({ fetchImpl, cookieSession: true });
    await expect(api.logout()).resolves.toEqual({ loggedOut: true });
    expect(requests).toEqual([{
      url: "/api/v1/admin/logout",
      init: {
        method: "POST",
        headers: { "X-Family-AI-Web-Request": "1" }
      }
    }]);
    expect(JSON.stringify(requests)).not.toContain(token);
  });

  it("validates the explicit Admin Web mode without using Preview access endpoints", async () => {
    const { createAdminApi } = await apiModule();
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      requests.push({ url: String(input), init });
      return Response.json({ mode: "production" });
    });
    const api = createAdminApi({ fetchImpl });
    await expect(api.adminWebMode()).resolves.toEqual({ mode: "production" });
    expect(requests).toEqual([{
      url: "/api/v1/admin/web-mode",
      init: { method: "GET" }
    }]);
  });

  it("creates and revokes pairing material only through the selected member", async () => {
    const { createAdminApi } = await apiModule();
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      requests.push({ url, init });
      if (
        url === "/api/v1/admin/members/person%3Achild/pairing-codes" &&
        init.method === "POST"
      ) {
        return Response.json({
          protocolVersion: 1,
          pairing: {
            pairingRef: "pairing:preview",
            code: "ABCD-EFGH",
            expiresAt: "2030-01-01T00:05:00.000Z",
            status: "active"
          },
          family: { displayName: "我的家庭" },
          person: { displayName: "小明" },
          qr: {
            payload: {
              version: 1,
              gateway: "https://10.80.110.84:9443",
              pairingRef: "pairing:preview",
              code: "ABCD-EFGH",
              expiresAt: "2030-01-01T00:05:00.000Z"
            },
            url: "familyai://pair#redacted"
          }
        }, { status: 201 });
      }
      if (
        url === "/api/v1/admin/pairing-codes/pairing%3Apreview" &&
        init.method === "DELETE"
      ) {
        return Response.json({
          protocolVersion: 1,
          pairingRef: "pairing:preview",
          status: "revoked"
        });
      }
      return Response.json({ code: "UNEXPECTED" }, { status: 500 });
    });
    const api = createAdminApi({
      fetchImpl,
      credential: {
        kind: "entry",
        entrySessionRef: "entry-session:preview-admin",
        token
      }
    });

    expect((await api.createPairing("person:child")).pairing.code).toBe("ABCD-EFGH");
    expect((await api.revokePairing("pairing:preview")).status).toBe("revoked");
    expect(requests.map(request => [request.url, request.init.method])).toEqual([
      ["/api/v1/admin/members/person%3Achild/pairing-codes", "POST"],
      ["/api/v1/admin/pairing-codes/pairing%3Apreview", "DELETE"]
    ]);
    for (const request of requests) {
      expect(request.init.headers).toMatchObject({
        Authorization: `Bearer ${token}`,
        "X-Entry-Session-Ref": "entry-session:preview-admin"
      });
    }
  });
});

describe("Admin Web pairing presentation", () => {
  it("revokes an unconsumed active code once when its dialog is dismissed", async () => {
    const { createPairingDismissalGuard } = await pairingModule();
    const revokePairing = vi.fn(async () => ({ status: "revoked" }));
    const guard = createPairingDismissalGuard({
      pairing: {
        pairingRef: "pairing:preview",
        code: "ABCD-EFGH",
        expiresAt: "2030-01-01T00:05:00.000Z"
      },
      revokePairing,
      now: () => Date.parse("2030-01-01T00:04:00.000Z")
    });

    await expect(guard.revoke()).resolves.toBe(true);
    await expect(guard.revoke()).resolves.toBe(false);
    expect(revokePairing).toHaveBeenCalledTimes(1);
    expect(revokePairing).toHaveBeenCalledWith("pairing:preview");

    const expired = createPairingDismissalGuard({
      pairing: {
        pairingRef: "pairing:expired",
        code: "ABCD-EFGH",
        expiresAt: "2030-01-01T00:05:00.000Z"
      },
      revokePairing,
      now: () => Date.parse("2030-01-01T00:05:00.000Z")
    });
    await expect(expired.revoke()).resolves.toBe(false);
    expect(revokePairing).toHaveBeenCalledTimes(1);

    const disarmed = createPairingDismissalGuard({
      pairing: {
        pairingRef: "pairing:disarmed",
        code: "ABCD-EFGH",
        expiresAt: "2030-01-01T00:05:00.000Z"
      },
      revokePairing,
      now: () => Date.parse("2030-01-01T00:04:00.000Z")
    });
    disarmed.disarm();
    await expect(disarmed.revoke()).resolves.toBe(false);
    expect(revokePairing).toHaveBeenCalledTimes(1);
  });

  it("builds a same-origin fragment handoff, QR, and deterministic expiry", async () => {
    const {
      memberHandoffUrl,
      pairingCountdown,
      pairingQrSvg
    } = await pairingModule();
    const pairing = {
      pairingRef: "pairing:preview",
      code: "ABCD-EFGH",
      expiresAt: "2030-01-01T00:05:00.000Z"
    };
    const url = memberHandoffUrl("https://10.80.110.84:9443", pairing);

    expect(url).toBe(
      "https://10.80.110.84:9443/member/#pairingRef=pairing%3Apreview&code=ABCD-EFGH"
    );
    expect(new URL(url).search).toBe("");
    expect(() => memberHandoffUrl("http://10.80.110.84:9443", pairing))
      .toThrow("ADMIN_PAIRING_ORIGIN_INVALID");
    expect(() => memberHandoffUrl("https://example.com", pairing))
      .toThrow("ADMIN_PAIRING_ORIGIN_INVALID");

    expect(pairingCountdown(
      pairing.expiresAt,
      Date.parse("2030-01-01T00:03:59.000Z")
    )).toEqual({
      expired: false,
      remainingSeconds: 61,
      label: "1:01"
    });
    expect(pairingCountdown(
      pairing.expiresAt,
      Date.parse("2030-01-01T00:05:00.000Z")
    )).toEqual({
      expired: true,
      remainingSeconds: 0,
      label: "已过期"
    });

    const svg = pairingQrSvg(
      url,
      (_value: string, options: { title: string }) =>
        `<svg><title>${options.title}</title><path d="M0 0"></path></svg>`
    );
    expect(svg).toContain("<svg");
    expect(svg).toContain("Family AI Member Web pairing");
    expect(svg).not.toContain("ABCD-EFGH");
  });

  it("builds a same-origin member handoff for the unified Tailscale entry", async () => {
    const { memberHandoffUrl } = await pairingModule();
    const pairing = {
      pairingRef: "pairing:preview",
      code: "ABCD-EFGH",
      expiresAt: "2030-01-01T00:05:00.000Z"
    };

    expect(memberHandoffUrl(
      "https://gateway-host.tail000000.ts.net:8793",
      pairing
    )).toBe(
      "https://gateway-host.tail000000.ts.net:8793/member/#pairingRef=pairing%3Apreview&code=ABCD-EFGH"
    );
    expect(() => memberHandoffUrl(
      "http://gateway-host.tail000000.ts.net:8793",
      pairing
    )).toThrow("ADMIN_PAIRING_ORIGIN_INVALID");
    expect(() => memberHandoffUrl(
      "https://gateway-host.tail000000.ts.net.evil.example:8793",
      pairing
    )).toThrow("ADMIN_PAIRING_ORIGIN_INVALID");
    expect(() => memberHandoffUrl(
      "https://gateway-host.tail000000.ts.net:9443",
      pairing
    )).toThrow("ADMIN_PAIRING_ORIGIN_INVALID");
  });
});

 describe("private administrator pairing entry", () => {
  it("maps only the approved private entry to the approved public member root", async () => {
    const { memberHandoffUrl } = await pairingModule();
    const pairing = { pairingRef: "pairing:preview", code: "ABCD-EFGH", expiresAt: "2030-01-01T00:05:00.000Z" };
    expect(memberHandoffUrl("https://10.80.1.3:18444", pairing)).toBe("https://yr-ai.iepose.cn/#pairingRef=pairing%3Apreview&code=ABCD-EFGH");
    expect(memberHandoffUrl("https://10.80.110.84:18444", pairing)).toBe("https://10.80.110.84:18444/#pairingRef=pairing%3Apreview&code=ABCD-EFGH");
    for (const origin of ["http://10.80.1.3:18444", "https://10.80.1.4:18444", "https://10.80.1.3:9443", "https://yr-ai.iepose.cn", "https://user@10.80.1.3:18444", "https://10.80.1.3:18444/admin", "https://10.80.1.3:18444/?x=1", "https://10.80.1.3:18444/#x"]) {
      expect(() => memberHandoffUrl(origin, pairing)).toThrow("ADMIN_PAIRING_ORIGIN_INVALID");
    }
  });
});

it("projects only validated current health and safe history into the folded Agent view", async () => {
  const {createAdminApi} = await apiModule();
  const refs = ["agent:hermes-jarvis","agent:hermes-zzh","agent:hermes-nsy"];
  const names = ["家庭管家","助理甲","助理乙"];
  const recent = {status:"failed",completedAt:"2026-10-10T05:00:00.000Z",errorCode:"PROVIDER_TIMEOUT",publicError:"调用超时。",source:"gateway_invocation_history"};
  const agents = refs.map((agentRef,i)=>({agentRef,displayName:names[i],status:"idle",statusLabel:"空闲",activeTurnCount:0,lastCheckedAt:"2026-10-12T05:00:00.000Z",publicProblem:null,healthStatus:"online",healthCheckedAt:"2026-10-12T05:00:00.000Z",recentInvocation:recent}));
  const apiFor = list => createAdminApi({credential:{kind:"entry",entrySessionRef:"entry-session:synthetic",token},fetchImpl:async()=>Response.json({protocolVersion:1,agents:list})});
  expect((await apiFor(agents).agents()).agents[1]).toMatchObject({status:"idle",healthStatus:"online",recentInvocation:recent});
  for (const bad of [{...recent,publicError:"SENTINEL_PRIVATE"},{...recent,source:"provider-profile:private"},{...recent,token:"PRIVATE"}]) {
    await expect(apiFor(agents.map(a=>({...a,recentInvocation:bad}))).agents()).rejects.toMatchObject({code:"ADMIN_AGENTS_INVALID"});
  }
});

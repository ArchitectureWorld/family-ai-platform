import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderAdapter } from "@family-ai/provider-adapter-sdk";
import {
  HermesCliProviderAdapter,
  ProviderAdapterRouter
} from "@family-ai/provider-adapter-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatWorkProviderRepository } from "../src/chatWorkProvider.js";
import { openGatewayDatabase } from "../src/database.js";
import {
  AgentStatusService,
  statusFor,
  type AgentStatusInput
} from "../src/agentStatus.js";

const checkedAt = "2026-07-28T12:00:00.000Z";

function snapshot(input: Partial<AgentStatusInput> = {}) {
  return statusFor({
    runtime: "active",
    health: "online",
    pending: 0,
    stalePending: 0,
    latestFailedAt: null,
    latestSucceededAt: null,
    checkedAt,
    ...input
  });
}

describe("Agent status aggregation", () => {
  it("applies problem over working over idle precedence", () => {
    expect(snapshot({ health: "offline", pending: 2 }).status).toBe("problem");
    expect(snapshot({ pending: 2 }).status).toBe("working");
    expect(snapshot().status).toBe("idle");
    expect(snapshot({ pending: 2, stalePending: 1 }).status).toBe("problem");
  });

  it("publishes only bounded problem text without private diagnostics", () => {
    const result = snapshot({
      health: "offline",
      privateError: {
        error_json: "/private/runtime/provider-session:secret",
        externalSessionRef: "external-session:secret"
      }
    });

    expect(result.publicProblem).toBe("Agent 当前无法连接。");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("error_json");
    expect(serialized).not.toContain("external-session");
    expect(serialized).not.toContain("/home/");
  });

  it("uses the fixed stalled-turn problem for pending work past timeout and grace", () => {
    const result = snapshot({ pending: 1, stalePending: 1 });
    expect(result.status).toBe("problem");
    expect(result.publicProblem).toBe("Agent 任务执行超时。");
  });

  it("keeps recovered service idle while retaining its last failed invocation", () => {
    const result = snapshot({
      latestSucceededAt: "2026-07-28T11:59:00.000Z",
      latestFailedAt: "2026-07-28T12:00:00.000Z"
    });
    expect(result.status).toBe("idle");
    expect(result.publicProblem).toBeNull();
    expect(result.recentInvocation).toMatchObject({ status: "failed", completedAt: checkedAt, source: "gateway_invocation_history" });
  });
  it("does not require a successful model record to recognize an online idle service", () => {
    expect(snapshot({latestFailedAt: checkedAt, latestSucceededAt: null})).toMatchObject({status: "idle", publicProblem: null, recentInvocation: {status: "failed"}});
    expect(snapshot()).toMatchObject({status: "idle", recentInvocation: {status: "none", completedAt: null}});
  });
  it("keeps an active request orange after a historical failure", () => {
    expect(snapshot({pending: 1, latestFailedAt: checkedAt})).toMatchObject({status: "working", publicProblem: null});
  });
  it.each(["offline", "degraded"] as const)("preserves a current %s health result independently of history", health => {
    expect(snapshot({health, latestSucceededAt: checkedAt})).toMatchObject({status: "problem", healthStatus: health});
  });
  it("continues reporting current degraded health after repeated failed calls", () => {
    expect(snapshot({health: "degraded", pending: 1, latestFailedAt: checkedAt})).toMatchObject({status: "problem", publicProblem: "Agent 当前无法连接。"});
  });

});

describe("AgentStatusService", () => {
  const directories: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("caches adapter health for at most five seconds", async () => {
    const directory = mkdtempSync(join(tmpdir(), "family-ai-agent-status-"));
    directories.push(directory);
    const db = openGatewayDatabase(join(directory, "gateway.sqlite"), { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" });
    db.prepare(
      `INSERT INTO provider_profiles
       (provider_profile_ref, provider_kind, display_name, created_at)
       VALUES(?, 'fake', 'Fake', ?)`
    ).run("provider-profile:fake-local", checkedAt);
    db.prepare(
      "INSERT INTO agents(agent_ref, display_name, created_at) VALUES(?, 'Agent', ?)"
    ).run("agent:test", checkedAt);
    db.prepare(
      `INSERT INTO agent_runtime_bindings
       (agent_ref, provider_profile_ref, status, created_at, updated_at)
       VALUES(?, ?, 'active', ?, ?)`
    ).run(
      "agent:test",
      "provider-profile:fake-local",
      checkedAt,
      checkedAt
    );

    let current = new Date(checkedAt);
    const health = vi.fn(async () => ({
      protocolVersion: 1 as const,
      adapterRef: "adapter:fake-local",
      status: "online" as const,
      providerProfiles: ["provider-profile:fake-local"],
      checkedAt: current.toISOString()
    }));
    const provider: ProviderAdapter = {
      health,
      async invoke() {
        throw new Error("not used");
      }
    };
    const service = new AgentStatusService(
      db,
      ProviderAdapterRouter.single("provider-profile:fake-local", provider),
      { now: () => current }
    );

    expect((await service.snapshot("agent:test")).status).toBe("idle");
    current = new Date(current.getTime() + 4999);
    expect((await service.snapshot("agent:test")).status).toBe("idle");
    expect(health).toHaveBeenCalledTimes(1);
    current = new Date(current.getTime() + 1);
    expect((await service.snapshot("agent:test")).status).toBe("idle");
    expect(health).toHaveBeenCalledTimes(2);
    const requestedAt=current.getTime()-60000;
    vi.spyOn(ChatWorkProviderRepository.prototype,'statusFacts').mockImplementation((_agent,cutoff)=>({pending:1,stalePending:requestedAt<Date.parse(cutoff)?1:0,latestFailedAt:null,latestSucceededAt:null}));
    expect((await service.snapshot('agent:test')).status).toBe('working');
    current=new Date(requestedAt+120000);
    expect((await service.snapshot('agent:test')).status).toBe('working');
    current=new Date(requestedAt+125001);
    expect((await service.snapshot('agent:test')).publicProblem).toBe('Agent 任务执行超时。');
    db.close();
  });

  it("preserves probe time through the cache, treats unreachable health as unknown, and observes recovery", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agent-health-observation-")); directories.push(directory);
    const db = openGatewayDatabase(join(directory, "gateway.sqlite"), {intent: "test-create-or-existing", simulate: "migrate-create-or-existing"});
    db.prepare("INSERT INTO provider_profiles(provider_profile_ref,provider_kind,display_name,created_at) VALUES('provider-profile:probe','fake','Probe',?)").run(checkedAt);
    db.prepare("INSERT INTO agents(agent_ref,display_name,created_at) VALUES('agent:probe','Probe',?)").run(checkedAt);
    db.prepare("INSERT INTO agent_runtime_bindings(agent_ref,provider_profile_ref,status,created_at,updated_at) VALUES('agent:probe','provider-profile:probe','active',?,?)").run(checkedAt,checkedAt);
    let now = new Date(checkedAt); let mode: "online" | "degraded" | "offline" | "throw" = "online";
    const health = vi.fn(async () => { if (mode === "throw") throw Error("SENTINEL_PRIVATE_TOKEN"); return {protocolVersion: 1 as const,adapterRef:"adapter:probe",providerProfiles:["provider-profile:probe"],status:mode,checkedAt:now.toISOString()}; });
    const service = new AgentStatusService(db,ProviderAdapterRouter.single("provider-profile:probe",{health,invoke:async()=>{throw Error("no model calls");}}),{now:()=>now});
    expect(await service.snapshot("agent:probe")).toMatchObject({status:"idle",healthStatus:"online",healthCheckedAt:checkedAt});
    now = new Date(now.getTime()+4999); mode = "throw";
    expect((await service.snapshot("agent:probe")).healthCheckedAt).toBe(checkedAt); expect(health).toHaveBeenCalledTimes(1);
    now = new Date(now.getTime()+1);
    expect(await service.snapshot("agent:probe")).toMatchObject({status:"problem",healthStatus:"unknown",publicProblem:"Agent 状态尚未初始化。"});
    now = new Date(now.getTime()+5000); mode = "degraded";
    expect((await service.snapshot("agent:probe")).healthStatus).toBe("degraded");
    now = new Date(now.getTime()+5000);
    expect((await service.snapshot("agent:probe")).status).toBe("problem");
    now = new Date(now.getTime()+5000); mode = "offline";
    expect((await service.snapshot("agent:probe")).healthStatus).toBe("offline");
    now = new Date(now.getTime()+5000); mode = "online";
    expect((await service.snapshot("agent:probe")).status).toBe("idle");
    db.close();
  });

  it("reports a configured Hermes catalog entry offline while private input is disabled", async () => {
    const directory = mkdtempSync(join(tmpdir(), "family-ai-hermes-status-"));
    directories.push(directory);
    const db = openGatewayDatabase(join(directory, "gateway.sqlite"), { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" });
    const providerProfileRef = "provider-profile:hermes-jarvis";
    db.prepare(
      `INSERT INTO provider_profiles
       (provider_profile_ref, provider_kind, display_name, created_at)
       VALUES(?, 'hermes', 'Jarvis', ?)`
    ).run(providerProfileRef, checkedAt);
    db.prepare(
      "INSERT INTO agents(agent_ref, display_name, created_at) VALUES(?, 'Jarvis', ?)"
    ).run("agent:hermes-jarvis", checkedAt);
    db.prepare(
      `INSERT INTO agent_runtime_bindings
       (agent_ref, provider_profile_ref, status, created_at, updated_at)
       VALUES(?, ?, 'active', ?, ?)`
    ).run("agent:hermes-jarvis", providerProfileRef, checkedAt, checkedAt);
    const adapter = new HermesCliProviderAdapter({
      executable: process.execPath,
      cwd: directory,
      providerProfileRef,
      privateInputMode: "disabled"
    });
    const service = new AgentStatusService(
      db,
      ProviderAdapterRouter.single(providerProfileRef, adapter),
      { now: () => new Date(checkedAt) }
    );

    expect(await service.snapshot("agent:hermes-jarvis")).toMatchObject({
      status: "problem",
      publicProblem: "Agent 当前无法连接。"
    });
    db.close();
  });
});

it("retains the last failure detail even after a later successful call", () => {
  expect(snapshot({latestFailedAt:"2026-07-28T11:58:00.000Z",latestSucceededAt:checkedAt,latestFailureCode:"PROVIDER_TIMEOUT"})).toMatchObject({status:"idle",recentInvocation:{status:"succeeded"},lastFailure:{completedAt:"2026-07-28T11:58:00.000Z",errorCode:"PROVIDER_TIMEOUT",publicError:"调用超时。",source:"gateway_invocation_history"}});
});

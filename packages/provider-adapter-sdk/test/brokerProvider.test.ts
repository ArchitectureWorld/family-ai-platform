import { mkdtemp, rm } from "node:fs/promises";
import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentInvocationRequestV1,
  ProviderInvocationRequest
} from "@family-ai/contracts";
import { BrokerProviderAdapter } from "../src/brokerProvider.js";

const temporaryDirectories: string[] = [];
const servers: Server[] = [];

const providerRequest: ProviderInvocationRequest = {
  protocolVersion: "1.0",
  invocationRef: "invocation:broker-adapter-1",
  correlationRef: "correlation:broker-adapter-1",
  idempotencyKey: "device:test:message:broker-adapter-1",
  requestedAt: "2026-08-28T12:00:00.000Z",
  providerProfileRef: "provider-profile:broker-zzh",
  targetAgentRef: "agent:hermes-zzh",
  conversationRef: "conversation:broker-adapter-1",
  content: [
    { type: "text", text: "SENTINEL_PRIVATE_PROMPT?token=never-in-url" },
    { type: "text", text: "第二段" }
  ],
  timeoutMs: 2_000
};

const federatedRequest: AgentInvocationRequestV1 = {
  protocolVersion: 1,
  invocationRef: "invocation:federated-adapter-1",
  correlationRef: "correlation:federated-adapter-1",
  product: "canvas",
  actorContextRef: "actor-context:federated-adapter-1",
  agentRef: "agent:hermes-zzh",
  localSessionRef: "local-session:canvas-federated-1",
  prompt: "FEDERATED_PRIVATE_PROMPT",
  timeoutMs: 2_000
};

function brokerResult(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    protocolVersion: 1,
    invocationRef: providerRequest.invocationRef,
    correlationRef: providerRequest.correlationRef,
    status: "succeeded",
    output: "来自助理甲的回复",
    completedAt: "2026-08-28T12:00:01.000Z",
    externalSessionRef: "external-session:hermes-zzh-session-42",
    ...overrides
  };
}

function healthDescriptor(
  agentRef: "agent:hermes-zzh" | "agent:hermes-nsy",
  status: "available" | "unavailable"
): Record<string, unknown> {
  return {
    protocolVersion: 1,
    agentRef,
    displayName: agentRef === "agent:hermes-zzh" ? "助理甲" : "助理乙",
    kind: "agent",
    runtime: "hermes-local",
    status,
    capabilities: ["chat"],
    system: false,
    observedAt: "2026-08-28T12:00:00.000Z"
  };
}

async function startUdsServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "broker-provider-adapter-"));
  temporaryDirectories.push(root);
  const socketPath = join(root, "broker.sock");
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  return socketPath;
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
  contentType = "application/json"
): void {
  const payload = JSON.stringify(body);
  response.writeHead(statusCode, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(payload)
  });
  response.end(payload);
}

function adapter(
  socketPath: string,
  options: {
    maxRequestBytes?: number;
    maxResponseBytes?: number;
    maxDeadlineMs?: number;
  } = {}
): BrokerProviderAdapter {
  return new BrokerProviderAdapter({
    socketPath,
    targetAgentRef: "agent:hermes-zzh",
    providerProfileRef: "provider-profile:broker-zzh",
    clock: () => new Date("2026-08-28T12:00:02.000Z"),
    ...options
  });
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) =>
      new Promise<void>((resolve) => server.close(() => resolve()))
    )
  );
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { force: true, recursive: true })
    )
  );
});

describe("BrokerProviderAdapter", () => {
  it("sends an already-authorized federation request unchanged over UDS", async () => {
    let capturedBody: unknown;
    const socketPath = await startUdsServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        capturedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        sendJson(response, 200, brokerResult({
          invocationRef: federatedRequest.invocationRef,
          correlationRef: federatedRequest.correlationRef
        }));
      });
    });

    const result = await adapter(socketPath).invokeFederated(federatedRequest);

    expect(capturedBody).toEqual(federatedRequest);
    expect(result).toMatchObject({
      invocationRef: federatedRequest.invocationRef,
      correlationRef: federatedRequest.correlationRef,
      status: "succeeded"
    });
  });

  it("rejects a federation request for another Agent before opening UDS", async () => {
    let calls = 0;
    const socketPath = await startUdsServer((_request, response) => {
      calls += 1;
      sendJson(response, 200, brokerResult());
    });

    await expect(adapter(socketPath).invokeFederated({
      ...federatedRequest,
      agentRef: "agent:hermes-nsy"
    })).rejects.toMatchObject({ code: "BROKER_FEDERATION_REQUEST_INVALID" });
    expect(calls).toBe(0);
  });

  it("keeps native Family owner scope stable across correlation IDs in the same conversation",async()=>{
    const scopes:string[]=[];
    const socketPath=await startUdsServer((request,response)=>{const chunks:Buffer[]=[];request.on("data",(chunk:Buffer)=>chunks.push(chunk));request.on("end",()=>{const body=JSON.parse(Buffer.concat(chunks).toString("utf8"));scopes.push(body.actorContextRef);sendJson(response,200,brokerResult({invocationRef:body.invocationRef,correlationRef:body.correlationRef}));});});
    await adapter(socketPath).invoke(providerRequest);
    await adapter(socketPath).invoke({...providerRequest,invocationRef:"invocation:next-owner-scope",correlationRef:"correlation:next-owner-scope"});
    expect(scopes).toEqual(["actor-context:broker-adapter-1","actor-context:broker-adapter-1"]);
  });

  it("sends only the strict bounded Family projection in the UDS body", async () => {
    let capturedUrl = "";
    let capturedBody: unknown;
    const socketPath = await startUdsServer((request, response) => {
      capturedUrl = request.url ?? "";
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        capturedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        sendJson(response, 200, brokerResult());
      });
    });

    const result = await adapter(socketPath).invoke(providerRequest);

    expect(capturedUrl).toBe("/v1/invocations");
    expect(capturedUrl).not.toContain("SENTINEL_PRIVATE_PROMPT");
    expect(capturedBody).toEqual({
      protocolVersion: 1,
      invocationRef: "invocation:broker-adapter-1",
      correlationRef: "correlation:broker-adapter-1",
      product: "family",
      actorContextRef: "actor-context:broker-adapter-1",
      agentRef: "agent:hermes-zzh",
      localSessionRef: "local-session:broker-adapter-1",
      prompt: "SENTINEL_PRIVATE_PROMPT?token=never-in-url\n\n第二段",
      timeoutMs: 2_000
    });
    expect(result).toEqual({
      protocolVersion: "1.0",
      invocationRef: providerRequest.invocationRef,
      correlationRef: providerRequest.correlationRef,
      status: "succeeded",
      completedAt: "2026-08-28T12:00:01.000Z",
      output: [{ type: "text", text: "来自助理甲的回复" }],
      externalSessionRef: "external-session:hermes-zzh-session-42"
    });
  });

  it("accepts contract-maximal CJK prompt and result within default byte bounds", async () => {
    const legalCjkText = "界".repeat(12_000);
    let capturedPrompt = "";
    const socketPath = await startUdsServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        capturedPrompt = (
          JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            prompt: string;
          }
        ).prompt;
        sendJson(response, 200, brokerResult({ output: legalCjkText }));
      });
    });

    const result = await adapter(socketPath).invoke({
      ...providerRequest,
      content: [{ type: "text", text: legalCjkText }]
    });

    expect(Buffer.byteLength(capturedPrompt)).toBe(36_000);
    expect(result).toMatchObject({
      status: "succeeded",
      output: [{ type: "text", text: legalCjkText }]
    });
  });

  it.each([
    ["escaped controls", "\u0001"],
    ["isolated surrogates", "\ud800"]
  ])("accepts contract-maximal %s in request and result", async (_label, unit) => {
    const legalText = unit.repeat(12_000);
    let capturedPrompt = "";
    const socketPath = await startUdsServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        capturedPrompt = (
          JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            prompt: string;
          }
        ).prompt;
        sendJson(response, 200, brokerResult({ output: legalText }));
      });
    });

    const result = await adapter(socketPath).invoke({
      ...providerRequest,
      content: [{ type: "text", text: legalText }]
    });

    expect(capturedPrompt).toBe(legalText);
    expect(result).toMatchObject({
      status: "succeeded",
      output: [{ type: "text", text: legalText }]
    });
  });

  it("preserves an Agent-scoped external session only in the UDS body", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const socketPath = await startUdsServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        capturedBody = JSON.parse(
          Buffer.concat(chunks).toString("utf8")
        ) as Record<string, unknown>;
        sendJson(response, 200, brokerResult());
      });
    });

    await adapter(socketPath).invoke({
      ...providerRequest,
      externalSessionRef: "external-session:hermes-zzh-session-42"
    });

    expect(capturedBody?.externalSessionRef).toBe(
      "external-session:hermes-zzh-session-42"
    );
  });

  it("rejects a malformed scoped session before opening a Broker invocation", async () => {
    let calls = 0;
    const socketPath = await startUdsServer((_request, response) => {
      calls += 1;
      sendJson(response, 200, brokerResult());
    });

    const result = await adapter(socketPath).invoke({
      ...providerRequest,
      externalSessionRef: "external-session:hermes-zzh-"
    });

    expect(result).toMatchObject({
      status: "failed",
      error: { code: "PROVIDER_RESPONSE_INVALID" }
    });
    expect(calls).toBe(0);
  });

  it.each([
    ["mismatched invocation", brokerResult({ invocationRef: "invocation:other" })],
    ["mismatched correlation", brokerResult({ correlationRef: "correlation:other" })],
    ["wrong Agent session", brokerResult({
      externalSessionRef: "external-session:hermes-nsy-session-42"
    })],
    ["extra field", brokerResult({ privateHome: "/private/hermes/home" })]
  ])("rejects a %s response without reflecting private material", async (_label, body) => {
    const socketPath = await startUdsServer((_request, response) => {
      sendJson(response, 200, body);
    });

    const result = await adapter(socketPath).invoke(providerRequest);

    expect(result).toMatchObject({
      status: "failed",
      error: { code: "PROVIDER_RESPONSE_INVALID" }
    });
    expect(JSON.stringify(result)).not.toMatch(/other|privateHome|hermes\/home|session-42/i);
  });

  it.each([
    ["duplicate identity", `{"protocolVersion":1,"invocationRef":"${providerRequest.invocationRef}","invocationRef":"invocation:other","correlationRef":"${providerRequest.correlationRef}","status":"succeeded","output":"private duplicate","completedAt":"2026-08-28T12:00:01.000Z","externalSessionRef":"external-session:hermes-zzh-session-42"}`],
    ["truncated JSON", "{\"protocolVersion\":1"],
    ["non-JSON", "private stderr and token"]
  ])("rejects %s", async (_label, payload) => {
    const socketPath = await startUdsServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(payload);
    });

    const result = await adapter(socketPath).invoke(providerRequest);

    expect(result).toMatchObject({
      status: "failed",
      error: { code: "PROVIDER_RESPONSE_INVALID" }
    });
    expect(JSON.stringify(result)).not.toMatch(/private|stderr|token|duplicate/i);
  });

  it("destroys an oversized Broker response and reports only a sanitized failure", async () => {
    const socketPath = await startUdsServer((_request, response) => {
      sendJson(response, 200, brokerResult({ output: "S".repeat(8_000) }));
    });

    const result = await adapter(socketPath, { maxResponseBytes: 1024 })
      .invoke(providerRequest);

    expect(result).toMatchObject({
      status: "failed",
      error: { code: "PROVIDER_RESPONSE_INVALID" }
    });
    expect(JSON.stringify(result)).not.toContain("SSSSSSSS");
  });

  it("rejects a response above the default 128 KiB cap", async () => {
    const socketPath = await startUdsServer((_request, response) => {
      sendJson(response, 200, { padding: "S".repeat(128 * 1024) });
    });

    const result = await adapter(socketPath).invoke(providerRequest);

    expect(result).toMatchObject({
      status: "failed",
      error: { code: "PROVIDER_RESPONSE_INVALID" }
    });
    expect(JSON.stringify(result)).not.toContain("SSSSSSSS");
  });

  it("still rejects a request that exceeds an explicitly tighter byte cap", async () => {
    let calls = 0;
    const socketPath = await startUdsServer((_request, response) => {
      calls += 1;
      sendJson(response, 200, brokerResult());
    });

    const result = await adapter(socketPath, { maxRequestBytes: 1024 }).invoke({
      ...providerRequest,
      content: [{ type: "text", text: "界".repeat(1_000) }]
    });

    expect(result).toMatchObject({
      status: "failed",
      error: { code: "PROVIDER_RESPONSE_INVALID" }
    });
    expect(calls).toBe(0);
  });

  it("accepts exact application/json media type case and legal parameters", async () => {
    const socketPath = await startUdsServer((_request, response) => {
      sendJson(
        response,
        200,
        brokerResult(),
        'Application/JSON; Charset="UTF-8"; profile=v1'
      );
    });

    await expect(adapter(socketPath).invoke(providerRequest)).resolves
      .toMatchObject({ status: "succeeded" });
  });

  it.each([
    "application/jsonp",
    "application/json; invalid"
  ])("rejects invalid JSON media type %s", async (contentType) => {
    const socketPath = await startUdsServer((_request, response) => {
      sendJson(response, 200, brokerResult(), contentType);
    });

    await expect(adapter(socketPath).invoke(providerRequest)).resolves
      .toMatchObject({
        status: "failed",
        error: { code: "PROVIDER_RESPONSE_INVALID" }
      });
  });

  it.each([
    ["timed_out", "PROVIDER_TIMEOUT"],
    ["cancelled", "PROVIDER_CANCELLED"],
    ["failed", "PROVIDER_UNAVAILABLE"]
  ])("maps Broker %s to %s", async (status, code) => {
    const socketPath = await startUdsServer((_request, response) => {
      sendJson(response, 200, brokerResult({
        status,
        output: "private broker failure detail"
      }));
    });

    const result = await adapter(socketPath).invoke(providerRequest);

    expect(result).toMatchObject({ status, error: { code } });
    expect(result).not.toHaveProperty("output");
    expect(JSON.stringify(result)).not.toContain("private broker failure detail");
  });

  it("maps unavailable transport and HTTP availability errors without Fake fallback", async () => {
    const root = await mkdtemp(join(tmpdir(), "broker-provider-missing-"));
    temporaryDirectories.push(root);
    const unavailable = await adapter(join(root, "missing.sock")).invoke(
      providerRequest
    );
    expect(unavailable).toMatchObject({
      status: "failed",
      error: { code: "PROVIDER_UNAVAILABLE" }
    });
    expect(JSON.stringify(unavailable)).not.toContain(root);

    const socketPath = await startUdsServer((_request, response) => {
      sendJson(response, 503, {
        error: { code: "PRIVATE_BROKER_FAILURE", path: "/private/home" }
      });
    });
    const httpFailure = await adapter(socketPath).invoke(providerRequest);
    expect(httpFailure).toMatchObject({
      status: "failed",
      error: { code: "PROVIDER_UNAVAILABLE" }
    });
    expect(JSON.stringify(httpFailure)).not.toMatch(/PRIVATE_BROKER|private\/home/i);
  });

  it("enforces a total deadline and destroys the UDS request", async () => {
    let connectionClosed = false;
    const socketPath = await startUdsServer((request) => {
      request.once("aborted", () => {
        connectionClosed = true;
      });
    });

    const result = await adapter(socketPath, { maxDeadlineMs: 1000 })
      .invoke(providerRequest);

    expect(result).toMatchObject({
      status: "timed_out",
      error: { code: "PROVIDER_TIMEOUT" }
    });
    await expect.poll(() => connectionClosed).toBe(true);
  });

  it("fails closed when Broker health is unavailable, invalid, or not Agent-specific", async () => {
    let healthBody: unknown = {
      status: "ok",
      agents: [{
        protocolVersion: 1,
        agentRef: "agent:hermes-zzh",
        displayName: "助理甲",
        kind: "agent",
        runtime: "hermes-local",
        status: "available",
        capabilities: ["chat"],
        system: false,
        observedAt: "2026-08-28T12:00:00.000Z"
      }]
    };
    const socketPath = await startUdsServer((request, response) => {
      expect(request.url).toBe("/v1/health");
      sendJson(response, 200, healthBody);
    });
    const broker = adapter(socketPath);

    await expect(broker.health()).resolves.toEqual({
      protocolVersion: "1.0",
      adapterRef: "adapter:agent-broker",
      status: "online",
      providerProfiles: ["provider-profile:broker-zzh"],
      checkedAt: "2026-08-28T12:00:02.000Z"
    });

    healthBody = {
      status: "ok",
      agents: [{
        protocolVersion: 1,
        agentRef: "agent:hermes-nsy",
        displayName: "助理乙",
        kind: "agent",
        runtime: "hermes-local",
        status: "available",
        capabilities: ["chat"],
        system: false,
        observedAt: "2026-08-28T12:00:00.000Z"
      }]
    };
    await expect(broker.health()).resolves.toMatchObject({ status: "offline" });
  });

  it("uses the configured Agent status from a valid degraded aggregate health", async () => {
    let statusCode = 503;
    let healthBody: unknown = {
      status: "degraded",
      agents: [
        healthDescriptor("agent:hermes-zzh", "available"),
        healthDescriptor("agent:hermes-nsy", "unavailable")
      ]
    };
    const socketPath = await startUdsServer((_request, response) => {
      sendJson(response, statusCode, healthBody);
    });
    const broker = adapter(socketPath);

    await expect(broker.health()).resolves.toMatchObject({ status: "online" });

    healthBody = {
      status: "degraded",
      agents: [
        healthDescriptor("agent:hermes-zzh", "unavailable"),
        healthDescriptor("agent:hermes-nsy", "available")
      ]
    };
    await expect(broker.health()).resolves.toMatchObject({ status: "offline" });

    statusCode = 200;
    healthBody = {
      status: "degraded",
      agents: [healthDescriptor("agent:hermes-zzh", "available")]
    };
    await expect(broker.health()).resolves.toMatchObject({ status: "offline" });

    statusCode = 503;
    healthBody = {
      status: "ok",
      agents: [healthDescriptor("agent:hermes-zzh", "available")]
    };
    await expect(broker.health()).resolves.toMatchObject({ status: "offline" });
  });

  it("fails closed when aggregate health contradicts descriptor semantics", async () => {
    let statusCode = 200;
    let healthBody: unknown = {
      status: "ok",
      agents: [
        healthDescriptor("agent:hermes-zzh", "available"),
        healthDescriptor("agent:hermes-nsy", "unavailable")
      ]
    };
    const socketPath = await startUdsServer((_request, response) => {
      sendJson(response, statusCode, healthBody);
    });
    const broker = adapter(socketPath);

    await expect(broker.health()).resolves.toMatchObject({ status: "offline" });

    statusCode = 503;
    healthBody = {
      status: "degraded",
      agents: [
        healthDescriptor("agent:hermes-zzh", "available"),
        healthDescriptor("agent:hermes-nsy", "available")
      ]
    };
    await expect(broker.health()).resolves.toMatchObject({ status: "offline" });
  });

  it("rejects duplicate keys inside descriptors but allows repeated keys in separate array objects", async () => {
    let rawBody = JSON.stringify({
      status: "degraded",
      agents: [
        healthDescriptor("agent:hermes-zzh", "available"),
        healthDescriptor("agent:hermes-nsy", "unavailable")
      ]
    });
    const socketPath = await startUdsServer((_request, response) => {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(rawBody);
    });
    const broker = adapter(socketPath);

    await expect(broker.health()).resolves.toMatchObject({ status: "online" });

    rawBody = `{"status":"degraded","agents":[{"protocolVersion":1,"agentRef":"agent:hermes-zzh","displayName":"助理甲","kind":"agent","runtime":"hermes-local","status":"unavailable","status":"available","capabilities":["chat"],"system":false,"observedAt":"2026-08-28T12:00:00.000Z"}]}`;
    await expect(broker.health()).resolves.toMatchObject({ status: "offline" });
  });
});

it('clamps the transmitted total budget and emits only opaque diagnostic metadata',async()=>{
 let sent:AgentInvocationRequestV1|undefined;const logs:any[]=[];
 const socketPath=await startUdsServer((request,response)=>{let body='';request.on('data',x=>body+=x);request.on('end',()=>{sent=JSON.parse(body);sendJson(response,200,brokerResult());});});
 const adapter=new BrokerProviderAdapter({socketPath,targetAgentRef:'agent:hermes-zzh',providerProfileRef:providerRequest.providerProfileRef,maxDeadlineMs:1000,logger:e=>logs.push(e)});
 expect((await adapter.invoke(providerRequest)).status).toBe('succeeded');expect(sent!.timeoutMs).toBe(1000);expect(logs.map(e=>e.event)).toEqual(['broker_dispatch','broker_response']);expect(logs[0].budgetMs).toBe(1000);expect(logs[0].traceId).toBe(logs[1].traceId);expect(JSON.stringify(logs)).not.toMatch(/PRIVATE_PROMPT|token=|invocation:|correlation:|external-session:|conversation:/);
 const throwing=new BrokerProviderAdapter({socketPath,targetAgentRef:'agent:hermes-zzh',providerProfileRef:providerRequest.providerProfileRef,logger:()=>{throw Error('synthetic diagnostic failure');}});expect((await throwing.invoke(providerRequest)).status).toBe('succeeded');
});

it("rejects invocation caps below the protocol minimum", () => {
 for (const maxDeadlineMs of [30, 500, 999]) {
  expect(() => adapter("/tmp/unused-budget.sock", { maxDeadlineMs })).toThrow("INVALID_BROKER_INVOCATION_DEADLINE");
 }
});

it('sends private durable hash and recovers exact completed original without invoking',async()=>{
 const calls:string[]=[];const result=brokerResult({invocationRef:federatedRequest.invocationRef,correlationRef:federatedRequest.correlationRef});
 const socket=await startUdsServer((req,res)=>{calls.push(req.url!);if(req.url==='/v1/invocations'){expect(req.headers['x-broker-durable-request-sha256']).toBe('a'.repeat(64));}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result));});
 const a=adapter(socket);await a.invokeFederated({...federatedRequest,resultPersistence:'durable-v1'},undefined,{requestSha256:'a'.repeat(64)});
 const {prompt,...base}=federatedRequest;expect(await a.recoverFederated({...base,requestSha256:'a'.repeat(64)})).toEqual(result);expect(calls).toEqual(['/v1/invocations','/v1/invocations/recover']);
});
it('maps unknown recovery to null and rejects mismatched exact results',async()=>{
 let unknown=true;const socket=await startUdsServer((_req,res)=>{if(unknown){res.writeHead(204);res.end();}else{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(brokerResult()));}});const {prompt,...base}=federatedRequest;const query={...base,requestSha256:'a'.repeat(64)};expect(await adapter(socket).recoverFederated(query)).toBeNull();unknown=false;await expect(adapter(socket).recoverFederated(query)).rejects.toMatchObject({code:'BROKER_FEDERATION_RESPONSE_INVALID'});
});
it('freezes recovery to the same clamped transmitted execution budget',async()=>{
 const budgets:number[]=[];const socket=await startUdsServer(async(req,res)=>{let input='';for await(const chunk of req)input+=String(chunk);budgets.push(JSON.parse(input).timeoutMs);if(req.url?.endsWith('/recover')){res.writeHead(204);res.end();}else{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(brokerResult({invocationRef:federatedRequest.invocationRef,correlationRef:federatedRequest.correlationRef})));}});
 const a=adapter(socket,{maxDeadlineMs:1000});await a.invokeFederated({...federatedRequest,resultPersistence:'durable-v1'},undefined,{requestSha256:'a'.repeat(64)});const {prompt,...base}=federatedRequest;await a.recoverFederated({...base,requestSha256:'a'.repeat(64)});expect(budgets).toEqual([1000,1000]);
});

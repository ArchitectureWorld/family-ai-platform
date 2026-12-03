import http, { type IncomingHttpHeaders } from "node:http";
import {
  PROTOCOL_VERSION,
  agentDescriptorV1Schema,
  agentInvocationRequestV1Schema,
  agentInvocationResultV1Schema,
  type AdapterHealth,
  type AgentInvocationRequestV1,
  type AgentInvocationResultV1,
  type ProviderInvocationRequest,
  type ProviderInvocationResult,
  type PublicError
} from "@family-ai/contracts";
import type { ProviderAdapter } from "./index.js";
import {invocationTraceId} from "./invocationBudget.js";
import { providerPromptFrom } from "./providerPrompt.js";

export interface BrokerSessionControlRequest {
  protocolVersion: 1; actorContextRef: string; product: "canvas" | "me" | "family"; agentRef: string; localSessionRef: string;
  externalSessionRef?: string; checkpointRef?: string; historySha256?: string;
}
export interface BrokerSessionControlResult {
  protocolVersion: 1; format: "direct-text-v1" | "hermes-state-v1"; externalSessionRef: string; historySha256: string; messageCount: number;
  lastInvocationRef?: string; lastTurnPromptSha256?: string; lastTurnResponseSha256?: string;
  supported?: true; checkpointRef?: string; state?: "hibernated" | "restored";
}
export class BrokerSessionControlError extends Error {
  constructor(readonly code: string) { super(code); }
}

export interface BrokerRecoveryRequest {
 protocolVersion:1; actorContextRef:string; product:"canvas"|"me"|"family"; agentRef:string; localSessionRef:string; invocationRef:string; correlationRef:string; requestSha256:string; timeoutMs:number; externalSessionRef?:string;
}

export interface DshInvocationProof {token:string;invocationRef:string;requestSha256:string;expiresAt:string;}
export function encodeDshInvocationProof(value:unknown, invocationRef:string, requestSha256:string) {
    const v = value as Partial<DshInvocationProof> | null;
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join(',') !== 'expiresAt,invocationRef,requestSha256,token' || typeof v.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(v.token) || Buffer.from(v.token, 'base64url').toString('base64url') !== v.token || v.invocationRef !== invocationRef || v.requestSha256 !== requestSha256 || typeof v.expiresAt !== 'string' || !Number.isFinite(Date.parse(v.expiresAt)) || Date.parse(v.expiresAt) <= Date.now())
        throw new BrokerFederationError('BROKER_FEDERATION_REQUEST_INVALID');
    return Buffer.from(JSON.stringify({ token: v.token, invocationRef: v.invocationRef, requestSha256: v.requestSha256, expiresAt: v.expiresAt })).toString('base64url');
}
const DEFAULT_MAX_REQUEST_BYTES = 128 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 128 * 1024;
const DEFAULT_MAX_DEADLINE_MS = 300_000;
const DEFAULT_HEALTH_DEADLINE_MS = 3_000;

type BrokerFailureCode =
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_CANCELLED"
  | "PROVIDER_RESPONSE_INVALID"
  | "PROVIDER_UNAVAILABLE";

const PUBLIC_ERRORS: Record<BrokerFailureCode, PublicError> = {
  PROVIDER_TIMEOUT: {
    code: "PROVIDER_TIMEOUT",
    category: "timeout",
    message: "个人助理响应超时，请稍后重试。",
    retryable: true
  },
  PROVIDER_CANCELLED: {
    code: "PROVIDER_CANCELLED",
    category: "availability",
    message: "个人助理请求已取消。",
    retryable: true
  },
  PROVIDER_RESPONSE_INVALID: {
    code: "PROVIDER_RESPONSE_INVALID",
    category: "internal",
    message: "个人助理返回了无效响应，请稍后重试。",
    retryable: true
  },
  PROVIDER_UNAVAILABLE: {
    code: "PROVIDER_UNAVAILABLE",
    category: "availability",
    message: "个人助理暂时不可用，请稍后重试。",
    retryable: true
  }
};

const SESSION_PREFIXES = new Map<string, string>([
  ["agent:hermes-jarvis", "external-session:hermes-jarvis-"],
  ["agent:hermes-zzh", "external-session:hermes-zzh-"],
  ["agent:hermes-nsy", "external-session:hermes-nsy-"]
]);

export interface BrokerInvocationLogEntry {
 readonly event:'broker_dispatch'|'broker_response'|'broker_transport_failed';
 readonly traceId:string;
 readonly elapsedMs:number;
 readonly budgetMs:number;
 readonly status?:AgentInvocationResultV1['status'];
 readonly code?:BrokerFailureCode;
}
export interface BrokerProviderOptions {
  runtime?: "hermes-local" | "dsh-local";
  socketPath: string;
  targetAgentRef: string;
  providerProfileRef: string;
  clock?: () => Date;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  maxDeadlineMs?: number;
  healthDeadlineMs?: number;
  logger?: (entry:BrokerInvocationLogEntry)=>void;
}

type TransportFailure = "timeout" | "invalid" | "unavailable";

export type BrokerFederationErrorCode =
  | "BROKER_FEDERATION_EXECUTION_UNKNOWN"
  | "BROKER_FEDERATION_UNSUPPORTED"
  | "BROKER_FEDERATION_REQUEST_INVALID"
  | "BROKER_FEDERATION_TIMEOUT"
  | "BROKER_FEDERATION_RESPONSE_INVALID"
  | "BROKER_FEDERATION_UNAVAILABLE";

export class BrokerFederationError extends Error {
  constructor(readonly code: BrokerFederationErrorCode) {
    super(code);
    this.name = "BrokerFederationError";
  }
}

class BrokerTransportError extends Error {
  constructor(readonly kind: TransportFailure) {
    super(kind);
    this.name = "BrokerTransportError";
  }
}

interface BrokerHttpResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function positiveBound(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && value !== undefined && value > 0
    ? value
    : fallback;
}

function failure(
  request: ProviderInvocationRequest,
  clock: () => Date,
  code: BrokerFailureCode
): ProviderInvocationResult {
  return {
    protocolVersion: PROTOCOL_VERSION,
    invocationRef: request.invocationRef,
    correlationRef: request.correlationRef,
    status:
      code === "PROVIDER_TIMEOUT"
        ? "timed_out"
        : code === "PROVIDER_CANCELLED"
          ? "cancelled"
          : "failed",
    completedAt: clock().toISOString(),
    error: { ...PUBLIC_ERRORS[code] }
  };
}

function refSuffix(value: string, prefix: string): string | undefined {
  return value.startsWith(prefix) ? value.slice(prefix.length) : undefined;
}

function validExternalSessionRef(value: string, prefix: string): boolean {
  if (!value.startsWith(prefix)) return false;
  return /^[a-z0-9][a-z0-9_-]{1,99}$/.test(value.slice(prefix.length));
}

function assertStrictJsonStructure(json: string): void {
  let index = 0;
  const invalid = (): never => {
    throw new BrokerTransportError("invalid");
  };
  const skipWhitespace = () => {
    while (/\s/.test(json[index] ?? "")) index += 1;
  };
  const parseString = (): string => {
    if (json[index] !== '"') return invalid();
    const start = index;
    index += 1;
    let escaped = false;
    while (index < json.length) {
      const character = json[index]!;
      index += 1;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (character === "\\") {
        escaped = true;
        continue;
      }
      if (character === '"') {
        try {
          const value = JSON.parse(json.slice(start, index)) as unknown;
          if (typeof value !== "string") return invalid();
          return value;
        } catch {
          return invalid();
        }
      }
    }
    return invalid();
  };
  const parseValue = (): void => {
    skipWhitespace();
    const character = json[index];
    if (character === "{") {
      index += 1;
      skipWhitespace();
      const keys = new Set<string>();
      if (json[index] === "}") {
        index += 1;
        return;
      }
      while (index < json.length) {
        const key = parseString();
        if (keys.has(key)) invalid();
        keys.add(key);
        skipWhitespace();
        if (json[index] !== ":") invalid();
        index += 1;
        parseValue();
        skipWhitespace();
        if (json[index] === "}") {
          index += 1;
          return;
        }
        if (json[index] !== ",") invalid();
        index += 1;
        skipWhitespace();
      }
      return invalid();
    }
    if (character === "[") {
      index += 1;
      skipWhitespace();
      if (json[index] === "]") {
        index += 1;
        return;
      }
      while (index < json.length) {
        parseValue();
        skipWhitespace();
        if (json[index] === "]") {
          index += 1;
          return;
        }
        if (json[index] !== ",") invalid();
        index += 1;
      }
      return invalid();
    }
    if (character === '"') {
      parseString();
      return;
    }
    const remaining = json.slice(index);
    const primitive = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/
      .exec(remaining)?.[0];
    if (!primitive) return invalid();
    index += primitive.length;
  };

  parseValue();
  skipWhitespace();
  if (index !== json.length) invalid();
}

function exactObjectKeys(value: unknown, expected: readonly string[]): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const actual = Object.keys(value).sort();
  return actual.length === expected.length &&
    actual.every((key, index) => key === [...expected].sort()[index]);
}

function jsonMediaType(value: string | string[] | undefined): boolean {
  if (typeof value !== "string") return false;
  const token = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+/;
  let index = 0;
  const skipWhitespace = () => {
    while (value[index] === " " || value[index] === "\t") index += 1;
  };
  const readToken = (): string | undefined => {
    const match = token.exec(value.slice(index));
    if (!match?.[0]) return undefined;
    index += match[0].length;
    return match[0];
  };
  const readQuotedString = (): boolean => {
    if (value[index] !== '"') return false;
    index += 1;
    while (index < value.length) {
      const character = value[index]!;
      const code = character.charCodeAt(0);
      if (character === '"') {
        index += 1;
        return true;
      }
      if (character === "\\") {
        index += 1;
        if (index >= value.length || /[\r\n]/.test(value[index]!)) return false;
        index += 1;
        continue;
      }
      if (
        code !== 0x09 &&
        !(code >= 0x20 && code <= 0x21) &&
        !(code >= 0x23 && code <= 0x5b) &&
        !(code >= 0x5d && code <= 0xff)
      ) {
        return false;
      }
      index += 1;
    }
    return false;
  };

  skipWhitespace();
  const type = readToken()?.toLowerCase();
  if (value[index] !== "/") return false;
  index += 1;
  const subtype = readToken()?.toLowerCase();
  if (type !== "application" || subtype !== "json") return false;

  const parameters = new Set<string>();
  while (true) {
    skipWhitespace();
    if (index === value.length) return true;
    if (value[index] !== ";") return false;
    index += 1;
    skipWhitespace();
    const name = readToken()?.toLowerCase();
    if (!name || parameters.has(name)) return false;
    parameters.add(name);
    skipWhitespace();
    if (value[index] !== "=") return false;
    index += 1;
    skipWhitespace();
    if (value[index] === '"') {
      if (!readQuotedString()) return false;
    } else if (!readToken()) {
      return false;
    }
  }
}

function parseStrictJson(body: string): unknown {
  assertStrictJsonStructure(body);
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new BrokerTransportError("invalid");
  }
}

function requestJson(options: {
  socketPath: string;
  method: "GET" | "POST";
  path: string;
  body?: string;
  headers?: Record<string,string>;
  deadlineMs: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
}): Promise<BrokerHttpResponse> {
  if (
    options.body !== undefined &&
    Buffer.byteLength(options.body) > options.maxRequestBytes
  ) {
    return Promise.reject(new BrokerTransportError("invalid"));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (
      error: BrokerTransportError | undefined,
      value?: BrokerHttpResponse
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (error) reject(error);
      else resolve(value!);
    };
    const request = http.request(
      {
        socketPath: options.socketPath,
        method: options.method,
        path: options.path,
        agent: false,
        headers: {
          accept: "application/json",
          ...options.headers,
          connection: "close",
          ...(options.body === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(options.body)
              })
        }
      },
      (response) => {
        const declaredLength = Number(response.headers["content-length"]);
        if (
          Number.isFinite(declaredLength) &&
          declaredLength > options.maxResponseBytes
        ) {
          response.destroy();
          settle(new BrokerTransportError("invalid"));
          return;
        }
        let bytes = 0;
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes > options.maxResponseBytes) {
            response.destroy();
            settle(new BrokerTransportError("invalid"));
            return;
          }
          chunks.push(chunk);
        });
        response.once("aborted", () => {
          settle(new BrokerTransportError("invalid"));
        });
        response.once("end", () => {
          if (!response.complete) {
            settle(new BrokerTransportError("invalid"));
            return;
          }
          settle(undefined, {
            statusCode: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks, bytes).toString("utf8")
          });
        });
      }
    );
    const deadline = setTimeout(() => {
      request.destroy();
      settle(new BrokerTransportError("timeout"));
    }, options.deadlineMs);
    request.once("error", () => {
      settle(new BrokerTransportError("unavailable"));
    });
    request.end(options.body);
  });
}

export class BrokerProviderAdapter implements ProviderAdapter {
  private readonly options: BrokerProviderOptions;
  private readonly clock: () => Date;
  private readonly maxRequestBytes: number;
  private readonly maxResponseBytes: number;
  private readonly maxDeadlineMs: number;
  private readonly healthDeadlineMs: number;
  private readonly externalSessionPrefix: string;

  constructor(options: BrokerProviderOptions) {
    const externalSessionPrefix = options.runtime === 'dsh-local'
      ? (/^agent:dsh-[a-z0-9][a-z0-9._:-]{0,110}$/.test(options.targetAgentRef) ? 'external-session:dsh-' : undefined)
      : SESSION_PREFIXES.get(options.targetAgentRef);
    if (!externalSessionPrefix) throw new Error("BROKER_AGENT_NOT_CONFIGURED");
    this.options = options;
    this.clock = options.clock ?? (() => new Date());
    this.maxRequestBytes = positiveBound(
      options.maxRequestBytes,
      DEFAULT_MAX_REQUEST_BYTES
    );
    this.maxResponseBytes = positiveBound(
      options.maxResponseBytes,
      DEFAULT_MAX_RESPONSE_BYTES
    );
    this.maxDeadlineMs = positiveBound(
      options.maxDeadlineMs,
      DEFAULT_MAX_DEADLINE_MS
    );
    if (this.maxDeadlineMs < 1000) throw new Error("INVALID_BROKER_INVOCATION_DEADLINE");
    this.healthDeadlineMs = positiveBound(
      options.healthDeadlineMs,
      DEFAULT_HEALTH_DEADLINE_MS
    );
    this.externalSessionPrefix = externalSessionPrefix;
  }

  private logInvocation(event:BrokerInvocationLogEntry['event'],request:{invocationRef:string;correlationRef:string;timeoutMs:number},started:number,status?:AgentInvocationResultV1['status'],code?:BrokerFailureCode){
    try{this.options.logger?.({event,traceId:invocationTraceId(request.invocationRef,request.correlationRef),elapsedMs:Math.max(0,Date.now()-started),budgetMs:Math.min(request.timeoutMs,this.maxDeadlineMs),...(status===undefined?{}:{status}),...(code===undefined?{}:{code})});}catch{/* Diagnostics must never change invocation behavior. */}
  }

  async health(): Promise<AdapterHealth> {
    let online = false;
    try {
      const response = await requestJson({
        socketPath: this.options.socketPath,
        method: "GET",
        path: "/v1/health",
        deadlineMs: Math.min(this.healthDeadlineMs, this.maxDeadlineMs),
        maxRequestBytes: this.maxRequestBytes,
        maxResponseBytes: this.maxResponseBytes
      });
      if (
        (response.statusCode === 200 || response.statusCode === 503) &&
        jsonMediaType(response.headers["content-type"])
      ) {
        const value = parseStrictJson(response.body);
        const aggregateStatus = (value as { status?: unknown }).status;
        const validAggregate =
          (response.statusCode === 200 && aggregateStatus === "ok") ||
          (response.statusCode === 503 && aggregateStatus === "degraded");
        if (
          validAggregate &&
          exactObjectKeys(value, ["agents", "status"]) &&
          Array.isArray((value as { agents?: unknown }).agents)
        ) {
          const descriptors = (value as { agents: unknown[] }).agents
            .map((descriptor) => agentDescriptorV1Schema.safeParse(descriptor));
          const configured = descriptors.filter(
            (descriptor) => descriptor.success &&
              descriptor.data.agentRef === this.options.targetAgentRef
          );
          const descriptorsValid = descriptors.every(
            (descriptor) => descriptor.success
          );
          const allAvailable = descriptorsValid && descriptors.every(
            (descriptor) =>
              descriptor.success && descriptor.data.status === "available"
          );
          const aggregateConsistent =
            (aggregateStatus === "ok" && allAvailable) ||
            (aggregateStatus === "degraded" && !allAvailable);
          online = descriptorsValid && aggregateConsistent &&
            configured.length === 1 &&
            configured[0]?.success === true &&
            configured[0].data.status === "available" &&
            configured[0].data.runtime === (this.options.runtime ?? "hermes-local");
        }
      }
    } catch {
      online = false;
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      adapterRef: "adapter:agent-broker",
      status: online ? "online" : "offline",
      providerProfiles: [this.options.providerProfileRef],
      checkedAt: this.clock().toISOString()
    };
  }

  async controlSession(operation: "describe" | "checkpoint" | "restore", request: BrokerSessionControlRequest): Promise<BrokerSessionControlResult> {
    if(this.options.runtime==='dsh-local') throw new BrokerSessionControlError('CHECKPOINT_UNSUPPORTED');
    if(request.agentRef!==this.options.targetAgentRef) throw new BrokerSessionControlError("CHECKPOINT_SCOPE_MISMATCH");
    const response = await requestJson({socketPath:this.options.socketPath,method:"POST",path:`/v1/sessions/${operation}`,body:JSON.stringify(request),deadlineMs:35000,maxRequestBytes:this.maxRequestBytes,maxResponseBytes:this.maxResponseBytes});
    if(!jsonMediaType(response.headers["content-type"]))throw new BrokerSessionControlError("CHECKPOINT_RESPONSE_INVALID");
    const value=parseStrictJson(response.body) as Record<string,unknown>;
    if(response.statusCode!==200) {
      const code=(value.error as {code?:unknown})?.code;
      throw new BrokerSessionControlError(typeof code==="string" && /^CHECKPOINT_[A-Z_]+$/.test(code)?code:"CHECKPOINT_UNAVAILABLE");
    }
    const nativeAuditFields=value.format==="hermes-state-v1"?["lastInvocationRef","lastTurnPromptSha256","lastTurnResponseSha256"]:[];
    const expectedFields=operation==="describe"?["protocolVersion","format","externalSessionRef","historySha256","messageCount","supported",...nativeAuditFields]:["protocolVersion","format","externalSessionRef","historySha256","messageCount","checkpointRef","state",...nativeAuditFields];
    if(value.format==="hermes-state-v1" && (typeof value.lastInvocationRef!=="string" || !/^invocation:[a-z0-9][a-z0-9._:-]{1,126}$/.test(value.lastInvocationRef) || ![value.lastTurnPromptSha256,value.lastTurnResponseSha256].every(hash=>typeof hash==="string" && /^[a-f0-9]{64}$/.test(hash))))throw new BrokerSessionControlError("CHECKPOINT_RESPONSE_INVALID");
    if(!exactObjectKeys(value,expectedFields) || value.protocolVersion!==1 || !["direct-text-v1","hermes-state-v1"].includes(String(value.format)) || typeof value.externalSessionRef!=="string" || !validExternalSessionRef(value.externalSessionRef,this.externalSessionPrefix) || typeof value.historySha256!=="string" || !/^[a-f0-9]{64}$/.test(value.historySha256) || !Number.isInteger(value.messageCount) || Number(value.messageCount)<2 || Number(value.messageCount)>(value.format==="hermes-state-v1"?1000:200) || (request.historySha256!==undefined && value.historySha256!==request.historySha256)) throw new BrokerSessionControlError("CHECKPOINT_RESPONSE_INVALID");
    if(operation==="describe" ? value.supported!==true : value.state!==(operation==="checkpoint"?"hibernated":"restored") || typeof value.checkpointRef!=="string" || !/^checkpoint:[a-f0-9-]{36}$/.test(value.checkpointRef)) throw new BrokerSessionControlError("CHECKPOINT_RESPONSE_INVALID");
    if((operation!=="restore" && value.externalSessionRef!==request.externalSessionRef) || (operation==="restore" && value.checkpointRef!==request.checkpointRef))throw new BrokerSessionControlError("CHECKPOINT_RESPONSE_INVALID");
    return value as unknown as BrokerSessionControlResult;
  }

  async recoverFederated(request:BrokerRecoveryRequest):Promise<AgentInvocationResultV1|null> {
    return this.readFederatedTerminal(request,"/v1/invocations/recover");
  }

  /** Explicit DSH control route. A local HTTP abort never enters this method. */
  async cancelDshFederated(request:BrokerRecoveryRequest):Promise<AgentInvocationResultV1> {
    if(this.options.runtime!=="dsh-local")throw new BrokerFederationError("BROKER_FEDERATION_UNSUPPORTED");
    const result=await this.readFederatedTerminal(request,"/v1/invocations/cancel");
    if(!result)throw new BrokerFederationError("BROKER_FEDERATION_EXECUTION_UNKNOWN");
    return result;
  }

  private async readFederatedTerminal(request:BrokerRecoveryRequest,path:"/v1/invocations/recover"|"/v1/invocations/cancel"):Promise<AgentInvocationResultV1|null> {
    const allowed=["protocolVersion","actorContextRef","product","agentRef","localSessionRef","invocationRef","correlationRef","requestSha256","timeoutMs",...(request.externalSessionRef===undefined?[]:["externalSessionRef"])];
    const parsed=agentInvocationRequestV1Schema.safeParse({protocolVersion:request.protocolVersion,actorContextRef:request.actorContextRef,product:request.product,agentRef:request.agentRef,localSessionRef:request.localSessionRef,invocationRef:request.invocationRef,correlationRef:request.correlationRef,timeoutMs:request.timeoutMs,prompt:"recovery",...(request.externalSessionRef===undefined?{}:{externalSessionRef:request.externalSessionRef})});
    if(!exactObjectKeys(request,allowed)||!parsed.success||request.agentRef!==this.options.targetAgentRef||!/^[a-f0-9]{64}$/.test(request.requestSha256)||(request.externalSessionRef!==undefined&&!validExternalSessionRef(request.externalSessionRef,this.externalSessionPrefix)))throw new BrokerFederationError("BROKER_FEDERATION_REQUEST_INVALID");
    let response:BrokerHttpResponse;
    try{response=await requestJson({socketPath:this.options.socketPath,method:"POST",path,body:JSON.stringify({...request,timeoutMs:Math.min(request.timeoutMs,this.maxDeadlineMs)}),deadlineMs:path==="/v1/invocations/cancel"?Math.min(request.timeoutMs,this.maxDeadlineMs,30000):this.healthDeadlineMs,maxRequestBytes:this.maxRequestBytes,maxResponseBytes:this.maxResponseBytes});}catch{throw new BrokerFederationError("BROKER_FEDERATION_UNAVAILABLE");}
    if(path==="/v1/invocations/cancel"&&response.statusCode!==200)throw new BrokerFederationError(response.statusCode===409?"BROKER_FEDERATION_UNSUPPORTED":"BROKER_FEDERATION_EXECUTION_UNKNOWN");
    if(response.statusCode===204||response.statusCode===404)return null;
    if(response.statusCode!==200||!jsonMediaType(response.headers["content-type"]))throw new BrokerFederationError("BROKER_FEDERATION_RESPONSE_INVALID");
    let result;try{result=agentInvocationResultV1Schema.safeParse(parseStrictJson(response.body));}catch{throw new BrokerFederationError("BROKER_FEDERATION_RESPONSE_INVALID");}
    if(!result.success||result.data.invocationRef!==request.invocationRef||result.data.correlationRef!==request.correlationRef||!validExternalSessionRef(result.data.externalSessionRef,this.externalSessionPrefix)||(request.externalSessionRef!==undefined&&result.data.externalSessionRef!==request.externalSessionRef))throw new BrokerFederationError("BROKER_FEDERATION_RESPONSE_INVALID");
    return result.data;
  }

  async cancelFederated(request: AgentInvocationRequestV1): Promise<AgentInvocationResultV1> {
    if(this.options.runtime==='dsh-local') throw new BrokerFederationError('BROKER_FEDERATION_UNSUPPORTED');
    return this.invokeFederated(request, "/v1/invocations/cancel");
  }

  async invokeFederated(
    request: AgentInvocationRequestV1,
    controlPath = "/v1/invocations",
    options?: {requestSha256:string;dshInvocationProof?:DshInvocationProof}
  ): Promise<AgentInvocationResultV1> {
    if(this.options.runtime==='dsh-local') {
      if(controlPath!=='/v1/invocations') throw new BrokerFederationError('BROKER_FEDERATION_UNSUPPORTED');
      if(!options || request.resultPersistence!=='durable-v1') throw new BrokerFederationError('BROKER_FEDERATION_REQUEST_INVALID');
    }
    if(options && (request.resultPersistence!=="durable-v1" || !/^[a-f0-9]{64}$/.test(options.requestSha256)))throw new BrokerFederationError("BROKER_FEDERATION_REQUEST_INVALID");
    const parsedRequest = agentInvocationRequestV1Schema.safeParse(request);
    if (
      !parsedRequest.success ||
      parsedRequest.data.agentRef !== this.options.targetAgentRef ||
      (parsedRequest.data.externalSessionRef !== undefined &&
        !validExternalSessionRef(
          parsedRequest.data.externalSessionRef,
          this.externalSessionPrefix
        ))
    ) {
      throw new BrokerFederationError("BROKER_FEDERATION_REQUEST_INVALID");
    }

    if(options?.dshInvocationProof&&this.options.runtime!=='dsh-local')throw new BrokerFederationError('BROKER_FEDERATION_REQUEST_INVALID');
    const proofHeader=options?.dshInvocationProof?encodeDshInvocationProof(options.dshInvocationProof,parsedRequest.data.invocationRef,options.requestSha256):undefined;
    const started=Date.now();this.logInvocation('broker_dispatch',request,started);
    let response: BrokerHttpResponse;
    try {
      response = await requestJson({
        socketPath: this.options.socketPath,
        method: "POST",
        path: controlPath,
        ...(options===undefined?{}:{headers:{"X-Broker-Durable-Request-Sha256":options.requestSha256,...(proofHeader?{"X-Broker-Dsh-Invocation-Proof":proofHeader}:{})}}),
        body: JSON.stringify({...parsedRequest.data,timeoutMs:Math.min(parsedRequest.data.timeoutMs,this.maxDeadlineMs)}),
        deadlineMs: Math.min(parsedRequest.data.timeoutMs, this.maxDeadlineMs),
        maxRequestBytes: this.maxRequestBytes,
        maxResponseBytes: this.maxResponseBytes
      });
    } catch (error) {
      const kind = error instanceof BrokerTransportError
        ? error.kind
        : "unavailable";
      this.logInvocation('broker_transport_failed',request,started,undefined,kind==='timeout'?'PROVIDER_TIMEOUT':kind==='invalid'?'PROVIDER_RESPONSE_INVALID':'PROVIDER_UNAVAILABLE');
      if(this.options.runtime==='dsh-local') throw new BrokerFederationError('BROKER_FEDERATION_EXECUTION_UNKNOWN');
      throw new BrokerFederationError(
        kind === "timeout"
          ? "BROKER_FEDERATION_TIMEOUT"
          : kind === "invalid"
            ? "BROKER_FEDERATION_RESPONSE_INVALID"
            : "BROKER_FEDERATION_UNAVAILABLE"
      );
    }
    if (response.statusCode !== 200) {
      if(this.options.runtime==='dsh-local') throw new BrokerFederationError('BROKER_FEDERATION_EXECUTION_UNKNOWN');
      throw new BrokerFederationError("BROKER_FEDERATION_UNAVAILABLE");
    }
    if (!jsonMediaType(response.headers["content-type"])) {
      throw new BrokerFederationError("BROKER_FEDERATION_RESPONSE_INVALID");
    }

    let result: AgentInvocationResultV1;
    try {
      const parsedResult = agentInvocationResultV1Schema.safeParse(
        parseStrictJson(response.body)
      );
      if (!parsedResult.success) {
        throw new BrokerFederationError("BROKER_FEDERATION_RESPONSE_INVALID");
      }
      result = parsedResult.data;
    } catch (error) {
      if (error instanceof BrokerFederationError) throw error;
      throw new BrokerFederationError("BROKER_FEDERATION_RESPONSE_INVALID");
    }
    if (
      result.invocationRef !== parsedRequest.data.invocationRef ||
      result.correlationRef !== parsedRequest.data.correlationRef ||
      !validExternalSessionRef(
        result.externalSessionRef,
        this.externalSessionPrefix
      ) ||
      (parsedRequest.data.externalSessionRef !== undefined &&
        result.externalSessionRef !== parsedRequest.data.externalSessionRef)
    ) {
      throw new BrokerFederationError("BROKER_FEDERATION_RESPONSE_INVALID");
    }
    this.logInvocation('broker_response',request,started,result.status);
    return result;
  }

  async invoke(
    request: ProviderInvocationRequest
  ): Promise<ProviderInvocationResult> {
    if(this.options.runtime==='dsh-local') throw new BrokerFederationError('BROKER_FEDERATION_UNSUPPORTED');
    if (
      request.targetAgentRef !== this.options.targetAgentRef ||
      request.providerProfileRef !== this.options.providerProfileRef ||
      (request.externalSessionRef !== undefined &&
        !validExternalSessionRef(
          request.externalSessionRef,
          this.externalSessionPrefix
        ))
    ) {
      return failure(request, this.clock, "PROVIDER_RESPONSE_INVALID");
    }
    const prompt = providerPromptFrom(request);
    const actorSuffix = refSuffix(request.correlationRef, "correlation:");
    const sessionSuffix = refSuffix(request.conversationRef, "conversation:");
    if (!prompt || !actorSuffix || !sessionSuffix) {
      return failure(request, this.clock, "PROVIDER_RESPONSE_INVALID");
    }
    const candidate = {
      protocolVersion: 1,
      invocationRef: request.invocationRef,
      correlationRef: request.correlationRef,
      product: "family",
      actorContextRef: `actor-context:${sessionSuffix}`,
      agentRef: request.targetAgentRef,
      localSessionRef: `local-session:${sessionSuffix}`,
      ...(request.externalSessionRef === undefined
        ? {}
        : { externalSessionRef: request.externalSessionRef }),
      prompt,
      timeoutMs: request.timeoutMs
    };
    const parsedRequest = agentInvocationRequestV1Schema.safeParse(candidate);
    if (!parsedRequest.success) {
      return failure(request, this.clock, "PROVIDER_RESPONSE_INVALID");
    }

    const started=Date.now();this.logInvocation('broker_dispatch',request,started);
    let response: BrokerHttpResponse;
    try {
      response = await requestJson({
        socketPath: this.options.socketPath,
        method: "POST",
        path: "/v1/invocations",
        body: JSON.stringify({...parsedRequest.data,timeoutMs:Math.min(parsedRequest.data.timeoutMs,this.maxDeadlineMs)}),
        deadlineMs: Math.min(request.timeoutMs, this.maxDeadlineMs),
        maxRequestBytes: this.maxRequestBytes,
        maxResponseBytes: this.maxResponseBytes
      });
    } catch (error) {
      const kind = error instanceof BrokerTransportError
        ? error.kind
        : "unavailable";
      this.logInvocation('broker_transport_failed',request,started,undefined,kind==='timeout'?'PROVIDER_TIMEOUT':kind==='invalid'?'PROVIDER_RESPONSE_INVALID':'PROVIDER_UNAVAILABLE');
      return failure(
        request,
        this.clock,
        kind === "timeout"
          ? "PROVIDER_TIMEOUT"
          : kind === "invalid"
            ? "PROVIDER_RESPONSE_INVALID"
            : "PROVIDER_UNAVAILABLE"
      );
    }
    if (response.statusCode !== 200) {
      return failure(request, this.clock, "PROVIDER_UNAVAILABLE");
    }
    if (!jsonMediaType(response.headers["content-type"])) {
      return failure(request, this.clock, "PROVIDER_RESPONSE_INVALID");
    }

    let brokerResult: AgentInvocationResultV1;
    try {
      const parsedResult = agentInvocationResultV1Schema.safeParse(
        parseStrictJson(response.body)
      );
      if (!parsedResult.success) {
        return failure(request, this.clock, "PROVIDER_RESPONSE_INVALID");
      }
      brokerResult = parsedResult.data;
    } catch {
      return failure(request, this.clock, "PROVIDER_RESPONSE_INVALID");
    }
    if (
      brokerResult.invocationRef !== request.invocationRef ||
      brokerResult.correlationRef !== request.correlationRef ||
      !validExternalSessionRef(
        brokerResult.externalSessionRef,
        this.externalSessionPrefix
      ) ||
      (request.externalSessionRef !== undefined &&
        brokerResult.externalSessionRef !== request.externalSessionRef)
    ) {
      return failure(request, this.clock, "PROVIDER_RESPONSE_INVALID");
    }

    this.logInvocation('broker_response',request,started,brokerResult.status);
    if (brokerResult.status !== "succeeded") {
      const code: BrokerFailureCode =
        brokerResult.status === "timed_out"
          ? "PROVIDER_TIMEOUT"
          : brokerResult.status === "cancelled"
            ? "PROVIDER_CANCELLED"
            : "PROVIDER_UNAVAILABLE";
      return {
        ...failure(request, this.clock, code),
        completedAt: brokerResult.completedAt
      };
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      invocationRef: request.invocationRef,
      correlationRef: request.correlationRef,
      status: "succeeded",
      completedAt: brokerResult.completedAt,
      output: [{ type: "text", text: brokerResult.output }],
      externalSessionRef: brokerResult.externalSessionRef
    };
  }
}

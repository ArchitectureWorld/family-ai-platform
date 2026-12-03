import {registerProjectTransferRoutes} from "./projectTransferRoutes.js";
import type {ProjectTransferRepository} from "./projectTransferRepository.js";
import type {AttachmentStorage} from "./attachmentStorage.js";
import {
  agentInvocationRequestV1Schema,
  federationAgentListV1Schema,
  federationInvocationPostResponseV1Schema,
  federationInvocationResponseV1Schema,
  federationInvocationStatusV1Schema,
  federationServiceStatusV1Schema
} from "@family-ai/contracts";
import { whoReadIntentRequestSchema, reviewIntentRequestSchema, workAuthorizationVerifyRequestSchema } from "@family-ai/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  EntrySessionAuthenticator,
  type EntrySessionAuthentication
} from "./entrySessionAuth.js";
import { FederationService } from "./federationService.js";
import { GatewayDomainError } from "./service.js";
import { useFederationEntryCookies } from "./webEntryCookies.js";

function rawHeaderValues(request: FastifyRequest, name: string): string[] {
  const values: string[] = [];
  const raw = request.raw.rawHeaders;
  if (raw.length % 2 !== 0) return values;
  for (let index = 0; index < raw.length; index += 2) {
    if (raw[index]?.toLowerCase() === name) {
      values.push(raw[index + 1] ?? "");
    }
  }
  return values;
}

function strictBearerToken(request: FastifyRequest): string | null {
  const values = rawHeaderValues(request, "authorization");
  if (values.length !== 1) return null;
  const authorization = values[0]!;
  if (!authorization.startsWith("Bearer ")) return null;
  const token = authorization.slice("Bearer ".length);
  if (token.length < 16 || token.length > 4096) return null;
  for (const character of token) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint < 0x21 || codePoint > 0x7e) return null;
  }
  return token;
}

function invalidProbeRequest(): never {
  throw new GatewayDomainError(
    "FEDERATION_REQUEST_INVALID",
    400,
    "validation",
    false,
    "联邦服务探测请求格式不正确。"
  );
}

function assertStrictProbeRequest(request: FastifyRequest): void {
  const raw = request.raw.rawHeaders;
  for (let index = 0; index < raw.length; index += 2) {
    const name = raw[index]?.toLowerCase() ?? "";
    if (
      name === "cookie"
      || name === "content-length"
      || name === "transfer-encoding"
      || name.startsWith("x-entry-")
      || name.startsWith("x-actor-")
      || name.startsWith("x-device-")
      || name.startsWith("x-family-ai-")
    ) {
      invalidProbeRequest();
    }
  }
  if (request.body !== undefined) invalidProbeRequest();
}

function scopedRefHeader(
  request: FastifyRequest,
  name: string,
  prefix: string
): string {
  const value = request.headers[name];
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value !== value.trim() ||
    value.includes(",") ||
    !new RegExp(`^${prefix}:[a-z0-9][a-z0-9._:-]{1,126}$`).test(value)
  ) {
    throw new GatewayDomainError(
      "FEDERATION_REQUEST_INVALID",
      400,
      "validation",
      false,
      "Agent 请求格式不正确。"
    );
  }
  return value;
}

function displayNameHeader(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  const encoded = bytes.toString("base64url");
  if (
    bytes.length < 1 ||
    bytes.length > 320 ||
    bytes.toString("utf8") !== value ||
    !/^[A-Za-z0-9_-]+$/.test(encoded) ||
    Buffer.from(encoded, "base64url").toString("base64url") !== encoded
  ) {
    throw new GatewayDomainError(
      "FEDERATION_IDENTITY_PROJECTION_INVALID",
      500,
      "internal",
      false,
      "Family 身份投影无效。"
    );
  }
  return encoded;
}

function entryError(result: EntrySessionAuthentication): GatewayDomainError {
  if (result.status === "expired") {
    return new GatewayDomainError(
      "ENTRY_SESSION_EXPIRED",
      401,
      "permission",
      false,
      "入口会话已经过期。"
    );
  }
  if (result.status === "device_revoked") {
    return new GatewayDomainError(
      "DEVICE_REVOKED",
      403,
      "permission",
      false,
      "设备授权已经撤销。"
    );
  }
  return new GatewayDomainError(
    "ENTRY_SESSION_INVALID",
    401,
    "permission",
    false,
    "入口会话无效。"
  );
}

export function registerFederationRoutes(
  app: FastifyInstance,
  input: {
    service: FederationService;
    entryAuthenticator: EntrySessionAuthenticator;
    projectTransfers?: {repository:ProjectTransferRepository;storage:AttachmentStorage};
  }
): void {
  const authenticateService = (request: FastifyRequest) => {
    const token = strictBearerToken(request);
    if (!token) {
      throw new GatewayDomainError(
        "FEDERATION_SERVICE_UNAUTHORIZED",
        401,
        "permission",
        false,
        "产品服务身份无效。"
      );
    }
    return input.service.authenticateService(token);
  };

  const issueBrowserActor = (request: FastifyRequest) => {
    const service = authenticateService(request);
    const credentials = useFederationEntryCookies(request);
    if (!credentials) throw entryError({ status: "invalid" });
    const authentication = input.entryAuthenticator.authenticate(
      credentials.entrySessionRef,
      credentials.entryToken
    );
    if (authentication.status !== "authenticated") {
      throw entryError(authentication);
    }
    return {
      service,
      audience: authentication.context.audience,
      actor: input.service.issueActorContext(
        service,
        credentials.entrySessionRef
      )
    };
  };

  if(input.projectTransfers)registerProjectTransferRoutes(app,{...input.projectTransfers,authenticate:(request)=>{
    const current=issueBrowserActor(request);
    if(current.service.product!=='canvas'||current.service.serviceRef!=='service:canvas'||current.audience!=='personal')throw new GatewayDomainError('PROJECT_TRANSFER_FORBIDDEN',403,'permission',false,'当前项目转入内容不可访问。');
    return current.actor;
  }});

  app.post("/api/v1/federation/who-read-intents", async (request, reply) => {
    const {service, actor, audience} = issueBrowserActor(request);
    if (service.product !== "canvas" || service.serviceRef !== "service:canvas" || audience !== "personal") {
      throw new GatewayDomainError("WORK_AUTHORIZATION_INVALID",403,"permission",false,"当前个人图谱读取授权无效。");
    }
    const parsed = whoReadIntentRequestSchema.safeParse(request.body);
    if (!parsed.success) invalidProbeRequest();
    reply.header("Cache-Control","no-store");
    return input.service.issueWhoReadAuthorization(actor.entrySessionRef,parsed.data);
  });

  app.post("/api/v1/federation/review-intents", async (request, reply) => {
    const { service, actor } = issueBrowserActor(request);
    if (service.product !== "canvas" || service.serviceRef !== "service:canvas") {
      throw new GatewayDomainError("WORK_AUTHORIZATION_INVALID", 403, "permission", false, "当前工作授权无效。");
    }
    const parsed = reviewIntentRequestSchema.safeParse(request.body);
    if (!parsed.success) invalidProbeRequest();
    reply.header("Cache-Control", "no-store");
    return input.service.issueReviewAuthorization(actor.entrySessionRef, parsed.data);
  });

  app.post("/api/v1/federation/work-authorizations/verify", async (request, reply) => {
    const service = authenticateService(request);
    const parsed = workAuthorizationVerifyRequestSchema.safeParse(request.body);
    if (!parsed.success) invalidProbeRequest();
    reply.header("Cache-Control", "no-store");
    return input.service.verifyWorkAuthorization(service, parsed.data);
  });

  app.get("/api/v1/federation/session", async (request, reply) => {
    const { service, actor } = issueBrowserActor(request);
    reply.headers({
      "X-Family-AI-Context-Ref": actor.contextRef,
      "X-Family-AI-Family-Ref": actor.familyRef,
      "X-Family-AI-Person-Ref": actor.personRef,
      "X-Family-AI-Device-Ref": actor.deviceRef,
      "X-Family-AI-Person-Display-Name-B64": displayNameHeader(
        actor.personDisplayName
      ),
      "X-Family-AI-Family-Display-Name-B64": displayNameHeader(
        actor.familyDisplayName
      ),
      "X-Family-AI-Roles": actor.roles.join(","),
      "X-Family-AI-Assignment-Version": String(actor.assignmentVersion),
      "X-Family-AI-Context-Version": String(actor.contextVersion),
      "X-Family-AI-Context-Expires-At": actor.expiresAt,
      "X-Family-AI-Service-Ref": service.serviceRef
    });
    return reply.code(204).send();
  });

  app.get("/api/v1/federation/service", async (request, reply) => {
    assertStrictProbeRequest(request);
    const service = authenticateService(request);
    reply.header("Cache-Control", "no-store");
    return federationServiceStatusV1Schema.parse(
      input.service.inspectService(service)
    );
  });

  app.get("/api/v1/federation/agents", async (request) => {
    const service = authenticateService(request);
    const contextRef = scopedRefHeader(
      request,
      "x-family-ai-context-ref",
      "actor-context"
    );
    return federationAgentListV1Schema.parse(
      await input.service.listAgents(service, contextRef)
    );
  });

  app.post("/api/v1/federation/invocations", async (request) => {
    const service = authenticateService(request);
    const parsed = agentInvocationRequestV1Schema.safeParse(request.body);
    if (!parsed.success || parsed.data.product === "family") {
      throw new GatewayDomainError(
        "FEDERATION_REQUEST_INVALID",
        400,
        "validation",
        false,
        "Agent 请求格式不正确。"
      );
    }
    const { externalSessionRef, resultPersistence, ...baseRequest } = parsed.data;
    const requiredRequest = {...baseRequest, ...(resultPersistence === undefined ? {} : {resultPersistence})};
    return federationInvocationPostResponseV1Schema.parse(
      await input.service.invoke(
        service,
        externalSessionRef === undefined
          ? requiredRequest
          : { ...requiredRequest, externalSessionRef }
      )
    );
  });

  for(const operation of ["describe","checkpoint","restore"] as const) {
    app.post(`/api/v1/federation/sessions/${operation}`,async(request)=>{
      const service=authenticateService(request);
      const body=request.body as Record<string,unknown>;
      const keys=operation==="describe"?["externalSessionRef"]:operation==="checkpoint"?["externalSessionRef","historySha256"]:["externalSessionRef","historySha256","checkpointRef"];
      if(!body || typeof body!=="object" || Object.keys(body).sort().join(",")!==keys.sort().join(",") || typeof body.externalSessionRef!=="string" || !/^external-session:[a-z0-9][a-z0-9._:-]{1,126}$/.test(body.externalSessionRef) || (operation!=="describe" && (typeof body.historySha256!=="string" || !/^[a-f0-9]{64}$/.test(body.historySha256))) || (operation==="restore" && (typeof body.checkpointRef!=="string" || !/^checkpoint:[a-f0-9-]{36}$/.test(body.checkpointRef)))) invalidProbeRequest();
      return input.service.controlSession(service,operation,{
        contextRef:scopedRefHeader(request,"x-family-ai-context-ref","actor-context"),agentRef:scopedRefHeader(request,"x-family-ai-agent-ref","agent"),localSessionRef:scopedRefHeader(request,"x-family-ai-local-session-ref","local-session"),externalSessionRef:body.externalSessionRef as string,...(operation==="describe"?{}:{historySha256:body.historySha256 as string}),...(operation==="restore"?{checkpointRef:body.checkpointRef as string}:{})
      });
    });
  }

  app.post<{ Params: { invocationRef: string } }>(
    "/api/v1/federation/invocations/:invocationRef/cancel", async (request) => {
      const service = authenticateService(request);
      const invocationRef = request.params.invocationRef;
      if (!/^invocation:[a-z0-9][a-z0-9._:-]{1,126}$/.test(invocationRef)) invalidProbeRequest();
      return federationInvocationStatusV1Schema.parse(await input.service.cancelInvocation(service, {
        invocationRef,
        contextRef: scopedRefHeader(request,"x-family-ai-context-ref","actor-context"),
        agentRef: scopedRefHeader(request,"x-family-ai-agent-ref","agent"),
        localSessionRef: scopedRefHeader(request,"x-family-ai-local-session-ref","local-session")
      }));
    }
  );

  app.get<{ Params: { invocationRef: string } }>(
    "/api/v1/federation/invocations/:invocationRef",
    async (request) => {
      const service = authenticateService(request);
      const invocationRef = request.params.invocationRef;
      if (!/^invocation:[a-z0-9][a-z0-9._:-]{1,126}$/.test(invocationRef)) {
        throw new GatewayDomainError(
          "FEDERATION_REQUEST_INVALID",
          400,
          "validation",
          false,
          "Agent 请求格式不正确。"
        );
      }
      return federationInvocationStatusV1Schema.parse(
        await input.service.recoverInvocationStatus(service, {
          invocationRef,
          contextRef: scopedRefHeader(
            request,
            "x-family-ai-context-ref",
            "actor-context"
          ),
          agentRef: scopedRefHeader(
            request,
            "x-family-ai-agent-ref",
            "agent"
          ),
          localSessionRef: scopedRefHeader(
            request,
            "x-family-ai-local-session-ref",
            "local-session"
          )
        })
      );
    }
  );
  app.get<{ Params: { invocationRef: string } }>(
    "/api/v1/federation/invocations/:invocationRef/result", async (request) => {
      const service = authenticateService(request);
      const invocationRef = request.params.invocationRef;
      if (!/^invocation:[a-z0-9][a-z0-9._:-]{1,126}$/.test(invocationRef)) invalidProbeRequest();
      return federationInvocationResponseV1Schema.parse(await input.service.recoverInvocationResult(service, {
        invocationRef,
        contextRef: scopedRefHeader(request, "x-family-ai-context-ref", "actor-context"),
        agentRef: scopedRefHeader(request, "x-family-ai-agent-ref", "agent"),
        localSessionRef: scopedRefHeader(request, "x-family-ai-local-session-ref", "local-session")
      }));
    }
  );

}

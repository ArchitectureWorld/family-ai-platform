import type {LegacyDshBinding} from './dshCentralModels.js';
import {DshInvocationAuthority} from './dshInvocationAuthority.js';
import { canonicalIntegrationJson } from "@family-ai/contracts";
import { createHash } from "node:crypto";
import {
  agentDescriptorV1Schema,
  federationAgentListV1Schema,
  federationInvocationResponseV1Schema,
  federationServiceStatusV1Schema,
  type AgentDescriptorV1,
  type AgentInvocationRequestV1,
  type AgentInvocationResultV1,
  type FederationActorContextV1,
  type FederationAgentListV1,
  type FederationInvocationPostResponseV1,
  type FederationInvocationResponseV1,
  type FederationInvocationStatusV1,
  type FederationServiceStatusV1
} from "@family-ai/contracts";
import type { WorkAuthorizationVerifyRequest } from "@family-ai/contracts";
import {
  BrokerSessionControlError,
  BrokerFederationError,
  BrokerProviderAdapter,
  type ProviderAdapterResolver
} from "@family-ai/provider-adapter-sdk";
import {
  FederationRepository,
  type AuthenticatedFederationService,
  type ScopedInvocationStatus
} from "./federationRepository.js";
import { GatewayDomainError } from "./service.js";

class SessionInvocationQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

function domainError(
  code: string,
  statusCode: number,
  category: "validation" | "permission" | "conflict" | "availability" | "timeout" | "internal",
  retryable: boolean,
  message: string
): GatewayDomainError {
  return new GatewayDomainError(code, statusCode, category, retryable, message);
}

function brokerError(error: BrokerFederationError): GatewayDomainError {
  if (error.code === "BROKER_FEDERATION_EXECUTION_UNKNOWN") return domainError(
    "AGENT_EXECUTION_UNKNOWN",503,"availability",true,"执行结果尚未确认，请查询本次请求状态，不要重复提交。");
  if (error.code === "BROKER_FEDERATION_UNSUPPORTED") return domainError(
    "AGENT_CONTROL_UNSUPPORTED",409,"conflict",false,"此 Agent 暂不支持本次控制操作。");
  if (error.code === "BROKER_FEDERATION_TIMEOUT") {
    return domainError(
      "AGENT_INVOCATION_TIMEOUT",
      504,
      "timeout",
      true,
      "Agent 响应超时，请稍后重试。"
    );
  }
  return domainError(
    "AGENT_RUNTIME_UNAVAILABLE",
    503,
    "availability",
    true,
    "Agent 暂时不可用，请稍后重试。"
  );
}

function repositoryError(error: unknown): GatewayDomainError {
  const code = error instanceof Error ? error.message : "";
  if (code === "FEDERATION_AGENT_FORBIDDEN") {
    return domainError(
      "AGENT_NOT_ASSIGNED",
      403,
      "permission",
      false,
      "当前成员没有使用这个 Agent 的权限。"
    );
  }
  if (code === "FEDERATION_SESSION_REQUIRED") {
    return domainError(
      "AGENT_SESSION_REQUIRED",
      409,
      "conflict",
      false,
      "当前产品会话需要继续使用原 Agent 会话。"
    );
  }
  if (
    code === "FEDERATION_SESSION_MISMATCH" ||
    code === "FEDERATION_SESSION_SCOPE_CONFLICT" ||
    code === "FEDERATION_SESSION_UNBOUND"
  ) {
    return domainError(
      "AGENT_SESSION_SCOPE_MISMATCH",
      409,
      "conflict",
      false,
      "Agent 会话与当前产品会话不匹配。"
    );
  }
  if (code === "FEDERATION_INVOCATION_DUPLICATE") {
    return domainError(
      "AGENT_INVOCATION_CONFLICT",
      409,
      "conflict",
      false,
      "这次 Agent 请求已经处理过。"
    );
  }
  if (code === "FEDERATION_INVOCATION_BUSY") {
    return domainError(
      "AGENT_INVOCATION_BUSY",
      409,
      "conflict",
      true,
      "这个 Agent 会话正在处理另一项请求，请稍后重试。"
    );
  }
  if (code === "FEDERATION_SERVICE_INACTIVE") {
    return domainError(
      "FEDERATION_SERVICE_UNAUTHORIZED",
      401,
      "permission",
      false,
      "产品服务身份无效。"
    );
  }
  return domainError(
    "FEDERATION_REQUEST_REJECTED",
    409,
    "conflict",
    false,
    "Family AI 无法接受这次 Agent 请求。"
  );
}

export function invocationRequestSha256(
  service: AuthenticatedFederationService,
  actor: FederationActorContextV1,
  request: AgentInvocationRequestV1
): string {
  const intent = {
    protocolVersion: 1 as const,
    invocationRef: request.invocationRef,
    correlationRef: request.correlationRef,
    serviceRef: service.serviceRef,
    product: service.product,
    familyRef: actor.familyRef,
    personRef: actor.personRef,
    agentRef: request.agentRef,
    localSessionRef: request.localSessionRef,
    ...(request.externalSessionRef === undefined
      ? {}
      : { externalSessionRef: request.externalSessionRef }),
    prompt: request.prompt,
    timeoutMs: request.timeoutMs,
    ...(request.resultPersistence === undefined ? {} : {resultPersistence: request.resultPersistence})
  };
  return createHash("sha256").update(JSON.stringify(intent), "utf8").digest("hex");
}

export class FederationService {
  issueWhoReadAuthorization(entrySessionRef: string, request: import("@family-ai/contracts").WhoReadIntentRequest) {
    try {
      return this.repository.issueWorkAuthorization({entrySessionRef,workRef:request.workRef,sourceSequence:request.sourceSequence,
        operation:"read_who",payloadHash:createHash("sha256").update(canonicalIntegrationJson(request.command)).digest("hex")});
    } catch {
      throw domainError("WORK_AUTHORIZATION_INVALID",403,"permission",false,"当前个人图谱读取授权无效。");
    }
  }

  issueReviewAuthorization(entrySessionRef: string, request: import("@family-ai/contracts").ReviewIntentRequest) {
    try {
      return this.repository.issueWorkAuthorization({ entrySessionRef, workRef: request.workRef, sourceSequence: request.sourceSequence,
        operation: "review", payloadHash: createHash("sha256").update(canonicalIntegrationJson(request.command)).digest("hex") });
    } catch {
      throw domainError("WORK_AUTHORIZATION_INVALID", 403, "permission", false, "当前工作授权无效。");
    }
  }

  verifyWorkAuthorization(service: AuthenticatedFederationService, request: WorkAuthorizationVerifyRequest) {
    try {
      return this.repository.verifyWorkAuthorization(service, request);
    } catch {
      throw domainError("WORK_AUTHORIZATION_INVALID", 403, "permission", false, "当前工作授权无效。");
    }
  }
  private brokerOwnerScope(service:AuthenticatedFederationService,actor:FederationActorContextV1):string {
    return "actor-context:"+createHash("sha256").update(JSON.stringify([service.serviceRef,service.product,actor.familyRef,actor.personRef])).digest("hex");
  }
  private readonly queue = new SessionInvocationQueue();
  private readonly executionControls = new Map<string, {request: AgentInvocationRequestV1; adapter: BrokerProviderAdapter; settled: Promise<void>}>();

  async controlSession(service: AuthenticatedFederationService, operation: "describe" | "checkpoint" | "restore", input: {
    contextRef: string; agentRef: string; localSessionRef: string; externalSessionRef: string; historySha256?: string; checkpointRef?: string;
  }) {
    const actor=this.liveActorForContext(service,input.contextRef);
    let agent;
    try { agent=this.repository.requireAuthorizedAgent(actor,input.agentRef);
      const binding=this.repository.getScopedSessionBinding({product:service.product,familyRef:actor.familyRef,personRef:actor.personRef,agentRef:input.agentRef,localSessionRef:input.localSessionRef});
      if(!binding || (operation!=="restore" && binding.externalSessionRef!==input.externalSessionRef))throw new Error("FEDERATION_SESSION_MISMATCH");
    }catch {throw this.invocationNotFound();}
    if(agent.runtime === "dsh-local") throw domainError("CHECKPOINT_UNSUPPORTED",409,"conflict",false,"DSH 暂不支持会话检查点。");
    const adapter=this.providers.resolve(agent.providerProfileRef);if(!(adapter instanceof BrokerProviderAdapter)) throw domainError("CHECKPOINT_UNSUPPORTED",409,"conflict",false,"本助理不支持会话检查点。");
    if([...this.executionControls.values()].some(control=>control.request.actorContextRef===this.brokerOwnerScope(service,actor) && control.request.product===service.product && control.request.agentRef===input.agentRef && control.request.localSessionRef===input.localSessionRef)) throw domainError("CHECKPOINT_BUSY",409,"conflict",true,"会话仍在执行。");
    try {
      const result=await adapter.controlSession(operation,{protocolVersion:1,actorContextRef:this.brokerOwnerScope(service,actor),product:service.product,agentRef:input.agentRef,localSessionRef:input.localSessionRef,...(operation==="restore"?{checkpointRef:input.checkpointRef!}:{externalSessionRef:input.externalSessionRef}),...(input.historySha256===undefined?{}:{historySha256:input.historySha256})});
      this.liveActorForContext(service,input.contextRef);this.repository.requireAuthorizedAgent(actor,input.agentRef);
      if(operation==="restore") this.repository.replaceRestoredSessionBinding({product:service.product,familyRef:actor.familyRef,personRef:actor.personRef,agentRef:input.agentRef,localSessionRef:input.localSessionRef,previousExternalSessionRef:input.externalSessionRef,externalSessionRef:result.externalSessionRef});
      return result;
    }catch(error){throw domainError(error instanceof BrokerSessionControlError?error.code:"CHECKPOINT_UNAVAILABLE",409,"conflict",false,"本次会话检查点操作不可用。");}
  }

  async cancelInvocation(service: AuthenticatedFederationService, input: {
    contextRef: string; agentRef: string; localSessionRef: string; invocationRef: string;
  }): Promise<FederationInvocationStatusV1> {
    const status = this.getInvocationStatus(service,input);
    if (status.status !== "accepted") return status;
    const actor = this.liveActorForContext(service,input.contextRef);
    const authorized=structuredClone(this.repository.requireAuthorizedAgent(actor,input.agentRef));
    if(authorized.runtime==="dsh-local"){
      if(!this.dshCancellationAgents.has(input.agentRef))throw domainError("AGENT_CONTROL_UNSUPPORTED",409,"conflict",false,"DSH 暂不支持取消；执行可能仍在继续，请查询本次请求状态。");
      const facts=this.repository.getScopedRecoverableInvocation({serviceRef:service.serviceRef,product:service.product,familyRef:actor.familyRef,personRef:actor.personRef,agentRef:input.agentRef,localSessionRef:input.localSessionRef,invocationRef:input.invocationRef});
      if(!facts?.requestSha256||facts.timeoutMs===null)throw domainError("AGENT_CONTROL_UNAVAILABLE",409,"conflict",false,"本次调用缺少可核验的控制信息，请查询最终状态。");
      const adapter=this.providers.resolve(authorized.providerProfileRef);
      if(!(adapter instanceof BrokerProviderAdapter))throw domainError("AGENT_CONTROL_UNSUPPORTED",409,"conflict",false,"本助理不支持取消。");
      let result:AgentInvocationResultV1;
      try{result=await adapter.cancelDshFederated({protocolVersion:1,actorContextRef:this.brokerOwnerScope(service,actor),product:service.product,agentRef:input.agentRef,localSessionRef:input.localSessionRef,invocationRef:facts.invocationRef,correlationRef:facts.correlationRef,requestSha256:facts.requestSha256,timeoutMs:facts.timeoutMs,...(facts.requestedExternalSessionRef===null?{}:{externalSessionRef:facts.requestedExternalSessionRef})});}
      catch(error){throw brokerError(error instanceof BrokerFederationError?error:new BrokerFederationError("BROKER_FEDERATION_EXECUTION_UNKNOWN"));}
      const live=this.liveActorForContext(service,input.contextRef),liveAgent=this.repository.requireAuthorizedAgent(live,input.agentRef);
      if(live.familyRef!==actor.familyRef||live.personRef!==actor.personRef||liveAgent.providerProfileRef!==authorized.providerProfileRef||liveAgent.runtime!==authorized.runtime)throw this.invocationNotFound();
      const control=this.executionControls.get(input.invocationRef);
      if(control){let timer:ReturnType<typeof setTimeout>|undefined,settled=false;try{await Promise.race([control.settled.then(()=>{settled=true;}),new Promise<void>(resolve=>{timer=setTimeout(resolve,5000);})]);}finally{if(timer!==undefined)clearTimeout(timer);}if(!settled)return this.getInvocationStatus(service,input);}
      // Settlement is asynchronous: an otherwise valid member can be rebound while waiting.
      const finalActor=this.liveActorForContext(service,input.contextRef),finalAgent=this.repository.requireAuthorizedAgent(finalActor,input.agentRef);
      if(finalActor.familyRef!==actor.familyRef||finalActor.personRef!==actor.personRef||finalAgent.runtime!==authorized.runtime||finalAgent.providerProfileRef!==authorized.providerProfileRef)throw this.invocationNotFound();
      const current=this.getInvocationStatus(service,input);if(current.status!=="accepted")return current;
      try{if(result.status==="succeeded")this.repository.finalizeInvocationSuccess({invocationRef:facts.invocationRef,externalSessionRef:result.externalSessionRef,result});
      else this.repository.finalizeInvocationFailure({invocationRef:facts.invocationRef,errorCode:result.status==="cancelled"?"AGENT_INVOCATION_CANCELLED":result.status==="timed_out"?"AGENT_INVOCATION_TIMEOUT":"AGENT_INVOCATION_FAILED"});}
      catch{/* A concurrent authorized poll may already have sealed this exact claim. */}
      return this.getInvocationStatus(service,input);
    }
    const control = this.executionControls.get(input.invocationRef);
    if (!control) throw domainError("AGENT_CONTROL_UNAVAILABLE",409,"conflict",true,"本次调用控制已失效，请查询最终状态。");
    // Authorization above is scoped by service, person, agent and local session.
    try { await control.adapter.cancelFederated(control.request); }
    catch (error) { throw brokerError(error instanceof BrokerFederationError ? error : new BrokerFederationError("BROKER_FEDERATION_UNAVAILABLE")); }
    await control.settled;
    return this.getInvocationStatus(service,input);
  }

  constructor(
    private readonly repository: FederationRepository,
    private readonly providers: ProviderAdapterResolver,
    private readonly now: () => Date = () => new Date(),
    private readonly dshInvocationAuthority?:DshInvocationAuthority|undefined,
    legacyDshBindings:readonly LegacyDshBinding[]=[],
    dshCancellationAgents:readonly string[]=[]
  ) {this.legacyDshBindings=structuredClone(legacyDshBindings);
    if(dshCancellationAgents.length>256||new Set(dshCancellationAgents).size!==dshCancellationAgents.length||dshCancellationAgents.some(ref=>!/^agent:dsh-[a-z0-9][a-z0-9._:-]{0,110}$/.test(ref)))throw Error('DSH_CANCELLATION_ALLOWLIST_INVALID');
    this.dshCancellationAgents=new Set(dshCancellationAgents);
  }
  private readonly dshCancellationAgents:ReadonlySet<string>;
  private readonly legacyDshBindings:readonly LegacyDshBinding[];

  authenticateService(token: string): AuthenticatedFederationService {
    const service = this.repository.authenticateService(token);
    if (!service) {
      throw domainError(
        "FEDERATION_SERVICE_UNAUTHORIZED",
        401,
        "permission",
        false,
        "产品服务身份无效。"
      );
    }
    return service;
  }

  inspectService(
    service: AuthenticatedFederationService
  ): FederationServiceStatusV1 {
    let active: AuthenticatedFederationService;
    try {
      active = this.repository.requireActiveService(service);
    } catch (error) {
      throw repositoryError(error);
    }
    return federationServiceStatusV1Schema.parse({
      protocolVersion: 1,
      serviceRef: active.serviceRef,
      product: active.product,
      status: "active"
    });
  }

  issueActorContext(
    service: AuthenticatedFederationService,
    entrySessionRef: string
  ): FederationActorContextV1 {
    try {
      return this.repository.issueActorContext({
        service,
        entrySessionRef,
        lifetimeSeconds: 60
      });
    } catch {
      throw domainError(
        "FEDERATION_CONTEXT_INVALID",
        403,
        "permission",
        false,
        "当前 Family 身份已经失效。"
      );
    }
  }

  async listAgents(
    service: AuthenticatedFederationService,
    contextRef: string
  ): Promise<FederationAgentListV1> {
    const live = this.liveActorForContext(service, contextRef);
    const authorized = this.repository.listAuthorizedAgents(live);
    const agents = await Promise.all(authorized.map(async (agent) => {
      let status: AgentDescriptorV1["status"] = "unavailable";
      try {
        const adapter = this.providers.resolve(agent.providerProfileRef);
        if (adapter instanceof BrokerProviderAdapter) {
          status = (await adapter.health()).status === "online"
            ? "available"
            : "unavailable";
        }
      } catch {
        status = "unavailable";
      }
      const observedAt = this.now().toISOString();
      const capabilities=["chat","session-resume",...(agent.runtime==="dsh-local"&&this.dshCancellationAgents.has(agent.agentRef)?["cancel"]:[])];
      this.repository.recordDiscoveryObservation({
        agentRef: agent.agentRef,
        kind: "agent",
        runtime: agent.runtime,
        status,
        capabilities,
        observedAt
      });
      return agentDescriptorV1Schema.parse({
        protocolVersion: 1,
        agentRef: agent.agentRef,
        displayName: agent.displayName,
        kind: "agent",
        runtime: agent.runtime,
        status,
        capabilities,
        system: agent.system,
        observedAt
      });
    }));
    return federationAgentListV1Schema.parse({
      protocolVersion: 1,
      scope: {
        serviceRef: service.serviceRef,
        product: service.product,
        actorContextRef: live.contextRef,
        familyRef: live.familyRef,
        personRef: live.personRef,
        assignmentVersion: live.assignmentVersion,
        contextVersion: live.contextVersion
      },
      agents
    });
  }

  async invoke(
    service: AuthenticatedFederationService,
    request: AgentInvocationRequestV1
  ): Promise<FederationInvocationPostResponseV1> {
    const initialActor = this.liveActor(service, request);
    const key = [
      service.product,
      initialActor.familyRef,
      initialActor.personRef,
      request.agentRef,
      request.localSessionRef
    ].join("\u0000");
    return this.queue.run(key, async () => {
      try {
        this.repository.requireActiveService(service);
      } catch (error) {
        throw repositoryError(error);
      }
      const actor = this.liveActor(service, request);
      let authorized;
      try {
        authorized = this.repository.requireAuthorizedAgent(actor, request.agentRef);
      } catch (error) {
        throw repositoryError(error);
      }

            // Explicit deployment-owned grandfathering only: never an agent-only or
            // missing-configuration fallback. UI central grants cannot alter this set.
            const legacyDsh = this.legacyDshBindings.some(binding => binding.familyRef === actor.familyRef && binding.personRef === actor.personRef &&
                binding.serviceRef === service.serviceRef && binding.product === service.product &&
                binding.agentRef === request.agentRef && binding.providerProfileRef === authorized.providerProfileRef);
            if (authorized.runtime === "dsh-local" && request.resultPersistence !== "durable-v1")
                throw domainError("DSH_DURABLE_REQUIRED", 400, "validation", false, "DSH 调用需要可恢复的持久结果协议。");
            if (authorized.runtime === "dsh-local" && !legacyDsh) {
                try {
                    if (!this.dshInvocationAuthority || service.product !== 'canvas')
                        throw new Error();
                    this.dshInvocationAuthority.resolve({ familyRef: actor.familyRef, personRef: actor.personRef, serviceRef: service.serviceRef, product: 'canvas', agentRef: request.agentRef }, authorized.providerProfileRef);
                }
                catch {
                    throw domainError('DSH_MODEL_AUTHORIZATION_UNCONFIGURED', 503, 'availability', false, '此 DSH 尚未配置获准的模型来源。');
                }
            }

      let claim;
      try {
        claim = this.repository.claimInvocation({
          serviceRef: service.serviceRef,
          invocationRef: request.invocationRef,
          correlationRef: request.correlationRef,
          product: service.product,
          familyRef: actor.familyRef,
          personRef: actor.personRef,
          actorContextRef: actor.contextRef,
          agentRef: request.agentRef,
          localSessionRef: request.localSessionRef,
          ...(request.externalSessionRef === undefined
            ? {}
            : { externalSessionRef: request.externalSessionRef }),
          requestSha256: invocationRequestSha256(service, actor, request),
          timeoutMs: request.timeoutMs,
          ...(request.resultPersistence === undefined ? {} : {resultPersistence: request.resultPersistence})
        });
      } catch (error) {
        throw repositoryError(error);
      }
      if (claim.kind !== "acquired") {
        return this.statusEnvelope(service, actor, claim.status);
      }

      let adapter: BrokerProviderAdapter;
      try {
        const resolved = this.providers.resolve(authorized.providerProfileRef);
        if (!(resolved instanceof BrokerProviderAdapter)) throw new Error();
        adapter = resolved;
      } catch {
        this.repository.finalizeInvocationFailure({
          invocationRef: request.invocationRef,
          errorCode: "AGENT_RUNTIME_UNAVAILABLE"
        });
        throw domainError(
          "AGENT_RUNTIME_UNAVAILABLE",
          503,
          "availability",
          true,
          "Agent 暂时不可用，请稍后重试。"
        );
      }

      const finalizeFailure = (errorCode: string) => {
        try {
          this.repository.finalizeInvocationFailure({
            invocationRef: request.invocationRef,
            errorCode
          });
        } catch {
          throw domainError(
            "FEDERATION_PERSISTENCE_UNAVAILABLE",
            503,
            "internal",
            true,
            "Family AI 暂时无法保存 Agent 调用状态。"
          );
        }
      };

      try {
        const resolved = this.providers.resolve(authorized.providerProfileRef);
        if (!(resolved instanceof BrokerProviderAdapter) || resolved !== adapter) {
          throw domainError(
            "AGENT_RUNTIME_UNAVAILABLE",
            503,
            "availability",
            true,
            "Agent 暂时不可用，请稍后重试。"
          );
        }
        this.repository.requireActiveService(service);
        const currentActor = this.liveActor(service, request);
        const currentAgent = this.repository.requireAuthorizedAgent(currentActor, request.agentRef);
        if (currentAgent.providerProfileRef !== authorized.providerProfileRef) throw domainError(
          "AGENT_RUNTIME_UNAVAILABLE",503,"availability",true,"Agent 配置已变化，请重新确认本次请求。");
      } catch (error) {
        const mapped = error instanceof GatewayDomainError
          ? error
          : repositoryError(error);
        finalizeFailure(
          mapped.code === "FEDERATION_SERVICE_UNAUTHORIZED"
            ? "FEDERATION_SERVICE_REVOKED"
            : "FEDERATION_AUTHORIZATION_REVOKED"
        );
        throw mapped;
      }

      let dshInvocationProof: ReturnType<DshInvocationAuthority['issue']>|undefined;
      let finishControl!: () => void;
      const settled = new Promise<void>(resolve => { finishControl = resolve; });
      this.executionControls.set(request.invocationRef,{request:{...request,actorContextRef:this.brokerOwnerScope(service,actor)},adapter,settled});
      try {
                if (authorized.runtime === 'dsh-local' && !legacyDsh) {
                    const authority = this.dshInvocationAuthority!;
                    const approval = authority.resolve({ familyRef: actor.familyRef, personRef: actor.personRef, serviceRef: service.serviceRef, product: 'canvas', agentRef: request.agentRef }, authorized.providerProfileRef);
                    const originalService = { ...service }, originalRequest = structuredClone(request);
                    dshInvocationProof = authority.issue({ subject: approval.subject, providerProfileRef: authorized.providerProfileRef, invocationRef: request.invocationRef, requestSha256: invocationRequestSha256(service, actor, request), expiresAt: actor.expiresAt, checkCurrent: () => {
                            this.repository.requireActiveService(originalService);
                            const current = this.liveActor(originalService, originalRequest);
                            const agent = this.repository.requireAuthorizedAgent(current, originalRequest.agentRef);
                            if (current.familyRef !== actor.familyRef || current.personRef !== actor.personRef || current.assignmentVersion !== actor.assignmentVersion || current.contextVersion !== actor.contextVersion || agent.runtime !== 'dsh-local' || agent.providerProfileRef !== authorized.providerProfileRef)
                                throw new Error('DSH_INVOCATION_AUTHORITY_DENIED');
                        } });
                }
      let result: AgentInvocationResultV1;
      try {
        result = await adapter.invokeFederated({...request,actorContextRef:this.brokerOwnerScope(service,actor)},undefined,
          request.resultPersistence === "durable-v1" ? {requestSha256:invocationRequestSha256(service,actor,request),...(dshInvocationProof?{dshInvocationProof}:{})} : undefined);
      } catch (error) {
        const federationError = error instanceof BrokerFederationError
          ? error
          : new BrokerFederationError("BROKER_FEDERATION_UNAVAILABLE");
        // A transport loss is not a terminal provider outcome. New durable calls
        // remain accepted so GET can recover a committed worker receipt later.
        if(request.resultPersistence !== "durable-v1" && authorized.runtime !== "dsh-local") finalizeFailure(
          federationError.code === "BROKER_FEDERATION_TIMEOUT"
            ? "AGENT_INVOCATION_TIMEOUT"
            : "AGENT_RUNTIME_UNAVAILABLE"
        );
        throw brokerError(federationError);
      }

      if (result.status === "succeeded") {
        try {
          this.repository.finalizeInvocationSuccess({
            invocationRef: request.invocationRef,
            externalSessionRef: result.externalSessionRef,
            result
          });
        } catch {
          throw domainError(
            "FEDERATION_PERSISTENCE_UNAVAILABLE",
            503,
            "internal",
            true,
            "Family AI 暂时无法保存 Agent 调用状态。"
          );
        }
      } else {
        finalizeFailure(
          result.status === "timed_out"
            ? "AGENT_INVOCATION_TIMEOUT"
            : result.status === "cancelled"
              ? "AGENT_INVOCATION_CANCELLED"
              : "AGENT_INVOCATION_FAILED"
        );
      }
      if (request.resultPersistence === "durable-v1") {
        const deliveryActor = this.liveActorForContext(service, request.actorContextRef);
        try { this.repository.requireAuthorizedAgent(deliveryActor, request.agentRef); }
        catch (error) { throw repositoryError(error); }
      }
      return federationInvocationResponseV1Schema.parse({
        protocolVersion: 1,
        scope: {
          serviceRef: service.serviceRef,
          product: service.product,
          actorContextRef: actor.contextRef,
          familyRef: actor.familyRef,
          personRef: actor.personRef,
          agentRef: request.agentRef,
          localSessionRef: request.localSessionRef
        },
        correlationRef: request.correlationRef,
        result
      } satisfies FederationInvocationResponseV1);
      } finally {
        if(dshInvocationProof)this.dshInvocationAuthority!.revoke(dshInvocationProof.token);
        this.executionControls.delete(request.invocationRef);
        finishControl();
      }
    });
  }

  getInvocationStatus(
    service: AuthenticatedFederationService,
    input: {
      contextRef: string;
      agentRef: string;
      localSessionRef: string;
      invocationRef: string;
    }
  ): FederationInvocationStatusV1 {
    const actor = this.liveActorForContext(service, input.contextRef);
    try {
      this.repository.requireAuthorizedAgent(actor, input.agentRef);
    } catch {
      throw this.invocationNotFound();
    }
    const status = this.repository.getScopedInvocationStatus({
      serviceRef: service.serviceRef,
      product: service.product,
      familyRef: actor.familyRef,
      personRef: actor.personRef,
      agentRef: input.agentRef,
      localSessionRef: input.localSessionRef,
      invocationRef: input.invocationRef
    });
    if (!status) throw this.invocationNotFound();
    return this.statusEnvelope(service, actor, status);
  }

  async recoverInvocationStatus(service:AuthenticatedFederationService,input:{contextRef:string;agentRef:string;localSessionRef:string;invocationRef:string}):Promise<FederationInvocationStatusV1>{
    const current=this.getInvocationStatus(service,input);
    if(current.status!=="accepted"||this.executionControls.has(input.invocationRef))return current;
    const actor=this.liveActorForContext(service,input.contextRef);
    const authorized=this.repository.requireAuthorizedAgent(actor,input.agentRef);
    const scope={serviceRef:service.serviceRef,product:service.product,familyRef:actor.familyRef,personRef:actor.personRef,agentRef:input.agentRef,localSessionRef:input.localSessionRef,invocationRef:input.invocationRef};
    const facts=this.repository.getScopedRecoverableInvocation(scope);
    if(!facts||!facts.requestSha256||facts.timeoutMs===null)return current;
    let adapter;
    try{adapter=this.providers.resolve(authorized.providerProfileRef);}catch{return current;}
    if(!(adapter instanceof BrokerProviderAdapter))return current;
    let result:AgentInvocationResultV1|null;
    try{result=await adapter.recoverFederated({protocolVersion:1,actorContextRef:this.brokerOwnerScope(service,actor),product:service.product,agentRef:input.agentRef,localSessionRef:input.localSessionRef,invocationRef:facts.invocationRef,correlationRef:facts.correlationRef,requestSha256:facts.requestSha256,timeoutMs:facts.timeoutMs,...(facts.requestedExternalSessionRef===null?{}:{externalSessionRef:facts.requestedExternalSessionRef})});}
    catch{return this.getInvocationStatus(service,input);}
    // Revalidate after async local I/O; a receipt never revives a revoked grant.
    const live=this.liveActorForContext(service,input.contextRef);
    let liveAgent;
    try { liveAgent = this.repository.requireAuthorizedAgent(live, input.agentRef); }
    catch { throw this.invocationNotFound(); }
    if(live.familyRef!==actor.familyRef||live.personRef!==actor.personRef||liveAgent.providerProfileRef!==authorized.providerProfileRef)throw this.invocationNotFound();
    const now=this.getInvocationStatus(service,input);
    if(now.status!=="accepted"||!result)return now;
    if(result.protocolVersion!==1||result.invocationRef!==facts.invocationRef||result.correlationRef!==facts.correlationRef||!Number.isFinite(Date.parse(result.completedAt)))return now;
    if(result.status==="succeeded"&&facts.requestedExternalSessionRef!==null&&result.externalSessionRef!==facts.requestedExternalSessionRef)return now;
    try{
      if(result.status==="succeeded")this.repository.finalizeInvocationSuccess({invocationRef:facts.invocationRef,externalSessionRef:result.externalSessionRef,result});
      else this.repository.finalizeInvocationFailure({invocationRef:facts.invocationRef,errorCode:result.status==="cancelled"?"AGENT_INVOCATION_CANCELLED":result.status==="timed_out"?"AGENT_INVOCATION_TIMEOUT":"AGENT_INVOCATION_FAILED"});
    }catch{
      // Another authorized poll/cancellation may have sealed the same claim.
      return this.getInvocationStatus(service,input);
    }
    return this.getInvocationStatus(service,input);
  }

  async recoverInvocationResult(service:AuthenticatedFederationService,input:{contextRef:string;agentRef:string;localSessionRef:string;invocationRef:string}):Promise<FederationInvocationResponseV1>{
    await this.recoverInvocationStatus(service,input);
    return this.getInvocationResult(service,input);
  }

  getInvocationResult(service: AuthenticatedFederationService, input: {
    contextRef: string; agentRef: string; localSessionRef: string; invocationRef: string;
  }): FederationInvocationResponseV1 {
    const actor = this.liveActorForContext(service, input.contextRef);
    try { this.repository.requireAuthorizedAgent(actor, input.agentRef); }
    catch { throw this.invocationNotFound(); }
    const result = this.repository.getScopedInvocationResult({
      ...input, serviceRef: service.serviceRef, product: service.product,
      familyRef: actor.familyRef, personRef: actor.personRef
    });
    if (!result) throw this.invocationNotFound();
    return federationInvocationResponseV1Schema.parse({protocolVersion: 1,
      scope: {serviceRef: service.serviceRef, product: service.product, actorContextRef: actor.contextRef,
        familyRef: actor.familyRef, personRef: actor.personRef, agentRef: input.agentRef, localSessionRef: input.localSessionRef},
      correlationRef: result.correlationRef, result});
  }

  private statusEnvelope(
    service: AuthenticatedFederationService,
    actor: FederationActorContextV1,
    status: ScopedInvocationStatus
  ): FederationInvocationStatusV1 {
    const scope = {
      serviceRef: service.serviceRef,
      product: service.product,
      actorContextRef: actor.contextRef,
      familyRef: actor.familyRef,
      personRef: actor.personRef,
      agentRef: status.agentRef,
      localSessionRef: status.localSessionRef
    };
    const base = {
      protocolVersion: 1 as const,
      invocationRef: status.invocationRef,
      correlationRef: status.correlationRef,
      scope
    };
    if (status.status === "accepted") {
      return {
        ...base,
        status: "accepted",
        leaseExpiresAt: status.leaseExpiresAt,
        retryAfter: status.retryAfter
      };
    }
    if (status.status === "succeeded") {
      return {
        ...base,
        status: "succeeded",
        externalSessionRef: status.externalSessionRef,
        completedAt: status.completedAt,
        outputAvailable: this.repository.getScopedInvocationResult(status) !== null
      };
    }
    return {
      ...base,
      status: "failed",
      completedAt: status.completedAt,
      errorCode: status.errorCode
    };
  }

  private invocationNotFound(): GatewayDomainError {
    return domainError(
      "FEDERATION_INVOCATION_NOT_FOUND",
      404,
      "permission",
      false,
      "没有找到这次 Agent 请求。"
    );
  }

  private liveActorForContext(
    service: AuthenticatedFederationService,
    contextRef: string
  ): FederationActorContextV1 {
    try {
      this.repository.requireActiveService(service);
    } catch (error) {
      throw repositoryError(error);
    }
    const actor = this.repository.getActorContext(service, contextRef);
    if (!actor) {
      throw domainError(
        "FEDERATION_CONTEXT_INVALID",
        403,
        "permission",
        false,
        "当前 Family 身份已经失效。"
      );
    }
    if (actor.product !== service.product) {
      throw domainError(
        "FEDERATION_PRODUCT_MISMATCH",
        403,
        "permission",
        false,
        "产品身份与 Family 身份不匹配。"
      );
    }
    return actor;
  }

  private liveActor(
    service: AuthenticatedFederationService,
    request: AgentInvocationRequestV1
  ): FederationActorContextV1 {
    const actor = this.repository.getActorContext(
      service,
      request.actorContextRef
    );
    if (!actor) {
      throw domainError(
        "FEDERATION_CONTEXT_INVALID",
        403,
        "permission",
        false,
        "当前 Family 身份已经失效。"
      );
    }
    if (
      service.product !== request.product ||
      actor.product !== service.product
    ) {
      throw domainError(
        "FEDERATION_PRODUCT_MISMATCH",
        403,
        "permission",
        false,
        "产品身份与 Family 身份不匹配。"
      );
    }
    return actor;
  }
}

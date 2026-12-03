import {submitDshPrivateAdmission, cancelDshPrivateAdmission, type DshAdmissionBody, type DshCancelBody, type DshCancelReceipt} from './dshPrivateAdmission.js';
import {validateDshInvocationProof, type DshInvocationProof} from './dshInvocationProof.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DshRuntime, type DshBindingConfiguration } from './dsh-engine/dsh.js';
import type { RuntimeAdapter, RuntimeBindingContext, StartRuntimeRunInput, RuntimeCancelAck } from './dsh-engine/contract.js';

/** Server-owned configuration only. This is not a browser request DTO. */
export interface DshEngineTarget {
  ownerScope: string;
  product: 'family' | 'canvas' | 'me';
  agentRef: string;
  endpoint: string;
  stateDir: string;
  cookieFile: string;
  admissionSocket?: string;
  workspace: string;
  model: { provider: string; model: string };
}
export interface DshEngineExecuteInput {
  target: DshEngineTarget;
  sessionKey: string;
  sessionId: string;
  requestId: string;
  prompt: string;
  timeoutMs: number;
  dshInvocationProof?: DshInvocationProof;
}
const toolPolicy = { allowedToolKeys: [], deniedToolKeys: [], approvalRequiredToolKeys: [] };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Reuses rc.3 native correlation/idle checks. No user-facing token streaming. */
export class DshEngineBridge {
  private readonly live = new Map<string,{input:DshEngineExecuteInput;runtime:RuntimeAdapter;binding:RuntimeBindingContext;ready:boolean}>();
  private liveKey(input:Pick<DshEngineExecuteInput,'target'|'sessionKey'|'sessionId'|'requestId'>):string {
    const t=input.target;
    return digest([t.ownerScope,t.product,t.agentRef,t.endpoint,t.stateDir,t.cookieFile,t.workspace,t.admissionSocket,t.model.provider,t.model.model,input.sessionKey,input.sessionId,input.requestId]);
  }
  private readonly runtimes = new Map<string, RuntimeAdapter>();
  constructor(private readonly factory: (configuration: DshBindingConfiguration) => RuntimeAdapter =
    configuration => new DshRuntime(subject => {
      if (subject !== configuration.authSubject) throw new Error('DSH scope mismatch');
      return configuration;
    }), private readonly submitAdmission: (socket:string,body:DshAdmissionBody,timeoutMs:number)=>Promise<{accepted:true}> = submitDshPrivateAdmission, private readonly submitCancellation:(socket:string,body:DshCancelBody,timeoutMs:number)=>Promise<DshCancelReceipt> = cancelDshPrivateAdmission) {}

  private context(target: DshEngineTarget) {
    const identity = digest([target.ownerScope, target.product, target.agentRef]);
    const configuration: DshBindingConfiguration = {
      authSubject: `family:${identity}`,
      endpoint: target.endpoint,
      cookieFile: target.cookieFile,
      workspace: target.workspace,
      stateDirectory: join(target.stateDir, 'engine'),
      models: [{ providerKey: target.model.provider, modelKey: target.model.model,
        displayName: target.model.model, capabilities: { text: true } }],
      defaultModel: { providerKey: target.model.provider, modelKey: target.model.model },
    };
    // Configuration changes cannot share a live observer; the runner rejects binding drift.
    const key = digest(configuration);
    let runtime = this.runtimes.get(key);
    if (!runtime) { runtime = this.factory(configuration); this.runtimes.set(key, runtime); }
    const binding: RuntimeBindingContext = { canvasAgentBindingId: `dsh:${identity}`,
      isolationKey: configuration.authSubject, endpointRef: configuration.endpoint };
    return { runtime, binding, model: configuration.defaultModel };
  }

  async health(target: DshEngineTarget): Promise<boolean> {
    const {runtime,binding}=this.context(target);
    return (await runtime.health(binding)).status === 'ready';
  }

  async createSession(input: { target: DshEngineTarget; sessionKey: string }): Promise<{ sessionId: string }> {
    const { runtime, binding, model } = this.context(input.target);
    const session = await runtime.createSession({ commandId: `create:${input.sessionKey}`,
      binding, canvasSessionId: input.sessionKey, model, toolPolicy, context: [] });
    return { sessionId: session.externalSessionRef };
  }

  async execute(input: DshEngineExecuteInput): Promise<{ status: 'succeeded' | 'failed' | 'cancelled'; output: string; completedAt: string }> {
    input=structuredClone(input);
    const { runtime, binding, model } = this.context(input.target);
    const key=this.liveKey(input);
    if(this.live.has(key))throw Error('DSH invocation already observed');
    const live={input,runtime,binding,ready:false};this.live.set(key,live);
    try {
    const session = await runtime.loadSession({ commandId: `load:${input.requestId}`, binding,
      canvasSessionId: input.sessionKey, externalSessionRef: input.sessionId });
    if (!session.historyDigest) throw new Error('DSH reconciliation required');
    const runInput: StartRuntimeRunInput = { commandId: input.requestId, idempotencyKey: input.requestId,
      binding, canvasRunId: input.requestId, canvasSessionId: input.sessionKey,
      externalSessionRef: input.sessionId, expectedHistoryDigest: session.historyDigest,
      prompt: { canvasMessageId: `message:${input.requestId}`, role: 'user', content: input.prompt },
      model, toolPolicy, context: [] };
    let run;
    if (input.target.admissionSocket !== undefined || input.dshInvocationProof !== undefined) {
      const privateRuntime = runtime as RuntimeAdapter & Partial<Pick<DshRuntime, 'startRunAuthorized'>>;
      if (!input.target.admissionSocket || !input.dshInvocationProof || typeof privateRuntime.startRunAuthorized !== 'function') throw Error('DSH private admission unavailable');
      const socket = input.target.admissionSocket, proof = Object.freeze({...input.dshInvocationProof});
      run = await privateRuntime.startRunAuthorized(runInput, body => this.submitAdmission(socket, {op:'submit',...body,dshInvocationProof:proof}, Math.min(input.timeoutMs,120000)));
    } else run = await runtime.startRun(runInput);
    live.ready=true;
    const messages: string[] = [];
    for await (const event of runtime.streamRunEvents({ binding, canvasRunId: input.requestId,
      ...(run.externalRunRef === undefined ? {} : { externalRunRef: run.externalRunRef }) })) {
      if (event.type === 'message.completed' && event.role === 'assistant') {
        if (typeof event.content !== 'string') throw new Error('DSH reconciliation required');
        messages.push(event.content);
      }
      if (event.type === 'runtime.warning' && event.code === 'input_required')
        throw new Error('DSH reconciliation required: native input is unsupported');
      if (event.type === 'run.cancelled') return {status:'cancelled',output:'DSH 已取消本次任务。',completedAt:new Date().toISOString()};
      if (event.type === 'run.failed') return { status: 'failed', output: 'DSH 未能完成本次任务。', completedAt: new Date().toISOString() };
      if (event.type === 'run.completed') {
        const output = messages.join('\n\n');
        if (!output.trim() || output.length > 12_000) throw new Error('DSH reconciliation required');
        return { status: 'succeeded', output, completedAt: new Date().toISOString() };
      }
      // No cancellation is synthesized from abort, timeout, WS end, or instance shutdown.
    }
    throw new Error('DSH reconciliation required');
    } finally {if(this.live.get(key)===live)this.live.delete(key);}
  }
  /** Internal only; uses the original live grant, never a caller-supplied replacement proof. */
  async cancel(input:Pick<DshEngineExecuteInput,'target'|'sessionKey'|'sessionId'|'requestId'>):Promise<RuntimeCancelAck>{
    const unknown=():RuntimeCancelAck=>({outcome:'unknown',acknowledgedAt:new Date().toISOString()});
    const live=this.live.get(this.liveKey(input));
    if(!live?.ready)return unknown();
    const runtime=live.runtime as RuntimeAdapter & Partial<Pick<DshRuntime,'cancelRunAuthorized'>>;
    const socket=live.input.target.admissionSocket,proof=live.input.dshInvocationProof;
    if(!socket||!proof||typeof runtime.cancelRunAuthorized!=='function')return unknown();
    try {
      validateDshInvocationProof(proof,proof.invocationRef,proof.requestSha256);
      return await runtime.cancelRunAuthorized({commandId:`cancel:${live.input.requestId}`,binding:live.binding,canvasRunId:live.input.requestId,externalRunRef:live.input.requestId},body=>{
        if(body.sessionId!==live.input.sessionId||body.requestId!==live.input.requestId)throw Error('DSH cancellation scope mismatch');
        const currentProof=validateDshInvocationProof(proof,proof.invocationRef,proof.requestSha256);
        return this.submitCancellation(socket,{op:'cancel',...body,dshInvocationProof:currentProof},Math.min(live.input.timeoutMs,30000));
      });
    } catch {return unknown();}
  }
}

import {decodeDshInvocationProof, type DshInvocationProof} from './dshInvocationProof.js';
import {agentInvocationRequestV1Schema,agentInvocationResultV1Schema} from '@family-ai/contracts/federation';
import type {DshParallelRunner} from './dshParallelRunner.js';
import type {RecoveryScope} from './durableDelivery.js';
export interface DshDispatchResponse {status:number;body?:unknown}
const error=(status:number,code:string):DshDispatchResponse=>({status,body:{error:{code,category:'availability',message:'DSH 调用需要确认执行状态，请勿自动重复提交。',retryable:false}}});
/** Parallel branch only. No Hermes connector or DurableDelivery tool-free proof. Cancellation requires explicit server optin. */
export class DshBrokerDispatcher {
 private readonly runners:ReadonlyMap<string,Pick<DshParallelRunner,'invoke'|'recover'|'pendingInvocationKeys'|'requestExecutionKey'|'requiresInvocationProof'|'cancelLive'>>;
 private readonly cancellationAgents:ReadonlySet<string>;
 private readonly observing=new Set<string>();
 private admission:Promise<void>=Promise.resolve();
 private async reserve(key:string,targetAgentRef:string):Promise<boolean>{
  const prior=this.admission;let unlock!:()=>void;
  this.admission=new Promise<void>(resolve=>{unlock=resolve;});
  await prior;
  try{
   for (;;) {
    const observed = new Set(this.observing);
    const pending = new Set(observed);
    let targetUnknown = false;
    for (const [agentRef, runner] of this.runners)
     for (const id of await runner.pendingInvocationKeys()) {
      pending.add(id);
      if (agentRef === targetAgentRef && !observed.has(id)) targetUnknown = true;
     }
    if (observed.size !== this.observing.size) continue;
    if (targetUnknown || pending.has(key) || pending.size >= this.limit) return false;
    this.observing.add(key); return true;
   }
  }finally{unlock();}
 }
 constructor(runners:ReadonlyMap<string,Pick<DshParallelRunner,'invoke'|'recover'|'pendingInvocationKeys'|'requestExecutionKey'|'requiresInvocationProof'|'cancelLive'>>=new Map(),private readonly limit=2,cancellationAgents:readonly string[]=[]){
  for(const ref of runners.keys())if(!/^agent:dsh-[a-z0-9][a-z0-9._:-]{0,110}$/.test(ref))throw Error('invalid DSH registry agent');
  this.runners=new Map(runners);
  if(cancellationAgents.some(ref=>!this.runners.has(ref)))throw Error('invalid DSH cancellation agent');
  this.cancellationAgents=new Set(cancellationAgents);
 }
 has(agentRef:string):boolean{return this.runners.has(agentRef);}
 async dispatch(path:string,candidate:unknown,requestHash:unknown,proofHeader?:unknown):Promise<DshDispatchResponse|null>{
  if(!candidate||typeof candidate!=='object'||Array.isArray(candidate))return null;
  const r=candidate as Record<string,unknown>;
  const runner=typeof r.agentRef==='string'?this.runners.get(r.agentRef):undefined;
  if(!runner)return null;
  if(path==='/v1/invocations/cancel'&&!this.cancellationAgents.has(String(r.agentRef)))return error(409,'DSH_CONTROL_UNSUPPORTED');
  if(['/v1/sessions/describe','/v1/sessions/checkpoint','/v1/sessions/restore'].includes(path))return error(409,'DSH_CONTROL_UNSUPPORTED');
  if(path==='/v1/invocations/recover'||path==='/v1/invocations/cancel'){
   const {requestSha256,...base}=r;
   const valid=agentInvocationRequestV1Schema.safeParse({...base,prompt:'recovery'});
   const keys=['protocolVersion','actorContextRef','product','agentRef','localSessionRef','invocationRef','correlationRef','requestSha256','timeoutMs',...(r.externalSessionRef===undefined?[]:['externalSessionRef'])];
   if(!valid.success||Object.keys(r).sort().join()!==keys.sort().join()||typeof requestSha256!=='string'||!/^[a-f0-9]{64}$/.test(requestSha256))return error(400,'INVALID_REQUEST');
   if(path==='/v1/invocations/cancel'){
    const scope=r as unknown as RecoveryScope;
    const response=(terminal:unknown):DshDispatchResponse=>{
     const parsed=agentInvocationResultV1Schema.safeParse(terminal);
     if(!parsed.success||!['succeeded','failed','cancelled'].includes(parsed.data.status)||parsed.data.invocationRef!==scope.invocationRef||parsed.data.correlationRef!==scope.correlationRef||(scope.externalSessionRef!==undefined&&parsed.data.externalSessionRef!==scope.externalSessionRef))return error(503,'DSH_EXECUTION_UNKNOWN');
     return {status:200,body:parsed.data};
    };
    try{
     const prior=await runner.recover(scope);if(prior!==null)return response(prior);
     const ack=await runner.cancelLive(scope);
     if(ack.outcome!=='accepted'&&ack.outcome!=='already-terminal')return error(503,'DSH_EXECUTION_UNKNOWN');
     return response(await runner.recover(scope));
    }catch{return error(503,'DSH_EXECUTION_UNKNOWN');}
   }
   try{const terminal=await runner.recover(r as unknown as RecoveryScope);return terminal?{status:200,body:terminal}:{status:204};}catch{return error(503,'DSH_EXECUTION_UNKNOWN');}
  }
  if(path!=='/v1/invocations')return null;
  const parsed=agentInvocationRequestV1Schema.safeParse(r);
  if(!parsed.success||parsed.data.resultPersistence!=='durable-v1'||typeof requestHash!=='string'||!/^[a-f0-9]{64}$/.test(requestHash))return error(400,'INVALID_REQUEST');
  let dshInvocationProof: DshInvocationProof | undefined;
  if (runner.requiresInvocationProof || proofHeader !== undefined) {
   try { dshInvocationProof = decodeDshInvocationProof(proofHeader, parsed.data.invocationRef, requestHash); }
   catch { return error(403, 'DSH_INVOCATION_PROOF_DENIED'); }
  }
  const key=runner.requestExecutionKey(parsed.data);
  try{
    const {prompt:_prompt,resultPersistence:_persistence,...scope}=parsed.data;
    const terminal=await runner.recover({...scope,requestSha256:requestHash} as RecoveryScope);
    if(terminal)return {status:200,body:terminal};
    if(!await this.reserve(key,parsed.data.agentRef))return error(503,'DSH_EXECUTION_UNKNOWN');
  }catch{return error(503,'DSH_EXECUTION_UNKNOWN');}
  const {externalSessionRef,resultPersistence,...base}=parsed.data;
  const invocation={...base,...(externalSessionRef===undefined?{}:{externalSessionRef}),...(resultPersistence===undefined?{}:{resultPersistence})};
  try{return {status:200,body:await runner.invoke(invocation,{requestSha256:requestHash,...(dshInvocationProof===undefined?{}:{dshInvocationProof})})};}
  catch{return error(503,'DSH_EXECUTION_UNKNOWN');}
  finally{this.observing.delete(key);}
 }
}

import {randomBytes,createHash} from 'node:crypto';
export const CALL_CONTEXT=Symbol.for('family.dsh.private-call-context');
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
const inputDigest=m=>createHash('sha256').update(JSON.stringify(stable({role:m.role,content:m.content,source:m.source}))).digest('hex');
const deny=()=>{throw Error('DSH_PRIVATE_ADMISSION_DENIED');};
export function createAdmissionCore({lookupAgent,createUserMessage,clock=Date.now,maxSteps=1,maxTurnMs=120000}){
 if(!Number.isSafeInteger(maxSteps)||maxSteps<1||maxSteps>8||!Number.isSafeInteger(maxTurnMs)||maxTurnMs<1||maxTurnMs>120000)deny();
 const grants=new Map(),seen=new Set(),active=new Map();
 function submit(r){if(!r||Object.keys(r).sort().join()!=='dshInvocationProof,op,prompt,requestId,sessionId'||r.op!=='submit'||typeof r.sessionId!=='string'||!r.sessionId||typeof r.requestId!=='string'||!r.requestId||typeof r.prompt!=='string'||!r.prompt.trim()||r.prompt.length>12000)deny();const p=r.dshInvocationProof;if(!p||Object.keys(p).sort().join()!=='expiresAt,invocationRef,requestSha256,token'||!(/^[A-Za-z0-9_-]{43}$/).test(p.token)||!(/^invocation:[A-Za-z0-9._:-]+$/).test(p.invocationRef)||!(/^[a-f0-9]{64}$/).test(p.requestSha256)||!Number.isFinite(Date.parse(p.expiresAt))||Date.parse(p.expiresAt)<=clock())deny();const key=JSON.stringify([r.sessionId,r.requestId]);if(seen.has(key)||seen.size>=10000)deny();const agent=lookupAgent(r.sessionId);if(!agent)deny();const message=createUserMessage({content:[{type:'text',text:r.prompt}],source:{kind:'user',rpcId:r.requestId}});if(!message?.id)deny();const context=Object.freeze({sessionId:r.sessionId,requestId:r.requestId,proof:Object.freeze({...p}),inputDigest:inputDigest(message),nonce:randomBytes(32).toString('base64url')});seen.add(key);grants.set(message.id,context);try{agent.followup(message);}catch{grants.delete(message.id);throw Error('DSH_PRIVATE_ADMISSION_UNKNOWN');}return {accepted:true};}
 function claim(sessionId,messages){if(!Array.isArray(messages)||messages.length!==1)deny();const id=messages[0]?.id,context=grants.get(id);grants.delete(id);if(!context||context.sessionId!==sessionId||messages[0]?.source?.rpcId!==context.requestId||inputDigest(messages[0])!==context.inputDigest||Date.parse(context.proof.expiresAt)<=clock())deny();return context;}
 function claimStep(sessionId,messages,position){
  try {
   if(!position||!Number.isSafeInteger(position.turn)||position.turn<1||!Number.isSafeInteger(position.step)||position.step<1||!Array.isArray(messages))deny();
   const prior=active.get(sessionId);let entry;
   if(position.step===1){
    if(prior)deny();
    const context=claim(sessionId,messages);
    entry={context,turn:position.turn,step:1,deadline:Math.min(Date.parse(context.proof.expiresAt),clock()+maxTurnMs),agent:lookupAgent(sessionId),cancelled:false};
    if(!entry.agent)deny();
   } else {
    if(!prior||prior.cancelled||prior.turn!==position.turn||position.step!==prior.step+1||messages.length!==0||clock()>=prior.deadline||position.step>maxSteps)deny();
    entry={...prior,step:position.step,context:Object.freeze({...prior.context,nonce:randomBytes(32).toString('base64url')})};
   }
   active.set(sessionId,entry);return entry.context;
  } catch(e){active.delete(sessionId);throw e;}
 }
 function authorizeCall(context){const entry=active.get(context?.sessionId);if(!entry||entry.context!==context||entry.cancelled||clock()>=entry.deadline||lookupAgent(context.sessionId)!==entry.agent)deny();}
 function captureTool(agent){
  const sessionId=agent?.session?.id,entry=active.get(sessionId),context=entry?.context;
  const check=()=>{if(maxSteps<=1||!entry||active.get(sessionId)!==entry||entry.context!==context||entry.agent!==agent||agent?.session?.id!==sessionId||lookupAgent(sessionId)!==agent||entry.cancelled||clock()>=entry.deadline)deny();};
  check();
  return Object.freeze({check,async verify(authority,signal){check();if(typeof authority!=='function'||signal?.aborted)deny();await authority(undefined,{proof:context.proof,signal});check();if(signal?.aborted)deny();}});
 }
 function authorizeTool(sessionId){const entry=active.get(sessionId);if(maxSteps<=1||!entry||entry.cancelled||clock()>=entry.deadline||lookupAgent(sessionId)!==entry.agent)deny();}
 function endTurn(sessionId,turn){const entry=active.get(sessionId);if(entry?.turn===turn)active.delete(sessionId);}
 function cancel(r){
  if(!r||Object.keys(r).sort().join()!=='dshInvocationProof,op,requestId,sessionId'||r.op!=='cancel')deny();
  const entry=active.get(r.sessionId);
  if(!entry||entry.cancelled||entry.context.requestId!==r.requestId||clock()>=entry.deadline||JSON.stringify(stable(r.dshInvocationProof))!==JSON.stringify(stable(entry.context.proof))||lookupAgent(r.sessionId)!==entry.agent)deny();
  // No await between identity check and native cancellation. This runs in the Agent's process.
  entry.cancelled=true;
  try{entry.agent.cancel({kind:'user'},{keepInbox:true});}catch{throw Error('DSH_PRIVATE_CANCEL_UNKNOWN');}
  return {accepted:true,requestId:r.requestId,turn:entry.turn};
 }
 return Object.freeze({submit,claim,claimStep,endTurn,cancel,authorizeTool,authorizeCall,captureTool,clear:()=>{grants.clear();active.clear();}});
}

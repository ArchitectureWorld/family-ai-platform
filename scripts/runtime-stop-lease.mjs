// B1: supplied observations only; deliberately not wired into backup/restore.
import {pathToFileURL} from 'node:url';
const HASH=/^[0-9a-f]{64}$/;
const IMAGE=/^sha256:[0-9a-f]{64}$/;
const ID=/^[a-z0-9][a-z0-9._-]{2,63}$/;
const NAME=/^[a-z0-9][a-z0-9_-]{1,63}$/;
const ALIAS=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const phases={
 'formal-production':['prepare-backup','cutover-final-backup','candidate-exchange','candidate-rollback','restore-previous','activate-validation-stop','activate-acceptance-stop','attachment-integrity-repair'],
 'fixture-rehearsal':['fixture-source-snapshot','fixture-work-copy-stop','candidate-exchange','candidate-rollback','restore-previous']
};
function need(ok,code='INPUT_INVALID'){if(!ok)throw new Error(code);}
function object(v,keys){need(v!==null&&typeof v==='object'&&!Array.isArray(v));need(Object.keys(v).sort().join('\0')===[...keys].sort().join('\0'));return v;}
function text(v,re){need(typeof v==='string'&&re.test(v));return v;}
function number(v,min=0,max=Number.MAX_SAFE_INTEGER){need(Number.isSafeInteger(v)&&v>=min&&v<=max);return v;}
function bool(v){need(typeof v==='boolean');return v;}
function list(v,max,empty=false){need(Array.isArray(v)&&v.length<=max&&(empty||v.length>0));return v;}
function unique(v){need(new Set(v).size===v.length);return v;}
function time(v,identity=false){
 need(typeof v==='string');
 const m=v.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z$/);
 need(m&&(!m[2]||(identity?m[2].length<=9:m[2].length===3)));
 const canonical=m[1]+'.'+(m[2]??'').padEnd(3,'0').slice(0,3)+'Z';
 const ms=Date.parse(canonical);need(Number.isFinite(ms)&&new Date(ms).toISOString()===canonical);return ms;
}
function state(v,kind='docker-compose'){
 if(kind!=='docker-compose'){object(v,['activeState']);text(v.activeState,/^(active|inactive|failed|activating|deactivating|reloading|maintenance)$/);return{activeState:v.activeState};}
 object(v,['running','restarting','paused','dead','pid']);return{running:bool(v.running),restarting:bool(v.restarting),paused:bool(v.paused),dead:bool(v.dead),pid:number(v.pid)};
}
function isStopped(s){return 'activeState' in s?['inactive','failed'].includes(s.activeState):!s.running&&!s.restarting&&!s.paused&&!s.dead&&s.pid===0;}
function controller(v,version){
 need(v!==null&&typeof v==='object');
 if(v.kind!=='docker-compose'){
  need(version===1&&['systemd-user','systemd-system'].includes(v.kind));
  object(v,['kind','unit','fragmentPath','activeState']);text(v.unit,/^[A-Za-z0-9@_.-]{1,128}\.service$/);
  need(v.fragmentPath===null||(typeof v.fragmentPath==='string'&&v.fragmentPath.length<=4096&&v.fragmentPath.startsWith('/')&&!/[\0\r\n]/.test(v.fragmentPath)&&!v.fragmentPath.split('/').includes('..')));
  state({activeState:v.activeState},v.kind);return{kind:v.kind,unit:v.unit,fragmentPath:v.fragmentPath,activeState:v.activeState};
 }
 const fields=['kind','projectName','service','containerId','imageId','createdAt','configSha256'];
 if(version===2)fields.push('mountsSha256','networks','publishedPorts');object(v,fields);
 time(v.createdAt,true);
 const r={kind:v.kind,projectName:text(v.projectName,ID),service:text(v.service,NAME),containerId:text(v.containerId,HASH),imageId:text(v.imageId,IMAGE),createdAt:v.createdAt,configSha256:text(v.configSha256,HASH)};
 if(version===2){
  r.mountsSha256=text(v.mountsSha256,HASH);
  r.networks=list(v.networks,16).map(n=>{object(n,['networkId','aliases']);return{networkId:text(n.networkId,HASH),aliases:unique(list(n.aliases,32).map(a=>text(a,ALIAS))).sort()};}).sort((a,b)=>a.networkId.localeCompare(b.networkId));unique(r.networks.map(n=>n.networkId));
  list(v.publishedPorts,0,true);r.publishedPorts=[];
 }
 return r;
}
function root(v){object(v,['device','inode','uid']);return{device:number(v.device),inode:number(v.inode,1),uid:number(v.uid)};}
function topology(v){
 object(v,['kind','networkId','proxyContainerId','proxyImageId','proxyConfigSha256','proxyNetworkIds','targetService','targetAlias','targetPort']);need(v.kind==='docker-internal-network');
 return{kind:v.kind,networkId:text(v.networkId,HASH),proxyContainerId:text(v.proxyContainerId,HASH),proxyImageId:text(v.proxyImageId,IMAGE),proxyConfigSha256:text(v.proxyConfigSha256,HASH),proxyNetworkIds:unique(list(v.proxyNetworkIds,16).map(n=>text(n,HASH))).sort(),targetService:text(v.targetService,NAME),targetAlias:text(v.targetAlias,ALIAS),targetPort:number(v.targetPort,1,65535)};
}
function parseEvidence(v){
 need(v!==null&&typeof v==='object');need([1,2].includes(v.formatVersion));const version=v.formatVersion;
 const fields=['manifestKind','formatVersion','scope','phase','releaseId','expectedPreflightSha256','capturedAt','expiresAt','controller'];
 fields.push(...(version===1?['expectedBind','listenerAbsent']:['daemonIdentitySha256','runtimeRoot','topology','controllerState']));object(v,fields);
 need(v.manifestKind==='runtime-stop-evidence-v'+version);need(Object.hasOwn(phases,v.scope)&&phases[v.scope].includes(v.phase));text(v.releaseId,ID);text(v.expectedPreflightSha256,HASH);
 const captured=time(v.capturedAt),expires=time(v.expiresAt);need(expires>captured&&expires-captured<=(version===1?300005:300000));
 const r={manifestKind:v.manifestKind,formatVersion:version,scope:v.scope,phase:v.phase,releaseId:v.releaseId,expectedPreflightSha256:v.expectedPreflightSha256,capturedAt:v.capturedAt,expiresAt:v.expiresAt,controller:controller(v.controller,version)};
 if(r.controller.kind==='docker-compose')need(time(r.controller.createdAt,true)<=captured);
 if(version===1){
  need(v.listenerAbsent===true);r.listenerAbsent=true;
  if(v.scope==='fixture-rehearsal')need(v.expectedBind==='none');
  else{const m=typeof v.expectedBind==='string'&&v.expectedBind.match(/^127\.0\.0\.1:([1-9][0-9]{0,4})$/);need(m);number(Number(m[1]),1,65535);}
  r.expectedBind=v.expectedBind;
 }else{
  r.daemonIdentitySha256=text(v.daemonIdentitySha256,HASH);r.runtimeRoot=root(v.runtimeRoot);r.topology=topology(v.topology);r.controllerState=state(v.controllerState);need(isStopped(r.controllerState),'CONTROLLER_NOT_STOPPED');
 }
 return r;
}
export function parseStopEvidence(value){try{return parseEvidence(value);}catch(error){throw new Error(error?.message==='CONTROLLER_NOT_STOPPED'?'CONTROLLER_NOT_STOPPED':'INPUT_INVALID');}}
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function report(blockers){return{kind:'runtime-stopped-observation-report',version:1,status:blockers.length?'blocked':'consistent',evidenceScope:'supplied-offline-observation-only',liveVerified:false,continuousWriterExclusion:false,deploymentAuthorized:false,releaseGates:{R1:false,R2:false,R3:false},blockers};}
export function evaluateStopObservation(input,nowMs=Date.now()){
 try{
  need(Number.isSafeInteger(nowMs));object(input,['version','evidence','expected','observed']);need(input.version===1);
  const e=parseStopEvidence(input.evidence),v=e.formatVersion,x=input.expected,o=input.observed;
  object(x,['scope','phase','releaseId','preflightSha256','expectedBind','controller','topology','runtimeRoot','daemonIdentitySha256']);
  need(Object.hasOwn(phases,x.scope)&&Object.values(phases).flat().includes(x.phase));text(x.releaseId,ID);text(x.preflightSha256,HASH);
  const expectedController=controller(x.controller,v);
  object(o,['capturedAt','expectedBind','controllers','topology','runtimeRoot','daemonIdentitySha256','listenerAbsent','aliasOwners']);
  const observedAt=time(o.capturedAt);
  const targets=list(o.controllers,32,true).map(t=>{object(t,['identity','state']);const identity=controller(t.identity,v);return{identity,state:state(t.state,identity.kind)};});
  const blockers=[];
  const captured=time(e.capturedAt),expires=time(e.expiresAt);
  if(nowMs>=expires||nowMs-captured>=300000)blockers.push('EVIDENCE_EXPIRED');
  if(captured-nowMs>5000)blockers.push('EVIDENCE_FUTURE');
  if(Math.abs(observedAt-nowMs)>5000||observedAt<captured)blockers.push('OBSERVATION_TIME_INVALID');
  if(x.scope!==e.scope||x.phase!==e.phase||x.releaseId!==e.releaseId||x.preflightSha256!==e.expectedPreflightSha256)blockers.push('AUTHORITY_MISMATCH');
  if(!equal(expectedController,e.controller))blockers.push('CONTROLLER_DRIFT');
  if(targets.length!==1)blockers.push('TARGET_NOT_UNIQUE');
  else if(!equal(targets[0].identity,e.controller))blockers.push('CONTROLLER_DRIFT');
  if(targets.some(t=>!isStopped(t.state))||(e.controller.kind!=='docker-compose'&&!isStopped({activeState:e.controller.activeState})))blockers.push('CONTROLLER_NOT_STOPPED');
  if(v===1){
   bool(o.listenerAbsent);
   for(const b of [x.expectedBind,o.expectedBind])need(typeof b==='string'&&b.length<=32);
   if(x.expectedBind!==e.expectedBind||o.expectedBind!==e.expectedBind)blockers.push('BIND_DRIFT');
   for(const row of [x,o])need(row.topology===null&&row.runtimeRoot===null&&row.daemonIdentitySha256===null);
   list(o.aliasOwners,0,true);if(!o.listenerAbsent)blockers.push('LISTENER_PRESENT');
  }else{
   need(x.expectedBind===null&&o.expectedBind===null&&o.listenerAbsent===null);
   const et=topology(x.topology),ot=topology(o.topology),er=root(x.runtimeRoot),or=root(o.runtimeRoot);
   text(x.daemonIdentitySha256,HASH);text(o.daemonIdentitySha256,HASH);
   if(x.daemonIdentitySha256!==e.daemonIdentitySha256||o.daemonIdentitySha256!==e.daemonIdentitySha256)blockers.push('DAEMON_DRIFT');
   if(!equal(er,e.runtimeRoot)||!equal(or,e.runtimeRoot))blockers.push('RUNTIME_ROOT_DRIFT');
   if(!equal(et,e.topology)||!equal(ot,e.topology))blockers.push('TOPOLOGY_DRIFT');
   const n=e.controller.networks.find(n=>n.networkId===e.topology.networkId),t=e.topology;
   if(!n?.aliases.includes(t.targetAlias)||!t.proxyNetworkIds.includes(t.networkId)||t.targetService!==e.controller.service||t.proxyContainerId===e.controller.containerId)blockers.push('TOPOLOGY_BINDING_INVALID');
   const owners=list(o.aliasOwners,32,true).map(a=>{object(a,['networkId','alias','containerIds']);return{networkId:text(a.networkId,HASH),alias:text(a.alias,ALIAS),containerIds:unique(list(a.containerIds,32,true).map(id=>text(id,HASH))).sort()};});
   if(owners.length!==1||owners[0].networkId!==t.networkId||owners[0].alias!==t.targetAlias||!equal(owners[0].containerIds,[e.controller.containerId]))blockers.push('ALIAS_OWNERSHIP_INVALID');
  }
  return report([...new Set(blockers)]);
 }catch(error){return report([error?.message==='CONTROLLER_NOT_STOPPED'?'CONTROLLER_NOT_STOPPED':'INPUT_INVALID']);}
}
async function main(){
 let result;
 if(process.argv.length!==2)result=report(['CLI_ARGUMENTS_INVALID']);
 else try{
  const chunks=[];let total=0;
  for await(const chunk of process.stdin){total+=chunk.length;if(total>1024*1024){result=report(['INPUT_TOO_LARGE']);break;}chunks.push(chunk);}
  if(!result)result=evaluateStopObservation(JSON.parse(Buffer.concat(chunks).toString('utf8')));
 }catch{result=report(['INPUT_INVALID']);}
 process.stdout.write(JSON.stringify(result)+'\n');process.exitCode=result.status==='consistent'?0:2;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();

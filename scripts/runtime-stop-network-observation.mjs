// Fixed read-only Docker metadata collection. NOT a release authorization or route proof.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstatSync,realpathSync} from 'node:fs';
import {isAbsolute,normalize} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseStopEvidence} from './runtime-stop-lease.mjs';
export const DIGEST_CONTRACT='family-docker-safe-metadata-v1';
const HASH=/^[0-9a-f]{64}$/, NAME=/^[a-z0-9][a-z0-9_.-]{1,63}$/;
const LIMIT=65536;
const fail=code=>{throw new Error(code);};
function need(ok,code='OBSERVATION_INVALID'){if(!ok)fail(code);}
function exact(v,keys){need(v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join('|')===[...keys].sort().join('|'));}
function canonical(v){if(Array.isArray(v))return v.map(canonical);if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])]));return v;}
const equal=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
export function metadataDigest(kind,value){return createHash('sha256').update(JSON.stringify({contract:DIGEST_CONTRACT,kind,value})).digest('hex');}
const NETWORKS='[{{$first := true}}{{range .NetworkSettings.Networks}}{{if not $first}},{{end}}{{$first = false}}{"networkId":{{json .NetworkID}},"aliases":{{json .Aliases}}}{{end}}]';
const MOUNTS='[{{$first := true}}{{range .Mounts}}{{if not $first}},{{end}}{{$first = false}}{"type":{{json .Type}},"source":{{json .Source}},"destination":{{json .Destination}},"rw":{{json .RW}},"propagation":{{json .Propagation}},"name":{{if .Name}}{{json .Name}}{{else}}""{{end}}}{{end}}]';
const CONTAINER='{"id":{{json .Id}},"image":{{json .Image}},"createdAt":{{json .Created}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"configHash":{{json (index .Config.Labels "com.docker.compose.config-hash")}},"state":{"running":{{json .State.Running}},"restarting":{{json .State.Restarting}},"paused":{{json .State.Paused}},"dead":{{json .State.Dead}},"pid":{{json .State.Pid}}},"networks":'+NETWORKS+',"publishedPorts":{{json .HostConfig.PortBindings}},"mounts":'+MOUNTS+'}';
const NETWORK='{"id":{{json .Id}},"members":[{{$first := true}}{{range $id, $value := .Containers}}{{if not $first}},{{end}}{{$first = false}}{{json $id}}{{end}}]}';
export function dockerReadOnly(kind,value,execute=execFileSync){
 let args;
 if(kind==='daemon'&&value===undefined)args=['info','--format','{{json .ID}}'];
 else if(kind==='targets'&&value&&Object.keys(value).sort().join('|')==='project|service'&&NAME.test(value.project)&&NAME.test(value.service))args=['ps','--all','--quiet','--no-trunc','--filter',`label=com.docker.compose.project=${value.project}`,'--filter',`label=com.docker.compose.service=${value.service}`];
 else if(kind==='container'&&typeof value==='string'&&HASH.test(value))args=['container','inspect','--format',CONTAINER,value];
 else if(kind==='network'&&typeof value==='string'&&HASH.test(value))args=['network','inspect','--format',NETWORK,value];
 else fail('COMMAND_INVALID');
 try{
  // No inherited Docker context/host/config/auth environment, no shell or remote endpoint.
  const raw=execute('/usr/bin/docker',['--host','unix:///var/run/docker.sock','--config','/nonexistent-family-readonly-config',...args],{encoding:'utf8',timeout:1500,maxBuffer:LIMIT,killSignal:'SIGKILL',shell:false,stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C'}});
  need(typeof raw==='string'&&Buffer.byteLength(raw)<=LIMIT);
  return kind==='targets'?raw.trim().split('\n').filter(Boolean):JSON.parse(raw);
 }catch{fail('OBSERVATION_FAILED');}
}
function statRoot(path){
 need(typeof path==='string'&&isAbsolute(path)&&normalize(path)===path&&path!=='/'&&!path.includes('\0'),'INPUT_INVALID');
 const s=lstatSync(path);
 need(s.isDirectory()&&!s.isSymbolicLink()&&realpathSync(path)===path&&(s.mode&0o777)===0o700&&s.uid===1000&&s.gid===1000,'ROOT_INVALID');
 return {device:s.dev,inode:s.ino,uid:s.uid};
}
function boundedString(v,max=4096){need(typeof v==='string'&&v.length<=max&&!/[\0\r\n]/.test(v));return v;}
function container(v,id){
 exact(v,['id','image','createdAt','project','service','configHash','state','networks','publishedPorts','mounts']);
 need(v.id===id&&HASH.test(id)&&/^sha256:[0-9a-f]{64}$/.test(v.image));
 boundedString(v.createdAt,64);need(Number.isFinite(Date.parse(v.createdAt)));
 // Non-Compose peers may lack these labels; target/proxy binding checks below require them.
 for(const key of ['project','service','configHash']){if(v[key]===null)v[key]='';boundedString(v[key],128);}
 exact(v.state,['running','restarting','paused','dead','pid']);
 for(const key of ['running','restarting','paused','dead'])need(typeof v.state[key]==='boolean');
 need(Number.isSafeInteger(v.state.pid)&&v.state.pid>=0);
 need(Array.isArray(v.networks)&&v.networks.length<=16);
 for(const n of v.networks){exact(n,['networkId','aliases']);need(HASH.test(n.networkId));if(n.aliases===null)n.aliases=[];need(Array.isArray(n.aliases)&&n.aliases.length<=32);n.aliases=n.aliases.map(a=>{need(typeof a==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(a));return a;}).sort();need(new Set(n.aliases).size===n.aliases.length);}
 v.networks.sort((a,b)=>a.networkId.localeCompare(b.networkId));need(new Set(v.networks.map(n=>n.networkId)).size===v.networks.length);
 need(Array.isArray(v.mounts)&&v.mounts.length<=32);
 v.mounts=v.mounts.map(m=>{exact(m,['type','source','destination','rw','propagation','name']);need(['bind','volume','tmpfs','npipe','cluster','image'].includes(m.type)&&typeof m.rw==='boolean');for(const k of ['source','destination','propagation','name'])boundedString(m[k]);return {type:m.type,source:m.source,destination:m.destination,rw:m.rw,propagation:m.propagation,name:m.name};}).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
 need(v.publishedPorts===null||(typeof v.publishedPorts==='object'&&!Array.isArray(v.publishedPorts)));
 if(v.publishedPorts!==null){need(Object.keys(v.publishedPorts).length<=32);for(const [port,binds] of Object.entries(v.publishedPorts)){need(/^\d{1,5}\/(tcp|udp|sctp)$/.test(port)&&Array.isArray(binds)&&binds.length<=8);for(const b of binds){exact(b,['HostIp','HostPort']);need(typeof b.HostIp==='string'&&/^[0-9a-fA-F.:]*$/.test(b.HostIp)&&/^\d{1,5}$/.test(b.HostPort));}}v.publishedPorts=canonical(v.publishedPorts);}
 return v;
}
function configDigest(c){return metadataDigest('compose-label-metadata-v1',{image:c.image,project:c.project,service:c.service,configHash:c.configHash,publishedPorts:c.publishedPorts});}
function result(blockers,metadata=null,source='not-collected'){
 return {kind:'runtime-stop-network-collection-v1',digestContract:DIGEST_CONTRACT,releaseReady:false,observation:null,metadata,report:{status:'blocked',evidenceScope:source,liveVerified:false,continuousWriterExclusion:false,deploymentAuthorized:false,releaseGates:{R1:false,R2:false,R3:false},blockers},coverage:{dockerMetadata:metadata!==null,fullConfiguration:false,proxyRoute:false}};
}
export function collectNetworkObservation(input,options={}){
 let e,x,now;
 try{
  exact(input,['evidence','expected','runtimeRootPath','digestContract']);need(input.digestContract===DIGEST_CONTRACT);
  need(typeof input.runtimeRootPath==='string'&&isAbsolute(input.runtimeRootPath)&&normalize(input.runtimeRootPath)===input.runtimeRootPath&&input.runtimeRootPath!=='/'&&!input.runtimeRootPath.includes('\0'));
  e=parseStopEvidence(input.evidence);need(e.formatVersion===2);
  need(e.topology.targetService===e.controller.service&&e.topology.proxyContainerId!==e.controller.containerId&&e.topology.proxyNetworkIds.includes(e.topology.networkId)&&e.controller.networks.some(n=>n.networkId===e.topology.networkId&&n.aliases.includes(e.topology.targetAlias)));
  now=(options.now??Date.now)();need(Number.isSafeInteger(now));
  if(now>=Date.parse(e.expiresAt)||now-Date.parse(e.capturedAt)>=300000)return result(['EVIDENCE_EXPIRED']);
  if(Date.parse(e.capturedAt)-now>5000)return result(['EVIDENCE_FUTURE']);
  x=input.expected;exact(x,['scope','phase','releaseId','preflightSha256','expectedBind','controller','topology','runtimeRoot','daemonIdentitySha256']);
  if(!equal(x,{scope:e.scope,phase:e.phase,releaseId:e.releaseId,preflightSha256:e.expectedPreflightSha256,expectedBind:null,controller:e.controller,topology:e.topology,runtimeRoot:e.runtimeRoot,daemonIdentitySha256:e.daemonIdentitySha256}))return result(['AUTHORITY_MISMATCH']);
 }catch{return result(['INPUT_INVALID']);}
 const run=options.run??dockerReadOnly,readRoot=options.statRoot??statRoot,deadline=Date.now()+15000;
 let count=0;
 const query=(kind,value)=>{need(++count<=160&&Date.now()<deadline,'OBSERVATION_LIMIT');const valueOut=run(kind,value);need(Buffer.byteLength(JSON.stringify(valueOut)??'')<=LIMIT,'OBSERVATION_LIMIT');return valueOut;};
 function round(){
  const daemon=query('daemon');need(typeof daemon==='string'&&/^[A-Za-z0-9:._-]{1,128}$/.test(daemon));
  const targets=query('targets',{project:e.controller.projectName,service:e.controller.service});need(Array.isArray(targets)&&targets.length===1&&targets[0]===e.controller.containerId,'TARGET_NOT_UNIQUE');
  const entries=new Map();
  const get=id=>{if(!entries.has(id))entries.set(id,container(query('container',id),id));return entries.get(id);};
  const target=get(e.controller.containerId),proxy=get(e.topology.proxyContainerId);
  const networkIds=[...new Set([...target.networks,...proxy.networks].map(n=>n.networkId))].sort();need(networkIds.length<=16&&networkIds.includes(e.topology.networkId),'NETWORK_MEMBERSHIP_INVALID');
  const networks=[];
  for(const id of networkIds){
   const n=query('network',id);exact(n,['id','members']);need(n.id===id&&Array.isArray(n.members)&&n.members.length<=32&&n.members.every(m=>typeof m==='string'&&HASH.test(m))&&new Set(n.members).size===n.members.length,'NETWORK_MEMBERSHIP_INVALID');
   n.members.sort();networks.push(n);
   for(const member of n.members){const c=get(member);need(c.networks.some(v=>v.networkId===id),'NETWORK_MEMBERSHIP_INVALID');}
   // Docker preserves configured Networks for stopped containers after removing
   // their active endpoints. Only a running participant must be in Containers.
   for(const c of [target,proxy])if(c.state.running&&c.networks.some(v=>v.networkId===id))need(n.members.includes(c.id),'NETWORK_MEMBERSHIP_INVALID');
  }
  const root=readRoot(input.runtimeRootPath);exact(root,['device','inode','uid']);for(const value of Object.values(root))need(Number.isSafeInteger(value)&&value>=0,'ROOT_INVALID');
  return {daemon,targets,containers:[...entries.values()].sort((a,b)=>a.id.localeCompare(b.id)),networks,root};
 }
 try{
  const first=round(),last=round();need(Date.now()<deadline,'OBSERVATION_LIMIT');
  const completedAt=(options.now??Date.now)();need(Number.isSafeInteger(completedAt),'OBSERVATION_INVALID');
  if(completedAt>=Date.parse(e.expiresAt)||completedAt-Date.parse(e.capturedAt)>=300000)return result(['EVIDENCE_EXPIRED']);
  if(!equal(first,last))return result(['OBSERVATION_CHANGED']);
  const target=last.containers.find(c=>c.id===e.controller.containerId),proxy=last.containers.find(c=>c.id===e.topology.proxyContainerId),blockers=[];
  const daemonHash=metadataDigest('daemon-id-v1',last.daemon),mountHash=metadataDigest('mount-projection-v1',target.mounts);
  if(daemonHash!==e.daemonIdentitySha256)blockers.push('DAEMON_DRIFT');
  if(!equal(last.root,e.runtimeRoot))blockers.push('RUNTIME_ROOT_DRIFT');
  if(target.state.running||target.state.restarting||target.state.paused||target.state.dead||target.state.pid!==0)blockers.push('CONTROLLER_NOT_STOPPED');
  if(target.image!==e.controller.imageId||target.createdAt!==e.controller.createdAt||target.project!==e.controller.projectName||target.service!==e.controller.service||!HASH.test(target.configHash)||configDigest(target)!==e.controller.configSha256||!equal(target.networks,e.controller.networks)||Object.keys(target.publishedPorts??{}).length)blockers.push('CONTROLLER_DRIFT');
  if(mountHash!==e.controller.mountsSha256||target.mounts.filter(m=>m.type==='bind'&&m.source===input.runtimeRootPath&&m.rw).length!==1)blockers.push('MOUNT_DRIFT');
  if(proxy.image!==e.topology.proxyImageId||!HASH.test(proxy.configHash)||configDigest(proxy)!==e.topology.proxyConfigSha256||!equal(proxy.networks.map(n=>n.networkId),[...e.topology.proxyNetworkIds].sort()))blockers.push('PROXY_DRIFT');
  const owners=last.containers.filter(c=>c.networks.some(n=>n.networkId===e.topology.networkId&&n.aliases.includes(e.topology.targetAlias))).map(c=>c.id);
  if(!equal(owners,[target.id]))blockers.push('ALIAS_OWNERSHIP_INVALID');
  // Deliberately no targetPort/route projected from expected: these were never observed.
  blockers.push('FULL_CONFIGURATION_UNVERIFIED','PROXY_ROUTE_UNVERIFIED');
  return result(blockers,{capturedAt:new Date(completedAt).toISOString(),targetContainerId:target.id,proxyContainerId:proxy.id,daemonIdentitySha256:daemonHash,controllerConfigMetadataSha256:configDigest(target),proxyConfigMetadataSha256:configDigest(proxy),mountsSha256:mountHash,runtimeRoot:last.root,networkIds:last.networks.map(n=>n.id),memberCount:last.containers.length},options.run?'injected-command-results':'local-docker-readonly-metadata');
 }catch(error){const allowed=new Set(['TARGET_NOT_UNIQUE','NETWORK_MEMBERSHIP_INVALID','OBSERVATION_LIMIT','OBSERVATION_INVALID','ROOT_INVALID']);return result([allowed.has(error?.message)?error.message:'OBSERVATION_FAILED']);}
}
async function main(){
 let output;
 if(process.argv.length!==2)output=result(['CLI_ARGUMENTS_INVALID']);
 else try{let size=0;const chunks=[];for await(const chunk of process.stdin){size+=chunk.length;if(size>LIMIT)fail('INPUT_TOO_LARGE');chunks.push(chunk);}output=collectNetworkObservation(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{output=result(['INPUT_INVALID']);}
 process.stdout.write(JSON.stringify(output)+'\n');process.exitCode=2;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();

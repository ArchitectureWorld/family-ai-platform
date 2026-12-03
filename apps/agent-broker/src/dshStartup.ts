import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {createDshRunnerRegistry} from './dshRunnerRegistry.js';
import {DshEngineBridge} from './dshEngineBridge.js';
import type {DshParallelTarget} from './dshParallelRunner.js';

const keys=['ownerScope','product','agentRef','endpoint','stateDir','workspace','cookieFile','model'].sort().join();
function target(raw:unknown):DshParallelTarget{
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error();
 const r=raw as Record<string,unknown>;
 if(Object.keys(r).filter(k=>k!=='admissionSocket').sort().join()!==keys||!r.model||typeof r.model!=='object'||Array.isArray(r.model))throw Error();
 if(r.admissionSocket!==undefined&&typeof r.admissionSocket!=='string')throw Error();
 const m=r.model as Record<string,unknown>;
 if(Object.keys(m).sort().join()!=='model,provider'||typeof m.provider!=='string'||typeof m.model!=='string')throw Error();
 for(const key of ['ownerScope','product','agentRef','endpoint','stateDir','workspace','cookieFile'])if(typeof r[key]!=='string')throw Error();
 return {...(r.admissionSocket===undefined?{}:{admissionSocket:r.admissionSocket}),ownerScope:r.ownerScope as string,product:r.product as DshParallelTarget['product'],agentRef:r.agentRef as string,endpoint:r.endpoint as string,stateDir:r.stateDir as string,workspace:r.workspace as string,cookieFile:r.cookieFile as string,model:{provider:m.provider,model:m.model}};
}
/** Explicit owner-private file, never a browser DTO; does not create Family grants. */
export async function loadDshStartup(path?:string,probe:(target:DshParallelTarget)=>Promise<boolean>=async target=>new DshEngineBridge().health(target)){
 let targets:DshParallelTarget[]=[];
 try{
  if(path!==undefined){
   if(!isAbsolute(path))throw Error();
   const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
   try{
    const stat=await file.stat();
    if(!stat.isFile()||stat.nlink!==1||(stat.mode&0o077)!==0||stat.size>65536||stat.uid!==(process.getuid?.()??stat.uid))throw Error();
    const raw=JSON.parse(await file.readFile('utf8')) as Record<string,unknown>;
    if(Object.keys(raw).join()!=='targets'||!Array.isArray(raw.targets)||raw.targets.length>100)throw Error();
    targets=raw.targets.map(target);
   }finally{await file.close();}
  }
  const dshRunners=createDshRunnerRegistry(targets);
  const byAgent=new Map(targets.map(t=>[t.agentRef,t]));
  return {dshRunners,dshRuntimeProbe:async(agentRef:string)=>{const target=byAgent.get(agentRef);if(!target)return false;try{return await probe(target);}catch{return false;}}};
 }catch{throw new Error('DSH_CONFIGURATION_INVALID');}
}

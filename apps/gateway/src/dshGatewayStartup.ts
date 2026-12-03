import {constants,openSync,closeSync,fstatSync,readSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {validateDshFederationDirectory,type DshFederationDirectoryEntry} from './dshFederationDirectory.js';
export interface DshGatewayDirectoryEntry extends DshFederationDirectoryEntry {displayName:string}
const keys=['agentRef','providerProfileRef','familyRef','personRef','displayName','serviceRef'].sort().join();
/** Server-owned identity configuration only. No tokens, runtime endpoints or entitlement grants. */
export function validateDshGatewayDirectory(raw:unknown):readonly DshGatewayDirectoryEntry[]{
 if(!Array.isArray(raw)||raw.length>100)throw Error('DSH_GATEWAY_CONFIGURATION_INVALID');
 const entries=raw.map(value=>{
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join()!==keys)throw Error('DSH_GATEWAY_CONFIGURATION_INVALID');
  const e=value as Record<string,unknown>;
  if(!Object.values(e).every(v=>typeof v==='string')||typeof e.displayName!=='string'||!e.displayName.trim()||e.displayName!==e.displayName.trim()||e.displayName.length>80||/[\u0000-\u001f\u007f-\u009f]/u.test(e.displayName)||/[\uD800-\uDFFF]/u.test(e.displayName))throw Error('DSH_GATEWAY_CONFIGURATION_INVALID');
  return {...e} as unknown as DshGatewayDirectoryEntry;
 });
 try{validateDshFederationDirectory(entries);}catch{throw Error('DSH_GATEWAY_CONFIGURATION_INVALID');}
 return Object.freeze(entries.map(e=>Object.freeze(e)));
}
export function loadDshGatewayDirectory(path?:string):readonly DshGatewayDirectoryEntry[]{
 if(path===undefined)return [];
 let fd:number|undefined;
 try{
  if(!isAbsolute(path))throw Error();
  fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const stat=fstatSync(fd);
  if(!stat.isFile()||stat.nlink!==1||(stat.mode&0o077)!==0||stat.size>65536||stat.uid!==(process.getuid?.()??stat.uid))throw Error();
  const buffer=Buffer.alloc(65537);let length=0;
  while(length<buffer.length){const count=readSync(fd,buffer,length,buffer.length-length,null);if(count===0)break;length+=count;}
  if(length>65536||length!==stat.size)throw Error();
  const raw=JSON.parse(buffer.subarray(0,length).toString('utf8')) as Record<string,unknown>;
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).join()!=='agents')throw Error();
  return validateDshGatewayDirectory(raw.agents);
 }catch{throw Error('DSH_GATEWAY_CONFIGURATION_INVALID');}finally{if(fd!==undefined)closeSync(fd);}
}

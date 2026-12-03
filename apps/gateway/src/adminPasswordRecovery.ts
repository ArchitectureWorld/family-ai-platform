import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';import {lstat,open,realpath,rename,rm} from 'node:fs/promises';import {dirname,isAbsolute,resolve} from 'node:path';
import {GatewayDomainError} from './gatewayDomainError.js';
import {isPrivateAdminOrigin} from './adminPasswordResetBoundary.js';
export type RecoveryOwner={origin:string;familyRef:string;personRef:string;deviceRef:string;entryBindingRef:string;entrySessionRef:string};
export type OwnerVerification={method:'authenticated-owner-session'|'verified-private-contact';reference:string;personRef:string};
type Audit={event:'issued'|'failed'|'locked'|'expired'|'claimed'|'completed'|'refused'|'error';at:string};
type RecordBase={version:1;recoveryRef:string;owner:RecoveryOwner;verification:OwnerVerification;createdAt:string;expiresAt:string;tokenHash:string;failedAttempts:number;status:'ready'|'consumed'|'locked'|'expired';audit:Audit[]};
type RecordState=RecordBase&({purpose:'admin-password-first-setup'}|{purpose:'admin-password-reset';credentialFingerprint:string});
const fingerprintPattern=/^[a-f0-9]{64}$/;
const constantFingerprint=(expected:string,actual:string|undefined)=>typeof actual==='string'&&fingerprintPattern.test(actual)&&timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(actual,'hex'));
const ownerKeys=['origin','familyRef','personRef','deviceRef','entryBindingRef','entrySessionRef'] as const;
const invalid=()=>new GatewayDomainError('ADMIN_RECOVERY_INVALID',401,'permission',false,'恢复链接已失效、已使用或被锁定，请联系运维重新核验。');
const badFile=()=>new Error('PROTECTED_ADMIN_RECOVERY_INVALID');
const exactKeys=(v:object,keys:string[])=>Object.keys(v).sort().join('\0')===keys.sort().join('\0');
function validOwner(v:unknown):v is RecoveryOwner{
 if(!v||typeof v!=='object'||Array.isArray(v)||!exactKeys(v,[...ownerKeys]))return false;
 const o=v as RecoveryOwner;
 try{if(new URL(o.origin).origin!==o.origin||!o.origin.startsWith('https:'))return false;}catch{return false;}
 return (['familyRef','personRef','deviceRef','entryBindingRef','entrySessionRef'] as const).every((k,i)=>new RegExp('^'+['family','person','device','entry-binding','entry-session'][i]+':[a-zA-Z0-9][a-zA-Z0-9._:-]{1,126}$').test(o[k]));
}
function validVerification(v:unknown,owner:RecoveryOwner):v is OwnerVerification{
 if(!v||typeof v!=='object'||Array.isArray(v)||!exactKeys(v,['method','reference','personRef']))return false;
 const p=v as OwnerVerification;return ['authenticated-owner-session','verified-private-contact'].includes(p.method)&&p.personRef===owner.personRef&&/^verification:[a-zA-Z0-9][a-zA-Z0-9._:-]{1,126}$/.test(p.reference);
}
function parse(v:unknown):RecordState{
 if(!v||typeof v!=='object'||Array.isArray(v))throw badFile();
 const reset=(v as {purpose?:unknown}).purpose==='admin-password-reset';
 if(!exactKeys(v,['version','purpose','recoveryRef','owner','verification','createdAt','expiresAt','tokenHash','failedAttempts','status','audit',...(reset?['credentialFingerprint']:[])]))throw badFile();
 const r=v as RecordState,created=Date.parse(r.createdAt),expires=Date.parse(r.expiresAt);
 if(r.version!==1||(r.purpose==='admin-password-reset'?(!/^admin-reset:[a-f0-9-]{36}$/.test(r.recoveryRef)||typeof r.credentialFingerprint!=='string'||!fingerprintPattern.test(r.credentialFingerprint)):(r.purpose!=='admin-password-first-setup'||!/^admin-recovery:[a-f0-9-]{36}$/.test(r.recoveryRef)))||!validOwner(r.owner)||!validVerification(r.verification,r.owner)||!Number.isFinite(created)||!Number.isFinite(expires)||expires<=created||expires-created>300000||!/^[a-f0-9]{64}$/.test(r.tokenHash)||!Number.isInteger(r.failedAttempts)||r.failedAttempts<0||r.failedAttempts>5||!['ready','consumed','locked','expired'].includes(r.status)||!Array.isArray(r.audit)||r.audit.length<1||r.audit.length>10||r.audit.some(e=>!e||!exactKeys(e,['event','at'])||!['issued','failed','locked','expired','claimed','completed','refused','error'].includes(e.event)||!Number.isFinite(Date.parse(e.at))))throw badFile();
 return r;
}
async function parent(path:string){
 if(!isAbsolute(path)||resolve(path)!==path||path==='/')throw badFile();
 const p=await lstat(dirname(path));if(!p.isDirectory()||p.isSymbolicLink()||(p.mode&0o777)!==0o700||p.uid!==process.getuid?.()||await realpath(dirname(path))!==dirname(path))throw badFile();return p;
}
async function read(path:string,purpose:RecordState['purpose']='admin-password-first-setup'){
 const p=await parent(path),before=await lstat(path);const h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const s=await h.stat();if(!s.isFile()||s.uid!==p.uid||s.nlink!==1||(s.mode&0o777)!==0o600||s.size<1||s.size>65536||s.dev!==before.dev||s.ino!==before.ino)throw badFile();const r=parse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await h.readFile())));if(r.purpose!==purpose)throw badFile();const after=await lstat(path),afterParent=await parent(path);if(after.dev!==s.dev||after.ino!==s.ino||afterParent.dev!==p.dev||afterParent.ino!==p.ino)throw badFile();return r;}finally{await h.close();}
}
async function write(path:string,r:RecordState){
 parse(r);const p=await parent(path),tmp=path+'.tmp.'+randomUUID();let h;
 try{h=await open(tmp,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);await h.writeFile(JSON.stringify(r)+'\n');await h.sync();await h.close();h=undefined;const after=await parent(path);if(after.dev!==p.dev||after.ino!==p.ino)throw badFile();await rename(tmp,path);const d=await open(dirname(path),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{await d.sync();}finally{await d.close();}}finally{await h?.close();await rm(tmp,{force:true});}
}
async function locked<T>(path:string,operation:()=>Promise<T>){
 await parent(path);const lock=path+'.lock',h=await open(lock,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);const held=await h.stat();await h.close();try{return await operation();}finally{const current=await lstat(lock);if(current.dev!==held.dev||current.ino!==held.ino)throw badFile();await rm(lock);}
}
function event(r:RecordState,name:Audit['event'],now:Date){r.audit.push({event:name,at:now.toISOString()});}
export function adminPasswordRecoveryPath(activationPath:string){return activationPath+'.first-setup.json';}
export async function issueAdminPasswordRecovery(input:{path:string;owner:RecoveryOwner;verification:OwnerVerification;now?:()=>Date;ttlSeconds?:number}){
 const now=(input.now??(()=>new Date()))(),ttl=input.ttlSeconds??300;
 if(!validOwner(input.owner)||!validVerification(input.verification,input.owner)||!Number.isInteger(ttl)||ttl<1||ttl>300)throw badFile();
 return locked(input.path,async()=>{
  try{const old=await read(input.path);if(old.status==='ready'&&Date.parse(old.expiresAt)>now.getTime())throw new Error('ADMIN_RECOVERY_ALREADY_PENDING');await rename(input.path,input.path+'.history.'+old.recoveryRef.slice('admin-recovery:'.length));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  const token=randomBytes(32).toString('base64url');const r:RecordState={version:1,purpose:'admin-password-first-setup',recoveryRef:'admin-recovery:'+randomUUID(),owner:input.owner,verification:input.verification,createdAt:now.toISOString(),expiresAt:new Date(now.getTime()+ttl*1000).toISOString(),tokenHash:createHash('sha256').update(token).digest('hex'),failedAttempts:0,status:'ready',audit:[{event:'issued',at:now.toISOString()}]};await write(input.path,r);return {recoveryRef:r.recoveryRef,expiresAt:r.expiresAt,url:input.owner.origin+'/admin/recover/#'+token};
 });
}
export async function completeAdminPasswordRecovery<T>(input:{path:string;token:string;requestOrigin?:string;now:()=>Date;operator:()=>Promise<RecoveryOwner>;configured:(personRef:string)=>boolean;complete:(owner:RecoveryOwner,expiresAt:string)=>Promise<T>}){
 try{return await locked(input.path,async()=>{
  const r=await read(input.path),now=input.now();
  if(input.requestOrigin!==undefined&&r.owner.origin!==input.requestOrigin)throw invalid();
  if(now.getTime()<Date.parse(r.createdAt)||r.status!=='ready'||r.failedAttempts>=5)throw invalid();
  if(now.getTime()>=Date.parse(r.expiresAt)){r.status='expired';event(r,'expired',now);await write(input.path,r);throw invalid();}
  const hash=createHash('sha256').update(input.token).digest();
  if(!timingSafeEqual(Buffer.from(r.tokenHash,'hex'),hash)){r.failedAttempts++;event(r,'failed',now);if(r.failedAttempts===5){r.status='locked';event(r,'locked',now);}await write(input.path,r);throw invalid();}
  const check=async()=>{const owner=await input.operator();if(ownerKeys.some(k=>owner[k]!==r.owner[k]))throw invalid();return owner;};
  try{await check();}catch{r.status='consumed';event(r,'refused',now);await write(input.path,r);throw invalid();}
  if(input.configured(r.owner.personRef)){r.status='consumed';event(r,'refused',now);await write(input.path,r);throw new GatewayDomainError('ADMIN_ACCOUNT_EXISTS',409,'permission',false,'账号已经设置，请使用账号密码登录。');}
  r.status='consumed';event(r,'claimed',now);await write(input.path,r);
  let result:T;
  try{result=await input.complete(r.owner,r.expiresAt);}catch(e){event(r,'error',input.now());await write(input.path,r);throw e;}
  try{event(r,'completed',input.now());await write(input.path,r);}catch{throw new GatewayDomainError('ADMIN_RECOVERY_RESULT_UNAVAILABLE',503,'internal',true,'暂时无法确认恢复结果，请尝试刚设置的账号密码登录或联系运维核实。');}
  return result;
 });}catch(e){if(e instanceof GatewayDomainError)throw e;throw invalid();}
}

export function adminPasswordResetPath(activationPath:string){return activationPath+'.password-reset.json';}
export async function issueAdminPasswordReset(input:{path:string;owner:RecoveryOwner;verification:OwnerVerification;credentialFingerprint:string;now?:()=>Date}){
 const now=(input.now??(()=>new Date()))();
 if(!validOwner(input.owner)||!validVerification(input.verification,input.owner)||!isPrivateAdminOrigin(input.owner.origin)||typeof input.credentialFingerprint!=='string'||!fingerprintPattern.test(input.credentialFingerprint))throw badFile();
 return locked(input.path,async()=>{
  try{
   const old=await read(input.path,'admin-password-reset');
   if(old.status==='ready'&&Date.parse(old.expiresAt)>now.getTime())throw new Error('ADMIN_RESET_ALREADY_PENDING');
   await rename(input.path,input.path+'.history.'+old.recoveryRef.slice('admin-reset:'.length));
  }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  const token=randomBytes(32).toString('base64url');
  const r:RecordState={version:1,purpose:'admin-password-reset',recoveryRef:'admin-reset:'+randomUUID(),owner:input.owner,verification:input.verification,
   credentialFingerprint:input.credentialFingerprint,createdAt:now.toISOString(),expiresAt:new Date(now.getTime()+300000).toISOString(),
   tokenHash:createHash('sha256').update(token).digest('hex'),failedAttempts:0,status:'ready',audit:[{event:'issued',at:now.toISOString()}]};
  await write(input.path,r);
  return {recoveryRef:r.recoveryRef,expiresAt:r.expiresAt,url:input.owner.origin+'/admin/reset-password/#'+token};
 });
}
export async function completeAdminPasswordReset<T>(input:{path:string;token:string;requestOrigin:string;now:()=>Date;operator:()=>Promise<RecoveryOwner>;credentialFingerprint:(personRef:string)=>string|undefined;complete:(owner:RecoveryOwner,expiresAt:string,credentialFingerprint:string)=>Promise<T>}){
 try{return await locked(input.path,async()=>{
  const r=await read(input.path,'admin-password-reset'),now=input.now();
  if(r.purpose!=='admin-password-reset'||!isPrivateAdminOrigin(input.requestOrigin)||r.owner.origin!==input.requestOrigin||now.getTime()<Date.parse(r.createdAt)||r.status!=='ready'||r.failedAttempts>=5)throw invalid();
  if(now.getTime()>=Date.parse(r.expiresAt)){r.status='expired';event(r,'expired',now);await write(input.path,r);throw invalid();}
  const hash=createHash('sha256').update(input.token).digest();
  if(!timingSafeEqual(Buffer.from(r.tokenHash,'hex'),hash)){r.failedAttempts++;event(r,'failed',now);if(r.failedAttempts===5){r.status='locked';event(r,'locked',now);}await write(input.path,r);throw invalid();}
  try{
   const owner=await input.operator();
   if(ownerKeys.some(k=>owner[k]!==r.owner[k])||input.now().getTime()>=Date.parse(r.expiresAt)||!constantFingerprint(r.credentialFingerprint,input.credentialFingerprint(r.owner.personRef)))throw invalid();
  }catch{r.status='consumed';event(r,'refused',now);await write(input.path,r);throw invalid();}
  r.status='consumed';event(r,'claimed',now);await write(input.path,r);
  let result:T;
  try{result=await input.complete(r.owner,r.expiresAt,r.credentialFingerprint);}catch(e){event(r,'error',input.now());await write(input.path,r);throw e;}
  try{event(r,'completed',input.now());await write(input.path,r);}catch{throw new GatewayDomainError('ADMIN_RECOVERY_RESULT_UNAVAILABLE',503,'internal',true,'暂时无法确认重设结果，请尝试用新密码登录或联系运维。');}
  return result;
 });}catch(e){if(e instanceof GatewayDomainError)throw e;throw invalid();}
}

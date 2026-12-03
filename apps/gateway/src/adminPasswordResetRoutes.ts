import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify';
import type {ProductionAdminEntry} from './adminProductionActivation.js';
import type {FamilyDomainRepository} from './familyDomain.js';
import {GatewayDomainError} from './service.js';
import {hashAdminPassword,parseAdminAccountInput} from './adminPasswordRoutes.js';
import {adminPasswordResetPath,completeAdminPasswordReset} from './adminPasswordRecovery.js';
import {isPrivateAdminOrigin,isPrivateResetIngress} from './adminPasswordResetBoundary.js';
import {protectedAsset} from './adminWeb.js';

export function registerAdminPasswordResetRoutes(app:FastifyInstance,input:{
  activationPath:string; origin:string; readIngressMarker:()=>Promise<string|undefined>;
  operator:()=>Promise<ProductionAdminEntry>; repository:FamilyDomainRepository; now:()=>Date;
}):void {
  if(!isPrivateAdminOrigin(input.origin))return;
  const onRequest=async(request:FastifyRequest,reply:FastifyReply)=>{
    reply.header('Cache-Control','no-store');
    if(!isPrivateResetIngress(input.origin,await input.readIngressMarker(),request.method,request.headers))
      return reply.code(404).send();
  };
  for(const [path,file,type] of [
    ['/admin/reset-password/','admin-password-reset.html','text/html; charset=utf-8'],
    ['/admin/assets/admin-password-reset.js','admin-password-reset.js','text/javascript; charset=utf-8']
  ] as const){
    app.get(path,{onRequest,exposeHeadRoute:false},async(_request,reply)=>
      protectedAsset(reply).type(type).send(readFileSync(new URL('../admin-public/'+file,import.meta.url),'utf8')));
  }
  const invalid=()=>new GatewayDomainError('ADMIN_RECOVERY_INVALID',401,'permission',false,'重置链接已失效、已使用或被锁定。');
  const operator=async()=>({...await input.operator(),origin:input.origin});
  const fingerprint=(hash:string)=>createHash('sha256').update(hash).digest('hex');
  app.post('/api/v1/admin/account/reset',{onRequest,bodyLimit:4096},async(request,reply)=>{
    const body=request.body as Record<string,unknown>|null;
    if(!body||typeof body!=='object'||Array.isArray(body)||
      Object.keys(body).sort().join(',')!=='confirmPassword,password,token'||
      typeof body.token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(body.token))throw invalid();
    const {password}=parseAdminAccountInput({loginId:'unused',password:body.password,confirmPassword:body.confirmPassword},true);
    await completeAdminPasswordReset({
      path:adminPasswordResetPath(input.activationPath),token:body.token,requestOrigin:input.origin,now:input.now,operator,
      credentialFingerprint:person=>{
        const hash=input.repository.adminPasswordAccount(person)?.password_hash;
        return hash===undefined?undefined:fingerprint(hash);
      },
      complete:async(owner,expiresAt,expectedFingerprint)=>{
        const replacement=await hashAdminPassword(password);
        const current=await operator(),now=input.now();
        if(now.getTime()>=Date.parse(expiresAt)||
          (['origin','familyRef','personRef','deviceRef','entryBindingRef','entrySessionRef'] as const).some(key=>owner[key]!==current[key]))throw invalid();
        const old=input.repository.adminPasswordAccount(current.personRef)?.password_hash;
        if(old===undefined||fingerprint(old)!==expectedFingerprint)throw invalid();
        input.repository.replaceAdminPassword(current,old,replacement,now);
      }
    });
    return reply.code(204).send();
  });
}

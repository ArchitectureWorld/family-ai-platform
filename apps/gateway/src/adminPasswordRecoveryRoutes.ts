import type {FastifyInstance} from 'fastify';import type {ProductionAdminEntry} from './adminProductionActivation.js';import type {FamilyDomainRepository} from './familyDomain.js';import {GatewayDomainError} from './service.js';import {parseAdminAccountInput,hashAdminPassword} from './adminPasswordRoutes.js';import {completeAdminPasswordRecovery} from './adminPasswordRecovery.js';import {setWebEntrySessionCookieHeaders} from './webEntryCookies.js';
export function registerAdminPasswordRecoveryRoutes(app:FastifyInstance,input:{path:string;origin:string;additionalOrigin?:string|undefined;operator:()=>Promise<ProductionAdminEntry>;repository:FamilyDomainRepository;now:()=>Date}){
 app.post('/api/v1/admin/account/recover',async(request,reply)=>{
  const origin=request.headers.origin;
  if((origin!==input.origin&&origin!==input.additionalOrigin)||typeof origin!=='string'||request.headers['sec-fetch-site']!=='same-origin'||request.headers.host!==new URL(origin).host)throw new GatewayDomainError('ADMIN_ORIGIN_INVALID',403,'permission',false,'请求来源不正确。');
  const body=request.body as Record<string,unknown>|null;
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join(',')!=='confirmPassword,loginId,password,token'||typeof body.token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(body.token))throw new GatewayDomainError('ADMIN_RECOVERY_INVALID',401,'permission',false,'恢复链接无效。');
  const account=parseAdminAccountInput({loginId:body.loginId,password:body.password,confirmPassword:body.confirmPassword},true);
  const operator=async()=>({...await input.operator(),origin});
  const session=await completeAdminPasswordRecovery({requestOrigin:origin,path:input.path,token:body.token,now:input.now,operator,configured:person=>!!input.repository.adminPasswordAccount(person),complete:async(owner,expiresAt)=>{
   const hash=await hashAdminPassword(account.password),current=await operator();
   if(input.now().getTime()>=Date.parse(expiresAt)||(['origin','familyRef','personRef','deviceRef','entryBindingRef','entrySessionRef'] as const).some(k=>owner[k]!==current[k]))throw new GatewayDomainError('ADMIN_RECOVERY_INVALID',401,'permission',false,'恢复链接已失效。');
   return input.repository.completeAdminPasswordRecovery(current,account.loginId,hash,input.now());
  }});
  reply.header('Cache-Control','no-store').header('Set-Cookie',setWebEntrySessionCookieHeaders({entrySessionRef:session.entrySessionRef,entryToken:session.token},'production',{persistent:true}));return reply.code(201).send({configured:true});
 });
}

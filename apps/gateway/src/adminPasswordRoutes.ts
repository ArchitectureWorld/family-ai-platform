import {randomBytes,scrypt,timingSafeEqual} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {requireEntryRequestWithSession,type EntrySessionAuthenticator} from './entrySessionAuth.js';
import type {FamilyDomainRepository} from './familyDomain.js';
import type {ProductionAdminEntry} from './adminProductionActivation.js';
import {GatewayDomainError} from './service.js';
import {setWebEntrySessionCookieHeaders} from './webEntryCookies.js';

function error(code:string,status:number,message:string){return new GatewayDomainError(code,status,'permission',false,message);}
function parse(body:unknown,confirmation:boolean){
 if(!body||typeof body!=='object'||Array.isArray(body))throw error('ADMIN_ACCOUNT_INPUT_INVALID',400,'请检查账号和密码。');
 const b=body as Record<string,unknown>,keys=confirmation?['loginId','password','confirmPassword']:['loginId','password'];
 if(Object.keys(b).length!==keys.length||keys.some(k=>typeof b[k]!=='string'))throw error('ADMIN_ACCOUNT_INPUT_INVALID',400,'请检查账号和密码。');
 const loginId=(b.loginId as string).trim().toLowerCase(),password=b.password as string;
 if(!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(loginId)||password.length<12||password.length>128||(confirmation&&b.confirmPassword!==password))throw error('ADMIN_ACCOUNT_INPUT_INVALID',400,'账号需3–64个字母数字或._-；密码需12–128字符，且两次一致。');
 return {loginId,password};
}
function derive(password:string,salt:string):Promise<Buffer>{return new Promise((resolve,reject)=>scrypt(password,salt,32,{N:32768,r:8,p:1,maxmem:64*1024*1024},(err,key)=>err?reject(err):resolve(key)));}
async function hash(password:string){const salt=randomBytes(16).toString('hex');return 'scrypt-v1$'+salt+'$'+(await derive(password,salt)).toString('hex');}
async function verify(password:string,encoded?:string){
 const parts=encoded?.split('$'),valid=parts?.length===3&&parts[0]==='scrypt-v1'&&/^[a-f0-9]{32}$/.test(parts[1]!)&&/^[a-f0-9]{64}$/.test(parts[2]!);
 const actual=await derive(password,valid?parts[1]!:'0'.repeat(32)),expected=Buffer.from(valid?parts[2]!:'0'.repeat(64),'hex');
 return timingSafeEqual(actual,expected)&&!!valid;
}
export function registerAdminPasswordRoutes(app:FastifyInstance,input:{
 entryAuthenticator:EntrySessionAuthenticator;familyRepository:FamilyDomainRepository;
 operator:()=>Promise<ProductionAdminEntry>;origin:string;additionalOrigin?:string|undefined;now:()=>Date;
}){
 let busy=false;
 async function exclusive<T>(operation:()=>Promise<T>){if(busy)throw error('ADMIN_LOGIN_THROTTLED',429,'请稍后重试。');busy=true;try{return await operation();}finally{busy=false;}}
 function checkOrigin(request:import('fastify').FastifyRequest){
 const origin=request.headers.origin;
 if(request.headers['sec-fetch-site']!=='same-origin'||typeof origin!=='string'||(origin!==input.origin&&origin!==input.additionalOrigin)||request.headers.host!==new URL(origin).host)throw error('ADMIN_ORIGIN_INVALID',403,'请求来源不正确。');
 }
 async function admin(request:import('fastify').FastifyRequest){
 const auth=requireEntryRequestWithSession(request,input.entryAuthenticator,'family_admin'),entry=await input.operator();
 if(auth.context.person.personRef!==entry.personRef||auth.context.family.familyRef!==entry.familyRef)throw error('ADMIN_LOGIN_INVALID',401,'管理员身份无效。');return entry;
 }
 app.get('/api/v1/admin/account',async(request,reply)=>{
 const entry=await admin(request),account=input.familyRepository.adminPasswordAccount(entry.personRef);
 reply.header('Cache-Control','no-store');return {configured:!!account,loginId:account?.login_id??null};
 });
 app.post('/api/v1/admin/account',async(request,reply)=>{
 checkOrigin(request);const entry=await admin(request),body=parse(request.body,true);
 if(input.familyRepository.adminPasswordAccount(entry.personRef))throw error('ADMIN_ACCOUNT_EXISTS',409,'管理员账号已设置。');
 await exclusive(async()=>input.familyRepository.createAdminPasswordAccount(entry.personRef,body.loginId,await hash(body.password)));
 reply.header('Cache-Control','no-store');return reply.code(201).send({configured:true});
 });
 app.post('/api/v1/admin/login',async(request,reply)=>{
 checkOrigin(request);const body=parse(request.body,false);
 return exclusive(async()=>{
 input.familyRepository.checkAdminLoginThrottle(input.now().getTime());input.familyRepository.recordAdminLogin(false);
 const entry=await input.operator(),account=input.familyRepository.adminPasswordAccount(entry.personRef);
 const matches=await verify(body.password,account?.password_hash);
 if(!account||!matches||account.login_id!==body.loginId)throw error('ADMIN_LOGIN_INVALID',401,'账号或密码不正确。');
 const session=input.familyRepository.issueAdminBrowserSessionForVerifiedPassword(entry.entrySessionRef,entry.personRef,account.login_id,account.password_hash,input.now(),new Date(input.now().getTime()+30*24*60*60*1000).toISOString());
 reply.header('Cache-Control','no-store').header('Set-Cookie',setWebEntrySessionCookieHeaders({entrySessionRef:session.entrySessionRef,entryToken:session.token},'production',{persistent:true}));
 return {loggedIn:true};
 });
 });
}

export {parse as parseAdminAccountInput,hash as hashAdminPassword};

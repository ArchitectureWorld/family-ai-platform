import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {execFileSync} from 'node:child_process';import {randomUUID} from 'node:crypto';
import {it,expect} from 'vitest';import Database from 'better-sqlite3';
import {openGatewayDatabase} from '../src/database.js';import {FamilyDomainRepository} from '../src/familyDomain.js';
import {AgentManagementRepository} from '../src/agentManagement.js';import {FederationRepository} from '../src/federationRepository.js';
import {provisionDshMember} from '../src/dshMemberProvision.js';
const candidate=process.env.DSH_ROLLBACK_CANDIDATE,baseline=process.env.DSH_V22_BASELINE;
function rows(db:Database.Database){return Object.fromEntries((db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {name:string}[]).map(({name})=>[name,db.prepare(`SELECT * FROM "${name}"`).all().map(x=>JSON.stringify(x)).sort()]));}
function run(root:string,path:string,old:boolean,actor?:unknown){return JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',`
import {pathToFileURL} from 'node:url';import {join} from 'node:path';
const root=process.argv[1],path=process.argv[2],old=process.argv[3]==='true',actor=JSON.parse(process.argv[4]);
const {openGatewayDatabase}=await import(pathToFileURL(join(root,'apps/gateway/dist/database.js')));
if(old){try{const db=openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'gateway-existing'});db.close();console.log(JSON.stringify({rejected:false}));}catch(e){console.log(JSON.stringify({rejected:e.message==='GATEWAY_DATABASE_SCHEMA_INVALID'}));}}
else {
 const {buildGatewayApp}=await import(pathToFileURL(join(root,'apps/gateway/dist/app.js')));
 const {ProviderAdapterRouter}=await import(pathToFileURL(join(root,'packages/provider-adapter-sdk/dist/index.js')));
 const app=await buildGatewayApp({databasePath:path,databaseOpenRequest:{intent:'test-create-or-existing',simulate:'gateway-existing'},mode:'production',deviceToken:'synthetic-rollback-test-device-token',providerRouter:new ProviderAdapterRouter([])});
 await app.ready();const response=await app.inject({method:'GET',url:'/favicon.ico'});await app.close();
 const db=openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'provision-existing'});const version=db.prepare('SELECT max(version) v FROM schema_migrations').get().v;const foreign=db.pragma('foreign_key_check');const {FederationRepository}=await import(pathToFileURL(join(root,'apps/gateway/dist/federationRepository.js')));const visible=new FederationRepository(db).listAuthorizedAgents(actor);db.close();console.log(JSON.stringify({started:response.statusCode===204,version,foreign,dshVisible:visible.some(a=>a.agentRef.startsWith('agent:dsh-')),hermesVisible:visible.some(a=>a.agentRef==='agent:hermes-zzh')}));
}` ,root,path,String(old),JSON.stringify(actor??null)],{encoding:'utf8',env:{...process.env,NODE_ENV:'test'},timeout:30000}).trim());}

it.skipIf(!candidate||!baseline)('source-compatible rollback candidate starts on V23 without losing post-upgrade DSH or Hermes writes; old V22 refuses it',()=>{
 for(const root of [candidate!,baseline!])expect(existsSync(join(root,'apps/gateway/dist/database.js'))).toBe(true);
 const dir=mkdtempSync(join(tmpdir(),'dsh-rollback-candidate-')),path=join(dir,'gateway.sqlite');let db:Database.Database|undefined;
 try{
 db=openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing',migrationLimit:22});
 const family=new FamilyDomainRepository(db).initializeFamily({familyName:'Synthetic rollback family',ownerName:'Owner',deviceName:'Device',deviceCredential:'synthetic-rollback-device-credential'});
 const member={familyRef:family.family.familyRef,personRef:family.owner.personRef};const management=new AgentManagementRepository(db);
 management.reconcileRuntimeCatalog([{agentRef:'agent:hermes-zzh',providerProfileRef:'provider-profile:broker-zzh',providerKind:'hermes',displayName:'Hermes'}]);
 management.mountMemberAgent({...member,agentRef:'agent:hermes-zzh'});management.setDefaultAgent({...member,agentRef:'agent:hermes-zzh'});db.close();
 db=openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'});
 const entry={...member,serviceRef:'service:canvas',agentRef:'agent:dsh-rollback',providerProfileRef:'provider-profile:dsh-rollback',displayName:'DSH rollback test'};
 new AgentManagementRepository(db).reconcileRuntimeCatalog([{...entry,providerKind:'dsh'}]);
 const configured=new FederationRepository(db,{dshAgents:[entry]});configured.provisionService({serviceRef:entry.serviceRef,product:'canvas',token:'synthetic-rollback-service-token'});
 provisionDshMember(db,{directory:[entry],entry,serviceRef:entry.serviceRef});
 const service={serviceRef:entry.serviceRef,product:'canvas' as const};const actor=configured.issueActorContext({service,entrySessionRef:family.entries.admin.entrySessionRef,lifetimeSeconds:60});
 expect(configured.listAuthorizedAgents(actor).some(a=>a.agentRef===entry.agentRef)).toBe(true);
 for(const agentRef of [entry.agentRef,'agent:hermes-zzh']){
  const id=randomUUID(),scope={...member,serviceRef:entry.serviceRef,product:'canvas' as const,agentRef,localSessionRef:'local-session:'+id,invocationRef:'invocation:'+id,correlationRef:'correlation:'+id,actorContextRef:actor.contextRef,requestSha256:'a'.repeat(64),timeoutMs:1000,resultPersistence:'durable-v1' as const};
  configured.claimInvocation(scope);configured.finalizeInvocationSuccess({invocationRef:scope.invocationRef,externalSessionRef:'external-session:'+id,result:{protocolVersion:1,invocationRef:scope.invocationRef,correlationRef:scope.correlationRef,status:'succeeded',externalSessionRef:'external-session:'+id,output:'POST-UPGRADE '+agentRef+' synthetic history',completedAt:new Date().toISOString()}});
 }
 // Roll back visibility through empty configuration, not assignment/data deletion.
 expect(new FederationRepository(db).listAuthorizedAgents(actor).some(a=>a.agentRef===entry.agentRef)).toBe(false);
 const defaults=db.prepare("SELECT * FROM assistant_assignments WHERE person_ref=? AND is_default=1 AND status='active'").all(member.personRef);expect(defaults).toHaveLength(1);expect(defaults[0]).toMatchObject({agent_ref:'agent:hermes-zzh'});
 const before=rows(db);db.close();db=undefined;
 expect(run(baseline!,path,true)).toEqual({rejected:true});
 expect(run(candidate!,path,false,actor)).toEqual({started:true,version:23,foreign:[],dshVisible:false,hermesVisible:true});
 db=new Database(path,{readonly:true});const after=rows(db);
 for(const [table,prior] of Object.entries(before))for(const row of prior)expect(after[table],table).toContain(row);
 expect(db.prepare("SELECT * FROM assistant_assignments WHERE person_ref=? AND is_default=1 AND status='active'").all(member.personRef)).toEqual(defaults);
 expect(db.prepare("SELECT count(*) n FROM provider_profiles WHERE provider_kind='dsh'").get()).toEqual({n:1});
 }finally{db?.close();rmSync(dir,{recursive:true,force:true});}
},40000);

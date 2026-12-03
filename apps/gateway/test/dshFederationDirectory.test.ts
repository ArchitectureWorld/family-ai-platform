import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import {openGatewayDatabase,type GatewayDatabase} from '../src/database.js';
import {FamilyDomainRepository} from '../src/familyDomain.js';
import {FederationService} from '../src/federationService.js';
import {DshInvocationAuthority} from '../src/dshInvocationAuthority.js';
import {BrokerProviderAdapter,BrokerFederationError,ProviderAdapterRouter} from '@family-ai/provider-adapter-sdk';
import {FederationRepository} from '../src/federationRepository.js';

let db:GatewayDatabase;let root:string;let familyRef:string;let personRef:string;let entrySessionRef:string;
const agentRef='agent:dsh-fixture';const providerProfileRef='provider-profile:dsh-fixture';
const service={serviceRef:'service:canvas',product:'canvas' as const};
beforeEach(()=>{
 root=mkdtempSync(join(tmpdir(),'dsh-directory-'));db=openGatewayDatabase(join(root,'db.sqlite'),{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'});
 const setup=new FamilyDomainRepository(db).initializeFamily({familyName:'Test',ownerName:'Owner',deviceName:'Device',deviceCredential:'fixture-device-credential-long-enough'});
 familyRef=setup.family.familyRef;personRef=setup.owner.personRef;entrySessionRef=setup.entries.admin.entrySessionRef;
 const now=new Date().toISOString();
 db.prepare('INSERT INTO agents VALUES(?,?,?)').run(agentRef,'DSH fixture',now);
 db.prepare('INSERT INTO provider_profiles VALUES(?,?,?,?)').run(providerProfileRef,'dsh','synthetic test only',now);
 db.prepare('INSERT INTO agent_runtime_bindings VALUES(?,?,?,?,?)').run(agentRef,providerProfileRef,'active',now,now);
 db.prepare('INSERT INTO assistant_assignments(assignment_ref,person_ref,agent_ref,provider_profile_ref,status,effective_from,is_default) VALUES(?,?,?,?,?,?,?)').run('assistant-assignment:dsh-fixture',personRef,agentRef,providerProfileRef,'active',now,0);
});
afterEach(()=>{vi.restoreAllMocks();db?.close();rmSync(root,{recursive:true,force:true});});
function setup(entries=[{agentRef,providerProfileRef,familyRef,personRef,serviceRef:service.serviceRef}]){
 const repository=new FederationRepository(db,{dshAgents:entries});
 repository.provisionService({...service,token:'test-canvas-service-token-long'});
 const actor=repository.issueActorContext({service,entrySessionRef,lifetimeSeconds:60});
 return {repository,actor};
}
it('requires explicit directory in addition to existing active assignment',()=>{
 const {repository,actor}=setup();
 expect(new FederationRepository(db).listAuthorizedAgents(actor).some(a=>a.agentRef===agentRef)).toBe(false);
 expect(repository.requireAuthorizedAgent(actor,agentRef)).toMatchObject({agentRef,providerProfileRef,runtime:'dsh-local',system:false});
 expect(db.prepare("SELECT count(*) n FROM assistant_assignments WHERE person_ref=? AND status='active'").get(personRef)).toMatchObject({n:2});
});
it('never lends a configured member agent to another person or family',()=>{
 const {repository,actor}=setup();
 expect(()=>repository.requireAuthorizedAgent({...actor,personRef:'person:other'},agentRef)).toThrow();
 expect(()=>repository.requireAuthorizedAgent({...actor,familyRef:'family:other'},agentRef)).toThrow();
});
it('revokes access when assignment, binding, person, membership or family is no longer active',()=>{
 const {repository,actor}=setup();
 for(const [sql,restore] of [
  ["UPDATE assistant_assignments SET status='ended' WHERE agent_ref=?","UPDATE assistant_assignments SET status='active' WHERE agent_ref=?"],
  ["UPDATE agent_runtime_bindings SET status='disabled' WHERE agent_ref=?","UPDATE agent_runtime_bindings SET status='active' WHERE agent_ref=?"]]){
  db.prepare(sql!).run(agentRef);expect(()=>repository.requireAuthorizedAgent(actor,agentRef)).toThrow();db.prepare(restore!).run(agentRef);
 }
 for(const [table,key,value,inactive] of [['persons','person_ref',personRef,'suspended'],['family_memberships','person_ref',personRef,'inactive'],['families','family_ref',familyRef,'archived']]){
  db.prepare(`UPDATE ${table} SET status=? WHERE ${key}=?`).run(inactive,value);expect(()=>repository.requireAuthorizedAgent(actor,agentRef)).toThrow();db.prepare(`UPDATE ${table} SET status='active' WHERE ${key}=?`).run(value);
 }
});
it('rejects Hermes identities/profile aliases and cross-member agent sharing in directory configuration',()=>{
 const entry={agentRef,providerProfileRef,familyRef,personRef,serviceRef:service.serviceRef};
 for(const bad of [{...entry,agentRef:'agent:hermes-zzh'},{...entry,providerProfileRef:'provider-profile:broker-zzh'}])expect(()=>setup([bad])).toThrow();
 expect(()=>setup([entry,{...entry,personRef:'person:other'}])).toThrow();
});
it('rejects changed runtime profile instead of widening an existing assignment',()=>{
 const {repository,actor}=setup();db.prepare("UPDATE agent_runtime_bindings SET provider_profile_ref=(SELECT provider_profile_ref FROM provider_profiles WHERE provider_profile_ref<> 'provider-profile:dsh-fixture' LIMIT 1) WHERE agent_ref=?").run(agentRef);
 expect(()=>repository.requireAuthorizedAgent(actor,agentRef)).toThrow();
});

function serviceSetup(approved=true,cancellable=false){
 const s=setup();
 const adapter=new BrokerProviderAdapter({socketPath:'/tmp/not-connected-dsh-test.sock',targetAgentRef:agentRef,providerProfileRef,runtime:'dsh-local'});
 // Synthetic approval belongs only to this fixture; no legacy bypass or provider credentials.
 const authority=approved?new DshInvocationAuthority({approvals:[{
  subject:{familyRef,personRef,serviceRef:service.serviceRef,product:'canvas',agentRef,instanceRef:'instance:synthetic-directory',nativePort:32581,proxyPort:32591},
  providerProfileRef,routeRef:'route:synthetic-directory',credentialRef:'credential:synthetic-directory',model:'gpt-6.1-sol',billingRef:'billing:synthetic-directory',version:1
 }]}):undefined;
 const serviceImpl=new FederationService(s.repository,new ProviderAdapterRouter([[providerProfileRef,adapter]]),()=>new Date(),authority,[],cancellable?[agentRef]:[]);
 const request={protocolVersion:1 as const,actorContextRef:s.actor.contextRef,product:'canvas' as const,agentRef,localSessionRef:'local-session:dsh-test',invocationRef:'invocation:dsh-test',correlationRef:'correlation:dsh-test',prompt:'synthetic test',timeoutMs:1000};
 return {...s,adapter,serviceImpl,request};
}
it('emits truthful DSH descriptor without checkpoint or cancellation capabilities',async()=>{
 const s=serviceSetup();vi.spyOn(s.adapter,'health').mockResolvedValue({status:'online'} as never);
 const list=await s.serviceImpl.listAgents(service,s.actor.contextRef);
 expect(list.agents.find(a=>a.agentRef===agentRef)).toMatchObject({runtime:'dsh-local',capabilities:['chat','session-resume'],system:false});
});
it('refuses non-durable DSH requests before claim or dispatch',async()=>{
 const s=serviceSetup();const invoke=vi.spyOn(s.adapter,'invokeFederated');
 await expect(s.serviceImpl.invoke(service,s.request)).rejects.toMatchObject({code:'DSH_DURABLE_REQUIRED'});
 expect(s.repository.getInvocationAudit(s.request.invocationRef)).toBeNull();expect(invoke).not.toHaveBeenCalled();
});
it('refuses durable DSH without model authority before claim or dispatch',async()=>{
 const s=serviceSetup(false);const invoke=vi.spyOn(s.adapter,'invokeFederated');
 await expect(s.serviceImpl.invoke(service,{...s.request,resultPersistence:'durable-v1'})).rejects.toMatchObject({code:'DSH_MODEL_AUTHORIZATION_UNCONFIGURED'});
 expect(s.repository.getInvocationAudit(s.request.invocationRef)).toBeNull();expect(invoke).not.toHaveBeenCalled();
});
it('preserves accepted on DSH execution unknown and refuses cancel without changing status',async()=>{
 const s=serviceSetup();vi.spyOn(s.adapter,'invokeFederated').mockRejectedValue(new BrokerFederationError('BROKER_FEDERATION_EXECUTION_UNKNOWN'));
 await expect(s.serviceImpl.invoke(service,{...s.request,resultPersistence:'durable-v1'})).rejects.toMatchObject({code:'AGENT_EXECUTION_UNKNOWN'});
 expect(s.repository.getInvocationAudit(s.request.invocationRef)?.status).toBe('accepted');
 await expect(s.serviceImpl.cancelInvocation(service,{contextRef:s.actor.contextRef,agentRef,localSessionRef:s.request.localSessionRef,invocationRef:s.request.invocationRef})).rejects.toMatchObject({code:'AGENT_CONTROL_UNSUPPORTED'});
 expect(s.repository.getInvocationAudit(s.request.invocationRef)?.status).toBe('accepted');
});
it('keeps authoritative broker scope and refuses DSH checkpoints on a real saved session binding',async()=>{
 const s=serviceSetup();
 const invoke=vi.spyOn(s.adapter,'invokeFederated').mockImplementation(async(request)=>({protocolVersion:1,invocationRef:request.invocationRef,correlationRef:request.correlationRef,status:'succeeded',output:'synthetic output only',externalSessionRef:'external-session:dsh-fixture',completedAt:new Date().toISOString()}));
 const result=await s.serviceImpl.invoke(service,{...s.request,resultPersistence:'durable-v1'});
 expect(result).toHaveProperty('result.status','succeeded');
 const {createHash}=await import('node:crypto');
 expect(invoke.mock.calls[0]?.[0].actorContextRef).toBe('actor-context:'+createHash('sha256').update(JSON.stringify([service.serviceRef,service.product,familyRef,personRef])).digest('hex'));
 expect(invoke.mock.calls[0]?.[2]?.requestSha256).toMatch(/^[a-f0-9]{64}$/);
 const control=vi.spyOn(s.adapter,'controlSession');
 await expect(s.serviceImpl.controlSession(service,'checkpoint',{contextRef:s.actor.contextRef,agentRef,localSessionRef:s.request.localSessionRef,externalSessionRef:'external-session:dsh-fixture',historySha256:'a'.repeat(64)})).rejects.toMatchObject({code:'CHECKPOINT_UNSUPPORTED'});
 expect(control).not.toHaveBeenCalled();
});

it('never treats a fake or Hermes profile as a real DSH provider',()=>{const {repository,actor}=setup();for(const kind of ['fake','hermes']){db.prepare('UPDATE provider_profiles SET provider_kind=? WHERE provider_profile_ref=?').run(kind,providerProfileRef);expect(()=>repository.requireAuthorizedAgent(actor,agentRef)).toThrow();}});

it('restricts DSH to the exact registered Canvas service and never ME',()=>{const {repository}=setup();for(const foreign of [{serviceRef:'service:canvas-other',product:'canvas' as const},{serviceRef:'service:me',product:'me' as const}]){repository.provisionService({...foreign,token:'fixture-token-'+foreign.serviceRef});const actor=repository.issueActorContext({service:foreign,entrySessionRef,lifetimeSeconds:60});expect(()=>repository.requireAuthorizedAgent(actor,agentRef)).toThrow();}});

it('advertises cancel only with explicit DSH control allowlist',async()=>{for(const enabled of [false,true]){const s=serviceSetup(true,enabled);vi.spyOn(s.adapter,'health').mockResolvedValue({status:'online'} as never);const list=await s.serviceImpl.listAgents(service,s.actor.contextRef);expect(list.agents.find(a=>a.agentRef===agentRef)?.capabilities.includes('cancel')).toBe(enabled);}});
it('cancels an exact live DSH invocation only after its terminal audit is persisted',async()=>{
 const s=serviceSetup(true,true);let finish!:(value:unknown)=>void;vi.spyOn(s.adapter,'invokeFederated').mockImplementation(()=>new Promise(resolve=>{finish=resolve as (value:unknown)=>void;}));
 const running=s.serviceImpl.invoke(service,{...s.request,resultPersistence:'durable-v1'});await vi.waitFor(()=>expect(finish).toBeTypeOf('function'));
 const terminal={protocolVersion:1 as const,invocationRef:s.request.invocationRef,correlationRef:s.request.correlationRef,status:'cancelled' as const,output:'Confirmed cancelled',externalSessionRef:'external-session:dsh-fixture',completedAt:new Date().toISOString()};
 const cancel=vi.spyOn(s.adapter,'cancelDshFederated').mockImplementation(async scope=>{expect(scope).not.toHaveProperty('prompt');expect(scope.requestSha256).toMatch(/^[a-f0-9]{64}$/);finish(terminal);return terminal;});
 const status=await s.serviceImpl.cancelInvocation(service,{contextRef:s.actor.contextRef,agentRef,localSessionRef:s.request.localSessionRef,invocationRef:s.request.invocationRef});
 expect(status).toMatchObject({status:'failed',errorCode:'AGENT_INVOCATION_CANCELLED'});expect((await running).result.status).toBe('cancelled');expect(cancel).toHaveBeenCalledOnce();
});
it('unknown DSH cancellation leaves accepted audit intact and cross-session controls never dispatch',async()=>{
 const s=serviceSetup(true,true);vi.spyOn(s.adapter,'invokeFederated').mockRejectedValue(new BrokerFederationError('BROKER_FEDERATION_EXECUTION_UNKNOWN'));await expect(s.serviceImpl.invoke(service,{...s.request,resultPersistence:'durable-v1'})).rejects.toThrow();
 const cancel=vi.spyOn(s.adapter,'cancelDshFederated').mockRejectedValue(new BrokerFederationError('BROKER_FEDERATION_EXECUTION_UNKNOWN'));const input={contextRef:s.actor.contextRef,agentRef,localSessionRef:s.request.localSessionRef,invocationRef:s.request.invocationRef};
 await expect(s.serviceImpl.cancelInvocation(service,{...input,localSessionRef:'local-session:foreign'})).rejects.toThrow();expect(cancel).not.toHaveBeenCalled();await expect(s.serviceImpl.cancelInvocation(service,input)).rejects.toThrow();expect(s.repository.getInvocationAudit(s.request.invocationRef)?.status).toBe('accepted');
});
it('revalidates member assignment after asynchronous DSH cancellation receipt',async()=>{
 const s=serviceSetup(true,true);vi.spyOn(s.adapter,'invokeFederated').mockRejectedValue(new BrokerFederationError('BROKER_FEDERATION_EXECUTION_UNKNOWN'));await expect(s.serviceImpl.invoke(service,{...s.request,resultPersistence:'durable-v1'})).rejects.toThrow();
 vi.spyOn(s.adapter,'cancelDshFederated').mockImplementation(async()=>{db.prepare("UPDATE assistant_assignments SET status='ended' WHERE agent_ref=?").run(agentRef);return {protocolVersion:1,invocationRef:s.request.invocationRef,correlationRef:s.request.correlationRef,status:'cancelled',output:'Confirmed cancelled',externalSessionRef:'external-session:dsh-fixture',completedAt:new Date().toISOString()};});
 await expect(s.serviceImpl.cancelInvocation(service,{contextRef:s.actor.contextRef,agentRef,localSessionRef:s.request.localSessionRef,invocationRef:s.request.invocationRef})).rejects.toThrow();expect(s.repository.getInvocationAudit(s.request.invocationRef)?.status).toBe('accepted');
});
it('seals confirmed cancellation after the original observer loses transport',async()=>{
 const s=serviceSetup(true,true);let rejectOriginal!:(error:unknown)=>void;vi.spyOn(s.adapter,'invokeFederated').mockImplementation(()=>new Promise((_resolve,reject)=>{rejectOriginal=reject;}));const running=s.serviceImpl.invoke(service,{...s.request,resultPersistence:'durable-v1'}).catch(()=>null);await vi.waitFor(()=>expect(rejectOriginal).toBeTypeOf('function'));
 vi.spyOn(s.adapter,'cancelDshFederated').mockImplementation(async()=>{setTimeout(()=>rejectOriginal(new BrokerFederationError('BROKER_FEDERATION_EXECUTION_UNKNOWN')),10);return {protocolVersion:1,invocationRef:s.request.invocationRef,correlationRef:s.request.correlationRef,status:'cancelled',output:'Confirmed cancelled',externalSessionRef:'external-session:dsh-fixture',completedAt:new Date().toISOString()};});
 const status=await s.serviceImpl.cancelInvocation(service,{contextRef:s.actor.contextRef,agentRef,localSessionRef:s.request.localSessionRef,invocationRef:s.request.invocationRef});await running;expect(status).toMatchObject({status:'failed',errorCode:'AGENT_INVOCATION_CANCELLED'});
});
it.each(['provider','runtime'] as const)('refuses to seal cancellation when authorized %s changes while the original observer settles',async changed=>{
 const s=serviceSetup(true,true);let rejectOriginal!:(error:unknown)=>void;let drift=false;
 const realRequire=s.repository.requireAuthorizedAgent.bind(s.repository);
 vi.spyOn(s.repository,'requireAuthorizedAgent').mockImplementation((...args)=>{const current=realRequire(...args);return drift?{...current,...(changed==='provider'?{providerProfileRef:'provider-profile:replacement'}:{runtime:'hermes-local' as const})}:current;});
 vi.spyOn(s.adapter,'invokeFederated').mockImplementation(()=>new Promise((_resolve,reject)=>{rejectOriginal=reject;}));
 const running=s.serviceImpl.invoke(service,{...s.request,resultPersistence:'durable-v1'}).catch(()=>null);
 await vi.waitFor(()=>expect(rejectOriginal).toBeTypeOf('function'));
 const finalize=vi.spyOn(s.repository,'finalizeInvocationFailure');
 vi.spyOn(s.adapter,'cancelDshFederated').mockImplementation(async()=>{
  setTimeout(()=>{drift=true;rejectOriginal(new BrokerFederationError('BROKER_FEDERATION_EXECUTION_UNKNOWN'));},10);
  return {protocolVersion:1,invocationRef:s.request.invocationRef,correlationRef:s.request.correlationRef,status:'cancelled',output:'Confirmed cancelled',externalSessionRef:'external-session:dsh-fixture',completedAt:new Date().toISOString()};
 });
 await expect(s.serviceImpl.cancelInvocation(service,{contextRef:s.actor.contextRef,agentRef,localSessionRef:s.request.localSessionRef,invocationRef:s.request.invocationRef})).rejects.toThrow();
 await running;expect(finalize).not.toHaveBeenCalled();expect(s.repository.getInvocationAudit(s.request.invocationRef)?.status).toBe('accepted');
});

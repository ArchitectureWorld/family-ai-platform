import {beforeEach,afterEach,it,expect} from 'vitest';
import {createHash} from 'node:crypto';import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {openGatewayDatabase,type GatewayDatabase} from '../src/database.js';
import {FamilyDomainRepository} from '../src/familyDomain.js';
import {FederationRepository} from '../src/federationRepository.js';
import {AgentManagementRepository} from '../src/agentManagement.js';
import {provisionDshMember} from '../src/dshMemberProvision.js';
let db:GatewayDatabase,dir:string;let entry:{serviceRef:string;agentRef:string;providerProfileRef:string;familyRef:string;personRef:string;displayName:string};
beforeEach(()=>{
 dir=mkdtempSync(join(tmpdir(),'dsh-member-'));db=openGatewayDatabase(join(dir,'db.sqlite'),{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'});
 const setup=new FamilyDomainRepository(db).initializeFamily({familyName:'Test',ownerName:'Owner',deviceName:'Device',deviceCredential:'fixture-device-credential-long-enough'});
 entry={serviceRef:'service:canvas',agentRef:'agent:dsh-test',providerProfileRef:'provider-profile:dsh-test',familyRef:setup.family.familyRef,personRef:setup.owner.personRef,displayName:'DSH Test'};
 new AgentManagementRepository(db).reconcileRuntimeCatalog([{agentRef:entry.agentRef,providerProfileRef:entry.providerProfileRef,displayName:entry.displayName,providerKind:'dsh'}]);
 new FederationRepository(db).provisionService({serviceRef:'service:canvas',product:'canvas',token:'fixture-service-token-long-enough'});
});
afterEach(()=>{db?.close();rmSync(dir,{recursive:true,force:true});});
const provision=()=>provisionDshMember(db,{directory:[entry],entry,serviceRef:'service:canvas'});
const assignments=()=>db.prepare('SELECT * FROM assistant_assignments ORDER BY assignment_ref').all();
it('binds exactly one nondefault member mount idempotently and preserves all prior grants',()=>{
 expect(db.prepare('SELECT max(version) v FROM schema_migrations').get()).toEqual({v:23});
 const before=assignments();const version=()=>Number((db.prepare('SELECT assignment_version v FROM person_agent_assignment_versions WHERE person_ref=?').get(entry.personRef) as {v:number}|undefined)?.v??0);const oldVersion=version();const result=provision();expect(version()).toBe(oldVersion+1);expect(result.mount.isDefault).toBe(false);
 expect(result.ownerScope).toBe('actor-context:'+createHash('sha256').update(JSON.stringify(['service:canvas','canvas',entry.familyRef,entry.personRef])).digest('hex'));
 for(const row of before)expect(assignments()).toContainEqual(row);
 const after=assignments();expect(provision()).toEqual(result);expect(assignments()).toEqual(after);expect(version()).toBe(oldVersion+1);
});
it('requires exact server-owned entry and existing service, never creates accounts or secrets',()=>{
 const before=assignments();
 expect(()=>provisionDshMember(db,{directory:[entry],entry:{...entry,personRef:'person:other'},serviceRef:'service:canvas'})).toThrow();
 expect(()=>provisionDshMember(db,{directory:[entry],entry,serviceRef:'service:missing'})).toThrow();
 db.prepare("UPDATE federation_services SET status='revoked' WHERE service_ref='service:canvas'").run();expect(()=>provision()).toThrow();expect(assignments()).toEqual(before);
});
it('rejects inactive membership, person, family, disabled runtime and wrong provider kind',()=>{
 const before=assignments();
 for(const [table,column,value,inactive] of [['family_memberships','person_ref',entry.personRef,'inactive'],['persons','person_ref',entry.personRef,'suspended'],['families','family_ref',entry.familyRef,'archived'],['agent_runtime_bindings','agent_ref',entry.agentRef,'disabled']]){
  db.prepare(`UPDATE ${table} SET status=? WHERE ${column}=?`).run(inactive,value);expect(()=>provision()).toThrow();db.prepare(`UPDATE ${table} SET status='active' WHERE ${column}=?`).run(value);
 }
 db.prepare("UPDATE provider_profiles SET provider_kind='hermes' WHERE provider_profile_ref=?").run(entry.providerProfileRef);expect(()=>provision()).toThrow();expect(assignments()).toEqual(before);
});
it('refuses existing default or mismatched-profile mounts instead of silently reusing them',()=>{
 provision();db.prepare('UPDATE assistant_assignments SET is_default=0 WHERE person_ref=?').run(entry.personRef);db.prepare('UPDATE assistant_assignments SET is_default=1 WHERE agent_ref=?').run(entry.agentRef);expect(()=>provision()).toThrow();
 db.prepare('UPDATE assistant_assignments SET is_default=0 WHERE agent_ref=?').run(entry.agentRef);
 const other=(db.prepare('SELECT provider_profile_ref ref FROM provider_profiles WHERE provider_profile_ref<>? LIMIT 1').get(entry.providerProfileRef) as {ref:string}).ref;
 db.prepare('UPDATE assistant_assignments SET provider_profile_ref=? WHERE agent_ref=?').run(other,entry.agentRef);expect(()=>provision()).toThrow();
});
it('rejects cross-member historic mounts without modifying either member',()=>{
 provision();const now=new Date().toISOString();
 db.prepare("INSERT INTO persons(person_ref,display_name,status,created_at,updated_at) VALUES('person:other','Other','active',?,?)").run(now,now);
 db.prepare("UPDATE assistant_assignments SET person_ref='person:other',status='ended' WHERE agent_ref=?").run(entry.agentRef);
 const before=assignments();expect(()=>provision()).toThrow();expect(assignments()).toEqual(before);
});

it('rolls back the mount if assignment version advancement fails',()=>{
 const before=assignments();
 db.exec("CREATE TRIGGER fail_provision_version BEFORE INSERT ON person_agent_assignment_versions BEGIN SELECT RAISE(ABORT,'injected failure'); END");
 expect(()=>provision()).toThrow('injected failure');expect(assignments()).toEqual(before);
});
it('refuses a non-Canvas registered service and unknown active-looking member refs',()=>{
 new FederationRepository(db).provisionService({serviceRef:'service:other',product:'me',token:'fixture-other-service-token-long-enough'});
 expect(()=>provisionDshMember(db,{directory:[entry],entry,serviceRef:'service:other'})).toThrow();
 const unknown={...entry,personRef:'person:missing'};
 expect(()=>provisionDshMember(db,{directory:[unknown],entry:unknown,serviceRef:'service:canvas'})).toThrow();
});
it('rejects a provider profile aliased by another runtime',()=>{
 const now=new Date().toISOString();db.prepare('INSERT INTO agents VALUES(?,?,?)').run('agent:dsh-alias','Alias',now);
 db.prepare('INSERT INTO agent_runtime_bindings VALUES(?,?,?,?,?)').run('agent:dsh-alias',entry.providerProfileRef,'active',now,now);
 expect(()=>provision()).toThrow();
});

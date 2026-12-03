import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {openGatewayDatabase} from '../src/database.js';
import {FamilyDomainRepository} from '../src/familyDomain.js';
import {FederationRepository} from '../src/federationRepository.js';

it('migrates a synthetic schema15 clone without reactivating assignment, rewriting identity or backfilling old invocation output',()=>{
 const dir=mkdtempSync(join(tmpdir(),'family-durable-v15-clone-'));const path=join(dir,'gateway.sqlite');
 let db=openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing',migrationLimit:15});
 try{
  const actor=new FamilyDomainRepository(db).initializeFamily({familyName:'Synthetic only',ownerName:'Synthetic owner',deviceName:'Synthetic device',deviceCredential:'synthetic-credential-with-at-least-32-characters'});
  const repository=new FederationRepository(db);const service={serviceRef:'service:canvas',product:'canvas' as const};
  repository.provisionService({...service,token:'synthetic-service-token-at-least-32-characters'});
  const context=repository.issueActorContext({service,entrySessionRef:actor.entries.admin.entrySessionRef,lifetimeSeconds:60});
  repository.claimInvocation({serviceRef:service.serviceRef,product:service.product,familyRef:actor.family.familyRef,personRef:actor.owner.personRef,actorContextRef:context.contextRef,agentRef:'agent:personal-assistant',localSessionRef:'local-session:old-accepted',invocationRef:'invocation:old-accepted',correlationRef:'correlation:old-accepted',requestSha256:'a'.repeat(64),timeoutMs:2000});
  db.prepare("UPDATE assistant_assignments SET status='ended'").run();
  const tables=['persons','family_memberships','assistant_assignments','agent_invocation_audit','federation_session_invocation_claims'];
  const before=tables.map(table=>db.prepare(`SELECT * FROM ${table}`).all());db.close();
  db=openGatewayDatabase(path,{intent:'migrate-create-or-existing'});
  expect(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toEqual({version:23});
  expect(tables.map(table=>db.prepare(`SELECT * FROM ${table}`).all())).toEqual(before);
  expect(db.prepare('SELECT * FROM federation_invocation_results').all()).toEqual([]);
  expect(db.pragma('quick_check',{simple:true})).toBe('ok');expect(db.pragma('foreign_key_check')).toEqual([]);
 }finally{db.close();rmSync(dir,{recursive:true,force:true});}
},30000);

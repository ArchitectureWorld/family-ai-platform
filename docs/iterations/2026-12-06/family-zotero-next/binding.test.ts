import {strict as assert} from "node:assert";
import {randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import Fastify from "fastify";
import {type GatewayDatabase,sha256} from "./gateway/database.js";
import {FamilyDomainRepository} from "./gateway/familyDomain.js";
import {EntrySessionAuthenticator,requireEntryRequestWithSession} from "./gateway/entrySessionAuth.js";
import {registerBoundResearchZotero} from "./bindResearchZotero.js";

test("real Family authentication routes two synthetic people independently; ACL denies with zero extra lookup", async () => {
  // Built-in SQLite fixture: real authentication SQL, not a mock actor.
  const db=new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE families(family_ref,display_name,status);
    CREATE TABLE persons(person_ref,display_name,status);
    CREATE TABLE family_memberships(family_ref,person_ref,family_role,status);
    CREATE TABLE managed_devices(device_ref,display_name,terminal_type,platform,status,credential_hash,created_at,updated_at);
    CREATE TABLE device_bindings(device_binding_ref,device_ref,owner_scope,family_ref,person_ref,status,bound_at);
    CREATE TABLE entry_bindings(entry_binding_ref,device_ref,family_ref,person_ref,audience,status,bound_at,last_used_at);
    CREATE TABLE entry_sessions(entry_session_ref,entry_binding_ref,token_hash,status,created_at,expires_at);
    CREATE TABLE family_manager_assignments(assignment_ref,family_ref,agent_ref,provider_profile_ref,status);
    CREATE TABLE assistant_assignments(assignment_ref,person_ref,agent_ref,provider_profile_ref,status,is_default,effective_from);
    CREATE TABLE agents(agent_ref,display_name);
    INSERT INTO families VALUES ('fixture-family','Fixture Family','active');
    INSERT INTO persons VALUES ('fixture-a','Fixture A','active'),('fixture-b','Fixture B','active');
    INSERT INTO family_memberships VALUES ('fixture-family','fixture-a','owner','active'),('fixture-family','fixture-b','adult','active');
  `);
  const gatewayDb=db as unknown as GatewayDatabase;
  const repo=new FamilyDomainRepository(gatewayDb);
  const family={family:{familyRef:"fixture-family"},owner:{personRef:"fixture-a"}};
  const other={personRef:"fixture-b"};
  const createEntry=(personRef:string,audience="personal")=>{
    const device="device:"+randomUUID(), binding="entry-binding:"+randomUUID(), session="entry-session:"+randomUUID(), token=randomUUID();
    const now=new Date().toISOString(), end=new Date(Date.now()+600_000).toISOString();
    db.prepare("INSERT INTO managed_devices (device_ref,display_name,terminal_type,platform,status,credential_hash,created_at,updated_at) VALUES (?, 'Fixture', 'web','test','active',?,?,?)").run(device,sha256(token),now,now);
    db.prepare("INSERT INTO device_bindings (device_binding_ref,device_ref,owner_scope,family_ref,person_ref,status,bound_at) VALUES (?,?,'person',?,?,'active',?)").run("device-binding:"+randomUUID(),device,family.family.familyRef,personRef,now);
    db.prepare("INSERT INTO entry_bindings (entry_binding_ref,device_ref,family_ref,person_ref,audience,status,bound_at) VALUES (?,?,?,?,?,'active',?)").run(binding,device,family.family.familyRef,personRef,audience,now);
    db.prepare("INSERT INTO entry_sessions (entry_session_ref,entry_binding_ref,token_hash,status,created_at,expires_at) VALUES (?,?,?,'active',?,?)").run(session,binding,sha256(token),now,end);
    return {entrySessionRef:session,token};
  };
  const a=createEntry(family.owner.personRef),b=createEntry(other.personRef),admin=createEntry(family.owner.personRef,"family_admin");
  const auth=new EntrySessionAuthenticator(gatewayDb,repo);
  const projectA=randomUUID(),projectB=randomUUID();
  const projectOwners=new Map([[projectA,family.owner.personRef],[projectB,other.personRef]]);
  const calls:string[]=[];
  const app=Fastify(), disabled=Fastify();
  let revoke=false;
  try {
    const send=(entry:typeof b,project:string,payload:object={query:"fixture"})=>app.inject({method:"POST",url:`/private/research/projects/${project}/zotero/search`,headers:{authorization:"Bearer "+entry.token,"x-entry-session-ref":entry.entrySessionRef},payload});
    registerBoundResearchZotero(app,{enabled:true,authenticator:auth,
      async readTrustedProject(workflowId) {
        const ownerPersonRef=projectOwners.get(workflowId);
        return ownerPersonRef ? {workflowId,ownerPersonRef,familyRef:family.family.familyRef,kind:"research",status:"active"} : null;
      },
      async lookupOwn(req) {
        const {context,entrySessionRef}=requireEntryRequestWithSession(req,auth,"personal");
        calls.push(context.person.personRef);
        if(revoke)db.prepare("UPDATE entry_sessions SET status = 'revoked' WHERE entry_session_ref = ?").run(entrySessionRef);
        const title=context.person.personRef===other.personRef?"Synthetic reference B":"Synthetic reference A";
        return {result:"ok",items:[{type:"journalArticle",title,privateField:"never returns"}]};
      }
    });
    const resultA=await send(a,projectA),resultB=await send(b,projectB);
    assert.equal(resultA.statusCode,200); assert.equal(resultB.statusCode,200);
    assert.equal(resultB.headers["cache-control"],"no-store");
    assert.deepEqual(resultA.json(),{state:"ready",items:[{type:"journalArticle",title:"Synthetic reference A"}]});
    assert.deepEqual(resultB.json(),{state:"ready",items:[{type:"journalArticle",title:"Synthetic reference B"}]});
    assert.equal((await send(a,projectB)).statusCode,404);
    assert.equal((await send(b,projectA)).statusCode,404);
    assert.equal((await send(admin,projectA)).statusCode,404);
    assert.equal((await send({...b,token:a.token},projectB)).statusCode,404);
    assert.equal((await send(b,projectB,{query:"fixture",personRef:family.owner.personRef})).statusCode,400);
    assert.equal((await send(a,randomUUID())).statusCode,404);
    assert.deepEqual(calls,[family.owner.personRef,other.personRef]);
    revoke=true;
    assert.deepEqual((await send(b,projectB)).json(),{state:"unavailable"});
    assert.equal((await send(b,projectB)).statusCode,404);
    assert.deepEqual(calls,[family.owner.personRef,other.personRef,other.personRef]);
    assert.equal(registerBoundResearchZotero(disabled,{enabled:true,authenticator:auth,async readTrustedProject(){throw Error("must not call");}}),false);
    assert.equal((await disabled.inject({method:"POST",url:`/private/research/projects/${projectA}/zotero/search`,payload:{query:"fixture"}})).statusCode,404);
  } finally {
    await app.close();await disabled.close();db.close();
  }
});

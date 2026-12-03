import {it,expect} from 'vitest';
import Database from 'better-sqlite3';
import {AgentManagementRepository} from '../src/agentManagement.js';
// Small relational fixture for capability boundaries, not evidence of V22 migration.
function fixture(){const db=new Database(':memory:');db.exec(`
CREATE TABLE provider_profiles(provider_profile_ref TEXT PRIMARY KEY,provider_kind TEXT CHECK(provider_kind IN ('hermes','dsh')));
CREATE TABLE agents(agent_ref TEXT PRIMARY KEY,display_name TEXT);
CREATE TABLE agent_runtime_bindings(agent_ref TEXT,provider_profile_ref TEXT,status TEXT);
CREATE TABLE assistant_assignments(assignment_ref TEXT,person_ref TEXT,agent_ref TEXT,provider_profile_ref TEXT,is_default INTEGER,status TEXT,effective_from TEXT);
CREATE TABLE persons(person_ref TEXT,status TEXT);
CREATE TABLE family_memberships(person_ref TEXT,family_ref TEXT,status TEXT);
INSERT INTO persons VALUES('person:one','active');INSERT INTO family_memberships VALUES('person:one','family:one','active');
INSERT INTO provider_profiles VALUES('provider-profile:dsh-one','dsh'),('provider-profile:hermes-one','hermes');
INSERT INTO agents VALUES('agent:dsh-one','DSH'),('agent:hermes-one','Hermes');
INSERT INTO agent_runtime_bindings VALUES('agent:dsh-one','provider-profile:dsh-one','active'),('agent:hermes-one','provider-profile:hermes-one','active');
INSERT INTO assistant_assignments VALUES('assignment:dsh','person:one','agent:dsh-one','provider-profile:dsh-one',0,'active','1'),('assignment:hermes','person:one','agent:hermes-one','provider-profile:hermes-one',1,'active','0');
`);return {db,repository:new AgentManagementRepository(db)}}
it('keeps DSH out of native chat choices but visible in assignment management for revocation',()=>{const {db,repository}=fixture();try{expect(repository.listCatalog().map(x=>x.agentRef)).toEqual(['agent:hermes-one']);expect(repository.listMemberMounts('family:one','person:one').mountedAgents.map(x=>x.agentRef)).toEqual(['agent:hermes-one']);expect(repository.listConfigurableMemberMounts('family:one','person:one').mountedAgents.map(x=>x.agentRef)).toEqual(['agent:hermes-one','agent:dsh-one']);}finally{db.close()}});
it('rejects native invocation and default selection without changing the existing Hermes assignment',()=>{const {db,repository}=fixture();try{expect(()=>repository.requireActiveMount('person:one','agent:dsh-one')).toThrow('Canvas');expect(()=>repository.setDefaultAgent({familyRef:'family:one',personRef:'person:one',agentRef:'agent:dsh-one'})).toThrow('Canvas');expect(repository.requireActiveMount('person:one','agent:hermes-one').agentRef).toBe('agent:hermes-one');expect(db.prepare('SELECT agent_ref FROM assistant_assignments WHERE is_default=1').get()).toEqual({agent_ref:'agent:hermes-one'});}finally{db.close()}});

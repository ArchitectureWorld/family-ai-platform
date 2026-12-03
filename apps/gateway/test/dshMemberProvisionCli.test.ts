import {afterEach,beforeEach,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
import {openGatewayDatabase} from '../src/database.js';import {FamilyDomainRepository} from '../src/familyDomain.js';import {FederationRepository} from '../src/federationRepository.js';import {AgentManagementRepository} from '../src/agentManagement.js';import {spawnLockedSource} from './helpers/launchLockedNode.js';
import Database from 'better-sqlite3';
const root=resolve(import.meta.dirname,'../../..');const target=join(root,'apps/gateway/src/provisionDshMemberCli.ts');let directory:string,databasePath:string,args:string[];
beforeEach(()=>{
 directory=mkdtempSync(join(tmpdir(),'dsh-cli-'));databasePath=join(directory,'gateway.sqlite');
 const db=openGatewayDatabase(databasePath,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'});
 try{const setup=new FamilyDomainRepository(db).initializeFamily({familyName:'Test',ownerName:'Owner',deviceName:'Device',deviceCredential:'fixture-device-token-long-enough'});
 const entry={serviceRef:'service:canvas',agentRef:'agent:dsh-cli',providerProfileRef:'provider-profile:dsh-cli',familyRef:setup.family.familyRef,personRef:setup.owner.personRef,displayName:'DSH'};
 new AgentManagementRepository(db).reconcileRuntimeCatalog([{...entry,providerKind:'dsh'}]);
 new FederationRepository(db).provisionService({serviceRef:'service:canvas',product:'canvas',token:'fixture-service-token-long-enough'});
 const path=join(directory,'directory.json');writeFileSync(path,JSON.stringify({agents:[entry]}),{mode:0o600});args=['--database',databasePath,'--directory-file',path,'--agent-ref',entry.agentRef,'--service-ref','service:canvas'];
 }finally{db.close();}
});
afterEach(()=>rmSync(directory,{recursive:true,force:true}));
const run=(extra:string[]=[])=>spawnLockedSource({root,role:'provision',databasePath,target,args:[...args,...extra],timeout:8000});
const grants=()=>{const db=new Database(databasePath,{readonly:true});try{return db.prepare("SELECT * FROM assistant_assignments ORDER BY assignment_ref").all();}finally{db.close();}};
it('refuses missing inherited lock and invalid arguments without changing database bytes',()=>{
 const before=readFileSync(databasePath);
 const absent=spawnSync(process.execPath,['--import','tsx',target,...args],{cwd:root,encoding:'utf8',timeout:8000,env:{...process.env,FAMILY_AI_GATEWAY_LOCK_ROLE:'',FAMILY_AI_GATEWAY_LOCK_DATABASE:''}});
 expect(absent.status).toBe(1);expect(absent.stderr).toBe('GATEWAY_DATABASE_LOCK_INVALID\n');expect(readFileSync(databasePath)).toEqual(before);
 const invalid=run(['--bad-flag']);expect(invalid.status).toBe(1);expect(invalid.stderr).toBe('DSH_PROVISION_ARGUMENTS_INVALID\n');expect(readFileSync(databasePath)).toEqual(before);
},30000);
it('defaults to preflight without grants; apply is explicit and idempotent',()=>{
 const before=grants();const dry=run();expect(dry.status,dry.stderr).toBe(0);expect(JSON.parse(dry.stdout).status).toBe('preflight');expect(grants()).toEqual(before);
 const applied=run(['--apply']);expect(applied.status,applied.stderr).toBe(0);expect(JSON.parse(applied.stdout).status).toBe('ready');const after=grants();expect(after.length).toBe(before.length+1);
 const repeated=run(['--apply']);expect(repeated.status,repeated.stderr).toBe(0);expect(grants()).toEqual(after);
},30000);
it('bad directory does not grant or migrate',()=>{
 const before=readFileSync(databasePath);writeFileSync(args[3]!,JSON.stringify({agents:[],token:'never-output'}));const bad=run(['--apply']);expect(bad.status).toBe(1);expect(bad.stderr).not.toContain('never-output');expect(readFileSync(databasePath)).toEqual(before);
},30000);
it('rejects unsupported schema without migration or database changes',()=>{
 const db=new Database(databasePath);db.exec('ALTER TABLE provider_profiles ADD COLUMN unexpected TEXT');db.close();
 const before=readFileSync(databasePath);const result=run(['--apply']);expect(result.status).toBe(1);expect(result.stderr).toContain('GATEWAY_DATABASE_SCHEMA_INVALID');expect(readFileSync(databasePath)).toEqual(before);
},30000);

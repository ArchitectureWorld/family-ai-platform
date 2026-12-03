import test,{before} from 'node:test';import {fileURLToPath} from 'node:url';import assert from 'node:assert/strict';import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {pathToFileURL} from 'node:url';import {createRequire} from 'node:module';import {spawnSync} from 'node:child_process';
// This module is imported by the existing script suite so package manifests stay
// byte-identical to the sealed dependency layer. Always test newly compiled code.
before(()=>{
 const root=fileURLToPath(new URL('../../../',import.meta.url));
 const built=spawnSync('npm',['run','build:gateway'],{cwd:root,encoding:'utf8',timeout:120000,maxBuffer:8*1024*1024});
 assert.ifError(built.error);assert.equal(built.status,0,built.stdout+'\n'+built.stderr);
});
test('official launcher compiled DSH provision preserves broker-first membership and scope',async()=>{
const root=fileURLToPath(new URL('../../../',import.meta.url));const load=n=>import(pathToFileURL(join(root,'apps/gateway/dist/'+n+'.js')));const require=createRequire(root+'/package.json');const Database=require('better-sqlite3');
const {openGatewayDatabase}=await load('database'),{FamilyDomainRepository}=await load('familyDomain'),{FederationRepository}=await load('federationRepository'),{AgentManagementRepository}=await load('agentManagement'),{buildProviderRuntime}=await load('config'),{buildGatewayApp}=await load('app'),{loadDshGatewayDirectory}=await load('dshGatewayStartup');
const dir=mkdtempSync(join(tmpdir(),'dsh-owner-sequence-')),path=join(dir,'gateway.sqlite');
try{
let db=openGatewayDatabase(path,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'});
const family=new FamilyDomainRepository(db).initializeFamily({familyName:'Synthetic',ownerName:'Owner',deviceName:'Device',deviceCredential:'synthetic-sequence-device-token'});
const member={familyRef:family.family.familyRef,personRef:family.owner.personRef};
const entry={...member,serviceRef:'service:canvas',agentRef:'agent:dsh-sequence',providerProfileRef:'provider-profile:dsh-sequence',displayName:'Synthetic DSH'};
const directory=join(dir,'directory.json');writeFileSync(directory,JSON.stringify({agents:[entry]}),{mode:0o600});
const management=new AgentManagementRepository(db);management.reconcileRuntimeCatalog(buildProviderRuntime({mode:'broker',socketPath:join(dir,'inert.sock'),dshAgents:[]}).agents);management.mountMemberAgent({...member,agentRef:'agent:hermes-zzh'});management.setDefaultAgent({...member,agentRef:'agent:hermes-zzh'});
const fed=new FederationRepository(db);for(const serviceRef of ['service:canvas','service:other'])fed.provisionService({serviceRef,product:'canvas',token:'synthetic-service-token-'+serviceRef});
const actor=fed.issueActorContext({service:{serviceRef:'service:canvas',product:'canvas'},entrySessionRef:family.entries.admin.entrySessionRef,lifetimeSeconds:60});
const other=fed.issueActorContext({service:{serviceRef:'service:other',product:'canvas'},entrySessionRef:family.entries.admin.entrySessionRef,lifetimeSeconds:60});
const second=new FamilyDomainRepository(db).createMember({familyRef:member.familyRef,displayName:'Other synthetic member',familyRole:'adult'});
management.mountMemberAgent({familyRef:member.familyRef,personRef:second.personRef,agentRef:'agent:hermes-zzh'});management.setDefaultAgent({familyRef:member.familyRef,personRef:second.personRef,agentRef:'agent:hermes-zzh'});
const defaults=db.prepare('SELECT * FROM assistant_assignments WHERE is_default=1').all();db.close();
function inspect(){const db=new Database(path);try{const repository=new FederationRepository(db,{dshAgents:[entry]});return {grants:db.prepare('SELECT * FROM assistant_assignments WHERE agent_ref=?').all(entry.agentRef),defaults:db.prepare('SELECT * FROM assistant_assignments WHERE is_default=1').all(),kind:db.prepare('SELECT provider_kind FROM provider_profiles WHERE provider_profile_ref=?').get(entry.providerProfileRef),visible:repository.listAuthorizedAgents(actor).filter(a=>a.agentRef===entry.agentRef).length,crossMember:repository.listAuthorizedAgents({...actor,personRef:second.personRef}).filter(a=>a.agentRef===entry.agentRef).length,other:repository.listAuthorizedAgents(other).filter(a=>a.agentRef===entry.agentRef).length};}finally{db.close();}}
function cli(extra=[],overrideArgs){return spawnSync('python3',['apps/gateway/runtime/gateway_lock_exec.py','--database',path,'--','node','apps/gateway/dist/provisionDshMemberCli.js',...(overrideArgs??['--database',path,'--directory-file',directory,'--agent-ref',entry.agentRef,'--service-ref','service:canvas']),...extra],{cwd:root,encoding:'utf8',timeout:15000});}
const unregistered=cli();assert.equal(unregistered.status,1);assert.match(unregistered.stderr,/DSH_MEMBER_PROVISION_[A-Z_]+/,'CLI must reject missing runtime itself, not fail launcher dispatch');
async function boot(){const runtime=buildProviderRuntime({mode:'broker',socketPath:join(dir,'inert.sock'),dshAgents:loadDshGatewayDirectory(directory)});assert(runtime.agents.some(a=>a.providerKind==='dsh'));const app=await buildGatewayApp({databasePath:path,databaseOpenRequest:{intent:'test-create-or-existing',simulate:'gateway-existing'},attachmentRoot:join(dir,'attachments'),mode:'production',deviceToken:'synthetic-sequence-device-token',adminWebEnabled:false,providerRouter:runtime.router,configuredAgentRuntimes:runtime.agents,authoritativeAgentRuntimeCatalog:runtime.authoritative,dshAgents:runtime.dshAgents});try{await app.ready();assert.equal((await app.inject({method:'GET',url:'/health'})).statusCode,200);}finally{await app.close();}}
await boot();let state=inspect();assert.deepEqual(state.kind,{provider_kind:'dsh'});assert.equal(state.grants.length,0);assert.equal(state.visible,0);assert.deepEqual(state.defaults,defaults);
const good=['--database',path,'--directory-file',directory,'--agent-ref',entry.agentRef,'--service-ref','service:canvas'];
for(const bad of [[...good,'--apply','--apply'],[...good,'--extra','value'],[...good,'--database',path],['--database',path+'.other',...good.slice(2)],[...good.slice(0,2),'--directory-file',directory,'--agent-ref',entry.agentRef,'--service-ref'],['--database',path,'--product','canvas','--credential-file',directory,'--service-ref','service:canvas']]){const rejected=cli([],bad);assert.equal(rejected.status,1);assert.match(rejected.stderr,/GATEWAY_DATABASE_LOCK_ARGUMENTS_INVALID/);assert.equal(inspect().grants.length,0);}
let p=cli();assert.equal(p.status,0,p.stderr);assert.equal(JSON.parse(p.stdout).status,'preflight');assert.equal(inspect().grants.length,0);
p=cli(['--apply']);assert.equal(p.status,0,p.stderr);assert.equal(JSON.parse(p.stdout).status,'ready');const first=inspect();assert.equal(first.grants.length,1);assert.equal(first.grants[0].is_default,0);assert.equal(first.visible,1);assert.equal(first.other,0);assert.equal(first.crossMember,0);assert.deepEqual(first.defaults,defaults);
p=cli(['--apply']);assert.equal(p.status,0,p.stderr);assert.deepEqual(inspect(),first);await boot();assert.deepEqual(inspect(),first);
console.log(JSON.stringify({status:'PASS',runtime:'genuine dsh via broker factory',beforeGrant:0,afterGrant:1,crossService:0,nonDefault:true,idempotent:true,restartPreserves:true,protectedCompiledCli:true,brokerInvocations:0,limit:'source app uses explicit test database intent, no socket listen; not image/live deployment'}));
}finally{rmSync(dir,{recursive:true,force:true});}

});

test('DSH launcher accepts only exact dedicated shapes and keeps existing command contracts',()=>{
 const root=fileURLToPath(new URL('../../../',import.meta.url));
 const code=`import importlib.util,sys
sys.dont_write_bytecode=True
spec=importlib.util.spec_from_file_location('launcher','apps/gateway/runtime/gateway_lock_exec.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
db='/private/gateway.sqlite'
good=['--database',db,'--directory-file','/private/dsh.json','--agent-ref','agent:dsh-owner','--service-ref','service:canvas']
for target in ['apps/gateway/dist/provisionDshMemberCli.js','dist/provisionDshMemberCli.js']:
 for args in [good,good+['--apply'],['--apply']+good]: assert m.command_role(['node',target]+args,db)=='provision'
 for args in [good+['--apply','--apply'],good+['--oops','x'],good+['--database',db],good[:-1],good[:3]+['relative']+good[4:],good[:5]+['agent:hermes-jarvis']+good[6:],good[:1]+['/other/db']+good[2:],['--database',db,'--product','canvas','--credential-file','/private/token','--service-ref','service:canvas']]:
  try:m.command_role(['node',target]+args,db)
  except m.LockFailure:pass
  else:raise AssertionError('accepted malformed DSH')
assert m.command_role(['node','apps/gateway/dist/provisionFederationService.js','--database',db,'--service-ref','service:canvas','--product','canvas','--credential-file','/private/token'],db)=='provision'
assert m.command_role(['node','apps/gateway/dist/adminOperatorCli.js','--database',db,'--entry','/private/entry'],db)=='provision'
assert m.command_role(['node','apps/gateway/dist/recoverGatewayDatabase.js','--database',db,'--action','recover'],db)=='recovery'
for target in ['apps/gateway/dist/provisionFederationService.js','apps/gateway/dist/adminOperatorCli.js','apps/gateway/dist/recoverGatewayDatabase.js','/app/apps/gateway/dist/provisionDshMemberCli.js']:
 try:m.command_role(['node',target]+good,db)
 except m.LockFailure:pass
 else:raise AssertionError('expanded unrelated command')
print('EXACT_COMMAND_CONTRACT_OK')`;
 const p=spawnSync('python3',['-c',code],{cwd:root,encoding:'utf8',timeout:5000});assert.equal(p.status,0,p.stderr);assert.match(p.stdout,/EXACT_COMMAND_CONTRACT_OK/);
});

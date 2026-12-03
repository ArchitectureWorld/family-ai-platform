import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {collectNetworkObservation,metadataDigest,DIGEST_CONTRACT,dockerReadOnly} from './runtime-stop-network-observation.mjs';
const hash=c=>c.repeat(64), now=Date.parse('2026-11-17T04:00:00.000Z');
const digest=(kind,value)=>createHash('sha256').update(JSON.stringify({contract:DIGEST_CONTRACT,kind,value})).digest('hex');
function fixture(){
 const network=hash('a'),target=hash('b'),proxy=hash('c');
 const mounts=[{type:'bind',source:'/private/runtime',destination:'/app/runtime',rw:true,propagation:'rprivate',name:''}];
 const container={id:target,image:'sha256:'+hash('d'),createdAt:'2026-11-16T00:00:00.000Z',project:'family',service:'gateway',configHash:hash('e'),state:{running:false,restarting:false,paused:false,dead:false,pid:0},networks:[{networkId:network,aliases:['gateway']}],publishedPorts:null,mounts};
 const proxyContainer={...structuredClone(container),id:proxy,service:'proxy',state:{running:true,restarting:false,paused:false,dead:false,pid:5},networks:[{networkId:network,aliases:['proxy']}],mounts:[]};
 const config=c=>digest('compose-label-metadata-v1',{image:c.image,project:c.project,service:c.service,configHash:c.configHash,publishedPorts:c.publishedPorts});
 const controller={kind:'docker-compose',projectName:'family',service:'gateway',containerId:target,imageId:container.image,createdAt:container.createdAt,configSha256:config(container),mountsSha256:digest('mount-projection-v1',mounts),networks:container.networks,publishedPorts:[]};
 const topology={kind:'docker-internal-network',networkId:network,proxyContainerId:proxy,proxyImageId:proxyContainer.image,proxyConfigSha256:config(proxyContainer),proxyNetworkIds:[network],targetService:'gateway',targetAlias:'gateway',targetPort:8080};
 const root={device:1,inode:2,uid:1000}, daemon=digest('daemon-id-v1','daemon-id');
 const evidence={manifestKind:'runtime-stop-evidence-v2',formatVersion:2,scope:'formal-production',phase:'prepare-backup',releaseId:'release-test',expectedPreflightSha256:hash('f'),capturedAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+100000).toISOString(),controller,daemonIdentitySha256:daemon,runtimeRoot:root,topology,controllerState:container.state};
 const input={evidence,expected:{scope:evidence.scope,phase:evidence.phase,releaseId:evidence.releaseId,preflightSha256:evidence.expectedPreflightSha256,expectedBind:null,controller,topology,runtimeRoot:root,daemonIdentitySha256:daemon},runtimeRootPath:'/private/runtime',digestContract:DIGEST_CONTRACT};
 const commands=[];
 const run=(kind,value)=>{commands.push([kind,value]);if(kind==='daemon')return 'daemon-id';if(kind==='targets')return [target];if(kind==='container')return structuredClone(value===target?container:proxyContainer);if(kind==='network')return {id:network,members:[target,proxy]};throw Error('unexpected');};
 return {input:structuredClone(input),container,proxyContainer,commands,run,options:{run,statRoot:()=>root,now:()=>now}};
}
test('versioned digest',()=>assert.equal(metadataDigest('daemon-id-v1','daemon-id'),digest('daemon-id-v1','daemon-id')));
test('real collection projection stays blocked for unseen config and route',()=>{const f=fixture(),r=collectNetworkObservation(f.input,f.options);assert.deepEqual(r.report.blockers,['FULL_CONFIGURATION_UNVERIFIED','PROXY_ROUTE_UNVERIFIED']);assert.equal(r.releaseReady,false);assert.equal(r.observation,null);assert.equal(r.report.deploymentAuthorized,false);assert.equal(r.metadata.targetContainerId,f.container.id);assert.ok(f.commands.length>=10);assert.ok(!JSON.stringify(r).includes('/private'));});
for(const [name,mutate,code] of [
 ['old digest',f=>f.input.digestContract='old','INPUT_INVALID'],
 ['invalid expiry',f=>f.input.evidence.expiresAt='garbage','INPUT_INVALID'],
 ['expired',f=>f.input.evidence.expiresAt=new Date(now).toISOString(),'EVIDENCE_EXPIRED'],
 ['expected mismatch',f=>f.input.expected=structuredClone({...f.input.expected,releaseId:'other-release'}),'AUTHORITY_MISMATCH'],
 ['extra secret',f=>f.input.secret='must-not-echo','INPUT_INVALID']
])test(name+' fails before commands',()=>{const f=fixture();mutate(f);const r=collectNetworkObservation(f.input,f.options);assert.ok(r.report.blockers.includes(code));assert.equal(f.commands.length,0);assert.ok(!JSON.stringify(r).includes('must-not-echo'));});
for(const [name,change,code] of [
 ['running',f=>f.container.state.running=true,'CONTROLLER_NOT_STOPPED'],
 ['mount drift',f=>f.container.mounts[0].source='/private/other','MOUNT_DRIFT'],
 ['proxy image',f=>f.proxyContainer.image='sha256:'+hash('1'),'PROXY_DRIFT'],
 ['alias owner',f=>f.proxyContainer.networks[0].aliases.push('gateway'),'ALIAS_OWNERSHIP_INVALID'],
 ['config drift',f=>f.container.configHash=hash('2'),'CONTROLLER_DRIFT']
])test(name+' blocks',()=>{const f=fixture();change(f);assert.ok(collectNetworkObservation(f.input,f.options).report.blockers.includes(code));});
test('duplicate project/service fails',()=>{const f=fixture();f.options.run=(k,v)=>k==='targets'?[f.container.id,f.proxyContainer.id]:f.run(k,v);assert.ok(collectNetworkObservation(f.input,f.options).report.blockers.includes('TARGET_NOT_UNIQUE'));});
test('observed drift fails',()=>{const f=fixture();let calls=0;f.options.run=(k,v)=>k==='daemon'?(++calls===1?'daemon-id':'changed'):f.run(k,v);assert.ok(collectNetworkObservation(f.input,f.options).report.blockers.includes('OBSERVATION_CHANGED'));});
test('command errors never leak stderr',()=>{const f=fixture();f.options.run=()=>{throw Error('SECRET_OUTPUT');};const r=collectNetworkObservation(f.input,f.options);assert.ok(r.report.blockers.includes('OBSERVATION_FAILED'));assert.ok(!JSON.stringify(r).includes('SECRET_OUTPUT'));});
test('stopped configured target need not retain an active network endpoint',()=>{const f=fixture();f.options.run=(k,v)=>k==='network'?{id:'a'.repeat(64),members:[f.proxyContainer.id]}:f.run(k,v);assert.deepEqual(collectNetworkObservation(f.input,f.options).report.blockers,['FULL_CONFIGURATION_UNVERIFIED','PROXY_ROUTE_UNVERIFIED']);});
test('running proxy missing active endpoint fails closed',()=>{const f=fixture();f.options.run=(k,v)=>k==='network'?{id:'a'.repeat(64),members:[f.container.id]}:f.run(k,v);assert.ok(collectNetworkObservation(f.input,f.options).report.blockers.includes('NETWORK_MEMBERSHIP_INVALID'));});
test('unrecognized commands rejected before spawning',()=>assert.throws(()=>dockerReadOnly('exec',['secret']),/COMMAND_INVALID/));

test('fixed runner never reads Env/full Config/full Labels and bounds process',()=>{
 const calls=[];
 const execute=(file,args,options)=>{calls.push({file,args,options});return args.includes('ps')?'b'.repeat(64)+'\n':args.includes('info')?'"daemon"':'{}';};
 dockerReadOnly('daemon',undefined,execute);dockerReadOnly('targets',{project:'family',service:'gateway'},execute);dockerReadOnly('container',hash('b'),execute);dockerReadOnly('network',hash('a'),execute);
 assert.equal(calls.length,4);
 for(const c of calls){assert.equal(c.file,'/usr/bin/docker');assert.equal(c.options.shell,false);assert.equal(c.options.timeout,1500);assert.equal(c.options.maxBuffer,65536);assert.equal(c.options.killSignal,'SIGKILL');assert.deepEqual(Object.keys(c.options.env).sort(),['LANG','LC_ALL','PATH']);assert.ok(c.args.includes('unix:///var/run/docker.sock'));const f=c.args.join(' ');assert.ok(!f.includes('.Config.Env'));assert.ok(!f.includes('json .Config.Labels'));assert.ok(!f.includes('json .Config}}'));}
});
test('runner masks stderr/timeout/malformed JSON and oversized stdout',()=>{for(const execute of [()=>{throw Error('secret STDERR');},()=>'{bad SECRET',()=> 'x'.repeat(65537)])assert.throws(()=>dockerReadOnly('daemon',undefined,execute),/^Error: OBSERVATION_FAILED$/);});
test('command identifier injection rejected before execute',()=>{for(const [k,v] of [['container','b;stop'],['network','-a'],['targets',{project:'family',service:'gateway',command:'stop'}],['daemon','extra']])assert.throws(()=>dockerReadOnly(k,v,()=>assert.fail('must not execute')),/COMMAND_INVALID/);});
test('root identity drift blocks',()=>{const f=fixture();f.options.statRoot=()=>({device:1,inode:3,uid:1000});assert.ok(collectNetworkObservation(f.input,f.options).report.blockers.includes('RUNTIME_ROOT_DRIFT'));});
test('future evidence rejected before collection',()=>{const f=fixture();f.input.evidence.capturedAt=new Date(now+6000).toISOString();assert.deepEqual(collectNetworkObservation(f.input,f.options).report.blockers,['EVIDENCE_FUTURE']);assert.equal(f.commands.length,0);});
test('unknown/secret projected container fields rejected without echo',()=>{const f=fixture();f.container.Env=['SECRET'];const r=collectNetworkObservation(f.input,f.options);assert.deepEqual(r.report.blockers,['OBSERVATION_INVALID']);assert.ok(!JSON.stringify(r).includes('SECRET'));});
test('member bound rejects truncation rather than silently continuing',()=>{const f=fixture();f.options.run=(k,v)=>k==='network'?{id:hash('a'),members:Array(33).fill(hash('b'))}:f.run(k,v);assert.ok(collectNetworkObservation(f.input,f.options).report.blockers.includes('NETWORK_MEMBERSHIP_INVALID'));});
test('CLI invalid args and malformed input do not invoke Docker',()=>{for(const [args,input] of [[['--stop'], ''],[[], '{SECRET']]){try{execFileSync(process.execPath,['scripts/runtime-stop-network-observation.mjs',...args],{input,encoding:'utf8'});assert.fail('exit2 expected');}catch(e){assert.equal(e.status,2);const r=JSON.parse(e.stdout);assert.equal(r.releaseReady,false);assert.equal(r.metadata,null);assert.ok(!e.stdout.includes('SECRET'));assert.equal(e.stderr,'');}}});
test('import has no side effects',()=>{const out=execFileSync(process.execPath,['--input-type=module','-e',"import './scripts/runtime-stop-network-observation.mjs'; console.log('imported')"],{encoding:'utf8'});assert.equal(out,'imported\n');});
test('evidence expiring during collection blocks with no stale metadata',()=>{const f=fixture();let calls=0;f.options.now=()=>++calls===1?now:now+100001;const r=collectNetworkObservation(f.input,f.options);assert.ok(r.report.blockers.includes('EVIDENCE_EXPIRED'));assert.equal(r.metadata,null);});
test('self-consistent but invalid topology binding rejected before Docker',()=>{const f=fixture();f.input.evidence.topology.targetService='different';f.input.expected.topology.targetService='different';const r=collectNetworkObservation(f.input,f.options);assert.deepEqual(r.report.blockers,['INPUT_INVALID']);assert.equal(f.commands.length,0);});

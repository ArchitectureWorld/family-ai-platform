import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateReleaseEvidence } from './release-readonly-policy.mjs';

const now = Date.parse('2026-11-17T12:00:00Z');
const hex = c => c.repeat(64);
function fixture(kind = 'internal-network') {
  const runtime = { project:'family-fixture', service:'family', containerId:hex('a'), imageId:'sha256:'+hex('b'), revision:'c'.repeat(40), startedAt:'2026-11-17T11:00:00Z', configDigest:hex('d'), mountsDigest:hex('e'), networks:[{id:hex('f'), aliases:['family']} ] };
  const topology = kind === 'internal-network' ? {kind, networkId:hex('f'), proxyContainerId:hex('1'), proxyImageId:'sha256:'+hex('2'), proxyConfigDigest:hex('3'), proxyNetworkIds:[hex('f')], targetService:'family', targetAlias:'family', targetPort:8790} : {kind, host:'127.0.0.1', port:8790};
  const change = {path:'apps/gateway/src/providerCosts.ts', beforeBlob:null, afterBlob:'4'.repeat(40), beforeMode:null, afterMode:'100644'};
  return {version:1, kind:'family-release-readonly-evidence', capturedAt:new Date(now).toISOString(), expected:{runtime,topology}, observed:{targets:[structuredClone(runtime)],topology:structuredClone(topology)}, candidate:{baseRevision:runtime.revision,sourceRevision:'5'.repeat(40),imageId:'sha256:'+hex('6'),manifestSha256:hex('7'),observedManifestSha256:hex('7'),archiveSha256:hex('8'),observedArchiveSha256:hex('8'),schemaHead:22,clientDatabaseVersion:2,changes:[change]},policy:{schemaHead:22,clientDatabaseVersion:2,allowedChanges:[structuredClone(change)]}};
}
function check(change, code) {const f=fixture();change(f);const r=evaluateReleaseEvidence(f,now);assert.equal(r.status,'blocked');assert.ok(r.blockers.includes(code),JSON.stringify(r));return r;}
for(const kind of ['internal-network','host-loopback']) test('accepts consistent '+kind+' only as unverified offline evidence',()=>{const r=evaluateReleaseEvidence(fixture(kind),now);assert.equal(r.status,'consistent');assert.equal(r.topology,kind);assert.equal(r.liveVerified,false);assert.equal(r.deploymentAuthorized,false);assert.deepEqual(r.releaseGates,{R1:false,R2:false,R3:false});});
test('rejects missing input and unknown schema',()=>{for(const v of [null,[],{}, {version:2}])assert.equal(evaluateReleaseEvidence(v,now).status,'blocked');});
test('rejects stale evidence',()=>check(f=>f.capturedAt=new Date(now-300001).toISOString(),'EVIDENCE_EXPIRED'));
test('rejects future evidence',()=>check(f=>f.capturedAt=new Date(now+5001).toISOString(),'EVIDENCE_FUTURE'));
test('rejects invalid clock and timestamp',()=>{assert.equal(evaluateReleaseEvidence(fixture(),NaN).status,'blocked');check(f=>f.capturedAt='yesterday','INPUT_INVALID');});
test('rejects duplicate target',()=>check(f=>f.observed.targets.push(structuredClone(f.observed.targets[0])),'TARGET_NOT_UNIQUE'));
for(const key of ['containerId','imageId','revision','startedAt','mountsDigest','configDigest','project','service'])test('rejects drift in '+key,()=>check(f=>{f.observed.targets[0][key]=key==='imageId'?'sha256:'+hex('9'):key==='revision'?'9'.repeat(40):key==='startedAt'?'2026-11-17T10:00:00Z':key==='project'||key==='service'?'different':hex('9');},'RUNTIME_DRIFT'));
test('rejects network identity drift',()=>check(f=>f.observed.targets[0].networks[0].id=hex('9'),'RUNTIME_DRIFT'));
test('rejects alias drift',()=>check(f=>f.observed.targets[0].networks[0].aliases=['different'],'RUNTIME_DRIFT'));
test('rejects proxy drift',()=>check(f=>f.observed.topology.proxyConfigDigest=hex('9'),'TOPOLOGY_DRIFT'));
test('rejects self-consistent wrong proxy target binding',()=>check(f=>{f.expected.topology.targetAlias='missing';f.observed.topology.targetAlias='missing';},'TOPOLOGY_BINDING_INVALID'));
test('rejects host publication beyond loopback',()=>{const f=fixture('host-loopback');f.observed.topology.host='0.0.0.0';assert.equal(evaluateReleaseEvidence(f,now).status,'blocked');});
test('rejects absent/unknown topology details',()=>check(f=>delete f.observed.topology.proxyImageId,'INPUT_INVALID'));
test('rejects mismatched candidate base',()=>check(f=>f.candidate.baseRevision='9'.repeat(40),'BASE_MISMATCH'));
test('rejects no-op source',()=>check(f=>f.candidate.sourceRevision=f.candidate.baseRevision,'CANDIDATE_INVALID'));
for(const key of ['observedManifestSha256','observedArchiveSha256'])test('rejects artifact declaration drift '+key,()=>check(f=>f.candidate[key]=hex('9'),'ARTIFACT_MISMATCH'));
test('rejects capability drift',()=>check(f=>f.candidate.schemaHead=23,'CAPABILITY_MISMATCH'));
test('rejects unapproved change',()=>check(f=>f.candidate.changes[0].path='apps/gateway/src/app.ts','CHANGESET_MISMATCH'));
test('rejects changed blob despite approved path',()=>check(f=>f.candidate.changes[0].afterBlob='9'.repeat(40),'CHANGESET_MISMATCH'));
test('rejects duplicate changed path',()=>check(f=>f.candidate.changes.push(structuredClone(f.candidate.changes[0])),'INPUT_INVALID'));
test('rejects empty change set',()=>check(f=>f.candidate.changes=[],'INPUT_INVALID'));
for(const path of ['../escape','/absolute','.env','secrets/key.txt','data/gateway.sqlite','keys/a.pem','a/../b','a//b'])test('rejects unsafe path '+path,()=>check(f=>{f.candidate.changes[0].path=path;f.policy.allowedChanges[0].path=path;},'INPUT_INVALID'));
test('rejects symlink/submodule modes',()=>{for(const mode of ['120000','160000'])check(f=>f.candidate.changes[0].afterMode=mode,'INPUT_INVALID');});
test('rejects inconsistent added/deleted Git records',()=>check(f=>f.candidate.changes[0].beforeMode='100644','INPUT_INVALID'));
test('does not echo unknown secret values or field names',()=>{const r=check(f=>f.observed.targets[0].Env=['MY_SECRET=private-value-canary'],'INPUT_INVALID');assert.doesNotMatch(JSON.stringify(r),/MY_SECRET|private-value|Env/);});
test('does not echo secret strings placed in allowed labels',()=>{const f=fixture();f.expected.runtime.project='private-value-canary';const r=evaluateReleaseEvidence(f,now);assert.doesNotMatch(JSON.stringify(r),/private-value-canary/);});
test('normalizes network and alias ordering without permitting duplicates',()=>{const f=fixture();f.expected.runtime.networks[0].aliases=['family','family-admin'];f.observed.targets[0].networks[0].aliases=['family-admin','family'];assert.equal(evaluateReleaseEvidence(f,now).status,'consistent');f.observed.targets[0].networks[0].aliases.push('family');assert.equal(evaluateReleaseEvidence(f,now).status,'blocked');});
const cli=fileURLToPath(new URL('./release-readonly-policy.mjs',import.meta.url));
const run=(input,args=[])=>spawnSync(process.execPath,[cli,...args],{input,encoding:'utf8',timeout:5000,maxBuffer:2*1024*1024});
test('CLI reports offline consistent JSON with no authority',()=>{const f=fixture();f.capturedAt=new Date().toISOString();const r=run(JSON.stringify(f));assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).liveVerified,false);assert.equal(r.stderr,'');});
test('CLI rejects all action/command arguments without echo',()=>{for(const a of [['--execute'],['docker','stop','private-name'],['--input','/private/path']]){const r=run('',a);assert.equal(r.status,2);assert.deepEqual(JSON.parse(r.stdout).blockers,['CLI_ARGUMENTS_INVALID']);assert.doesNotMatch(r.stdout+r.stderr,/private-name|private\/path/);}});
test('CLI rejects malformed/oversized input without echo',()=>{for(const input of ['{"private":"canary"', 'x'.repeat(1024*1024+1)]){const r=run(input);assert.equal(r.status,2);assert.doesNotMatch(r.stdout+r.stderr,/canary|xxxxxxxx/);assert.equal(JSON.parse(r.stdout).status,'blocked');}});
test('accepts exact timestamp tolerance boundaries',()=>{for(const delta of [-300000,5000]){const f=fixture();f.capturedAt=new Date(now+delta).toISOString();assert.equal(evaluateReleaseEvidence(f,now).status,'consistent');}});
test('rejects absent target',()=>check(f=>f.observed.targets=[],'TARGET_NOT_UNIQUE'));
test('rejects duplicate network identities',()=>check(f=>f.observed.targets[0].networks.push(structuredClone(f.observed.targets[0].networks[0])),'INPUT_INVALID'));
test('rejects extra unused allowlist entries',()=>check(f=>f.policy.allowedChanges.push({...f.policy.allowedChanges[0],path:'apps/gateway/src/app.ts'}),'CHANGESET_MISMATCH'));
test('rejects candidate image identical to current',()=>check(f=>f.candidate.imageId=f.expected.runtime.imageId,'CANDIDATE_INVALID'));
test('rejects secret-shaped file basenames even when explicitly allowed',()=>{for(const p of ['secrets.yaml','config/credentials.txt','.envrc'])check(f=>{f.candidate.changes[0].path=p;f.policy.allowedChanges[0].path=p;},'INPUT_INVALID');});
test('CLI rejects stale evidence',()=>{const f=fixture();f.capturedAt=new Date(Date.now()-301000).toISOString();const r=run(JSON.stringify(f));assert.equal(r.status,2);assert.ok(JSON.parse(r.stdout).blockers.includes('EVIDENCE_EXPIRED'));});

test('rejects internal proxy detached from target network',()=>check(f=>{f.expected.topology.proxyNetworkIds=[hex('9')];f.observed.topology.proxyNetworkIds=[hex('9')];},'TOPOLOGY_BINDING_INVALID'));
test('rejects impossible future runtime start',()=>check(f=>{f.expected.runtime.startedAt='2026-11-18T12:00:00Z';f.observed.targets[0].startedAt=f.expected.runtime.startedAt;},'RUNTIME_TIME_INVALID'));

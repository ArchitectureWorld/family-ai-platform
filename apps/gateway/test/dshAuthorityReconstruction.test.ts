/** Synthetic regression coverage for reconstructed 153266f source. No provider calls or credentials. */
import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DshInvocationAuthority, type DshAuthoritySubject, type DshModelApproval } from '../src/dshInvocationAuthority.js';
import { DshCentralModels, DSH_CENTRAL_SOURCE, validateDshCentralRuntimeConfiguration, type CentralMember } from '../src/dshCentralModels.js';
import { buildDshAuthorityVerifier, startDshAuthorityVerifier } from '../src/dshInvocationTransport.js';

const subject: DshAuthoritySubject = {familyRef:'family:synthetic', personRef:'person:alice', serviceRef:'service:canvas', product:'canvas', agentRef:'agent:dsh-alice', instanceRef:'instance:alice', nativePort:32581, proxyPort:32591};
const approval: DshModelApproval = {subject, providerProfileRef:'provider-profile:dsh-alice', routeRef:DSH_CENTRAL_SOURCE.routeRef, credentialRef:DSH_CENTRAL_SOURCE.credentialRef, model:DSH_CENTRAL_SOURCE.model, billingRef:DSH_CENTRAL_SOURCE.billingRef, version:1};
const query = {invocationRef:'invocation:synthetic',requestSha256:'a'.repeat(64)};
const clock = Date.parse('2026-11-18T00:00:00Z');
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true}); });
function issue(authority: DshInvocationAuthority, checkCurrent = () => {}) { return authority.issue({subject,providerProfileRef:approval.providerProfileRef,...query,expiresAt:new Date(clock+120000).toISOString(),checkCurrent}); }
function authorityFixture() { let now=clock; const authority=new DshInvocationAuthority({approvals:[approval],now:()=>now}); return {authority,setNow:(value:number)=>{now=value;}}; }
function centralFixture() {
 const root=mkdtempSync(join(tmpdir(),'family-central-reconstruction-')); roots.push(root);chmodSync(root,0o700);
 const config=validateDshCentralRuntimeConfiguration({familyRef:subject.familyRef,metadataPath:join(root,'metadata.json'),socketPath:join(root,'authority.sock'),bindings:[{subject,providerProfileRef:approval.providerProfileRef}]});
 let members:CentralMember[]=[{personRef:subject.personRef,displayName:'Alice',familyRole:'member'}];
 const central=new DshCentralModels(config,()=>members);
 return {central,config,setMembers:(value:CentralMember[])=>{members=value;}};
}

describe('reconstructed invocation authority',()=>{
 it('defaults denied and only resolves the approved member/profile',()=>{
  expect(()=>new DshInvocationAuthority().resolve(subject,approval.providerProfileRef)).toThrow('DSH_MODEL_AUTHORIZATION_UNCONFIGURED');
  const {authority}=authorityFixture();
  for(const mismatch of [{personRef:'person:bob'},{familyRef:'family:other'},{agentRef:'agent:dsh-bob'},{serviceRef:'service:other'}]) expect(()=>authority.resolve({...subject,...mismatch},approval.providerProfileRef)).toThrow('DSH_MODEL_AUTHORIZATION_UNCONFIGURED');
  expect(()=>authority.resolve(subject,'provider-profile:other')).toThrow();
  const clone=authority.resolve(subject,approval.providerProfileRef);clone.subject.personRef='person:mutated';expect(authority.resolve(subject,approval.providerProfileRef).subject.personRef).toBe(subject.personRef);
 });
 it('binds proof to exact request and instance, enforces expiry, and does not expose token in verification',()=>{
  const {authority,setNow}=authorityFixture(); const proof=issue(authority);
  expect(proof.expiresAt).toBe(new Date(clock+60000).toISOString());
  expect(authority.verify(proof.token,query)).toMatchObject({authorized:true,subject,model:approval.model,version:1});
  expect(authority.verify(proof.token,query)).not.toHaveProperty('token');
  expect(()=>authority.issue({subject:{...subject,instanceRef:'instance:other'},providerProfileRef:approval.providerProfileRef,...query,expiresAt:proof.expiresAt,checkCurrent:()=>{}})).toThrow('DSH_INVOCATION_AUTHORITY_DENIED');
  setNow(clock+60000);expect(()=>authority.verify(proof.token,query)).toThrow('DSH_INVOCATION_AUTHORITY_DENIED');
 });
 it('revokes mismatched request proofs permanently and validates current identity on every verify',()=>{
  const {authority}=authorityFixture(); const proof=issue(authority);
  expect(()=>authority.verify(proof.token,{...query,requestSha256:'b'.repeat(64)})).toThrow('DSH_INVOCATION_AUTHORITY_DENIED');
  expect(()=>authority.verify(proof.token,query)).toThrow('DSH_INVOCATION_AUTHORITY_DENIED');
  let active=true;const next=issue(authority,()=>{if(!active)throw Error('synthetic-revoked');});active=false;
  expect(()=>authority.verify(next.token,query)).toThrow('DSH_INVOCATION_AUTHORITY_DENIED');active=true;
  expect(()=>authority.verify(next.token,query)).toThrow('DSH_INVOCATION_AUTHORITY_DENIED');
 });
 it('invalidates existing proofs when model approval changes or is removed',()=>{
  const {authority}=authorityFixture();const proof=issue(authority);authority.replaceApprovals([{...approval,version:2}]);
  expect(()=>authority.verify(proof.token,query)).toThrow();const next=issue(authority);authority.revoke(next.token);expect(()=>authority.verify(next.token,query)).toThrow();
  const last=issue(authority);authority.close();expect(()=>authority.verify(last.token,query)).toThrow();
 });
 it('rejects duplicate member scope and conflicting ports, and fails closed on approval source errors',()=>{
  expect(()=>new DshInvocationAuthority({approvals:[approval,approval]})).toThrow('DSH_MODEL_APPROVAL_INVALID');
  expect(()=>new DshInvocationAuthority({approvals:[approval,{...approval,subject:{...subject,personRef:'person:bob',agentRef:'agent:dsh-bob',instanceRef:'instance:bob'}}]})).toThrow('DSH_MODEL_APPROVAL_INVALID');
  let available=true;const authority=new DshInvocationAuthority({now:()=>clock,approvalProvider:()=>{if(!available)throw Error('synthetic-source-down');return [approval];}});
  const proof=issue(authority);available=false;expect(()=>authority.verify(proof.token,query)).toThrow('DSH_INVOCATION_AUTHORITY_DENIED');available=true;
  expect(()=>authority.verify(proof.token,query)).toThrow('DSH_INVOCATION_AUTHORITY_DENIED');
 });
});

describe('reconstructed central model metadata',()=>{
 it('starts disabled, persists revisioned grants, and refreshes approvals against current membership',()=>{
  const {central,config,setMembers}=centralFixture();expect(central.view(subject.familyRef)).toMatchObject({enabled:false,revision:0});expect(central.approvals()).toEqual([]);
  expect(central.update(subject.familyRef,{expectedRevision:0,enabled:true,personRefs:[subject.personRef]})).toMatchObject({enabled:true,revision:1});
  expect(central.approvals()).toEqual([approval]);expect(JSON.parse(readFileSync(config.metadataPath,'utf8'))).toMatchObject({revision:1,enabled:true});expect(existsSync(config.metadataPath+'.lock')).toBe(false);
  setMembers([]);expect(central.approvals()).toEqual([]);
 });
 it('rejects wrong family and invalid members without writing metadata',()=>{
  const {central,config}=centralFixture();expect(()=>central.view('family:other')).toThrow('当前家庭无权');
  expect(()=>central.update('family:other',{expectedRevision:0,enabled:true,personRefs:[]})).toThrow('当前家庭无权');
  expect(()=>central.update(subject.familyRef,{expectedRevision:0,enabled:true,personRefs:['person:bob']})).toThrow('只能授权');
  expect(()=>central.update(subject.familyRef,{expectedRevision:0,enabled:true,personRefs:[subject.personRef,subject.personRef]})).toThrow('成员列表不能重复');
  expect(existsSync(config.metadataPath)).toBe(false);expect(existsSync(config.metadataPath+'.lock')).toBe(false);
 });
 it('rejects stale revisions and preserves committed metadata',()=>{
  const {central,config}=centralFixture();central.update(subject.familyRef,{expectedRevision:0,enabled:true,personRefs:[subject.personRef]});const before=readFileSync(config.metadataPath,'utf8');
  expect(()=>central.update(subject.familyRef,{expectedRevision:0,enabled:false,personRefs:[]})).toThrow('配置已变化');expect(readFileSync(config.metadataPath,'utf8')).toBe(before);expect(existsSync(config.metadataPath+'.lock')).toBe(false);
  central.update(subject.familyRef,{expectedRevision:1,enabled:false,personRefs:[]});expect(central.approvals()).toEqual([]);expect(central.view(subject.familyRef).revision).toBe(2);
 });
 it('fails closed on a pre-existing update fence and insecure metadata mode',()=>{
  const {central,config}=centralFixture();writeFileSync(config.metadataPath+'.lock','synthetic fence',{mode:0o600});
  expect(()=>central.approvals()).toThrow('DSH_CENTRAL_UPDATE_UNKNOWN');expect(()=>central.update(subject.familyRef,{expectedRevision:0,enabled:true,personRefs:[]})).toThrow('配置正在更新');
  expect(readFileSync(config.metadataPath+'.lock','utf8')).toBe('synthetic fence');
  rmSync(config.metadataPath+'.lock');central.update(subject.familyRef,{expectedRevision:0,enabled:true,personRefs:[subject.personRef]});chmodSync(config.metadataPath,0o644);expect(()=>central.approvals()).toThrow('DSH_CENTRAL_FILE_INVALID');
 });
 it('rejects duplicate instance, foreign family, and conflicting configuration paths',()=>{
  const {config}=centralFixture();expect(()=>validateDshCentralRuntimeConfiguration({...config,bindings:[...config.bindings,...config.bindings]})).toThrow('DSH_CENTRAL_BINDING_INVALID');
  expect(()=>validateDshCentralRuntimeConfiguration({...config,familyRef:'family:other'})).toThrow('DSH_CENTRAL_BINDING_INVALID');
  expect(()=>validateDshCentralRuntimeConfiguration({...config,socketPath:config.metadataPath})).toThrow('DSH_CENTRAL_PATH_INVALID');
 });
});

describe('reconstructed private authority transport',()=>{
 it('verifies synthetic bearer proof and returns only registered route references',async()=>{
  const {authority}=authorityFixture();const proof=issue(authority);const app=buildDshAuthorityVerifier(authority);
  try {
   const headers={authorization:`Bearer ${proof.token}`};const verified=await app.inject({method:'POST',url:'/internal/dsh-invocation/verify',headers,payload:query});expect(verified.statusCode).toBe(200);expect(verified.headers['cache-control']).toBe('no-store');expect(verified.json()).toMatchObject({authorized:true,subject});
   const registry=await app.inject({method:'POST',url:'/internal/dsh-invocation/registry',headers,payload:query});expect(registry.statusCode).toBe(200);expect(registry.json()).toMatchObject({version:1,assignment:{subject},credentials:[{credentialRef:approval.credentialRef,adapterRef:'adapter:existing-sensenova-service'}]});expect(registry.body).not.toContain(proof.token);
  } finally {await app.close();}
 });
 it('rejects missing/malformed authentication and wrong request without exposing details',async()=>{
  const {authority}=authorityFixture();const proof=issue(authority);const app=buildDshAuthorityVerifier(authority);
  try {
   for(const authorization of ['', 'Bearer not-a-token',`Basic ${proof.token}`]){const res=await app.inject({method:'POST',url:'/internal/dsh-invocation/verify',headers:{authorization},payload:query});expect(res.statusCode).toBe(403);expect(res.json()).toEqual({error:'DSH_INVOCATION_AUTHORITY_DENIED'});}
   const res=await app.inject({method:'POST',url:'/internal/dsh-invocation/verify',headers:{authorization:`Bearer ${proof.token}`},payload:{...query,invocationRef:'invocation:foreign'}});expect(res.statusCode).toBe(403);
  } finally {await app.close();}
 });
 it('rejects registry requests for non-central sources even when proof is otherwise valid',async()=>{
  const authority=new DshInvocationAuthority({approvals:[{...approval,routeRef:'route:synthetic-other'}],now:()=>clock});const proof=issue(authority);const app=buildDshAuthorityVerifier(authority);
  try {const res=await app.inject({method:'POST',url:'/internal/dsh-invocation/registry',headers:{authorization:`Bearer ${proof.token}`},payload:query});expect(res.statusCode).toBe(403);}finally{await app.close();}
 });
 it('rejects relative socket paths before opening a listener',async()=>{await expect(startDshAuthorityVerifier(authorityFixture().authority,'relative.sock')).rejects.toThrow('DSH_AUTHORITY_SOCKET_INVALID');});
});

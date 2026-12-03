import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {registerHooks} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

// Run the exact production file on Node with type stripping, without a build
// or third-party deps. Only bridge its TypeScript-emitted relative suffixes.
const sourceRoot = new URL('../apps/gateway/src/',import.meta.url).href;
const hook=registerHooks({resolve(specifier,context,next){
  if(context.parentURL===sourceRoot+'adminPasswordRecovery.ts' &&
     ['./gatewayDomainError.js','./adminPasswordResetBoundary.js'].includes(specifier)){
    return next(specifier.slice(0,-3)+'.ts',context);
  }
  return next(specifier,context);
}});
const {issueAdminPasswordReset,completeAdminPasswordReset,issueAdminPasswordRecovery,completeAdminPasswordRecovery}=await import('../apps/gateway/src/adminPasswordRecovery.ts');
hook.deregister();
const origin='https://10.80.110.84:18444';
const owner={origin,personRef:'person:synthetic',familyRef:'family:synthetic',deviceRef:'device:synthetic',entryBindingRef:'entry-binding:synthetic',entrySessionRef:'entry-session:synthetic'};
const verification={method:'verified-private-contact',reference:'verification:synthetic',personRef:owner.personRef};
const oldFingerprint='12'.repeat(32);
const noAccess={code:'ADMIN_RECOVERY_INVALID'};
const t0=Date.parse('2026-11-21T08:00:00Z');
async function issue(t) {
  const root=await mkdtemp(join(tmpdir(),'family-reset-state-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const path=join(root,'reset.json'),args={path,owner,verification,credentialFingerprint:oldFingerprint,now:()=>new Date(t0)};
  const {url}=await issueAdminPasswordReset(args);
  const token=new URL(url).hash.slice(1);
  assert.match(url,/\/admin\/reset-password\/#/);
  const input={path,token,requestOrigin:origin,now:args.now,operator:async()=>owner,credentialFingerprint:()=>oldFingerprint,complete:async()=>7};
  return {path,input,args,read:async()=>JSON.parse(await readFile(path,'utf8'))};
}
test('reset refuses replay and concurrent duplication; stores no raw token',async t=>{
  const {input,path,read}=await issue(t);
  assert.ok(!(await readFile(path,'utf8')).includes(input.token));
  let count=0;
  const submit=()=>completeAdminPasswordReset({...input,complete:async()=>++count});
  const results=await Promise.allSettled([submit(),submit()]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(count,1);
  await assert.rejects(submit(),noAccess);
  assert.equal((await read()).status,'consumed');
});
test('wrong route cannot spend reset or first-setup credentials',async t=>{
  const {input,args,path,read}=await issue(t);
  await assert.rejects(completeAdminPasswordRecovery({...input,configured:()=>false}),noAccess);
  assert.equal((await read()).status,'ready');
  const firstPath=path+'.first',first=await issueAdminPasswordRecovery({...args,path:firstPath});
  await assert.rejects(completeAdminPasswordReset({...input,path:firstPath,token:new URL(first.url).hash.slice(1)}),noAccess);
});
test('wrong origin does not spend attempts; changing credential burns an otherwise valid token',async t=>{
  const {input,read}=await issue(t);
  await assert.rejects(completeAdminPasswordReset({...input,requestOrigin:'https://10.1.1.1'}),noAccess);
  assert.equal((await read()).failedAttempts,0);
  await assert.rejects(completeAdminPasswordReset({...input,credentialFingerprint:()=>'cd'.repeat(32)}),noAccess);
  await assert.rejects(completeAdminPasswordReset(input),noAccess);
  assert.equal((await read()).status,'consumed');
});
test('five wrong attempts lock; five-minute boundary expires',async t=>{
  const {input,read}=await issue(t);
  for(let n=0;n<5;n++)await assert.rejects(completeAdminPasswordReset({...input,token:'x'.repeat(43)}),noAccess);
  assert.equal((await read()).status,'locked');
  await assert.rejects(completeAdminPasswordReset(input),noAccess);
  const another=await issue(t);
  await assert.rejects(completeAdminPasswordReset({...another.input,now:()=>new Date(t0+300000)}),noAccess);
  assert.equal((await another.read()).status,'expired');
});

import {afterEach,beforeEach,expect,test} from 'vitest';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {adminPasswordRecoveryPath,adminPasswordResetPath,completeAdminPasswordReset,issueAdminPasswordReset} from '../src/adminPasswordRecovery.js';

const origin='https://10.80.1.44',now=()=>new Date('2026-11-21T00:01:00Z');
const owner={origin,familyRef:'family:sample',personRef:'person:sample',deviceRef:'device:sample',entryBindingRef:'entry-binding:sample',entrySessionRef:'entry-session:sample'};
const verification={method:'verified-private-contact' as const,reference:'verification:sample',personRef:owner.personRef};
const first='a'.repeat(64),next='b'.repeat(64);
let root:string;
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'admin-reset-test-'));});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});

async function fixture(){
 const activation=join(root,'activate'),path=adminPasswordResetPath(activation);
 const issued=await issueAdminPasswordReset({path,owner,verification,credentialFingerprint:first,now});
 const token=new URL(issued.url).hash.slice(1);
 return {activation,path,token,args:{path,token,requestOrigin:origin,now,operator:async()=>owner,credentialFingerprint:()=>first,complete:async()=>true}};
}
test('password reset is separate, stores token fingerprint only and can be used once',async()=>{
 const {activation,path,token,args}=await fixture();
 expect(path).not.toBe(adminPasswordRecoveryPath(activation));
 const record=JSON.parse(await readFile(path,'utf8'));
 expect(record.purpose).toBe('admin-password-reset');
 expect(record.credentialFingerprint).toBe(first);
 expect(JSON.stringify(record)).not.toContain(token);
 expect(await completeAdminPasswordReset(args)).toBe(true);
 await expect(completeAdminPasswordReset(args)).rejects.toMatchObject({code:'ADMIN_RECOVERY_INVALID'});
});
test('wrong origin cannot use token and a changed password fingerprint consumes token without completing',async()=>{
 const {args}=await fixture();
 await expect(completeAdminPasswordReset({...args,requestOrigin:'https://10.2.2.2'})).rejects.toMatchObject({code:'ADMIN_RECOVERY_INVALID'});
 await expect(completeAdminPasswordReset({...args,credentialFingerprint:()=>next,complete:async()=>{throw new Error('must not call')}})).rejects.toMatchObject({code:'ADMIN_RECOVERY_INVALID'});
 await expect(completeAdminPasswordReset(args)).rejects.toMatchObject({code:'ADMIN_RECOVERY_INVALID'});
});
test('five bad submissions lock the token; the five minute boundary expires',async()=>{
 const {args}=await fixture();
 for(let attempt=0;attempt<5;attempt++)await expect(completeAdminPasswordReset({...args,token:'x'.repeat(43)})).rejects.toMatchObject({code:'ADMIN_RECOVERY_INVALID'});
 await expect(completeAdminPasswordReset(args)).rejects.toMatchObject({code:'ADMIN_RECOVERY_INVALID'});
 const path=join(root,'expire'),issued=await issueAdminPasswordReset({path,owner,verification,credentialFingerprint:first,now});
 await expect(completeAdminPasswordReset({...args,path,token:new URL(issued.url).hash.slice(1),now:()=>new Date('2026-11-21T00:06:00Z')})).rejects.toMatchObject({code:'ADMIN_RECOVERY_INVALID'});
});
test('only one concurrent request reaches mutation and reset does not accept public origin',async()=>{
 const {args,path}=await fixture();
 const results=await Promise.allSettled([completeAdminPasswordReset(args),completeAdminPasswordReset(args)]);
 expect(results.filter(value=>value.status==='fulfilled')).toHaveLength(1);
 await expect(issueAdminPasswordReset({path,owner:{...owner,origin:'https://example.invalid'},verification,credentialFingerprint:first,now})).rejects.toThrow();
});

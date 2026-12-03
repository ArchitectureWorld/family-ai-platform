import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isPrivateResetIngress} from '../apps/gateway/src/adminPasswordResetBoundary.ts';
const origin='https://10.80.110.84:18444';
const marker='de'.repeat(32);
const headers={host:'10.80.110.84:18444',origin,'sec-fetch-site':'same-origin','x-family-ai-lan-reset':marker};
test('accepts only the configured private ingress and matching TLS origin',()=>{
  assert.equal(isPrivateResetIngress(origin,marker,'POST',headers),true);
  assert.equal(isPrivateResetIngress(origin,marker,'GET',{host:headers.host,'x-family-ai-lan-reset':marker}),true);
});
test('fails closed when disabled or request lacks trusted ingress marker',()=>{
  for(const m of [undefined,'','xy'.repeat(32),'ab'.repeat(32)])assert.equal(isPrivateResetIngress(origin,m,'POST',headers),false);
  for(const h of [undefined,['spoof',marker],marker.toUpperCase()])assert.equal(isPrivateResetIngress(origin,marker,'POST',{...headers,'x-family-ai-lan-reset':h}),false);
});
test('rejects the public and mesh hostname even if proxy marker exists',()=>{
  for(const host of ['10.80.1.3:18444','yr-ai.iepose.cn','127.0.0.1:18444','10.80.110.84:18445']){
    assert.equal(isPrivateResetIngress(origin,marker,'GET',{...headers,host}),false);
  }
  for(const url of ['https://10.80.1.3:18444','https://yr-ai.iepose.cn','http://10.80.110.84:18444','https://127.0.0.1:18444','https://10.80.110.84:18444/path']){
    assert.equal(isPrivateResetIngress(url,marker,'GET',{...headers,host:new URL(url).host}),false);
  }
});
test('rejects foreign Origin, missing Origin, wrong Sec-Fetch-Site and methods',()=>{
  for(const h of [{origin:undefined},{origin:'https://example.com'},{'sec-fetch-site':'cross-site'},{'sec-fetch-site':undefined}])
    assert.equal(isPrivateResetIngress(origin,marker,'POST',{...headers,...h}),false);
  assert.equal(isPrivateResetIngress(origin,marker,'PUT',headers),false);
});
test('protected marker rejects absent file, wide permissions, links and malformed input',async t=>{
  const {mkdtemp,rm,writeFile,chmod,symlink,link}=await import('node:fs/promises');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const {readPrivateResetMarker}=await import('../apps/gateway/src/adminPasswordResetBoundary.ts');
  const dir=await mkdtemp(join(tmpdir(),'family-reset-marker-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const base=join(dir,'activate'),file=base+'.lan-reset-ingress';
  assert.equal(await readPrivateResetMarker(base),undefined);
  await writeFile(file,marker+'\n',{mode:0o600});
  assert.equal(await readPrivateResetMarker(base),marker);
  await link(file,file+'.other');
  assert.equal(await readPrivateResetMarker(base),undefined);
  await rm(file+'.other');
  await chmod(file,0o644);
  assert.equal(await readPrivateResetMarker(base),undefined);
  await chmod(file,0o600);
  await writeFile(file,marker+'\r\n');
  assert.equal(await readPrivateResetMarker(base),undefined);
  await rm(file);
  await writeFile(file+'.other',marker,{mode:0o600});
  await symlink(file+'.other',file);
  assert.equal(await readPrivateResetMarker(base),undefined);
});

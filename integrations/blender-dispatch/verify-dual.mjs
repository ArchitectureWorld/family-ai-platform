import assert from 'node:assert/strict';
import {spawnIsolatedGateway} from './isolated-gateway.mjs';
import {rm} from 'node:fs/promises';
const boot=await spawnIsolatedGateway({dual:true,listen:false});
const [steward,target,peer]=boot.profiles;
const api=async(method,url,token,payload,other={})=>boot.app.inject({method,url,headers:{authorization:'Bearer '+token,...other},payload});
const admin=(body,entry=boot.admin)=>api(body?'POST':'GET','/api/v1/admin/dispatch-pilot'+(body?'/publish':''),entry.token,body,{'x-entry-session-ref':entry.entrySessionRef});
const post=(area,token,body)=>api('POST','/api/v1/dispatch-pilot/'+area,token,body);
const submit=async(p,requestId)=>{ const r=await post('submit',p.token,{requestId});assert.equal(r.statusCode,200);return r.json();};
try{
 assert.equal((await admin({expected:0,mode:'route'},boot.personal)).statusCode,403);
 assert.equal((await admin({expected:0,mode:'route'})).statusCode,200);
 assert.equal((await post('worker/heartbeat',boot.workerToken,{ready:true})).statusCode,200);
 assert.equal((await post('worker/claim',target.token,{})).statusCode,403);
 assert.equal((await post('submit',boot.workerToken,{requestId:'worker-denied'})).statusCode,403);
 assert.equal((await post('submit',target.token,{requestId:'spoofed-identity',profile:'nsy'})).statusCode,400);
 const first=await submit(target,'duplicate-across-origins');
 const firstPeer=await submit(peer,'duplicate-across-origins');
 assert.notEqual(first.id,firstPeer.id);
 assert.equal((await (await post('worker/claim',boot.workerToken,{})).json()).job.id,first.id);
 assert.equal((await api('GET','/api/v1/dispatch-pilot/jobs/'+first.id,peer.token)).statusCode,404);
 assert.equal((await admin({expected:1,mode:'pause',scope:{kind:'profile',gateway:'personal',profile:'invalid'}})).statusCode,400);
 assert.equal((await admin({expected:1,mode:'pause',scope:{kind:'profile',gateway:target.gateway,profile:target.profile}})).statusCode,200);
 for(const p of [steward,target,peer]){
  const j=await submit(p,'after-scoped-pause');assert.equal(j.gateway,p.gateway);assert.equal(j.profile,p.profile);assert.equal(j.ruleVersion,2);
  assert.equal(j.state,p===target?'waiting':'queued');assert.equal(j.matchedScope,p===target?'profile':'global');
 }
 assert.equal((await api('GET','/api/v1/dispatch-pilot/jobs/'+first.id,target.token)).json().state,'running');
 assert.equal((await api('GET','/api/v1/dispatch-pilot/jobs/'+firstPeer.id,peer.token)).json().state,'queued');
 let state=(await admin()).json();assert.equal(state.observations.filter(x=>x.version===2).length,3);
 assert.ok(state.profiles.every(x=>!('token' in x)));
 assert.equal((await admin({expected:2,restore:1})).statusCode,200);
 assert.equal((await submit(target,'after-scoped-rollback')).state,'queued');
 console.log('PASS two gateway identities and three profiles: scoped pause/rollback, peer safety, auth, idempotency and ack');
}finally{await boot.app.close();await rm(boot.runtime,{recursive:true,force:true});}

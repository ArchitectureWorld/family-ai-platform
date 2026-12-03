import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import Fastify from 'fastify';
import {createBlenderDispatch} from '../dist/blenderDispatchPilot.mjs';
import {registerBlenderDispatchRoutes} from '../dist/blenderDispatchRoutes.mjs';
test('named personal credential cannot spoof or inspect another profile, and panel scopes apply without restart',async()=>{
 const db=new DatabaseSync(':memory:'),app=Fastify();
 const p=createBlenderDispatch(db,{family:'isolated'});
 const crew=[{gateway:'family',profile:'zhuning',label:'家庭管家',token:'A'.repeat(43)},{gateway:'personal',profile:'zzh',label:'助理甲',token:'B'.repeat(43)},{gateway:'personal',profile:'nsy',label:'助理乙',token:'C'.repeat(43)}];
 const workerToken='W'.repeat(43),rootSecret='R'.repeat(43);
 registerBlenderDispatchRoutes(app,{service:p,hermesToken:'L'.repeat(43),hermesProfiles:crew,workerToken,admin:r=>r.headers.authorization==='Bearer '+rootSecret?'owner':null});
 const dispatch='/api/v1/dispatch-pilot', admin='/api/v1/admin/dispatch-pilot';
 const api=(method,url,token,payload)=>app.inject({method,url,payload,headers:{authorization:'Bearer '+token}});
 const post=(base,route,t,body)=>api('POST',base+route,t,body);
 const policy=(expected,mode,scope)=>post(admin,'/publish',rootSecret,{expected,mode,...(scope?{scope}:{})});
 try{
  assert.equal((await post(admin,'/publish',crew[0].token,{expected:0,mode:'route'})).statusCode,403);
  assert.equal((await post(dispatch,'/submit',crew[1].token,{requestId:'fake-prof-test',profile:'nsy'})).statusCode,400);
  assert.equal((await policy(0,'route')).statusCode,200);
  assert.equal((await post(dispatch,'/worker/heartbeat',workerToken,{ready:true})).statusCode,200);
  assert.equal((await post(dispatch,'/worker/claim',crew[0].token,{})).statusCode,403);
  assert.equal((await post(dispatch,'/submit','L'.repeat(43),{requestId:'legacy-off-test'})).statusCode,403);
  const job=await post(dispatch,'/submit',crew[1].token,{requestId:'test-original'});
  assert.equal(job.json().profile,'zzh');assert.equal(job.json().state,'queued');
  assert.equal((await api('GET',dispatch+'/jobs/'+job.json().id,crew[2].token)).statusCode,404);
  assert.equal((await policy(1,'pause',{kind:'gateway',gateway:'not-listed'})).statusCode,400);
  assert.equal((await policy(1,'pause',{kind:'profile',gateway:'personal',profile:'zzh'})).statusCode,200);
  for(const [i,a] of crew.entries()){
   const res=await post(dispatch,'/submit',a.token,{requestId:'same-id-next'});
   assert.equal(res.statusCode,200);assert.equal(res.json().ruleVersion,2);
   assert.equal(res.json().state,i===1?'waiting':'queued');
  }
  assert.equal((await policy(2,'pause',{kind:'gateway',gateway:'personal'})).statusCode,200);
  assert.equal((await policy(3,'route',{kind:'profile',gateway:'personal',profile:'zzh'})).statusCode,200);
  const scope=await post(dispatch,'/submit',crew[1].token,{requestId:'profile-wins-test'});assert.equal(scope.json().state,'queued');assert.equal(scope.json().matchedScope,'profile');
  const waiting=await post(dispatch,'/submit',crew[2].token,{requestId:'peer-waits-test'});assert.equal(waiting.json().state,'waiting');assert.equal(waiting.json().matchedScope,'gateway');
  const state=await api('GET',admin,rootSecret);assert.equal(state.json().profiles.length,3);assert.ok(state.json().profiles.every(x=>!x.token));
  assert.equal((await post(admin,'/publish',rootSecret,{expected:4,restore:1})).statusCode,200);
  assert.equal((await post(dispatch,'/submit',crew[2].token,{requestId:'peer-back-test'})).json().state,'queued');
 }finally{await app.close();db.close();}
});

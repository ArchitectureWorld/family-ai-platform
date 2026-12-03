import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { createBlenderDispatch } from "../src/blenderDispatchPilot.mts";
import { registerBlenderDispatchRoutes } from "../src/blenderDispatchRoutes.mts";

test("separate actors and fixed task; no shell, input paths, or cross-scope API access", async () => {
 const app=Fastify(),db=new DatabaseSync(":memory:");
 const token=(x)=>x.repeat(43);
 const service=createBlenderDispatch(db,{family:"family:test"});
 registerBlenderDispatchRoutes(app,{service,hermesToken:token("h"),workerToken:token("w"),
  admin: req=>req.headers.authorization==="Bearer test-admin"?"person:owner":null});
 const send=(method,path,bearer,payload)=>app.inject({method,url:"/api/v1/"+path,headers:{authorization:"Bearer "+bearer},payload});
 try {
  assert.equal((await send("GET","admin/dispatch-pilot",token("h"))).statusCode,403);
  assert.equal((await send("POST","dispatch-pilot/submit",token("w"),{requestId:"fixed-acceptance-01"})).statusCode,403);
  assert.equal((await send("POST","admin/dispatch-pilot/publish","test-admin",{expected:0,mode:"route"})).statusCode,200);
  assert.equal((await send("POST","dispatch-pilot/worker/heartbeat",token("w"),{ready:true})).statusCode,200);
  assert.equal((await send("POST","dispatch-pilot/submit",token("h"),{requestId:"fixed-acceptance-01",command:"unexpected"})).statusCode,400);
  const j=(await send("POST","dispatch-pilot/submit",token("h"),{requestId:"fixed-acceptance-01"})).json();
  assert.equal(j.state,"queued");
  const claim=(await send("POST","dispatch-pilot/worker/claim",token("w"),{})).json().job;
  assert.equal(claim.id,j.id);
  assert.equal((await send("POST","dispatch-pilot/worker/finish",token("w"),{id:j.id,lease:claim.lease,result:{ok:true,bytes:0,objects:1,sha256:"f".repeat(64),version:"5.3.0"}})).statusCode,400);
  const view=(await send("GET","admin/dispatch-pilot","test-admin")).json();
  assert.equal(view.hermesVersion,1);
  assert.equal(view.jobs[0].state,"running");
  assert(!Object.hasOwn(view.jobs[0],"lease"));
 } finally {await app.close();db.close();}
});

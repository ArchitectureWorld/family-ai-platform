// Standalone harness for exact production route/service source, on one real target computer.
// It does not replace the Family AI Gateway or a deployed Hermes instance.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { resolve, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import Fastify from "fastify";
import { createBlenderDispatch } from "../../apps/gateway/src/blenderDispatchPilot.mts";
import { registerBlenderDispatchRoutes } from "../../apps/gateway/src/blenderDispatchRoutes.mts";

async function main() {
const [blender,root,probeRoot]=process.argv.slice(2);
if(!blender||!root||!probeRoot||hostname()!=="pc")throw new Error("Expected exact blender-linux and private test root");
const artifactRoot=join(resolve(root),"artifacts");
mkdirSync(artifactRoot,{mode:0o700});
const db=new DatabaseSync(join(root,"pilot.sqlite"));
const app=Fastify();
const token=()=>randomBytes(32).toString("base64url");
const hermesToken=token(),workerToken=token(),adminToken=token();
const pilot=createBlenderDispatch(db,{family:"family:acceptance"});
registerBlenderDispatchRoutes(app,{service:pilot,hermesToken,workerToken,
 admin:req=>req.headers.authorization===`Bearer ${adminToken}`?"person:acceptance":null});
const url=await app.listen({host:"127.0.0.1",port:0});
const api=async(path,body,credential=adminToken)=>{
 const r=await fetch(url+"/api/v1/"+path,{
  headers:{authorization:`Bearer ${credential}`,"content-type":"application/json"},
  ...(body===undefined?{}:{method:"POST",body:JSON.stringify(body)})});
 if(!r.ok)throw new Error("Unexpected route status "+r.status);
 return r.json();
};
const env=(key,value)=>({PATH:"/usr/bin:/bin",PYTHONDONTWRITEBYTECODE:"1",FAMILY_DISPATCH_TEST_MODE:"isolated-loopback",FAMILY_DISPATCH_URL:url,[key]:value});
function run(args,env){
 return new Promise((ok,fail)=>{
  const p=spawn("python3",args,{env,stdio:["ignore","pipe","pipe"]});let out="";
  p.stdout.on("data",c=>{out+=c;});p.stderr.resume();
  const timer=setTimeout(()=>p.kill("SIGTERM"),95_000);
  p.on("error",fail);p.on("close",code=>{clearTimeout(timer);if(code===0)ok(out.trim());else fail(new Error("Pilot subprocess failed "+code));});
 });
}
const worker=()=>run([join(probeRoot,"worker/worker.py"),"--blender",blender,"--output",artifactRoot,"--once"],env("FAMILY_DISPATCH_WORKER_TOKEN",workerToken));
const submit=async(id)=>JSON.parse(await run(["-c",`
import sys
sys.path.insert(0,sys.argv[1])
import family_blender_dispatch as plugin
print(plugin.submit({"request_id":sys.argv[2]}))
`,join(probeRoot,"hermes"),id],env("FAMILY_DISPATCH_HERMES_TOKEN",hermesToken)));
try {
 await worker();
 assert.equal((await api("admin/dispatch-pilot/publish",{expected:0,mode:"route"})).version,1);
 const first=await submit("real-blender-acceptance-01");
 assert.equal(first.ruleVersion,1);assert.equal(first.state,"queued");
 await worker();
 const saved=await api("dispatch-pilot/jobs/"+first.id,undefined,hermesToken);
 assert.equal(saved.state,"completed");assert.equal(saved.result.version,"5.3.0");
 const v2=await api("admin/dispatch-pilot/publish",{expected:1,mode:"pause"});
 assert.equal(v2.version,2);
 assert.equal((await api("admin/dispatch-pilot")).hermesVersion,1);
 const second=await submit("real-blender-acceptance-02");
 assert.equal(second.ruleVersion,2);assert.equal(second.reason,"rule-paused");assert.equal(second.state,"waiting");await worker();
 assert.deepEqual(readdirSync(artifactRoot),[first.id]);
 assert.equal((await api("admin/dispatch-pilot")).hermesVersion,2);
 const v3=await api("admin/dispatch-pilot/publish",{expected:2,restore:1});
 assert.equal(v3.version,3);
 const third=await submit("real-blender-acceptance-03");
 assert.equal(third.ruleVersion,3);await worker();
 const restored=await api("dispatch-pilot/jobs/"+third.id,undefined,hermesToken);
 assert.equal(restored.state,"completed");
 const view=await api("admin/dispatch-pilot");
 assert.equal(view.hermesVersion,3);assert.equal(view.jobs.length,3);
 console.log(JSON.stringify({host:hostname(),first:{rule:saved.ruleVersion,state:saved.state,result:saved.result,id:saved.id},paused:{rule:second.ruleVersion,state:second.state,reason:second.reason},rollback:{rule:restored.ruleVersion,state:restored.state,result:restored.result},firstFile:join(artifactRoot,saved.id,"acceptance.blend")}));
} finally {await app.close();db.close();}

}
await main();

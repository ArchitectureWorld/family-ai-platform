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
const people=[{gateway:"family",profile:"zhuning",label:"家庭管家",token:token()},{gateway:"personal",profile:"zzh",label:"助理甲",token:token()},{gateway:"personal",profile:"nsy",label:"助理乙",token:token()}];
const pilot=createBlenderDispatch(db,{family:"family:acceptance"});
registerBlenderDispatchRoutes(app,{service:pilot,hermesToken,workerToken,hermesProfiles:people,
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
const submit=async(id,principal)=>JSON.parse(await run(["-c",`
import sys
sys.path.insert(0,sys.argv[1])
import family_blender_dispatch as plugin
print(plugin.submit({"request_id":sys.argv[2]}))
`,join(probeRoot,"hermes"),id],env("FAMILY_DISPATCH_HERMES_TOKEN",principal.token)));
try {
 await worker();
 await api("admin/dispatch-pilot/publish",{expected:0,mode:"route"});
 const first=[];
 for(const principal of people){
  const j=await submit("real-dual-v1-common",principal);assert.equal(j.state,"queued");assert.equal(j.profile,principal.profile);
  await worker();
  const r=await api("dispatch-pilot/jobs/"+j.id,undefined,principal.token);
  assert.equal(r.state,"completed");assert.equal(r.result.objects,1);first.push(r);
 }
 await api("admin/dispatch-pilot/publish",{expected:1,mode:"pause",scope:{kind:"profile",gateway:"personal",profile:"zzh"}});
 const second=[];
 for(const principal of people){
  const j=await submit("real-dual-v2-common",principal);
  if(principal.profile==="zzh"){assert.equal(j.state,"waiting");assert.equal(j.matchedScope,"profile");assert.equal(j.reason,"rule-paused");}
  else{assert.equal(j.state,"queued");assert.equal(j.matchedScope,"global");}
  await worker();
  const r=await api("dispatch-pilot/jobs/"+j.id,undefined,principal.token);
  assert.equal(r.state,principal.profile==="zzh"?"waiting":"completed");second.push(r);
 }
 assert.equal(readdirSync(artifactRoot).length,5);
 await api("admin/dispatch-pilot/publish",{expected:2,restore:1});
 const back=await submit("real-dual-v3-reset",people[1]);assert.equal(back.state,"queued");
 await worker();
 const restored=await api("dispatch-pilot/jobs/"+back.id,undefined,people[1].token);assert.equal(restored.state,"completed");
 const safe=j=>({profile:j.profile,rule:j.ruleVersion,scope:j.matchedScope,status:j.state,id:j.id,hash:j.result?.sha256});
 console.log(JSON.stringify({host:hostname(),first:first.map(safe),scoped:second.map(safe),rolledBack:safe(restored)}));
} finally {await app.close();db.close();}

}
await main();

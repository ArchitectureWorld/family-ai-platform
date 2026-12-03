// Only a disposable synthetic family. No runtime path supplied by caller.
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { buildGatewayApp } from "../../apps/gateway/dist/app.js";

export async function spawnIsolatedGateway({dual=false,listen=true}={}) {
 const runtime=mkdtempSync(join(tmpdir(),"family-blender-pilot-"));
 chmodSync(runtime,0o700);
 const token=()=>randomBytes(32).toString("base64url");
 const deviceToken=token(),hermesToken=token(),workerToken=token();
 const profiles=dual?[
  {gateway:"family",profile:"zhuning",label:"家庭管家",token:token()},
  {gateway:"personal",profile:"zzh",label:"助理甲",token:token()},
  {gateway:"personal",profile:"nsy",label:"助理乙",token:token()},
 ]:undefined;
 const mode="development";
 const opts={mode,databasePath:join(runtime,"gateway.sqlite"),deviceToken,
   databaseOpenRequest:{intent:"test-create-or-existing",simulate:"migrate-create-or-existing"}};
 const seed=await buildGatewayApp(opts);
 let auth;
 try {
  const r=await seed.inject({method:"POST",url:"/api/v1/onboarding/family",
   headers:{authorization:`Bearer ${deviceToken}`,"x-device-ref":"device:test"},
   payload:{familyName:"Blender 验收家庭",ownerName:"验收管理员",deviceName:"验收浏览器"}});
  if(r.statusCode!==201)throw new Error("Could not initialize synthetic pilot family: "+r.statusCode);
  auth=r.json();
 } finally { await seed.close(); }
 const app=await buildGatewayApp({...opts,blenderDispatchPilot:{
   familyRef:auth.family.familyRef,hermesToken,workerToken,...(profiles?{hermesProfiles:profiles}:{})}});
 const url=listen?await app.listen({host:"127.0.0.1",port:0}):null;
 return {app,url,admin:auth.entries.admin,personal:auth.entries.personal,hermesToken,workerToken,profiles,runtime};
}

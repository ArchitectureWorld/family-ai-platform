import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { createBlenderDispatch, DispatchOrigin } from "./blenderDispatchPilot.mjs";

const version=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const requestId=z.string().regex(/^[a-z0-9][a-z0-9-]{7,63}$/);
const identity=z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);
const dispatchScope=z.discriminatedUnion("kind",[
 z.object({kind:z.literal("gateway"),gateway:identity}).strict(),
 z.object({kind:z.literal("profile"),gateway:identity,profile:identity}).strict()
]);
const publish=z.union([
 z.object({expected:version,mode:z.enum(["route","pause"])}).strict(),
 z.object({expected:version,restore:version.min(1)}).strict(),
 z.object({expected:version,scope:dispatchScope,mode:z.enum(["route","pause"])}).strict(),
 z.object({expected:version,scope:dispatchScope,inherit:z.literal(true)}).strict()
]);
const id=z.uuid();
const validResult=z.discriminatedUnion("ok",[
 z.object({ok:z.literal(true),sha256:z.string().regex(/^[a-f0-9]{64}$/),bytes:z.number().int().positive().max(10_000_000),objects:z.literal(1),version:z.string().regex(/^\d+\.\d+\.\d+$/)}).strict(),
 z.object({ok:z.literal(false)}).strict()
]);
const prefix="/api/v1/dispatch-pilot";
const adminPrefix="/api/v1/admin/dispatch-pilot";
const secret=z.string().regex(/^[A-Za-z0-9_-]{43,128}$/);
const digest=(s:string)=>createHash("sha256").update(s).digest();
class PilotError extends Error {
 readonly statusCode:number; readonly code:string;
 constructor(statusCode:number,code:string) { super(code); this.statusCode=statusCode; this.code=code; }
}
function parse<T>(schema:z.ZodType<T>,data:unknown):T {
 const r=schema.safeParse(data);
 if(!r.success)throw new PilotError(400,"BLENDER_PILOT_INVALID_REQUEST");
 return r.data;
}

export function registerBlenderDispatchRoutes(app:FastifyInstance,input:{
 service: ReturnType<typeof createBlenderDispatch>;
 hermesToken:string;
 hermesProfiles?:Array<DispatchOrigin&{token:string;label:string}>;
 workerToken:string;
 admin:(request:FastifyRequest)=>string|null;
}):void {
 const {service}=input;
 if(!secret.safeParse(input.hermesToken).success||!secret.safeParse(input.workerToken).success||input.hermesToken===input.workerToken)throw new Error("BLENDER_PILOT_INVALID_ROLE_CREDENTIALS");
 const profiles=input.hermesProfiles??[{gateway:"legacy",profile:"legacy",label:"Hermes",token:input.hermesToken}];
 const pairs=new Set(profiles.map(p=>JSON.stringify([p.gateway,p.profile])));
 if(!profiles.length||profiles.length>24||pairs.size!==profiles.length||new Set([input.workerToken,...profiles.map(p=>p.token)]).size!==profiles.length+1||
  profiles.some(p=>!identity.safeParse(p.gateway).success||!identity.safeParse(p.profile).success||!secret.safeParse(p.token).success||!p.label.trim()||p.label.length>40))
  throw new Error("BLENDER_PILOT_INVALID_ROLE_CREDENTIALS");
 const tokens=profiles.map(({token,gateway,profile})=>({digest:digest(token),origin:{gateway,profile}}));
 const worker=digest(input.workerToken);
 function bearer(req:FastifyRequest) {
  const raw=req.headers.authorization;
  if(!raw?.startsWith("Bearer ")||raw.length>140)throw new PilotError(403,"BLENDER_PILOT_FORBIDDEN");
  return digest(raw.slice(7));
 }
 function requireWorker(req:FastifyRequest) {
  if(!timingSafeEqual(worker,bearer(req)))throw new PilotError(403,"BLENDER_PILOT_FORBIDDEN");
 }
 function requireOrigin(req:FastifyRequest) {
  const presented=bearer(req);
  let origin:DispatchOrigin|undefined;
  for(const row of tokens)if(timingSafeEqual(row.digest,presented))origin=row.origin;
  if(!origin)throw new PilotError(403,"BLENDER_PILOT_FORBIDDEN");
  return origin;
 }
 function admin(req:FastifyRequest):string {
  const who=input.admin(req);
  if(!who)throw new PilotError(403,"BLENDER_PILOT_FORBIDDEN");
  return who;
 }
 // Use a scoped error handler so Gateway's existing authentication errors are not rewritten.
 void app.register(async scope=>{
  scope.setErrorHandler((error,req,reply)=>{
   if(error instanceof PilotError)return reply.code(error.statusCode).send({code:error.code});
   if(error instanceof Error && ["version-conflict","restore-not-found","mode-invalid","lease-invalid","not-running"].includes(error.message)){
    return reply.code(409).send({code:"BLENDER_PILOT_"+error.message.toUpperCase().replaceAll("-","_")});
   }
   const status=typeof error==="object"&&error!==null&&"statusCode" in error?Number(error.statusCode):500;
   return reply.code(status>=400&&status<500?status:500).send({code:"BLENDER_PILOT_REQUEST_FAILED"});
  });
  scope.addHook("onRequest",async(_req,reply)=>{reply.header("Cache-Control","no-store");});
  scope.get(adminPrefix,async req=>{admin(req);return {...service.view(),profiles:profiles.map(({gateway,profile,label})=>({gateway,profile,label}))};});
  scope.post(adminPrefix+"/publish",async req=>{
   const actor=admin(req);
   const update=parse(publish,req.body);
   if("scope" in update){
    const target=update.scope;
    if(!profiles.some(p=>p.gateway===target.gateway&&(target.kind==="gateway"||p.profile===target.profile)))throw new PilotError(400,"BLENDER_PILOT_UNKNOWN_SCOPE");
   }
   return service.publish({...update,actor});
  });
  scope.post(prefix+"/submit",async req=>{
   const origin=requireOrigin(req);
   return service.submit(parse(z.object({requestId}).strict(),req.body).requestId,origin);
  });
  scope.get(prefix+"/jobs/:id",async req=>{
   const origin=requireOrigin(req);
   const j=service.get(parse(z.object({id}).strict(),req.params).id,origin);
   if(!j)throw new PilotError(404,"BLENDER_PILOT_JOB_NOT_FOUND");
   return j;
  });
  scope.post(prefix+"/worker/heartbeat",async req=>{
   requireWorker(req);
   service.heartbeat(parse(z.object({ready:z.boolean()}).strict(),req.body).ready);return {ok:true};
  });
  scope.post(prefix+"/worker/claim",async req=>{
   requireWorker(req);parse(z.object({}).strict(),req.body);return {job:service.claim()};
  });
  scope.post(prefix+"/worker/finish",async req=>{
   requireWorker(req);
   const done=parse(z.object({id,lease:id,result:validResult}).strict(),req.body);
   return service.finish(done.id,done.lease,done.result);
  });
 });
}

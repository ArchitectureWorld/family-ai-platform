import { randomUUID } from "node:crypto";

export const blenderDevice = "blender-linux";
export const blenderOperation = "blender.synthetic-cube.v1";
type Mode = "route" | "pause";
export interface DispatchOrigin { gateway:string; profile:string }
export type DispatchScope = {kind:"gateway";gateway:string}|({kind:"profile"}&DispatchOrigin);
const defaultOrigin:DispatchOrigin={gateway:"legacy",profile:"legacy"};
const originId=(o:DispatchOrigin)=>JSON.stringify([o.gateway,o.profile]);
const scopeId=(s:DispatchScope)=>JSON.stringify([s.gateway,s.kind==="profile"?s.profile:null]);
type Overrides=Record<string, Mode>;
const lookup=(r:Rule|null,o:DispatchOrigin):{mode:Mode;scope:"profile"|"gateway"|"global"}|null=>{
 if(!r)return null;
 const profile=r.overrides[scopeId({kind:"profile",...o})];
 const gateway=r.overrides[scopeId({kind:"gateway",gateway:o.gateway})];
 return profile?{mode:profile,scope:"profile"}:gateway?{mode:gateway,scope:"gateway"}:{mode:r.mode,scope:"global"};
};
type State = "queued" | "waiting" | "running" | "completed" | "failed";
type Reason = "no-active-rule" | "rule-paused" | "worker-unavailable" | "rule-allow" | "rule-changed-before-start";
type Datum = string | number | null;
interface Sql {
 exec(sql: string): unknown;
 prepare(sql: string): {
  get(...params: Datum[]): unknown;
  all(...params: Datum[]): unknown[];
  run(...params: Datum[]): unknown;
 };
}
interface Rule { version: number; mode: Mode; actor: string; publishedAt: number; restoredFrom: number | null; overrides: Overrides }
interface Result { ok: boolean; sha256?: string; bytes?: number; objects?: number; version?: string }
interface Job { id: string; state: State; device: string; operation: string; ruleVersion: number | null; reason: Reason; createdAt: number; updatedAt: number; result: Result | null; gateway:string; profile:string; matchedScope:string|null }
interface StoredJob {
 id: string; state: State; request_id: string; rule_version: number | null; reason: Reason; created_at: number; updated_at: number; lease: string | null; result: string | null; gateway:string; profile:string; matched_scope:string|null;
}

export function createBlenderDispatch(db: Sql, options: {family: string; now?: () => number}) {
 const now=options.now??Date.now;
 const family=options.family;
 db.exec(`
 CREATE TABLE IF NOT EXISTS blender_pilot_rules_v2 (
  family TEXT NOT NULL, version INTEGER NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('route','pause')),
  actor TEXT NOT NULL, publishedAt INTEGER NOT NULL, restoredFrom INTEGER, overrides TEXT NOT NULL, PRIMARY KEY(family,version)
 );
 CREATE TABLE IF NOT EXISTS blender_pilot_presence_v1 (
  family TEXT PRIMARY KEY, hermesVersion INTEGER, workerAt INTEGER, workerReady INTEGER NOT NULL DEFAULT 0
 );
 CREATE TABLE IF NOT EXISTS blender_pilot_observations_v2 (
  family TEXT NOT NULL, gateway TEXT NOT NULL, profile TEXT NOT NULL, version INTEGER, observedAt INTEGER NOT NULL, PRIMARY KEY(family,gateway,profile)
 );
 CREATE TABLE IF NOT EXISTS blender_pilot_jobs_v2 (
  family TEXT NOT NULL, id TEXT NOT NULL, request_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','waiting','running','completed','failed')),
  reason TEXT NOT NULL, rule_version INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  lease TEXT, result TEXT, gateway TEXT NOT NULL, profile TEXT NOT NULL, matched_scope TEXT, PRIMARY KEY(family,id), UNIQUE(family,gateway,profile,request_id)
 );
 `);
 function tx<T>(run:()=>T):T {
   db.exec("BEGIN IMMEDIATE");
   try { const v=run();db.exec("COMMIT");return v; }
   catch(e){db.exec("ROLLBACK");throw e;}
 }
 const parseRule=(r:unknown):Rule|null=>{
   if(!r)return null;
   const {overrides,...rest}=r as Omit<Rule,"overrides">&{overrides:string};
   return {...rest,overrides:JSON.parse(overrides) as Overrides};
 };
 const active = () => parseRule(db.prepare("SELECT version,mode,actor,publishedAt,restoredFrom,overrides FROM blender_pilot_rules_v2 WHERE family=? ORDER BY version DESC LIMIT 1").get(family));
 const presence = () => (db.prepare("SELECT hermesVersion,workerAt,workerReady FROM blender_pilot_presence_v1 WHERE family=?").get(family) as {hermesVersion:number|null;workerAt:number|null;workerReady:number}|undefined);
 const live = (p=presence()) => p?.workerReady===1 && p.workerAt!==null && now()-p.workerAt<=30_000;
 const byId=(id:string)=>db.prepare("SELECT * FROM blender_pilot_jobs_v2 WHERE family=? AND id=?").get(family,id) as StoredJob|undefined;
 const publicJob=(r:StoredJob):Job=>({id:r.id,state:r.state,device:blenderDevice,operation:blenderOperation,ruleVersion:r.rule_version,reason:r.reason,createdAt:r.created_at,updatedAt:r.updated_at,result:r.result?JSON.parse(r.result) as Result:null,gateway:r.gateway,profile:r.profile,matchedScope:r.matched_scope});
 return {
   view() {
     const p=presence();
     return {active:active(),hermesVersion:p?.hermesVersion??null,device:blenderDevice,workerReady:live(p),
       workerSeenAt:p?.workerAt??null,
       history:db.prepare("SELECT version,mode,actor,publishedAt,restoredFrom,overrides FROM blender_pilot_rules_v2 WHERE family=? ORDER BY version DESC LIMIT 20").all(family).map(r=>parseRule(r)!),
       observations:db.prepare("SELECT gateway,profile,version,observedAt FROM blender_pilot_observations_v2 WHERE family=? ORDER BY gateway,profile").all(family) as Array<DispatchOrigin&{version:number|null;observedAt:number}>,
       jobs:(db.prepare("SELECT * FROM blender_pilot_jobs_v2 WHERE family=? ORDER BY created_at DESC,rowid DESC LIMIT 30").all(family) as StoredJob[]).map(publicJob)};
   },
   publish(input:{expected:number;mode?:Mode;restore?:number;actor:string;scope?:DispatchScope;inherit?:boolean}):Rule {
     return tx(()=>{
       const current=active();
       if((current?.version??0)!==input.expected)throw new Error("version-conflict");
       let mode=current?.mode, overrides={...current?.overrides};
       if(input.restore!==undefined){
         const old=parseRule(db.prepare("SELECT version,mode,actor,publishedAt,restoredFrom,overrides FROM blender_pilot_rules_v2 WHERE family=? AND version=?").get(family,input.restore));
         if(!old)throw new Error("restore-not-found");
         mode=old.mode;overrides=old.overrides;
       }else if(input.scope){
         const key=scopeId(input.scope);
         if(input.inherit)delete overrides[key];
         else if(input.mode==="route"||input.mode==="pause")overrides[key]=input.mode;
       }else mode=input.mode;
       if(mode!=="route"&&mode!=="pause")throw new Error("mode-invalid");
       const v={version:input.expected+1,mode,actor:input.actor,publishedAt:now(),restoredFrom:input.restore??null,overrides};
       db.prepare("INSERT INTO blender_pilot_rules_v2(family,version,mode,actor,publishedAt,restoredFrom,overrides) VALUES(?,?,?,?,?,?,?)").run(family,v.version,v.mode,v.actor,v.publishedAt,v.restoredFrom,JSON.stringify(overrides));
       // Re-check only before execution. No changes to claimed jobs or peer decisions.
       for(const row of db.prepare("SELECT * FROM blender_pilot_jobs_v2 WHERE family=? AND state='queued'").all(family) as StoredJob[]){
         if(lookup(v,row)?.mode!=="route")db.prepare("UPDATE blender_pilot_jobs_v2 SET state='waiting',reason='rule-changed-before-start',updated_at=? WHERE family=? AND id=?").run(now(),family,row.id);
       }
       return v;
     });
   },
   heartbeat(ready:boolean) {
     db.prepare("INSERT INTO blender_pilot_presence_v1(family,workerAt,workerReady) VALUES(?,?,?) ON CONFLICT(family) DO UPDATE SET workerAt=excluded.workerAt,workerReady=excluded.workerReady").run(family,now(),ready?1:0);
   },
   submit(requestId:string,origin:DispatchOrigin=defaultOrigin):Job {
     return tx(()=>{
       const earlier=db.prepare("SELECT * FROM blender_pilot_jobs_v2 WHERE family=? AND gateway=? AND profile=? AND request_id=?").get(family,origin.gateway,origin.profile,requestId) as StoredJob|undefined;
       if(earlier)return publicJob(earlier);
       const rule=active(), version=rule?.version??null, match=lookup(rule,origin);
       const reason:Reason=!match?"no-active-rule":match.mode==="pause"?"rule-paused":!live()?"worker-unavailable":"rule-allow";
       const id=randomUUID(), stamp=now();
       db.prepare("INSERT INTO blender_pilot_presence_v1(family,hermesVersion) VALUES(?,?) ON CONFLICT(family) DO UPDATE SET hermesVersion=excluded.hermesVersion").run(family,version);
       db.prepare("INSERT INTO blender_pilot_observations_v2(family,gateway,profile,version,observedAt) VALUES(?,?,?,?,?) ON CONFLICT(family,gateway,profile) DO UPDATE SET version=excluded.version,observedAt=excluded.observedAt").run(family,origin.gateway,origin.profile,version,stamp);
       db.prepare("INSERT INTO blender_pilot_jobs_v2(family,id,request_id,state,reason,rule_version,created_at,updated_at,gateway,profile,matched_scope) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(family,id,requestId,reason==="rule-allow"?"queued":"waiting",reason,version,stamp,stamp,origin.gateway,origin.profile,match?.scope??null);
       return publicJob(byId(id)!);
     });
   },
   get(id:string,origin?:DispatchOrigin):Job|null { const r=byId(id);return r&&(!origin||originId(r)===originId(origin))?publicJob(r):null; },
   claim(): (Job & {lease:string})|null {
     return tx(()=>{
       const rule=active();
       if(!rule||!live()||db.prepare("SELECT 1 FROM blender_pilot_jobs_v2 WHERE family=? AND state='running'").get(family))return null;
       const queued=db.prepare("SELECT * FROM blender_pilot_jobs_v2 WHERE family=? AND state='queued' ORDER BY created_at,rowid").all(family) as StoredJob[];
       const old=queued.find(r=>lookup(rule,r)?.mode==="route");
       if(!old)return null;
       const lease=randomUUID();
       db.prepare("UPDATE blender_pilot_jobs_v2 SET state='running',lease=?,updated_at=? WHERE family=? AND id=?").run(lease,now(),family,old.id);
       return {...publicJob(byId(old.id)!),lease};
     });
   },
   finish(id:string,lease:string,result:Result):Job {
     return tx(()=>{
       const r=byId(id);
       if(!r||r.lease!==lease)throw new Error("lease-invalid");
       if(r.state==="completed"||r.state==="failed"){
         if(r.result!==JSON.stringify(result))throw new Error("not-running");
         return publicJob(r);
       }
       if(r.state!=="running")throw new Error("not-running");
       db.prepare("UPDATE blender_pilot_jobs_v2 SET state=?,result=?,updated_at=? WHERE family=? AND id=?").run(result.ok?"completed":"failed",JSON.stringify(result),now(),family,id);
       return publicJob(byId(id)!);
     });
   }
 };
}

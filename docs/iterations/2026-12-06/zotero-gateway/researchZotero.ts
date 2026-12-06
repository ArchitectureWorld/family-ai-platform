import type {FastifyInstance, FastifyRequest} from 'fastify';

export interface PersonalActor {
  familyRef:string; personRef:string; audience:'personal'; familyRole:'owner'|'adult';
}
export type ResearchProject = {
  workflowId:string; familyRef:string; kind:'research'; role:'owner';
};
export type Item = {type:string; title:string};
export type SearchOutcome = {state:'ready';items:Item[]} | {state:'unavailable'};
type HandlerDeps = {
  // Required trusted server callbacks. Request body/headers never provide an actor or a project grant.
  authenticatePersonal:(request:FastifyRequest)=>Promise<PersonalActor|null>;
  authorizeProject:(actor:PersonalActor,workflowId:string)=>Promise<ResearchProject|null>;
  lookupOwn:(request:FastifyRequest,args:{query:string;limit:number})=>Promise<unknown>;
  auditContext?:never;
};
const object=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const projectId=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const excluded=new Set(['attachment','annotation','note']);
export function searchInput(raw:unknown) {
 if(!object(raw)||Object.keys(raw).length!==1||typeof raw.query!=='string'||raw.query.length>120||/[\u0000-\u001f\u007f-\u009f]/u.test(raw.query))return null;
 const query=raw.query.normalize('NFC').trim();
 return query.length>0&&query.length<=120?{query,limit:10}:null;
}
// Project results carry no item keys, URLs, provider identifiers, or arbitrary metadata.
function projectResults(raw:unknown):SearchOutcome {
 if(!object(raw)||raw.result!=='ok'||!Array.isArray(raw.items)||raw.items.length>10)return {state:'unavailable'};
 const items:Item[]=[];
 for(const item of raw.items){
  if(!object(item)||typeof item.type!=='string'||!(/^[a-z][A-Za-z0-9]{0,40}$/).test(item.type)||
    excluded.has(item.type)||typeof item.title!=='string'||item.title.length<1||item.title.length>2000)return {state:'unavailable'};
  items.push({type:item.type,title:item.title});
 }
 return {state:'ready',items};
}
export function registerPrivateResearchZotero(app:FastifyInstance,deps:HandlerDeps) {
 // Intended for an existing authenticated private same-origin broker/route group only.
 // Calling this function does not create a listener or enable the feature.
 app.post<{Params:{workflowId:string}}>(
  '/private/research/projects/:workflowId/zotero/search',
  {bodyLimit:2048,logLevel:'silent',onRequest:(_req,reply,done)=>{void reply.header('Cache-Control','no-store');done();}},
  async (req,reply)=>{
   const missing=()=>reply.code(404).send({state:'unavailable'});
   const workflowId=req.params.workflowId;
   if(!projectId.test(workflowId))return missing();
   const input=searchInput(req.body);
   if(!input)return reply.code(400).send({state:'invalid'});
   try{
    const actor=await deps.authenticatePersonal(req);
    if(!actor||actor.audience!=='personal'||!['owner','adult'].includes(actor.familyRole))return missing();
    const allowed=async()=>{
     const p=await deps.authorizeProject(actor,workflowId);
     return !!p&&p.workflowId===workflowId&&p.familyRef===actor.familyRef&&p.kind==='research'&&p.role==='owner';
    };
    if(!await allowed())return missing();
    // Reuse original request context so the signed bridge independently derives the same personal actor.
    const result=projectResults(await deps.lookupOwn(req,input));
    const after=await deps.authenticatePersonal(req);
    if(!after||after.audience!==actor.audience||after.personRef!==actor.personRef||after.familyRef!==actor.familyRef||
      after.familyRole!==actor.familyRole||!await allowed())return missing();
    return reply.code(result.state==='ready'?200:503).send(result);
   }catch{return reply.code(503).send({state:'unavailable'});}
  });
}

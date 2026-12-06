import {test} from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {registerPrivateResearchZotero,type PersonalActor,type ResearchProject} from './researchZotero.ts';
const a='b78d98b0-4d1e-4c36-9f33-07d8353f633c', b='8ed052b0-81a0-4264-8575-506941b9fafe';
const path=(workflowId:string)=>'/private/research/projects/'+workflowId+'/zotero/search';
const owner={audience:'personal',familyRef:'synthetic-h',personRef:'synthetic-a',familyRole:'owner'} as const;
const adult={...owner,personRef:'synthetic-b',familyRole:'adult'} as const;
async function scenario(opts:{change?:'session'|'project'; offline?:boolean; produce?:unknown}={}){
 const app=Fastify({logger:false});let count=0;let reads=0;let returned=false;
 const authenticate=(token:unknown):PersonalActor|null=>token==='fixture-a'?owner:token==='fixture-b'?adult:null;
 registerPrivateResearchZotero(app,{
  authenticatePersonal:async req=>returned&&opts.change==='session'?null:authenticate(req.headers.authorization),
  authorizeProject:async (actor,id):Promise<ResearchProject|null>=>{
   reads++;
   if((returned&&opts.change==='project')||id!==(actor.personRef===owner.personRef?a:b))return null;
   return {workflowId:id,familyRef:actor.familyRef,kind:'research',role:'owner'};
  },
  lookupOwn:async (req,args)=>{
   count++;const current=authenticate(req.headers.authorization);
   assert.equal(args.limit,10);assert.equal(args.query,'索引');
   returned=true;
   if(opts.offline)throw new Error('PRIVATE TRANSPORT DETAILS');
   return opts.produce??{result:'ok',items:[{type:'journalArticle',title:current?.personRef===owner.personRef?'模拟甲文献':'模拟乙文献',key:'EXCLUDED',url:'https://example.invalid'}]};
  },
 });
 return {app, count:()=>count,reads:()=>reads, send:(id:string,token:string,payload:unknown={query:'索引'})=>app.inject({method:'POST',url:path(id),payload,headers:{authorization:token,'x-person-ref':adult.personRef}})};
}
test('each authorized owner sees only their own simulated title and type, no identifiers', async()=>{
 const f=await scenario();
 try{
  for(const [id,token,title] of [[a,'fixture-a','模拟甲文献'],[b,'fixture-b','模拟乙文献']]){
   const r=await f.send(id!,token!,{query:'  索引  '});
   assert.equal(r.statusCode,200);assert.equal(r.headers['cache-control'],'no-store');
   assert.deepEqual(r.json(),{state:'ready',items:[{type:'journalArticle',title}]});
  }
  assert.equal(f.reads(),4);assert.equal(f.count(),2);
 }finally{await f.app.close();}
});
test('wrong owner/project or unknown personal session fails closed without broker request',async()=>{
 const f=await scenario();
 try{
  for(const [id,token] of [[a,'fixture-b'],[b,'fixture-a'],[a,'fixture-admin'],['invalid','fixture-a']]){
   const r=await f.send(id!,token!);assert.equal(r.statusCode,404);assert.deepEqual(r.json(),{state:'unavailable'});
  }
  assert.equal(f.count(),0);
 }finally{await f.app.close();}
});
test('strict input rejects account override, excessive length and control characters', async()=>{
 const f=await scenario();
 try{
  for(const payload of [{query:'索引',personRef:adult.personRef},{query:'索引',port:23120},{query:'\t索引'},{query:'x'.repeat(121)},{query:' '}])
   assert.equal((await f.send(a,'fixture-a',payload)).statusCode,400);
  assert.equal(f.count(),0);
 }finally{await f.app.close();}
});
for(const change of ['session','project'] as const)test('revocation during returned search: '+change,async()=>{
 const f=await scenario({change});try{const r=await f.send(a,'fixture-a');assert.equal(r.statusCode,404);assert.deepEqual(r.json(),{state:'unavailable'});assert.equal(f.count(),1);}
 finally{await f.app.close();}
});
test('transport failure redacts details; never falls back', async()=>{
 const f=await scenario({offline:true});
 try{const r=await f.send(a,'fixture-a');assert.equal(r.statusCode,503);assert.equal(r.headers['cache-control'],'no-store');assert.deepEqual(r.json(),{state:'unavailable'});assert.equal(f.count(),1);}
 finally{await f.app.close();}
});
test('explicit empty result differs from unavailable and excludes notes',async()=>{
 const f=await scenario({produce:{result:'ok',items:[]}}), n=await scenario({produce:{result:'ok',items:[{type:'note',title:'must not surface'}]}});
 try{assert.deepEqual((await f.send(a,'fixture-a')).json(),{state:'ready',items:[]});assert.deepEqual((await n.send(a,'fixture-a')).json(),{state:'unavailable'});}
 finally{await f.app.close();await n.app.close();}
});

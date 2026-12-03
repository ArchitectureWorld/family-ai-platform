import {it,expect} from 'vitest';
import {DshBrokerDispatcher} from '../src/dshDispatcher.js';
const request={protocolVersion:1,invocationRef:'invocation:test',correlationRef:'correlation:test',actorContextRef:'actor-context:test',agentRef:'agent:dsh-test',product:'canvas',localSessionRef:'local-session:test',prompt:'hello',timeoutMs:1000,resultPersistence:'durable-v1'};
it('defaults disabled, passes Hermes through, and does not route unknown agents',async()=>{
 const d=new DshBrokerDispatcher();
 expect(await d.dispatch('/v1/invocations',request,'a'.repeat(64))).toBeNull();
});
it('dispatches only configured DSH, requires durable hash, recovers without execution',async()=>{
 let invokes=0; const terminal={protocolVersion:1,invocationRef:request.invocationRef,correlationRef:request.correlationRef,status:'succeeded',output:'fixture',completedAt:'2026-11-17T00:00:00Z',externalSessionRef:'external-session:dsh-test'};
 const d=new DshBrokerDispatcher(new Map([[request.agentRef,{requestExecutionKey(r:{invocationRef:string}){return r.invocationRef;},async pendingInvocationKeys(){return [];},async invoke(){invokes++;return terminal;},async recover(){return invokes>0?terminal:null;}}]]) as never);
 expect((await d.dispatch('/v1/invocations',request,undefined))?.status).toBe(400);
 expect((await d.dispatch('/v1/invocations',request,'a'.repeat(64)))?.body).toEqual(terminal);
 const {prompt: _prompt,resultPersistence: _persistence,...scope}=request;
 expect((await d.dispatch('/v1/invocations/recover',{...scope,requestSha256:'a'.repeat(64)},undefined))?.body).toEqual(terminal);
 expect(invokes).toBe(1);
});
it('unknown stays nonterminal and controls never abort the runner',async()=>{
 let calls=0;const d=new DshBrokerDispatcher(new Map([[request.agentRef,{requestExecutionKey(r:{invocationRef:string}){return r.invocationRef;},async pendingInvocationKeys(){return [];},async invoke(){calls++;throw Error('lost');},async recover(){return null;}}]]) as never);
 const unknown=await d.dispatch('/v1/invocations',request,'a'.repeat(64));
 expect(unknown?.status).toBe(503);expect(JSON.stringify(unknown)).toContain('DSH_EXECUTION_UNKNOWN');
 for(const path of ['/v1/invocations/cancel','/v1/sessions/checkpoint','/v1/sessions/describe','/v1/sessions/restore'])expect((await d.dispatch(path,request,undefined))?.status).toBe(409);
 expect(calls).toBe(1);
});

it('catalog adds explicitly injected DSH without replacing three Hermes descriptors',async()=>{
 const {agentDescriptors}=await import('../src/catalog.js');
 const descriptors=agentDescriptors(new Map(),new Date('2026-11-17T00:00:00Z'),[{agentRef:'agent:dsh-test',displayName:'Work',status:'unavailable'}]);
 expect(descriptors).toHaveLength(4);expect(descriptors.at(-1)).toMatchObject({runtime:'dsh-local',capabilities:['chat','session-resume']});
 expect(agentDescriptors(new Map(),new Date())).toHaveLength(3);
});

it('scope/hash mismatch recovery stays absent, never invokes a runner',async()=>{
 let invokes=0;const d=new DshBrokerDispatcher(new Map([[request.agentRef,{requestExecutionKey(r:{invocationRef:string}){return r.invocationRef;},async pendingInvocationKeys(){return [];},async invoke(){invokes++;throw Error('must not execute');},async recover(){return null;}}]]) as never);
 const {prompt:_prompt,resultPersistence:_persistence,...scope}=request;
 expect((await d.dispatch('/v1/invocations/recover',{...scope,requestSha256:'b'.repeat(64)},undefined))?.status).toBe(204);
 expect((await d.dispatch('/v1/invocations/recover',{...scope,requestSha256:'bad'},undefined))?.status).toBe(400);
 expect(invokes).toBe(0);
});
it('bounds observer concurrency without synthesizing terminal status',async()=>{
 let release!:()=>void;
 const d=new DshBrokerDispatcher(new Map([[request.agentRef,{requestExecutionKey(r:{invocationRef:string}){return r.invocationRef;},async pendingInvocationKeys(){return [];},async invoke(){await new Promise<void>(resolve=>{release=resolve;});throw Error('unknown');},async recover(){return null;}}]]) as never,1);
 const first=d.dispatch('/v1/invocations',request,'a'.repeat(64));
 expect((await d.dispatch('/v1/invocations',{...request,invocationRef:'invocation:second'},'a'.repeat(64)))?.status).toBe(503);
 release();expect((await first)?.status).toBe(503);
});

it('HTTP handler routes DSH recovery independently without binding a socket',async()=>{
 const {Readable}=await import('node:stream');
 const {createAgentBroker}=await import('../src/server.js');
 let recovered=0;
 const broker=createAgentBroker({runtimeDirectory:'/tmp/unused-dsh-handler',socketPath:'/tmp/unused-dsh-handler.sock',executable:'/not-used',dshRunners:new Map([[request.agentRef,{async recover(){recovered++;return null;}}]]) as never});
 const {prompt:_prompt,resultPersistence:_persistence,...scope}=request;
 const body=Readable.from([JSON.stringify({...scope,requestSha256:'a'.repeat(64)})]);
 Object.assign(body,{method:'POST',url:'/v1/invocations/recover',headers:{}});
 const status=await new Promise<number>((resolve)=>{
  let code=0;
  broker.server.emit('request',body,{destroyed:false,writeHead(n:number){code=n;},end(){resolve(code);}});
 });
 expect(status).toBe(204);expect(recovered).toBe(1);
});

it('counts durable pending work after observer timeout and restart, releases only after receipt',async()=>{
 const {mkdtemp,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const {DshParallelRunner}=await import('../src/dshParallelRunner.js');
 const dir=await mkdtemp(join(tmpdir(),'dsh-pending-'));let calls=0;let finish!:(value:{status:'succeeded';output:string;completedAt:string})=>void;
 try {
  const target={ownerScope:request.actorContextRef,agentRef:request.agentRef,product:'canvas' as const,endpoint:'http://127.0.0.1:32589',stateDir:dir,workspace:join(dir,'workspace'),cookieFile:join(dir,'cookie'),model:{provider:'fixture',model:'fixture'}};
  const engine={async createSession(){return {sessionId:'fixture'};},async execute(){calls++;if(calls===1)return new Promise<{status:'succeeded';output:string;completedAt:string}>(resolve=>{finish=resolve;});return {status:'succeeded' as const,output:'second',completedAt:new Date().toISOString()};}};
  const first={...request,timeoutMs:1000};const runner=new DshParallelRunner(target,engine);
  const original=new DshBrokerDispatcher(new Map([[request.agentRef,runner]]),1);
  expect((await original.dispatch('/v1/invocations',first,'a'.repeat(64)))?.status).toBe(503);
  const second={...first,invocationRef:'invocation:second',localSessionRef:'local-session:second'};
  expect((await original.dispatch('/v1/invocations',second,'b'.repeat(64)))?.status).toBe(503);
  const restarted=new DshBrokerDispatcher(new Map([[request.agentRef,new DshParallelRunner(target,engine)]]),1);
  expect((await restarted.dispatch('/v1/invocations',second,'b'.repeat(64)))?.status).toBe(503);
  expect(calls).toBe(1);
  const {prompt:_prompt,resultPersistence:_persistence,...scope}=first;
  expect((await restarted.dispatch('/v1/invocations/recover',{...scope,requestSha256:'a'.repeat(64)},undefined))?.status).toBe(204);
  finish({status:'succeeded',output:'late receipt',completedAt:new Date().toISOString()});
  // Observe the durable receipt, not a guessed disk flush duration.
  await expect.poll(async()=>(await restarted.dispatch('/v1/invocations/recover',{...scope,requestSha256:'a'.repeat(64)},undefined))?.status,{timeout:2000}).toBe(200);
  expect((await restarted.dispatch('/v1/invocations',second,'b'.repeat(64)))?.status).toBe(200);expect(calls).toBe(2);
 }finally{await rm(dir,{recursive:true,force:true});}
});
it('explicit cancellation allowlist is snapshot and returns only recovered durable terminal',async()=>{
 const {prompt:_p,resultPersistence:_rp,...base}=request;const scope={...base,requestSha256:'a'.repeat(64)};
 const terminal={protocolVersion:1,invocationRef:request.invocationRef,correlationRef:request.correlationRef,status:'cancelled',output:'cancelled',completedAt:new Date().toISOString(),externalSessionRef:'external-session:dsh-test'};
 let cancels=0,saved=false;const runner={async recover(r:unknown){expect(r).toEqual(scope);return saved?terminal:null;},async cancelLive(r:unknown){expect(r).toEqual(scope);cancels++;saved=true;return {outcome:'accepted'};}};
 const allowed=[request.agentRef];const d=new DshBrokerDispatcher(new Map([[request.agentRef,runner]]) as never,2,allowed);allowed.length=0;
 expect(await d.dispatch('/v1/invocations/cancel',scope,undefined)).toEqual({status:200,body:terminal});expect(cancels).toBe(1);
 expect(await d.dispatch('/v1/invocations/cancel',scope,undefined)).toEqual({status:200,body:terminal});expect(cancels).toBe(1);
});
it('optin cancellation validates exact recovery shape before touching runner',async()=>{
 let calls=0;const runner={async recover(){calls++;return null;},async cancelLive(){calls++;return {outcome:'unknown'};}};
 const d=new DshBrokerDispatcher(new Map([[request.agentRef,runner]]) as never,2,[request.agentRef]);
 const {prompt:_p,resultPersistence:_rp,...base}=request;const scope={...base,requestSha256:'a'.repeat(64)};
 for(const bad of [{...scope,prompt:'unexpected'},{...scope,resultPersistence:'durable-v1'},{...scope,requestSha256:'bad'},{...scope,timeoutMs:0},{...scope,extra:1}])expect((await d.dispatch('/v1/invocations/cancel',bad,undefined))?.status).toBe(400);
 expect(calls).toBe(0);
});
it('unknown cancellation or absent/mismatched durable receipt cannot fabricate terminal',async()=>{
 const {prompt:_p,resultPersistence:_rp,...base}=request;const scope={...base,requestSha256:'a'.repeat(64)};
 for(const outcome of ['unknown','accepted']){let calls=0;const runner={async recover(){return null;},async cancelLive(){calls++;return {outcome};}};const d=new DshBrokerDispatcher(new Map([[request.agentRef,runner]]) as never,2,[request.agentRef]);expect((await d.dispatch('/v1/invocations/cancel',scope,undefined))?.status).toBe(503);expect(calls).toBe(1);}
 let cancels=0;const runner={async recover(){return {protocolVersion:1,invocationRef:'invocation:foreign',correlationRef:scope.correlationRef,status:'cancelled',output:'bad',completedAt:new Date().toISOString()};},async cancelLive(){cancels++;return {outcome:'accepted'};}};const d=new DshBrokerDispatcher(new Map([[request.agentRef,runner]]) as never,2,[request.agentRef]);expect((await d.dispatch('/v1/invocations/cancel',scope,undefined))?.status).toBe(503);expect(cancels).toBe(0);
});
it('default deny and unknown allowlist entries never enable cancellation',async()=>{let called=false;const runners=new Map([[request.agentRef,{async cancelLive(){called=true;}}]]) as never;const d=new DshBrokerDispatcher(runners);expect((await d.dispatch('/v1/invocations/cancel',request,undefined))?.status).toBe(409);expect(called).toBe(false);expect(()=>new DshBrokerDispatcher(runners,2,['agent:dsh-absent'])).toThrow();});
it('server forwards cancellation allowlist and rejects unregistered optin before listening',async()=>{const {createAgentBroker}=await import('../src/server.js');expect(()=>createAgentBroker({runtimeDirectory:'/tmp/family-optin-config',socketPath:'/tmp/family-optin-config/b.sock',executable:'/usr/bin/false',dshCancellationAgents:['agent:dsh-unregistered']})).toThrow(/cancellation/);});

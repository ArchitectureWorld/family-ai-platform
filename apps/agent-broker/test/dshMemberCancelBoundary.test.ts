import {expect,it} from 'vitest';
import {Readable} from 'node:stream';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAgentBroker} from '../src/server.js';
import {DshBrokerDispatcher} from '../src/dshDispatcher.js';
import {DshParallelRunner} from '../src/dshParallelRunner.js';

it('Broker HTTP handler isolates durable cancellation between two active member runners (mock native engine)',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'dsh-two-member-'));
  const completedAt='2026-11-19T01:00:00Z';
  const requests=['a','b'].map(member=>({protocolVersion:1 as const,invocationRef:'invocation:shared',correlationRef:'correlation:shared',actorContextRef:'actor-context:member-'+member,agentRef:'agent:dsh-'+member,product:'canvas' as const,localSessionRef:'local-session:shared',prompt:'fixture',timeoutMs:5000,resultPersistence:'durable-v1' as const}));
  const hash='a'.repeat(64);
  const scopes=requests.map(({prompt:_,resultPersistence:__,...scope})=>({...scope,requestSha256:hash}));
  const engines=requests.map(req=>{
    let entered!:()=>void,release!:(status:'cancelled'|'succeeded')=>void;
    const ready=new Promise<void>(r=>{entered=r;});
    const result=new Promise<'cancelled'|'succeeded'>(r=>{release=r;});
    const observed:string[]=[];
    const runner=new DshParallelRunner({ownerScope:req.actorContextRef,agentRef:req.agentRef,product:'canvas',endpoint:'http://127.0.0.1:32589',stateDir:dir,workspace:join(dir,req.agentRef,'workspace'),cookieFile:join(dir,req.agentRef,'cookie'),model:{provider:'fixture',model:'fixture'}},{
      async createSession(){return {sessionId:'native-fixture'};},
      async execute(){entered();const status=await result;return {status,output:req.agentRef,completedAt};},
      async cancel(input){observed.push(input.target.ownerScope);release('cancelled');return {outcome:'accepted',observedTerminal:'cancelled',acknowledgedAt:completedAt};},
    });
    return {runner,ready,release,observed};
  });
  const create=()=>createAgentBroker({runtimeDirectory:dir,socketPath:join(dir,'fixture.sock'),executable:'/usr/bin/false',dshRunners:new Map(requests.map((r,i)=>[r.agentRef,engines[i].runner])),dshCancellationAgents:requests.map(r=>r.agentRef)});
  const broker=create();
  const post=(url:string,body:unknown,handle=broker)=>new Promise<{status:number;body:unknown}>(resolve=>{
    const req=Object.assign(Readable.from([JSON.stringify(body)]),{method:'POST',url,headers:url==='/v1/invocations'?{'x-broker-durable-request-sha256':hash}:{}});
    let status=0;
    handle.server.emit('request',req,{destroyed:false,writeHead(n:number){status=n;},end(payload?:string){resolve({status,body:payload?JSON.parse(payload):null});}});
  });
  const dispatcher=new DshBrokerDispatcher(new Map(requests.map((r,i)=>[r.agentRef,engines[i].runner])));
  const running=requests.map(r=>dispatcher.dispatch('/v1/invocations',r,hash));
  try{
    await Promise.race([Promise.all(engines.map(e=>e.ready)),...running.map(async run=>{const result=await run;throw new Error('Invocation finished before both runs entered: '+JSON.stringify(result));})]);
    const forged={...scopes[0],agentRef:scopes[1].agentRef};
    expect((await post('/v1/invocations/cancel',forged)).status).not.toBe(200);
    expect(engines.map(e=>e.observed)).toEqual([[],[]]);
    const receipt=await post('/v1/invocations/cancel',scopes[0]);
    expect(receipt).toMatchObject({status:200,body:{status:'cancelled',output:requests[0].agentRef}});
    expect(engines.map(e=>e.observed)).toEqual([[requests[0].actorContextRef],[]]);
    expect((await post('/v1/invocations/recover',scopes[1])).status).toBe(204);
    expect(await post('/v1/invocations/recover',scopes[0],create())).toEqual(receipt);
    engines[1].release('succeeded');
    const [a,b]=await Promise.all(running);
    expect(a).toEqual(receipt);
    expect(b).toMatchObject({status:200,body:{status:'succeeded',output:requests[1].agentRef}});
    expect(a.body).not.toEqual(b.body);
  }finally{
    engines.forEach(e=>e.release('succeeded'));
    await Promise.allSettled(running);
    await rm(dir,{recursive:true,force:true});
  }
});

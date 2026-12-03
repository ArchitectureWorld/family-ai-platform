import {afterEach,expect,it,vi} from 'vitest';
import {createBoundedHealthProbe} from '../src/boundedHealthProbe.js';
afterEach(()=>vi.useRealTimers());
it('bounds never-settling probes to 200ms and deduplicates pending work beyond TTL',async()=>{
 vi.useFakeTimers();let calls=0;
 const probe=createBoundedHealthProbe(async()=>{calls++;return new Promise<boolean>(()=>{});});
 const one=probe('agent:dsh-one');const two=probe('agent:dsh-one');
 await vi.advanceTimersByTimeAsync(200);expect(await one).toBe(false);expect(await two).toBe(false);expect(calls).toBe(1);
 await vi.advanceTimersByTimeAsync(5000);expect(await probe('agent:dsh-one')).toBe(false);expect(calls).toBe(1);
});
it('caches settled results briefly and probes independent members independently',async()=>{
 vi.useFakeTimers();let calls=0;
 const probe=createBoundedHealthProbe(async(ref)=>{calls++;return ref==='healthy';});
 expect(await probe('healthy')).toBe(true);expect(await probe('healthy')).toBe(true);expect(calls).toBe(1);
 expect(await probe('failed')).toBe(false);expect(calls).toBe(2);
 await vi.advanceTimersByTimeAsync(1001);expect(await probe('healthy')).toBe(true);expect(calls).toBe(3);
});
it('catches synchronous exceptions and async rejection',async()=>{
 expect(await createBoundedHealthProbe(()=>{throw Error('secret');})('x')).toBe(false);
 expect(await createBoundedHealthProbe(async()=>{throw Error('secret');})('x')).toBe(false);
});
it('HTTP health returns healthy Hermes promptly despite a hung DSH runtime',async()=>{
 const {Readable}=await import('node:stream');const {createAgentBroker}=await import('../src/server.js');
 const broker=createAgentBroker({runtimeDirectory:'/tmp/unused-bounded-health',socketPath:'/tmp/unused-bounded-health.sock',executable:'/unused',runtimeProbe:async()=>true,dshRunners:new Map([['agent:dsh-test',{}]]) as never,dshRuntimeProbe:()=>new Promise<boolean>(()=>{})});
 const request=Readable.from([]);Object.assign(request,{method:'GET',url:'/v1/health',headers:{}});
 const started=Date.now();
 const result=await new Promise<{status:number;body:string}>(resolve=>{let status=0;broker.server.emit('request',request,{destroyed:false,writeHead(code:number){status=code;},end(body:string){resolve({status,body});}});});
 expect(Date.now()-started).toBeLessThan(500);expect(result.status).toBe(503);
 const body=JSON.parse(result.body);expect(body.agents.filter((x:{runtime:string})=>x.runtime==='hermes-local').every((x:{status:string})=>x.status==='available')).toBe(true);
 expect(body.agents.find((x:{runtime:string})=>x.runtime==='dsh-local').status).toBe('unavailable');
});

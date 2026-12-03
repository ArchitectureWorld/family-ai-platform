import { describe,it,expect,vi } from 'vitest';
import { DshEngineBridge } from '../src/dshEngineBridge.js';
import type { RuntimeAdapter,RuntimeEvent } from '../src/dsh-engine/contract.js';
const target={ownerScope:'actor-context:'+'a'.repeat(64),product:'canvas' as const,agentRef:'agent:dsh-a',endpoint:'http://127.0.0.1:32583',stateDir:'/tmp/dsh-bridge-a',cookieFile:'/tmp/dsh-a-cookie',workspace:'/tmp/dsh-work-a',model:{provider:'configured',model:'chosen'}};
function fixture(events:Partial<RuntimeEvent>[]){
 const calls:any[]=[];
 const runtime={createSession:vi.fn(async()=>({externalSessionRef:'native-session'})),loadSession:vi.fn(async()=>({historyDigest:'sha256:current'})),startRun:vi.fn(async(x)=>{calls.push(x);return {externalRunRef:'native-run'};}),async *streamRunEvents(){for(const e of events)yield e;}} as unknown as RuntimeAdapter;
 return {runtime,calls,bridge:new DshEngineBridge(()=>runtime)};
}
describe('DSH final-message engine bridge',()=>{
 it('keeps engine mapping and configured model, emits only verified durable final text',async()=>{
  const f=fixture([{type:'model.output.delta',text:'not durable'},{type:'message.completed',role:'assistant',content:'final answer'},{type:'run.completed'}]);
  expect(await f.bridge.createSession({target,sessionKey:'stable-session'})).toEqual({sessionId:'native-session'});
  const result=await f.bridge.execute({target,sessionKey:'stable-session',sessionId:'native-session',requestId:'invocation:one',prompt:'hello',timeoutMs:1000});
  expect(result.status).toBe('succeeded');expect(result.output).toBe('final answer');
  expect(f.calls[0]).toMatchObject({canvasSessionId:'stable-session',externalSessionRef:'native-session',idempotencyKey:'invocation:one',expectedHistoryDigest:'sha256:current',model:{providerKey:'configured',modelKey:'chosen'}});
 });
 it('never treats stream closure or input-required as a completed turn',async()=>{
  for(const events of [[{type:'model.output.delta',text:'partial'}],[{type:'runtime.warning',code:'input_required',message:'native input'}]]){
   const f=fixture(events as Partial<RuntimeEvent>[]);
   await expect(f.bridge.execute({target,sessionKey:'s',sessionId:'n',requestId:'invocation:two',prompt:'hello',timeoutMs:1000})).rejects.toThrow('reconciliation');
  }
 });
 it('does not expose upstream diagnostic secrets when a durable failure arrives',async()=>{
  const f=fixture([{type:'run.failed',code:'runtime_unavailable',message:'private-cookie'}]);
  const result=await f.bridge.execute({target,sessionKey:'s',sessionId:'n',requestId:'invocation:three',prompt:'hello',timeoutMs:1000});
  expect(result.status).toBe('failed');expect(result.output).not.toContain('private-cookie');
 });
});
it('returns a cancelled terminal only for an explicit native cancelled event',async()=>{const f=fixture([{type:'run.cancelled',reason:'user'}]);expect((await f.bridge.execute({target,sessionKey:'s',sessionId:'n',requestId:'invocation:cancel',prompt:'hello',timeoutMs:1000})).status).toBe('cancelled');});

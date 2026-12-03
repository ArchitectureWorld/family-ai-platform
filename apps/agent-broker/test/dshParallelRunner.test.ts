import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DshParallelRunner, type DshParallelEngine, type DshParallelTarget } from '../src/dshParallelRunner.js';
import type { AgentInvocationRequestV1 } from '@family-ai/contracts';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
async function setup() {
 const stateDir = await mkdtemp(join(tmpdir(), 'dsh-parallel-')); dirs.push(stateDir);
 const target: DshParallelTarget = { ownerScope: 'actor-context:alice', product: 'canvas', agentRef: 'agent:dsh-alice', endpoint: 'http://127.0.0.1:32583', stateDir, cookieFile: join(stateDir, 'cookie'), workspace: join(stateDir, 'workspace'), model: { provider: 'fixture', model: 'synthetic' } };
 let creates = 0; let calls = 0;
 const engine: DshParallelEngine = { async createSession() { creates++; return { sessionId: 'native-session' }; }, async execute() { calls++; return { status: 'succeeded', output: 'synthetic response', completedAt: '2026-11-17T00:00:00.000Z' }; } };
 const request: AgentInvocationRequestV1 = { protocolVersion: 1, actorContextRef: target.ownerScope, product: 'canvas', agentRef: target.agentRef, localSessionRef: 'local-session:one', invocationRef: 'invocation:one', correlationRef: 'correlation:one', prompt: 'hello', timeoutMs: 1000 };
 return { target, engine, request, counts: () => ({ creates, calls }) };
}
describe('DSH parallel runner (injected synthetic engine, not provider acceptance)', () => {
 it('persists receipts and native sessions across runner restart without replay', async () => {
  const s = await setup(); const first = await new DshParallelRunner(s.target, s.engine).invoke(s.request);
  expect(first.status).toBe('succeeded');
  const restarted = new DshParallelRunner(s.target, s.engine);
  expect(await restarted.invoke(s.request)).toEqual(first);
  await restarted.invoke({ ...s.request, invocationRef: 'invocation:two', externalSessionRef: first.externalSessionRef });
  expect(s.counts()).toEqual({ creates: 1, calls: 2 });
 });
 it('rejects other scopes and foreign external references before engine use', async () => {
  const s = await setup(); const r = new DshParallelRunner(s.target, s.engine);
  for (const change of [{ actorContextRef: 'actor-context:bob' }, { product: 'me' as const }, { agentRef: 'agent:dsh-bob' }, { externalSessionRef: 'external-session:foreign' }]) {
   await expect(r.invoke({ ...s.request, ...change })).rejects.toThrow(/scope|session/);
  }
  expect(s.counts()).toEqual({ creates: 0, calls: 0 });
 });
 it('rejects changed payload for the same invocation', async () => {
  const s = await setup(); const r = new DshParallelRunner(s.target, s.engine); await r.invoke(s.request);
  await expect(r.invoke({ ...s.request, prompt: 'changed' })).rejects.toThrow(/conflict/);
 });
 it('does not replay ambiguous execution after restart', async () => {
  const s = await setup(); let calls = 0; s.engine.execute = async () => { calls++; throw Error('connection lost'); };
  await expect(new DshParallelRunner(s.target, s.engine).invoke(s.request)).rejects.toThrow(/unknown/);
  await expect(new DshParallelRunner(s.target, s.engine).invoke(s.request)).rejects.toThrow(/unknown/);
  expect(calls).toBe(1);
 });
 it('locks concurrent runners sharing the session and retains unknown on observer timeout', async () => {
  const s = await setup(); s.engine.execute = () => new Promise(() => {});
  const one = new DshParallelRunner(s.target, s.engine).invoke({ ...s.request, timeoutMs: 40 });
  const rejection = expect(one).rejects.toThrow(/unknown/);
  await new Promise(resolve => setTimeout(resolve, 20));
  await expect(new DshParallelRunner(s.target, s.engine).invoke({ ...s.request, invocationRef: 'invocation:two' })).rejects.toThrow(/busy|unknown/);
  await rejection;
 });
 it('abort never reports cancellation and eventual terminal is recoverable', async () => {
  const s = await setup(); let finish!: (v: Awaited<ReturnType<DshParallelEngine['execute']>>) => void;
  s.engine.execute = () => new Promise(resolve => { finish = resolve; });
  const controller = new AbortController(); const r = new DshParallelRunner(s.target, s.engine);
  const pending = r.invoke(s.request, { signal: controller.signal }); const rejection = expect(pending).rejects.toThrow(/unknown/);
  while (!finish) await new Promise(resolve => setTimeout(resolve, 2));
  controller.abort(); await rejection;
  finish({ status: 'succeeded', output: 'late', completedAt: '2026-11-17T00:00:00.000Z' });
  // A native fsync is not guaranteed to finish within an arbitrary 30ms.
  await expect.poll(() => r.pendingInvocationKeys(), { timeout: 2000 }).toEqual([]);
  expect((await r.invoke(s.request)).output).toBe('late');
 });
 it('fences ambiguous native session creation and never creates again after restart', async () => {
  const s = await setup(); let creates = 0;
  s.engine.createSession = async () => { creates++; throw Error('created remotely but disconnected'); };
  await expect(new DshParallelRunner(s.target, s.engine).invoke(s.request)).rejects.toThrow(/unknown/);
  await expect(new DshParallelRunner(s.target, s.engine).invoke({ ...s.request, invocationRef: 'invocation:two' })).rejects.toThrow(/busy|unknown/);
  expect(creates).toBe(1);
 });
 it('persists confirmed native failure without converting it to cancellation', async () => {
  const s = await setup(); s.engine.execute = async () => ({ status: 'failed', output: 'native failure', completedAt: '2026-11-17T00:00:00.000Z' });
  const result = await new DshParallelRunner(s.target, s.engine).invoke(s.request);
  expect(result.status).toBe('failed');
  expect(await new DshParallelRunner(s.target, s.engine).invoke(s.request)).toEqual(result);
 });
 it('isolates independent members even when sharing a runner state root', async () => {
  const s = await setup(); const first = await new DshParallelRunner(s.target, s.engine).invoke(s.request);
  const bob = { ...s.target, ownerScope: 'actor-context:bob', agentRef: 'agent:dsh-bob', endpoint: 'http://127.0.0.1:32584' };
  const request = { ...s.request, actorContextRef: bob.ownerScope, agentRef: bob.agentRef };
  const runner = new DshParallelRunner(bob, s.engine);
  await expect(runner.invoke({ ...request, externalSessionRef: first.externalSessionRef })).rejects.toThrow(/session/);
  const second = await runner.invoke(request); expect(second.externalSessionRef).not.toBe(first.externalSessionRef);
 });
 it('rejects server binding drift on restart before returning old receipts', async () => {
  const s = await setup(); await new DshParallelRunner(s.target, s.engine).invoke(s.request);
  for (const change of [{endpoint: 'http://127.0.0.1:32585'}, {workspace: join(s.target.stateDir, 'changed')}, {cookieFile: join(s.target.stateDir, 'changed-cookie')}, {model: {provider: 'changed', model: 'changed'}}]) {
   await expect(new DshParallelRunner({...s.target, ...change}, s.engine).invoke(s.request)).rejects.toThrow(/binding/);
  }
 });
 it('rejects noncanonical endpoint and invalid native output', async () => {
  const s = await setup();
  for (const endpoint of ['http://localhost:32583', 'http://127.0.0.1']) expect(() => new DshParallelRunner({...s.target, endpoint}, s.engine)).toThrow(/endpoint/);
  s.engine.execute = async () => ({status: 'succeeded', output: '  ', completedAt: '2026-11-17T00:00:00.000Z'});
  await expect(new DshParallelRunner(s.target, s.engine).invoke(s.request)).rejects.toThrow(/unknown/);
 });
 it('explicitly refuses unsupported controls', async () => {
  const s = await setup(); const r = new DshParallelRunner(s.target, s.engine);
  for (const method of ['cancel', 'fork', 'checkpoint', 'stream'] as const) expect(() => r[method]()).toThrow(/unsupported/);
 });
});

it('recovers only an exact durable scope/hash without engine replay', async () => {
 const s = await setup(); const runner = new DshParallelRunner(s.target,s.engine);
 const request = {...s.request,resultPersistence:'durable-v1' as const};
 const result = await runner.invoke(request,{requestSha256:'a'.repeat(64)});
 const {prompt: _prompt,resultPersistence: _persistence,...scope}=request;
 const recovery = {...scope,requestSha256:'a'.repeat(64)};
 expect(await new DshParallelRunner(s.target,s.engine).recover(recovery)).toEqual(result);
 expect(await runner.recover({...recovery,requestSha256:'b'.repeat(64)})).toBeNull();
 expect(await runner.recover({...recovery,correlationRef:'correlation:wrong'})).toBeNull();
 expect(await runner.recover({...recovery,timeoutMs:42})).toBeNull();
 expect(s.counts()).toEqual({creates:1,calls:1});
});

it('counts corrupt terminal receipts as pending instead of freeing capacity',async()=>{
 const {readdir,writeFile}=await import('node:fs/promises');
 const s=await setup();const runner=new DshParallelRunner(s.target,s.engine);
 await runner.invoke(s.request);expect(await runner.pendingInvocationKeys()).toEqual([]);
 const roots=await readdir(join(s.target.stateDir,'runner'));const dir=join(s.target.stateDir,'runner',roots[0]!);
 const receipt=(await readdir(dir)).find(name=>name.endsWith('.receipt.json'))!;
 await writeFile(join(dir,receipt),'{broken');
 expect(await runner.pendingInvocationKeys()).toEqual([runner.requestExecutionKey(s.request)]);
});
it('internal scoped cancel persists cancelled receipt and never targets a successor',async()=>{
 const s=await setup();let finish!:(v:Awaited<ReturnType<DshParallelEngine['execute']>>)=>void,starts=0,cancels=0;
 s.engine.execute=async()=>{starts++;return new Promise(resolve=>finish=resolve);};
 s.engine.cancel=async()=>{cancels++;finish({status:'cancelled',output:'cancelled',completedAt:new Date().toISOString()});return {outcome:'accepted',observedTerminal:'cancelled',acknowledgedAt:new Date().toISOString()};};
 const r=new DshParallelRunner(s.target,s.engine),request={...s.request,resultPersistence:'durable-v1' as const};const requestSha256='a'.repeat(64);
 const {prompt:_p,resultPersistence:_rp,...base}=request;const scope={...base,requestSha256};
 const pending=r.invoke(request,{requestSha256});while(!finish)await new Promise(resolve=>setTimeout(resolve,1));
 for(const change of [{actorContextRef:'actor-context:other'},{agentRef:'agent:dsh-other'},{localSessionRef:'local-session:other'},{invocationRef:'invocation:other'},{requestSha256:'b'.repeat(64)}])expect((await r.cancelLive({...scope,...change})).outcome).toBe('unknown');
 expect(cancels).toBe(0);expect((await r.cancelLive(scope)).observedTerminal).toBe('cancelled');expect((await pending).status).toBe('cancelled');expect(await r.pendingInvocationKeys()).toEqual([]);
 expect((await new DshParallelRunner(s.target,s.engine).recover(scope))?.status).toBe('cancelled');
 s.engine.execute=async()=>{starts++;return new Promise(resolve=>finish=resolve);};const next=r.invoke({...request,invocationRef:'invocation:next'},{requestSha256});while(starts<2)await new Promise(resolve=>setTimeout(resolve,1));expect((await r.cancelLive(scope)).outcome).toBe('unknown');expect(cancels).toBe(1);finish({status:'succeeded',output:'next',completedAt:new Date().toISOString()});await next;expect(starts).toBe(2);expect(r.capabilities.cancel).toBe(false);
});
it('unknown internal cancellation does not release an uncertain session',async()=>{
 const s=await setup();let fail!:(e:Error)=>void;s.engine.execute=()=>new Promise((_resolve,reject)=>fail=reject);s.engine.cancel=async()=>({outcome:'unknown',acknowledgedAt:new Date().toISOString()});const r=new DshParallelRunner(s.target,s.engine);const request={...s.request,resultPersistence:'durable-v1' as const};const {prompt:_p,resultPersistence:_rp,...base}=request;const scope={...base,requestSha256:'a'.repeat(64)};
 const pending=r.invoke(request,{requestSha256:scope.requestSha256});const rejected=expect(pending).rejects.toThrow(/unknown/);while(!fail)await new Promise(resolve=>setTimeout(resolve,1));expect((await r.cancelLive(scope)).outcome).toBe('unknown');await expect(r.invoke({...request,invocationRef:'invocation:next'},{requestSha256:scope.requestSha256})).rejects.toThrow(/busy|unknown/);fail(Error('lost'));await rejected;expect(await r.pendingInvocationKeys()).toHaveLength(1);
});

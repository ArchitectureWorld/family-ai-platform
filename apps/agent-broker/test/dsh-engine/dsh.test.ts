import { it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DshRuntime, readConfiguredDshBindings } from '../../src/dsh-engine/dsh.js';
import type { StartRuntimeRunInput } from '../../src/dsh-engine/contract.js';
const binding = { canvasAgentBindingId: 'b', isolationKey: 'family:a', endpointRef: 'http://127.0.0.1:32100' };
function fixture(reason = 'completed', accepted = true, extraTurn = false, claim = true, foreignInput: boolean | string = false) {
    const dir = mkdtempSync(join(tmpdir(), 'canvas-dsh-'));
    let prompts = 0;
    let requestId = '';
    let cursor = 0;
    const config = { authSubject: 'family:a', endpoint: binding.endpointRef, cookieFile: join(dir, 'cookie'), workspace: dir, stateDirectory: dir, models: [{ providerKey: 'configured', modelKey: 'model', displayName: 'Model', capabilities: { text: true } }], defaultModel: { providerKey: 'configured', modelKey: 'model' } };
    const transport = {
        async call(method: string, args: Record<string, unknown>) {
            const r = args.request as Record<string, unknown>;
            if (method === 'session/create')
                return { sessionId: 'external' };
            if (method === 'session/selectModel')
                return { selected: {} };
            if (method === 'session/state')
                return { cursor, running: false, pendingInput: [], queue: [] };
            if (method === 'session/prompt') {
                prompts++;
                requestId = String(r.requestId);
                return { accepted };
            }
            if (method === 'session/wait')
                return { reason: 'idle', state: { cursor: foreignInput ? 7 : extraTurn ? 6 : cursor, running: false, pendingInput: [], queue: [] } };
            throw new Error(method);
        },
        async *stream(_method: string, _args: Record<string, unknown>, signal?: AbortSignal) {
            yield { type: 'snapshot', cursor: 0, records: [], hasMore: false };
            if (claim) yield { type: 'event', event: { type: 'user/message', seq: 1, data: { turn: 1, source: { kind: 'user', rpcId: requestId } } } };
            yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a', revision: 0, index: 0, chunk: { type: 'text-delta', text: 'hello' } } };
            yield { type: 'event', event: { type: 'assistant/message', seq: 2, data: { turn: 1, message: { content: [{ type: 'text', text: 'hello' }] } } } };
            cursor = 3;
            yield { type: 'event', event: { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: reason, ...(reason === 'aborted' ? {reason:{kind:'user'}} : {}) } } } };
            if (extraTurn) {
                yield { type: 'event', event: { type: 'turn/start', seq: 4, data: { turn: 2 } } };
                if(foreignInput) yield { type: 'event', event: { type: 'user/message', seq: 5, data: { turn: 2, source: typeof foreignInput === 'string' ? {kind:foreignInput,form:'snapshot'} : { kind: 'user', rpcId: 'other-client' } } } };
                yield { type: 'event', event: { type: 'assistant/message', seq: foreignInput ? 6 : 5, data: { turn: 2, message: { content: [{ type: 'text', text: 'summary' }] } } } };
                cursor = foreignInput ? 7 : 6;
                yield { type: 'event', event: { type: 'turn/end', seq: foreignInput ? 7 : 6, data: { turn: 2, reason: { kind: 'error' } } } };
            }
            await new Promise<void>(resolve => { if (signal?.aborted)
                resolve();
            else
                signal?.addEventListener('abort', () => resolve(), { once: true }); });
        }
    };
    const create = (options: {cancellationTimeoutMs?:number} = {}) => new DshRuntime(() => config, () => transport, {admissionTimeoutMs:10,...options});
    return { create, prompts: () => prompts };
}
const sessionInput = { commandId: 'c', binding, canvasSessionId: 's', model: { providerKey: 'configured', modelKey: 'model' }, toolPolicy: { allowedToolKeys: [], deniedToolKeys: [], approvalRequiredToolKeys: [] }, context: [] };
it('creates persistent mapping and restores the same external session after adapter restart', async () => {
    const f = fixture();
    const a = f.create();
    const created = await a.createSession(sessionInput);
    const restored = await f.create().loadSession({ commandId: 'l', binding, canvasSessionId: 's', externalSessionRef: created.externalSessionRef });
    expect(restored.externalSessionRef).toBe('external');
    expect(restored.historyDigest).toBe(created.historyDigest);
    await expect(a.loadSession({ commandId: 'l', binding: { ...binding, isolationKey: 'family:other' }, canvasSessionId: 's', externalSessionRef: 'external' })).rejects.toThrow();
});
it('does not confuse acceptance with completion and rejects changed idempotent payload', async () => {
    const f = fixture();
    const runtime = f.create();
    const session = await runtime.createSession(sessionInput);
    const run: StartRuntimeRunInput = { ...sessionInput, canvasRunId: 'run', idempotencyKey: 'key', externalSessionRef: 'external', expectedHistoryDigest: session.historyDigest!, prompt: { canvasMessageId: 'p', role: 'user', content: 'hi' } };
    await runtime.startRun(run);
    expect(f.prompts()).toBe(1);
    await runtime.startRun(run);
    expect(f.prompts()).toBe(1);
    await expect(runtime.startRun({ ...run, prompt: { ...run.prompt, content: 'different' } })).rejects.toThrow();
    const events = [];
    for await (const event of runtime.streamRunEvents({ binding, canvasRunId: 'run' }))
        events.push(event);
    expect(events.map(e => e.type)).toEqual(['run.accepted', 'run.started', 'model.output.delta', 'message.completed', 'run.completed']);
    expect((await runtime.describe(binding)).capabilities.cancellation).toBe('unsupported');
});
it('a durable error turn never produces run.completed', async () => {
    const f = fixture('error');
    const runtime = f.create();
    const session = await runtime.createSession(sessionInput);
    await runtime.startRun({ ...sessionInput, canvasRunId: 'bad', idempotencyKey: 'bad', externalSessionRef: 'external', expectedHistoryDigest: session.historyDigest!, prompt: { canvasMessageId: 'p', role: 'user', content: 'hi' } });
    const events = [];
    for await (const event of runtime.streamRunEvents({ binding, canvasRunId: 'bad' }))
        events.push(event);
    expect(events.at(-1)?.type).toBe('run.failed');
    expect(events.some(e => e.type === 'run.completed')).toBe(false);
});
it('malformed prompt acknowledgement is not accepted as a run', async () => {
    const f = fixture('completed', false);
    const runtime = f.create();
    const session = await runtime.createSession(sessionInput);
    await expect(runtime.startRun({ ...sessionInput, canvasRunId: 'invalid', idempotencyKey: 'invalid', externalSessionRef: 'external', expectedHistoryDigest: session.historyDigest!, prompt: { canvasMessageId: 'p', role: 'user', content: 'hi' } })).rejects.toMatchObject({ code: 'protocol_error' });
});
it('drains follow through the whole-agent idle cursor and does not hide later summary failure', async () => {
    const f = fixture('completed', true, true);
    const runtime = f.create();
    const session = await runtime.createSession(sessionInput);
    await runtime.startRun({ ...sessionInput, canvasRunId: 'multi', idempotencyKey: 'multi', externalSessionRef: 'external', expectedHistoryDigest: session.historyDigest!, prompt: { canvasMessageId: 'p', role: 'user', content: 'hi' } });
    const events = [];
    for await (const event of runtime.streamRunEvents({ binding, canvasRunId: 'multi' }))
        events.push(event);
    expect(events.filter(e => e.type === 'message.completed')).toHaveLength(2);
    expect(events.at(-1)?.type).toBe('run.failed');
});
it('rejects two member bindings sharing a workspace or cookie reference', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-config-'));
    const file = join(root, 'bindings.json');
    const prior = process.env.DSH_BINDINGS_FILE;
    process.env.DSH_BINDINGS_FILE = file;
    const base = { authSubject: 'family:' + 'a'.repeat(64), endpoint: 'http://127.0.0.1:32100', cookieFile: join(root, 'a-cookie'), workspace: join(root, 'workspace'), stateDirectory: join(root, 'a-state'), models: [{ providerKey: 'p', modelKey: 'm', displayName: 'M', capabilities: {} }], defaultModel: { providerKey: 'p', modelKey: 'm' } };
    try {
        writeFileSync(file, JSON.stringify({ bindings: [base, { ...base, authSubject: 'family:' + 'b'.repeat(64), endpoint: 'http://127.0.0.1:32101', stateDirectory: join(root, 'b-state') }] }));
        expect(() => readConfiguredDshBindings()).toThrow('duplicate');
    }
    finally {
        if (prior === undefined)
            delete process.env.DSH_BINDINGS_FILE;
        else
            process.env.DSH_BINDINGS_FILE = prior;
    }
});
it('bounds follow opening even after websocket connection succeeds', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-opening-'));
    const config = { authSubject: 'family:a', endpoint: binding.endpointRef, cookieFile: join(root, 'cookie'), workspace: root, stateDirectory: root, models: [{ providerKey: 'configured', modelKey: 'model', displayName: 'Model', capabilities: {} }], defaultModel: { providerKey: 'configured', modelKey: 'model' } };
    const runtime = new DshRuntime(() => config, () => ({
        async call(method: string) { if (method === 'session/create')
            return { sessionId: 'external' }; if (method === 'session/selectModel')
            return {}; return { cursor: 0, running: false, queue: [] }; },
        async *stream(_method: string, _args: Record<string, unknown>, signal?: AbortSignal) { await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true })); yield* []; }
    }), { snapshotTimeoutMs: 10 });
    const session = await runtime.createSession(sessionInput);
    await expect(runtime.startRun({ ...sessionInput, canvasRunId: 'opening', idempotencyKey: 'opening', externalSessionRef: 'external', expectedHistoryDigest: session.historyDigest!, prompt: { canvasMessageId: 'p', role: 'user', content: 'hi' } })).rejects.toMatchObject({code:'runtime_unavailable',operationEffect:'not-applied'});
}, 1000);

it('accepted input that is never claimed becomes reconciliation instead of running forever',async()=>{
 const f=fixture('error',true,false,false);const runtime=f.create();const session=await runtime.createSession(sessionInput);
 await runtime.startRun({...sessionInput,canvasRunId:'unclaimed',idempotencyKey:'unclaimed',externalSessionRef:'external',expectedHistoryDigest:session.historyDigest!,prompt:{canvasMessageId:'p',role:'user',content:'hi'}});
 const events: string[]=[];const collect=async()=>{for await(const event of runtime.streamRunEvents({binding,canvasRunId:'unclaimed'}))events.push(event.type);};
 await expect(collect()).rejects.toMatchObject({code:'runtime_unavailable'});expect(events).toEqual(['run.accepted']);
},1000);

it('does not absorb another native client input into the claimed run receipt', async () => {
 const f=fixture('completed',true,true,true,true);const runtime=f.create();
 const session=await runtime.createSession(sessionInput);
 await runtime.startRun({...sessionInput,canvasRunId:'owned',idempotencyKey:'owned',externalSessionRef:'external',expectedHistoryDigest:session.historyDigest!,prompt:{canvasMessageId:'p',role:'user',content:'mine'}});
 const events=[];
 await expect((async()=>{for await(const event of runtime.streamRunEvents({binding,canvasRunId:'owned'}))events.push(event);})()).rejects.toMatchObject({code:'history_diverged'});
 expect(events.filter(e=>e.type==='message.completed')).toHaveLength(1);
 expect(events.some(e=>e.type==='run.completed'||e.type==='run.failed')).toBe(false);
});

it.each(['runtime-context','skill-catalog','time-context'])('allows native %s user-message envelopes without mistaking them for another user input',async(kind)=>{
 const f=fixture('completed',true,true,true,kind);const runtime=f.create();const session=await runtime.createSession(sessionInput);
 await runtime.startRun({...sessionInput,canvasRunId:'context',idempotencyKey:'context',externalSessionRef:'external',expectedHistoryDigest:session.historyDigest!,prompt:{canvasMessageId:'p',role:'user',content:'mine'}});
 const events=[];for await(const event of runtime.streamRunEvents({binding,canvasRunId:'context'}))events.push(event);
 expect(events.filter(e=>e.type==='message.completed')).toHaveLength(2);expect(events.at(-1)?.type).toBe('run.failed');
});
it('authorized cancellation waits for native terminal and idle, not just admission', async () => {
 const f=fixture('aborted');const runtime=f.create();const session=await runtime.createSession(sessionInput);
 await runtime.startRun({...sessionInput,canvasRunId:'cancel-run',idempotencyKey:'cancel-key',externalSessionRef:'external',expectedHistoryDigest:session.historyDigest!,prompt:{canvasMessageId:'p',role:'user',content:'hi'}});
 let settled=false;
 const cancel=runtime.cancelRunAuthorized({commandId:'cancel',binding,canvasRunId:'cancel-run',externalRunRef:'cancel-run'},async request=>{expect(request).toEqual({sessionId:'external',requestId:'cancel-run'});return {accepted:true,requestId:'cancel-run',turn:1};}).then(result=>{settled=true;return result;});
 await new Promise(r=>setTimeout(r,5));expect(settled).toBe(false);
 const events=[];for await(const e of runtime.streamRunEvents({binding,canvasRunId:'cancel-run'}))events.push(e);
 const ack=await cancel;expect(ack.observedTerminal).toBe('cancelled');expect(ack.outcome).toBe('accepted');expect(events.at(-1)?.type).toBe('run.cancelled');
 expect((await runtime.describe(binding)).capabilities.cancellation).toBe('unsupported');
});
it('authorized cancellation rejects mismatched run identity without issuing native request',async()=>{
 const f=fixture();const runtime=f.create();const session=await runtime.createSession(sessionInput);
 await runtime.startRun({...sessionInput,canvasRunId:'identity',idempotencyKey:'identity',externalSessionRef:'external',expectedHistoryDigest:session.historyDigest!,prompt:{canvasMessageId:'p',role:'user',content:'hi'}});
 let called=false;await expect(runtime.cancelRunAuthorized({commandId:'c',binding,canvasRunId:'identity',externalRunRef:'another'},async()=>{called=true;return {accepted:true,requestId:'identity',turn:1};})).rejects.toThrow();expect(called).toBe(false);
 for await(const _e of runtime.streamRunEvents({binding,canvasRunId:'identity'})){}
});
it('cancel receipt alone times out unknown and blocks a successor even after old run ends',async()=>{
 const f=fixture();const runtime=f.create({cancellationTimeoutMs:5});const session=await runtime.createSession(sessionInput);
 const input:StartRuntimeRunInput={...sessionInput,canvasRunId:'uncertain',idempotencyKey:'uncertain',externalSessionRef:'external',expectedHistoryDigest:session.historyDigest!,prompt:{canvasMessageId:'p',role:'user',content:'hi'}};
 await runtime.startRun(input);
 expect((await runtime.cancelRunAuthorized({commandId:'c',binding,canvasRunId:'uncertain'},async()=>({accepted:true,requestId:'uncertain',turn:1}))).outcome).toBe('unknown');
 for await(const _e of runtime.streamRunEvents({binding,canvasRunId:'uncertain'})){}
 const current=await runtime.loadSession({...sessionInput,externalSessionRef:'external'});
 await expect(runtime.startRun({...input,canvasRunId:'next',idempotencyKey:'next',expectedHistoryDigest:current.historyDigest!})).rejects.toThrow('already exists');
 expect(f.prompts()).toBe(1);
});
it('completed native turn wins cancellation race instead of falsely reporting cancelled',async()=>{
 const f=fixture();const runtime=f.create();const session=await runtime.createSession(sessionInput);
 await runtime.startRun({...sessionInput,canvasRunId:'race',idempotencyKey:'race',externalSessionRef:'external',expectedHistoryDigest:session.historyDigest!,prompt:{canvasMessageId:'p',role:'user',content:'hi'}});
 const cancel=runtime.cancelRunAuthorized({commandId:'c',binding,canvasRunId:'race'},async()=>({accepted:true,requestId:'race',turn:1}));
 for await(const _e of runtime.streamRunEvents({binding,canvasRunId:'race'})){}
 expect((await cancel).observedTerminal).toBe('succeeded');
 let called=false;const retry=await runtime.cancelRunAuthorized({commandId:'retry',binding,canvasRunId:'race'},async()=>{called=true;throw Error();});expect(retry.outcome).toBe('already-terminal');expect(called).toBe(false);
});

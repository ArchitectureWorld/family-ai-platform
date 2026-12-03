import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve, dirname, basename, sep } from 'node:path';
import { DshGateway } from './dsh-gateway.js';
import { RuntimeAdapterError, RuntimeCapabilityError, type RuntimeAdapter, type RuntimeBindingContext, type RuntimeCapabilities, type RuntimeEvent, type CreateRuntimeSessionInput, type LoadRuntimeSessionInput, type StartRuntimeRunInput, type RuntimeModelEntry, type RuntimeSessionRef, type RuntimeCancelAck } from './contract.js';
export interface DshBindingConfiguration {
    authSubject: string;
    endpoint: string;
    cookieFile: string;
    workspace: string;
    stateDirectory: string;
    models: RuntimeModelEntry[];
    defaultModel: {
        providerKey: string;
        modelKey: string;
    };
}
interface Transport {
    call(method: string, args: Record<string, unknown>): Promise<unknown>;
    stream(method: string, args: Record<string, unknown>, signal?: AbortSignal): AsyncIterable<unknown>;
}
interface Session {
    canvasSessionId: string;
    externalSessionRef: string;
    bindingId: string;
}
interface Run {
    canvasRunId: string;
    canvasSessionId: string;
    externalSessionRef: string;
    bindingId: string;
    hash: string;
    key: string;
    acceptedAt: string;
    status: 'prepared' | 'accepted' | 'terminal';
    cancelPending?: boolean;
    terminalOutcome?: 'succeeded' | 'failed' | 'cancelled';
    terminalTurn?: number;
}
interface State {
    subject: string;
    sessions: Record<string, Session>;
    runs: Record<string, Run>;
}
const hash = (input: unknown) => 'sha256:' + createHash('sha256').update(JSON.stringify(input)).digest('hex');
const record = (value: unknown): Record<string, unknown> => {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new RuntimeAdapterError('protocol_error', 'Invalid DSH data');
    return value as Record<string, unknown>;
};
const unsupported = (key: keyof RuntimeCapabilities): never => { throw new RuntimeCapabilityError(key); };
const capabilities: RuntimeCapabilities = { persistentSessions: 'native', completedTurnPersistence: 'native', inFlightResume: 'unsupported', concurrentSessions: 'native', forkSession: 'unsupported', forkAtMessage: 'unsupported', eventReplay: 'unsupported', streamingText: 'native', streamingToolOutput: 'unsupported', typedFailures: 'adapter', cancellation: 'unsupported', toolApproval: 'unsupported', sessionModelSwitch: 'unsupported', sessionToolPolicy: 'unsupported', perSessionMcpPolicy: 'unsupported', clientIdempotency: 'adapter', exactlyOneTerminalEvent: 'adapter', snapshotRestore: 'unsupported', runtimeModelCatalog: 'adapter' };
/** Fail-closed mapping. Only server-managed files describe endpoint, cookie reference and model allowlist. */
export function readConfiguredDshBindings(): DshBindingConfiguration[] {
    const path = process.env.DSH_BINDINGS_FILE;
    if (!path || !isAbsolute(path))
        throw new Error('DSH_BINDINGS_FILE must reference an existing absolute server configuration');
    const data = record(JSON.parse(readFileSync(path, 'utf8')));
    if (!Array.isArray(data.bindings))
        throw new Error('Invalid DSH binding configuration');
    const bindings = data.bindings as DshBindingConfiguration[];
    const subjects = new Set<string>();
    const endpoints = new Set<string>();
    const roots = new Set<string>();
    const memberPaths: string[][] = [];
    const canonical = (path: string): string => { let current = resolve(path); const suffix: string[] = []; while (!existsSync(current)) {
        suffix.unshift(basename(current));
        const parent = dirname(current);
        if (parent === current)
            break;
        current = parent;
    } return join(realpathSync(current), ...suffix); };
    for (const b of bindings) {
        if (typeof b?.endpoint !== 'string' || ![b.cookieFile, b.workspace, b.stateDirectory].every(p => typeof p === 'string' && isAbsolute(p)))
            throw new Error('Invalid DSH binding configuration');
        new DshGateway({ endpoint: b.endpoint, cookie: 'validation-only' });
        b.endpoint = new URL(b.endpoint).origin;
        b.cookieFile = canonical(b.cookieFile);
        b.workspace = canonical(b.workspace);
        b.stateDirectory = canonical(b.stateDirectory);
        const paths = [b.cookieFile, b.workspace, b.stateDirectory];
        if (memberPaths.some(previous => previous.some(a => paths.some(c => a === c || a.startsWith(c + sep) || c.startsWith(a + sep)))))
            throw new Error('Invalid or duplicate DSH member paths');
        memberPaths.push(paths);
        if (!/^family:[a-f0-9]{64}$/.test(b.authSubject) || subjects.has(b.authSubject) || endpoints.has(b.endpoint) || roots.has(b.stateDirectory)
            || ![b.cookieFile, b.workspace, b.stateDirectory].every(p => typeof p === 'string' && isAbsolute(p))
            || !Array.isArray(b.models) || b.models.length === 0 || !b.models.some(m => m.providerKey === b.defaultModel?.providerKey && m.modelKey === b.defaultModel?.modelKey))
            throw new Error('Invalid or duplicate DSH binding configuration');
        new DshGateway({ endpoint: b.endpoint, cookie: 'validation-only' });
        subjects.add(b.authSubject);
        endpoints.add(b.endpoint);
        roots.add(b.stateDirectory);
    }
    return bindings;
}
const configured = (subject: string) => {
    const b = readConfiguredDshBindings().find(item => item.authSubject === subject);
    if (!b)
        throw new RuntimeAdapterError('binding_not_found', 'No DSH instance registered for this member', false, 'not-applied');
    return b;
};
export function resolveConfiguredDshBinding(authSubject: string) {
    const b = configured(authSubject);
    return { runtimeKind: 'dsh' as const, isolationKey: authSubject, endpointRef: b.endpoint, runtimeVersion: '0.2.2-rc.3', capabilities: { ...capabilities }, availableModels: b.models, defaultModelProviderKey: b.defaultModel.providerKey, defaultModelKey: b.defaultModel.modelKey };
}
export const createConfiguredDshRuntime = (): RuntimeAdapter => new DshRuntime(configured);
export class DshRuntime implements RuntimeAdapter {
    private readonly streams = new Map<string, {
        iterator: AsyncIterator<unknown>;
        abort: AbortController;
    }>();
    constructor(private readonly resolve: (subject: string) => DshBindingConfiguration, private readonly transportFactory: (config: DshBindingConfiguration) => Transport = (b) => new DshGateway({ endpoint: b.endpoint, cookie: readFileSync(b.cookieFile, 'utf8').trim() }), private readonly options: {
        snapshotTimeoutMs?: number; admissionTimeoutMs?: number; cancellationTimeoutMs?: number;
    } = {}) { }
    private config(binding: RuntimeBindingContext) { const b = this.resolve(binding.isolationKey); if (b.authSubject !== binding.isolationKey || binding.endpointRef !== b.endpoint)
        throw new RuntimeAdapterError('session_ownership_mismatch', 'DSH binding mismatch', false, 'not-applied'); return b; }
    private state<T>(b: DshBindingConfiguration, fn: (state: State) => T): T {
        mkdirSync(b.stateDirectory, { recursive: true, mode: 0o700 });
        const file = join(b.stateDirectory, 'canvas-runtime.json');
        const lock = file + '.lock';
        let fd: number;
        try {
            fd = openSync(lock, 'wx', 0o600);
        }
        catch {
            throw new RuntimeAdapterError('session_busy', 'DSH state lock requires reconciliation', true, 'not-applied');
        }
        try {
            const state: State = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { subject: b.authSubject, sessions: {}, runs: {} };
            if (state.subject !== b.authSubject)
                throw new RuntimeAdapterError('session_ownership_mismatch', 'DSH state owner mismatch');
            const result = fn(state);
            const temp = file + '.' + randomUUID();
            writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
            renameSync(temp, file);
            return result;
        }
        finally {
            closeSync(fd);
            unlinkSync(lock);
        }
    }
    private session(binding: RuntimeBindingContext, canvasId: string, external?: string) { const b = this.config(binding); return this.state(b, s => { const row = s.sessions[canvasId]; if (!row || row.bindingId !== binding.canvasAgentBindingId || (external && row.externalSessionRef !== external))
        throw new RuntimeAdapterError('session_not_found', 'DSH session mapping not found', false, 'not-applied'); return row; }); }
    private ref(session: Session, cursor: unknown): RuntimeSessionRef { if (!Number.isSafeInteger(cursor) || Number(cursor) < 0)
        throw new RuntimeAdapterError('protocol_error', 'Invalid DSH cursor'); return { externalSessionRef: session.externalSessionRef, runtimeVersion: '0.2.2-rc.3', replayStatus: 'complete', historyDigest: hash([session.externalSessionRef, cursor]), metadata: { cursor } }; }
    async describe(binding: RuntimeBindingContext) { this.config(binding); return { kind: 'dsh' as const, runtimeVersion: '0.2.2-rc.3', adapterVersion: '0.1.0', capabilities: { ...capabilities } }; }
    async health(binding: RuntimeBindingContext) { const b = this.config(binding); try {
        await this.transportFactory(b).call('session/list', { _request: {} });
        return { status: 'ready' as const, checkedAt: new Date().toISOString(), details: { version: '0.2.2-rc.3' } };
    }
    catch {
        return { status: 'unavailable' as const, checkedAt: new Date().toISOString(), details: {} };
    } }
    async listModels(binding: RuntimeBindingContext) { return this.config(binding).models; }
    private validate(input: CreateRuntimeSessionInput) { const b = this.config(input.binding); if (!b.models.some(m => m.providerKey === input.model.providerKey && m.modelKey === input.model.modelKey))
        throw new RuntimeAdapterError('model_not_available', 'Model is not configured for member', false, 'not-applied'); if (input.context.length)
        unsupported('snapshotRestore'); if (Object.values(input.toolPolicy).some(keys => keys.length))
        unsupported('sessionToolPolicy'); return b; }
    async createSession(input: CreateRuntimeSessionInput) {
        const b = this.validate(input);
        const existing = this.state(b, s => s.sessions[input.canvasSessionId]);
        if (existing)
            return this.loadSession({ ...input, externalSessionRef: existing.externalSessionRef });
        const gateway = this.transportFactory(b);
        const result = record(await gateway.call('session/create', { request: { sessionId: input.canvasSessionId, cwd: b.workspace } }));
        if (typeof result.sessionId !== 'string')
            throw new RuntimeAdapterError('protocol_error', 'Invalid DSH session identity');
        await gateway.call('session/selectModel', { request: { sessionId: result.sessionId, provider: input.model.providerKey, model: input.model.modelKey } });
        const session: Session = { canvasSessionId: input.canvasSessionId, externalSessionRef: result.sessionId, bindingId: input.binding.canvasAgentBindingId };
        this.state(b, s => { if (s.sessions[input.canvasSessionId])
            throw new RuntimeAdapterError('session_busy', 'Concurrent DSH session creation requires reconciliation'); s.sessions[input.canvasSessionId] = session; });
        return this.loadSession({ ...input, externalSessionRef: session.externalSessionRef });
    }
    async loadSession(input: LoadRuntimeSessionInput) { const session = this.session(input.binding, input.canvasSessionId, input.externalSessionRef); const state = record(await this.transportFactory(this.config(input.binding)).call('session/state', { request: { sessionId: session.externalSessionRef } })); return this.ref(session, state.cursor); }
    async listSessions(input: {
        binding: RuntimeBindingContext;
    }) { const b = this.config(input.binding); const rows = this.state(b, s => Object.values(s.sessions).filter(row => row.bindingId === input.binding.canvasAgentBindingId)); return { sessions: await Promise.all(rows.map(row => this.loadSession({ commandId: 'list', binding: input.binding, canvasSessionId: row.canvasSessionId, externalSessionRef: row.externalSessionRef }))) }; }
    async startRun(input: StartRuntimeRunInput) { return this.startRunInternal(input); }
    async startRunAuthorized(input: StartRuntimeRunInput, submit: (input: {sessionId:string;requestId:string;prompt:string})=>Promise<unknown>) {
        if(typeof submit!=="function") throw new RuntimeAdapterError("runtime_unavailable", "Private DSH admission unavailable");
        return this.startRunInternal(input,submit);
    }
    private async startRunInternal(input: StartRuntimeRunInput, submit?: (input: {sessionId:string;requestId:string;prompt:string})=>Promise<unknown>) {
        const b = this.validate(input);
        const session = this.session(input.binding, input.canvasSessionId, input.externalSessionRef);
        if (input.prompt.role !== 'user' || (typeof input.prompt.content !== 'string' || !input.prompt.content.trim()))
            throw new RuntimeAdapterError('context_rejected', 'DSH currently accepts text user input only', false, 'not-applied');
        const digest = hash([input.canvasSessionId, input.prompt, input.model, input.context, input.toolPolicy]);
        const prior = this.state(b, s => s.runs[input.canvasRunId]);
        if (prior) {
            if (prior.hash !== digest || prior.bindingId !== input.binding.canvasAgentBindingId || prior.key !== input.idempotencyKey)
                throw new RuntimeAdapterError('transcript_conflict', 'DSH idempotency payload conflict', false, 'not-applied');
            if (prior.status === 'prepared')
                throw new RuntimeAdapterError('runtime_unavailable', 'Prior DSH dispatch requires reconciliation', false, 'unknown');
            return { externalRunRef: prior.canvasRunId, acceptedAt: prior.acceptedAt };
        }
        const gateway = this.transportFactory(b);
        const state = record(await gateway.call('session/state', { request: { sessionId: session.externalSessionRef } }));
        if (this.ref(session, state.cursor).historyDigest !== input.expectedHistoryDigest)
            throw new RuntimeAdapterError('history_diverged', 'DSH history changed', false, 'not-applied');
        if (state.running === true || (Array.isArray(state.queue) && state.queue.length))
            throw new RuntimeAdapterError('session_busy', 'DSH session is busy', true, 'not-applied');
        const run: Run = { canvasRunId: input.canvasRunId, canvasSessionId: input.canvasSessionId, externalSessionRef: session.externalSessionRef, bindingId: input.binding.canvasAgentBindingId, hash: digest, key: input.idempotencyKey, acceptedAt: new Date().toISOString(), status: 'prepared' };
        this.state(b, s => { if (Object.values(s.runs).some(r => r.canvasSessionId === run.canvasSessionId && (r.status !== 'terminal' || r.cancelPending || r.key === run.key)))
            throw new RuntimeAdapterError('session_busy', 'DSH run already exists', true, 'not-applied'); s.runs[run.canvasRunId] = run; });
        const abort = new AbortController();
        const iterator = gateway.stream('session/follow', { request: { address: { kind: 'session', sessionId: session.externalSessionRef }, assistantStream: true, maxMessages: 100 } }, abort.signal)[Symbol.asyncIterator]();
        const openingTimer = setTimeout(() => abort.abort(), this.options.snapshotTimeoutMs ?? 10000);
        let mayHaveMutatedRuntime = false;
        try {
            const opening = await iterator.next();
            clearTimeout(openingTimer);
            if (opening.done || record(opening.value).type !== 'snapshot')
                throw new RuntimeAdapterError('protocol_error', 'DSH follow did not open a snapshot');
            mayHaveMutatedRuntime = true;
            await gateway.call('session/selectModel', { request: { sessionId: session.externalSessionRef, provider: input.model.providerKey, model: input.model.modelKey } });
            const acknowledgement = record(submit ? await submit({ sessionId: session.externalSessionRef, prompt: input.prompt.content, requestId: run.canvasRunId }) : await gateway.call('session/prompt', { request: { sessionId: session.externalSessionRef, requestId: run.canvasRunId, mode: 'queue', content: [{ type: 'text', text: input.prompt.content }] } }));
            if (acknowledgement.accepted !== true)
                throw new RuntimeAdapterError('protocol_error', 'Invalid DSH prompt acknowledgement');
            this.state(b, s => { s.runs[run.canvasRunId]!.status = 'accepted'; });
            this.streams.set(run.canvasRunId, { iterator, abort });
            return { externalRunRef: run.canvasRunId, acceptedAt: run.acceptedAt };
        }
        catch (error) {
            abort.abort();
            await iterator.return?.();
            if (!mayHaveMutatedRuntime) {
                this.state(b, s => { delete s.runs[run.canvasRunId]; });
                throw new RuntimeAdapterError('runtime_unavailable', 'DSH subscription did not open; no prompt was sent', true, 'not-applied');
            }
            throw error;
        }
        finally {
            clearTimeout(openingTimer);
        }
    }
    async *streamRunEvents(input: {
        binding: RuntimeBindingContext;
        canvasRunId: string;
        externalRunRef?: string;
        afterExternalEventRef?: string;
    }): AsyncIterable<RuntimeEvent> {
        const b = this.config(input.binding);
        const run = this.state(b, s => s.runs[input.canvasRunId]);
        if (!run || run.bindingId !== input.binding.canvasAgentBindingId)
            throw new RuntimeAdapterError('run_not_found', 'DSH run not found');
        if (input.afterExternalEventRef)
            unsupported('eventReplay');
        const live = this.streams.get(run.canvasRunId);
        if (!live)
            throw new RuntimeAdapterError('runtime_unavailable', 'DSH in-flight stream requires reconciliation after restart');
        let index = 0;
        let admitted = false;
        let currentTurn: unknown;
        let lastSeq = 0;
        let lastEndSeq = 0;
        let lastReason: unknown;
        let userAborted = false;
        let failureReason: unknown;
        let idleTarget: number | undefined;
        const seen = new Set<number>();
        const streamChunks = new Set<string>();
        const gateway = this.transportFactory(b);
        const base = () => ({ eventId: `${run.canvasRunId}:${++index}`, externalSequence: index, canvasSessionId: run.canvasSessionId, canvasRunId: run.canvasRunId, occurredAt: new Date().toISOString() });
        type Outcome = {
            kind: 'frame';
            result: IteratorResult<unknown>;
        } | {
            kind: 'wait';
            value: unknown;
        } | {
            kind: 'error';
            error: unknown;
        };
        const next = (): Promise<Outcome> => live.iterator.next().then(result => ({ kind: 'frame', result }), error => ({ kind: 'error', error }));
        const wait = (): Promise<Outcome> => gateway.call('session/wait', { request: { sessionId: run.externalSessionRef, timeoutMs: 30000 } }).then(value => ({ kind: 'wait', value }), error => ({ kind: 'error', error }));
        let admissionTimer: ReturnType<typeof setTimeout>;
        const admissionPromise = new Promise<Outcome>(resolve => { admissionTimer = setTimeout(() => resolve({kind:'error',error:new RuntimeAdapterError('runtime_unavailable','DSH accepted input was not claimed; reconciliation required',false,'unknown')}),this.options.admissionTimeoutMs??30000); });
        let framePromise = next();
        let waitPromise: Promise<Outcome> | undefined;
        try {
            yield { ...base(), type: 'run.accepted', externalRunRef: run.canvasRunId };
            while (true) {
                if (admitted && lastEndSeq > 0 && idleTarget !== undefined && lastSeq >= idleTarget) {
                    if (idleTarget < lastEndSeq) {
                        idleTarget = undefined;
                        waitPromise = wait();
                    }
                    else {
                        this.state(b, s => {
                            const row = s.runs[run.canvasRunId]!;
                            row.status = 'terminal';
                            row.terminalOutcome = lastReason === 'completed' && !failureReason ? 'succeeded' : userAborted ? 'cancelled' : 'failed';
                            if (typeof currentTurn === 'number') row.terminalTurn = currentTurn;
                        });
                        if (lastReason === 'completed' && !failureReason)
                            yield { ...base(), type: 'run.completed' };
                        else if (userAborted)
                            yield { ...base(), type: 'run.cancelled', reason: 'user' };
                        else
                            yield { ...base(), type: 'run.failed', code: 'internal_error', message: 'DSH turn did not complete successfully', retryable: false };
                        return;
                    }
                }
                const pending = waitPromise ? [framePromise, waitPromise] : [framePromise];
                if (!admitted) pending.push(admissionPromise);
                const outcome = await Promise.race(pending);
                if (outcome.kind === 'error')
                    throw outcome.error;
                if (outcome.kind === 'wait') {
                    waitPromise = undefined;
                    const result = record(outcome.value);
                    if (result.reason === 'idle') {
                        const state = record(result.state);
                        if (!Number.isSafeInteger(state.cursor))
                            throw new RuntimeAdapterError('protocol_error', 'Invalid DSH idle cursor');
                        idleTarget = Number(state.cursor);
                    }
                    else if (result.reason === 'timeout')
                        waitPromise = wait();
                    else if (result.reason === 'input-required') {
                        yield { ...base(), type: 'runtime.warning', code: 'input_required', message: 'DSH is waiting for input in its native interface; Canvas cannot approve this request.' };
                        waitPromise = new Promise<void>(resolve => setTimeout(resolve, 1000)).then(wait);
                    }
                    else
                        throw new RuntimeAdapterError('protocol_error', 'Invalid DSH wait state');
                    continue;
                }
                if (outcome.result.done)
                    throw new RuntimeAdapterError('runtime_unavailable', 'DSH stream ended without durable completion');
                const item = record(outcome.result.value);
                framePromise = next();
                if (item.type === 'assistant-stream' && admitted) {
                    const f = record(item.frame);
                    if (f.type === 'start' || (f.type === 'end' && record(f.outcome).kind === 'abandoned'))
                        yield { ...base(), type: 'runtime.warning', code: 'assistant_stream_reset', message: 'DSH has replaced the temporary assistant draft.' };
                    if (f.type === 'chunk') {
                        const key = JSON.stringify([f.attemptId, f.revision, f.index]);
                        if (streamChunks.has(key))
                            continue;
                        streamChunks.add(key);
                        const chunk = record(f.chunk);
                        if (chunk.type === 'text-delta' && typeof chunk.text === 'string')
                            yield { ...base(), type: 'model.output.delta', text: chunk.text };
                    }
                    continue;
                }
                if (item.type !== 'event')
                    continue;
                const event = record(item.event);
                const data = record(event.data);
                if (typeof event.seq !== 'number' || seen.has(event.seq))
                    continue;
                seen.add(event.seq);
                lastSeq = Math.max(lastSeq, event.seq);
                if (event.type === 'turn/start')
                    currentTurn = data.turn;
                // An inbox splice only queues input. Start is emitted when the corresponding user message is claimed.
                if (event.type === 'user/message') {
                    const source = record(data.source);
                    if (admitted && source.rpcId !== run.canvasRunId &&
                        (source.rpcId !== undefined || !['runtime-context', 'skill-catalog', 'time-context', 'model-selection', 'tool-registry', 'action-cards', 'working-directory', 'system-prompt', 'ptc-mode', 'plan-mode', 'compact-checkpoint'].includes(String(source.kind))))
                        throw new RuntimeAdapterError('history_diverged', 'Another native input requires reconciliation');
                    if (source.rpcId === run.canvasRunId && !admitted) {
                        admitted = true; clearTimeout(admissionTimer!);
                        currentTurn = data.turn ?? currentTurn;
                        yield { ...base(), type: 'run.started' };
                        waitPromise = wait();
                    }
                }
                if (!admitted)
                    continue;
                if (event.type === 'assistant/message') {
                    const message = record(data.message);
                    const content = Array.isArray(message.content) ? message.content.filter(c => record(c).type === 'text').map(c => String(record(c).text ?? '')).join('') : '';
                    yield { ...base(), type: 'message.completed', role: 'assistant', content, externalMessageRef: `${run.externalSessionRef}:${event.seq}` };
                }
                if (event.type === 'turn/end') {
                    if (currentTurn !== undefined && data.turn !== currentTurn)
                        throw new RuntimeAdapterError('protocol_error', 'DSH turn lineage mismatch');
                    lastEndSeq = event.seq;
                    lastReason = record(data.reason).kind;
                    userAborted = lastReason === 'aborted' && record(record(data.reason).reason).kind === 'user';
                    if (lastReason !== 'completed')
                        failureReason = lastReason;
                    if (!waitPromise && (idleTarget === undefined || idleTarget < lastEndSeq))
                        waitPromise = wait();
                }
            }
        }
        finally {
            clearTimeout(admissionTimer!);
            live.abort.abort();
            await live.iterator.return?.();
            this.streams.delete(run.canvasRunId);
        }
    }
    async forkSession() { return unsupported('forkSession'); }
    async cancelRun() { return unsupported('cancellation'); }
    /** Internal only: submit must atomically fence request identity in the native process.
     * No HTTP abort or transport acknowledgement is treated as a terminal outcome. */
    async cancelRunAuthorized(input: Parameters<RuntimeAdapter['cancelRun']>[0], submit: (request: {sessionId:string;requestId:string}) => Promise<unknown>): Promise<RuntimeCancelAck> {
        const b = this.config(input.binding);
        const run = this.state(b, s => s.runs[input.canvasRunId]);
        if (!run || run.bindingId !== input.binding.canvasAgentBindingId || (input.externalRunRef !== undefined && input.externalRunRef !== run.canvasRunId))
            throw new RuntimeAdapterError('run_not_found', 'DSH run not found', false, 'not-applied');
        const ack = (outcome: RuntimeCancelAck['outcome'], observedTerminal?: RuntimeCancelAck['observedTerminal']): RuntimeCancelAck => ({outcome, externalRunRef:run.canvasRunId, acknowledgedAt:new Date().toISOString(), ...(observedTerminal === undefined ? {} : {observedTerminal})});
        if (run.status === 'terminal' && !run.cancelPending) return ack('already-terminal',run.terminalOutcome);
        if (run.status !== 'accepted' || run.cancelPending || !this.streams.has(run.canvasRunId) || typeof submit !== 'function') return ack('unknown');
        this.state(b, s => {s.runs[run.canvasRunId]!.cancelPending = true;});
        const deadline = Date.now() + Math.max(1,Math.min(this.options.cancellationTimeoutMs ?? 30000,30000));
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const receipt = record(await Promise.race([
                submit({sessionId:run.externalSessionRef,requestId:run.canvasRunId}),
                new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('DSH cancellation unknown')),Math.max(1,deadline-Date.now()));})
            ]));
            if (receipt.accepted !== true || receipt.requestId !== run.canvasRunId || !Number.isSafeInteger(receipt.turn) || Number(receipt.turn)<1) return ack('unknown');
            while (Date.now() < deadline) {
                const current = this.state(b, s => s.runs[run.canvasRunId]);
                if (current?.status === 'terminal') {
                    if (current.terminalTurn !== receipt.turn || !current.terminalOutcome) return ack('unknown');
                    this.state(b,s=>{delete s.runs[run.canvasRunId]!.cancelPending;});
                    return ack('accepted',current.terminalOutcome);
                }
                await new Promise(resolve=>setTimeout(resolve,10));
            }
            return ack('unknown');
        } catch { return ack('unknown'); }
        finally {if(timer!==undefined)clearTimeout(timer);}
    }
    async respondToApproval() { return unsupported('toolApproval'); }
    async setSessionModel() { return unsupported('sessionModelSwitch'); }
    async setSessionToolPolicy() { return unsupported('sessionToolPolicy'); }
    async exportSnapshot() { return unsupported('snapshotRestore'); }
    async restoreSnapshot() { return unsupported('snapshotRestore'); }
    async shutdown() { for (const stream of this.streams.values())
        stream.abort.abort(); this.streams.clear(); }
}

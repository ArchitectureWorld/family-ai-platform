import type {RuntimeCancelAck} from './dsh-engine/contract.js';
import {validateDshInvocationProof, type DshInvocationProof} from './dshInvocationProof.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {agentInvocationResultV1Schema} from '@family-ai/contracts/federation';
import type { RecoveryScope } from './durableDelivery.js';
import type { AgentInvocationRequestV1, AgentInvocationResultV1, ProductId } from '@family-ai/contracts';

export interface DshParallelTarget {
  admissionSocket?: string;
  ownerScope: string;
  product: ProductId;
  agentRef: string;
  endpoint: string;
  stateDir: string;
  cookieFile: string;
  workspace: string;
  model: { provider: string; model: string };
}
export interface DshParallelEngine {
  cancel?(input: {target:DshParallelTarget;sessionKey:string;sessionId:string;requestId:string}):Promise<RuntimeCancelAck>;
  createSession(input: { target: DshParallelTarget; sessionKey: string }): Promise<{ sessionId: string }>;
  /** Resolve only after matched request's durable final output and native idle.
   * Connection loss / observer deadlines MUST reject, never synthesize cancellation. */
  execute(input: { target: DshParallelTarget; sessionKey: string; sessionId: string; requestId: string; prompt: string; timeoutMs: number; dshInvocationProof?: DshInvocationProof }): Promise<{ status: 'succeeded' | 'failed' | 'cancelled'; output: string; completedAt: string }>;
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
interface Intent { payloadHash: string; sessionKey: string; recoveryHash?: string }
interface Receipt { payloadHash: string; result: AgentInvocationResultV1 }

/** Server-only target. The configuration layer MUST reject shared endpoints, overlapping
 * homes/workspaces/state directories and cookie files across different member targets.
 * No stale-lock takeover: crashed/uncertain runs require native reconciliation by an operator.
 * Filesystem assumes a trusted, owner-only parent directory (not an untrusted writable tree). */
export class DshParallelRunner {
  readonly capabilities = Object.freeze({ cancel: false, fork: false, checkpoint: false, streaming: false });
  readonly requiresInvocationProof: boolean;
  private readonly live = new Map<string,{recoveryHash:string|undefined;input:{target:DshParallelTarget;sessionKey:string;sessionId:string;requestId:string};settled:Promise<AgentInvocationResultV1|null>}>();
  private readonly target: DshParallelTarget;
  private readonly scope: string;
  constructor(target: DshParallelTarget, private readonly engine: DshParallelEngine) {
    const endpoint = new URL(target.endpoint);
    if (endpoint.protocol !== 'http:' || (endpoint.hostname !== '127.0.0.1' || !endpoint.port) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') throw new Error('invalid loopback endpoint');
    if (![target.stateDir, target.workspace, target.cookieFile].every(isAbsolute)) throw new Error('absolute target paths required');
    if (target.admissionSocket !== undefined && (!isAbsolute(target.admissionSocket) || target.admissionSocket.length > 100)) throw Error('invalid admission socket');
    this.requiresInvocationProof = target.admissionSocket !== undefined;
    this.target = structuredClone(target);
    this.scope = hash([target.ownerScope, target.product, target.agentRef]);
  }
  cancel(): never { throw new Error('DSH cancel unsupported'); }
  fork(): never { throw new Error('DSH fork unsupported'); }
  checkpoint(): never { throw new Error('DSH checkpoint unsupported'); }
  stream(): never { throw new Error('DSH streaming unsupported'); }

  async invoke(request: AgentInvocationRequestV1, options: { signal?: AbortSignal; requestSha256?: string; dshInvocationProof?: DshInvocationProof } = {}): Promise<AgentInvocationResultV1> {
    const r = structuredClone(request);
    const proof = (this.requiresInvocationProof || options.dshInvocationProof !== undefined) ? validateDshInvocationProof(options.dshInvocationProof, r.invocationRef, options.requestSha256 ?? '') : undefined;
    if (options.requestSha256 !== undefined && (r.resultPersistence !== 'durable-v1' || !/^[a-f0-9]{64}$/.test(options.requestSha256))) throw new Error('invalid durable hash');
    const recoveryHash = options.requestSha256 === undefined ? undefined : this.recoveryHash({...r, requestSha256:options.requestSha256});
    if (r.actorContextRef !== this.target.ownerScope || r.agentRef !== this.target.agentRef || r.product !== this.target.product) throw new Error('scope mismatch');
    if (r.protocolVersion !== 1 || !r.localSessionRef || !r.invocationRef || !r.correlationRef || !r.prompt?.trim() || r.prompt.length > 12000 || !Number.isSafeInteger(r.timeoutMs) || r.timeoutMs < 1 || r.timeoutMs > 2147483647) throw new Error('invalid invocation');
    const sessionKey = hash([this.scope, r.localSessionRef]);
    const externalSessionRef = `external-session:dsh-${sessionKey}`;
    if (r.externalSessionRef && r.externalSessionRef !== externalSessionRef) throw new Error('session scope mismatch');
    // Optional external ref omitted/present is semantically equivalent for this mapped session.
    const payloadHash = hash({ ...r, externalSessionRef, requestSha256: options.requestSha256 });
    const invocationKey = hash([this.scope, r.invocationRef]);
    const dir = join(this.target.stateDir, 'runner', this.scope);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const bindingFile = join(dir, 'binding.json');
    const fingerprint = hash(this.target);
    try { await this.exclusive(bindingFile, { fingerprint }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    const binding = await this.read<{ fingerprint: string }>(bindingFile);
    if (binding?.fingerprint !== fingerprint) throw new Error('target binding conflict');
    const receiptFile = join(dir, `${invocationKey}.receipt.json`);
    const receipt = await this.read<Receipt>(receiptFile);
    if (receipt) { if (receipt.payloadHash !== payloadHash) throw new Error('invocation conflict'); return receipt.result; }
    const intentFile = join(dir, `${invocationKey}.intent.json`);
    const old = await this.read<Intent>(intentFile);
    if (old) { if (old.payloadHash !== payloadHash) throw new Error('invocation conflict'); throw new Error('execution unknown; reconciliation required'); }
    if (options.signal?.aborted) throw new Error('observer aborted; not submitted');
    const sessionLock = join(dir, `${sessionKey}.lock`);
    try { await this.exclusive(sessionLock, { sessionKey }); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('session busy or unknown'); throw e; }
    try {
      // Invocation lock/intent is shared across localSessionRef changes as well.
      await this.exclusive(intentFile, { payloadHash, sessionKey, ...(recoveryHash === undefined ? {} : {recoveryHash}) });
    } catch (e) { await unlink(sessionLock); if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('invocation conflict or unknown'); throw e; }
    const work = (async () => {
      try {
        const sessionFile = join(dir, `${sessionKey}.session.json`);
        let session = await this.read<{ sessionId: string }>(sessionFile);
        if (!session) {
          if (r.externalSessionRef) throw new Error('session mapping missing');
          session = await this.engine.createSession({ target: structuredClone(this.target), sessionKey });
          if (!session.sessionId) throw new Error('invalid native session');
          await this.atomic(sessionFile, session);
        }
        const input={target:structuredClone(this.target),sessionKey,sessionId:session.sessionId,requestId:`canvas-${invocationKey}`};
        let settle!:(result:AgentInvocationResultV1|null)=>void;
        const settled=new Promise<AgentInvocationResultV1|null>(resolve=>{settle=resolve;});
        const live={recoveryHash,input,settled};this.live.set(invocationKey,live);
        try {
        const terminal = await this.engine.execute({...input,prompt:r.prompt,timeoutMs:r.timeoutMs,...(proof === undefined ? {} : { dshInvocationProof: validateDshInvocationProof(proof, r.invocationRef, options.requestSha256 ?? '') })});
        if (!['succeeded', 'failed', 'cancelled'].includes(terminal.status) || typeof terminal.output !== 'string' || !terminal.output.trim() || terminal.output.length > 12000 || !Number.isFinite(Date.parse(terminal.completedAt))) throw new Error('invalid native terminal');
        const result: AgentInvocationResultV1 = { protocolVersion: 1, invocationRef: r.invocationRef, correlationRef: r.correlationRef, externalSessionRef, status: terminal.status, output: terminal.output.trim(), completedAt: terminal.completedAt };
        await this.atomic(receiptFile, { payloadHash, result });
        await unlink(sessionLock);
        settle(result);return result;
        } finally {settle(null);if(this.live.get(invocationKey)===live)this.live.delete(invocationKey);}
      } catch { throw new Error('execution unknown; reconciliation required'); }
    })();
    // Observer cancellation/timeout never kills the engine or frees an uncertain session.
    return new Promise((resolve, reject) => {
      const abort = () => reject(new Error('execution unknown; observer aborted'));
      const timer = setTimeout(() => reject(new Error('execution unknown; observer timeout')), r.timeoutMs);
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      void work.then(resolve, reject).finally(() => { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); });
    });
  }
  /** Internal only. Public cancellation remains disabled until native end-to-end validation. */
  async cancelLive(request:RecoveryScope):Promise<RuntimeCancelAck>{
    const unknown=():RuntimeCancelAck=>({outcome:'unknown',acknowledgedAt:new Date().toISOString()});
    if(request.actorContextRef!==this.target.ownerScope||request.product!==this.target.product||request.agentRef!==this.target.agentRef||!this.engine.cancel)return unknown();
    const live=this.live.get(this.requestExecutionKey(request));
    if(!live?.recoveryHash||live.recoveryHash!==this.recoveryHash(request))return unknown();
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {
      const receipt=await this.engine.cancel(structuredClone(live.input));
      if(receipt.outcome!=='accepted'&&receipt.outcome!=='already-terminal')return unknown();
      const result=await Promise.race([live.settled,new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),Math.max(1,Math.min(request.timeoutMs,30000)));})]);
      if(!result||!['succeeded','failed','cancelled'].includes(result.status))return unknown();
      return {outcome:receipt.outcome,observedTerminal:result.status as 'succeeded'|'failed'|'cancelled',acknowledgedAt:new Date().toISOString()};
    }catch{return unknown();}finally{if(timer!==undefined)clearTimeout(timer);}
  }
  requestExecutionKey(request: Pick<AgentInvocationRequestV1,'invocationRef'>): string {
    return hash([this.scope,request.invocationRef]);
  }
  /** Pending intent is a durable capacity reservation, including corrupt/partial intents.
   * Only a matching validated terminal receipt releases capacity. No stale timeout cleanup. */
  async pendingInvocationKeys(): Promise<string[]> {
    const dir=join(this.target.stateDir,'runner',this.scope);
    let files:string[];
    try{files=await readdir(dir);}catch(e){if(missing(e))return [];throw e;}
    const pending:string[]=[];
    for(const name of files.filter(name=>/^[a-f0-9]{64}\.intent\.json$/.test(name))){
      const key=name.slice(0,-'.intent.json'.length);
      try{
        const intent=await this.read<Intent>(join(dir,name));
        const receipt=await this.read<Receipt>(join(dir,`${key}.receipt.json`));
        const parsed=agentInvocationResultV1Schema.safeParse(receipt?.result);
        if(intent && receipt && typeof intent.payloadHash==='string' && receipt.payloadHash===intent.payloadHash && parsed.success &&
          ['succeeded','failed','cancelled'].includes(parsed.data.status) && this.requestExecutionKey(parsed.data)===key &&
          parsed.data.externalSessionRef===`external-session:dsh-${intent.sessionKey}`)continue;
      }catch{/* Partial/corrupt files stay occupied, never admit additional execution. */}
      pending.push(key);
    }
    return pending;
  }
  /** Read-only reconciliation: never calls the engine and never removes a fence. */
  async recover(request: RecoveryScope): Promise<AgentInvocationResultV1 | null> {
    if(request.actorContextRef!==this.target.ownerScope || request.product!==this.target.product || request.agentRef!==this.target.agentRef || !/^[a-f0-9]{64}$/.test(request.requestSha256)) return null;
    const dir=join(this.target.stateDir,'runner',this.scope);
    const binding=await this.read<{fingerprint:string}>(join(dir,'binding.json'));
    if(!binding) return null;
    if(binding.fingerprint!==hash(this.target)) throw new Error('target binding conflict');
    const key=hash([this.scope,request.invocationRef]);
    const intent=await this.read<Intent>(join(dir,`${key}.intent.json`));
    if(!intent || intent.recoveryHash!==this.recoveryHash(request)) return null;
    const receipt=await this.read<Receipt>(join(dir,`${key}.receipt.json`));
    return receipt && receipt.payloadHash===intent.payloadHash ? receipt.result : null;
  }
  private recoveryHash(r: RecoveryScope): string {
    return hash([r.protocolVersion,r.actorContextRef,r.product,r.agentRef,r.localSessionRef,r.invocationRef,r.correlationRef,r.requestSha256,r.timeoutMs,r.externalSessionRef??null]);
  }
  private async read<T>(file: string): Promise<T | undefined> {
    try {
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { return JSON.parse(await handle.readFile('utf8')) as T; } finally { await handle.close(); }
    } catch (e) { if (missing(e)) return undefined; throw e; }
  }
  private async exclusive(file: string, value: unknown): Promise<void> {
    const handle = await open(file, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); }
    await this.syncParent(file);
  }
  private async atomic(file: string, value: unknown): Promise<void> {
    const temp = `${file}.${randomUUID()}.tmp`;
    await this.exclusive(temp, value);
    await rename(temp, file);
    await this.syncParent(file);
  }
  private async syncParent(file: string): Promise<void> {
    const handle = await open(join(file, '..'), constants.O_RDONLY);
    try { await handle.sync(); } finally { await handle.close(); }
  }
}

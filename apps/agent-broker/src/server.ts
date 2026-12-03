import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile
} from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import net from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentInvocationRequestV1Schema,
  agentInvocationResultV1Schema,
  type AgentInvocationRequestV1,
  type AgentInvocationResultV1
} from "@family-ai/contracts/federation";
import {
  ControlledProcessError,
  runControlledProcess,
  brokerExecutionBudget,
  invocationTraceId
} from "@family-ai/provider-adapter-sdk";
import {
  AGENT_TARGETS,
  agentDescriptors,
  probeAgentTarget,
  resolveAgentTarget,
  type AgentAvailability,
  type AgentTarget
} from "./catalog.js";

import {DurableDelivery,type DeliveryIntent,type RecoveryScope} from "./durableDelivery.js";
import {createBoundedHealthProbe} from './boundedHealthProbe.js';
import {DshBrokerDispatcher} from './dshDispatcher.js';
import type {DshParallelRunner} from './dshParallelRunner.js';
import { DirectSessionCheckpoints } from "./directCheckpoint.js";

const MAX_REQUEST_BYTES = 128 * 1024;
const DEFAULT_MAX_STDOUT_BYTES = 64 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 16 * 1024;
const DEFAULT_TERMINATION_GRACE_MS = 250;
const RUNTIME_DIRECTORY_MODE = 0o700n;
const SOCKET_MODE = 0o660n;
const HERMES_SESSION_LINE = /^session_id:\s*([a-z0-9][a-z0-9_-]{1,99})$/gm;
const HERMES_SESSION_NOT_FOUND =
  /\bsession(?:\s+id)?\s+(?:was\s+)?not\s+found\b/i;
const HERMES_FATAL_DIAGNOSTIC =
  /(?:\b(?:authentication|credential|api\s+key)\b[^\n]{0,80}\b(?:failed|invalid|missing|required)\b|\b(?:failed|unable)\s+to\s+(?:initialize|start|resume)\b)/i;
const HERMES_UPSTREAM_FAILURE =
  /(?:^|\n)\s*api\s+call\s+failed(?:\s+after\s+\d+\s+retries)?\s*:\s*http\s+[45]\d{2}\b/i;

type InvocationFailureCode =
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_CANCELLED"
  | "PROVIDER_SESSION_NOT_FOUND"
  | "PROVIDER_RESPONSE_INVALID"
  | "PROVIDER_UNAVAILABLE";

const PUBLIC_FAILURE_OUTPUT: Record<InvocationFailureCode, string> = {
  PROVIDER_TIMEOUT: "个人助理响应超时，请稍后重试。",
  PROVIDER_CANCELLED: "个人助理请求已取消。",
  PROVIDER_SESSION_NOT_FOUND: "原个人助理会话已失效，请重新开始会话。",
  PROVIDER_RESPONSE_INVALID: "个人助理返回了无效响应，请稍后重试。",
  PROVIDER_UNAVAILABLE: "个人助理暂时不可用，请稍后重试。"
};

export interface AgentBrokerLogEntry {
  readonly event:
    | "broker_started"
    | "broker_stopped"
    | "invocation_completed"
    | "request_rejected"
    | "invocation_accepted"
    | "process_dispatched"
    | "process_finished"
    | "hermes_phase";
  readonly agentRef?: string;
  readonly status?: AgentInvocationResultV1["status"];
  readonly code?: string;
  readonly traceId?:string;
  readonly elapsedMs?:number;
  readonly budgetMs?:number;
  readonly executionMs?:number;
  readonly terminationGraceMs?:number;
  readonly returnMarginMs?:number;
  readonly phase?:string;
  readonly childElapsedMs?:number;
  readonly remainingExecutionMs?:number;
}

export interface AgentBrokerOptions {
  /** Explicit server-owned registry; empty by default. Does not grant Family entitlements. */
  readonly dshRunners?: ReadonlyMap<string,DshParallelRunner>;
  /** Internal test optin only; does not advertise cancellation capability. */
  readonly dshCancellationAgents?: readonly string[];
  readonly dshDisplayNames?: ReadonlyMap<string,string>;
  readonly dshRuntimeProbe?: (agentRef:string)=>Promise<boolean>;
  readonly runtimeDirectory: string;
  readonly socketPath: string;
  readonly executable: string;
  readonly prefixArgs?: readonly string[];
  readonly processCwd?: (target: AgentTarget) => string;
  readonly checkpointHome?: (target: AgentTarget) => string;
  readonly nativeRuntimeRoot?: string;
  readonly runtimeProbe?: (target: AgentTarget, executable: string) => Promise<boolean>;
  readonly clock?: () => Date;
  readonly logger?: (entry: AgentBrokerLogEntry) => void;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
  readonly maxConcurrency?: number;
  readonly terminationGraceMs?: number;
  readonly lifecyclePython?: string;
  readonly renameNoReplace?: RenameNoReplace;
  readonly lifecycleTestHooks?: AgentBrokerLifecycleTestHooks;
}

export type RenameNoReplaceResult =
  | "renamed"
  | "destination_exists"
  | "unsupported"
  | "failed";
export type RenameNoReplace = (
  source: string,
  destination: string
) => Promise<RenameNoReplaceResult>;

export interface AgentBrokerLifecycleTestHooks {
  beforeCloseQuarantine?: () => Promise<void>;
  beforeStaleQuarantine?: () => Promise<void>;
  beforeRestore?: () => Promise<void>;
}

export interface AgentBroker {
  readonly server: Server;
  start(): Promise<void>;
  close(): Promise<void>;
}

interface OwnedSocket {
  readonly uid: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
}

interface OwnershipRecord {
  readonly protocolVersion: 1;
  readonly uid: string;
  readonly device: string;
  readonly inode: string;
}

interface ClaimedMarker {
  readonly parent: string;
  readonly directory: string;
}

interface ActiveInvocation {
  readonly abortController: AbortController;
  completion: Promise<void>;
  readonly invocation: AgentInvocationRequestV1;
  result?: AgentInvocationResultV1;
}

interface ConnectorOptions {
  readonly nativeRuntimeRoot?: string;
  readonly executable: string;
  readonly prefixArgs: readonly string[];
  readonly processCwd: (target: AgentTarget) => string;
  readonly clock: () => Date;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly maxConcurrency: number;
  readonly terminationGraceMs: number;
  readonly logger?:((entry:AgentBrokerLogEntry)=>void)|undefined;
}

interface SocketLifecycle {
  readonly renameNoReplace: RenameNoReplace;
  readonly hooks: AgentBrokerLifecycleTestHooks;
}

const RENAME_NOREPLACE_HELPER = fileURLToPath(
  new URL("../runtime/rename_noreplace.py", import.meta.url)
);

function scopedExternalSessionRef(target: AgentTarget, rawSessionId: string): string {
  return `external-session:hermes-${target.sessionScope}-${rawSessionId}`;
}

function rawSessionId(
  target: AgentTarget,
  externalSessionRef: string
): string | undefined {
  const prefix = `external-session:hermes-${target.sessionScope}-`;
  if (!externalSessionRef.startsWith(prefix)) return undefined;
  const raw = externalSessionRef.slice(prefix.length);
  return /^[a-z0-9][a-z0-9_-]{1,99}$/.test(raw) ? raw : undefined;
}

function placeholderSessionRef(
  target: AgentTarget,
  request: AgentInvocationRequestV1
): string {
  return (
    request.externalSessionRef ??
    scopedExternalSessionRef(target, "unavailable")
  );
}

function failedInvocation(
  target: AgentTarget,
  request: AgentInvocationRequestV1,
  clock: () => Date,
  code: InvocationFailureCode
): AgentInvocationResultV1 {
  return agentInvocationResultV1Schema.parse({
    protocolVersion: 1,
    invocationRef: request.invocationRef,
    correlationRef: request.correlationRef,
    status:
      code === "PROVIDER_TIMEOUT"
        ? "timed_out"
        : code === "PROVIDER_CANCELLED"
          ? "cancelled"
          : "failed",
    output: PUBLIC_FAILURE_OUTPUT[code],
    completedAt: clock().toISOString(),
    externalSessionRef: placeholderSessionRef(target, request)
  });
}

export class HermesStdinConnector {
  private readonly options: ConnectorOptions;

  constructor(options: ConnectorOptions) {
    this.options = options;
  }

  async controlNative(target:AgentTarget,scope:{actorContextRef:string;product:string;agentRef:string;localSessionRef:string},operation:string,input:{externalSessionRef?:string;checkpointRef?:string;historySha256?:string}):Promise<object> {
    const resume=input.externalSessionRef===undefined?undefined:rawSessionId(target,input.externalSessionRef);
    const result=await runControlledProcess({executable:this.options.executable,prefixArgs:this.options.prefixArgs,args:[],cwd:this.options.processCwd(target),allowedEnvironment:[["HERMES_HOME",target.home]],stdin:JSON.stringify({protocolVersion:1,profile:target.profile,query:"__broker_session_control__",nativeScope:scope,nativeOperation:operation,...(this.options.nativeRuntimeRoot===undefined?{}:{nativeRuntimeRoot:this.options.nativeRuntimeRoot}),...(resume===undefined?{}:{resume}),...(input.checkpointRef===undefined?{}:{checkpointRef:input.checkpointRef}),...(input.historySha256===undefined?{}:{historySha256:input.historySha256})})+"\n",timeoutMs:30_000,terminationGraceMs:this.options.terminationGraceMs,maxStdoutBytes:MAX_REQUEST_BYTES,maxStderrBytes:DEFAULT_MAX_STDERR_BYTES,maxStdinBytes:MAX_REQUEST_BYTES,maxConcurrency:this.options.maxConcurrency});
    if(result.exitCode!==0 || result.aborted || result.timedOut)throw new Error("CHECKPOINT_UNAVAILABLE");
    const parsed=JSON.parse(result.stdout) as {error?:{code?:string};sessionId?:string};
    if(parsed.error)throw new Error(parsed.error.code ?? "CHECKPOINT_UNAVAILABLE");
    if(!parsed.sessionId || !/^hermes-native-[a-f0-9]{32}$/.test(parsed.sessionId))throw new Error("CHECKPOINT_RESPONSE_INVALID");
    const {sessionId,...rest}=parsed;
    return {...rest,externalSessionRef:scopedExternalSessionRef(target,sessionId)};
  }

  async invoke(
    target: AgentTarget,
    request: AgentInvocationRequestV1,
    abortSignal?: AbortSignal,
    deadlineAt = Date.now() + request.timeoutMs,
    delivery?: {store:DurableDelivery;intent:DeliveryIntent}
  ): Promise<AgentInvocationResultV1> {
    const continuationSession = request.externalSessionRef
      ? rawSessionId(target, request.externalSessionRef)
      : undefined;
    if (request.externalSessionRef && !continuationSession) {
      return failedInvocation(
        target,
        request,
        this.options.clock,
        "PROVIDER_RESPONSE_INVALID"
      );
    }

    const started=deadlineAt-request.timeoutMs,traceId=invocationTraceId(request.invocationRef,request.correlationRef);
    const budget=brokerExecutionBudget(request.timeoutMs,this.options.terminationGraceMs);
    const frame = {
      traceId,
      protocolVersion: 1,
      profile: target.profile,
      query: request.prompt,
      nativeScope:{actorContextRef:request.actorContextRef,product:request.product,agentRef:request.agentRef,localSessionRef:request.localSessionRef},
      ...(delivery===undefined?{}:{nativeDelivery:delivery.intent}),
      nativeAudit:{invocationRef:request.invocationRef,correlationRef:request.correlationRef},
      ...(this.options.nativeRuntimeRoot===undefined?{}:{nativeRuntimeRoot:this.options.nativeRuntimeRoot}),
      ...(continuationSession === undefined
        ? {}
        : { resume: continuationSession })
    };
    const processAbort = new AbortController();
    let abortCause: "deadline" | "cancelled" | undefined;
    const cancel = () => {
      abortCause ??= "cancelled";
      if(delivery)delivery.store.fence(delivery.intent);
      processAbort.abort();
    };
    if (abortSignal?.aborted) cancel();
    else abortSignal?.addEventListener("abort", cancel, { once: true });
    const remainingMs = Math.max(0, deadlineAt-budget.terminationGraceMs-budget.returnMarginMs-Date.now());
    let deadline: NodeJS.Timeout | undefined;
    if (remainingMs === 0) {
      abortCause ??= "deadline";
      if(delivery)delivery.store.fence(delivery.intent);
      processAbort.abort();
    } else {
      deadline = setTimeout(() => {
        abortCause ??= "deadline";
        if(delivery)delivery.store.fence(delivery.intent);
      processAbort.abort();
      }, remainingMs);
    }

    try {
      safeLog(this.options.logger,{event:'process_dispatched',agentRef:target.agentRef,traceId,elapsedMs:Date.now()-started,budgetMs:request.timeoutMs,remainingExecutionMs:remainingMs,...budget});
      if(remainingMs===0)return failedInvocation(target,request,this.options.clock,'PROVIDER_TIMEOUT');
      const result = await runControlledProcess({
        executable: this.options.executable,
        prefixArgs: this.options.prefixArgs,
        args: [],
        cwd: this.options.processCwd(target),
        allowedEnvironment: [["HERMES_HOME", target.home]],
        stdin: `${JSON.stringify(frame)}\n`,
        abortSignal: processAbort.signal,
        ...(delivery===undefined?{}:{onBeforeTerminate:()=>delivery.store.fence(delivery.intent)}),
        timeoutMs: Math.max(1, remainingMs),
        terminationGraceMs: budget.terminationGraceMs,
        maxStdoutBytes: this.options.maxStdoutBytes,
        maxStderrBytes: this.options.maxStderrBytes,
        maxStdinBytes: MAX_REQUEST_BYTES,
        maxConcurrency: this.options.maxConcurrency
      });
      safeLog(this.options.logger,{event:'process_finished',agentRef:target.agentRef,traceId,elapsedMs:Math.max(0,Date.now()-started)});
      for(const line of result.stderr.split('\n')){
        if(!line.startsWith('broker_phase:'))continue;
        try{const phase=JSON.parse(line.slice('broker_phase:'.length));if(Object.keys(phase).sort().join(',')==='elapsedMs,phase,traceId'&&phase.traceId===traceId&&Number.isInteger(phase.elapsedMs)&&phase.elapsedMs>=0&&phase.elapsedMs<=request.timeoutMs+5000&&['frame_validated','profile_scoped','cli_import_started','cli_import_ready','cli_started','cli_completed','direct_chat_started','direct_chat_completed'].includes(phase.phase))safeLog(this.options.logger,{event:'hermes_phase',agentRef:target.agentRef,traceId,phase:phase.phase,elapsedMs:Math.max(0,Date.now()-started),childElapsedMs:phase.elapsedMs});}catch{/* Never log private or malformed stderr. */}
      }
      if (result.timedOut || result.aborted) {
        return failedInvocation(
          target,
          request,
          this.options.clock,
          result.timedOut || abortCause === "deadline"
            ? "PROVIDER_TIMEOUT"
            : "PROVIDER_CANCELLED"
        );
      }

      if(delivery){const recovered=delivery.store.recover(delivery.intent);if(recovered?.status==="succeeded")return recovered;}
      const sessionMatches = [...result.stderr.matchAll(HERMES_SESSION_LINE)];
      const sessionId =
        sessionMatches.length === 1 ? sessionMatches[0]?.[1] : undefined;
      const output = result.stdout.trim();
      const validResponse =
        sessionId !== undefined &&
        (continuationSession === undefined || sessionId === continuationSession) &&
        output.length > 0 &&
        output.length <= 12_000 &&
        !HERMES_FATAL_DIAGNOSTIC.test(result.stderr) &&
        !HERMES_UPSTREAM_FAILURE.test(`${result.stdout}\n${result.stderr}`);

      if (
        result.exitCode !== 0 &&
        continuationSession &&
        HERMES_SESSION_NOT_FOUND.test(result.stderr)
      ) {
        return failedInvocation(
          target,
          request,
          this.options.clock,
          "PROVIDER_SESSION_NOT_FOUND"
        );
      }
      if (result.exitCode !== 0) {
        return failedInvocation(
          target,
          request,
          this.options.clock,
          "PROVIDER_UNAVAILABLE"
        );
      }
      if (!validResponse || !sessionId) {
        return failedInvocation(
          target,
          request,
          this.options.clock,
          "PROVIDER_RESPONSE_INVALID"
        );
      }

      // Toolful turns omit worker receipts; validated live completion still becomes
      // an immutable Node terminal through the normal result path.
      return agentInvocationResultV1Schema.parse({
        protocolVersion: 1,
        invocationRef: request.invocationRef,
        correlationRef: request.correlationRef,
        status: "succeeded",
        output,
        completedAt: this.options.clock().toISOString(),
        externalSessionRef: scopedExternalSessionRef(target, sessionId)
      });
    } catch (error) {
      const code: InvocationFailureCode =
        error instanceof ControlledProcessError &&
        (error.code === "STDOUT_LIMIT_EXCEEDED" ||
          error.code === "STDERR_LIMIT_EXCEEDED")
          ? "PROVIDER_RESPONSE_INVALID"
          : "PROVIDER_UNAVAILABLE";
      safeLog(this.options.logger,{event:"process_finished",agentRef:target.agentRef,traceId,elapsedMs:Math.max(0,Date.now()-started),code});
      return failedInvocation(target, request, this.options.clock, code);
    } finally {
      if (deadline) clearTimeout(deadline);
      abortSignal?.removeEventListener("abort", cancel);
    }
  }
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store"
  });
  response.end(payload);
}

function publicRequestError(
  code: string,
  message: string,
  category: "validation" | "availability" | "conflict" | "internal" = "validation",
  retryable = false
): object {
  return {
    error: {
      code,
      category,
      message,
      retryable
    }
  };
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > MAX_REQUEST_BYTES) throw new Error("REQUEST_TOO_LARGE");
    chunks.push(buffer);
  }
  if (bytes === 0) throw new Error("EMPTY_REQUEST");
  return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
}

function safeLog(
  logger: ((entry: AgentBrokerLogEntry) => void) | undefined,
  entry: AgentBrokerLogEntry
): void {
  try {
    logger?.(entry);
  } catch {
    // Logging must never change the Broker response or expose private process data.
  }
}

async function socketIsActive(socketPath: string): Promise<boolean> {
  return await new Promise((resolveSocket) => {
    const client = net.createConnection({ path: socketPath });
    const settle = (active: boolean) => {
      client.destroy();
      resolveSocket(active);
    };
    client.setTimeout(500, () => settle(true));
    client.once("connect", () => settle(true));
    client.once("error", (error: NodeJS.ErrnoException) => {
      settle(error.code !== "ECONNREFUSED" && error.code !== "ENOENT");
    });
  });
}

function processUid(): bigint {
  if (typeof process.getuid !== "function") {
    throw new Error("RuntimeDirectory UID validation is unavailable");
  }
  return BigInt(process.getuid());
}

async function validateRuntimeDirectory(runtimeDirectory: string): Promise<void> {
  const runtime = await lstat(runtimeDirectory, { bigint: true });
  if (!runtime.isDirectory() || runtime.isSymbolicLink()) {
    throw new Error("RuntimeDirectory must be a real directory");
  }
  if (runtime.uid !== processUid()) {
    throw new Error("RuntimeDirectory owner UID does not match Broker UID");
  }
  if ((runtime.mode & 0o777n) !== RUNTIME_DIRECTORY_MODE) {
    throw new Error("RuntimeDirectory mode must be 0700");
  }
}

function validateSocketMetadata(
  socket: Awaited<ReturnType<typeof lstat>>,
  label: string
): void {
  if (!socket.isSocket()) throw new Error(`${label} is not an owned socket`);
  if (BigInt(socket.uid) !== processUid()) {
    throw new Error(`${label} owner UID does not match Broker UID`);
  }
  if ((BigInt(socket.mode) & 0o777n) !== SOCKET_MODE) {
    throw new Error(`${label} mode must be 0660`);
  }
}

function markerDirectory(runtimeDirectory: string, socketPath: string): string {
  return join(runtimeDirectory, `.${basename(socketPath)}.owner`);
}

function metadataPath(directory: string): string {
  return join(directory, "metadata.json");
}

function ownershipRecord(socket: {
  uid: bigint;
  dev: bigint;
  ino: bigint;
}): OwnershipRecord {
  return {
    protocolVersion: 1,
    uid: socket.uid.toString(),
    device: socket.dev.toString(),
    inode: socket.ino.toString()
  };
}

function recordMatchesSocket(
  record: OwnershipRecord,
  socket: { uid: bigint; dev: bigint; ino: bigint }
): boolean {
  return (
    record.uid === socket.uid.toString() &&
    record.device === socket.dev.toString() &&
    record.inode === socket.ino.toString()
  );
}

async function readOwnershipRecord(directory: string): Promise<OwnershipRecord> {
  const marker = await lstat(directory, { bigint: true });
  if (
    !marker.isDirectory() ||
    marker.isSymbolicLink() ||
    marker.uid !== processUid() ||
    (marker.mode & 0o777n) !== RUNTIME_DIRECTORY_MODE
  ) {
    throw new Error("socket ownership marker is not an owned mode-0700 directory");
  }
  const path = metadataPath(directory);
  const metadata = await lstat(path, { bigint: true });
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.uid !== processUid() ||
    (metadata.mode & 0o777n) !== 0o600n ||
    metadata.size > 1024n
  ) {
    throw new Error("socket ownership marker metadata is invalid");
  }
  const value = JSON.parse(await readFile(path, "utf8")) as unknown;
  const candidate = value as {
    protocolVersion?: unknown;
    uid?: unknown;
    device?: unknown;
    inode?: unknown;
  };
  if (
    typeof value !== "object" ||
    value === null ||
    Object.keys(value).sort().join(",") !==
      "device,inode,protocolVersion,uid" ||
    candidate.protocolVersion !== 1 ||
    typeof candidate.uid !== "string" ||
    typeof candidate.device !== "string" ||
    typeof candidate.inode !== "string" ||
    !/^[0-9]+$/.test(candidate.uid) ||
    !/^[0-9]+$/.test(candidate.device) ||
    !/^[0-9]+$/.test(candidate.inode) ||
    BigInt(candidate.uid) !== processUid()
  ) {
    throw new Error("socket ownership marker record is invalid");
  }
  return value as OwnershipRecord;
}

async function removeMarkerDirectory(directory: string): Promise<void> {
  await unlink(metadataPath(directory));
  await rmdir(directory);
}

async function claimMarker(
  runtimeDirectory: string,
  publicMarker: string
): Promise<ClaimedMarker | undefined> {
  const parent = await mkdtemp(join(runtimeDirectory, ".socket-owner-claim-"));
  const directory = join(parent, "owner");
  try {
    await rename(publicMarker, directory);
    return { parent, directory };
  } catch (error) {
    await rmdir(parent);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function restoreClaim(
  claim: ClaimedMarker,
  publicMarker: string
): Promise<void> {
  await rename(claim.directory, publicMarker);
  await rmdir(claim.parent);
}

async function discardClaim(claim: ClaimedMarker): Promise<void> {
  await removeMarkerDirectory(claim.directory);
  await rmdir(claim.parent);
}

async function linuxRenameNoReplace(
  runtimeDirectory: string,
  python: string,
  source: string,
  destination: string
): Promise<RenameNoReplaceResult> {
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 2_000);
  try {
    const result = await runControlledProcess({
      executable: python,
      prefixArgs: [RENAME_NOREPLACE_HELPER],
      args: [],
      cwd: runtimeDirectory,
      allowedEnvironment: [],
      stdin: `${JSON.stringify({
        protocolVersion: 1,
        runtimeDirectory,
        source,
        destination
      })}\n`,
      abortSignal: abortController.signal,
      timeoutMs: 2_000,
      terminationGraceMs: 100,
      maxStdoutBytes: 1024,
      maxStderrBytes: 1024,
      maxStdinBytes: 16 * 1024,
      maxConcurrency: 16
    });
    if (result.exitCode !== 0 || result.timedOut || result.aborted) return "failed";
    const parsed = JSON.parse(result.stdout) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Object.keys(parsed).join(",") !== "status"
    ) {
      return "failed";
    }
    const status = (parsed as { status?: unknown }).status;
    return status === "renamed" ||
      status === "destination_exists" ||
      status === "unsupported" ||
      status === "failed"
      ? status
      : "failed";
  } catch {
    return "failed";
  } finally {
    clearTimeout(timeout);
  }
}

async function restoreQuarantinedPath(
  source: string,
  destination: string,
  lifecycle: SocketLifecycle
): Promise<void> {
  await lifecycle.hooks.beforeRestore?.();
  const result = await lifecycle.renameNoReplace(source, destination);
  if (result === "renamed") return;
  if (result === "destination_exists") {
    throw new Error("NOREPLACE destination exists; quarantined path preserved");
  }
  if (result === "unsupported") {
    throw new Error("NOREPLACE primitive is unsupported; quarantined path preserved");
  }
  throw new Error("NOREPLACE restore failed; quarantined path preserved");
}

async function prepareSocketPath(
  runtimeDirectory: string,
  socketPath: string,
  lifecycle: SocketLifecycle
): Promise<void> {
  if (!resolve(socketPath).startsWith(`${resolve(runtimeDirectory)}/`)) {
    throw new Error("socket path must be inside RuntimeDirectory");
  }
  await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 });
  await validateRuntimeDirectory(runtimeDirectory);
  const [runtimeRealPath, parentRealPath] = await Promise.all([
    realpath(runtimeDirectory),
    realpath(dirname(socketPath))
  ]);
  if (runtimeRealPath !== parentRealPath) {
    throw new Error("socket path must be directly owned by RuntimeDirectory");
  }
  const publicMarker = markerDirectory(runtimeDirectory, socketPath);
  const claim = await claimMarker(runtimeDirectory, publicMarker);
  let existing: BigIntStats | undefined;
  try {
    existing = await lstat(socketPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (claim) await restoreClaim(claim, publicMarker);
      throw error;
    }
  }
  if (!existing) {
    if (claim) {
      try {
        await readOwnershipRecord(claim.directory);
        await discardClaim(claim);
      } catch (error) {
        await restoreClaim(claim, publicMarker);
        throw error;
      }
    }
    return;
  }
  if (!claim) {
    validateSocketMetadata(existing, "socket path");
    throw new Error("socket path has no ownership marker");
  }
  let record: OwnershipRecord;
  try {
    validateSocketMetadata(existing, "socket path");
    record = await readOwnershipRecord(claim.directory);
  } catch (error) {
    await restoreClaim(claim, publicMarker);
    throw error;
  }
  if (!recordMatchesSocket(record, existing)) {
    await restoreClaim(claim, publicMarker);
    throw new Error("socket ownership marker does not match socket path");
  }
  if (await socketIsActive(socketPath)) {
    await restoreClaim(claim, publicMarker);
    throw new Error("socket path is already active");
  }

  const quarantine = await mkdtemp(
    join(runtimeDirectory, `.${basename(socketPath)}.stale-`)
  );
  const quarantinedSocket = join(quarantine, "socket");
  let moved = false;
  try {
    await lifecycle.hooks.beforeStaleQuarantine?.();
    await rename(socketPath, quarantinedSocket);
    moved = true;
    const quarantined = await lstat(quarantinedSocket, { bigint: true });
    validateSocketMetadata(quarantined, "quarantined socket");
    if (!recordMatchesSocket(record, quarantined)) {
      throw new Error("socket path changed during atomic stale quarantine");
    }
    await unlink(quarantinedSocket);
    moved = false;
    await rmdir(quarantine);
    await discardClaim(claim);
  } catch (error) {
    if (moved) {
      try {
        await restoreQuarantinedPath(
          quarantinedSocket,
          socketPath,
          lifecycle
        );
        moved = false;
      } catch (restoreError) {
        try {
          await restoreClaim(claim, publicMarker);
        } catch {
          // Keep the claimed marker private rather than overwriting a path.
        }
        throw restoreError;
      }
    }
    if (!moved) {
      try {
        await rmdir(quarantine);
      } catch {
        // A retained inode keeps its quarantine directory non-empty.
      }
    }
    try {
      await restoreClaim(claim, publicMarker);
    } catch {
      // A claimed marker stays isolated rather than overwriting another path.
    }
    throw error;
  }
}

async function publishSocket(
  runtimeDirectory: string,
  socketPath: string,
  privateSocketPath: string
): Promise<OwnedSocket> {
  const socket = await lstat(privateSocketPath, { bigint: true });
  validateSocketMetadata(socket, "private socket");
  const publicMarker = markerDirectory(runtimeDirectory, socketPath);
  await mkdir(publicMarker, { mode: 0o700 });
  try {
    await writeFile(
      metadataPath(publicMarker),
      JSON.stringify(ownershipRecord(socket)),
      { encoding: "utf8", flag: "wx", mode: 0o600 }
    );
    await link(privateSocketPath, socketPath);
    const published = await lstat(socketPath, { bigint: true });
    validateSocketMetadata(published, "published socket");
    if (published.dev !== socket.dev || published.ino !== socket.ino) {
      throw new Error("published socket inode does not match private listener");
    }
    await unlink(privateSocketPath);
    return { uid: published.uid, dev: published.dev, ino: published.ino };
  } catch (error) {
    try {
      const published = await lstat(socketPath, { bigint: true });
      if (published.dev === socket.dev && published.ino === socket.ino) {
        await unlink(socketPath);
      }
    } catch {
      // Never remove an unverified public path.
    }
    try {
      await removeMarkerDirectory(publicMarker);
    } catch {
      // A partial marker is left fail-closed for operator inspection.
    }
    throw error;
  }
}

async function removeOwnedPublication(
  runtimeDirectory: string,
  socketPath: string,
  ownedSocket: OwnedSocket,
  lifecycle: SocketLifecycle
): Promise<void> {
  const quarantine = await mkdtemp(
    join(runtimeDirectory, `.${basename(socketPath)}.close-`)
  );
  const quarantinedPath = join(quarantine, "replacement");
  let pathError: unknown;
  let moved = false;
  try {
    await lifecycle.hooks.beforeCloseQuarantine?.();
    await rename(socketPath, quarantinedPath);
    moved = true;
    const published = await lstat(quarantinedPath, { bigint: true });
    if (
      published.isSocket() &&
      published.uid === ownedSocket.uid &&
      published.dev === ownedSocket.dev &&
      published.ino === ownedSocket.ino
    ) {
      await unlink(quarantinedPath);
      moved = false;
    } else {
      await restoreQuarantinedPath(
        quarantinedPath,
        socketPath,
        lifecycle
      );
      moved = false;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") pathError = error;
  }
  if (!moved) {
    try {
      await rmdir(quarantine);
    } catch (error) {
      pathError ??= error;
    }
  }

  const publicMarker = markerDirectory(runtimeDirectory, socketPath);
  const claim = await claimMarker(runtimeDirectory, publicMarker);
  if (!claim) {
    pathError ??= new Error("owned socket marker disappeared during close");
  } else {
    try {
      const record = await readOwnershipRecord(claim.directory);
      if (!recordMatchesSocket(record, ownedSocket)) {
        throw new Error("owned socket marker changed during close");
      }
      await discardClaim(claim);
    } catch (error) {
      try {
        await restoreClaim(claim, publicMarker);
      } catch {
        // Preserve the claimed marker without overwriting another path.
      }
      pathError ??= error;
    }
  }
  if (pathError) throw pathError;
}

async function defaultServiceProbe(
  serviceName: string,
  runtimeDirectory: string
): Promise<boolean> {
  const allowedEnvironment: Array<readonly [string, string]> = [];
  for (const key of ["HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const) {
    const value = process.env[key];
    if (value !== undefined) allowedEnvironment.push([key, value]);
  }
  try {
    const result = await runControlledProcess({
      executable: "/usr/bin/systemctl",
      args: ["--user", "is-active", "--quiet", serviceName],
      cwd: runtimeDirectory,
      allowedEnvironment,
      timeoutMs: 2_000,
      terminationGraceMs: 100,
      maxStdoutBytes: 1024,
      maxStderrBytes: 1024,
      maxConcurrency: 2
    });
    return result.exitCode === 0 && !result.timedOut && !result.aborted;
  } catch {
    return false;
  }
}

export function createAgentBroker(options: AgentBrokerOptions): AgentBroker {
  const dshRunners = new Map(options.dshRunners);
  const dsh = new DshBrokerDispatcher(dshRunners,options.maxConcurrency ?? 2,options.dshCancellationAgents ?? []);
  const clock = options.clock ?? (() => new Date());
  const maxConcurrency = options.maxConcurrency ?? 2;
  if (
    !Number.isInteger(maxConcurrency) ||
    maxConcurrency < 1 ||
    maxConcurrency > 16
  ) {
    throw new Error("Broker maxConcurrency must be between 1 and 16");
  }
  const lifecycle: SocketLifecycle = {
    renameNoReplace:
      options.renameNoReplace ??
      ((source, destination) =>
        linuxRenameNoReplace(
          options.runtimeDirectory,
          options.lifecyclePython ?? "/usr/bin/python3",
          source,
          destination
        )),
    hooks: options.lifecycleTestHooks ?? {}
  };
  const connector = new HermesStdinConnector({
    ...(options.nativeRuntimeRoot===undefined?{}:{nativeRuntimeRoot:options.nativeRuntimeRoot}),
    executable: options.executable,
    prefixArgs: options.prefixArgs ?? [],
    processCwd: options.processCwd ?? ((target) => target.home),
    clock,
    maxStdoutBytes: options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
    maxStderrBytes: options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES,
    maxConcurrency,
    terminationGraceMs:
      options.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS,
    logger:options.logger
  });
  const runtimeProbe =
    options.runtimeProbe ??
    ((target: AgentTarget, executable: string) =>
      probeAgentTarget(target, executable, (serviceName) =>
        defaultServiceProbe(serviceName, options.runtimeDirectory)
      ));

  const statuses = async (): Promise<Map<string, AgentAvailability>> => {
    const results = await Promise.all(
      AGENT_TARGETS.map(async (target) => [
        target.agentRef,
        (await runtimeProbe(target, options.executable))
          ? "available"
          : "unavailable"
      ] as const)
    );
    return new Map(results);
  };

  const dshHealth = createBoundedHealthProbe(options.dshRuntimeProbe ?? (async () => false));
  const descriptors = async () => agentDescriptors(await statuses(),clock(),await Promise.all([...dshRunners.keys()].map(async agentRef=>({agentRef,displayName:options.dshDisplayNames?.get(agentRef)??agentRef,status:(await dshHealth(agentRef))?'available' as const:'unavailable' as const}))));
  const checkpointHome = options.checkpointHome ?? ((target:AgentTarget) => target.profile === "default" ? target.home : join(target.home,"profiles",target.profile));
  const deliveryStore=new DurableDelivery(options.runtimeDirectory);
  const activeInvocations = new Set<ActiveInvocation>();
  const sessionControlLocks = new Set<string>();
  const sessionKey = (r: {actorContextRef:string;product:string;agentRef:string;localSessionRef:string}) => JSON.stringify([r.actorContextRef,r.product,r.agentRef,r.localSessionRef]);
  // Bounded, process-local terminal receipts. Gateway owns durable audit state.
  const controlReceipts = new Map<string, ActiveInvocation>();
  const controlScope = (r: Pick<AgentInvocationRequestV1,"product" | "actorContextRef" | "agentRef" | "localSessionRef" | "invocationRef" | "correlationRef">) => JSON.stringify([r.product,r.actorContextRef,r.agentRef,r.localSessionRef,r.invocationRef,r.correlationRef]);
  let admittedInvocations = 0;
  let acceptingInvocations = false;
  const server = http.createServer(async (request, response) => {
    const receivedAt = Date.now();
    let bodyPromise:Promise<unknown>|undefined;
    const readBody=()=>bodyPromise??=(readJson(request));
    try {
      if(request.method==='POST' && ['/v1/invocations','/v1/invocations/recover','/v1/invocations/cancel','/v1/sessions/describe','/v1/sessions/checkpoint','/v1/sessions/restore'].includes(request.url??'')) {
        let body:unknown; try{body=await readBody();}catch{ /* Preserve the existing route-specific validation below. */ }
        const ref=body && typeof body==='object' ? (body as {agentRef?:unknown}).agentRef : undefined;
        if(typeof ref==='string' && dsh.has(ref)) {
          if(request.url==='/v1/invocations'&&!acceptingInvocations){sendJson(response,503,publicRequestError('BROKER_UNAVAILABLE','服务未启动。'));return;}
          const dispatched=await dsh.dispatch(request.url!,body,request.headers['x-broker-durable-request-sha256'], request.headers['x-broker-dsh-invocation-proof']);
          if(dispatched){if(dispatched.status===204){response.writeHead(204);response.end();}else sendJson(response,dispatched.status,dispatched.body);return;}
        }
      }
      if (request.method === "GET" && request.url === "/v1/health") {
        const entries = await descriptors();
        const healthy = entries.every(
          (descriptor) => descriptor.status === "available"
        );
        sendJson(response, healthy ? 200 : 503, {
          status: healthy ? "ok" : "degraded",
          agents: entries
        });
        return;
      }
      if (request.method === "GET" && request.url === "/v1/agents") {
        sendJson(response, 200, {
          agents: await descriptors()
        });
        return;
      }
      if(request.method === "POST" && ["/v1/sessions/describe","/v1/sessions/checkpoint","/v1/sessions/restore"].includes(request.url ?? "")) {
        let candidate:Record<string,unknown>;try {candidate=await readBody() as Record<string,unknown>;}catch{sendJson(response,400,publicRequestError("CHECKPOINT_INVALID","检查点请求无效。"));return;}
        const operation=request.url!.split("/").at(-1)!;
        const allowed=operation==="restore"?["protocolVersion","product","actorContextRef","agentRef","localSessionRef","checkpointRef","historySha256"]:operation==="checkpoint"?["protocolVersion","product","actorContextRef","agentRef","localSessionRef","externalSessionRef","historySha256"]:["protocolVersion","product","actorContextRef","agentRef","localSessionRef","externalSessionRef"];
        if(!candidate || typeof candidate!=="object" || Object.keys(candidate).sort().join(",")!==allowed.sort().join(",") || candidate.protocolVersion!==1 || typeof candidate.actorContextRef!=="string" || !/^actor-context:[a-z0-9][a-z0-9._:-]{1,126}$/.test(candidate.actorContextRef) || !["canvas","me","family"].includes(String(candidate.product)) || typeof candidate.agentRef!=="string" || typeof candidate.localSessionRef!=="string" || !/^local-session:[a-z0-9][a-z0-9._:-]{1,126}$/.test(candidate.localSessionRef) || (operation==="restore" ? typeof candidate.checkpointRef!=="string" || !/^checkpoint:[a-f0-9-]{36}$/.test(candidate.checkpointRef) : typeof candidate.externalSessionRef!=="string" || !/^external-session:[a-z0-9][a-z0-9._:-]{1,126}$/.test(candidate.externalSessionRef)) || (operation!=="describe" && (typeof candidate.historySha256!=="string" || !/^[a-f0-9]{64}$/.test(candidate.historySha256)))) {sendJson(response,400,publicRequestError("CHECKPOINT_INVALID","检查点请求无效。"));return;}
        const target=resolveAgentTarget(candidate.agentRef);if(!target){sendJson(response,404,publicRequestError("CHECKPOINT_SCOPE_MISMATCH","会话不存在。"));return;}
        const scope={actorContextRef:candidate.actorContextRef as string,product:String(candidate.product),agentRef:candidate.agentRef,localSessionRef:candidate.localSessionRef};
        if(sessionControlLocks.has(sessionKey(scope)) || [...activeInvocations].some(active=>sessionKey(active.invocation)===sessionKey(scope))) {sendJson(response,409,publicRequestError("CHECKPOINT_BUSY","会话仍在执行。","conflict"));return;}
        sessionControlLocks.add(sessionKey(scope));
        try {
          const checkpoints=new DirectSessionCheckpoints(checkpointHome(target),`external-session:hermes-${target.sessionScope}-`);
          let result:object;
          const input={...(candidate.externalSessionRef===undefined?{}:{externalSessionRef:String(candidate.externalSessionRef)}),...(candidate.checkpointRef===undefined?{}:{checkpointRef:String(candidate.checkpointRef)}),...(candidate.historySha256===undefined?{}:{historySha256:String(candidate.historySha256)})};
          if(operation!=="restore" && String(candidate.externalSessionRef).includes("-hermes-native-")) {
            result=await connector.controlNative(target,scope,operation,input);
          } else {
            try {result=operation==="restore"?await checkpoints.restore(scope,String(candidate.checkpointRef),String(candidate.historySha256)):operation==="checkpoint"?await checkpoints.checkpoint(scope,String(candidate.externalSessionRef),String(candidate.historySha256)):await checkpoints.describe(scope,String(candidate.externalSessionRef));}
            catch(error){if(operation!=="restore" || (!(error instanceof Error && error.message==="CHECKPOINT_UNSUPPORTED") && (error as NodeJS.ErrnoException).code!=="ENOENT"))throw error;result=await connector.controlNative(target,scope,operation,input);}
          }
          sendJson(response,200,result);
        }catch(error){const code=error instanceof Error && /^CHECKPOINT_[A-Z_]+$/.test(error.message)?error.message:"CHECKPOINT_UNAVAILABLE";sendJson(response,409,publicRequestError(code,"会话检查点不可用。","conflict"));} finally {sessionControlLocks.delete(sessionKey(scope));}
        return;
      }
      if(request.method==="POST"&&request.url==="/v1/invocations/recover") {
        let candidate:unknown;try{candidate=await readBody();}catch{}
        if(!candidate||typeof candidate!=="object"||Array.isArray(candidate)){sendJson(response,400,publicRequestError("INVALID_REQUEST","请求格式无效。"));return;}
        const r=candidate as RecoveryScope;const keys=["protocolVersion","actorContextRef","product","agentRef","localSessionRef","invocationRef","correlationRef","requestSha256","timeoutMs",...(r.externalSessionRef===undefined?[]:["externalSessionRef"])];
        const {requestSha256,...base}=r;const valid=agentInvocationRequestV1Schema.safeParse({...base,prompt:"recovery"});
        if(Object.keys(r).sort().join()!==keys.sort().join()||!valid.success||typeof requestSha256!=="string"||!/^[a-f0-9]{64}$/.test(requestSha256)){sendJson(response,400,publicRequestError("INVALID_REQUEST","请求格式无效。"));return;}
        if([...activeInvocations].some(a=>controlScope(a.invocation)===controlScope(valid.data))){response.writeHead(204);response.end();return;}
        const result=deliveryStore.recover(r);if(result)sendJson(response,200,result);else{response.writeHead(204);response.end();}return;
      }
      if (request.method === "POST" && request.url === "/v1/invocations/cancel") {
        let candidate: unknown;
        try { candidate = await readBody(); } catch { candidate = undefined; }
        const parsed = agentInvocationRequestV1Schema.safeParse(candidate);
        if (!parsed.success) { sendJson(response,400,publicRequestError("INVALID_REQUEST","请求格式无效。")); return; }
        const receipt = controlReceipts.get(controlScope(parsed.data));
        if (!receipt) { sendJson(response,404,publicRequestError("INVOCATION_NOT_FOUND","调用不存在。")); return; }
        if (!receipt.result) receipt.abortController.abort();
        // A cancellation receipt is emitted only after controlled process teardown.
        await receipt.completion;
        if (!receipt.result) throw new Error("invocation did not produce terminal result");
        sendJson(response,200,receipt.result);
        return;
      }
      if (request.method === "POST" && request.url === "/v1/invocations") {
        let candidate: unknown;
        try {
          candidate = await readBody();
        } catch {
          safeLog(options.logger, {
            event: "request_rejected",
            code: "INVALID_REQUEST"
          });
          sendJson(
            response,
            400,
            publicRequestError("INVALID_REQUEST", "请求格式无效。")
          );
          return;
        }
        const parsed = agentInvocationRequestV1Schema.safeParse(candidate);
        if (!parsed.success) {
          safeLog(options.logger, {
            event: "request_rejected",
            code: "INVALID_REQUEST"
          });
          sendJson(
            response,
            400,
            publicRequestError("INVALID_REQUEST", "请求格式无效。")
          );
          return;
        }
        const { externalSessionRef, resultPersistence, ...requiredInvocation } = parsed.data;
        const invocation: AgentInvocationRequestV1 = {
          ...requiredInvocation,
          ...(externalSessionRef === undefined ? {} : { externalSessionRef }),
          ...(resultPersistence === undefined ? {} : { resultPersistence })
        };
        const target = resolveAgentTarget(invocation.agentRef);
        if (!target) {
          safeLog(options.logger, {
            event: "request_rejected",
            agentRef: invocation.agentRef,
            code: "AGENT_NOT_FOUND"
          });
          sendJson(
            response,
            404,
            publicRequestError("AGENT_NOT_FOUND", "未找到指定个人助理。")
          );
          return;
        }
        if (
          invocation.externalSessionRef &&
          !rawSessionId(target, invocation.externalSessionRef)
        ) {
          safeLog(options.logger, {
            event: "request_rejected",
            agentRef: target.agentRef,
            code: "SESSION_SCOPE_MISMATCH"
          });
          sendJson(
            response,
            409,
            publicRequestError(
              "SESSION_SCOPE_MISMATCH",
              "个人助理会话范围不匹配。",
              "conflict"
            )
          );
          return;
        }

        if (invocation.externalSessionRef) {
          try {
            await new DirectSessionCheckpoints(checkpointHome(target),`external-session:hermes-${target.sessionScope}-`).describe({actorContextRef:invocation.actorContextRef,product:invocation.product,agentRef:invocation.agentRef,localSessionRef:invocation.localSessionRef},invocation.externalSessionRef);
          } catch(error) {
            if(error instanceof Error && ["CHECKPOINT_SCOPE_MISMATCH","CHECKPOINT_HISTORY_MISMATCH"].includes(error.message)) {
              sendJson(response,409,publicRequestError(error.message,"会话历史或权限范围已变化。","conflict"));return;
            }
            // Legacy unbound and full Hermes sessions retain their existing runtime path.
          }
        }

        if (!acceptingInvocations) {
          sendJson(
            response,
            503,
            publicRequestError(
              "BROKER_UNAVAILABLE",
              "本机个人助理服务正在关闭。",
              "availability",
              true
            )
          );
          return;
        }
        if (admittedInvocations >= maxConcurrency) {
          sendJson(
            response,
            503,
            publicRequestError(
              "BROKER_BUSY",
              "本机个人助理当前繁忙，请稍后重试。",
              "availability",
              true
            )
          );
          return;
        }
        if(sessionControlLocks.has(sessionKey(invocation)) || [...activeInvocations].some(active=>sessionKey(active.invocation)===sessionKey(invocation))) {
          sendJson(response,409,publicRequestError("CHECKPOINT_BUSY","会话仍在执行。","conflict"));return;
        }
        const controlKey = controlScope(invocation);
        if (controlReceipts.has(controlKey)) {
          sendJson(response,409,publicRequestError("INVOCATION_ALREADY_EXISTS","调用已存在。","conflict")); return;
        }
        // Do not evict active controls when retaining bounded terminal receipts.
        if (controlReceipts.size >= 1024) {
          const terminalKey = [...controlReceipts].find(([, receipt]) => receipt.result)?.[0];
          if (terminalKey !== undefined) controlReceipts.delete(terminalKey);
        }
        const durableHash=request.headers["x-broker-durable-request-sha256"];
        let delivery: {store:DurableDelivery;intent:DeliveryIntent}|undefined;
        if(durableHash!==undefined){if(typeof durableHash!=="string"||invocation.resultPersistence!=="durable-v1"||!/^[a-f0-9]{64}$/.test(durableHash)){sendJson(response,400,publicRequestError("INVALID_REQUEST","请求格式无效。"));return;}delivery={store:deliveryStore,intent:deliveryStore.create(invocation,durableHash,receivedAt+invocation.timeoutMs-brokerExecutionBudget(invocation.timeoutMs,options.terminationGraceMs??DEFAULT_TERMINATION_GRACE_MS).terminationGraceMs-brokerExecutionBudget(invocation.timeoutMs,options.terminationGraceMs??DEFAULT_TERMINATION_GRACE_MS).returnMarginMs)};}
        admittedInvocations += 1;
        const traceId=invocationTraceId(invocation.invocationRef,invocation.correlationRef);
        safeLog(options.logger,{event:'invocation_accepted',agentRef:target.agentRef,traceId,elapsedMs:Math.max(0,Date.now()-receivedAt),budgetMs:invocation.timeoutMs});

        const invocationAbort = new AbortController();
        const active: ActiveInvocation = {
          abortController: invocationAbort,
          completion: Promise.resolve(),
          invocation
        };
        activeInvocations.add(active);
        controlReceipts.set(controlKey,active);
        const abortInvocation = () => invocationAbort.abort();
        const abortDisconnectedResponse = () => {
          if (!response.writableEnded) abortInvocation();
        };
        if(!delivery){request.once("aborted", abortInvocation);
        response.once("close", abortDisconnectedResponse);}
        active.completion = (async () => {
          try {
            const result = await connector.invoke(
              target,
              invocation,
              invocationAbort.signal,
              receivedAt + invocation.timeoutMs,
              delivery
            );
            if(delivery)delivery.store.terminal(delivery.intent,result);
            active.result = result;
            if (result.status === "succeeded") {
              try { await new DirectSessionCheckpoints(checkpointHome(target),`external-session:hermes-${target.sessionScope}-`).bind({actorContextRef:invocation.actorContextRef,product:invocation.product,agentRef:invocation.agentRef,localSessionRef:invocation.localSessionRef},result.externalSessionRef,{prompt:invocation.prompt,output:result.output,invocationRef:invocation.invocationRef,correlationRef:invocation.correlationRef,completedAt:result.completedAt}); }
              catch { /* Unsupported full Hermes modes remain invokable, never advertise snapshots. */ }
            }
            safeLog(options.logger, {
              event: "invocation_completed",
              agentRef: target.agentRef,
              status: result.status,
              traceId,elapsedMs:Math.max(0,Date.now()-receivedAt)
            });
            if (!response.destroyed) sendJson(response, 200, result);
          } finally {
            admittedInvocations -= 1;
            activeInvocations.delete(active);
            request.off("aborted", abortInvocation);
            response.off("close", abortDisconnectedResponse);
          }
        })();
        await active.completion;
        return;
      }

      sendJson(response, 404, publicRequestError("NOT_FOUND", "接口不存在。"));
    } catch {
      if (!response.destroyed) {
        sendJson(
          response,
          500,
          publicRequestError(
            "BROKER_INTERNAL",
            "本机个人助理服务暂时不可用。",
            "internal",
            true
          )
        );
      }
    }
  });

  let ownedSocket: OwnedSocket | undefined;
  let started = false;
  let closing: Promise<void> | undefined;

  return {
    server,
    async start(): Promise<void> {
      if (started) return;
      await prepareSocketPath(
        options.runtimeDirectory,
        options.socketPath,
        lifecycle
      );
      const privateDirectory = await mkdtemp(
        join(options.runtimeDirectory, `.${basename(options.socketPath)}.listen-`)
      );
      const privateSocketPath = join(privateDirectory, "socket");
      let listening = false;
      try {
        await new Promise<void>((resolveListen, rejectListen) => {
          const onError = (error: Error) => {
            server.off("listening", onListening);
            rejectListen(error);
          };
          const onListening = () => {
            server.off("error", onError);
            resolveListen();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen({ path: privateSocketPath });
        });
        listening = true;
        await chmod(privateSocketPath, 0o660);
        ownedSocket = await publishSocket(
          options.runtimeDirectory,
          options.socketPath,
          privateSocketPath
        );
        await rmdir(privateDirectory);
      } catch (error) {
        if (listening) {
          await new Promise<void>((resolveClose) =>
            server.close(() => resolveClose())
          );
        }
        if (ownedSocket) {
          try {
            await removeOwnedPublication(
              options.runtimeDirectory,
              options.socketPath,
              ownedSocket,
              lifecycle
            );
          } catch {
            // Preserve any uncertain publication fail-closed.
          }
          ownedSocket = undefined;
        }
        try {
          await unlink(privateSocketPath);
        } catch (cleanupError) {
          if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
            throw cleanupError;
          }
        }
        try {
          await rmdir(privateDirectory);
        } catch {
          // A non-empty private directory is retained fail-closed.
        }
        throw error;
      }
      started = true;
      acceptingInvocations = true;
      safeLog(options.logger, { event: "broker_started" });
    },
    async close(): Promise<void> {
      if (closing) return closing;
      if (!started) return;
      acceptingInvocations = false;
      for (const invocation of activeInvocations) {
        invocation.abortController.abort();
      }
      closing = (async () => {
        const completions = [...activeInvocations].map(
          (invocation) => invocation.completion
        );
        await Promise.allSettled(completions);
        let publicationError: unknown;
        if (ownedSocket) {
          try {
            await removeOwnedPublication(
              options.runtimeDirectory,
              options.socketPath,
              ownedSocket,
              lifecycle
            );
          } catch (error) {
            publicationError = error;
          }
        }
        await new Promise<void>((resolveClose, rejectClose) => {
          server.close((error) => {
            if (error) rejectClose(error);
            else resolveClose();
          });
          server.closeAllConnections();
        });
        started = false;
        ownedSocket = undefined;
        safeLog(options.logger, { event: "broker_stopped" });
        if (publicationError) throw publicationError;
      })();
      try {
        await closing;
      } finally {
        closing = undefined;
      }
    }
  };
}

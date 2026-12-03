import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  unlink,
  writeFile
} from "node:fs/promises";
import http from "node:http";
import net, { type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {BrokerProviderAdapter} from "@family-ai/provider-adapter-sdk";
import {
  agentInvocationResultV1Schema,
  type AgentInvocationRequestV1
} from "@family-ai/contracts/federation";
import {
  createAgentBroker,
  type AgentBroker,
  type AgentBrokerLogEntry,
  type AgentBrokerOptions
} from "../src/server.js";

const temporaryDirectories: string[] = [];
const brokers: AgentBroker[] = [];
const childProcesses: ChildProcess[] = [];

afterEach(async () => {
  await Promise.all(brokers.splice(0).map((broker) => broker.close()));
  for (const child of childProcesses.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  await Promise.all(
    temporaryDirectories.splice(0).map((path) =>
      rm(path, { force: true, recursive: true })
    )
  );
});

async function fixture(): Promise<{
  root: string;
  runtimeDirectory: string;
  socketPath: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "family-agent-broker-"));
  temporaryDirectories.push(root);
  const runtimeDirectory = join(root, "run");
  return {
    root,
    runtimeDirectory,
    socketPath: join(runtimeDirectory, "agent-broker.sock")
  };
}

async function writeFakeHermes(root: string, capturePath: string): Promise<string> {
  const script = join(root, "fake-hermes.mjs");
  await writeFile(
    script,
    `
      import { appendFile } from "node:fs/promises";
      let input = "";
      for await (const chunk of process.stdin) input += chunk;
      const frame = JSON.parse(input);
      const args = process.argv.slice(3);
      const profile = frame.profile === "default" ? "jarvis" : frame.profile;
      const sessionId = frame.resume ?? "session-" + profile;
      await appendFile(process.argv[2], JSON.stringify({
        args,
        frame,
        cwd: process.cwd(),
        envKeys: Object.keys(process.env).sort(),
        hermesHome: process.env.HERMES_HOME
      }) + "\\n");
      process.stdout.write("safe reply for " + profile);
      process.stderr.write("diagnostic:SENTINEL_STDERR_SECRET\\nsession_id: " + sessionId + "\\n");
    `,
    "utf8"
  );
  await writeFile(capturePath, "", "utf8");
  return script;
}

function requestFor(
  agentRef: AgentInvocationRequestV1["agentRef"],
  overrides: Partial<AgentInvocationRequestV1> = {}
): AgentInvocationRequestV1 {
  return {
    protocolVersion: 1,
    invocationRef: "invocation:broker-test-1",
    correlationRef: "correlation:broker-test-1",
    product: "family",
    actorContextRef: "actor-context:broker-test-1",
    agentRef,
    localSessionRef: "local-session:broker-test-1",
    prompt: "SENTINEL_PRIVATE_PROMPT",
    timeoutMs: 2_000,
    ...overrides
  };
}

async function udsRequest(
  socketPath: string,
  method: string,
  path: string,
  body?: unknown
): Promise<{ statusCode: number; body: unknown }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return await new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        method,
        path,
        headers:
          payload === undefined
            ? undefined
            : {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload)
              }
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            statusCode: response.statusCode ?? 0,
            body: text.length === 0 ? undefined : JSON.parse(text)
          });
        });
      }
    );
    request.once("error", reject);
    request.end(payload);
  });
}

function openUdsInvocation(
  socketPath: string,
  body: AgentInvocationRequestV1
): {
  request: http.ClientRequest;
  response: Promise<{ statusCode: number; body: unknown }>;
} {
  const payload = JSON.stringify(body);
  let request!: http.ClientRequest;
  const response = new Promise<{ statusCode: number; body: unknown }>(
    (resolveResponse, rejectResponse) => {
      request = http.request(
        {
          socketPath,
          method: "POST",
          path: "/v1/invocations",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload)
          }
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
          incoming.once("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolveResponse({
              statusCode: incoming.statusCode ?? 0,
              body: text.length === 0 ? undefined : JSON.parse(text)
            });
          });
        }
      );
      request.once("error", rejectResponse);
      request.end(payload);
    }
  );
  return { request, response };
}

async function processState(pid: number): Promise<"gone" | "running"> {
  try {
    const processStat = await readFile(`/proc/${pid}/stat`, "utf8");
    return processStat.split(" ")[2] === "Z" ? "gone" : "running";
  } catch {
    return "gone";
  }
}

function ownerMarkerDirectory(runtimeDirectory: string): string {
  return join(runtimeDirectory, ".agent-broker.sock.owner");
}

async function writeSocketOwnerMarker(
  runtimeDirectory: string,
  socketPath: string
): Promise<void> {
  const socket = await lstat(socketPath, { bigint: true });
  const markerDirectory = ownerMarkerDirectory(runtimeDirectory);
  await mkdir(markerDirectory, { mode: 0o700 });
  await writeFile(
    join(markerDirectory, "metadata.json"),
    JSON.stringify({
      protocolVersion: 1,
      uid: socket.uid.toString(),
      device: socket.dev.toString(),
      inode: socket.ino.toString()
    }),
    { encoding: "utf8", mode: 0o600 }
  );
}

async function startBroker(
  options: AgentBrokerOptions
): Promise<AgentBroker> {
  const broker = createAgentBroker(options);
  brokers.push(broker);
  await broker.start();
  return broker;
}

describe("Unix-socket Agent Broker", () => {
  it("listens only on a mode-0660 UDS and returns the exact three descriptors", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const capturePath = join(root, "capture.jsonl");
    const script = await writeFakeHermes(root, capturePath);
    const broker = await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script, capturePath],
      processCwd: () => root,
      runtimeProbe: async () => true,
      clock: () => new Date("2026-08-28T12:00:00.000Z")
    });

    expect(typeof broker.server.address()).toBe("string");
    const runtimeStat = await stat(runtimeDirectory);
    const socketStat = await stat(socketPath);
    expect(runtimeStat.mode & 0o777).toBe(0o700);
    expect(socketStat.mode & 0o777).toBe(0o660);
    if (typeof process.getuid === "function") {
      expect(runtimeStat.uid).toBe(process.getuid());
      expect(socketStat.uid).toBe(process.getuid());
    }
    const response = await udsRequest(socketPath, "GET", "/v1/agents");

    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({
      agents: [
        expect.objectContaining({
          agentRef: "agent:hermes-jarvis",
          displayName: "家庭管家",
          status: "available"
        }),
        expect.objectContaining({
          agentRef: "agent:hermes-zzh",
          displayName: "助理甲",
          status: "available"
        }),
        expect.objectContaining({
          agentRef: "agent:hermes-nsy",
          displayName: "助理乙",
          status: "available"
        })
      ]
    });
    expect(JSON.stringify(response.body)).not.toMatch(/\/home\/youran|profile|service/i);

    const health = await udsRequest(socketPath, "GET", "/v1/health");
    expect(health).toMatchObject({
      statusCode: 200,
      body: { status: "ok", agents: [{ status: "available" }, { status: "available" }, { status: "available" }] }
    });
  });

  it("uses a single JSON frame, fixed argv, one-key environment, and Agent-scoped resume", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const capturePath = join(root, "capture.jsonl");
    const script = await writeFakeHermes(root, capturePath);
    const logs: AgentBrokerLogEntry[] = [];
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script, capturePath],
      processCwd: () => root,
      runtimeProbe: async () => true,
      logger: (entry) => logs.push(entry),
      clock: () => new Date("2026-08-28T12:00:00.000Z")
    });

    for (const agentRef of [
      "agent:hermes-jarvis",
      "agent:hermes-zzh",
      "agent:hermes-nsy"
    ] as const) {
      const response = await udsRequest(
        socketPath,
        "POST",
        "/v1/invocations",
        requestFor(agentRef, {
          invocationRef: `invocation:${agentRef.slice("agent:hermes-".length)}-1`,
          localSessionRef: `local-session:${agentRef.slice("agent:hermes-".length)}-1`
        })
      );
      expect(response.statusCode).toBe(200);
      expect(() => agentInvocationResultV1Schema.parse(response.body)).not.toThrow();
      expect(response.body).toMatchObject({ status: "succeeded" });
    }

    const firstZzh = await udsRequest(
      socketPath,
      "POST",
      "/v1/invocations",
      requestFor("agent:hermes-zzh", {
        invocationRef: "invocation:zzh-resume-source"
      })
    );
    const externalSessionRef = (firstZzh.body as { externalSessionRef: string }).externalSessionRef;
    const mismatch = await udsRequest(
      socketPath,
      "POST",
      "/v1/invocations",
      requestFor("agent:hermes-nsy", {
        invocationRef: "invocation:nsy-cross-agent-resume",
        externalSessionRef
      })
    );
    expect(mismatch).toMatchObject({
      statusCode: 409,
      body: {
        error: {
          code: "SESSION_SCOPE_MISMATCH",
          category: "conflict",
          retryable: false
        }
      }
    });
    const resumed = await udsRequest(
      socketPath,
      "POST",
      "/v1/invocations",
      requestFor("agent:hermes-zzh", {
        invocationRef: "invocation:zzh-resume-target",
        externalSessionRef
      })
    );
    expect(resumed).toMatchObject({ statusCode: 200, body: { status: "succeeded", externalSessionRef } });

    const records = (await readFile(capturePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        args: string[];
        frame: {
          protocolVersion: number;
          profile: string;
          query: string;
          resume?: string;
        };
        cwd: string;
        envKeys: string[];
        hermesHome: string;
      });
    expect(records).toHaveLength(5);
    expect(records.map((record) => record.args)).toEqual([[], [], [], [], []]);
    expect(records[0]?.frame).toEqual({
      protocolVersion: 1,
      profile: "default",
      query: "SENTINEL_PRIVATE_PROMPT",
      nativeScope:{actorContextRef:"actor-context:broker-test-1",product:"family",agentRef:"agent:hermes-jarvis",localSessionRef:"local-session:jarvis-1"},
      nativeAudit:{invocationRef:"invocation:jarvis-1",correlationRef:"correlation:broker-test-1"},
      traceId:expect.stringMatching(/^trace:[a-f0-9]{32}$/)
    });
    expect(records[1]?.frame.profile).toBe("profile_a");
    expect(records[2]?.frame.profile).toBe("profile_b");
    expect(records[4]?.frame).toEqual({
      protocolVersion: 1,
      profile: "profile_a",
      query: "SENTINEL_PRIVATE_PROMPT",
      resume: "session-zzh",
      nativeScope:{actorContextRef:"actor-context:broker-test-1",product:"family",agentRef:"agent:hermes-zzh",localSessionRef:"local-session:broker-test-1"},
      nativeAudit:{invocationRef:"invocation:zzh-resume-target",correlationRef:"correlation:broker-test-1"},
      traceId:expect.stringMatching(/^trace:[a-f0-9]{32}$/)
    });
    for (const record of records) {
      expect(record.args.join(" ")).not.toContain("SENTINEL_PRIVATE_PROMPT");
      expect(record.envKeys).toEqual(["HERMES_HOME"]);
      expect(record.cwd).toBe(root);
    }
    expect(records[0]?.hermesHome).toBe(join("/home", "youran", ".hermes"));
    expect(records[1]?.hermesHome).toBe(
      join("/home", "youran", "hermes-personal-assistants")
    );
    expect(JSON.stringify(resumed.body)).not.toMatch(/SENTINEL_PRIVATE_PROMPT|SENTINEL_STDERR_SECRET/);
    expect(JSON.stringify(logs)).not.toMatch(/SENTINEL_PRIVATE_PROMPT|SENTINEL_STDERR_SECRET/);
  });

  it("carries a contract-maximal escaped query through HTTP and the process stdin frame", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const capturePath = join(root, "capture.jsonl");
    const script = await writeFakeHermes(root, capturePath);
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script, capturePath],
      processCwd: () => root,
      runtimeProbe: async () => true
    });
    const prompt = "\u0001".repeat(12_000);

    const response = await udsRequest(
      socketPath,
      "POST",
      "/v1/invocations",
      requestFor("agent:hermes-zzh", { prompt })
    );
    const record = JSON.parse(
      (await readFile(capturePath, "utf8")).trim()
    ) as { frame: { query: string } };

    expect(Buffer.byteLength(JSON.stringify(requestFor(
      "agent:hermes-zzh",
      { prompt }
    )))).toBeGreaterThan(64 * 1024);
    expect(response).toMatchObject({
      statusCode: 200,
      body: { status: "succeeded" }
    });
    expect(record.frame.query).toBe(prompt);
  });

  it("carries a contract-maximal UTF-8 output through the default stdout bound", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const script = join(root, "max-output-hermes.mjs");
    await writeFile(
      script,
      `
        process.stdout.write("界".repeat(12_000));
        process.stderr.write("session_id: max-output-session\\n");
      `,
      "utf8"
    );
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script],
      processCwd: () => root,
      runtimeProbe: async () => true
    });

    const response = await udsRequest(
      socketPath,
      "POST",
      "/v1/invocations",
      requestFor("agent:hermes-jarvis")
    );

    expect(response).toMatchObject({
      statusCode: 200,
      body: { status: "succeeded", output: "界".repeat(12_000) }
    });
  });

  it("rejects an HTTP invocation body above 128 KiB", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const capturePath = join(root, "capture.jsonl");
    const script = await writeFakeHermes(root, capturePath);
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script, capturePath],
      processCwd: () => root,
      runtimeProbe: async () => true
    });

    const response = await udsRequest(
      socketPath,
      "POST",
      "/v1/invocations",
      { padding: "S".repeat(128 * 1024) }
    );

    expect(response).toMatchObject({
      statusCode: 400,
      body: { error: { code: "INVALID_REQUEST" } }
    });
    await expect(readFile(capturePath, "utf8")).resolves.toBe("");
  });

  it.each([
    "/exit",
    "/model forged-model",
    "!touch /tmp/never",
    "第一行\n/exit\n第三行"
  ])("keeps command-shaped prompt %j as one inert JSON query", async (prompt) => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const capturePath = join(root, "capture.jsonl");
    const script = await writeFakeHermes(root, capturePath);
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script, capturePath],
      processCwd: () => root,
      runtimeProbe: async () => true
    });

    const response = await udsRequest(
      socketPath,
      "POST",
      "/v1/invocations",
      requestFor("agent:hermes-zzh", { prompt })
    );
    const record = JSON.parse(
      (await readFile(capturePath, "utf8")).trim()
    ) as { args: string[]; frame: { query: string } };

    expect(response).toMatchObject({ statusCode: 200, body: { status: "succeeded" } });
    expect(record.args).toEqual([]);
    expect(record.frame.query).toBe(prompt);
  });

  it("requires exit code zero even when stdout and session metadata look valid", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const script = join(root, "exit-one-hermes.mjs");
    await writeFile(
      script,
      `
        process.stdout.write("plausible but failed reply");
        process.stderr.write("session_id: plausible-session\\n");
        process.exitCode = 1;
      `,
      "utf8"
    );
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script],
      processCwd: () => root,
      runtimeProbe: async () => true
    });

    const response = await udsRequest(
      socketPath,
      "POST",
      "/v1/invocations",
      requestFor("agent:hermes-jarvis")
    );

    expect(response).toMatchObject({
      statusCode: 200,
      body: {
        status: "failed",
        output: "个人助理暂时不可用，请稍后重试。"
      }
    });
    expect(JSON.stringify(response.body)).not.toContain("plausible but failed reply");
  });

  it.each([
    ["home", "/tmp/forged-home"],
    ["profile", "forged"],
    ["executable", "/tmp/forged-hermes"],
    ["model", "forged-model"],
    ["provider", "forged-provider"],
    ["cwd", "/tmp/forged-cwd"],
    ["prefixArgs", ["--forged"]],
    ["environment", { SECRET: "forged" }],
    ["env", { SECRET: "forged" }]
  ])("rejects the request-side %s runtime override before spawn", async (field, value) => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const capturePath = join(root, "capture.jsonl");
    const script = await writeFakeHermes(root, capturePath);
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script, capturePath],
      processCwd: () => root,
      runtimeProbe: async () => true
    });

    const response = await udsRequest(socketPath, "POST", "/v1/invocations", {
      ...requestFor("agent:hermes-zzh"),
      [field]: value
    });

    expect(response).toMatchObject({
      statusCode: 400,
      body: { error: { code: "INVALID_REQUEST" } }
    });
    expect(await readFile(capturePath, "utf8")).toBe("");
  });

  it("rejects an unknown AgentRef before spawn", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const capturePath = join(root, "capture.jsonl");
    const script = await writeFakeHermes(root, capturePath);
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script, capturePath],
      processCwd: () => root,
      runtimeProbe: async () => true
    });

    const response = await udsRequest(
      socketPath,
      "POST",
      "/v1/invocations",
      requestFor("agent:hermes-unknown")
    );

    expect(response).toMatchObject({
      statusCode: 404,
      body: { error: { code: "AGENT_NOT_FOUND" } }
    });
    expect(await readFile(capturePath, "utf8")).toBe("");
  });

  it("returns bounded safe failures and kills the whole fake Hermes process group on timeout", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const descendantPath = join(root, "descendant.pid");
    const script = join(root, "hanging-hermes.mjs");
    await writeFile(
      script,
      `
        import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const descendant = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" });
        writeFileSync(process.argv[2], String(descendant.pid));
        process.stderr.write("SENTINEL_TIMEOUT_STDERR_SECRET");
        process.on("SIGTERM", () => {});
        setInterval(() => {}, 1000);
      `,
      "utf8"
    );
    const logs: AgentBrokerLogEntry[] = [];
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script, descendantPath],
      processCwd: () => root,
      runtimeProbe: async () => true,
      terminationGraceMs: 40,
      logger: (entry) => logs.push(entry)
    });

    const response = await udsRequest(
      socketPath,
      "POST",
      "/v1/invocations",
      requestFor("agent:hermes-jarvis", { timeoutMs: 1_000 })
    );
    const descendantPid = Number(await readFile(descendantPath, "utf8"));

    expect(response).toMatchObject({
      statusCode: 200,
      body: { status: "timed_out", output: "个人助理响应超时，请稍后重试。" }
    });
    expect(() => agentInvocationResultV1Schema.parse(response.body)).not.toThrow();
    expect(JSON.stringify(response.body)).not.toMatch(/SENTINEL_PRIVATE_PROMPT|SENTINEL_TIMEOUT_STDERR_SECRET/);
    expect(JSON.stringify(logs)).not.toMatch(/SENTINEL_PRIVATE_PROMPT|SENTINEL_TIMEOUT_STDERR_SECRET/);
    await expect.poll(() => processState(descendantPid)).toBe("gone");
  });

  it.each([1000, 2000])('returns a typed timeout within the capped %i ms total, with no orphan',async(capMs)=>{
    const {root,runtimeDirectory,socketPath}=await fixture();const pidPath=join(root,'budget-child.pid'),script=join(root,'budget-hang.mjs');
    await writeFile(script,`import{spawn}from'node:child_process';import{writeFileSync}from'node:fs';const c=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'});writeFileSync(process.argv[2],String(c.pid));process.stderr.write('SENTINEL_PRIVATE_STDERR');process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`);
    const brokerLogs:AgentBrokerLogEntry[]=[],adapterLogs:any[]=[];
    await startBroker({runtimeDirectory,socketPath,executable:process.execPath,prefixArgs:[script,pidPath],processCwd:()=>root,runtimeProbe:async()=>true,terminationGraceMs:250,logger:e=>brokerLogs.push(e)});
    const adapter=new BrokerProviderAdapter({socketPath,providerProfileRef:'provider-profile:broker-jarvis',targetAgentRef:'agent:hermes-jarvis',maxDeadlineMs:capMs,logger:e=>adapterLogs.push(e)});
    const start=Date.now();const result=await adapter.invoke({protocolVersion:'1.0',invocationRef:'invocation:budget',correlationRef:'correlation:budget',idempotencyKey:'synthetic-budget-key',requestedAt:new Date().toISOString(),providerProfileRef:'provider-profile:broker-jarvis',targetAgentRef:'agent:hermes-jarvis',conversationRef:'conversation:budget',content:[{type:'text',text:'SENTINEL_PRIVATE_PROMPT'}],timeoutMs:2000});
    expect(result).toMatchObject({status:'timed_out',error:{code:'PROVIDER_TIMEOUT'}});expect(Date.now()-start).toBeLessThan(capMs);
    expect(adapterLogs.at(-1)).toMatchObject({event:'broker_response',status:'timed_out'});
    const trace=adapterLogs[0].traceId;expect(trace).toMatch(/^trace:[a-f0-9]{32}$/);expect(brokerLogs.find(e=>e.event==='invocation_completed')).toMatchObject({traceId:trace,status:'timed_out'});
    expect(JSON.stringify([...brokerLogs,...adapterLogs])).not.toMatch(/SENTINEL_PRIVATE|invocation:budget|correlation:budget|\/home\//);
    const pid=Number(await readFile(pidPath,'utf8'));await expect.poll(()=>processState(pid)).toBe('gone');
  },10000);

  it("runs the matching SDK, Broker and actual bridge bundle without external services", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const isolatedHome = join(root, "isolated-home");
    await mkdir(join(isolatedHome, "profiles", "profile_a"), { recursive: true });
    const bridgeSource = new URL("../runtime/hermes_machine_bridge.py", import.meta.url).pathname;
    const wrapper = join(root, "isolated_bridge.py");
    await writeFile(wrapper, `import importlib.util, os, sys
sys.dont_write_bytecode = True
from pathlib import Path
spec = importlib.util.spec_from_file_location("actual_bridge", ${JSON.stringify(bridgeSource)})
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
os.environ["HERMES_HOME"] = ${JSON.stringify(isolatedHome)}
def deny_network(*args, **kwargs):
    raise RuntimeError("network forbidden in bundle fixture")
bridge.urlopen = deny_network
raise SystemExit(bridge.main())
`);
    await writeFile(join(root, "cli.py"), `import sys
def main(**kwargs):
    assert kwargs["query"] == "SENTINEL_PRIVATE_BUNDLE"
    print("synthetic bundle reply")
    print("session_id: bundle-session", file=sys.stderr)
`);
    await writeFile(join(root,"hermes_native_runtime.py"),`class NativeRuntime:
 def __init__(self,source,scope,runtime_root=None):
  assert source.name=='profile_a'
  assert scope['actorContextRef']=='actor-context:bundle'
 def invoke(self,query,resume=None,audit=None,delivery=None):
  assert query=='SENTINEL_PRIVATE_BUNDLE'
  assert audit['invocationRef']=='invocation:bundle'
  return 'hermes-native-'+'a'*32,'synthetic bundle reply'
 def close(self):
  pass
`);
    const brokerLogs: AgentBrokerLogEntry[] = [];
    const adapterLogs: any[] = [];
    await startBroker({ runtimeDirectory, socketPath, executable: "/usr/bin/python3", prefixArgs: [wrapper], processCwd: () => root, runtimeProbe: async () => true, logger: entry => brokerLogs.push(entry) });
    const adapter = new BrokerProviderAdapter({ socketPath, providerProfileRef: "provider-profile:broker-zzh", targetAgentRef: "agent:hermes-zzh", logger: entry => adapterLogs.push(entry) });
    const result = await adapter.invoke({ protocolVersion: "1.0", invocationRef: "invocation:bundle", correlationRef: "correlation:bundle", idempotencyKey: "bundle-key", requestedAt: new Date().toISOString(), providerProfileRef: "provider-profile:broker-zzh", targetAgentRef: "agent:hermes-zzh", conversationRef: "conversation:bundle", content: [{ type: "text", text: "SENTINEL_PRIVATE_BUNDLE" }], timeoutMs: 2000 });
    expect(result.status).toBe("succeeded");
    const phases = brokerLogs.filter(entry => entry.event === "hermes_phase");
    expect(phases.map(entry => entry.phase)).toEqual(["frame_validated", "profile_scoped"]);
    expect(phases.every(entry => entry.traceId === adapterLogs[0].traceId)).toBe(true);
    expect(JSON.stringify([...brokerLogs, ...adapterLogs])).not.toMatch(/SENTINEL_PRIVATE|invocation:bundle|correlation:bundle|isolated-home|bundle-session/);
  });

  it('honors both sides of the execution boundary without extending the transport budget',async()=>{
    const {root,runtimeDirectory,socketPath}=await fixture();const script=join(root,'budget-boundary.mjs');
    await writeFile(script,`let raw='';for await(const x of process.stdin)raw+=x;const frame=JSON.parse(raw);process.stderr.write('broker_phase:'+JSON.stringify({traceId:frame.traceId,phase:'cli_started',elapsedMs:1,privateValue:'SENTINEL_PRIVATE_INJECTED'})+'\\n');setTimeout(()=>{console.log('safe synthetic reply');console.error('session_id: boundary-session');},frame.query==='before'?1250:1700);`);
    const logs:AgentBrokerLogEntry[]=[];await startBroker({runtimeDirectory,socketPath,executable:process.execPath,prefixArgs:[script],processCwd:()=>root,runtimeProbe:async()=>true,logger:e=>logs.push(e)});
    for(const [query,status] of [['before','succeeded'],['after','timed_out']]){const began=Date.now();const r=await udsRequest(socketPath,'POST','/v1/invocations',requestFor('agent:hermes-zzh',{invocationRef:'invocation:boundary-'+query,prompt:query!,timeoutMs:2000}));expect(r.body).toMatchObject({status});expect(Date.now()-began).toBeLessThan(2000);}
    expect(logs.filter(e=>e.event==='hermes_phase')).toEqual([]);expect(JSON.stringify(logs)).not.toContain('SENTINEL_PRIVATE');
  },10000);

  it("uses zero-wait admission and returns typed busy without spawning beyond maxConcurrency", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const capturePath = join(root, "admission.jsonl");
    const script = join(root, "admission-hermes.mjs");
    await writeFile(
      script,
      `
        import { appendFile } from "node:fs/promises";
        let input = "";
        for await (const chunk of process.stdin) input += chunk;
        const frame = JSON.parse(input);
        await appendFile(process.argv[2], frame.query + "\\n");
        if (frame.query === "hold admission") {
          process.on("SIGTERM", () => {});
          setInterval(() => {}, 1000);
        } else {
          process.stdout.write("unexpected queued reply");
          process.stderr.write("session_id: queued-session\\n");
        }
      `,
      "utf8"
    );
    await writeFile(capturePath, "", "utf8");
    const broker = await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script, capturePath],
      processCwd: () => root,
      runtimeProbe: async () => true,
      maxConcurrency: 1,
      terminationGraceMs: 30
    });
    const first = openUdsInvocation(
      socketPath,
      requestFor("agent:hermes-jarvis", {
        invocationRef: "invocation:admission-holder",
        prompt: "hold admission",
        timeoutMs: 1_200
      })
    );
    await expect.poll(() => readFile(capturePath, "utf8")).toContain("hold admission");
    const startedAt = Date.now();

    const queued = await udsRequest(
      socketPath,
      "POST",
      "/v1/invocations",
      requestFor("agent:hermes-jarvis", {
        invocationRef: "invocation:admission-queued",
        prompt: "must never spawn",
        timeoutMs: 2_000
      })
    );
    const elapsed = Date.now() - startedAt;
    first.request.destroy();
    await first.response.catch(() => undefined);

    expect(queued).toMatchObject({
      statusCode: 503,
      body: {
        error: {
          code: "BROKER_BUSY",
          category: "availability",
          retryable: true
        }
      }
    });
    expect(elapsed).toBeLessThan(400);
    expect(await readFile(capturePath, "utf8")).toBe("hold admission\n");
    await broker.close();
    brokers.splice(brokers.indexOf(broker), 1);
  });

  it("starts the invocation deadline when the HTTP request is received", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const script = join(root, "receipt-deadline-hermes.mjs");
    await writeFile(
      script,
      `
        process.on("SIGTERM", () => {});
        setInterval(() => {}, 1000);
      `,
      "utf8"
    );
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script],
      processCwd: () => root,
      runtimeProbe: async () => true,
      terminationGraceMs: 30
    });
    const payload = JSON.stringify(
      requestFor("agent:hermes-jarvis", {
        invocationRef: "invocation:receipt-deadline",
        timeoutMs: 1_000
      })
    );
    const startedAt = Date.now();
    const response = new Promise<{ statusCode: number; body: unknown }>(
      (resolveResponse, rejectResponse) => {
        const request = http.request(
          {
            socketPath,
            method: "POST",
            path: "/v1/invocations",
            headers: {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(payload)
            }
          },
          (incoming) => {
            const chunks: Buffer[] = [];
            incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
            incoming.once("end", () => {
              resolveResponse({
                statusCode: incoming.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8"))
              });
            });
          }
        );
        request.once("error", rejectResponse);
        request.write(payload.slice(0, -1));
        setTimeout(() => request.end(payload.slice(-1)), 700);
      }
    );

    const result = await response;

    expect(result).toMatchObject({
      statusCode: 200,
      body: { status: "timed_out" }
    });
    expect(Date.now() - startedAt).toBeLessThan(1_400);
  });

  it("does not spawn when the request body completes after its receipt deadline", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const spawnedPath = join(root, "unexpected-late-spawn");
    const script = join(root, "expired-receipt-hermes.mjs");
    await writeFile(
      script,
      `
        import { writeFileSync } from "node:fs";
        writeFileSync(process.argv[2], "spawned");
        setInterval(() => {}, 1000);
      `,
      "utf8"
    );
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script, spawnedPath],
      processCwd: () => root,
      runtimeProbe: async () => true,
      terminationGraceMs: 30
    });
    const payload = JSON.stringify(
      requestFor("agent:hermes-jarvis", {
        invocationRef: "invocation:expired-on-receipt",
        timeoutMs: 1_000
      })
    );
    const response = new Promise<{ statusCode: number; body: unknown }>(
      (resolveResponse, rejectResponse) => {
        const request = http.request(
          {
            socketPath,
            method: "POST",
            path: "/v1/invocations",
            headers: { "content-length": Buffer.byteLength(payload) }
          },
          (incoming) => {
            const chunks: Buffer[] = [];
            incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
            incoming.once("end", () =>
              resolveResponse({
                statusCode: incoming.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8"))
              })
            );
          }
        );
        request.once("error", rejectResponse);
        request.write(payload.slice(0, -1));
        setTimeout(() => request.end(payload.slice(-1)), 1_050);
      }
    );

    const result = await response;

    expect(result).toMatchObject({
      statusCode: 200,
      body: { status: "timed_out" }
    });
    await expect(access(spawnedPath)).rejects.toThrow();
  });

  it("bridges SQLite-backed native tool checkpoints through the strict SDK without a provider call",async()=>{
    const {root,runtimeDirectory,socketPath}=await fixture();
    const runtimeSource=new URL("../runtime/",import.meta.url).pathname;
    const testSource=new URL("./hermesNativeRuntime.test.py",import.meta.url).pathname;
    // Default is a stdlib-only test dependency, never a production Hermes substitute.
    // The exact same assertions also run against installed Hermes when explicitly configured.
    const hermesSource=process.env.FAMILY_AI_HERMES_TEST_ROOT??fileURLToPath(new URL("./fixtures/native_hermes/",import.meta.url));
    // Resolve before the restricted child environment: without PATH, Python's
    // sys.executable is empty and the cancellation fixture cannot spawn its child.
    const python=process.env.FAMILY_AI_HERMES_TEST_PYTHON??execFileSync("python3",["-B","-c","import sys;print(sys.executable)"],{encoding:"utf8"}).trim();
    await writeFile(join(root,"config.yaml"),JSON.stringify({model:{default:"isolated-model",provider:"custom:isolated"},custom_providers:[{name:"isolated",base_url:"https://isolated.invalid/v1",key_env:"FAMILY_NATIVE_TEST_KEY"}]}));
    await writeFile(join(root,".env"),"FAMILY_NATIVE_TEST_KEY=isolated-native-fixture-key\n",{mode:0o600});
    const entry=join(root,"native-entry.py");
    await writeFile(entry,`import importlib.util,os,sys,types,sqlite3
from pathlib import Path
os.environ['HERMES_HOME']=sys.argv[1]
os.environ['FAMILY_AI_HERMES_TEST_ROOT']=${JSON.stringify(hermesSource)}
sys.path.insert(0,${JSON.stringify(hermesSource)})
sys.path.insert(0,${JSON.stringify(runtimeSource)})
spec=importlib.util.spec_from_file_location('native_fixture_agent',${JSON.stringify(testSource)})
fixture=importlib.util.module_from_spec(spec);spec.loader.exec_module(fixture)
class SlowAgent(fixture.FakeAgent):
 def run_conversation(self,user_message,conversation_history):
  if user_message=='__cancelled_resumed_native__':
   import subprocess,time,signal
   self.db.append_message(self.session,'user',user_message)
   child=subprocess.Popen([sys.executable,'-c',"import signal,time;signal.signal(signal.SIGTERM,lambda *args:None);time.sleep(999)"],start_new_session=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
   (root.parent/'native-escaped.pid').write_text(str(child.pid))
   signal.signal(signal.SIGTERM,lambda *args:None)
   time.sleep(999)
  return super().run_conversation(user_message,conversation_history)
sys.modules['run_agent']=types.SimpleNamespace(AIAgent=SlowAgent)
original=sqlite3.connect
root=Path(os.environ['HERMES_HOME'])/'broker-native-sessions'
def guarded(database,*args,**kwargs):
 candidate=str(database).removeprefix('file:').split('?')[0]
 assert candidate==':memory:' or str(Path(candidate).resolve()).startswith(str(root)), 'private DB access rejected'
 return original(database,*args,**kwargs)
sqlite3.connect=guarded
import hermes_machine_bridge
raise SystemExit(hermes_machine_bridge.main())
`);
    await startBroker({runtimeDirectory,socketPath,executable:python,prefixArgs:["-B",entry,root],processCwd:()=>root,checkpointHome:()=>root,runtimeProbe:async()=>true});
    const adapter=new BrokerProviderAdapter({socketPath,targetAgentRef:"agent:hermes-jarvis",providerProfileRef:"provider-profile:test"});
    const invocation=requestFor("agent:hermes-jarvis",{invocationRef:"invocation:native-db",timeoutMs:30000});
    const result=await adapter.invokeFederated(invocation);expect(result.status).toBe("succeeded");expect(result.output).toBe("completed with tools");
    expect(result.externalSessionRef).toMatch(/^external-session:hermes-jarvis-hermes-native-[a-f0-9]{32}$/);
    const control={protocolVersion:1 as const,actorContextRef:invocation.actorContextRef,product:invocation.product,agentRef:invocation.agentRef,localSessionRef:invocation.localSessionRef,externalSessionRef:result.externalSessionRef};
    const described=await adapter.controlSession("describe",control);expect(described.format).toBe("hermes-state-v1");expect(described.lastInvocationRef).toBe(invocation.invocationRef);expect(described.messageCount).toBe(4);
    const checkpoint=await adapter.controlSession("checkpoint",{...control,historySha256:described.historySha256});expect(checkpoint.state).toBe("hibernated");
    const {externalSessionRef:_,...scope}=control;
    const restored=await adapter.controlSession("restore",{...scope,checkpointRef:checkpoint.checkpointRef!,historySha256:checkpoint.historySha256});expect(restored.state).toBe("restored");expect(restored.externalSessionRef).not.toBe(result.externalSessionRef);expect(restored.lastTurnResponseSha256).toBe(described.lastTurnResponseSha256);
    expect(await adapter.controlSession("restore",{...scope,checkpointRef:checkpoint.checkpointRef!,historySha256:checkpoint.historySha256})).toEqual(restored);
    const cancellation={...invocation,invocationRef:"invocation:native-resume-cancel",correlationRef:"correlation:native-resume-cancel",externalSessionRef:restored.externalSessionRef,prompt:"__cancelled_resumed_native__"};
    const pending=adapter.invokeFederated(cancellation);
    const escapedPath=join(root,"native-escaped.pid");await expect.poll(()=>readFile(escapedPath,"utf8").then(Number,()=>0),{timeout:15000}).toBeGreaterThan(0);const escaped=Number(await readFile(escapedPath,"utf8"));
    expect((await adapter.cancelFederated(cancellation)).status).toBe("cancelled");expect((await pending).status).toBe("cancelled");expect(await processState(escaped)).toBe("gone");
    const recovered=await adapter.controlSession("describe",{...control,externalSessionRef:restored.externalSessionRef});expect(recovered.historySha256).toBe(described.historySha256);expect(recovered.lastInvocationRef).toBe(invocation.invocationRef);
    const next=await adapter.invokeFederated({...invocation,invocationRef:"invocation:native-after-cancel",correlationRef:"correlation:native-after-cancel",externalSessionRef:restored.externalSessionRef});expect(next.status).toBe("succeeded");
    expect((await adapter.controlSession("describe",{...control,externalSessionRef:restored.externalSessionRef})).messageCount).toBe(8);
  },60000);

  it("bridges scoped direct text checkpoints through SDK, releases the old session and restores a new id",async()=>{
    const {root,runtimeDirectory,socketPath}=await fixture();
    await writeFile(join(root,"config.yaml"),"direct_openai_compat: true\nmodel:\n  default: test-model\n  base_url: https://isolated.invalid/v1\n  api_key: isolated-test-key\n");await mkdir(join(root,"broker-sessions"),{mode:0o700});
    const script=join(root,"direct-session.mjs");
    await writeFile(script,`import {readFileSync,writeFileSync} from 'node:fs';import {join} from 'node:path';let input='';for await(const chunk of process.stdin)input+=chunk;const frame=JSON.parse(input);const raw=frame.resume??'direct-test-session';const path=join(process.argv[2],'broker-sessions',raw+'.json');let history=frame.resume?JSON.parse(readFileSync(path,'utf8')):[];history.push({role:'user',content:frame.query},{role:'assistant',content:'direct control test answer'});writeFileSync(path,JSON.stringify(history),{mode:0o600});console.log('direct control test answer');console.error('session_id: '+raw);`);
    await startBroker({runtimeDirectory,socketPath,executable:process.execPath,prefixArgs:[script,root],processCwd:()=>root,checkpointHome:()=>root,runtimeProbe:async()=>true});
    const adapter=new BrokerProviderAdapter({socketPath,targetAgentRef:"agent:hermes-jarvis",providerProfileRef:"provider-profile:test"});
    const invocation=requestFor("agent:hermes-jarvis",{invocationRef:"invocation:direct-checkpoint",timeoutMs:5000});
    const result=await adapter.invokeFederated(invocation);
    expect(await adapter.cancelFederated(invocation)).toEqual(result);
    const control={protocolVersion:1 as const,actorContextRef:invocation.actorContextRef,product:invocation.product,agentRef:invocation.agentRef,localSessionRef:invocation.localSessionRef,externalSessionRef:result.externalSessionRef};
    const described=await adapter.controlSession("describe",control);
    const checkpoint=await adapter.controlSession("checkpoint",{...control,historySha256:described.historySha256});
    expect(checkpoint.state).toBe("hibernated");await expect(access(join(root,"broker-sessions","direct-test-session.json"))).rejects.toThrow();
    const {externalSessionRef:_,...base}=control;
    const restored=await adapter.controlSession("restore",{...base,checkpointRef:checkpoint.checkpointRef!,historySha256:checkpoint.historySha256});
    expect(restored.externalSessionRef).not.toBe(result.externalSessionRef);
    expect((await adapter.controlSession("describe",{...control,externalSessionRef:restored.externalSessionRef})).historySha256).toBe(checkpoint.historySha256);
    const next=await adapter.invokeFederated({...invocation,invocationRef:"invocation:direct-after-restore",correlationRef:"correlation:direct-after-restore",externalSessionRef:restored.externalSessionRef});expect(next.status).toBe("succeeded");
    expect((await adapter.controlSession("describe",{...control,externalSessionRef:restored.externalSessionRef})).messageCount).toBe(4);
  });

  it("explicit cancellation waits for process-group release and is scope-safe and idempotent", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const pidPath = join(root, "cancel.pid");
    const script = join(root, "cancel.mjs");
    await writeFile(script, `import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], String(process.pid)); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);`);
    await startBroker({runtimeDirectory,socketPath,executable:process.execPath,prefixArgs:[script,pidPath],processCwd:()=>root,runtimeProbe:async()=>true,terminationGraceMs:30});
    const body = requestFor("agent:hermes-jarvis", {invocationRef:"invocation:explicit-cancel",timeoutMs:5000});
    const running = openUdsInvocation(socketPath,body);
    await expect.poll(()=>access(pidPath).then(()=>true,()=>false)).toBe(true);
    const rejected = await udsRequest(socketPath,"POST","/v1/invocations/cancel",{...body,localSessionRef:"local-session:wrong"});
    expect(rejected.statusCode).toBe(404);
    const cancelled = await udsRequest(socketPath,"POST","/v1/invocations/cancel",body);
    expect(cancelled.statusCode).toBe(200);
    expect((cancelled.body as {status:string}).status).toBe("cancelled");
    expect(await processState(Number(await readFile(pidPath,"utf8")))).toBe("gone");
    expect((await running.response).body).toEqual(cancelled.body);
    expect((await udsRequest(socketPath,"POST","/v1/invocations/cancel",body)).body).toEqual(cancelled.body);
  });

  it("aborts the fake Hermes process group when the HTTP client disconnects", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const descendantPath = join(root, "disconnect-descendant.pid");
    const script = join(root, "disconnect-hermes.mjs");
    await writeFile(
      script,
      `
        import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const descendant = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" });
        writeFileSync(process.argv[2], String(descendant.pid));
        process.on("SIGTERM", () => {});
        setInterval(() => {}, 1000);
      `,
      "utf8"
    );
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script, descendantPath],
      processCwd: () => root,
      runtimeProbe: async () => true,
      terminationGraceMs: 300
    });
    const invocation = openUdsInvocation(
      socketPath,
      requestFor("agent:hermes-jarvis", {
        invocationRef: "invocation:disconnect",
        timeoutMs: 2_000
      })
    );
    const ignoredResponse = invocation.response.catch(() => undefined);
    await expect.poll(() => access(descendantPath).then(() => true, () => false)).toBe(true);
    const descendantPid = Number(await readFile(descendantPath, "utf8"));

    invocation.request.destroy();

    await expect.poll(() => processState(descendantPid)).toBe("gone");
    await ignoredResponse;
  });

  it("aborts all active process groups before Broker close completes", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const descendantPath = join(root, "close-descendant.pid");
    const script = join(root, "close-hermes.mjs");
    await writeFile(
      script,
      `
        import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const descendant = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" });
        writeFileSync(process.argv[2], String(descendant.pid));
        process.on("SIGTERM", () => {});
        setInterval(() => {}, 1000);
      `,
      "utf8"
    );
    const broker = await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      prefixArgs: [script, descendantPath],
      processCwd: () => root,
      runtimeProbe: async () => true,
      terminationGraceMs: 30
    });
    const invocation = openUdsInvocation(
      socketPath,
      requestFor("agent:hermes-jarvis", {
        invocationRef: "invocation:broker-close",
        timeoutMs: 2_000
      })
    );
    const ignoredResponse = invocation.response.catch(() => undefined);
    await expect.poll(() => access(descendantPath).then(() => true, () => false)).toBe(true);
    const descendantPid = Number(await readFile(descendantPath, "utf8"));
    invocation.request.destroy();
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 20));
    const closing = broker.close().then(async () => ({
      status: "closed" as const,
      descendant: await processState(descendantPid)
    }));
    let closeResult:
      | { status: "closed"; descendant: "gone" | "running" }
      | { status: "late" };
    try {
      closeResult = await Promise.race([
        closing,
        new Promise<{ status: "late" }>((resolveLate) =>
          setTimeout(() => resolveLate({ status: "late" }), 1_500)
        )
      ]);
    } finally {
      invocation.request.destroy();
      await closing;
      brokers.splice(brokers.indexOf(broker), 1);
      await ignoredResponse;
    }

    expect(closeResult).toEqual({ status: "closed", descendant: "gone" });
  });

  it("recreates a stale owned socket on restart but preserves a non-socket at the exact path", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 });
    await writeFile(join(root, "noop-hermes.mjs"), "", "utf8");
    const staleOwner = spawn(
      process.execPath,
      [
        "-e",
        `require("node:net").createServer().listen(${JSON.stringify(socketPath)}, () => process.stdout.write("ready\\n"));`
      ],
      { stdio: ["ignore", "pipe", "ignore"] }
    );
    childProcesses.push(staleOwner);
    await new Promise<void>((resolve, reject) => {
      staleOwner.stdout?.once("data", () => resolve());
      staleOwner.once("error", reject);
    });
    await chmod(socketPath, 0o660);
    staleOwner.kill("SIGKILL");
    await new Promise<void>((resolve) => staleOwner.once("exit", () => resolve()));
    expect((await lstat(socketPath)).isSocket()).toBe(true);
    await writeSocketOwnerMarker(runtimeDirectory, socketPath);

    const broker = await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      processCwd: () => root,
      runtimeProbe: async () => true
    });
    expect(typeof broker.server.address()).toBe("string");
    await broker.close();
    brokers.splice(brokers.indexOf(broker), 1);

    const restarted = await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      processCwd: () => root,
      runtimeProbe: async () => true
    });
    expect(typeof restarted.server.address()).toBe("string");
    expect((await lstat(socketPath)).isSocket()).toBe(true);
    await restarted.close();
    brokers.splice(brokers.indexOf(restarted), 1);

    await writeFile(socketPath, "do-not-delete", "utf8");
    const refused = createAgentBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      processCwd: () => root,
      runtimeProbe: async () => true
    });
    await expect(refused.start()).rejects.toThrow(/socket path/i);
    expect(await readFile(socketPath, "utf8")).toBe("do-not-delete");
    await expect(access(socketPath)).resolves.toBeUndefined();
  });

  it("rejects unsafe or symlinked RuntimeDirectory ownership boundaries", async () => {
    const unsafe = await fixture();
    await mkdir(unsafe.runtimeDirectory, { recursive: true, mode: 0o700 });
    await chmod(unsafe.runtimeDirectory, 0o770);
    await expect(
      startBroker({
        runtimeDirectory: unsafe.runtimeDirectory,
        socketPath: unsafe.socketPath,
        executable: process.execPath,
        processCwd: () => unsafe.root,
        runtimeProbe: async () => true
      })
    ).rejects.toThrow(/RuntimeDirectory.*mode/i);

    const linked = await fixture();
    const actualRuntime = join(linked.root, "actual-run");
    await mkdir(actualRuntime, { mode: 0o700 });
    await symlink(actualRuntime, linked.runtimeDirectory);
    await expect(
      startBroker({
        runtimeDirectory: linked.runtimeDirectory,
        socketPath: linked.socketPath,
        executable: process.execPath,
        processCwd: () => linked.root,
        runtimeProbe: async () => true
      })
    ).rejects.toThrow(/RuntimeDirectory.*directory/i);
  });

  it("preserves a stale socket whose mode is not the exact owned mode", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    await mkdir(runtimeDirectory, { mode: 0o700 });
    const staleOwner = spawn(
      process.execPath,
      [
        "-e",
        `require("node:net").createServer().listen(${JSON.stringify(socketPath)}, () => process.stdout.write("ready\\n"));`
      ],
      { stdio: ["ignore", "pipe", "ignore"] }
    );
    childProcesses.push(staleOwner);
    await new Promise<void>((resolve, reject) => {
      staleOwner.stdout?.once("data", () => resolve());
      staleOwner.once("error", reject);
    });
    await chmod(socketPath, 0o666);
    staleOwner.kill("SIGKILL");
    await new Promise<void>((resolve) => staleOwner.once("exit", () => resolve()));
    const original = await lstat(socketPath, { bigint: true });
    const broker = createAgentBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      processCwd: () => root,
      runtimeProbe: async () => true
    });
    brokers.push(broker);
    let rejection: unknown;

    try {
      await broker.start();
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toMatch(/socket path.*mode/i);
    const preserved = await lstat(socketPath, { bigint: true });
    expect(preserved.ino).toBe(original.ino);
    expect(preserved.mode & 0o777n).toBe(0o666n);
  });

  it("publishes and removes an inode-bound owner marker with the public socket", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const broker = await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      processCwd: () => root,
      runtimeProbe: async () => true
    });
    const markerDirectory = ownerMarkerDirectory(runtimeDirectory);
    const marker = JSON.parse(
      await readFile(join(markerDirectory, "metadata.json"), "utf8")
    ) as { protocolVersion: number; uid: string; device: string; inode: string };
    const socket = await lstat(socketPath, { bigint: true });

    expect((await lstat(markerDirectory)).mode & 0o777).toBe(0o700);
    expect(marker).toEqual({
      protocolVersion: 1,
      uid: socket.uid.toString(),
      device: socket.dev.toString(),
      inode: socket.ino.toString()
    });

    await broker.close();
    brokers.splice(brokers.indexOf(broker), 1);

    await expect(access(markerDirectory)).rejects.toThrow();
    await expect(access(socketPath)).rejects.toThrow();
  });

  it("refuses and preserves an unmarked stale socket instead of racing lstat to unlink", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    await mkdir(runtimeDirectory, { mode: 0o700 });
    const staleOwner = spawn(
      process.execPath,
      [
        "-e",
        `require("node:net").createServer().listen(${JSON.stringify(socketPath)}, () => process.stdout.write("ready\\n"));`
      ],
      { stdio: ["ignore", "pipe", "ignore"] }
    );
    childProcesses.push(staleOwner);
    await new Promise<void>((resolveListen, rejectListen) => {
      staleOwner.stdout?.once("data", () => resolveListen());
      staleOwner.once("error", rejectListen);
    });
    await chmod(socketPath, 0o660);
    staleOwner.kill("SIGKILL");
    await new Promise<void>((resolveExit) => staleOwner.once("exit", () => resolveExit()));
    const original = await lstat(socketPath, { bigint: true });
    const broker = createAgentBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      processCwd: () => root,
      runtimeProbe: async () => true
    });
    brokers.push(broker);
    let rejection: unknown;

    try {
      await broker.start();
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toMatch(/ownership marker/i);
    const preserved = await lstat(socketPath, { bigint: true });
    expect(preserved.dev).toBe(original.dev);
    expect(preserved.ino).toBe(original.ino);
  });

  it("restores the marker path when a marked stale socket was replaced by a directory", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    await mkdir(runtimeDirectory, { mode: 0o700 });
    const staleOwner = spawn(
      process.execPath,
      [
        "-e",
        `require("node:net").createServer().listen(${JSON.stringify(socketPath)}, () => process.stdout.write("ready\\n"));`
      ],
      { stdio: ["ignore", "pipe", "ignore"] }
    );
    childProcesses.push(staleOwner);
    await new Promise<void>((resolveListen, rejectListen) => {
      staleOwner.stdout?.once("data", () => resolveListen());
      staleOwner.once("error", rejectListen);
    });
    await chmod(socketPath, 0o660);
    staleOwner.kill("SIGKILL");
    await new Promise<void>((resolveExit) => staleOwner.once("exit", () => resolveExit()));
    await writeSocketOwnerMarker(runtimeDirectory, socketPath);
    const markerPath = ownerMarkerDirectory(runtimeDirectory);
    const markerBefore = await readFile(join(markerPath, "metadata.json"), "utf8");
    await unlink(socketPath);
    await mkdir(socketPath);
    await writeFile(join(socketPath, "child"), "foreign directory", "utf8");
    const broker = createAgentBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      processCwd: () => root,
      runtimeProbe: async () => true
    });
    brokers.push(broker);

    await expect(broker.start()).rejects.toThrow(/socket path/i);

    expect((await lstat(socketPath)).isDirectory()).toBe(true);
    expect(await readFile(join(socketPath, "child"), "utf8")).toBe(
      "foreign directory"
    );
    expect(await readFile(join(markerPath, "metadata.json"), "utf8")).toBe(
      markerBefore
    );
  });

  it.each(["file", "symlink", "socket", "directory"] as const)(
    "does not alter a foreign %s replacement installed before Broker close",
    async (replacementType) => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    let foreignSocket: NetServer | undefined;
    const symlinkTarget = join(root, "foreign-target");
    const broker = await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      processCwd: () => root,
      runtimeProbe: async () => true,
      lifecycleTestHooks: {
        beforeCloseQuarantine: async () => {
          await unlink(socketPath);
          if (replacementType === "file") {
            await writeFile(socketPath, "foreign file", "utf8");
          } else if (replacementType === "symlink") {
            await writeFile(symlinkTarget, "foreign target", "utf8");
            await symlink(symlinkTarget, socketPath);
          } else if (replacementType === "socket") {
            foreignSocket = net.createServer();
            await new Promise<void>((resolveListen, rejectListen) => {
              foreignSocket?.once("error", rejectListen);
              foreignSocket?.listen(socketPath, resolveListen);
            });
          } else {
            await mkdir(socketPath);
            await writeFile(join(socketPath, "child"), "foreign directory", "utf8");
          }
        }
      }
    });

    try {
      await broker.close();
      brokers.splice(brokers.indexOf(broker), 1);

      const replacement = await lstat(socketPath);
      if (replacementType === "file") {
        expect(replacement.isFile()).toBe(true);
        expect(await readFile(socketPath, "utf8")).toBe("foreign file");
      } else if (replacementType === "symlink") {
        expect(replacement.isSymbolicLink()).toBe(true);
        expect(await readlink(socketPath)).toBe(symlinkTarget);
      } else if (replacementType === "socket") {
        expect(replacement.isSocket()).toBe(true);
        expect(foreignSocket?.listening).toBe(true);
      } else {
        expect(replacement.isDirectory()).toBe(true);
        expect(await readFile(join(socketPath, "child"), "utf8")).toBe(
          "foreign directory"
        );
      }
    } finally {
      if (foreignSocket?.listening) {
        await new Promise<void>((resolveClose) =>
          foreignSocket?.close(() => resolveClose())
        );
      }
    }
  });

  it.each(["file", "symlink", "socket", "directory"] as const)(
    "atomically restores a %s swapped into a marked stale path after validation",
    async (replacementType) => {
      const { root, runtimeDirectory, socketPath } = await fixture();
      await mkdir(runtimeDirectory, { mode: 0o700 });
      const staleOwner = spawn(
        process.execPath,
        [
          "-e",
          `require("node:net").createServer().listen(${JSON.stringify(socketPath)}, () => process.stdout.write("ready\\n"));`
        ],
        { stdio: ["ignore", "pipe", "ignore"] }
      );
      childProcesses.push(staleOwner);
      await new Promise<void>((resolveListen, rejectListen) => {
        staleOwner.stdout?.once("data", () => resolveListen());
        staleOwner.once("error", rejectListen);
      });
      await chmod(socketPath, 0o660);
      staleOwner.kill("SIGKILL");
      await new Promise<void>((resolveExit) => staleOwner.once("exit", () => resolveExit()));
      await writeSocketOwnerMarker(runtimeDirectory, socketPath);
      let foreignSocket: NetServer | undefined;
      const symlinkTarget = join(root, "stale-foreign-target");
      const broker = createAgentBroker({
        runtimeDirectory,
        socketPath,
        executable: process.execPath,
        processCwd: () => root,
        runtimeProbe: async () => true,
        lifecycleTestHooks: {
          beforeStaleQuarantine: async () => {
            await unlink(socketPath);
            if (replacementType === "file") {
              await writeFile(socketPath, "stale foreign file", "utf8");
            } else if (replacementType === "symlink") {
              await writeFile(symlinkTarget, "target", "utf8");
              await symlink(symlinkTarget, socketPath);
            } else if (replacementType === "socket") {
              foreignSocket = net.createServer();
              await new Promise<void>((resolveListen, rejectListen) => {
                foreignSocket?.once("error", rejectListen);
                foreignSocket?.listen(socketPath, resolveListen);
              });
            } else {
              await mkdir(socketPath);
              await writeFile(join(socketPath, "child"), "stale foreign directory", "utf8");
            }
          }
        }
      });
      brokers.push(broker);

      try {
        await expect(broker.start()).rejects.toThrow(/stale|socket path|quarantine/i);
        const replacement = await lstat(socketPath);
        if (replacementType === "file") {
          expect(replacement.isFile()).toBe(true);
          expect(await readFile(socketPath, "utf8")).toBe("stale foreign file");
        } else if (replacementType === "symlink") {
          expect(replacement.isSymbolicLink()).toBe(true);
          expect(await readlink(socketPath)).toBe(symlinkTarget);
        } else if (replacementType === "socket") {
          expect(replacement.isSocket()).toBe(true);
          expect(foreignSocket?.listening).toBe(true);
        } else {
          expect(replacement.isDirectory()).toBe(true);
          expect(await readFile(join(socketPath, "child"), "utf8")).toBe(
            "stale foreign directory"
          );
        }
      } finally {
        if (foreignSocket?.listening) {
          await new Promise<void>((resolveClose) =>
            foreignSocket?.close(() => resolveClose())
          );
        }
      }
    }
  );

  it("fails closed without deleting a quarantined replacement when NOREPLACE is unsupported", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const broker = await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      processCwd: () => root,
      runtimeProbe: async () => true,
      renameNoReplace: async () => "unsupported",
      lifecycleTestHooks: {
        beforeCloseQuarantine: async () => {
          await unlink(socketPath);
          await writeFile(socketPath, "must survive unsupported", "utf8");
        }
      }
    });

    await expect(broker.close()).rejects.toThrow(/NOREPLACE.*unsupported/i);
    brokers.splice(brokers.indexOf(broker), 1);
    expect(broker.server.listening).toBe(false);
    const quarantines = (await readdir(runtimeDirectory)).filter((name) =>
      name.includes(".close-")
    );
    expect(quarantines).toHaveLength(1);
    expect(
      await readFile(join(runtimeDirectory, quarantines[0]!, "replacement"), "utf8")
    ).toBe("must survive unsupported");
  });

  it("never overwrites a public path that appears concurrently before restore", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    const broker = await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      processCwd: () => root,
      runtimeProbe: async () => true,
      lifecycleTestHooks: {
        beforeCloseQuarantine: async () => {
          await unlink(socketPath);
          await writeFile(socketPath, "quarantined original", "utf8");
        },
        beforeRestore: async () => {
          await writeFile(socketPath, "concurrent public", "utf8");
        }
      }
    });

    await expect(broker.close()).rejects.toThrow(/destination exists/i);
    brokers.splice(brokers.indexOf(broker), 1);
    expect(broker.server.listening).toBe(false);
    expect(await readFile(socketPath, "utf8")).toBe("concurrent public");
    const quarantine = (await readdir(runtimeDirectory)).find((name) =>
      name.includes(".close-")
    );
    expect(quarantine).toBeDefined();
    expect(
      await readFile(join(runtimeDirectory, quarantine!, "replacement"), "utf8")
    ).toBe("quarantined original");
  });

  it("classifies unexpected internal failures as retryable internal errors", async () => {
    const { root, runtimeDirectory, socketPath } = await fixture();
    await startBroker({
      runtimeDirectory,
      socketPath,
      executable: process.execPath,
      processCwd: () => root,
      runtimeProbe: async () => {
        throw new Error("SENTINEL_INTERNAL_SECRET");
      }
    });

    const response = await udsRequest(socketPath, "GET", "/v1/health");

    expect(response).toEqual({
      statusCode: 500,
      body: {
        error: {
          code: "BROKER_INTERNAL",
          category: "internal",
          message: "本机个人助理服务暂时不可用。",
          retryable: true
        }
      }
    });
    expect(JSON.stringify(response.body)).not.toContain("SENTINEL_INTERNAL_SECRET");
  });
});

it('private recovery for old unknown calls never starts the worker',async()=>{
 const {root,runtimeDirectory,socketPath}=await fixture();const capturePath=join(root,'recovery-capture.jsonl');const script=await writeFakeHermes(root,capturePath);
 await startBroker({runtimeDirectory,socketPath,executable:process.execPath,prefixArgs:[script,capturePath],processCwd:()=>root,runtimeProbe:async()=>true});
 const {prompt,...base}=requestFor('agent:hermes-zzh');const query={...base,requestSha256:'a'.repeat(64)};
 const results=await Promise.all(Array.from({length:4},()=>udsRequest(socketPath,'POST','/v1/invocations/recover',query)));
 expect(results.every(r=>r.statusCode===204)).toBe(true);expect(await readFile(capturePath,'utf8')).toBe('');
});
it('durable toolful completion can deliver a validated Node terminal without a worker receipt',async()=>{
 const {root,runtimeDirectory,socketPath}=await fixture();const capturePath=join(root,'normal-native-result.jsonl');const script=await writeFakeHermes(root,capturePath);
 await startBroker({runtimeDirectory,socketPath,executable:process.execPath,prefixArgs:[script,capturePath],processCwd:()=>root,runtimeProbe:async()=>true});
 const adapter=new BrokerProviderAdapter({socketPath,targetAgentRef:'agent:hermes-zzh',providerProfileRef:'provider-profile:broker-zzh'});
 const request=requestFor('agent:hermes-zzh',{resultPersistence:'durable-v1'});const result=await adapter.invokeFederated(request,undefined,{requestSha256:'a'.repeat(64)});
 expect(result.status).toBe('succeeded');expect(result.output).toBe('safe reply for profile_a');
 const {prompt,resultPersistence,...base}=request;expect(await adapter.recoverFederated({...base,requestSha256:'a'.repeat(64)})).toEqual(result);
 expect((await readFile(capturePath,'utf8')).trim().split('\n')).toHaveLength(1);
});

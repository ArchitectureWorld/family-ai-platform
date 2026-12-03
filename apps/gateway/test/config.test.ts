import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import http, { type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildProviderRuntime,
  loadGatewayConfig
} from "../src/config.js";
import { buildGatewayApp } from "../src/app.js";
import { openGatewayDatabase } from "../src/database.js";
import { FamilyDomainRepository } from "../src/familyDomain.js";

const token = "configuration-test-token-with-enough-length";
const temporaryDirectories: string[] = [];
const socketServers: Server[] = [];

function runtimeFixture() {
  const root = mkdtempSync(join(tmpdir(), "family-ai-runtime-config-"));
  temporaryDirectories.push(root);
  const executable = join(root, "provider-cli");
  const invocationLog = join(root, "invocations.jsonl");
  const jarvisHome = join(root, "jarvis");
  const personalHome = join(root, "personal");
  const codexWorkingDirectory = join(root, "workspace");
  writeFileSync(executable, `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
void (async () => {
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk;
  appendFileSync(
    ${JSON.stringify(invocationLog)},
    JSON.stringify({ args: process.argv.slice(2), prompt }) + "\\n"
  );
  process.stdout.write(JSON.stringify({
    type: "thread.started",
    thread_id: "thread_config_42"
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "Codex config probe" }
  }) + "\\n");
})();
`, { mode: 0o700 });
  for (const directory of [jarvisHome, personalHome, codexWorkingDirectory]) {
    mkdirSync(directory);
  }
  return {
    root,
    executable,
    invocationLog,
    jarvisHome,
    personalHome,
    codexWorkingDirectory
  };
}

function realEnvironment(fixture = runtimeFixture()): NodeJS.ProcessEnv {
  return {
    GATEWAY_DEVICE_TOKEN: token,
    FAMILY_AI_PROVIDER_MODE: "real",
    FAMILY_AI_HERMES_EXECUTABLE: fixture.executable,
    FAMILY_AI_HERMES_JARVIS_HOME: fixture.jarvisHome,
    FAMILY_AI_HERMES_PERSONAL_HOME: fixture.personalHome,
    FAMILY_AI_HERMES_PROFILES: "ZZH,profile_b",
    FAMILY_AI_HERMES_PRIVATE_INPUT_MODE: "disabled",
    FAMILY_AI_CODEX_EXECUTABLE: fixture.executable,
    FAMILY_AI_CODEX_WORKING_DIRECTORY: fixture.codexWorkingDirectory
  };
}

async function brokerEnvironment(): Promise<NodeJS.ProcessEnv> {
  const root = mkdtempSync(join(tmpdir(), "family-ai-broker-config-"));
  temporaryDirectories.push(root);
  const socketPath = join(root, "agent-broker.sock");
  const server = http.createServer();
  socketServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  return {
    GATEWAY_DEVICE_TOKEN: token,
    FAMILY_AI_PROVIDER_MODE: "broker",
    FAMILY_AI_AGENT_BROKER_SOCKET: socketPath
  };
}

afterEach(async () => {
  await Promise.all(
    socketServers.splice(0).map((server) =>
      new Promise<void>((resolve) => server.close(() => resolve()))
    )
  );
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Gateway configuration", () => {
  it("defaults to development loopback and a disposable runtime database", () => {
    const config = loadGatewayConfig({ GATEWAY_DEVICE_TOKEN: token });
    expect(config).toMatchObject({
      host: "127.0.0.1",
      port: 8790,
      mode: "development",
      deviceToken: token
    });
    expect(config.databasePath).toContain(".runtime/data/gateway.sqlite");
    expect(config.attachmentRoot).toContain(".runtime/attachments");
    expect(config.attachmentQuotaBytes).toBe(21474836480);
    expect(config.providerRuntime).toEqual({ mode: "fake" });
  });

  it("validates the protected attachment root and family quota", () => {
    const root = mkdtempSync(join(tmpdir(), "family-ai-attachment-config-"));
    temporaryDirectories.push(root);
    const attachmentRoot = join(root, "attachments");
    const config = loadGatewayConfig({
      GATEWAY_DEVICE_TOKEN: token,
      FAMILY_AI_ATTACHMENT_ROOT: attachmentRoot,
      FAMILY_AI_ATTACHMENT_QUOTA_BYTES: "4096"
    });
    expect(config).toMatchObject({
      attachmentRoot,
      attachmentQuotaBytes: 4096
    });

    const realDirectory = join(root, "real");
    const linkedDirectory = join(root, "linked");
    mkdirSync(realDirectory);
    symlinkSync(realDirectory, linkedDirectory);
    expect(() => loadGatewayConfig({
      GATEWAY_DEVICE_TOKEN: token,
      FAMILY_AI_ATTACHMENT_ROOT: linkedDirectory
    })).toThrow("attachment");
    expect(() => loadGatewayConfig({
      GATEWAY_DEVICE_TOKEN: token,
      FAMILY_AI_ATTACHMENT_QUOTA_BYTES: "0"
    })).toThrow("positive integer");
  });

  it("allows only trusted internal Canvas origins", () => {
    expect(loadGatewayConfig({
      GATEWAY_DEVICE_TOKEN: token,
      FAMILY_AI_CANVAS_BASE_URL: "http://127.0.0.1:3000"
    })).toMatchObject({
      canvasBaseUrl: "http://127.0.0.1:3000",
      canvasAllowContainerService: false
    });
    expect(loadGatewayConfig({
      GATEWAY_DEVICE_TOKEN: token,
      GATEWAY_CONTAINERIZED: "true",
      GATEWAY_HOST: "0.0.0.0",
      FAMILY_AI_CANVAS_BASE_URL: "http://canvas:3000"
    })).toMatchObject({
      canvasBaseUrl: "http://canvas:3000",
      canvasAllowContainerService: true
    });
    for (const value of [
      "https://127.0.0.1:3000",
      "http://example.com:3000",
      "http://test-user:test-password@127.0.0.1:3000"
    ]) {
      expect(() => loadGatewayConfig({
        GATEWAY_DEVICE_TOKEN: token,
        FAMILY_AI_CANVAS_BASE_URL: value
      })).toThrow("FAMILY_AI_CANVAS_BASE_URL");
    }
  });

  it("rejects non-loopback binding outside the approved container profile", () => {
    expect(() =>
      loadGatewayConfig({
        GATEWAY_DEVICE_TOKEN: token,
        GATEWAY_HOST: "0.0.0.0"
      })
    ).toThrow("loopback");
    expect(() =>
      loadGatewayConfig({
        GATEWAY_DEVICE_TOKEN: token,
        GATEWAY_HOST: "10.80.1.8"
      })
    ).toThrow("loopback");
  });

  it("allows container all-interface binding only when explicitly declared", () => {
    expect(
      loadGatewayConfig({
        GATEWAY_DEVICE_TOKEN: token,
        GATEWAY_HOST: "0.0.0.0",
        GATEWAY_CONTAINERIZED: "true"
      }).host
    ).toBe("0.0.0.0");
  });

  it("requires the development Admin Preview persistence path and origin together", () => {
    expect(loadGatewayConfig({
      GATEWAY_DEVICE_TOKEN: token,
      GATEWAY_PREVIEW_ADMIN_ENTRY_PATH: "/tmp/family-ai/admin-entry.json",
      GATEWAY_PREVIEW_ADMIN_ORIGIN: "http://127.0.0.1:8791"
    })).toMatchObject({
      previewAdminEntryPath: "/tmp/family-ai/admin-entry.json",
      previewAdminOrigin: "http://127.0.0.1:8791"
    });
    for (const env of [
      { GATEWAY_PREVIEW_ADMIN_ENTRY_PATH: "/tmp/family-ai/admin-entry.json" },
      { GATEWAY_PREVIEW_ADMIN_ORIGIN: "http://127.0.0.1:8791" }
    ]) {
      expect(() => loadGatewayConfig({
        GATEWAY_DEVICE_TOKEN: token,
        ...env
      })).toThrow("configured together");
    }
    expect(() => loadGatewayConfig({
      GATEWAY_DEVICE_TOKEN: token,
      GATEWAY_MODE: "test",
      GATEWAY_PREVIEW_ADMIN_ENTRY_PATH: "/tmp/family-ai/admin-entry.json",
      GATEWAY_PREVIEW_ADMIN_ORIGIN: "http://127.0.0.1:8791"
    })).toThrow("development-only");
  });

  it("rejects missing or short development Tokens", () => {
    expect(() => loadGatewayConfig({})).toThrow("GATEWAY_DEVICE_TOKEN");
    expect(() => loadGatewayConfig({ GATEWAY_DEVICE_TOKEN: "short" })).toThrow(
      "GATEWAY_DEVICE_TOKEN"
    );
  });

  it("allows production only with an explicit real Provider runtime", () => {
    expect(() =>
      loadGatewayConfig({
        GATEWAY_MODE: "production",
        GATEWAY_HOST: "127.0.0.1",
        GATEWAY_DEVICE_TOKEN: token
      })
    ).toThrow("non-Fake Provider runtime");
    expect(loadGatewayConfig({
      ...realEnvironment(),
      GATEWAY_MODE: "production"
    })).toMatchObject({
      mode: "production",
      providerRuntime: { mode: "real" }
    });
  });

  it("requires an explicit protected production Admin Web configuration", () => {
    const root = mkdtempSync(join(tmpdir(), "family-ai-production-admin-config-"));
    temporaryDirectories.push(root);
    const entryPath = join(root, "admin-entry.json");
    const activationPath = join(root, "admin-activation.json");
    writeFileSync(entryPath, "{}\n", { mode: 0o600 });
    writeFileSync(activationPath, "{}\n", { mode: 0o600 });
    const enabled = loadGatewayConfig({
      ...realEnvironment(),
      GATEWAY_MODE: "production",
      GATEWAY_ADMIN_WEB_ENABLED: "1",
      GATEWAY_ADMIN_WEB_ORIGIN: "https://admin.example:8793",
      GATEWAY_PRODUCTION_ADMIN_ENTRY_PATH: entryPath,
      GATEWAY_PRODUCTION_ADMIN_ACTIVATION_PATH: activationPath
    });
    const secondary = { ...realEnvironment(), GATEWAY_MODE: "production", GATEWAY_ADMIN_WEB_ENABLED: "1", GATEWAY_ADMIN_WEB_ORIGIN: "https://admin.example:8793", GATEWAY_PRODUCTION_ADMIN_ENTRY_PATH: entryPath, GATEWAY_PRODUCTION_ADMIN_ACTIVATION_PATH: activationPath, GATEWAY_ADMIN_WEB_ADDITIONAL_ORIGIN: "https://10.80.1.3:18444" };
    expect(loadGatewayConfig(secondary).additionalAdminWebOrigin).toBe("https://10.80.1.3:18444");
    for (const origin of ["http://10.80.1.3:18444", "https://10.80.1.3:18444/admin", "https://test-user:test-password@10.80.1.3:18444", "*"]) {
      expect(() => loadGatewayConfig({ ...secondary, GATEWAY_ADMIN_WEB_ADDITIONAL_ORIGIN: origin })).toThrow();
    }
    expect(() => loadGatewayConfig({ ...secondary, GATEWAY_ADMIN_WEB_ENABLED: "0" })).toThrow("Additional admin origin requires");
    expect(enabled).toMatchObject({
      adminWebEnabled: true,
      productionAdminEntryPath: entryPath,
      productionAdminActivationPath: activationPath,
      adminWebOrigin: "https://admin.example:8793"
    });
    expect(loadGatewayConfig({
      ...realEnvironment(),
      GATEWAY_MODE: "production"
    }).adminWebEnabled).toBe(false);
    expect(() => loadGatewayConfig({
      ...realEnvironment(),
      GATEWAY_MODE: "production",
      GATEWAY_ADMIN_WEB_ENABLED: "1",
      GATEWAY_ADMIN_WEB_ORIGIN: "https://admin.example:8793",
      GATEWAY_PRODUCTION_ADMIN_ENTRY_PATH: entryPath
    })).toThrow("Production Admin Web");
    expect(() => loadGatewayConfig({
      ...realEnvironment(),
      GATEWAY_MODE: "production",
      GATEWAY_ADMIN_WEB_ENABLED: "1",
      GATEWAY_ADMIN_WEB_ORIGIN: "http://admin.example:8793",
      GATEWAY_PRODUCTION_ADMIN_ENTRY_PATH: entryPath,
      GATEWAY_PRODUCTION_ADMIN_ACTIVATION_PATH: activationPath
    })).toThrow("HTTPS origin");
  });

  it("loads a real non-symlink UDS for production Broker mode and serializes only its mode", async () => {
    const environment = await brokerEnvironment();
    const config = loadGatewayConfig({
      ...environment,
      GATEWAY_MODE: "production"
    });

    expect(config).toMatchObject({
      mode: "production",
      providerRuntime: { mode: "broker" }
    });
    expect(JSON.stringify(config.providerRuntime)).toBe('{"mode":"broker"}');
    expect(JSON.stringify(config.providerRuntime)).not.toContain(
      environment.FAMILY_AI_AGENT_BROKER_SOCKET
    );
  });

  it("rejects missing, relative, non-socket, and symlink Broker paths", async () => {
    const environment = await brokerEnvironment();
    const socketPath = environment.FAMILY_AI_AGENT_BROKER_SOCKET!;
    const root = join(socketPath, "..");
    const regularFile = join(root, "regular-file");
    const socketLink = join(root, "linked.sock");
    writeFileSync(regularFile, "not a socket");
    symlinkSync(socketPath, socketLink);

    for (const value of [undefined, "relative.sock", regularFile, socketLink]) {
      expect(() => loadGatewayConfig({
        GATEWAY_DEVICE_TOKEN: token,
        FAMILY_AI_PROVIDER_MODE: "broker",
        ...(value === undefined
          ? {}
          : { FAMILY_AI_AGENT_BROKER_SOCKET: value })
      })).toThrow("runtime configuration");
    }
  });

  it("registers exactly 家庭管家, 助理甲, and 助理乙 through Broker profiles", async () => {
    const runtime = buildProviderRuntime(
      loadGatewayConfig(await brokerEnvironment()).providerRuntime
    );

    expect(runtime.authoritative).toBe(true);
    expect(runtime.agents).toEqual([
      {
        agentRef: "agent:hermes-jarvis",
        displayName: "家庭管家",
        providerProfileRef: "provider-profile:broker-jarvis",
        providerKind: "hermes"
      },
      {
        agentRef: "agent:hermes-zzh",
        displayName: "助理甲",
        providerProfileRef: "provider-profile:broker-zzh",
        providerKind: "hermes"
      },
      {
        agentRef: "agent:hermes-nsy",
        displayName: "助理乙",
        providerProfileRef: "provider-profile:broker-nsy",
        providerKind: "hermes"
      }
    ]);
    for (const agent of runtime.agents) {
      expect(() => runtime.router.resolve(agent.providerProfileRef)).not.toThrow();
    }
    for (const providerProfileRef of [
      "provider-profile:codex-cli",
      "provider-profile:hermes-arbitrary",
      "provider-profile:fake-local"
    ]) {
      expect(() => runtime.router.resolve(providerProfileRef)).toThrow(
        "PROVIDER_ADAPTER_NOT_CONFIGURED"
      );
    }
  });

  it("validates every executable and server-owned runtime directory in real mode", () => {
    const fixture = runtimeFixture();
    const valid = realEnvironment(fixture);
    expect(loadGatewayConfig(valid).providerRuntime).toMatchObject({
      mode: "real",
      hermes: {
        executable: fixture.executable,
        jarvisHome: fixture.jarvisHome,
        personalHome: fixture.personalHome,
        profiles: ["profile_a", "profile_b"],
        privateInputMode: "disabled"
      },
      codex: {
        executable: fixture.executable,
        workingDirectory: fixture.codexWorkingDirectory
      }
    });

    for (const key of [
      "FAMILY_AI_HERMES_EXECUTABLE",
      "FAMILY_AI_CODEX_EXECUTABLE"
    ]) {
      const env = { ...valid };
      delete env[key];
      expect(() => loadGatewayConfig(env)).toThrow("runtime configuration");
    }

    chmodSync(fixture.executable, 0o600);
    expect(() => loadGatewayConfig(valid)).toThrow("runtime configuration");
    expect(() => loadGatewayConfig({
      ...valid,
      FAMILY_AI_HERMES_JARVIS_HOME: join(fixture.root, "missing-jarvis")
    })).toThrow("runtime configuration");
    expect(() => loadGatewayConfig({
      ...valid,
      FAMILY_AI_CODEX_WORKING_DIRECTORY: join(fixture.root, "missing-workspace")
    })).toThrow("runtime configuration");
  });

  it("defaults Hermes private input to disabled and rejects unsupported modes", () => {
    const fixture = runtimeFixture();
    const withoutMode = realEnvironment(fixture);
    delete withoutMode.FAMILY_AI_HERMES_PRIVATE_INPUT_MODE;
    const defaultRuntime = loadGatewayConfig(withoutMode).providerRuntime;
    expect(defaultRuntime).toMatchObject({
      mode: "real",
      hermes: { privateInputMode: "disabled" }
    });

    expect(loadGatewayConfig({
      ...realEnvironment(fixture),
      FAMILY_AI_HERMES_PRIVATE_INPUT_MODE: "query-stdin-v1"
    }).providerRuntime).toMatchObject({
      mode: "real",
      hermes: { privateInputMode: "query-stdin-v1" }
    });
    expect(() => loadGatewayConfig({
      ...realEnvironment(fixture),
      FAMILY_AI_HERMES_PRIVATE_INPUT_MODE: "argv-query"
    })).toThrow("runtime configuration");
  });

  it("normalizes Hermes Profile names and rejects normalized collisions", () => {
    expect(() => loadGatewayConfig({
      ...realEnvironment(),
      FAMILY_AI_HERMES_PROFILES: "ZZH,profile_a"
    })).toThrow("runtime configuration");
    expect(() => loadGatewayConfig({
      ...realEnvironment(),
      FAMILY_AI_HERMES_PROFILES: "valid,bad profile"
    })).toThrow("runtime configuration");
    expect(() => loadGatewayConfig({
      ...realEnvironment(),
      FAMILY_AI_HERMES_PROFILES: "Jarvis,profile_a"
    })).toThrow("runtime configuration");
  });

  it("ignores stale global Hermes model routing overrides", () => {
    const runtime = loadGatewayConfig({
      ...realEnvironment(),
      FAMILY_AI_HERMES_MODEL: "deepseek-v4-flash --quiet",
      FAMILY_AI_HERMES_PROVIDER: "SenseNova"
    }).providerRuntime;

    expect(runtime).toMatchObject({ mode: "real" });
    if (runtime.mode !== "real") throw new Error("real runtime expected");
    expect(runtime.hermes).not.toHaveProperty("model");
    expect(runtime.hermes).not.toHaveProperty("provider");
  });

  it("keeps Hermes fail-closed while preserving Codex stdin invocation", async () => {
    const fixture = runtimeFixture();
    const runtime = buildProviderRuntime(
      loadGatewayConfig(realEnvironment(fixture)).providerRuntime
    );
    const baseRequest = {
      protocolVersion: "1.0" as const,
      invocationRef: "invocation:018f47a2-1f10-7a3d-8c2d-61f369284f31",
      correlationRef: "correlation:018f47a2-1f10-7a3d-8c2d-61f369284f32",
      idempotencyKey: "device:test:message:routing",
      requestedAt: "2026-07-29T08:00:00.000Z",
      targetAgentRef: "agent:test",
      conversationRef: "conversation:018f47a2-1f10-7a3d-8c2d-61f369284f33",
      content: [{ type: "text" as const, text: "route probe" }],
      timeoutMs: 2_000
    };

    for (const providerProfileRef of [
      "provider-profile:hermes-jarvis",
      "provider-profile:hermes-zzh"
    ]) {
      expect(await runtime.router.resolve(providerProfileRef).invoke({
        ...baseRequest,
        providerProfileRef
      })).toMatchObject({
        status: "failed",
        error: { code: "PROVIDER_UNAVAILABLE" }
      });
    }
    expect(existsSync(fixture.invocationLog)).toBe(false);

    const codexResult = await runtime.router
      .resolve("provider-profile:codex-cli")
      .invoke({
        ...baseRequest,
        providerProfileRef: "provider-profile:codex-cli"
      });
    expect(codexResult).toMatchObject({
      status: "succeeded",
      output: [{ type: "text", text: "Codex config probe" }]
    });
    const invocations = readFileSync(
      fixture.invocationLog,
      "utf8"
    ).trim().split("\n").map(line => JSON.parse(line) as {
      args: string[];
      prompt: string;
    });
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.prompt).toBe("route probe");
    expect(invocations[0]?.args).toContain("exec");
    expect(invocations[0]?.args).not.toContain("route probe");
    expect(invocations[0]?.args).not.toContain("-q");
  });

  it("composes deterministic Agent and Provider refs for every real runtime", () => {
    const environment = realEnvironment();
    environment.FAMILY_AI_HERMES_PROFILES = "ZZH,profile_b,profile_c";
    const runtime = buildProviderRuntime(
      loadGatewayConfig(environment).providerRuntime
    );
    expect(runtime.agents).toEqual([
      {
        agentRef: "agent:hermes-jarvis",
        displayName: "家庭管家",
        providerProfileRef: "provider-profile:hermes-jarvis",
        providerKind: "hermes"
      },
      {
        agentRef: "agent:hermes-zzh",
        displayName: "助理甲",
        providerProfileRef: "provider-profile:hermes-zzh",
        providerKind: "hermes"
      },
      {
        agentRef: "agent:hermes-nsy",
        displayName: "助理乙",
        providerProfileRef: "provider-profile:hermes-nsy",
        providerKind: "hermes"
      },
      {
        agentRef: "agent:hermes-zzg",
        displayName: "profile_c",
        providerProfileRef: "provider-profile:hermes-zzg",
        providerKind: "hermes"
      },
      {
        agentRef: "agent:codex-cli",
        displayName: "Codex",
        providerProfileRef: "provider-profile:codex-cli",
        providerKind: "codex"
      }
    ]);
    for (const agent of runtime.agents) {
      expect(() => runtime.router.resolve(agent.providerProfileRef)).not.toThrow();
    }
  });

  it("reconciles runtime catalog and existing owner Admin assignments idempotently", async () => {
    const fixture = runtimeFixture();
    const databasePath = join(fixture.root, "gateway.sqlite");
    const seed = openGatewayDatabase(databasePath, { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" });
    new FamilyDomainRepository(seed).initializeFamily({
      familyName: "Runtime Family",
      ownerName: "Runtime Owner",
      deviceName: "Runtime Device",
      deviceCredential: token
    });
    seed.close();
    const runtime = buildProviderRuntime(
      loadGatewayConfig(realEnvironment(fixture)).providerRuntime
    );

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const app = await buildGatewayApp({
      databaseOpenRequest: { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" },
        databasePath,
        deviceToken: token,
        mode: "development",
        providerRouter: runtime.router,
        configuredAgentRuntimes: runtime.agents,
        authoritativeAgentRuntimeCatalog: runtime.authoritative
      });
      await app.close();
    }

    const verified = openGatewayDatabase(databasePath, { intent: "test-create-or-existing", simulate: "migrate-create-or-existing" });
    expect(verified.prepare(
      `SELECT COUNT(*) AS count
       FROM admin_agent_assignments
       WHERE status = 'active'`
    ).get()).toEqual({ count: 2 });
    expect(verified.prepare(
      `SELECT agent_ref, provider_profile_ref
       FROM admin_agent_assignments
       WHERE status = 'active'
       ORDER BY agent_ref`
    ).all()).toEqual([
      {
        agent_ref: "agent:codex-cli",
        provider_profile_ref: "provider-profile:codex-cli"
      },
      {
        agent_ref: "agent:hermes-jarvis",
        provider_profile_ref: "provider-profile:hermes-jarvis"
      }
    ]);
    expect(verified.prepare(
      `SELECT status FROM agent_runtime_bindings
       WHERE provider_profile_ref = 'provider-profile:fake-local'
       ORDER BY agent_ref`
    ).all()).toEqual([{ status: "disabled" }, { status: "disabled" }]);
    expect(verified.prepare(
      `SELECT status, is_default FROM assistant_assignments
       WHERE provider_profile_ref = 'provider-profile:fake-local'`
    ).all()).toEqual([{ status: "ended", is_default: 0 }]);
    verified.close();
  });

  it("does not serialize Provider paths or echo them in validation errors", () => {
    const fixture = runtimeFixture();
    const config = loadGatewayConfig(realEnvironment(fixture));
    const serialized = JSON.stringify(config);
    for (const path of [
      fixture.executable,
      fixture.jarvisHome,
      fixture.personalHome,
      fixture.codexWorkingDirectory
    ]) {
      expect(serialized).not.toContain(path);
    }

    const privatePath = join(fixture.root, "private-provider-home");
    let message = "";
    try {
      loadGatewayConfig({
        ...realEnvironment(fixture),
        FAMILY_AI_HERMES_JARVIS_HOME: privatePath
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("runtime configuration");
    expect(message).not.toContain(privatePath);
  });
});

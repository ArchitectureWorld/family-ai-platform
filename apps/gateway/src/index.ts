import type { FastifyInstance } from "fastify";
import { loadGatewayExecutionMode, loadGatewayListenerConfig } from "./gatewayExecutionMode.js";
import { resolve } from "node:path";
import { requireInheritedGatewayDatabaseLock } from "./databaseLock.js";
import { createGatewayProcessLifecycle } from "./gatewayProcessLifecycle.js";

process.umask(0o077);
const launchDatabasePath = resolve(
  process.env.GATEWAY_DATABASE_PATH ?? ".runtime/data/gateway.sqlite"
);

let launchLock;
let lifecycle: ReturnType<typeof createGatewayProcessLifecycle> | undefined;
try {
  launchLock = requireInheritedGatewayDatabaseLock({
    role: "gateway",
    databasePath: launchDatabasePath
  });
} catch {
  process.stderr.write("GATEWAY_DATABASE_LOCK_INVALID\n");
  process.exit(1);
}

try {
  const executionMode = loadGatewayExecutionMode();
  let app: FastifyInstance;
  let listener: { host: string; port: number };
  if (executionMode.maintenance === "validation") {
    listener = loadGatewayListenerConfig();
    const { buildMaintenanceApp } = await import("./maintenanceApp.js");
    app = buildMaintenanceApp();
  } else {
    const [{ buildGatewayApp }, { buildProviderRuntime, loadGatewayConfig }] =
      await Promise.all([import("./app.js"), import("./config.js")]);
    const config = loadGatewayConfig();
    if (config.databasePath !== launchDatabasePath) {
      throw new Error("GATEWAY_DATABASE_LOCK_INVALID");
    }
    listener = { host: config.host, port: config.port };
    const runtime = buildProviderRuntime(config.providerRuntime);
    app = await buildGatewayApp({
      databaseOpenRequest: { intent: "gateway-existing" },
      databasePath: config.databasePath,
      attachmentRoot: config.attachmentRoot,
      attachmentQuotaBytes: config.attachmentQuotaBytes,
      deviceToken: config.deviceToken,
      mode: config.mode,
      ...(config.dshCentralModels ? { dshCentralModels: config.dshCentralModels, legacyDshBindings: config.dshCentralModels.legacyDshBindings } : {}),
      ...(config.providerCosts ? { providerCosts: config.providerCosts } : {}),
      ...(config.speakerMonitor ? { speakerMonitor: config.speakerMonitor } : {}),
      adminWebEnabled: config.adminWebEnabled,
      ...(config.productionAdminEntryPath === undefined
        ? {}
        : {
            productionAdminEntryPath: config.productionAdminEntryPath,
            productionAdminActivationPath: config.productionAdminActivationPath!,
            adminWebOrigin: config.adminWebOrigin!,
            ...(config.additionalAdminWebOrigin === undefined ? {} : { additionalAdminWebOrigin: config.additionalAdminWebOrigin })
          }),
      providerRouter: runtime.router,
      configuredAgentRuntimes: runtime.agents,
      ...(runtime.dshAgents===undefined?{}:{dshAgents:runtime.dshAgents}),
      authoritativeAgentRuntimeCatalog: runtime.authoritative,
      ...(config.canvasBaseUrl === undefined
        ? {}
        : {
            canvasBaseUrl: config.canvasBaseUrl,
            canvasAllowContainerService: config.canvasAllowContainerService
          }),
      ...(config.previewAdminEntryPath === undefined
        ? {}
        : {
            previewAdminEntryPath: config.previewAdminEntryPath,
            previewAdminOrigin: config.previewAdminOrigin!
          })
    });
  }
  lifecycle = createGatewayProcessLifecycle({ app, lock: launchLock });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "shutting down Family AI Gateway");
    await lifecycle!.close();
    process.exit(0);
  };

  const requestShutdown = (signal: string) => {
    void shutdown(signal).catch((error: unknown) => {
      setImmediate(() => { throw error; });
    });
  };
  process.once("SIGINT", () => requestShutdown("SIGINT"));
  process.once("SIGTERM", () => requestShutdown("SIGTERM"));

  await app.listen(listener);
} catch (error) {
  if (lifecycle !== undefined) await lifecycle.close();
  if (error instanceof Error && error.message === "GATEWAY_DATABASE_LOCK_INVALID") {
    process.stderr.write("GATEWAY_DATABASE_LOCK_INVALID\n");
  }
  throw error;
}

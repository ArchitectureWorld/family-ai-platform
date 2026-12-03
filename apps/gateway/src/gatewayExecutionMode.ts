export type GatewayExecutionMode =
  | { maintenance: "off"; worker: "enabled" }
  | { maintenance: "validation"; worker: "disabled" };

function invalid(): never {
  throw new Error("GATEWAY_MAINTENANCE_CONFIGURATION_INVALID");
}

export function validateGatewayExecutionMode(value: unknown, mode: string): GatewayExecutionMode {
  if (value === undefined) return { maintenance: "off", worker: "enabled" };
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  const control = value as Record<string, unknown>;
  if (Object.keys(control).sort().join(",") !== "maintenance,worker") invalid();
  if (control.maintenance === "off" && control.worker === "enabled") {
    return { maintenance: "off", worker: "enabled" };
  }
  if (mode === "production" && control.maintenance === "validation" && control.worker === "disabled") {
    return { maintenance: "validation", worker: "disabled" };
  }
  return invalid();
}

export function loadGatewayExecutionMode(env: NodeJS.ProcessEnv = process.env): GatewayExecutionMode {
  if (env.GATEWAY_MAINTENANCE === undefined && env.GATEWAY_WORKER_MODE === undefined) {
    return { maintenance: "off", worker: "enabled" };
  }
  if (env.GATEWAY_MODE !== "production" || env.GATEWAY_MAINTENANCE !== "validation" || env.GATEWAY_WORKER_MODE !== "disabled") invalid();
  return { maintenance: "validation", worker: "disabled" };
}

export function loadGatewayListenerConfig(env: NodeJS.ProcessEnv = process.env): { host: string; port: number } {
  const host = env.GATEWAY_HOST ?? "127.0.0.1";
  if (host !== "127.0.0.1" && !(env.GATEWAY_CONTAINERIZED === "true" && host === "0.0.0.0")) {
    throw new Error("Gateway must bind to loopback unless running in the approved container profile");
  }
  const port = env.GATEWAY_PORT === undefined ? 8790 : Number(env.GATEWAY_PORT);
  if (!Number.isInteger(port) || port <= 0) throw new Error("GATEWAY_PORT must be a positive integer");
  if (port > 65535) throw new Error("GATEWAY_PORT must be at most 65535");
  return { host, port };
}

import Fastify, { type FastifyReply } from "fastify";

// This module must not import business storage, configuration or Provider code.
export function buildMaintenanceApp() {
  const refuse = (reply: FastifyReply) => reply.code(503)
    .header("Cache-Control", "no-store").header("Retry-After", "30").send({
      error: { code: "GATEWAY_MAINTENANCE", message: "Gateway is in validation maintenance.", retryable: true }
    });
  const app = Fastify({ logger: false, frameworkErrors: (_error, _request, reply) => refuse(reply) });
  app.setErrorHandler((_error, _request, reply) => refuse(reply));
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const path = request.url.split("?", 1)[0];
    if (path === "/health" && (request.method === "GET" || request.method === "HEAD")) return;
    return refuse(reply);
  });
  app.get("/health", async () => ({
    ok: true,
    protocolVersion: 1,
    service: "family-ai-gateway-foundation",
    maintenance: "validation",
    worker: "disabled"
  }));
  return app;
}

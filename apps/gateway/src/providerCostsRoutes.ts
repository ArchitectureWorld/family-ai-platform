import type { FastifyInstance } from "fastify";
import { requireEntryRequest, type EntrySessionAuthenticator } from "./entrySessionAuth.js";
import { GatewayDomainError } from "./service.js";
import { readProviderCosts, type ProviderCostsConfig } from "./providerCosts.js";

export function registerProviderCostsRoutes(app: FastifyInstance, input: {
  entryAuthenticator: EntrySessionAuthenticator;
  config?: ProviderCostsConfig;
  now: () => Date;
}): void {
  app.get("/api/v1/admin/provider-costs", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const context = requireEntryRequest(request, input.entryAuthenticator, "family_admin");
    if (input.config && input.config.familyRef !== context.family.familyRef) {
      throw new GatewayDomainError("PROVIDER_COSTS_FORBIDDEN", 403, "permission", false, "当前家庭无权查看此模型账户数据。");
    }
    return readProviderCosts(input.config, input.now());
  });
}

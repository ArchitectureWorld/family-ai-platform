import type { PublicError } from "@family-ai/contracts";

export class GatewayDomainError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    readonly category: PublicError["category"],
    readonly retryable: boolean,
    message: string
  ) {
    super(message);
    this.name = "GatewayDomainError";
  }
}

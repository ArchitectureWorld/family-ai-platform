import { describe, expect, it } from "vitest";
import * as contracts from "../src/index.js";

describe("Work authorization wire contract", () => {
  it("accepts only bounded opaque references and complete payload hashes", () => {
    const valid = { protocolVersion: 1, authorizationRef: `work-authorization:${"a".repeat(64)}`, operation: "create", payloadHash: "b".repeat(64) };
    expect(contracts.workAuthorizationVerifyRequestSchema.parse(valid)).toEqual(valid);
    expect(() => contracts.workAuthorizationVerifyRequestSchema.parse({ ...valid, accountId: "forged" })).toThrow();
    expect(() => contracts.workAuthorizationVerifyRequestSchema.parse({ ...valid, authorizationRef: "work-authorization:guessable" })).toThrow();
    expect(() => contracts.workAuthorizationVerifyRequestSchema.parse({ ...valid, payloadHash: "short" })).toThrow();
  });
  it("canonicalizes nested request objects without changing array selection order", () => {
    expect(contracts.canonicalIntegrationJson({ z: 1, a: { y: 2, x: 3 }, refs: ["b", "a"] })).toBe('{"a":{"x":3,"y":2},"refs":["b","a"],"z":1}');
  });
});

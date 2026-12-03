import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { reviewCommandSchema, reviewIntentRequestSchema, processScopeAuthorizationSchema, reviewReceiptSchema, canonicalIntegrationJson } from "../src/index.js";
const uuid = "12345678-1234-4234-8234-123456789abc";
const command = { protocolVersion: 1, workflowId: uuid, sourceId: `canvas:session:${uuid}`, sourceRevision: 1,
  sourceHash: "a".repeat(64), changeId: "change", expectedPayloadHash: "b".repeat(64), commandKey: "key", decision: "approve", reason: "Checked" };
describe("Strict human review contract", () => {
  it("accepts bounded commands and rejects caller identities or incomplete purpose", () => {
    expect(reviewCommandSchema.parse(command)).toEqual(command);
    for (const extra of [{ owner: "person:1" }, { actor: "person:1" }, { payloadHash: "a".repeat(64) }]) {
      expect(reviewCommandSchema.safeParse({ ...command, ...extra }).success).toBe(false);
    }
    for (const patch of [{ sourceRevision: 0 }, { sourceRevision: Number.MAX_SAFE_INTEGER + 1 }, { sourceId: "canvas:session:forged" },
      { workflowId: "forged" }, { reason: "" }, { commandKey: "x".repeat(201) }, { changeId: "x".repeat(257) }, { expectedPayloadHash: "short" }]) {
      expect(reviewCommandSchema.safeParse({ ...command, ...patch }).success).toBe(false);
    }
    expect(reviewIntentRequestSchema.safeParse({ protocolVersion: 1, workRef: "work:1", sourceSequence: 0, command }).success).toBe(true);
    expect(reviewIntentRequestSchema.safeParse({ protocolVersion: 1, workRef: "work:1", sourceSequence: Number.MAX_SAFE_INTEGER + 1, command }).success).toBe(false);
  });
  it("exports a JSON schema that rejects agent review at the consumer boundary", () => {
    const jsonSchema = JSON.parse(readFileSync(new URL("../schemas/process-scope-v1.schema.json", import.meta.url), "utf8"));
    expect(jsonSchema).toEqual(z.toJSONSchema(processScopeAuthorizationSchema));
    const Ajv2020 = createRequire(import.meta.url)("ajv/dist/2020.js").default;
    const validate = new Ajv2020({ validateFormats: false }).compile(jsonSchema);
    const scope = { protocolVersion: 1, familyRef: "family:1", personRef: "person:1", actorContextRef: "actor-context:1", workflowId: uuid,
      aclVersion: 1, allowedSourceIds: [command.sourceId], action: "review", actorKind: "person", reviewCommandHash: "a".repeat(64) };
    expect(validate(scope)).toBe(true);
    expect(validate({ ...scope, actorKind: "agent" })).toBe(false);
    expect(validate({ ...scope, reviewCommandHash: null })).toBe(false);
    expect(validate({ ...scope, action: "write" })).toBe(false);
    expect(validate({ ...scope, action: "read", actorKind: "agent", reviewCommandHash: null })).toBe(true);
  });
  it("requires a human command binding for review and a null binding for other actions", () => {
    const scope = { protocolVersion: 1, familyRef: "family:1", personRef: "person:1", actorContextRef: "actor-context:1", workflowId: uuid,
      aclVersion: 1, allowedSourceIds: [command.sourceId], action: "review", actorKind: "person", reviewCommandHash: "a".repeat(64) };
    expect(processScopeAuthorizationSchema.safeParse(scope).success).toBe(true);
    expect(processScopeAuthorizationSchema.safeParse({ ...scope, actorKind: "agent" }).success).toBe(false);
    expect(processScopeAuthorizationSchema.safeParse({ ...scope, reviewCommandHash: null }).success).toBe(false);
    expect(processScopeAuthorizationSchema.safeParse({ ...scope, action: "read" }).success).toBe(false);
    expect(processScopeAuthorizationSchema.safeParse({ ...scope, action: "write", actorKind: "agent", reviewCommandHash: null }).success).toBe(true);
  });
});

describe("Version-bound support withdrawal command", () => {
  const supportCommand = { ...command, decision: "withdraw_support", reason: "This version no longer supports the fact" };
  it("accepts support withdrawal in the strict command and human intent envelope", () => {
    expect(reviewCommandSchema.parse(supportCommand)).toEqual(supportCommand);
    const intent = { protocolVersion: 1, workRef: "work:1", sourceSequence: 0, command: supportCommand };
    expect(reviewIntentRequestSchema.parse(intent)).toEqual(intent);
  });
  it("keeps legacy decisions and rejects unbounded or identity-bearing support commands", () => {
    for (const decision of ["approve", "reject", "withdraw"]) expect(reviewCommandSchema.parse({ ...command, decision })).toEqual({ ...command, decision });
    for (const patch of [{ decision: "withdraw_source" }, { sourceRevision: 0 }, { sourceRevision: 1.5 },
      { sourceRevision: Number.MAX_SAFE_INTEGER + 1 }, { sourceHash: "bad" }, { expectedPayloadHash: "BAD".repeat(22) },
      { sourceId: "canvas:session:forged" }, { workflowId: "forged" }, { changeId: "" }, { commandKey: "" }, { reason: "" },
      { owner: "person:1" }, { actor: "person:1" }, { familyRef: "family:1" }, { personRef: "person:1" },
      { withdrawalEffect: "support" }, { sourceIds: [command.sourceId] }]) {
      expect(reviewCommandSchema.safeParse({ ...supportCommand, ...patch }).success, JSON.stringify(patch)).toBe(false);
    }
    const intent = { protocolVersion: 1, workRef: "work:1", sourceSequence: 0, command: supportCommand };
    for (const patch of [{ personRef: "person:1" }, { actorKind: "person" }, { sourceSequence: -1 }]) expect(reviewIntentRequestSchema.safeParse({ ...intent, ...patch }).success).toBe(false);
  });
  it("includes the decision and immutable source version in the review intent command hash", () => {
    const parsed = reviewIntentRequestSchema.parse({ protocolVersion: 1, workRef: "work:1", sourceSequence: 0, command: supportCommand });
    const digest = (value: unknown) => createHash("sha256").update(canonicalIntegrationJson(value)).digest("hex");
    const supportHash = digest(parsed.command);
    for (const patch of [{ decision: "withdraw" }, { sourceRevision: 2 }, { sourceHash: "c".repeat(64) },
      { expectedPayloadHash: "c".repeat(64) }, { changeId: "other" }, { commandKey: "other" }, { reason: "Other reason" }]) {
      expect(digest({ ...parsed.command, ...patch })).not.toBe(supportHash);
    }
    const scope = { protocolVersion: 1, familyRef: "family:1", personRef: "person:1", actorContextRef: "actor:1", workflowId: uuid,
      aclVersion: 1, allowedSourceIds: [supportCommand.sourceId], action: "review", actorKind: "person", reviewCommandHash: supportHash };
    expect(processScopeAuthorizationSchema.parse(scope)).toEqual(scope);
    expect(processScopeAuthorizationSchema.safeParse({ ...scope, actorKind: "agent" }).success).toBe(false);
    expect(processScopeAuthorizationSchema.safeParse({ ...scope, action: "write" }).success).toBe(false);
  });
});


describe("Confirmed missing process support", () => {
  const assessment = {baseScanId: uuid, scanId: "22345678-1234-4234-8234-123456789abc", baseSourceRevision: 1, sourceRevision: 2,
    baseContentHash: "a".repeat(64), contentHash: "c".repeat(64), scanScope: "session_transcript", scanMode: "full_snapshot", parserVersion: "canvas-process/1",
    authorizationFingerprint: "d".repeat(64), baseExpectedCount: 2, expectedCount: 1, receivedCount: 1, coverage: "complete", completionMarker: true,
    missingMessageIds: [uuid], targetMessageIds: [uuid], proofHash: "e".repeat(64)};
  const confirmed = {...command, decision: "withdraw_support", removalConfirmation: {assessment, contentRemoved: true}};
  it("accepts an explicit person assertion bound to the exact baseline support", () => {
    expect(reviewCommandSchema.parse(confirmed)).toEqual(confirmed);
  });
  it("rejects incomplete, nonmatching, empty, duplicate or unconfirmed removal proof", () => {
    for (const patch of [{decision: "approve"}, {sourceRevision: 2}, {sourceHash: "f".repeat(64)}, {sourceId: `codebase:${uuid}`}])
      expect(reviewCommandSchema.safeParse({...confirmed, ...patch}).success).toBe(false);
    expect(reviewCommandSchema.safeParse({...confirmed, removalConfirmation: {assessment, contentRemoved: false}}).success).toBe(false);
    for (const patch of [{sourceRevision: 1}, {scanId: uuid}, {receivedCount: 0}, {receivedCount: 2}, {coverage: "partial"}, {completionMarker: false},
      {missingMessageIds: []}, {missingMessageIds: [uuid, uuid]}, {targetMessageIds: []}, {targetMessageIds: ["32345678-1234-4234-8234-123456789abc"]},
      {proofHash: "BAD"}, {owner: "forged"}])
      expect(reviewCommandSchema.safeParse({...confirmed, removalConfirmation: {assessment: {...assessment, ...patch}, contentRemoved: true}}).success, JSON.stringify(patch)).toBe(false);
  });
  it("carries expressible removal restrictions into consumer JSON schemas", () => {
    const Ajv2020 = createRequire(import.meta.url)("ajv/dist/2020.js").default;
    const validate = new Ajv2020({validateFormats: false, strict: false}).compile(z.toJSONSchema(reviewCommandSchema));
    expect(validate(confirmed)).toBe(true);
    expect(validate({...confirmed, decision: "approve"})).toBe(false);
    expect(validate({...confirmed, sourceId: `codebase:${uuid}`})).toBe(false);
    expect(validate({...confirmed, removalConfirmation: {assessment: {...assessment, missingMessageIds: [uuid, uuid]}, contentRemoved: true}})).toBe(false);
    const receipt = {protocolVersion: 1, changeId: "change", approvedObjectId: "object", payloadHash: "b".repeat(64), graphRevision: 1, status: "withdrawn", withdrawalEffect: "support", removalProofHash: "e".repeat(64)};
    const validateReceipt = new Ajv2020({validateFormats: false, strict: false}).compile(z.toJSONSchema(reviewReceiptSchema));
    expect(reviewReceiptSchema.parse(receipt)).toEqual(receipt);
    expect(validateReceipt(receipt)).toBe(true);
    for(const patch of [{withdrawalEffect: "object"}, {withdrawalEffect: undefined}, {approvedObjectId: null}]) {
      expect(reviewReceiptSchema.safeParse({...receipt, ...patch}).success).toBe(false);
      expect(validateReceipt({...receipt, ...patch})).toBe(false);
    }
  });
  it("binds all assertion and proof fields into the existing signed command digest", () => {
    const digest = (v: unknown) => createHash("sha256").update(canonicalIntegrationJson(v)).digest("hex");
    const parsed = reviewCommandSchema.parse(confirmed);
    expect(digest(parsed)).not.toBe(digest({...command, decision: "withdraw_support"}));
    expect(digest(parsed)).not.toBe(digest({...confirmed, removalConfirmation: {assessment: {...assessment, proofHash: "f".repeat(64)}, contentRemoved: true}}));
  });
});

const documentAssessment = {scanScope:'document_blocks',scanMode:'full_snapshot',parserVersion:'canvas-document/1.0.0',documentId:uuid,baseArtifactId:uuid,artifactId:'22345678-1234-4234-8234-123456789abc',baseSourceId:`canvas:artifact:${uuid}`,currentSourceId:'canvas:artifact:22345678-1234-4234-8234-123456789abc',baseSourceRevision:1,sourceRevision:1,baseDocumentRevision:1,documentRevision:2,baseContentHash:'a'.repeat(64),contentHash:'c'.repeat(64),authorizationFingerprint:'d'.repeat(64),baseExpectedCount:2,expectedCount:1,receivedCount:1,coverage:'complete',completionMarker:true,missingBlockIds:['block-a'],targetBlockIds:['block-a'],targetObjectIds:[`document:artifact:${uuid}:block:block-a`],proofHash:'e'.repeat(64)};
it('accepts complete nonempty document absence bound to the baseline artifact even when both artifact source revisions are one',()=>{const value={...command,sourceId:documentAssessment.baseSourceId,decision:'withdraw_support',removalConfirmation:{assessment:documentAssessment,contentRemoved:true}};expect(reviewCommandSchema.safeParse(value).success).toBe(true);});
it('rejects forged, incomplete, empty and nonadjacent document assessments',()=>{for(const patch of [{documentRevision:3},{artifactId:uuid},{currentSourceId:documentAssessment.baseSourceId},{baseSourceId:documentAssessment.currentSourceId},{expectedCount:0,receivedCount:0},{receivedCount:2},{missingBlockIds:[]},{targetBlockIds:['other']},{targetBlockIds:['block-a','block-a']},{targetObjectIds:['other']},{targetObjectIds:[]},{scanId:uuid},{parserVersion:'other'}])expect(reviewCommandSchema.safeParse({...command,sourceId:documentAssessment.baseSourceId,decision:'withdraw_support',removalConfirmation:{assessment:{...documentAssessment,...patch},contentRemoved:true}}).success,JSON.stringify(patch)).toBe(false);});

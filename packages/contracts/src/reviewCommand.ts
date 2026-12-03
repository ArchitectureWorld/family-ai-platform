import { z } from "zod";

export const canvasSessionSourceIdSchema = z.templateLiteral(["canvas:session:", z.uuid()]);
export const codebaseSourceIdSchema = z.templateLiteral(["codebase:", z.uuid()]);
export const canvasArtifactSourceIdSchema = z.templateLiteral(["canvas:artifact:", z.uuid()]);
export const reviewSourceIdSchema = z.union([canvasSessionSourceIdSchema, codebaseSourceIdSchema, canvasArtifactSourceIdSchema]);
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const scanRevision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const messageIds = z.array(z.uuid()).min(1).max(1000).refine(ids => new Set(ids).size === ids.length, "Message identities must be unique").meta({uniqueItems: true});
/** A verified missing assessment remains separate from the person's removal assertion. */
export const processRemovalAssessmentSchema = z.object({
  baseScanId: z.uuid(), scanId: z.uuid(), baseSourceRevision: scanRevision, sourceRevision: scanRevision,
  baseContentHash: hashSchema, contentHash: hashSchema,
  scanScope: z.literal("session_transcript"), scanMode: z.literal("full_snapshot"), parserVersion: z.literal("canvas-process/1"),
  authorizationFingerprint: hashSchema, baseExpectedCount: z.number().int().min(1).max(1000),
  expectedCount: z.number().int().min(1).max(1000), receivedCount: z.number().int().min(1).max(1000),
  coverage: z.literal("complete"), completionMarker: z.literal(true),
  missingMessageIds: messageIds, targetMessageIds: messageIds, proofHash: hashSchema
}).strict().superRefine((v, ctx) => {
  if (v.sourceRevision <= v.baseSourceRevision || v.scanId === v.baseScanId || v.expectedCount !== v.receivedCount ||
      v.missingMessageIds.length > v.baseExpectedCount || v.targetMessageIds.some(id => !v.missingMessageIds.includes(id)))
    ctx.addIssue({code: "custom", message: "Removal assessment must bind a later complete scan and a nonempty missing target"});
});
const codeObjectIds = z.array(z.string().regex(/^brain:code(?:-edge)?:[a-f0-9]{64}$/)).min(1).max(20000)
  .refine(ids => new Set(ids).size === ids.length, "Code identities must be unique").meta({uniqueItems: true});
const codeObjectCount = z.number().int().min(1).max(20000);
/** Complete code absence is a pending assessment, never a runtime or native delete observation. */
export const codeRemovalAssessmentSchema = z.object({
  scanScope: z.literal("code_repository"), scanMode: z.literal("full_snapshot"),
  parserVersion: z.literal("codebase-memory/0.9.0"), collectorVersion: z.literal("0.9.0"), runtimeObserved: z.literal(false),
  baseArtifactId: z.uuid(), artifactId: z.uuid(), baseSourceRevision: scanRevision, sourceRevision: scanRevision,
  baseContentHash: hashSchema, contentHash: hashSchema, baseManifestHash: hashSchema, manifestHash: hashSchema,
  repositoryIdentity: z.string().regex(/^[a-z][a-z0-9._:-]{1,180}$/),
  bindingFingerprint: hashSchema, authorizationFingerprint: hashSchema,
  baseExpectedCount: codeObjectCount, expectedCount: codeObjectCount, receivedCount: codeObjectCount,
  coverage: z.literal("complete"), completionMarker: z.literal(true),
  missingObjectIds: codeObjectIds, targetObjectIds: codeObjectIds, proofHash: hashSchema
}).strict().superRefine((v, ctx) => {
  if (v.sourceRevision <= v.baseSourceRevision || v.artifactId === v.baseArtifactId || v.expectedCount !== v.receivedCount ||
      v.missingObjectIds.length > v.baseExpectedCount || v.targetObjectIds.some(id => !v.missingObjectIds.includes(id)))
    ctx.addIssue({code: "custom", message: "Code removal assessment requires a later complete publication and exact missing targets"});
});
const documentBlockIds = z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/)).min(1).max(100).refine(ids=>new Set(ids).size===ids.length).meta({uniqueItems:true});
const documentObjectIds = z.array(z.string().regex(/^document:artifact:[0-9a-fA-F-]{36}:block:[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/)).min(1).max(100).refine(ids=>new Set(ids).size===ids.length).meta({uniqueItems:true});
const documentCount = z.number().int().min(1).max(100);
export const documentRemovalAssessmentSchema = z.object({
 scanScope:z.literal('document_blocks'),scanMode:z.literal('full_snapshot'),parserVersion:z.literal('canvas-document/1.0.0'),
 documentId:z.uuid(),baseSourceId:canvasArtifactSourceIdSchema,currentSourceId:canvasArtifactSourceIdSchema,baseArtifactId:z.uuid(),artifactId:z.uuid(),
 baseSourceRevision:scanRevision,sourceRevision:scanRevision,baseDocumentRevision:scanRevision,documentRevision:scanRevision,
 baseContentHash:hashSchema,contentHash:hashSchema,authorizationFingerprint:hashSchema,
 baseExpectedCount:documentCount,expectedCount:documentCount,receivedCount:documentCount,coverage:z.literal('complete'),completionMarker:z.literal(true),
 missingBlockIds:documentBlockIds,targetBlockIds:documentBlockIds,targetObjectIds:documentObjectIds,proofHash:hashSchema
}).strict().superRefine((v,ctx)=>{
 if(v.baseSourceId!==`canvas:artifact:${v.baseArtifactId}`||v.currentSourceId!==`canvas:artifact:${v.artifactId}`||v.baseArtifactId===v.artifactId||v.documentRevision!==v.baseDocumentRevision+1||v.expectedCount!==v.receivedCount||v.missingBlockIds.length>v.baseExpectedCount||v.targetBlockIds.some(id=>!v.missingBlockIds.includes(id))||v.targetObjectIds.length!==v.targetBlockIds.length||v.targetBlockIds.some(id=>!v.targetObjectIds.includes(`document:artifact:${v.baseArtifactId}:block:${id}`)))ctx.addIssue({code:'custom',message:'Document removal assessment requires adjacent complete nonempty versions and exact baseline block targets'});
});
export const removalAssessmentSchema = z.union([processRemovalAssessmentSchema, codeRemovalAssessmentSchema, documentRemovalAssessmentSchema]);
export const removalConfirmationSchema = z.object({assessment: removalAssessmentSchema, contentRemoved: z.literal(true)}).strict();
export const reviewCommandSchema = z.object({
  protocolVersion: z.literal(1), workflowId: z.uuid(), graphNamespace: z.enum(["me_brain", "me_who"]).optional(), sourceId: reviewSourceIdSchema,
  sourceRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), sourceHash: hashSchema,
  changeId: z.string().min(1).max(256), expectedPayloadHash: hashSchema,
  commandKey: z.string().min(1).max(200), decision: z.enum(["approve", "reject", "withdraw", "withdraw_support"]),
  reason: z.string().min(1).max(2000), removalConfirmation: removalConfirmationSchema.optional()
}).strict().superRefine((v, ctx) => {
  if (v.graphNamespace === "me_who" && (!v.sourceId.startsWith("canvas:session:") || v.removalConfirmation))
    ctx.addIssue({code: "custom", message: "Who review requires a session source and explicit candidate review"});
  const a = v.removalConfirmation?.assessment;
  if (a && (v.decision !== "withdraw_support" || !v.sourceId.startsWith(a.scanScope === "code_repository" ? "codebase:" : a.scanScope === "document_blocks" ? "canvas:artifact:" : "canvas:session:") ||
      (a.scanScope === "document_blocks" && v.sourceId !== a.baseSourceId) || v.sourceRevision !== a.baseSourceRevision || v.sourceHash !== a.baseContentHash))
    ctx.addIssue({code: "custom", message: "Confirmed removal only withdraws the exact baseline source support"});
}).meta({allOf: [{if: {properties: {graphNamespace: {const: "me_who"}}, required: ["graphNamespace"]}, then: {properties: {sourceId: {type: "string", pattern: "^canvas:session:"}}, not: {required: ["removalConfirmation"]}}}, {if: {required: ["removalConfirmation"]}, then: {
  properties: {decision: {const: "withdraw_support"}},
  allOf: [{if: {properties: {removalConfirmation: {properties: {assessment: {properties: {scanScope: {const: "code_repository"}}, required: ["scanScope"]}}, required: ["assessment"]}}},
    then: {properties: {sourceId: {type: "string", pattern: "^codebase:"}}},
    else: {allOf:[{if:{properties:{removalConfirmation:{properties:{assessment:{properties:{scanScope:{const:"document_blocks"}},required:["scanScope"]}}}}},then:{properties:{sourceId:{type:"string",pattern:"^canvas:artifact:"}}},else:{properties:{sourceId:{type:"string",pattern:"^canvas:session:"}}}}]}}]
}}]});
// JSON Schema cannot express equality across properties; ME repeats those checks.
// These expressible conditions must also survive the generated consumer boundary.
export const reviewIntentRequestSchema = z.object({
  protocolVersion: z.literal(1), workRef: z.string().min(1).max(256),
  sourceSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), command: reviewCommandSchema
}).strict();
const processScopeFields = {
  protocolVersion: z.literal(1), familyRef: z.string().min(1).max(256), personRef: z.string().min(1).max(256),
  actorContextRef: z.string().min(1).max(256), workflowId: z.uuid(), aclVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  allowedSourceIds: z.array(reviewSourceIdSchema).max(1000)
};
export const processScopeAuthorizationSchema = z.discriminatedUnion("action", [
  z.object({ ...processScopeFields, action: z.literal("read"), actorKind: z.enum(["person", "agent"]), reviewCommandHash: z.null() }).strict(),
  z.object({ ...processScopeFields, action: z.literal("write"), actorKind: z.enum(["person", "agent"]), reviewCommandHash: z.null() }).strict(),
  z.object({ ...processScopeFields, action: z.literal("review"), actorKind: z.literal("person"), reviewCommandHash: hashSchema }).strict()
]);
export type ReviewCommand = z.infer<typeof reviewCommandSchema>;
export type ReviewIntentRequest = z.infer<typeof reviewIntentRequestSchema>;
export type ProcessScopeAuthorization = z.infer<typeof processScopeAuthorizationSchema>;

import { z } from 'zod';
import { canvasProcessSnapshotSchema } from './processSource.js';
import { processImportReceiptSchema } from './graphSlice.js';

const validUnicode = /^(?:[^\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().min(1).max(1000);
const offset = z.number().int().min(0).max(999);
const { messages: _messages, coverage: _coverage, ...snapshotHeader } = canvasProcessSnapshotSchema.shape;
const manifestFields = {
  ...snapshotHeader, title: snapshotHeader.title.regex(validUnicode), scanId: z.uuid(), eventId: z.uuid(), scanMode: z.literal('full_snapshot'),
  scanScope: z.literal('session_transcript'), parserVersion: z.literal('canvas-process/1'),
  authorizationFingerprint: hash, expectedCount: count, pageSize: count,
};
export const canvasProcessScanManifestSchema = z.object(manifestFields).strict().superRefine((value, ctx) => {
  if (value.scanId === value.eventId || value.sourceId !== `canvas:session:${value.sessionId}` ||
      value.sourceRevision !== value.transcriptVersion ||
      (value.baseSourceRevision !== null && value.baseSourceRevision >= value.sourceRevision)) {
    ctx.addIssue({code:'custom',message:'Scan identity or immutable revision mismatch'});
  }
});
export type CanvasProcessScanManifest = z.infer<typeof canvasProcessScanManifestSchema>;
function manifestIssues(value: CanvasProcessScanManifest, ctx: z.RefinementCtx) {
  const result = canvasProcessScanManifestSchema.safeParse(Object.fromEntries(Object.keys(manifestFields).map(key => [key, value[key as keyof CanvasProcessScanManifest]])));
  if (!result.success) for (const issue of result.error.issues) ctx.addIssue({...issue, code:'custom',message:issue.message});
}

/** Failed/truncated pages retain failure evidence; receivers return an error, never a pending/completed receipt.
 * Digests are authenticated by receivers, using the canonical inputs below. Zod validates structural closure only. */
export const canvasProcessScanPageSchema = z.object({
  ...manifestFields, offset, cursor: hash.nullable(), nextCursor: hash.nullable(),
  coverage: z.enum(['partial','complete','failed']), truncated: z.boolean(), completionMarker: z.boolean(),
  messages: z.array(canvasProcessSnapshotSchema.shape.messages.element.extend({text: canvasProcessSnapshotSchema.shape.messages.element.shape.text.regex(validUnicode)})).min(1).max(1000),
}).strict().superRefine((value, ctx) => {
  manifestIssues(value,ctx);
  const end = value.offset + value.messages.length;
  const terminal = end === value.expectedCount;
  const unsuccessful = value.truncated || value.coverage === 'failed';
  if (value.offset >= value.expectedCount || value.offset % value.pageSize !== 0 ||
      value.messages.length !== Math.min(value.pageSize,value.expectedCount-value.offset) ||
      (value.offset === 0) !== (value.cursor === null) ||
      new Set(value.messages.map(m=>m.messageId)).size !== value.messages.length ||
      value.messages.some((m,i)=>i>0 && m.ordinal <= value.messages[i-1]!.ordinal)) {
    ctx.addIssue({code:'custom',message:'Invalid fixed page partition or message order'});
  }
  if (unsuccessful ? (value.completionMarker || value.nextCursor !== null || value.coverage === 'complete') :
      (value.completionMarker !== terminal || value.coverage !== (terminal?'complete':'partial') || (value.nextCursor === null) !== terminal || (value.nextCursor !== null && value.nextCursor === value.cursor))) {
    ctx.addIssue({code:'custom',message:'Invalid terminal, coverage or continuation metadata'});
  }
});
export type CanvasProcessScanPage = z.infer<typeof canvasProcessScanPageSchema>;
const receiptFields = {...manifestFields,pageOffset:offset,pagePayloadHash:hash};
const progress = z.object({receivedCount:z.number().int().min(1).max(1000),nextOffset:z.number().int().min(1).max(1000),nextCursor:hash.nullable()}).strict();
/** nextCursor=null at full staged count means pending finalization, never publication success. */
export const canvasProcessScanProgressSchema = z.object({...receiptFields,state:z.literal('pending'),progress}).strict().superRefine((value,ctx)=>{
  manifestIssues(value,ctx);
  const end = Math.min(value.pageOffset+value.pageSize,value.expectedCount);
  if(value.pageOffset>=value.expectedCount || value.pageOffset%value.pageSize!==0 || value.progress.receivedCount!==end || value.progress.nextOffset!==end || (value.progress.nextCursor===null)!==(end===value.expectedCount)) ctx.addIssue({code:'custom',message:'Progress must acknowledge exactly one fixed page'});
});
const comparison = z.discriminatedUnion('status',[
  z.object({status:z.literal('compared'),baseSourceRevision:snapshotHeader.sourceRevision,missingMessageIds:z.array(z.uuid()).max(1000)}).strict(),
  z.object({status:z.literal('not_compared'),reason:z.enum(['no_baseline','unverified_baseline','scope_changed','parser_changed','authorization_changed'])}).strict(),
]);
export const canvasProcessScanCompleteReceiptSchema = z.object({...receiptFields,state:z.literal('completed'),receivedCount:count,importReceipt:processImportReceiptSchema,comparison}).strict().superRefine((value,ctx)=>{
  manifestIssues(value,ctx);
  const imported=value.importReceipt;
  if(value.receivedCount!==value.expectedCount || value.pageOffset!==Math.floor((value.expectedCount-1)/value.pageSize)*value.pageSize || imported.eventId!==value.eventId || imported.sourceId!==value.sourceId || imported.sourceRevision!==value.sourceRevision || imported.contentHash!==value.contentHash) ctx.addIssue({code:'custom',message:'Completion must bind the full scan and import receipt'});
  if(value.comparison.status==='compared' && (value.comparison.baseSourceRevision!==value.baseSourceRevision || new Set(value.comparison.missingMessageIds).size!==value.comparison.missingMessageIds.length)) ctx.addIssue({code:'custom',message:'Comparison requires the declared baseline and unique bounded missing identities'});
});
export const canvasProcessScanReceiptSchema = z.discriminatedUnion('state',[canvasProcessScanProgressSchema,canvasProcessScanCompleteReceiptSchema]);
export type CanvasProcessScanProgress = z.infer<typeof canvasProcessScanProgressSchema>;
export type CanvasProcessScanCompleteReceipt = z.infer<typeof canvasProcessScanCompleteReceiptSchema>;
export type CanvasProcessScanReceipt = z.infer<typeof canvasProcessScanReceiptSchema>;

/** UTF-8 SHA256 of this compact JSON array is the cursor (lowercase hex).
 * Python: json.dumps(array, ensure_ascii=False, separators=(',', ':')).encode('utf-8').
 * offset is an array position, never a transcript ordinal; initial wire cursor is null.
 */
export function processScanCursorInput(manifest: CanvasProcessScanManifest, position: number): string {
  const m=canvasProcessScanManifestSchema.parse(manifest);
  z.number().int().min(0).max(m.expectedCount).parse(position);
  return JSON.stringify(['canvas-process-scan-cursor/1',m.scanId,m.eventId,m.workflowId,m.sessionId,m.sourceId,m.sourceRevision,m.baseSourceRevision,m.transcriptVersion,m.title,m.contentHash,m.scanMode,m.scanScope,m.parserVersion,m.authorizationFingerprint,m.expectedCount,m.pageSize,position]);
}
/** Page digest input: compact JSON, recursively sorted ASCII field keys, UTF-8 Unicode text.
 * Receivers SHA256 the entire validated page including its cursor metadata. No hash changes to old snapshots.
 */
type JsonValue = null | boolean | number | string | JsonValue[] | {[key:string]:JsonValue};
export function processScanPayloadCanonical(value: JsonValue): string {
  function ordered(item: JsonValue): JsonValue {
    if (Array.isArray(item)) return item.map(ordered);
    if (item !== null && typeof item === 'object') return Object.fromEntries(Object.keys(item).sort().map(key=>[key,ordered(item[key]!)]));
    if(typeof item === 'string' && !validUnicode.test(item)) throw new TypeError('Canonical scan input requires well-formed Unicode');
    return item;
  }
  return JSON.stringify(ordered(z.json().parse(value)));
}

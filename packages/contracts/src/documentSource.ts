import {z} from 'zod';
import {canvasArtifactSourceIdSchema} from './reviewCommand.js';
import {canonicalIntegrationJson} from './workAuthorization.js';
const revision=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nonnegative=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const literal=z.string().max(12000);
const documentBlockIdSchema=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/);
const common={id:documentBlockIdSchema,page:revision.nullable(),raw:literal,references:z.array(documentBlockIdSchema).max(100).refine(v=>new Set(v).size===v.length)};
export const structuredDocumentBlockSchema=z.discriminatedUnion('type',[
 z.object({...common,type:z.literal('text'),text:literal}).strict(),
 z.object({...common,type:z.literal('figure'),svg:literal,caption:literal}).strict(),
 z.object({...common,type:z.literal('table'),headers:z.array(literal).min(1).max(100),rows:z.array(z.array(literal).max(100)).max(100),units:z.array(literal.nullable()).max(100)}).strict(),
 z.object({...common,type:z.literal('formula'),expression:literal,symbols:z.array(z.object({symbol:literal,meaning:literal,unit:literal.nullable()}).strict()).max(100)}).strict(),
 z.object({...common,type:z.literal('claim'),claimNumber:z.string().min(1).max(120),text:literal,verification:z.literal('unverified')}).strict(),
 z.object({...common,type:z.literal('unknown'),reason:z.string().min(1).max(2000)}).strict(),
]);
export type StructuredDocumentBlock=z.infer<typeof structuredDocumentBlockSchema>;
function blockText(block:StructuredDocumentBlock):string {
 switch(block.type){
 case 'text':case 'claim':return block.text;
 case 'figure':return [block.caption,block.svg].filter(Boolean).join('\n');
 case 'table':return [block.headers.join('\t'),block.units.map(v=>v??'').join('\t'),...block.rows.map(r=>r.join('\t'))].join('\n');
 case 'formula':return [block.expression,...block.symbols.map(s=>[s.symbol,s.meaning,s.unit??''].join('\t'))].join('\n');
 case 'unknown':return [block.raw,block.reason].filter(Boolean).join('\n');
 }
}
export const structuredDocumentSchema=z.object({namespace:z.literal('canvas.structured-document'),schema_version:z.literal(1),documentId:z.uuid(),documentRevision:revision,previousArtifactId:z.uuid().nullable(),blocks:z.array(structuredDocumentBlockSchema).min(1).max(100)}).strict().superRefine((d,ctx)=>{
 if(new TextEncoder().encode(JSON.stringify(d)).byteLength>65536)ctx.addIssue({code:'custom',message:'Raw document exceeds 65536 bytes'});
 if(new Set(d.blocks.map(b=>b.id)).size!==d.blocks.length)ctx.addIssue({code:'custom',message:'Duplicate block IDs'});
 if((d.documentRevision===1)!==(d.previousArtifactId===null))ctx.addIssue({code:'custom',message:'Invalid predecessor'});
 for(const b of d.blocks)if(b.type==='table'&&(b.units.length!==b.headers.length||b.rows.some(r=>r.length!==b.headers.length)))ctx.addIssue({code:'custom',message:'Table dimensions mismatch'});
 if(renderStructuredDocument(d).length>12000)ctx.addIssue({code:'custom',message:'Rendered document exceeds 12000 UTF16 units'});
});
export const MAX_STRUCTURED_DOCUMENT_BYTES=65536;
export type StructuredDocument=z.infer<typeof structuredDocumentSchema>;
export function renderStructuredDocument(doc:StructuredDocument):string {return doc.blocks.map(block=>documentBlockText(doc,block.id)).join('\n\n');}
export function documentBlockText(doc:StructuredDocument,id:string):string {const block=doc.blocks.find(b=>b.id===id);if(!block)throw new Error('FORBIDDEN');return `[document ${doc.documentId}@V${doc.documentRevision} · block ${block.id}]\n${blockText(block)}`;}
export function resolveDocumentReferences(doc:StructuredDocument){return doc.blocks.flatMap(block=>block.references.map(referenceId=>({blockId:block.id,referenceId,target:doc.blocks.find(b=>b.id===referenceId)??null})));}
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const bytes=(max:number)=>z.string().refine(v=>new TextEncoder().encode(v).byteLength<=max,`Canonical proof exceeds ${max} bytes`);
const sourceText=(content:unknown):string=>{
 if(typeof content==='string')return content;
 if(content!==null && typeof content==='object'){
  const object=content as Record<string,unknown>;
  if(typeof object.text==='string')return object.text;
  if(Array.isArray(object.content))return object.content.map(sourceText).join('\n');
 }
 return '';
};
export const capturedDocumentSourceSchema=z.object({sessionId:z.uuid(),messageId:z.uuid(),runId:z.uuid(),transcriptVersion:nonnegative,content:z.unknown(),text:z.string(),hash}).strict().superRefine((v,ctx)=>{
 if(v.text!==sourceText(v.content))ctx.addIssue({code:'custom',message:'Captured source text mismatch'});
});
export type CapturedDocumentSource=z.infer<typeof capturedDocumentSourceSchema>;
const requestFields={protocolVersion:z.literal(1),workflowId:z.uuid(),proposalId:z.uuid(),artifactId:z.uuid(),artifactHash:hash};
export const documentSourceExportRequestSchema=z.object(requestFields).strict();
export type DocumentSourceExportRequest=z.infer<typeof documentSourceExportRequestSchema>;
export const documentSourceImportRequestSchema=z.object({...requestFields,commandKey:z.string().min(1).max(200)}).strict();
export type DocumentSourceImportRequest=z.infer<typeof documentSourceImportRequestSchema>;
const snapshotFields={...requestFields,sourceId:canvasArtifactSourceIdSchema,sourceRevision:revision,snapshotHash:hash,artifactRevision:revision,acceptedTrunkRevisionId:z.uuid(),document:structuredDocumentSchema,renderedText:z.string().max(12000),source:capturedDocumentSourceSchema,previousArtifactHash:hash.nullable(),verification:z.literal('unverified'),artifactCanonical:bytes(8388608),sourceCanonical:bytes(8388608),blockCanonicals:z.array(z.object({blockId:documentBlockIdSchema,canonical:bytes(131072)}).strict()).min(1).max(100)};
/** The exact native Artifact payload. Transport identity/proof fields never enter this hash. */
export function documentSourceCanonicalContent(snapshot:DocumentSourceSnapshot):object{
 return {type:'structured-document',document:snapshot.document,renderedText:snapshot.renderedText,source:snapshot.source,previousArtifactHash:snapshot.previousArtifactHash,verification:'unverified'};
}
export const documentSourceSnapshotSchema=z.object(snapshotFields).strict().superRefine((v,ctx)=>{
 const fail=(message:string)=>ctx.addIssue({code:'custom',message});
 if(v.sourceId!==`canvas:artifact:${v.artifactId}`||v.sourceRevision!==v.artifactRevision||v.snapshotHash!==v.artifactHash)fail('Artifact source identity mismatch');
 if((v.document.previousArtifactId===null)!==(v.previousArtifactHash===null)||v.document.previousArtifactId===v.artifactId)fail('Artifact predecessor mismatch');
 if(v.renderedText!==renderStructuredDocument(v.document))fail('Native rendered text mismatch');
 try{
  if(v.sourceCanonical!==canonicalIntegrationJson(v.source.content))fail('Source canonical proof mismatch');
  if(v.artifactCanonical!==canonicalIntegrationJson(documentSourceCanonicalContent(v)))fail('Artifact canonical proof mismatch');
  if(v.blockCanonicals.length!==v.document.blocks.length || v.blockCanonicals.some((p,i)=>p.blockId!==v.document.blocks[i]!.id||p.canonical!==canonicalIntegrationJson(v.document.blocks[i])))fail('Block canonical proofs must bind native order');
 }catch{fail('Invalid canonical JSON content');}
});
export type DocumentSourceSnapshot=z.infer<typeof documentSourceSnapshotSchema>;
export async function verifyDocumentSourceSnapshot(snapshot:unknown,sha256:(text:string)=>Promise<string>):Promise<DocumentSourceSnapshot>{
 const parsed=documentSourceSnapshotSchema.parse(snapshot);
 if(await sha256(parsed.artifactCanonical)!==parsed.artifactHash || await sha256(parsed.sourceCanonical)!==parsed.source.hash)throw new Error('Native document hash mismatch');
 return parsed;
}
export const documentSourceImportReceiptSchema=z.object({...requestFields,commandKey:z.string().min(1).max(200),sourceId:canvasArtifactSourceIdSchema,sourceRevision:revision,snapshotHash:hash,documentId:z.uuid(),documentRevision:revision,artifactRevision:revision,acceptedTrunkRevisionId:z.uuid(),runId:z.string().min(1).max(512),candidateCount:nonnegative,fragmentCount:revision,status:z.literal('completed'),verification:z.literal('unverified')}).strict().superRefine((v,ctx)=>{
 if(v.sourceId!==`canvas:artifact:${v.artifactId}`||v.sourceRevision!==v.artifactRevision||v.snapshotHash!==v.artifactHash)ctx.addIssue({code:'custom',message:'Artifact receipt identity mismatch'});
});
export type DocumentSourceImportReceipt=z.infer<typeof documentSourceImportReceiptSchema>;
export const documentStructureAnchorSchema=z.object({type:z.literal('document_structure'),value:z.object({workflow_id:z.uuid(),source_id:canvasArtifactSourceIdSchema,source_revision:revision,snapshot_hash:hash,proposal_id:z.uuid(),artifact_id:z.uuid(),artifact_revision:revision,artifact_hash:hash,accepted_trunk_revision_id:z.uuid(),document_id:z.uuid(),document_revision:revision,block_id:documentBlockIdSchema.nullable(),page:revision.nullable(),fragment_hash:hash,stable_object_id:z.string().min(1).max(512)}).strict()}).strict().superRefine((v,ctx)=>{
 const a=v.value;
 if(a.source_id!==`canvas:artifact:${a.artifact_id}`||a.source_revision!==a.artifact_revision||a.snapshot_hash!==a.artifact_hash||(a.block_id===null&&(a.page!==null||a.fragment_hash!==a.artifact_hash)))ctx.addIssue({code:'custom',message:'Document anchor identity mismatch'});
 if(!documentStableIdMatches(a.stable_object_id,a.artifact_id,a.block_id))ctx.addIssue({code:'custom',message:'Invalid stable document object identity'});
});
/** Validate the ASCII length-prefixed native object identity without ambiguous colon splitting. */
function documentStableIdMatches(id:string,artifactId:string,blockId:string|null):boolean{
 const base=`document:artifact:${artifactId}`;
 if(blockId===null)return id===base;
 if(id===`${base}:block:${blockId}`||id===`${base}:contains:${blockId}`)return true;
 const prefix=`${base}:reference:`;
 if(!id.startsWith(prefix))return false;
 const suffix=id.slice(prefix.length);const first=/^(0|[1-9][0-9]*):/.exec(suffix);if(!first)return false;
 const length=Number(first[1]);const declaring=suffix.slice(first[0].length,first[0].length+length);const remainder=suffix.slice(first[0].length+length);
 if(declaring!==blockId||!remainder.startsWith(':'))return false;
 const second=/^:(0|[1-9][0-9]*):/.exec(remainder);if(!second)return false;
 const target=remainder.slice(second[0].length);
 return target.length===Number(second[1]) && documentBlockIdSchema.safeParse(target).success;
}
export type DocumentStructureAnchor=z.infer<typeof documentStructureAnchorSchema>;
export const documentSourceEvidenceRequestSchema=z.object({protocolVersion:z.literal(1),anchor:documentStructureAnchorSchema}).strict();
export type DocumentSourceEvidenceRequest=z.infer<typeof documentSourceEvidenceRequestSchema>;
export const documentSourceEvidenceResponseSchema=z.object({protocolVersion:z.literal(1),anchor:documentStructureAnchorSchema,snapshot:documentSourceSnapshotSchema,selectedBlock:structuredDocumentBlockSchema.nullable(),selectedBlockText:z.string().max(12000).nullable()}).strict().superRefine((v,ctx)=>{
 const a=v.anchor.value,s=v.snapshot;const fail=()=>ctx.addIssue({code:'custom',message:'Document evidence locator/body mismatch'});
 if(a.workflow_id!==s.workflowId||a.source_id!==s.sourceId||a.source_revision!==s.sourceRevision||a.snapshot_hash!==s.snapshotHash||a.proposal_id!==s.proposalId||a.artifact_id!==s.artifactId||a.artifact_revision!==s.artifactRevision||a.artifact_hash!==s.artifactHash||a.accepted_trunk_revision_id!==s.acceptedTrunkRevisionId||a.document_id!==s.document.documentId||a.document_revision!==s.document.documentRevision)fail();
 if(a.block_id===null){if(v.selectedBlock!==null||v.selectedBlockText!==null)fail();}
 else{
  const block=s.document.blocks.find(b=>b.id===a.block_id);
  if(!block||!v.selectedBlock||canonicalIntegrationJson(v.selectedBlock)!==canonicalIntegrationJson(block)||v.selectedBlockText!==documentBlockText(s.document,a.block_id)||a.page!==block.page)fail();
 }
});
export type DocumentSourceEvidenceResponse=z.infer<typeof documentSourceEvidenceResponseSchema>;

import { z } from 'zod';
import { codeStructureAnchorSchema } from './graphSlice.js';
import { codebaseSourceIdSchema } from './reviewCommand.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().nonnegative().max(10000);
const identity = { protocolVersion: z.literal(1), workflowId: z.uuid(), sourceId: codebaseSourceIdSchema };
const commandKey = z.string().min(1).max(200);

// These locators grant no authority. Every operation requires live Family/Canvas scope.
// Only the server-configured collector produces artifacts; callers cannot submit paths or scans.
export const codePrepareRequestSchema = z.object({ ...identity, commandKey }).strict();
export const codePreparedArtifactSchema = z.object({
  ...identity, artifactId: z.uuid(), manifestHash: hash, contentHash: hash,
  collectorVersion: z.literal('0.9.0'), coverage: z.literal('complete'), runtimeObserved: z.literal(false),
  nodeCount: count.min(1), edgeCount: count, authorizationFingerprint: hash.optional()
}).strict();
export const codePublishRequestSchema = z.object({
  ...identity, artifactId: z.uuid(), sourceRevision: revision, baseSourceRevision: revision.nullable(),
  manifestHash: hash, contentHash: hash, commandKey
}).strict().superRefine((value, ctx) => {
  if (value.baseSourceRevision !== null && value.baseSourceRevision >= value.sourceRevision) {
    ctx.addIssue({ code: 'custom', message: 'Code publication must advance its base revision' });
  }
});
export const codeImportReceiptSchema = z.object({
  ...identity, artifactId: z.uuid(), sourceRevision: revision, manifestHash: hash, contentHash: hash,
  runId: z.string().min(1).max(512), candidateCount: z.number().int().nonnegative().max(20000)
}).strict();
export const codeEvidenceRequestSchema = z.object({
  ...identity, sourceRevision: revision, sourceHash: hash, manifestHash: hash,
  fragmentId: z.string().min(1).max(512), fragmentHash: hash
}).strict();
export type CodePrepareRequest = z.infer<typeof codePrepareRequestSchema>;
export type CodePreparedArtifact = z.infer<typeof codePreparedArtifactSchema>;
export type CodePublishRequest = z.infer<typeof codePublishRequestSchema>;
export type CodeImportReceipt = z.infer<typeof codeImportReceiptSchema>;
export type CodeEvidenceRequest = z.infer<typeof codeEvidenceRequestSchema>;

const structureId=z.string().min(1).max(512);
const symbolKinds=z.enum(['Module','Function','Method','Class','Interface','Variable','Route','Channel']);
const nodeFields={id:structureId,label:z.string().min(1).max(4096),path:codeStructureAnchorSchema.shape.value.shape.relative_path,qualified_name:structureId,signature:z.string().max(65536)};
const byteLocation=z.object({start_line:z.number().int().positive().max(2000000),start_column:z.number().int().nonnegative().max(2097152),end_line:z.number().int().positive().max(2000000),end_column:z.number().int().nonnegative().max(2097152)}).strict().refine(v=>v.end_line>v.start_line||v.end_line===v.start_line&&v.end_column>v.start_column,'AST byte spans must be ordered');
export const pythonReferenceValidationSchema=z.object({algorithm:z.literal('python-ast-static-reference/1'),parser:z.literal('cpython-3.12'),coverage:z.literal('bounded'),source_file:nodeFields.path,source_hash:hash,target_file:nodeFields.path,target_hash:hash,target_qualified_name:structureId,target_location:byteLocation,references:z.array(z.object({local_name:z.string().min(1).max(4096),import_module:z.string().min(1).max(4096),import_location:byteLocation,reference_location:byteLocation,expression:z.string().min(1).max(4096),scope_qualified_name:structureId}).strict()).min(1).max(10000)}).strict();
const referenceDiagnostic=z.object({file:nodeFields.path,reason:z.string().min(1).max(4096),reportedTarget:nodeFields.path.optional()}).strict();
const relationMap={PYTHON_AST_REFERENCE:'STATIC_REFERENCES',CONTAINS_FOLDER:'CODE_CONTAINS',CONTAINS_FILE:'CODE_CONTAINS',CALLS:'STATIC_CALLS',DEFINES:'CODE_CONTAINS',IMPORTS:'STATIC_DEPENDS_ON',USES:'STATIC_DEPENDS_ON',HTTP_CALLS:'SUGGESTED_CODE_RELATION',CROSS_HTTP_CALLS:'SUGGESTED_CODE_RELATION',CROSS_ASYNC_CALLS:'SUGGESTED_CODE_RELATION',CROSS_CHANNEL:'SUGGESTED_CODE_RELATION'} as const;
const structureNode=z.discriminatedUnion('type',[
 z.object({...nodeFields,type:z.literal('CodeFolder'),native_kind:z.literal('Folder'),signature:z.literal('')}).strict().refine(value=>value.qualified_name===value.path.replaceAll('/','.')&&value.label===value.path.split('/').at(-1),'Directory locators must preserve their relative path'),
 z.object({...nodeFields,type:z.literal('CodeFile'),native_kind:z.literal('File')}).strict(),
 z.object({...nodeFields,type:z.literal('CodeSymbol'),native_kind:symbolKinds}).strict()
]);
const structureEdge=z.object({id:structureId,type:z.enum(['STATIC_REFERENCES','STATIC_CALLS','CODE_CONTAINS','STATIC_DEPENDS_ON','SUGGESTED_CODE_RELATION']),
 from_id:structureId,to_id:structureId,native_kind:z.enum(['PYTHON_AST_REFERENCE','CONTAINS_FOLDER','CONTAINS_FILE','CALLS','DEFINES','IMPORTS','USES','HTTP_CALLS','CROSS_HTTP_CALLS','CROSS_ASYNC_CALLS','CROSS_CHANNEL']),
 reference_validation:pythonReferenceValidationSchema.optional(),
 accuracy:z.literal('unverified_heuristic').optional(),
 heuristic_match:z.object({match_basis:z.literal('native_http_route_match'),request_method:z.string().min(1).max(4096),url_path:z.string().min(1).max(4096),target_repository:codeStructureAnchorSchema.shape.value.shape.relative_path,target_file:codeStructureAnchorSchema.shape.value.shape.relative_path,target_function:z.string().min(1).max(4096),target_file_hash:hash,target_route_method:z.string().min(1).max(4096)}).strict().optional(),
 runtime_observed:z.literal(false),sites:z.array(z.object({line:z.string().max(4096),strategy:z.string().max(4096)}).strict()).max(10000)
}).strict().refine(value=>(value.native_kind==='PYTHON_AST_REFERENCE')===(value.reference_validation!==undefined),'AST references require independent exact-version validation').refine(value=>value.native_kind!=='PYTHON_AST_REFERENCE'||value.sites.every(site=>site.strategy==='python-ast-static-reference/1'&&value.reference_validation?.references.some(ref=>String(ref.reference_location.start_line)===site.line)),'AST sites must bind verified byte locations').refine(value=>!['CONTAINS_FOLDER','CONTAINS_FILE'].includes(value.native_kind)||value.sites.every(site=>site.line===''&&site.strategy===''),'Directories do not invent call sites').refine(value=>relationMap[value.native_kind]===value.type,'Native relationships must retain their static or suggested mapping').refine(value=>value.type!=='SUGGESTED_CODE_RELATION'||value.accuracy==='unverified_heuristic','Suggested relationships must declare unverified heuristic accuracy').refine(value=>value.heuristic_match===undefined||value.native_kind==='CROSS_HTTP_CALLS','Native HTTP route matches belong only to CROSS_HTTP_CALLS');
export const codeNormalizedStructureSchema=z.union([structureNode,structureEdge]);

// Full captured file bytes plus normalized static structure; no synthesized symbol snippet.
export const codeEvidenceResponseSchema=codeEvidenceRequestSchema.extend({
  sourceAnchor:codeStructureAnchorSchema,
  relatedFiles:z.array(z.object({role:z.enum(['heuristic_target','reference_target']),relativePath:codeStructureAnchorSchema.shape.value.shape.relative_path,fileHash:hash,text:z.string().max(2*1024*1024)}).strict()).max(1).optional(),
  referenceDiagnostics:z.array(referenceDiagnostic).max(10000).optional(),
  structure:codeNormalizedStructureSchema,stableObjectId:z.string().min(1).max(512),
  nativeKind:z.string().min(1).max(512),runtimeObserved:z.literal(false),
  file:z.object({relativePath:codeStructureAnchorSchema.shape.value.shape.relative_path,
    fileHash:hash,text:z.string().max(2*1024*1024)}).strict().nullable()
}).strict().superRefine((value,ctx)=>{
 const anchor=value.sourceAnchor.value;
 if((value.structure.type==='CodeFolder'||['CONTAINS_FOLDER','CONTAINS_FILE'].includes(value.structure.native_kind))&&(value.file!==null||anchor.file_hash!==null))ctx.addIssue({code:'custom',message:'Directory structure has manifest evidence, not captured file bytes'});
 const match='heuristic_match' in value.structure?value.structure.heuristic_match:undefined;
 const related=value.relatedFiles??[];
 const reference='reference_validation' in value.structure?value.structure.reference_validation:undefined;
 if(reference&&(value.file===null||reference.source_file!==value.file.relativePath||reference.source_hash!==value.file.fileHash||reference.references.some(ref=>ref.scope_qualified_name!==anchor.qualified_name)||related.length!==1||related[0]?.role!=='reference_target'||related[0]?.relativePath!==reference.target_file||related[0]?.fileHash!==reference.target_hash))ctx.addIssue({code:'custom',message:'AST reference evidence requires exact same-version source and target captures'});
 if(!reference&&(match?(related.length!==1||related[0]?.role!=='heuristic_target'||related[0]?.relativePath!==match.target_file||related[0]?.fileHash!==match.target_file_hash):related.length!==0))ctx.addIssue({code:'custom',message:'Heuristic target evidence must bind exact captured route match path and hash'});
 const same=anchor.workflow_id===value.workflowId&&anchor.source_id===value.sourceId&&
   anchor.source_revision===value.sourceRevision&&anchor.snapshot_hash===value.sourceHash&&
   anchor.manifest_hash===value.manifestHash&&anchor.fragment_hash===value.fragmentHash&&
   anchor.stable_object_id===value.stableObjectId&&anchor.native_kind===value.nativeKind&&
   value.structure.id===value.stableObjectId&&value.structure.native_kind===value.nativeKind;
 const file=value.file===null?anchor.file_hash===null:
   anchor.relative_path===value.file.relativePath&&anchor.file_hash===value.file.fileHash;
 const locator='path' in value.structure?value.structure.path===anchor.relative_path&&value.structure.qualified_name===anchor.qualified_name:true;
 if(!same||!file||!locator)ctx.addIssue({code:'custom',message:'Code evidence must bind exact captured source and structure'});
});
export type CodeEvidenceResponse=z.infer<typeof codeEvidenceResponseSchema>;

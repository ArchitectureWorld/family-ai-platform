import { z } from 'zod';
import { reviewSourceIdSchema, canvasSessionSourceIdSchema, codebaseSourceIdSchema, removalAssessmentSchema, removalConfirmationSchema } from './reviewCommand.js';
import {documentStructureAnchorSchema} from './documentSource.js';
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const id=z.string().min(1).max(512);
const revision=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nullableTime=z.iso.datetime({offset:true}).nullable();
const confirmed=z.enum(['canonical','human_confirmed','rule_confirmed']);
const confirmation=z.enum(['human_confirmed','rule_confirmed']);
const sensitivity=z.enum(['public','project_private','personal_private','restricted']);
const properties=z.record(z.string(),z.json());
const ordinal=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const anchorValue=z.object({conversation_id:id,message_id:z.uuid(),role:z.enum(['user','assistant','system','tool']),ordinal:ordinal.optional(),workflow_id:z.uuid(),session_id:z.uuid(),source_id:canvasSessionSourceIdSchema,source_revision:revision,transcript_version:revision,transcript_ordinal:ordinal,message_hash:hash,snapshot_hash:hash}).strict();
// eslint-disable-next-line no-control-regex -- Reject control bytes in repository-relative paths as an intentional safety check.
const relativePath=z.string().min(1).max(2048).regex(/^(?!\/)(?![A-Za-z]:)(?!.*\\)(?!\.{1,2}(?:\/|$))(?!.*\/\.{1,2}(?:\/|$))(?!.*\/\/)(?!.*\/$)(?!.*[\x00-\x1f\x7f]).+$/, 'Expected a repository relative path');
const codeAnchorValue=z.object({workflow_id:z.uuid(),source_id:codebaseSourceIdSchema,source_revision:revision,manifest_hash:hash,snapshot_hash:hash,fragment_hash:hash,relative_path:relativePath,qualified_name:id,native_kind:id,stable_object_id:id,file_hash:hash.nullable()}).strict();
export const codeStructureAnchorSchema=z.object({type:z.literal('code_structure'),value:codeAnchorValue}).strict();
const sourceAnchor=z.discriminatedUnion('type',[z.object({type:z.literal('conversation_message'),value:anchorValue}).strict(),codeStructureAnchorSchema,documentStructureAnchorSchema]);
const evidence=z.object({source_id:id,document_id:id.nullable(),version_id:id.nullable(),content_fragment_id:id,source_anchor:sourceAnchor}).strict();
export const processConversationEvidenceSchema=evidence.extend({source_anchor:z.object({type:z.literal('conversation_message'),value:anchorValue}).strict()});
const fields={id,graph:z.literal('me_brain'),type:z.string().min(1),properties,authority:confirmed,confirmation_status:confirmation,valid_from:nullableTime,valid_to:nullableTime,sensitivity,source_refs:z.array(evidence).min(1)};
const node=z.object({...fields,schema_version:z.literal('graph-node/0.1'),label:z.string(),status:z.literal('current')}).strict();
const edge=z.object({...fields,schema_version:z.literal('graph-edge/0.1'),from_id:id,to_id:id,confidence:z.number().min(0).max(1)}).strict();
const documentBlockId=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/);
const documentProperties={verification:z.literal('unverified'),document_id:z.uuid(),document_revision:revision,artifact_id:z.uuid(),artifact_hash:hash};
const versionProperties=z.object({...documentProperties,block_count:revision.max(100),previous_artifact_id:z.uuid().nullable(),previous_artifact_hash:hash.nullable()}).strict().superRefine((v,ctx)=>{
 if((v.document_revision===1)!==(v.previous_artifact_id===null)||(v.previous_artifact_id===null)!==(v.previous_artifact_hash===null)||v.previous_artifact_id===v.artifact_id)ctx.addIssue({code:'custom',message:'Invalid document version predecessor'});
});
const blockProperties=z.object({...documentProperties,block_id:documentBlockId,block_type:z.enum(['text','figure','table','formula','claim','unknown']),ordinal:ordinal.max(99),page:revision.nullable(),unresolved_references:z.array(documentBlockId).max(100).refine(v=>new Set(v).size===v.length)}).strict();
const containsProperties=z.object({...documentProperties,block_id:documentBlockId}).strict();
const referenceProperties=z.object({...documentProperties,declaring_block_id:documentBlockId,target_block_id:documentBlockId}).strict();
const documentVariants=<A extends 'human_confirmed'|'candidate',C extends 'human_confirmed'|'pending'>(authority:z.ZodLiteral<A>,confirmation_status:z.ZodLiteral<C>)=>{
 const common={...fields,authority,confirmation_status,source_refs:z.array(evidence).length(1)};
 return [
 z.object({...common,schema_version:z.literal('graph-node/0.1'),type:z.literal('DocumentVersion'),properties:versionProperties,label:z.string(),status:z.literal('current')}).strict(),
 z.object({...common,schema_version:z.literal('graph-node/0.1'),type:z.literal('DocumentBlock'),properties:blockProperties,label:z.string(),status:z.literal('current')}).strict(),
 z.object({...common,schema_version:z.literal('graph-edge/0.1'),type:z.literal('DOCUMENT_CONTAINS'),properties:containsProperties,from_id:id,to_id:id,confidence:z.literal(1)}).strict(),
 z.object({...common,schema_version:z.literal('graph-edge/0.1'),type:z.literal('AUTHORED_REFERENCE'),properties:referenceProperties,from_id:id,to_id:id,confidence:z.literal(1)}).strict()
] as const;
};
const reviewedVariants=documentVariants(z.literal('human_confirmed'),z.literal('human_confirmed'));
const pendingVariants=documentVariants(z.literal('candidate'),z.literal('pending'));
const documentTypes=new Set(['DocumentVersion','DocumentBlock','DOCUMENT_CONTAINS','AUTHORED_REFERENCE']);
function documentObjectMatches(object:z.infer<typeof node>|z.infer<typeof edge>|z.infer<typeof pendingVariants[number]>):boolean{
 const p:Record<string,unknown>=object.properties;const base=`document:artifact:${p.artifact_id}`;
 const block=object.type==='DocumentVersion'?null:object.type==='AUTHORED_REFERENCE'?p.declaring_block_id:p.block_id;
 const expected=object.type==='DocumentVersion'?base:object.type==='DocumentBlock'?`${base}:block:${block}`:object.type==='DOCUMENT_CONTAINS'?`${base}:contains:${block}`:`${base}:reference:${String(p.declaring_block_id).length}:${p.declaring_block_id}:${String(p.target_block_id).length}:${p.target_block_id}`;
 if(object.id!==expected)return false;
 if(object.schema_version==='graph-node/0.1' && object.label!==(object.type==='DocumentVersion'?`Document ${p.document_id} V${p.document_revision}`:`${p.block_type} ${block}`))return false;
 if(object.schema_version==='graph-edge/0.1' && (object.from_id!==(object.type==='DOCUMENT_CONTAINS'?base:`${base}:block:${p.declaring_block_id}`)||object.to_id!==`${base}:block:${object.type==='DOCUMENT_CONTAINS'?block:p.target_block_id}`))return false;
 return object.source_refs.length===1 && object.source_refs.every(ref=>{
  if(ref.source_anchor.type!=='document_structure'||!/^source:document:[a-f0-9]{64}$/.test(ref.source_id)||!/^fragment:document:[a-f0-9]{64}$/.test(ref.content_fragment_id))return false;
  const a=ref.source_anchor.value;
  return a.stable_object_id===object.id && a.artifact_id===p.artifact_id && a.artifact_hash===p.artifact_hash && a.document_id===p.document_id && a.document_revision===p.document_revision && a.block_id===block && ref.document_id===a.document_id && ref.version_id===a.artifact_id && (object.type!=='DocumentBlock'||a.page===p.page);
 });
}
const documentObjectRefinement=(object:Parameters<typeof documentObjectMatches>[0],ctx:z.RefinementCtx)=>{
 if(!documentObjectMatches(object))ctx.addIssue({code:'custom',message:'Document properties, IDs and provenance must bind exactly'});
};
export const documentStructureNodeSchema=z.discriminatedUnion('type',[reviewedVariants[0],reviewedVariants[1]]).superRefine(documentObjectRefinement);
export const documentStructureEdgeSchema=z.discriminatedUnion('type',[reviewedVariants[2],reviewedVariants[3]]).superRefine(documentObjectRefinement);
const pendingDocumentSchema=z.discriminatedUnion('type',pendingVariants).superRefine(documentObjectRefinement);
/** Check identities available in the graph without claiming native hash or ACL proof. */
function validateDocumentReferenceConsistency(refs:z.infer<typeof evidence>[],ctx:z.RefinementCtx):void{
 type AnchorValue=z.infer<typeof documentStructureAnchorSchema>['value'];
 type DocumentReference=z.infer<typeof evidence>;
 const artifactKeys=['workflow_id','source_id','source_revision','snapshot_hash','proposal_id','artifact_id','artifact_revision','artifact_hash','accepted_trunk_revision_id','document_id','document_revision'] as const;
 const artifacts=new Map<string,{value:AnchorValue;physicalSourceId:string}>();
 const selectedFragments=new Map<string,DocumentReference>();
 const fragmentSelections=new Map<string,string>();
 const physicalArtifacts=new Map<string,string>();
 const fail=(message:string)=>ctx.addIssue({code:'custom',message});
 for(const ref of refs){
  if(ref.source_anchor.type!=='document_structure')continue;
  const a=ref.source_anchor.value;
  const priorArtifact=artifacts.get(a.artifact_id);
  if(priorArtifact && (priorArtifact.physicalSourceId!==ref.source_id || artifactKeys.some(key=>priorArtifact.value[key]!==a[key])))
   fail('All document references must preserve one immutable artifact locator and physical source');
  else artifacts.set(a.artifact_id,{value:a,physicalSourceId:ref.source_id});
  const physicalArtifact=physicalArtifacts.get(ref.source_id);
  if(physicalArtifact!==undefined && physicalArtifact!==a.artifact_id)
   fail('Physical document sources must identify one immutable artifact');
  else physicalArtifacts.set(ref.source_id,a.artifact_id);

  // Tuple encoding keeps null/version selection and colon-containing block IDs distinct.
  const selection=JSON.stringify([a.artifact_id,a.block_id]);
  const priorSelection=selectedFragments.get(selection);
  if(priorSelection){
   const priorAnchor=priorSelection.source_anchor;
   if(priorAnchor.type==='document_structure' && (
    priorSelection.source_id!==ref.source_id || priorSelection.document_id!==ref.document_id ||
    priorSelection.version_id!==ref.version_id || priorSelection.content_fragment_id!==ref.content_fragment_id ||
    Object.keys(a).filter(key=>key!=='stable_object_id').some(key=>a[key as keyof AnchorValue]!==priorAnchor.value[key as keyof AnchorValue])
   ))fail('Each selected native block or version must reuse its exact immutable evidence identity');
  }else selectedFragments.set(selection,ref);
  const priorFragment=fragmentSelections.get(ref.content_fragment_id);
  if(priorFragment!==undefined && priorFragment!==selection)
   fail('One immutable document fragment cannot identify different blocks or versions');
  else fragmentSelections.set(ref.content_fragment_id,selection);
 }
}
export const documentStructureSchema=z.object({verification:z.literal('unverified'),compositionReview:z.literal('human_confirmed'),nodes:z.array(documentStructureNodeSchema),edges:z.array(documentStructureEdgeSchema)}).strict().superRefine((v,ctx)=>{
 const nodes=new Map(v.nodes.map(n=>[n.id,n]));
 const objects=[...v.nodes,...v.edges];
 validateDocumentReferenceConsistency(objects.flatMap(object=>object.source_refs),ctx);
 if(new Set(objects.map(o=>o.id)).size!==objects.length)ctx.addIssue({code:'custom',message:'Duplicate document graph identity'});
 for(const edge of v.edges){
  const from=nodes.get(edge.from_id),to=nodes.get(edge.to_id);
  if(!from||!to||from.type!==(edge.type==='DOCUMENT_CONTAINS'?'DocumentVersion':'DocumentBlock')||to.type!=='DocumentBlock'||[from,to].some(n=>n.properties.artifact_id!==edge.properties.artifact_id||n.properties.artifact_hash!==edge.properties.artifact_hash||n.properties.document_id!==edge.properties.document_id||n.properties.document_revision!==edge.properties.document_revision))ctx.addIssue({code:'custom',message:'Document edges require present compatible same-artifact endpoints'});
  const declaring=edge.type==='DOCUMENT_CONTAINS'?to:from;
  if(declaring){
   const selected=declaring.source_refs[0]!.source_anchor,edgeAnchor=edge.source_refs[0]!.source_anchor;
   if(selected.type==='document_structure'&&edgeAnchor.type==='document_structure'){
    if(Object.keys(selected.value).filter(key=>key!=='stable_object_id').some(key=>selected.value[key as keyof typeof selected.value]!==edgeAnchor.value[key as keyof typeof edgeAnchor.value]))ctx.addIssue({code:'custom',message:'Document edge must reuse the selected block immutable locator'});
   }
  }
  if(declaring?.type==='DocumentBlock' && edge.source_refs[0]!.source_anchor.type==='document_structure' && edge.source_refs[0]!.source_anchor.value.page!==declaring.properties.page)ctx.addIssue({code:'custom',message:'Document edge page must match selected block'});
 }
});
export type DocumentStructureNode=z.infer<typeof documentStructureNodeSchema>;
export type DocumentStructureEdge=z.infer<typeof documentStructureEdgeSchema>;
export type DocumentStructure=z.infer<typeof documentStructureSchema>;
const provenance={changeId:id,sourceId:reviewSourceIdSchema,sourceRevision:revision,sourceHash:hash};
export const processImportReceiptSchema=z.object({protocolVersion:z.literal(1),eventId:z.string().min(1).max(200),sourceId:canvasSessionSourceIdSchema,sourceRevision:revision,contentHash:hash,runId:id,candidateCount:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)}).strict();
const withdrawalEffect=z.enum(['support','object']);
const receiptFields={protocolVersion:z.literal(1),changeId:id,approvedObjectId:id.nullable(),payloadHash:hash,graphRevision:revision};
export const reviewReceiptSchema=z.discriminatedUnion('status',[
 z.object({...receiptFields,status:z.literal('approved')}).strict(),
 z.object({...receiptFields,status:z.literal('rejected')}).strict(),
 z.object({...receiptFields,status:z.literal('withdrawn'),withdrawalEffect:withdrawalEffect.optional(),removalProofHash:hash.optional()}).strict().superRefine((v,ctx)=>{if(v.removalProofHash && (v.withdrawalEffect!=='support'||!v.approvedObjectId))ctx.addIssue({code:'custom',message:'Confirmed removal receipt requires exact object support withdrawal'});}).meta({allOf:[{if:{required:['removalProofHash']},then:{properties:{withdrawalEffect:{const:'support'},approvedObjectId:{type:'string',minLength:1}},required:['withdrawalEffect','approvedObjectId']}}]})
]);
const historyFields={...provenance,graphRevision:revision.nullable()};
const historyActionFields={approvedObjectId:id.optional(),expectedPayloadHash:hash.optional()};
function removalHistoryJsonRules(field:'removalAssessment'|'removalConfirmation') {
 const assessment=field==='removalAssessment'?{properties:{scanScope:{const:'code_repository'}},required:['scanScope']}:{properties:{assessment:{properties:{scanScope:{const:'code_repository'}},required:['scanScope']}},required:['assessment']};
 return {allOf:[{if:{required:[field]},then:{required:['approvedObjectId','expectedPayloadHash'],
  ...(field==='removalConfirmation'?{properties:{withdrawalEffect:{const:'support'}},required:['approvedObjectId','expectedPayloadHash','withdrawalEffect']}:{}),
  allOf:[{if:{properties:{[field]:assessment}},then:{properties:{sourceId:{type:'string',pattern:'^codebase:'},approvedObjectId:{type:'string',pattern:'^brain:code(?:-edge)?:[a-f0-9]{64}$'}}},else:{allOf:[{if:{properties:{[field]:field==='removalAssessment'?{properties:{scanScope:{const:'document_blocks'}},required:['scanScope']}:{properties:{assessment:{properties:{scanScope:{const:'document_blocks'}},required:['scanScope']}},required:['assessment']}}},then:{properties:{sourceId:{type:'string',pattern:'^canvas:artifact:'},approvedObjectId:{type:'string',pattern:'^document:artifact:.*:block:'}}},else:{properties:{sourceId:{type:'string',pattern:'^canvas:session:'}}}}]}}]
 }}]};
}
const reviewHistory=z.discriminatedUnion('status',[
 z.object({...historyFields,status:z.literal('approved'),...historyActionFields,removalAssessment:removalAssessmentSchema.optional()}).strict().meta(removalHistoryJsonRules('removalAssessment')),
 z.object({...historyFields,status:z.literal('rejected')}).strict(),
 z.object({...historyFields,status:z.literal('withdrawn'),...historyActionFields,withdrawalEffect:withdrawalEffect.optional(),removalConfirmation:removalConfirmationSchema.optional()}).strict().meta(removalHistoryJsonRules('removalConfirmation'))
]);
const brainCandidatePayload=properties.refine(value=>value.graph==='me_brain','Brain candidates require the Brain domain').meta({required:['graph'],properties:{graph:{const:'me_brain'}}});
const derivedSummarySchema=z.object({generationId:hash,graphRevision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),verification:z.literal('unverified'),method:z.literal('deterministic_graph_metadata_v1'),text:z.string().max(400),entries:z.array(z.object({objectId:id,objectKind:z.enum(['node','edge']),text:z.string(),sourceRefs:z.array(evidence).min(1)}).strict())}).strict();
export const scopedGraphSliceSchema=z.object({protocolVersion:z.literal(1),workflowId:z.uuid(),graphRevision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),sourceWatermarks:z.array(z.object({sourceId:reviewSourceIdSchema,sourceRevision:revision,contentHash:hash}).strict()),graphSlice:z.object({schema_version:z.literal('graph-slice/0.1'),slice_id:id,graph:z.literal('me_brain'),as_of_time:z.iso.datetime({offset:true}),root_ids:z.array(id),summary:z.string(),nodes:z.array(node),edges:z.array(edge.refine(value=>value.type!=='SUGGESTED_CODE_RELATION','Suggested code relationships must remain separate from facts')),evidence_handles:z.array(evidence),excluded:z.object({superseded:z.array(id),unauthorized:z.array(z.never()).max(0)}).strict(),truncated:z.boolean()}).strict(),candidates:z.array(z.object({...provenance,expectedPayloadHash:hash,reviewStatus:z.literal('pending'),payload:brainCandidatePayload}).strict()),reviewHistory:z.array(reviewHistory),derivedSummary:derivedSummarySchema.optional(),documentStructure:documentStructureSchema.optional(),reviewedCodeSuggestions:z.array(edge.refine(value=>value.type==='SUGGESTED_CODE_RELATION','Reviewed code suggestions require the suggested relationship type')).optional()}).strict().superRefine((value,ctx)=>{
 const suggestions=value.reviewedCodeSuggestions??[];
 const documentObjects=[...(value.documentStructure?.nodes??[]),...(value.documentStructure?.edges??[])];
 const fail=(message:string)=>ctx.addIssue({code:'custom',message});
 if([...value.graphSlice.nodes,...value.graphSlice.edges,...suggestions].some(o=>documentTypes.has(o.type)||o.source_refs.some(r=>r.source_anchor.type==='document_structure'))||value.graphSlice.evidence_handles.some(r=>r.source_anchor.type==='document_structure'))fail('Document structure must remain in its separate projection');
 const allObjects=[...value.graphSlice.nodes,...value.graphSlice.edges,...suggestions,...documentObjects];
 if(value.derivedSummary){
  const derived=value.derivedSummary;
  const indexObjects=[...value.graphSlice.nodes,...value.graphSlice.edges,...documentObjects].filter(o=>o.source_refs.length>0);
  const expected=new Map(indexObjects.map(o=>[o.id,o]));
  if(derived.graphRevision!==value.graphRevision||derived.entries.length!==expected.size||new Set(derived.entries.map(e=>e.objectId)).size!==derived.entries.length)fail('Derived synopsis requires the exact current graph revision and object set');
  if(derived.text!==`来源记录摘要（未验证）：${derived.entries.length} 项当前有支持记录；不代表客观成果或已执行结果。`)fail('Derived synopsis must remain deterministic metadata, never inferred outcomes');
  for(const entry of derived.entries){
   const object=expected.get(entry.objectId);
   if(!object){fail('Derived index cannot invent a graph object');continue;}
   const kind=object.schema_version==='graph-node/0.1'?'node':'edge';
   const label=object.schema_version==='graph-node/0.1'?object.label:`${object.from_id} ${object.type} ${object.to_id}`;
   const refs=new Set(object.source_refs.map(ref=>JSON.stringify(ref)));
   if(entry.objectKind!==kind||entry.text!==`${label} · ${object.type}`||entry.sourceRefs.length!==refs.size||new Set(entry.sourceRefs.map(ref=>JSON.stringify(ref))).size!==refs.size||entry.sourceRefs.some(ref=>!refs.has(JSON.stringify(ref))))fail('Derived entry must reuse exact object metadata and version-bound evidence');
  }
 }

 if(new Set(allObjects.map(o=>o.id)).size!==allObjects.length)fail('Graph identities must be disjoint across projections');
 if([...value.graphSlice.nodes,...value.graphSlice.edges,...suggestions,...documentObjects].some(o=>o.valid_to!==null && Date.parse(o.valid_to)<=Date.parse(value.graphSlice.as_of_time))) ctx.addIssue({code:'custom',message:'Expired facts must not appear in the current graph'});
 const watermarks=new Map(value.sourceWatermarks.map(item=>[item.sourceId,item]));
 const refs=[...value.graphSlice.evidence_handles,...value.graphSlice.nodes.flatMap(n=>n.source_refs),...value.graphSlice.edges.flatMap(e=>e.source_refs),...suggestions.flatMap(e=>e.source_refs),...documentObjects.flatMap(o=>o.source_refs)];
 if(refs.some(ref=>{const anchor=ref.source_anchor;const a=anchor.value;const watermark=watermarks.get(a.source_id);if(!watermark || a.workflow_id!==value.workflowId || a.source_revision>watermark.sourceRevision || (a.source_revision===watermark.sourceRevision && a.snapshot_hash!==watermark.contentHash)) return true;if(anchor.type==='conversation_message'){const c=anchor.value;return c.source_id!==`canvas:session:${c.session_id}` || c.source_revision!==c.transcript_version || (c.ordinal!==undefined && c.ordinal!==c.transcript_ordinal);}if(anchor.type==='code_structure')return ref.version_id!==anchor.value.manifest_hash;
return a.source_revision!==watermark.sourceRevision || a.snapshot_hash!==watermark.contentHash || ref.document_id!==anchor.value.document_id || ref.version_id!==anchor.value.artifact_id;})) ctx.addIssue({code:'custom',message:'Every fact must bind exact visible Canvas source provenance'});
 const codeNodeTypes=new Set(['CodeFolder','CodeFile','CodeSymbol']);
 const codeSymbolKinds=new Set(['Module','Function','Method','Class','Interface','Variable','Route','Channel']);
 const nodeTypes=new Map(value.graphSlice.nodes.map(node=>[node.id,node.type]));
 const codeRelationTypes:Record<string,string>={PYTHON_AST_REFERENCE:'STATIC_REFERENCES',CONTAINS_FOLDER:'CODE_CONTAINS',CONTAINS_FILE:'CODE_CONTAINS',CALLS:'STATIC_CALLS',DEFINES:'CODE_CONTAINS',IMPORTS:'STATIC_DEPENDS_ON',USES:'STATIC_DEPENDS_ON',HTTP_CALLS:'SUGGESTED_CODE_RELATION',CROSS_HTTP_CALLS:'SUGGESTED_CODE_RELATION',CROSS_ASYNC_CALLS:'SUGGESTED_CODE_RELATION',CROSS_CHANNEL:'SUGGESTED_CODE_RELATION'};
 const codeEdgeTypes=new Set(Object.values(codeRelationTypes));
 for(const object of [...value.graphSlice.nodes,...value.graphSlice.edges,...suggestions]){
  const isEdge=object.schema_version==='graph-edge/0.1';
  const isCode=(isEdge?codeEdgeTypes:codeNodeTypes).has(object.type);
  if(!isEdge && isCode && (typeof object.properties.native_kind!=='string' || (object.type==='CodeFolder'?object.properties.native_kind!=='Folder':object.type==='CodeFile'?object.properties.native_kind!=='File':!codeSymbolKinds.has(object.properties.native_kind)) || object.source_refs.some(ref=>ref.source_anchor.type==='code_structure' && ref.source_anchor.value.native_kind!==object.properties.native_kind)))ctx.addIssue({code:'custom',message:'Code nodes must preserve native object kinds'});
  if(object.schema_version==='graph-edge/0.1' && isCode && object.type!=='SUGGESTED_CODE_RELATION' && (!codeNodeTypes.has(nodeTypes.get(object.from_id) ?? '') || !codeNodeTypes.has(nodeTypes.get(object.to_id) ?? '') || (object.type==='STATIC_CALLS' && (nodeTypes.get(object.from_id)!=='CodeSymbol' || nodeTypes.get(object.to_id)!=='CodeSymbol'))))ctx.addIssue({code:'custom',message:'Code relationships require compatible code endpoints'});
  if(object.schema_version==='graph-node/0.1' && object.type==='CodeFolder'){
   const path=object.properties.path;
   if(typeof path!=='string'||!relativePath.safeParse(path).success||object.properties.qualified_name!==path.replaceAll('/','.')||object.label!==path.split('/').at(-1)||object.properties.signature!==''||object.source_refs.some(ref=>ref.source_anchor.type!=='code_structure'||ref.source_anchor.value.relative_path!==path||ref.source_anchor.value.qualified_name!==object.properties.qualified_name||ref.source_anchor.value.file_hash!==null))ctx.addIssue({code:'custom',message:'Directory nodes require exact manifest-bound paths without file bytes'});
  }
  if(object.schema_version==='graph-edge/0.1' && isCode){
   const parent=value.graphSlice.nodes.find(node=>node.id===object.from_id),child=value.graphSlice.nodes.find(node=>node.id===object.to_id),kind=object.properties.native_kind;
   if(kind==='PYTHON_AST_REFERENCE'){
    const marker=object.properties.reference_verifier;
    const same=(left:typeof object.source_refs[number],right:typeof object.source_refs[number])=>left.source_anchor.type==='code_structure'&&right.source_anchor.type==='code_structure'&&left.source_id===right.source_id&&left.version_id===right.version_id&&(['workflow_id','source_id','source_revision','snapshot_hash','manifest_hash'] as const).every(k=>left.source_anchor.type==='code_structure'&&right.source_anchor.type==='code_structure'&&left.source_anchor.value[k]===right.source_anchor.value[k]);
    const valid=parent?.type==='CodeSymbol'&&child?.type==='CodeSymbol'&&['Module','Function'].includes(String(parent.properties.native_kind))&&child.properties.native_kind==='Function'&&marker!==null&&typeof marker==='object'&&!Array.isArray(marker)&&Object.keys(marker).length===3&&marker.algorithm==='python-ast-static-reference/1'&&marker.parser==='cpython-3.12'&&marker.coverage==='bounded'&&object.source_refs.every(ref=>ref.source_anchor.type==='code_structure'&&ref.source_anchor.value.file_hash!==null&&parent.source_refs.some(p=>same(p,ref)&&p.source_anchor.type==='code_structure'&&ref.source_anchor.type==='code_structure'&&p.source_anchor.value.relative_path===ref.source_anchor.value.relative_path&&p.source_anchor.value.file_hash===ref.source_anchor.value.file_hash)&&child.source_refs.some(c=>same(c,ref)&&c.source_anchor.type==='code_structure'&&c.source_anchor.value.file_hash!==null));
    if(!valid)ctx.addIssue({code:'custom',message:'AST references require bounded verifier and exact same-version endpoint supports'});
   }
   if(kind==='CONTAINS_FOLDER'||kind==='CONTAINS_FILE'||parent?.type==='CodeFolder'||child?.type==='CodeFolder'){
    const expected=kind==='CONTAINS_FOLDER'?'CodeFolder':kind==='CONTAINS_FILE'?'CodeFile':undefined;
    const sameVersion=(left:typeof object.source_refs[number],right:typeof object.source_refs[number])=>{
     const a=left.source_anchor,b=right.source_anchor;if(a.type!=='code_structure'||b.type!=='code_structure')return false;
     const av=a.value,bv=b.value;return left.source_id===right.source_id&&left.version_id===right.version_id&&(['workflow_id','source_id','source_revision','snapshot_hash','manifest_hash'] as const).every(key=>av[key]===bv[key]);
    };
    const valid=expected!==undefined&&parent?.type==='CodeFolder'&&child!==undefined&&child.type===expected&&object.source_refs.every(ref=>{
     if(ref.source_anchor.type!=='code_structure'||ref.source_anchor.value.file_hash!==null)return false;
     const path=ref.source_anchor.value.relative_path;
     if(path!==parent.properties.path||!parent.source_refs.some(p=>sameVersion(p,ref)))return false;
     return child.source_refs.some(c=>{
      if(!sameVersion(c,ref)||c.source_anchor.type!=='code_structure')return false;
      const childPath=c.source_anchor.value.relative_path;
      return relativePath.safeParse(childPath).success&&childPath.slice(0,childPath.lastIndexOf('/'))===path&&(expected==='CodeFolder'?c.source_anchor.value.file_hash===null:c.source_anchor.value.file_hash!==null);
     });
    });
    if(!valid)ctx.addIssue({code:'custom',message:'Directory relationships must bind immediate real containment using exact same-version endpoint evidence'});
   }
  }
  if(object.source_refs.some(ref=>(ref.source_anchor.type==='code_structure')!==isCode))ctx.addIssue({code:'custom',message:'Code structure must only support code facts'});
  if(object.source_refs.some(ref=>ref.source_anchor.type==='code_structure' && ref.source_anchor.value.stable_object_id!==object.id))ctx.addIssue({code:'custom',message:'Code evidence must bind its exact graph object'});
  if(isEdge && isCode && (typeof object.properties.native_kind!=='string' || codeRelationTypes[object.properties.native_kind]!==object.type || object.source_refs.some(ref=>ref.source_anchor.type==='code_structure' && ref.source_anchor.value.native_kind!==object.properties.native_kind)))ctx.addIssue({code:'custom',message:'Code relationships must preserve their native static or suggested mapping'});
  if(isEdge && object.type==='SUGGESTED_CODE_RELATION' && object.properties.accuracy!=='unverified_heuristic')ctx.addIssue({code:'custom',message:'Suggested relationships must declare unverified heuristic accuracy'});
  if(isEdge && isCode && object.properties.runtime_observed!==false)ctx.addIssue({code:'custom',message:'Code relationships must declare static observation'});
 }
 const pendingDocumentRefs:z.infer<typeof evidence>[]=[];
 for(const candidate of value.candidates){
  if(candidate.sourceId.startsWith('canvas:artifact:')){
   const watermark=watermarks.get(candidate.sourceId);
   const parsed=pendingDocumentSchema.safeParse(candidate.payload);
   if(!watermark||candidate.sourceRevision!==watermark.sourceRevision||candidate.sourceHash!==watermark.contentHash||!parsed.success)fail('Pending document candidate requires exact artifact provenance and strict native composition');
   else for(const ref of parsed.data.source_refs){
    pendingDocumentRefs.push(ref);
    if(ref.source_anchor.type!=='document_structure')fail('Pending document candidate requires native anchor');
    else{const a=ref.source_anchor.value;if(a.source_id!==candidate.sourceId||a.source_revision!==candidate.sourceRevision||a.snapshot_hash!==candidate.sourceHash||a.workflow_id!==value.workflowId)fail('Pending document candidate anchor must bind its source watermark');}
   }
  }else if(documentTypes.has(String(candidate.payload.type)) || (Array.isArray(candidate.payload.source_refs)&&candidate.payload.source_refs.some(ref=>ref!==null&&typeof ref==='object'&&!Array.isArray(ref)&&ref.source_anchor!==null&&typeof ref.source_anchor==='object'&&!Array.isArray(ref.source_anchor)&&ref.source_anchor.type==='document_structure')))fail('Document candidates require artifact sources');
 }
 validateDocumentReferenceConsistency([...documentObjects.flatMap(object=>object.source_refs),...pendingDocumentRefs],ctx);
 for(const history of value.reviewHistory)if(history.sourceId.startsWith('canvas:artifact:')){
  const w=watermarks.get(history.sourceId);if(!w||history.sourceRevision!==w.sourceRevision||history.sourceHash!==w.contentHash)fail('Document history requires exact artifact watermark');
 }
 for(const history of value.reviewHistory){
  if(history.status==='rejected')continue;
  const assessment=history.status==='approved'?history.removalAssessment:history.status==='withdrawn'?history.removalConfirmation?.assessment:undefined;
  if(!assessment)continue;
  if(!history.sourceId.startsWith(assessment.scanScope==='code_repository'?'codebase:':assessment.scanScope==='document_blocks'?'canvas:artifact:':'canvas:session:') || history.sourceRevision!==assessment.baseSourceRevision || history.sourceHash!==assessment.baseContentHash || !history.approvedObjectId || !history.expectedPayloadHash)fail('Removal assessment must bind the exact approved baseline support');
  if(assessment.scanScope==='document_blocks' && (history.sourceId!==assessment.baseSourceId || !history.approvedObjectId || !assessment.targetObjectIds.includes(history.approvedObjectId)))fail('Document removal assessment requires its exact approved baseline block');
  if(assessment.scanScope==='code_repository' && (!history.approvedObjectId || !assessment.targetObjectIds.includes(history.approvedObjectId)))fail('Code removal assessment requires its exact approved target');
  if(history.status==='approved'){
   const w=watermarks.get(assessment.scanScope==='document_blocks'?assessment.currentSourceId:history.sourceId);
   if(!w || w.sourceRevision!==assessment.sourceRevision || w.contentHash!==assessment.contentHash)fail('Pending removal assessment requires the current complete watermark');
  }else if(history.status==='withdrawn' && history.withdrawalEffect!=='support')fail('Confirmed removal must preserve the canonical object history');
 }
 const sources=new Set(value.sourceWatermarks.map(s=>s.sourceId));
 const nodes=new Set(value.graphSlice.nodes.map(n=>n.id));
 if(sources.size!==value.sourceWatermarks.length || nodes.size!==value.graphSlice.nodes.length || value.graphSlice.root_ids.some(id=>!nodes.has(id)) || value.graphSlice.edges.some(e=>!nodes.has(e.from_id)||!nodes.has(e.to_id)) || [...value.candidates,...value.reviewHistory].some(c=>!sources.has(c.sourceId))) ctx.addIssue({code:'custom',message:'Graph references must belong to visible source and node sets'});
});
export type ScopedGraphSlice=z.infer<typeof scopedGraphSliceSchema>;

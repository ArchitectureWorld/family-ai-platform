import {expect,it} from 'vitest';
import {readFileSync} from 'node:fs';
import {scopedGraphSliceSchema,processImportReceiptSchema,reviewReceiptSchema} from '../src/graphSlice.js';
const fixture={protocolVersion:1,workflowId:'00000000-0000-4000-8000-000000000001',graphRevision:0,sourceWatermarks:[],graphSlice:{schema_version:'graph-slice/0.1',slice_id:'slice:fixture',graph:'me_brain',as_of_time:'2026-10-02T00:00:00Z',root_ids:[],summary:'',nodes:[],edges:[],evidence_handles:[],excluded:{superseded:[],unauthorized:[]},truncated:false},candidates:[],reviewHistory:[]};
it('keeps native ME facts and pending suggestions in separate strict fields',()=>{expect(scopedGraphSliceSchema.parse(fixture)).toEqual(fixture);expect(scopedGraphSliceSchema.safeParse({...fixture,ownerRef:'forged'}).success).toBe(false);expect(scopedGraphSliceSchema.safeParse({...fixture,graphSlice:{...fixture.graphSlice,excluded:{superseded:[],unauthorized:['private:id']}}}).success).toBe(false);});
it('rejects hidden source candidates and mismatched import receipts',()=>{expect(scopedGraphSliceSchema.safeParse({...fixture,candidates:[{changeId:'private',sourceId:'canvas:session:00000000-0000-4000-8000-000000000002',sourceRevision:1,sourceHash:'a'.repeat(64),expectedPayloadHash:'b'.repeat(64),reviewStatus:'pending',payload:{}}]}).success).toBe(false);expect(processImportReceiptSchema.safeParse({protocolVersion:1,eventId:'evt',sourceId:'physical-me-source',sourceRevision:1,contentHash:'a'.repeat(64),runId:'run',candidateCount:1}).success).toBe(false);});
it('requires exact authorized Canvas provenance on every current fact',()=>{
 const sourceId='canvas:session:00000000-0000-4000-8000-000000000002';
 const node={schema_version:'graph-node/0.1',id:'fact',graph:'me_brain',type:'Decision',label:'Private fact',properties:{},authority:'human_confirmed',confirmation_status:'human_confirmed',status:'current',valid_from:null,valid_to:null,sensitivity:'project_private',source_refs:[]};
 const base={...fixture,sourceWatermarks:[{sourceId,sourceRevision:2,contentHash:'a'.repeat(64)}],graphSlice:{...fixture.graphSlice,nodes:[node]}};
 expect(scopedGraphSliceSchema.safeParse(base).success).toBe(false);
 const value={conversation_id:sourceId,message_id:'00000000-0000-4000-8000-000000000003',ordinal:1,role:'user',workflow_id:fixture.workflowId,session_id:sourceId.slice(15),source_id:sourceId,source_revision:2,transcript_version:2,transcript_ordinal:1,message_hash:'b'.repeat(64),snapshot_hash:'a'.repeat(64)};
 const ref={source_id:'physical:source',document_id:null,version_id:null,content_fragment_id:'fragment:1',source_anchor:{type:'conversation_message',value}};
 const slice=(evidence:unknown)=>({...base,graphSlice:{...base.graphSlice,nodes:[{...node,source_refs:[evidence]}]}});
 expect(scopedGraphSliceSchema.safeParse(slice(ref)).success).toBe(true);
 for(const overrides of [{source_id:'canvas:session:00000000-0000-4000-8000-000000000004'},{source_revision:3},{snapshot_hash:'c'.repeat(64)},{workflow_id:'00000000-0000-4000-8000-000000000005'}]) expect(scopedGraphSliceSchema.safeParse(slice({...ref,source_anchor:{...ref.source_anchor,value:{...value,...overrides}}})).success).toBe(false);
 expect(scopedGraphSliceSchema.safeParse(slice({...ref,source_anchor:{type:'conversation_message',value:{}}})).success).toBe(false);
});

const sourceId='canvas:session:00000000-0000-4000-8000-000000000002';
const receipt={protocolVersion:1,changeId:'change:1',status:'withdrawn',approvedObjectId:'fact:1',payloadHash:'b'.repeat(64),graphRevision:2};
const history={changeId:'change:1',sourceId,sourceRevision:1,sourceHash:'a'.repeat(64),status:'withdrawn',graphRevision:2};
const historySlice=(row:unknown)=>({...fixture,sourceWatermarks:[{sourceId,sourceRevision:1,contentHash:'a'.repeat(64)}],reviewHistory:[row]});
it('accepts each withdrawal receipt effect without changing legacy receipts',()=>{
 for(const withdrawalEffect of ['support','object']) expect(reviewReceiptSchema.parse({...receipt,withdrawalEffect})).toEqual({...receipt,withdrawalEffect});
 for(const status of ['approved','rejected','withdrawn']) expect(reviewReceiptSchema.parse({...receipt,status,approvedObjectId:status==='rejected'?null:receipt.approvedObjectId})).toEqual({...receipt,status,approvedObjectId:status==='rejected'?null:receipt.approvedObjectId});
});
it('rejects malformed or status-incompatible receipt effects and caller identities',()=>{
 for(const patch of [{withdrawalEffect:'source'},{withdrawalEffect:null},{withdrawalEffect:'support',status:'approved'},
  {withdrawalEffect:'object',status:'rejected'},{owner:'person:1'},{actor:'person:1'},{payloadHash:'bad'},
  {approvedObjectId:''},{graphRevision:0},{graphRevision:Number.MAX_SAFE_INTEGER+1}]) expect(reviewReceiptSchema.safeParse({...receipt,...patch}).success,JSON.stringify(patch)).toBe(false);
});
it('accepts legacy history and optional immutable support action metadata',()=>{
 for(const status of ['approved','rejected','withdrawn']) expect(scopedGraphSliceSchema.parse(historySlice({...history,status,graphRevision:null}))).toEqual(historySlice({...history,status,graphRevision:null}));
 for(const status of ['approved','withdrawn']) {
  const row={...history,status,approvedObjectId:'fact:1',expectedPayloadHash:'b'.repeat(64)};
  expect(scopedGraphSliceSchema.parse(historySlice(row))).toEqual(historySlice(row));
 }
 for(const withdrawalEffect of ['support','object']) {
  const row={...history,approvedObjectId:'fact:1',expectedPayloadHash:'b'.repeat(64),withdrawalEffect};
  expect(scopedGraphSliceSchema.parse(historySlice(row))).toEqual(historySlice(row));
 }
});
it('rejects malformed or status-incompatible history action metadata',()=>{
 const row={...history,approvedObjectId:'fact:1',expectedPayloadHash:'b'.repeat(64),withdrawalEffect:'support'};
 for(const patch of [{approvedObjectId:null},{approvedObjectId:''},{approvedObjectId:'x'.repeat(513)},
  {expectedPayloadHash:null},{expectedPayloadHash:'bad'},{withdrawalEffect:'source'},{withdrawalEffect:null},
  {status:'approved'},{status:'rejected'},{status:'pending'},{sourceRevision:0},{sourceRevision:Number.MAX_SAFE_INTEGER+1},
  {sourceId:'canvas:session:00000000-0000-4000-8000-000000000003'},{owner:'person:1'},{actor:'person:1'}]) {
  expect(scopedGraphSliceSchema.safeParse(historySlice({...row,...patch})).success,JSON.stringify(patch)).toBe(false);
 }
 for(const patch of [{approvedObjectId:'fact:1'},{expectedPayloadHash:'b'.repeat(64)}]) expect(scopedGraphSliceSchema.safeParse(historySlice({...history,status:'rejected',...patch})).success).toBe(false);
});


it('separates confirmed code suggestions while binding every suggestion to exact visible code provenance',()=>{
 const sourceId='codebase:00000000-0000-4000-8000-000000000002';const hash='a'.repeat(64);
 const value={workflow_id:fixture.workflowId,source_id:sourceId,source_revision:1,manifest_hash:hash,snapshot_hash:hash,fragment_hash:hash,relative_path:'src/http.py',qualified_name:'http.request',native_kind:'HTTP_CALLS',stable_object_id:'suggestion:1',file_hash:hash};
 const ref={source_id:'physical:code',document_id:null,version_id:hash,content_fragment_id:'fragment:1',source_anchor:{type:'code_structure',value}};
 const edge={schema_version:'graph-edge/0.1',id:'suggestion:1',graph:'me_brain',type:'SUGGESTED_CODE_RELATION',from_id:'caller',to_id:'local:route',properties:{native_kind:'HTTP_CALLS',runtime_observed:false,accuracy:'unverified_heuristic'},authority:'human_confirmed',confirmation_status:'human_confirmed',valid_from:null,valid_to:null,sensitivity:'project_private',source_refs:[ref],confidence:0.5};
 const slice={...fixture,sourceWatermarks:[{sourceId,sourceRevision:1,contentHash:hash}],reviewedCodeSuggestions:[edge]};
 expect(scopedGraphSliceSchema.parse(slice)).toEqual(slice);
 expect(scopedGraphSliceSchema.parse(fixture)).toEqual(fixture);
 for(const native_kind of ['CROSS_HTTP_CALLS','CROSS_ASYNC_CALLS','CROSS_CHANNEL'])expect(scopedGraphSliceSchema.safeParse({...slice,reviewedCodeSuggestions:[{...edge,properties:{...edge.properties,native_kind},source_refs:[{...ref,source_anchor:{...ref.source_anchor,value:{...value,native_kind}}}]}]}).success).toBe(true);
 for(const patch of [{authority:'pending'},{confirmation_status:'pending'},{type:'STATIC_CALLS'},{ownerRef:'forged'},{source_refs:[]},{valid_to:'2026-10-01T00:00:00Z'}])expect(scopedGraphSliceSchema.safeParse({...slice,reviewedCodeSuggestions:[{...edge,...patch}]}).success).toBe(false);
 for(const properties of [{...edge.properties,runtime_observed:true},{...edge.properties,accuracy:'calibrated'},{...edge.properties,accuracy:undefined},{...edge.properties,native_kind:'CALLS'}])expect(scopedGraphSliceSchema.safeParse({...slice,reviewedCodeSuggestions:[{...edge,properties}]}).success).toBe(false);
 expect(scopedGraphSliceSchema.safeParse({...slice,sourceWatermarks:[]}).success).toBe(false);
 const sessionId='00000000-0000-4000-8000-000000000004';const sessionSource=`canvas:session:${sessionId}`;
 const sessionRef={source_id:'physical:session',document_id:null,version_id:null,content_fragment_id:'message:1',source_anchor:{type:'conversation_message',value:{conversation_id:sessionSource,message_id:'00000000-0000-4000-8000-000000000005',role:'user',workflow_id:fixture.workflowId,session_id:sessionId,source_id:sessionSource,source_revision:1,transcript_version:1,transcript_ordinal:0,message_hash:hash,snapshot_hash:hash}}};
 expect(scopedGraphSliceSchema.safeParse({...slice,sourceWatermarks:[...slice.sourceWatermarks,{sourceId:sessionSource,sourceRevision:1,contentHash:hash}],reviewedCodeSuggestions:[{...edge,source_refs:[ref,sessionRef]}]}).success).toBe(false);

 for(const patch of [{source_id:'codebase:00000000-0000-4000-8000-000000000003'},{source_revision:2},{snapshot_hash:'b'.repeat(64)},{workflow_id:'00000000-0000-4000-8000-000000000003'},{stable_object_id:'other'},{native_kind:'CALLS'}])expect(scopedGraphSliceSchema.safeParse({...slice,reviewedCodeSuggestions:[{...edge,source_refs:[{...ref,source_anchor:{...ref.source_anchor,value:{...value,...patch}}}]}]}).success).toBe(false);
 expect(scopedGraphSliceSchema.safeParse({...slice,reviewedCodeSuggestions:[{...edge,source_refs:[{...ref,version_id:'b'.repeat(64)}]}]}).success).toBe(false);
 expect(scopedGraphSliceSchema.safeParse({...slice,graphSlice:{...fixture.graphSlice,edges:[edge]},reviewedCodeSuggestions:[]}).success).toBe(false);
});
const artifact='00000000-0000-4000-8000-000000000010';
const documentId='00000000-0000-4000-8000-000000000011';
const artifactSource=`canvas:artifact:${artifact}`;
const documentProperties={verification:'unverified',document_id:documentId,document_revision:2,artifact_id:artifact,artifact_hash:'a'.repeat(64)};
const anchor=(objectId:string,blockId:string|null)=>({type:'document_structure',value:{workflow_id:fixture.workflowId,source_id:artifactSource,source_revision:1,snapshot_hash:'a'.repeat(64),proposal_id:artifact,artifact_id:artifact,artifact_revision:1,artifact_hash:'a'.repeat(64),accepted_trunk_revision_id:artifact,document_id:documentId,document_revision:2,block_id:blockId,page:null,fragment_hash:blockId?'b'.repeat(64):'a'.repeat(64),stable_object_id:objectId}});
const documentRef=(objectId:string,blockId:string|null)=>({source_id:`source:document:${'d'.repeat(64)}`,document_id:documentId,version_id:artifact,content_fragment_id:`fragment:document:${(blockId===null?'e':'f').repeat(64)}`,source_anchor:anchor(objectId,blockId)});
const commonDocument={graph:'me_brain',authority:'human_confirmed',confirmation_status:'human_confirmed',valid_from:null,valid_to:null,sensitivity:'project_private'};
const versionId=`document:artifact:${artifact}`;
const blockNodeId=`${versionId}:block:a:b`;
const versionNode={...commonDocument,schema_version:'graph-node/0.1',id:versionId,type:'DocumentVersion',label:`Document ${documentId} V2`,status:'current',properties:{...documentProperties,block_count:1,previous_artifact_id:'00000000-0000-4000-8000-000000000009',previous_artifact_hash:'c'.repeat(64)},source_refs:[documentRef(versionId,null)]};
const documentBlock={...commonDocument,schema_version:'graph-node/0.1',id:blockNodeId,type:'DocumentBlock',label:'text a:b',status:'current',properties:{...documentProperties,block_id:'a:b',block_type:'text',ordinal:0,page:null,unresolved_references:['missing']},source_refs:[documentRef(blockNodeId,'a:b')]};
const containsId=`${versionId}:contains:a:b`;
const containsEdge={...commonDocument,schema_version:'graph-edge/0.1',id:containsId,type:'DOCUMENT_CONTAINS',from_id:versionId,to_id:blockNodeId,confidence:1,properties:{...documentProperties,block_id:'a:b'},source_refs:[documentRef(containsId,'a:b')]};
const documentSlice={...fixture,sourceWatermarks:[{sourceId:artifactSource,sourceRevision:1,contentHash:'a'.repeat(64)}],documentStructure:{verification:'unverified',compositionReview:'human_confirmed',nodes:[versionNode,documentBlock],edges:[containsEdge]}};
it('separates reviewed native composition with logical V2/native revision1',()=>expect(scopedGraphSliceSchema.safeParse(documentSlice).success).toBe(true));
it('rejects document facts in default projections and forged reviewed composition',()=>{
 const cases=[{...documentSlice,graphSlice:{...fixture.graphSlice,nodes:[versionNode]}},{...documentSlice,documentStructure:{...documentSlice.documentStructure,verification:'verified'}},{...documentSlice,sourceWatermarks:[{...documentSlice.sourceWatermarks[0],sourceRevision:2}]},{...documentSlice,documentStructure:{...documentSlice.documentStructure,nodes:[versionNode,{...documentBlock,properties:{...documentBlock.properties,page:1}}]}},{...documentSlice,documentStructure:{...documentSlice.documentStructure,edges:[{...containsEdge,to_id:versionId}]}},{...documentSlice,documentStructure:{...documentSlice.documentStructure,nodes:[versionNode,{...documentBlock,id:'unstable'}]}},{...documentSlice,documentStructure:{...documentSlice.documentStructure,nodes:[versionNode,documentBlock,documentBlock]}},{...documentSlice,documentStructure:{...documentSlice.documentStructure,nodes:[{...versionNode,properties:{...versionNode.properties,truth:'confirmed'}},documentBlock]}}];
 for(const bad of cases)expect(scopedGraphSliceSchema.safeParse(bad).success,JSON.stringify(bad)).toBe(false);
});
it('accepts strict pending native candidates and rejects truth promotion and forged provenance',()=>{
 const candidate={changeId:'candidate:document:fixture',sourceId:artifactSource,sourceRevision:1,sourceHash:'a'.repeat(64),expectedPayloadHash:'b'.repeat(64),reviewStatus:'pending',payload:{...documentBlock,authority:'candidate',confirmation_status:'pending'}};
 const base={...fixture,sourceWatermarks:documentSlice.sourceWatermarks,candidates:[candidate]};expect(scopedGraphSliceSchema.safeParse(base).success).toBe(true);
 for(const patch of [{authority:'human_confirmed'},{properties:{...documentBlock.properties,verification:'verified'}},{type:'Claim'},{id:'random'},{source_refs:[{...documentRef(blockNodeId,'a:b'),version_id:'wrong'}]}])expect(scopedGraphSliceSchema.safeParse({...base,candidates:[{...candidate,payload:{...candidate.payload,...patch}}]}).success).toBe(false);
 expect(scopedGraphSliceSchema.safeParse({...base,candidates:[{...candidate,sourceRevision:2}]}).success).toBe(false);
});
it('rejects external source IDs used as physical document provenance',()=>{
 const badBlock={...documentBlock,source_refs:[{...documentBlock.source_refs[0],source_id:artifactSource}]};
 expect(scopedGraphSliceSchema.safeParse({...documentSlice,documentStructure:{...documentSlice.documentStructure,nodes:[versionNode,badBlock]}}).success).toBe(false);
});
it('rejects mismatched shared block locators',()=>{
 const wrongRef={...containsEdge.source_refs[0],source_anchor:{...containsEdge.source_refs[0]!.source_anchor,value:{...containsEdge.source_refs[0]!.source_anchor.value,proposal_id:'00000000-0000-4000-8000-000000000099'}}};
 expect(scopedGraphSliceSchema.safeParse({...documentSlice,documentStructure:{...documentSlice.documentStructure,edges:[{...containsEdge,source_refs:[wrongRef]}]}}).success).toBe(false);
});
it('rejects conflicting immutable artifact metadata across isolated reviewed objects',()=>{
 const source_ref=documentBlock.source_refs[0]!;
 const isolated={...documentBlock,source_refs:[{...source_ref,source_anchor:{...source_ref.source_anchor,value:{...source_ref.source_anchor.value,accepted_trunk_revision_id:'00000000-0000-4000-8000-000000000098'}}}]};
 expect(scopedGraphSliceSchema.safeParse({...documentSlice,documentStructure:{...documentSlice.documentStructure,nodes:[versionNode,isolated],edges:[]}}).success).toBe(false);
});

const reviewedGolden=JSON.parse(readFileSync(new URL('../fixtures/document-source-v1.json',import.meta.url),'utf8'));
it.each(['content_fragment_id','source_id'] as const)('R1-1 rejects selected-block edge with a different physical %s',field=>{
 const s=structuredClone(reviewedGolden.graphSlices[0]);
 s.documentStructure.edges[0].source_refs[0][field]=`${field==='source_id'?'source':'fragment'}:document:${'f'.repeat(64)}`;
 expect(scopedGraphSliceSchema.safeParse(s).success).toBe(false);
});
it('R1-1 rejects one fragment ID reused by distinct selected native blocks',()=>{
 const s=structuredClone(reviewedGolden.graphSlices[0]);
 s.documentStructure.nodes[2].source_refs[0].content_fragment_id=s.documentStructure.nodes[1].source_refs[0].content_fragment_id;
 expect(scopedGraphSliceSchema.safeParse(s).success).toBe(false);
});
it('R1-2 rejects conflicting accepted locators in pending dictionary candidates',()=>{
 const s=structuredClone(reviewedGolden.graphSlices[1]);
 s.candidates[1].payload.source_refs[0].source_anchor.value.accepted_trunk_revision_id='00000000-0000-4000-8000-000000000999';
 expect(scopedGraphSliceSchema.safeParse(s).success).toBe(false);
});
it.each(['proposal_id','accepted_trunk_revision_id','document_id','document_revision'] as const)('R1-2 rejects mixed pending/reviewed artifact conflict in %s',field=>{
 const s=structuredClone(reviewedGolden.graphSlices[0]);
 const pending=structuredClone(reviewedGolden.graphSlices[1].candidates[0]);
 const a=pending.payload.source_refs[0].source_anchor.value;
 a[field]=field==='document_revision'?3:'00000000-0000-4000-8000-000000000999';
 if(field==='document_id'){
  pending.payload.properties.document_id=a[field];pending.payload.source_refs[0].document_id=a[field];
  pending.payload.label=`Document ${a.document_id} V${a.document_revision}`;
 }
 if(field==='document_revision'){
  pending.payload.properties.document_revision=a[field];pending.payload.properties.previous_artifact_id='00000000-0000-4000-8000-000000000999';pending.payload.properties.previous_artifact_hash='f'.repeat(64);
  pending.payload.label=`Document ${a.document_id} V${a.document_revision}`;
 }
 s.candidates=[pending];expect(scopedGraphSliceSchema.safeParse(s).success).toBe(false);
});
it('R1-1 rejects conflicting pending selected-block physical source and fragment identities',()=>{
 for(const field of ['content_fragment_id','source_id']){
  const s=structuredClone(reviewedGolden.graphSlices[1]);
  const edge=s.candidates.find((c:{payload:{type:string}})=>c.payload.type==='DOCUMENT_CONTAINS');
  edge.payload.source_refs[0][field]=`${field==='source_id'?'source':'fragment'}:document:${'f'.repeat(64)}`;
  expect(scopedGraphSliceSchema.safeParse(s).success,field).toBe(false);
 }
});
it('R1-1 rejects version/block fragment collision even across pending/reviewed objects',()=>{
 const s=structuredClone(reviewedGolden.graphSlices[0]);
 const block=structuredClone(reviewedGolden.graphSlices[1].candidates[1]);
 block.payload.source_refs[0].content_fragment_id=s.documentStructure.nodes[0].source_refs[0].content_fragment_id;
 s.candidates=[block];expect(scopedGraphSliceSchema.safeParse(s).success).toBe(false);
});
it('R1-1/R1-2 preserves valid shared-block fragments across reviewed and pending references',()=>{
 const s=structuredClone(reviewedGolden.graphSlices[0]);s.candidates=structuredClone(reviewedGolden.graphSlices[1].candidates);
 expect(scopedGraphSliceSchema.safeParse(s).success).toBe(true);
});

it('binds pending removal assessments to exact approved history and current watermark, retaining confirmed history later',()=>{
 const assessment={baseScanId:'00000000-0000-4000-8000-000000000010',scanId:'00000000-0000-4000-8000-000000000011',baseSourceRevision:1,sourceRevision:2,baseContentHash:'a'.repeat(64),contentHash:'c'.repeat(64),scanScope:'session_transcript',scanMode:'full_snapshot',parserVersion:'canvas-process/1',authorizationFingerprint:'d'.repeat(64),baseExpectedCount:2,expectedCount:1,receivedCount:1,coverage:'complete',completionMarker:true,missingMessageIds:['00000000-0000-4000-8000-000000000012'],targetMessageIds:['00000000-0000-4000-8000-000000000012'],proofHash:'e'.repeat(64)};
 const approved={...history,status:'approved',approvedObjectId:'fact:1',expectedPayloadHash:'b'.repeat(64),removalAssessment:assessment};
 const slice={...historySlice(approved),sourceWatermarks:[{sourceId,sourceRevision:2,contentHash:'c'.repeat(64)}]};
 expect(scopedGraphSliceSchema.parse(slice)).toEqual(slice);
 for(const patch of [{sourceRevision:2},{sourceHash:'f'.repeat(64)},{approvedObjectId:undefined},{expectedPayloadHash:undefined}])expect(scopedGraphSliceSchema.safeParse({...slice,reviewHistory:[{...approved,...patch}]}).success).toBe(false);
 expect(scopedGraphSliceSchema.safeParse({...slice,sourceWatermarks:[{sourceId,sourceRevision:3,contentHash:'f'.repeat(64)}]}).success).toBe(false);
 const withdrawn={...history,approvedObjectId:'fact:1',expectedPayloadHash:'b'.repeat(64),withdrawalEffect:'support',removalConfirmation:{assessment,contentRemoved:true}};
 const historical={...slice,sourceWatermarks:[{sourceId,sourceRevision:3,contentHash:'f'.repeat(64)}],reviewHistory:[withdrawn]};
 expect(scopedGraphSliceSchema.parse(historical)).toEqual(historical);
 expect(scopedGraphSliceSchema.safeParse({...historical,reviewHistory:[{...withdrawn,withdrawalEffect:'object'}]}).success).toBe(false);
});

const emptyDerived={generationId:'d'.repeat(64),graphRevision:0,verification:'unverified',method:'deterministic_graph_metadata_v1',text:'来源记录摘要（未验证）：0 项当前有支持记录；不代表客观成果或已执行结果。',entries:[]};
it('accepts optional zero-model unverified derived metadata while preserving old slices',()=>{
 expect(scopedGraphSliceSchema.safeParse({...fixture,derivedSummary:emptyDerived}).success).toBe(true);
 expect(scopedGraphSliceSchema.safeParse(fixture).success).toBe(true);
});
it('rejects invalid revision, inferred verification and phantom derived index entries',()=>{
 for(const patch of [{graphRevision:1},{verification:'verified'},{method:'model'},{ownerRef:'person:forged'},{text:'任务已经完成'},{entries:[{objectId:'phantom',objectKind:'node',text:'fabricated',sourceRefs:[]}]}])expect(scopedGraphSliceSchema.safeParse({...fixture,derivedSummary:{...emptyDerived,...patch}}).success,JSON.stringify(patch)).toBe(false);
});
it('binds each nonempty derived entry to exact current object text and all immutable supports',()=>{
 const node={schema_version:'graph-node/0.1',id:'fact:derived',graph:'me_brain',type:'Project',label:'来源项目',properties:{},authority:'human_confirmed',confirmation_status:'human_confirmed',status:'current',valid_from:null,valid_to:null,sensitivity:'project_private',source_refs:[{source_id:'physical:source',document_id:null,version_id:null,content_fragment_id:'fragment:derived',source_anchor:{type:'conversation_message',value:{conversation_id:sourceId,message_id:'00000000-0000-4000-8000-000000000003',ordinal:1,role:'user',workflow_id:fixture.workflowId,session_id:sourceId.slice(15),source_id:sourceId,source_revision:2,transcript_version:2,transcript_ordinal:1,message_hash:'b'.repeat(64),snapshot_hash:'a'.repeat(64)}}}]};
 const entry={objectId:node.id,objectKind:'node',text:'来源项目 · Project',sourceRefs:node.source_refs};
 const derived={...emptyDerived,text:'来源记录摘要（未验证）：1 项当前有支持记录；不代表客观成果或已执行结果。',entries:[entry]};
 const base={...fixture,sourceWatermarks:[{sourceId,sourceRevision:2,contentHash:'a'.repeat(64)}],graphSlice:{...fixture.graphSlice,nodes:[node]},derivedSummary:derived};
 expect(scopedGraphSliceSchema.safeParse(base).success).toBe(true);
 for(const patch of [{text:'项目已经完成'},{objectKind:'edge'},{objectId:'phantom'},{sourceRefs:[]},{sourceRefs:[...node.source_refs,...node.source_refs]},{sourceRefs:[{...node.source_refs[0],version_id:'fabricated'}]}])expect(scopedGraphSliceSchema.safeParse({...base,derivedSummary:{...derived,entries:[{...entry,...patch}]}}).success,JSON.stringify(patch)).toBe(false);
 expect(scopedGraphSliceSchema.safeParse({...base,derivedSummary:{...derived,entries:[]}}).success).toBe(false);
 expect(scopedGraphSliceSchema.safeParse({...base,derivedSummary:{...derived,entries:[entry,entry]}}).success).toBe(false);
});

const documentAssessment = {scanScope:'document_blocks',scanMode:'full_snapshot',parserVersion:'canvas-document/1.0.0',documentId:fixture.workflowId,baseArtifactId:fixture.workflowId,artifactId:'22345678-1234-4234-8234-123456789abc',baseSourceId:`canvas:artifact:${fixture.workflowId}`,currentSourceId:'canvas:artifact:22345678-1234-4234-8234-123456789abc',baseSourceRevision:1,sourceRevision:1,baseDocumentRevision:1,documentRevision:2,baseContentHash:'a'.repeat(64),contentHash:'c'.repeat(64),authorizationFingerprint:'d'.repeat(64),baseExpectedCount:2,expectedCount:1,receivedCount:1,coverage:'complete',completionMarker:true,missingBlockIds:['block-a'],targetBlockIds:['block-a'],targetObjectIds:[`document:artifact:${fixture.workflowId}:block:block-a`],proofHash:'e'.repeat(64)};

it('binds document absence history to baseline artifact and current artifact watermark while retaining withdrawn history without fresh head',()=>{const row={...history,sourceId:documentAssessment.baseSourceId,status:'approved',approvedObjectId:documentAssessment.targetObjectIds[0],expectedPayloadHash:'b'.repeat(64),removalAssessment:documentAssessment};const watermarks=[{sourceId:row.sourceId,sourceRevision:1,contentHash:row.sourceHash},{sourceId:documentAssessment.currentSourceId,sourceRevision:1,contentHash:documentAssessment.contentHash}];const value={...fixture,sourceWatermarks:watermarks,reviewHistory:[row]};expect(scopedGraphSliceSchema.safeParse(value).success).toBe(true);for(const patch of [{approvedObjectId:'other'},{sourceHash:'f'.repeat(64)},{sourceId:documentAssessment.currentSourceId}])expect(scopedGraphSliceSchema.safeParse({...value,reviewHistory:[{...row,...patch}]}).success).toBe(false);expect(scopedGraphSliceSchema.safeParse({...value,sourceWatermarks:watermarks.slice(0,1)}).success).toBe(false);const {removalAssessment,...binding}=row;expect(scopedGraphSliceSchema.safeParse({...fixture,sourceWatermarks:watermarks.slice(0,1),reviewHistory:[{...binding,status:'withdrawn',withdrawalEffect:'support',removalConfirmation:{assessment:removalAssessment,contentRemoved:true}}]}).success).toBe(true);});

it('requires visible exact baseline artifact watermarks for approved and confirmed document absence history',()=>{const binding={...history,sourceId:documentAssessment.baseSourceId,approvedObjectId:documentAssessment.targetObjectIds[0],expectedPayloadHash:'b'.repeat(64)};const baseline={sourceId:binding.sourceId,sourceRevision:1,contentHash:binding.sourceHash};const current={sourceId:documentAssessment.currentSourceId,sourceRevision:1,contentHash:documentAssessment.contentHash};for(const row of [{...binding,status:'approved',removalAssessment:documentAssessment},{...binding,status:'withdrawn',withdrawalEffect:'support',removalConfirmation:{assessment:documentAssessment,contentRemoved:true}}]){for(const watermarks of [[current],[{...baseline,sourceRevision:2},current],[{...baseline,contentHash:'f'.repeat(64)},current]])expect(scopedGraphSliceSchema.safeParse({...fixture,sourceWatermarks:watermarks,reviewHistory:[row]}).success,JSON.stringify({row,watermarks})).toBe(false);}const row={...binding,status:'withdrawn',withdrawalEffect:'support',removalConfirmation:{assessment:documentAssessment,contentRemoved:true}};expect(scopedGraphSliceSchema.safeParse({...fixture,sourceWatermarks:[baseline],reviewHistory:[row]}).success).toBe(true);});

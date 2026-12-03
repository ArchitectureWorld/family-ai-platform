import {expect,it} from 'vitest';
import {reviewCommandSchema,processScopeAuthorizationSchema} from '../src/reviewCommand.js';
import {scopedGraphSliceSchema,processImportReceiptSchema} from '../src/graphSlice.js';
const workflowId='00000000-0000-4000-8000-000000000001';
const sourceId='codebase:00000000-0000-4000-8000-000000000002';
const hash='a'.repeat(64);
it('accepts a protected code source without accepting an arbitrary physical source as authority',()=>{
 const command={protocolVersion:1,workflowId,sourceId,sourceRevision:1,sourceHash:hash,changeId:'candidate:code:1',expectedPayloadHash:hash,commandKey:'code-review',decision:'approve',reason:'Reviewed static structure'};
 expect(reviewCommandSchema.parse(command)).toEqual(command);
 expect(processScopeAuthorizationSchema.parse({protocolVersion:1,familyRef:'family:fixture',personRef:'person:fixture',actorContextRef:'actor-context:fixture',workflowId,aclVersion:1,allowedSourceIds:[sourceId],action:'review',actorKind:'person',reviewCommandHash:hash}).allowedSourceIds).toEqual([sourceId]);
 for(const forged of ['source:codebase:'+hash,'codebase:../private','codebase:fixture'])expect(reviewCommandSchema.safeParse({...command,sourceId:forged}).success).toBe(false);
});
it('binds code facts to independent immutable code provenance and static semantics',()=>{
 const value={workflow_id:workflowId,source_id:sourceId,source_revision:1,manifest_hash:hash,snapshot_hash:hash,fragment_hash:hash,relative_path:'demo.py',qualified_name:'demo.caller',native_kind:'Function',stable_object_id:'brain:code:caller',file_hash:hash};
 const ref={source_id:'source:codebase:physical',document_id:null,version_id:hash,content_fragment_id:'fragment:code:caller',source_anchor:{type:'code_structure',value}};
 const node={schema_version:'graph-node/0.1',id:'brain:code:caller',graph:'me_brain',type:'CodeSymbol',label:'caller',properties:{native_kind:'Function'},authority:'human_confirmed',confirmation_status:'human_confirmed',status:'current',valid_from:null,valid_to:null,sensitivity:'project_private',source_refs:[ref]};
 const slice={protocolVersion:1,workflowId,graphRevision:1,sourceWatermarks:[{sourceId,sourceRevision:1,contentHash:hash}],graphSlice:{schema_version:'graph-slice/0.1',slice_id:'slice:code',graph:'me_brain',as_of_time:'2026-10-05T00:00:00Z',root_ids:[],summary:'',nodes:[node],edges:[],evidence_handles:[ref],excluded:{superseded:[],unauthorized:[]},truncated:false},candidates:[],reviewHistory:[]};
 expect(scopedGraphSliceSchema.parse(slice)).toEqual(slice);
 const targetRef={...ref,content_fragment_id:'fragment:code:callee',source_anchor:{type:'code_structure',value:{...value,stable_object_id:'brain:code:callee',qualified_name:'demo.callee'}}};
 const edgeRef={...ref,content_fragment_id:'fragment:code:call',source_anchor:{type:'code_structure',value:{...value,stable_object_id:'brain:code:call',native_kind:'CALLS'}}};
 const target={...node,id:'brain:code:callee',label:'callee',source_refs:[targetRef]};
 const edge={schema_version:'graph-edge/0.1',id:'brain:code:call',graph:'me_brain',type:'STATIC_CALLS',from_id:node.id,to_id:target.id,properties:{runtime_observed:false,native_kind:'CALLS'},authority:'human_confirmed',confirmation_status:'human_confirmed',valid_from:null,valid_to:null,sensitivity:'project_private',source_refs:[edgeRef],confidence:1};
 const withEdge={...slice,graphSlice:{...slice.graphSlice,nodes:[node,target],edges:[edge]}};
 expect(scopedGraphSliceSchema.safeParse(withEdge).success).toBe(true);
 expect(scopedGraphSliceSchema.safeParse({...withEdge,graphSlice:{...withEdge.graphSlice,nodes:[node,{...target,source_refs:[ref]}]}}).success).toBe(false);
 expect(scopedGraphSliceSchema.safeParse({...withEdge,graphSlice:{...withEdge.graphSlice,edges:[{...edge,source_refs:[ref]}]}}).success).toBe(false);
 expect(scopedGraphSliceSchema.safeParse({...withEdge,graphSlice:{...withEdge.graphSlice,nodes:[{...node,type:'CodeFile'},target]}}).success).toBe(false);
 for(const properties of [{},{runtime_observed:true,native_kind:'CALLS'},{runtime_observed:false,native_kind:'CROSS_HTTP_CALLS'}])expect(scopedGraphSliceSchema.safeParse({...withEdge,graphSlice:{...withEdge.graphSlice,edges:[{...edge,properties}]}}).success).toBe(false);
 const crossed={...edge,type:'SUGGESTED_CODE_RELATION',properties:{runtime_observed:false,native_kind:'CROSS_HTTP_CALLS'},source_refs:[{...edgeRef,source_anchor:{type:'code_structure',value:{...edgeRef.source_anchor.value,native_kind:'CROSS_HTTP_CALLS'}}}]};
 expect(scopedGraphSliceSchema.safeParse({...withEdge,graphSlice:{...withEdge.graphSlice,edges:[crossed]}}).success).toBe(false);
 for(const relative_path of ['/etc/passwd','C:/private.py','a\\b.py','a//b.py','./demo.py','a/../demo.py'])expect(scopedGraphSliceSchema.safeParse({...slice,graphSlice:{...slice.graphSlice,evidence_handles:[{...ref,source_anchor:{type:'code_structure',value:{...value,relative_path}}}]}}).success).toBe(false);
 expect(scopedGraphSliceSchema.safeParse({...slice,graphSlice:{...slice.graphSlice,evidence_handles:[{...ref,version_id:'b'.repeat(64)}]}}).success).toBe(false);
 for(const patch of [{relative_path:'../private.py'},{source_revision:2},{snapshot_hash:'b'.repeat(64)},{workflow_id:'00000000-0000-4000-8000-000000000003'},{session_id:workflowId}]){
  const badRef={...ref,source_anchor:{type:'code_structure',value:{...value,...patch}}};
  expect(scopedGraphSliceSchema.safeParse({...slice,graphSlice:{...slice.graphSlice,nodes:[{...node,source_refs:[badRef]}]}}).success).toBe(false);
 }
 expect(scopedGraphSliceSchema.safeParse({...slice,graphSlice:{...slice.graphSlice,nodes:[{...node,type:'Decision'}]}}).success).toBe(false);
});

it('keeps process import receipts session-only',()=>{
 const receipt={protocolVersion:1,eventId:'fixture',sourceId,sourceRevision:1,contentHash:hash,runId:'run:fixture',candidateCount:1};
 expect(processImportReceiptSchema.safeParse(receipt).success).toBe(false);
 expect(processImportReceiptSchema.safeParse({...receipt,sourceId:'canvas:session:00000000-0000-4000-8000-000000000002'}).success).toBe(true);
});


it('keeps protected code import protocol separate from process snapshots and caller filesystem paths',async()=>{
 const contract=await import('../src/codeSource.js');
 const request={protocolVersion:1,workflowId,sourceId,commandKey:'collect:1'};
 expect(contract.codePrepareRequestSchema.parse(request)).toEqual(request);
 for(const patch of [{repositoryPath:'/private/repo'},{nodes:[]},{familyRef:'family:forged'},{sourceRevision:1}])expect(contract.codePrepareRequestSchema.safeParse({...request,...patch}).success).toBe(false);
 const artifactId='00000000-0000-4000-8000-000000000003';
 const artifact={protocolVersion:1,workflowId,sourceId,artifactId,manifestHash:hash,contentHash:hash,collectorVersion:'0.9.0',coverage:'complete',runtimeObserved:false,nodeCount:2,edgeCount:1};
 expect(contract.codePreparedArtifactSchema.parse(artifact)).toEqual(artifact);
 expect(contract.codePreparedArtifactSchema.safeParse({...artifact,runtimeObserved:true}).success).toBe(false);
 const publication={protocolVersion:1,workflowId,sourceId,artifactId,sourceRevision:1,baseSourceRevision:null,manifestHash:hash,contentHash:hash,commandKey:'publish:1'};
 expect(contract.codePublishRequestSchema.parse(publication)).toEqual(publication);
 expect(contract.codePublishRequestSchema.safeParse({...publication,sourceRevision:hash}).success).toBe(false);
 for(const baseSourceRevision of [1,2])expect(contract.codePublishRequestSchema.safeParse({...publication,baseSourceRevision}).success).toBe(false);
 const locator={protocolVersion:1,workflowId,sourceId,sourceRevision:1,sourceHash:hash,manifestHash:hash,fragmentId:'fragment:code:1',fragmentHash:hash};
 expect(contract.codeEvidenceRequestSchema.parse(locator)).toEqual(locator);
 expect(contract.codeEvidenceRequestSchema.safeParse({...locator,path:'/etc/passwd'}).success).toBe(false);
});


it('exports the code protocol snapshots from the Family single source',async()=>{
 const {readFileSync}=await import('node:fs');
 const {z}=await import('zod');
 const contract=await import('../src/codeSource.js');
 for(const [name,schema] of [
  ['code-prepare-request-v1',contract.codePrepareRequestSchema],
  ['code-prepared-artifact-v1',contract.codePreparedArtifactSchema],
  ['code-publish-request-v1',contract.codePublishRequestSchema],
  ['code-import-receipt-v1',contract.codeImportReceiptSchema],
  ['code-evidence-request-v1',contract.codeEvidenceRequestSchema],
  ['code-evidence-response-v1',contract.codeEvidenceResponseSchema]
 ] as const){
  expect(JSON.parse(readFileSync(new URL(`../schemas/${name}.schema.json`,import.meta.url),'utf8'))).toEqual(z.toJSONSchema(schema));
 }
});


it('requires unverified accuracy for native HTTP and CROSS suggestions with strict optional route metadata',async()=>{
 const {codeNormalizedStructureSchema:schema}=await import('../src/codeSource.js');
 const edge={id:'http:1',type:'SUGGESTED_CODE_RELATION',from_id:'caller',to_id:'route',native_kind:'HTTP_CALLS',runtime_observed:false,accuracy:'unverified_heuristic',sites:[{line:'10',strategy:'native'}]};
 expect(schema.parse(edge)).toEqual(edge);
 for(const patch of [{accuracy:undefined},{accuracy:'calibrated'},{runtime_observed:true},{type:'STATIC_CALLS'},{sites:[{line:10,strategy:'native'}]}])expect(schema.safeParse({...edge,...patch}).success).toBe(false);
 const heuristic_match={match_basis:'native_http_route_match',request_method:'GET',url_path:'/api/items',target_repository:'services/api',target_file:'services/api/routes.py',target_function:'items',target_file_hash:hash,target_route_method:'GET'};
 const cross={...edge,native_kind:'CROSS_HTTP_CALLS',heuristic_match};
 expect(schema.parse(cross)).toEqual(cross);
 expect(schema.safeParse({...edge,heuristic_match}).success).toBe(false);
 for(const native_kind of ['CROSS_HTTP_CALLS','CROSS_ASYNC_CALLS','CROSS_CHANNEL'])expect(schema.safeParse({...edge,native_kind}).success).toBe(true);
 for(const native_kind of ['CROSS_ASYNC_CALLS','CROSS_CHANNEL'])expect(schema.safeParse({...cross,native_kind}).success).toBe(false);
 for(const field of ['target_repository','target_file'])for(const path of ['/etc/private','C:/private','a\\b','./a','a/../b','a//b','a/','a\u0000b'])expect(schema.safeParse({...cross,heuristic_match:{...heuristic_match,[field]:path}}).success,field+path).toBe(false);
 for(const field of ['request_method','url_path','target_function','target_route_method'])for(const text of ['', 'x'.repeat(4097)])expect(schema.safeParse({...cross,heuristic_match:{...heuristic_match,[field]:text}}).success).toBe(false);
 for(const patch of [{match_basis:'proven'},{target_file_hash:'bad'},{extra:true}])expect(schema.safeParse({...cross,heuristic_match:{...heuristic_match,...patch}}).success).toBe(false);
 expect(schema.safeParse({...edge,native_kind:'CALLS',type:'STATIC_CALLS',accuracy:undefined}).success).toBe(true);
});

it('binds optional captured heuristic target bytes to route match metadata without changing caller evidence',async()=>{
 const {codeEvidenceResponseSchema:schema}=await import('../src/codeSource.js');
 const heuristic_match={match_basis:'native_http_route_match',request_method:'GET',url_path:'/items',target_repository:'api',target_file:'api/routes.py',target_function:'items',target_file_hash:'b'.repeat(64),target_route_method:'GET'};
 const structure={id:'http:1',type:'SUGGESTED_CODE_RELATION',from_id:'caller',to_id:'local:route',native_kind:'CROSS_HTTP_CALLS',runtime_observed:false,accuracy:'unverified_heuristic',sites:[],heuristic_match};
 const value={workflow_id:workflowId,source_id:sourceId,source_revision:1,manifest_hash:hash,snapshot_hash:hash,fragment_hash:hash,relative_path:'caller.py',qualified_name:'caller',native_kind:structure.native_kind,stable_object_id:structure.id,file_hash:hash};
 const related={role:'heuristic_target',relativePath:heuristic_match.target_file,fileHash:heuristic_match.target_file_hash,text:'def items(): pass'};
 const response={protocolVersion:1,workflowId,sourceId,sourceRevision:1,sourceHash:hash,manifestHash:hash,fragmentId:'fragment:1',fragmentHash:hash,sourceAnchor:{type:'code_structure',value},structure,stableObjectId:structure.id,nativeKind:structure.native_kind,runtimeObserved:false,file:{relativePath:'caller.py',fileHash:hash,text:'request()'},relatedFiles:[related]};
 expect(schema.parse(response)).toEqual(response);
 for(const relatedFiles of [undefined,[],[related,related],[{...related,fileHash:hash}],[{...related,relativePath:'other.py'}],[{...related,relativePath:'../private'}],[{...related,role:'caller'}],[{...related,text:'x'.repeat(2*1024*1024+1)}],[{...related,extra:true}]])expect(schema.safeParse({...response,relatedFiles}).success).toBe(false);
 const legacy={...response,structure:{...structure,heuristic_match:undefined},relatedFiles:undefined};
 expect(schema.safeParse(legacy).success).toBe(true);
 expect(schema.safeParse({...legacy,relatedFiles:[related]}).success).toBe(false);
 expect(schema.safeParse({...response,sourceAnchor:{type:'code_structure',value:{...value,relative_path:related.relativePath,file_hash:related.fileHash}}}).success).toBe(false);
});

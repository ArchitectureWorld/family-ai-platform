import {describe,it,expect} from 'vitest';
import * as contracts from '../src/codeSource.js';
const sha='a'.repeat(64),fileHash='b'.repeat(64);
const identity={protocolVersion:1,workflowId:'00000000-0000-4000-8000-000000000001',sourceId:'codebase:00000000-0000-4000-8000-000000000002',sourceRevision:1,sourceHash:sha,manifestHash:sha,fragmentId:'fragment:1',fragmentHash:sha};
const anchor={type:'code_structure',value:{workflow_id:identity.workflowId,source_id:identity.sourceId,source_revision:1,manifest_hash:sha,snapshot_hash:sha,fragment_hash:sha,relative_path:'demo.py',qualified_name:'demo.caller',native_kind:'Function',stable_object_id:'brain:code:1',file_hash:fileHash}};
const response=()=>({...identity,sourceAnchor:structuredClone(anchor),structure:{id:'brain:code:1',type:'CodeSymbol',native_kind:'Function',label:'caller',path:'demo.py',qualified_name:'demo.caller',signature:'()'},stableObjectId:'brain:code:1',nativeKind:'Function',runtimeObserved:false,file:{relativePath:'demo.py',fileHash,text:'def caller(): pass\n'}});
describe('immutable code evidence response',()=>{
 it('accepts exact bound normalized structure and captured whole file',()=>{expect(contracts.codeEvidenceResponseSchema.parse(response())).toEqual(response());});
 it('only accepts absent file when captured-file anchor is null',()=>{const r=response();expect(contracts.codeEvidenceResponseSchema.safeParse({...r,file:null}).success).toBe(false);r.sourceAnchor.value.file_hash=null as unknown as string;expect(contracts.codeEvidenceResponseSchema.safeParse({...r,file:null}).success).toBe(true);});
 it.each(['source_revision','source_id','workflow_id','snapshot_hash','manifest_hash','fragment_hash','stable_object_id','native_kind','file_hash'] as const)('rejects mismatched %s anchor',key=>{const r=response();(r.sourceAnchor.value as Record<string,unknown>)[key]=key==='source_revision'?2:key.endsWith('hash')?'c'.repeat(64):'wrong';expect(contracts.codeEvidenceResponseSchema.safeParse(r).success).toBe(false);});
 it('rejects runtime claims, extra fields, unsafe paths and changed structure identity',()=>{for(const r of [{...response(),runtimeObserved:true},{...response(),root:'/private'}, {...response(),file:{relativePath:'../private.py',fileHash,text:'bad'}},{...response(),structure:{id:'other',native_kind:'Function'}}])expect(contracts.codeEvidenceResponseSchema.safeParse(r).success).toBe(false);});
});

it('rejects fabricated runtime semantics and mismatched normalized locators',()=>{
 for(const structure of [{...response().structure,type:'RUNTIME_CALLS'},{...response().structure,path:'other.py'},{...response().structure,qualified_name:'other.symbol'},{id:'brain:code:1',type:'STATIC_CALLS',from_id:'brain:from',to_id:'brain:to',native_kind:'Function',runtime_observed:true,sites:[]}])expect(contracts.codeEvidenceResponseSchema.safeParse({...response(),structure}).success).toBe(false);
});
it('requires native CALLS to remain static and CROSS to remain suggested',()=>{
 for(const [nativeKind,type] of [['CALLS','STATIC_CALLS'],['HTTP_CALLS','SUGGESTED_CODE_RELATION'],['CROSS_HTTP_CALLS','SUGGESTED_CODE_RELATION']]){
 const r=response();r.nativeKind=nativeKind!;r.sourceAnchor.value.native_kind=nativeKind!;
 const value={...r,structure:{id:r.stableObjectId,type,from_id:'brain:from',to_id:'brain:to',native_kind:nativeKind,...(type==='SUGGESTED_CODE_RELATION'?{accuracy:'unverified_heuristic'}:{}),runtime_observed:false,sites:[{line:'2',strategy:'direct'}]}};
 expect(contracts.codeEvidenceResponseSchema.safeParse(value).success).toBe(true);
 expect(contracts.codeEvidenceResponseSchema.safeParse({...value,structure:{...value.structure,runtime_observed:true}}).success).toBe(false);
 expect(contracts.codeEvidenceResponseSchema.safeParse({...value,structure:{...value.structure,type:'RUNTIME_CALLS'}}).success).toBe(false);
 }
});

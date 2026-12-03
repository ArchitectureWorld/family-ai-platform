import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { whoReadCommandSchema, whoReadIntentRequestSchema, whoScopeAuthorizationSchema, reviewCommandSchema, canonicalIntegrationJson, workAuthorizationVerifyRequestSchema, scopedWhoGraphSliceSchema, scopedGraphSliceSchema } from '../src/index.js';
const workflowId='12345678-1234-4234-8234-123456789abc';
const sourceId=`canvas:session:${workflowId}`;
const command={protocolVersion:1,workflowId,graphNamespace:'me_who',sourceIds:[sourceId]};
describe('Private Who producer boundary',()=>{
 it('requires explicit Who domain and rejects browser identities or code sources',()=>{
  expect(whoReadCommandSchema.parse(command)).toEqual(command);
  for(const patch of [{graphNamespace:'me_brain'},{owner:'person:other'},{actorKind:'person'},{sourceIds:[`codebase:${workflowId}`]},{sourceIds:[sourceId,sourceId]}])expect(whoReadCommandSchema.safeParse({...command,...patch}).success).toBe(false);
  expect(whoReadIntentRequestSchema.safeParse({protocolVersion:1,workRef:'work:fixture',sourceSequence:0,command}).success).toBe(true);
  expect(whoReadIntentRequestSchema.safeParse({protocolVersion:1,workRef:'work:fixture',sourceSequence:0,command,personRef:'person:forged'}).success).toBe(false);
 });
 it('binds Who authority to trusted subject and purpose, never read agent',()=>{
  const scope={protocolVersion:1,familyRef:'family:fixture',personRef:'person:fixture',actorContextRef:'actor-context:fixture',workflowId,aclVersion:1,allowedSourceIds:[sourceId],graphNamespace:'me_who',subjectRootId:'who:user:'+ 'a'.repeat(64),action:'read',actorKind:'person',reviewCommandHash:null,readCommandHash:'b'.repeat(64)};
  expect(whoScopeAuthorizationSchema.parse(scope)).toEqual(scope);
  for(const patch of [{actorKind:'agent'},{readCommandHash:null},{graphNamespace:'me_brain'},{subjectRootId:'who:user:person:untrusted'},{allowedSourceIds:[`codebase:${workflowId}`]},{action:'write'}])expect(whoScopeAuthorizationSchema.safeParse({...scope,...patch}).success).toBe(false);
  expect(workAuthorizationVerifyRequestSchema.safeParse({protocolVersion:1,authorizationRef:'work-authorization:'+'a'.repeat(64),operation:'read_who',payloadHash:'b'.repeat(64)}).success).toBe(true);
 });
 it('hash-binds explicit review domain without changing omitted Brain command',()=>{
  const review={protocolVersion:1,workflowId,sourceId,sourceRevision:1,sourceHash:'a'.repeat(64),changeId:'candidate:fixture',expectedPayloadHash:'b'.repeat(64),commandKey:'fixture',decision:'approve',reason:'Synthetic review'};
  expect(reviewCommandSchema.parse(review)).toEqual(review);
  expect(reviewCommandSchema.parse({...review,graphNamespace:'me_who'}).graphNamespace).toBe('me_who');
  expect(canonicalIntegrationJson(review)).not.toEqual(canonicalIntegrationJson({...review,graphNamespace:'me_who'}));
  expect(reviewCommandSchema.safeParse({...review,graphNamespace:'bridge'}).success).toBe(false);
  expect(reviewCommandSchema.safeParse({...review,graphNamespace:'me_who',sourceId:`codebase:${workflowId}`}).success).toBe(false);
 });
});

describe('Who slice is a separate private domain',()=>{
 const root='who:user:'+'a'.repeat(64);
 const empty={protocolVersion:1,workflowId,subjectRootId:root,graphRevision:0,sourceWatermarks:[],graphSlice:{schema_version:'graph-slice/0.1',slice_id:'slice:who:fixture',graph:'me_who',as_of_time:'2026-10-06T00:00:00Z',root_ids:[],summary:'本人当前项目',nodes:[],edges:[],evidence_handles:[],excluded:{superseded:[],unauthorized:[]},truncated:false},candidates:[],reviewHistory:[]};
 it('accepts empty private slice and rejects default Brain/cache or extra identities',()=>{
  expect(scopedWhoGraphSliceSchema.parse(empty)).toEqual(empty);
  for(const patch of [{graphSlice:{...empty.graphSlice,graph:'me_brain'}},{subjectRootId:'who:user:person:legacy'},{ownerRef:'person:forged'},{derivedSummary:{}},{sourceWatermarks:[{sourceId:`codebase:${workflowId}`,sourceRevision:1,contentHash:'a'.repeat(64)}]}])expect(scopedWhoGraphSliceSchema.safeParse({...empty,...patch}).success).toBe(false);
 });
 it('rejects foreign roots, unreviewed facts and arbitrary candidate graphs',()=>{
  const fake={schema_version:'graph-node/0.1',id:root,graph:'me_who',type:'User',label:'本人',properties:{subject_root_id:root},authority:'candidate',confirmation_status:'pending',status:'current',valid_from:null,valid_to:null,sensitivity:'personal_private',source_refs:[]};
  expect(scopedWhoGraphSliceSchema.safeParse({...empty,graphSlice:{...empty.graphSlice,nodes:[fake]}}).success).toBe(false);
  const candidate={changeId:'candidate:fake',sourceId,sourceRevision:1,sourceHash:'b'.repeat(64),expectedPayloadHash:'c'.repeat(64),reviewStatus:'pending',payload:{...fake,graph:'me_brain'}};
  expect(scopedWhoGraphSliceSchema.safeParse({...empty,candidates:[candidate]}).success).toBe(false);
 });
});

const whoGolden=JSON.parse(readFileSync(new URL('../fixtures/who-source-v1.json',import.meta.url),'utf8'));
it('accepts real synthetic pending and human-reviewed Who slices',()=>{
 for(const slice of whoGolden.slices)expect(scopedWhoGraphSliceSchema.parse(slice)).toEqual(slice);
});
it('rejects a real pending Who candidate in the default Brain envelope',()=>{
 const pending=whoGolden.slices.find((slice:any)=>slice.candidates.length>0);
 expect(pending).toBeDefined();
 const brain={protocolVersion:1,workflowId:pending.workflowId,graphRevision:0,sourceWatermarks:pending.sourceWatermarks,graphSlice:{...pending.graphSlice,graph:'me_brain'},candidates:pending.candidates,reviewHistory:[]};
 expect(scopedGraphSliceSchema.safeParse(brain).success).toBe(false);
});

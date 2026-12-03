import { z } from 'zod';
import { processConversationEvidenceSchema } from './graphSlice.js';
import { canvasSessionSourceIdSchema } from './reviewCommand.js';
const hash=z.string().regex(/^[a-f0-9]{64}$/);
export const whoSubjectRootIdSchema=z.string().regex(/^who:user:[a-f0-9]{64}$/);
const sources=z.array(canvasSessionSourceIdSchema).max(1000).refine(ids=>new Set(ids).size===ids.length,'Source identities must be unique').meta({uniqueItems:true});
export const whoReadCommandSchema=z.object({protocolVersion:z.literal(1),workflowId:z.uuid(),graphNamespace:z.literal('me_who'),sourceIds:sources.optional()}).strict();
export const whoReadIntentRequestSchema=z.object({protocolVersion:z.literal(1),workRef:z.string().min(1).max(256),sourceSequence:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),command:whoReadCommandSchema}).strict();
const scope={protocolVersion:z.literal(1),familyRef:z.string().min(1).max(256),personRef:z.string().min(1).max(256),actorContextRef:z.string().min(1).max(256),workflowId:z.uuid(),aclVersion:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),allowedSourceIds:sources,graphNamespace:z.literal('me_who'),subjectRootId:whoSubjectRootIdSchema,actorKind:z.literal('person')};
export const whoScopeAuthorizationSchema=z.discriminatedUnion('action',[
 z.object({...scope,action:z.literal('read'),readCommandHash:hash,reviewCommandHash:z.null()}).strict(),
 z.object({...scope,action:z.literal('review'),readCommandHash:z.null(),reviewCommandHash:hash}).strict()
]);
export type WhoReadCommand=z.infer<typeof whoReadCommandSchema>;
export type WhoReadIntentRequest=z.infer<typeof whoReadIntentRequestSchema>;
export type WhoScopeAuthorization=z.infer<typeof whoScopeAuthorizationSchema>;

const id=z.string().min(1).max(512);
const revision=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const time=z.iso.datetime({offset:true}).nullable();
const properties=z.record(z.string(),z.json());
const refs=z.array(processConversationEvidenceSchema).min(1);
function whoObjects(pending:boolean){
 const authority=pending?z.literal('candidate'):z.literal('human_confirmed');
 const confirmation=pending?z.literal('pending'):z.literal('human_confirmed');
 const common={id,graph:z.literal('me_who'),properties,authority,confirmation_status:confirmation,valid_from:time,valid_to:time,sensitivity:z.literal('personal_private'),source_refs:refs};
 const node=z.object({...common,schema_version:z.literal('graph-node/0.1'),type:z.enum(['User','Preference','CollaborationRule']),label:z.string(),status:z.literal('current')}).strict();
 const edge=z.object({...common,schema_version:z.literal('graph-edge/0.1'),type:z.enum(['PREFERS','HAS_COLLABORATION_RULE']),from_id:whoSubjectRootIdSchema,to_id:id,confidence:z.number().min(0).max(1)}).strict();
 return {node,edge};
}
const facts=whoObjects(false),pending=whoObjects(true);
const provenance={changeId:id,sourceId:canvasSessionSourceIdSchema,sourceRevision:revision,sourceHash:hash};
const history=z.discriminatedUnion('status',[
 z.object({...provenance,status:z.literal('approved'),graphRevision:revision.nullable(),approvedObjectId:id,expectedPayloadHash:hash}).strict(),
 z.object({...provenance,status:z.literal('rejected'),graphRevision:revision.nullable()}).strict(),
 z.object({...provenance,status:z.literal('withdrawn'),graphRevision:revision.nullable(),approvedObjectId:id,expectedPayloadHash:hash,withdrawalEffect:z.enum(['support','object'])}).strict()
]);
export const scopedWhoGraphSliceSchema=z.object({protocolVersion:z.literal(1),workflowId:z.uuid(),subjectRootId:whoSubjectRootIdSchema,graphRevision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),sourceWatermarks:z.array(z.object({sourceId:canvasSessionSourceIdSchema,sourceRevision:revision,contentHash:hash}).strict()),graphSlice:z.object({schema_version:z.literal('graph-slice/0.1'),slice_id:id,graph:z.literal('me_who'),as_of_time:z.iso.datetime({offset:true}),root_ids:z.array(whoSubjectRootIdSchema),summary:z.string(),nodes:z.array(facts.node),edges:z.array(facts.edge),evidence_handles:z.array(processConversationEvidenceSchema),excluded:z.object({superseded:z.array(id),unauthorized:z.array(z.never()).max(0)}).strict(),truncated:z.boolean()}).strict(),candidates:z.array(z.object({...provenance,expectedPayloadHash:hash,reviewStatus:z.literal('pending'),payload:z.union([pending.node,pending.edge])}).strict()),reviewHistory:z.array(history)}).strict().superRefine((value,ctx)=>{
 const fail=(message:string)=>ctx.addIssue({code:'custom',message});
 const watermarks=new Map(value.sourceWatermarks.map(w=>[w.sourceId,w]));
 const nodes=new Map(value.graphSlice.nodes.map(n=>[n.id,n]));
 const objects=[...value.graphSlice.nodes,...value.graphSlice.edges,...value.candidates.map(c=>c.payload)];
 if(watermarks.size!==value.sourceWatermarks.length||nodes.size!==value.graphSlice.nodes.length)fail('Duplicate graph/source identity');
 for(const object of objects){
  if(object.properties.subject_root_id!==value.subjectRootId)fail('Who object must belong to the exact trusted subject root');
  if(object.schema_version==='graph-node/0.1'&&object.type==='User'&&object.id!==value.subjectRootId)fail('Foreign User root');
  if(object.schema_version==='graph-edge/0.1'&&object.from_id!==value.subjectRootId)fail('Who edge must begin at the trusted subject');
  for(const ref of object.source_refs){
   const a=ref.source_anchor.value,w=watermarks.get(a.source_id);
   if(a.workflow_id!==value.workflowId||!w||a.source_revision>w.sourceRevision||a.source_revision===w.sourceRevision&&a.snapshot_hash!==w.contentHash||a.source_id!==`canvas:session:${a.session_id}`||a.source_revision!==a.transcript_version)fail('Who evidence must bind owned immutable session/version');
  }
 }
 if(value.graphSlice.root_ids.length>1||value.graphSlice.root_ids.some(root=>root!==value.subjectRootId||nodes.get(root)?.type!=='User'))fail('Invalid trusted Who root');
 if(value.graphSlice.nodes.length&&nodes.get(value.subjectRootId)?.type!=='User')fail('Who facts require reviewed trusted root');
 for(const edge of value.graphSlice.edges){const target=nodes.get(edge.to_id);if(nodes.get(edge.from_id)?.type!=='User'||target?.type!==(edge.type==='PREFERS'?'Preference':'CollaborationRule'))fail('Who endpoint type mismatch');}
 for(const entry of [...value.candidates,...value.reviewHistory]){const w=watermarks.get(entry.sourceId);if(!w||entry.sourceRevision>w.sourceRevision||entry.sourceRevision===w.sourceRevision&&entry.sourceHash!==w.contentHash)fail('Who candidate/history must bind visible source version');}
 for(const candidate of value.candidates)if(candidate.payload.source_refs.some(ref=>{const a=ref.source_anchor.value;return a.source_id!==candidate.sourceId||a.source_revision!==candidate.sourceRevision||a.snapshot_hash!==candidate.sourceHash;}))fail('Who pending provenance mismatch');
 const allRefs=new Set(value.graphSlice.nodes.flatMap(n=>n.source_refs).concat(value.graphSlice.edges.flatMap(e=>e.source_refs)).map(r=>JSON.stringify(r)));
 if(value.graphSlice.evidence_handles.some(r=>!allRefs.has(JSON.stringify(r))))fail('Evidence handle has no visible fact support');
});
export type ScopedWhoGraphSlice=z.infer<typeof scopedWhoGraphSliceSchema>;

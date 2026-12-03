import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {canonicalIntegrationJson} from '../packages/contracts/dist/workAuthorization.js';
import {structuredDocumentSchema,documentSourceSnapshotSchema,renderStructuredDocument,documentBlockText,documentSourceCanonicalContent} from '../packages/contracts/dist/documentSource.js';
import {scopedGraphSliceSchema} from '../packages/contracts/dist/graphSlice.js';
const sha=text=>createHash('sha256').update(text).digest('hex');
const uuid=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const workflowId=uuid(1),documentId=uuid(2);
const common=(id,page=null,references=[])=>({id,page,raw:`Native ${id} raw 🚀\ud800`,references});
const blocks=[
 {...common('text:1',null,['claim:5','dangling:literal']),type:'text',text:'A literal observation, not a fact assertion.'},
 {...common('figure:2',1),type:'figure',svg:'<svg><text>&lt;literal&gt; "quoted" \\ path</text></svg>',caption:'Authored diagram'},
 {...common('table:3',2,['formula:4']),type:'table',headers:['Distance','Duration'],rows:[['1.25','0.1']],units:['m',null]},
 {...common('formula:4',null),type:'formula',expression:'v = d / t',symbols:[{symbol:'d',meaning:'distance',unit:'m'},{symbol:'t',meaning:'duration',unit:null}]},
 {...common('claim:5',3,['text:1']),type:'claim',claimNumber:'01.a',text:'An author-provided claim, unverified.',verification:'unverified'},
 {...common('unknown:6',null),type:'unknown',reason:'Retained authored content; no interpretation'}
];
const content=JSON.parse('{"signedZero":-0,"10":1e+21,"2":0.1,"text":"Captured 🚀 source \\ud800","content":[{"text":"not chosen"}],"𐀀":1e-7,"":1.2345678901234567,"__proto__":{"literal":"data"},"constructor":{"prototype":"data"},"toString":"literal"}');
const sourceCanonical=canonicalIntegrationJson(content);
const source={sessionId:uuid(3),messageId:uuid(4),runId:uuid(5),transcriptVersion:0,content,text:content.text,hash:sha(sourceCanonical)};
const snapshots=[];
for(const documentRevision of [1,2]){
 const previous=snapshots[0]??null;
 const document=structuredDocumentSchema.parse({namespace:'canvas.structured-document',schema_version:1,documentId,documentRevision,previousArtifactId:documentRevision===1?null:previous.artifactId,blocks:documentRevision===1?blocks:blocks.map(b=>b.id==='text:1'?{...b,text:'Version two literal observation.'}:b)});
 const artifactId=uuid(10+documentRevision);
 const base={protocolVersion:1,workflowId,proposalId:uuid(20+documentRevision),artifactId,sourceId:`canvas:artifact:${artifactId}`,sourceRevision:1,artifactRevision:1,acceptedTrunkRevisionId:uuid(30+documentRevision),document,renderedText:renderStructuredDocument(document),source,previousArtifactHash:documentRevision===1?null:previous.artifactHash,verification:'unverified',sourceCanonical,blockCanonicals:document.blocks.map(b=>({blockId:b.id,canonical:canonicalIntegrationJson(b)}))};
 const artifactCanonical=canonicalIntegrationJson(documentSourceCanonicalContent(base));const artifactHash=sha(artifactCanonical);
 snapshots.push(documentSourceSnapshotSchema.parse({...base,artifactCanonical,artifactHash,snapshotHash:artifactHash}));
}
const requests=snapshots.map((s,i)=>({protocolVersion:1,workflowId,proposalId:s.proposalId,artifactId:s.artifactId,artifactHash:s.artifactHash,commandKey:`synthetic-document-${i+1}`}));
const receipts=snapshots.map((s,i)=>({...requests[i],sourceId:s.sourceId,sourceRevision:1,snapshotHash:s.artifactHash,documentId,documentRevision:s.document.documentRevision,artifactRevision:1,acceptedTrunkRevisionId:s.acceptedTrunkRevisionId,runId:`ingestion:document:${sha(s.artifactId)}`,candidateCount:16,fragmentCount:7,status:'completed',verification:'unverified'}));
function anchor(s,objectId,block){return {type:'document_structure',value:{workflow_id:workflowId,source_id:s.sourceId,source_revision:1,snapshot_hash:s.artifactHash,proposal_id:s.proposalId,artifact_id:s.artifactId,artifact_revision:1,artifact_hash:s.artifactHash,accepted_trunk_revision_id:s.acceptedTrunkRevisionId,document_id:documentId,document_revision:s.document.documentRevision,block_id:block?.id??null,page:block?.page??null,fragment_hash:block?sha(s.blockCanonicals.find(p=>p.blockId===block.id).canonical):s.artifactHash,stable_object_id:objectId}};}
const evidenceResponses=[];
const projection={verification:'unverified',compositionReview:'human_confirmed',nodes:[],edges:[]};
const graphSlices=[];
for(const s of snapshots){
 const base=`document:artifact:${s.artifactId}`;
 const props={verification:'unverified',document_id:documentId,document_revision:s.document.documentRevision,artifact_id:s.artifactId,artifact_hash:s.artifactHash};
 const physical=`source:document:${sha(s.artifactId)}`;
 const ref=(objectId,block)=>({source_id:physical,document_id:documentId,version_id:s.artifactId,content_fragment_id:`fragment:document:${sha(`${physical}:${block?.id??'version'}`)}`,source_anchor:anchor(s,objectId,block)});
 const common=(objectId,block)=>({id:objectId,graph:'me_brain',authority:'human_confirmed',confirmation_status:'human_confirmed',valid_from:null,valid_to:null,sensitivity:'project_private',source_refs:[ref(objectId,block)]});
 projection.nodes.push({...common(base,null),schema_version:'graph-node/0.1',type:'DocumentVersion',label:`Document ${documentId} V${s.document.documentRevision}`,status:'current',properties:{...props,block_count:6,previous_artifact_id:s.document.previousArtifactId,previous_artifact_hash:s.previousArtifactHash}});
 evidenceResponses.push({protocolVersion:1,anchor:anchor(s,base,null),snapshot:s,selectedBlock:null,selectedBlockText:null});
 for(const [ordinal,b] of s.document.blocks.entries()){
  const objectId=`${base}:block:${b.id}`;const containsId=`${base}:contains:${b.id}`;
  projection.nodes.push({...common(objectId,b),schema_version:'graph-node/0.1',type:'DocumentBlock',label:`${b.type} ${b.id}`,status:'current',properties:{...props,block_id:b.id,block_type:b.type,ordinal,page:b.page,unresolved_references:b.references.filter(id=>!s.document.blocks.some(target=>target.id===id))}});
  projection.edges.push({...common(containsId,b),schema_version:'graph-edge/0.1',type:'DOCUMENT_CONTAINS',from_id:base,to_id:objectId,confidence:1,properties:{...props,block_id:b.id}});
  evidenceResponses.push({protocolVersion:1,anchor:anchor(s,objectId,b),snapshot:s,selectedBlock:b,selectedBlockText:documentBlockText(s.document,b.id)});
  for(const target of b.references.filter(id=>s.document.blocks.some(target=>target.id===id))){
   const referenceId=`${base}:reference:${b.id.length}:${b.id}:${target.length}:${target}`;
   projection.edges.push({...common(referenceId,b),schema_version:'graph-edge/0.1',type:'AUTHORED_REFERENCE',from_id:objectId,to_id:`${base}:block:${target}`,confidence:1,properties:{...props,declaring_block_id:b.id,target_block_id:target}});
   evidenceResponses.push({protocolVersion:1,anchor:anchor(s,referenceId,b),snapshot:s,selectedBlock:b,selectedBlockText:documentBlockText(s.document,b.id)});
  }
 }
}
const baseSlice={protocolVersion:1,workflowId,graphRevision:1,sourceWatermarks:snapshots.map(s=>({sourceId:s.sourceId,sourceRevision:1,contentHash:s.artifactHash})),graphSlice:{schema_version:'graph-slice/0.1',slice_id:'slice:document:golden',graph:'me_brain',as_of_time:'2026-10-05T00:00:00Z',root_ids:[],summary:'Document structure · composition reviewed · claims/references unverified',nodes:[],edges:[],evidence_handles:[],excluded:{superseded:[],unauthorized:[]},truncated:false},candidates:[],reviewHistory:[]};
graphSlices.push(scopedGraphSliceSchema.parse({...baseSlice,documentStructure:projection}));
graphSlices.push(scopedGraphSliceSchema.parse({...baseSlice,candidates:[...projection.nodes,...projection.edges].map(o=>({changeId:`candidate:document:${sha(o.id)}`,sourceId:o.source_refs[0].source_anchor.value.source_id,sourceRevision:1,sourceHash:o.properties.artifact_hash,expectedPayloadHash:sha(canonicalIntegrationJson(o)),reviewStatus:'pending',payload:{...o,authority:'candidate',confirmation_status:'pending'}}))}));
const graphMutation=(name,graph,mutate)=>{
 const input=structuredClone(graph);mutate(input);return {name,schema:'graph',input};
};
const negativeCases=[
 {name:'forged-artifact-hash',schema:'snapshot',input:{...snapshots[0],artifactHash:'0'.repeat(64)}},
 {name:'logical-native-revision-confusion',schema:'snapshot',input:{...snapshots[1],sourceRevision:2}},
 {name:'duplicate-block-proofs',schema:'snapshot',input:{...snapshots[0],blockCanonicals:[...snapshots[0].blockCanonicals,snapshots[0].blockCanonicals[0]]}},
 {name:'evidence-selected-block-mismatch',schema:'evidence',input:{...evidenceResponses[1],selectedBlock:snapshots[0].document.blocks[1]}},
 {name:'projection-contamination',schema:'graph',input:{...baseSlice,graphSlice:{...baseSlice.graphSlice,nodes:[projection.nodes[0]]}}},
 {name:'watermark-forgery',schema:'graph',input:{...baseSlice,documentStructure:projection,sourceWatermarks:snapshots.map(s=>({sourceId:s.sourceId,sourceRevision:2,contentHash:s.artifactHash}))}},
 graphMutation('selected-block-edge-fragment-mismatch',graphSlices[0],s=>{s.documentStructure.edges[0].source_refs[0].content_fragment_id='fragment:document:'+'f'.repeat(64);}),
 graphMutation('selected-block-edge-physical-source-mismatch',graphSlices[0],s=>{s.documentStructure.edges[0].source_refs[0].source_id='source:document:'+'f'.repeat(64);}),
 graphMutation('distinct-block-fragment-collision',graphSlices[0],s=>{s.documentStructure.nodes[2].source_refs[0].content_fragment_id=s.documentStructure.nodes[1].source_refs[0].content_fragment_id;}),
 graphMutation('pending-immutable-artifact-locator-conflict',graphSlices[1],s=>{s.candidates[1].payload.source_refs[0].source_anchor.value.accepted_trunk_revision_id=uuid(999);})
];
await writeFile(new URL('../packages/contracts/fixtures/document-source-v1.json',import.meta.url),JSON.stringify({snapshots,requests:{exports:requests.map(({commandKey,...request})=>request),imports:requests,reviews:['approve','reject'].map(decision=>({protocolVersion:1,workflowId,sourceId:snapshots[1].sourceId,sourceRevision:1,sourceHash:snapshots[1].artifactHash,changeId:graphSlices[1].candidates.find(c=>c.sourceId===snapshots[1].sourceId).changeId,expectedPayloadHash:graphSlices[1].candidates.find(c=>c.sourceId===snapshots[1].sourceId).expectedPayloadHash,commandKey:`synthetic-${decision}-v2`,decision,reason:'Review native composition; content remains unverified'}))},receipts,evidenceResponses,graphSlices,negativeCases},null,2)+'\n');
console.log(JSON.stringify({artifactHashes:snapshots.map(s=>s.artifactHash),sourceHash:source.hash,blockHashes:snapshots.map(s=>s.blockCanonicals.map(p=>sha(p.canonical)))}));

import {describe,it,expect} from 'vitest';
import {createHash} from 'node:crypto';
import {canonicalIntegrationJson} from '../src/workAuthorization.js';
import {reviewSourceIdSchema} from '../src/reviewCommand.js';
import * as documentContracts from '../src/index.js';
const uuid='11111111-1111-4111-8111-111111111111';
const sha=async(text:string)=>createHash('sha256').update(text).digest('hex');
it('accepts immutable artifact UUID source IDs',()=>{expect(reviewSourceIdSchema.safeParse(`canvas:artifact:${uuid}`).success).toBe(true);});
it('exports strict native document federation schemas and proof helpers',()=>{
 for(const name of ['structuredDocumentSchema','documentSourceSnapshotSchema','documentSourceEvidenceResponseSchema','verifyDocumentSourceSnapshot','documentStructureSchema'])expect(documentContracts).toHaveProperty(name);
});
import {documentSourceSnapshotSchema,documentSourceEvidenceResponseSchema,structuredDocumentSchema,renderStructuredDocument,documentBlockText,verifyDocumentSourceSnapshot,documentSourceCanonicalContent} from '../src/documentSource.js';
async function snapshot(){
 const document={namespace:'canvas.structured-document',schema_version:1,documentId:uuid,documentRevision:1,previousArtifactId:null,blocks:[{id:'a:b',page:null,raw:'𝌆\\ud800',references:['missing'],type:'text',text:'literal'}]} as const;
 const source={sessionId:uuid,messageId:uuid,runId:uuid,transcriptVersion:0,content:JSON.parse('{"text":"captured","__proto__":{"x":1},"constructor":2,"2":0.1,"𐀀":1e-7,"":1e21}'),text:'captured',hash:''};
 const sourceCanonical=canonicalIntegrationJson(source.content);source.hash=await sha(sourceCanonical);
 const renderedText=renderStructuredDocument(document as never);
 const body={type:'structured-document',document,renderedText,source,previousArtifactHash:null,verification:'unverified'};
 const artifactCanonical=canonicalIntegrationJson(body);const artifactHash=await sha(artifactCanonical);
 return {protocolVersion:1,workflowId:uuid,proposalId:uuid,artifactId:uuid,artifactHash,sourceId:`canvas:artifact:${uuid}`,sourceRevision:1,snapshotHash:artifactHash,artifactRevision:1,acceptedTrunkRevisionId:uuid,document,renderedText,source,previousArtifactHash:null,verification:'unverified',artifactCanonical,sourceCanonical,blockCanonicals:document.blocks.map(b=>({blockId:b.id,canonical:canonicalIntegrationJson(b)}))};
}
describe('native snapshot proofs',()=>{
 it('preserves JS JSON numbers, Unicode, prototype-sensitive keys and captured text',async()=>{const s=await snapshot();const parsed=await verifyDocumentSourceSnapshot(s,sha);expect(parsed.source.content).toEqual(s.source.content);expect(Object.hasOwn(parsed.source.content as object,'__proto__')).toBe(true);expect(canonicalIntegrationJson(documentSourceCanonicalContent(parsed))).toBe(s.artifactCanonical);});
 it.each(['artifactCanonical','sourceCanonical','renderedText','artifactHash','snapshotHash'])('rejects forged %s',async field=>{const s=await snapshot();(s as unknown as Record<string,unknown>)[field]='0'.repeat(64);await expect(verifyDocumentSourceSnapshot(s,sha)).rejects.toThrow();});
 it('rejects a structurally matching forged native hash in async verifier',async()=>{const s=await snapshot();s.artifactHash=s.snapshotHash='0'.repeat(64);expect(documentSourceSnapshotSchema.safeParse(s).success).toBe(true);await expect(verifyDocumentSourceSnapshot(s,sha)).rejects.toThrow();});
 it('rejects duplicate and missing block proofs, reordered proofs and extra wire fields',async()=>{const s=await snapshot();for(const v of [{...s,blockCanonicals:[]},{...s,blockCanonicals:[...s.blockCanonicals,...s.blockCanonicals]},{...s,previousArtifactId:uuid},{...s,sourceRevision:2},{...s,previousArtifactHash:'1'.repeat(64)}])expect(documentSourceSnapshotSchema.safeParse(v).success).toBe(false);});
 it('requires native safe integers, unique refs, native table dimensions and predecessor rules',async()=>{const s=await snapshot();const d=s.document;for(const bad of [{...d,documentRevision:2},{...d,documentRevision:Number.MAX_SAFE_INTEGER+1},{...d,blocks:[{...d.blocks[0],page:Number.MAX_SAFE_INTEGER+1}]},{...d,blocks:[...d.blocks,...d.blocks]},{...d,blocks:[{...d.blocks[0],references:['x','x']}]},{...d,blocks:[{id:'t',page:null,raw:'',references:[],type:'table',headers:['a'],rows:[[]],units:[]}]}])expect(structuredDocumentSchema.safeParse(bad).success).toBe(false);});
 it('binds evidence to exact native block, text, page and artifact fields',async()=>{const s=await snapshot();const anchor={type:'document_structure',value:{workflow_id:uuid,source_id:s.sourceId,source_revision:1,snapshot_hash:s.artifactHash,proposal_id:uuid,artifact_id:uuid,artifact_revision:1,artifact_hash:s.artifactHash,accepted_trunk_revision_id:uuid,document_id:uuid,document_revision:1,block_id:'a:b',page:null,fragment_hash:await sha(s.blockCanonicals[0]!.canonical),stable_object_id:`document:artifact:${uuid}:block:a:b`}};const response={protocolVersion:1,anchor,snapshot:s,selectedBlock:s.document.blocks[0],selectedBlockText:documentBlockText(s.document as never,'a:b')};expect(documentSourceEvidenceResponseSchema.safeParse(response).success).toBe(true);for(const bad of [{...response,selectedBlock:null},{...response,selectedBlockText:'wrong'},{...response,anchor:{...anchor,value:{...anchor.value,page:1}}},{...response,anchor:{...anchor,value:{...anchor.value,artifact_revision:2}}}])expect(documentSourceEvidenceResponseSchema.safeParse(bad).success).toBe(false);});
});
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {z} from 'zod';
import {documentSourceExportRequestSchema,documentSourceImportRequestSchema,documentSourceImportReceiptSchema,documentSourceEvidenceRequestSchema,documentStructureAnchorSchema,resolveDocumentReferences} from '../src/documentSource.js';
import {scopedGraphSliceSchema} from '../src/graphSlice.js';
import {reviewCommandSchema} from '../src/reviewCommand.js';
const golden=JSON.parse(readFileSync(new URL('../fixtures/document-source-v1.json',import.meta.url),'utf8'));
it('verifies the shared six-variant V1/V2 golden proofs and every selected block',async()=>{
 for(const s of golden.snapshots){expect(await verifyDocumentSourceSnapshot(s,sha)).toEqual(s);expect(s.document.blocks.map((b:{type:string})=>b.type)).toEqual(['text','figure','table','formula','claim','unknown']);expect(resolveDocumentReferences(s.document).some(r=>r.target===null)).toBe(true);}
 expect(golden.snapshots[1].document.documentRevision).toBe(2);expect(golden.snapshots[1].sourceRevision).toBe(1);expect(golden.snapshots[1].document.previousArtifactId).toBe(golden.snapshots[0].artifactId);expect(golden.snapshots[1].previousArtifactHash).toBe(golden.snapshots[0].artifactHash);
 for(const receipt of golden.receipts)expect(documentSourceImportReceiptSchema.parse(receipt)).toEqual(receipt);
 for(const response of golden.evidenceResponses){expect(documentSourceEvidenceResponseSchema.parse(response)).toEqual(response);const a=response.anchor.value;expect(a.fragment_hash).toBe(await sha(a.block_id===null?response.snapshot.artifactCanonical:response.snapshot.blockCanonicals.find((b:{blockId:string})=>b.blockId===a.block_id).canonical));}
 for(const graph of golden.graphSlices)expect(scopedGraphSliceSchema.parse(graph)).toEqual(graph);
 for(const command of golden.requests.reviews){expect(reviewCommandSchema.parse(command)).toEqual(command);expect(command.sourceRevision).toBe(1);}
});
it('rejects shared negative fixtures in behavioral schemas',()=>{
 const schemas={snapshot:documentSourceSnapshotSchema,evidence:documentSourceEvidenceResponseSchema,graph:scopedGraphSliceSchema};
 for(const item of golden.negativeCases)expect(schemas[item.schema as keyof typeof schemas].safeParse(item.input).success,item.name).toBe(false);
});
it('separates JSON schema shape acceptance from behavioral proof validation',async()=>{
 const s=await snapshot();s.renderedText='forged';const Ajv2020=createRequire(import.meta.url)('ajv/dist/2020.js').default;
 const validate=new Ajv2020({validateFormats:false}).compile(z.toJSONSchema(documentSourceSnapshotSchema));expect(validate(s)).toBe(true);expect(documentSourceSnapshotSchema.safeParse(s).success).toBe(false);
});
it('keeps requests strict, keys unnormalized and receipt revisions artifact-bound',()=>{
 const request=golden.requests.imports[0];expect(documentSourceImportRequestSchema.parse({...request,commandKey:'  '})).toHaveProperty('commandKey','  ');
 for(const key of ['body','previousArtifactId','accepted','url','sourceId'])expect(documentSourceImportRequestSchema.safeParse({...request,[key]:'forged'}).success).toBe(false);
 const {commandKey,...exp}=request;expect(documentSourceExportRequestSchema.parse(exp)).toEqual(exp);expect(documentSourceExportRequestSchema.safeParse(request).success).toBe(false);
 expect(documentSourceEvidenceRequestSchema.safeParse({protocolVersion:1,anchor:golden.evidenceResponses[0].anchor,body:'injected'}).success).toBe(false);
 for(const patch of [{artifactRevision:true},{sourceRevision:2},{snapshotHash:'0'.repeat(64)},{sourceId:`canvas:document:${uuid}`},{candidateCount:-1},{fragmentCount:0},{documentRevision:Number.MAX_SAFE_INTEGER+1},{acceptedTrunkRevisionId:null}])expect(documentSourceImportReceiptSchema.safeParse({...golden.receipts[0],...patch}).success).toBe(false);
});
it('rejects duplicate literals, invalid counts/types, UTF16 rendering and UTF8 document bounds',()=>{
 const original=golden.snapshots[0].document;
 for(const patch of [{blocks:[]},{blocks:Array(101).fill(original.blocks[0])},{blocks:[{...original.blocks[4],claimNumber:1}]},{blocks:[{...original.blocks[0],page:true}]},{blocks:[{...original.blocks[0],text:'🚀'.repeat(6000)}]},{blocks:original.blocks.map((b:object,i:number)=>({...b,raw:'x'.repeat(12000),id:`many${i}`}))}])expect(structuredDocumentSchema.safeParse({...original,...patch}).success).toBe(false);
 const reversed=structuredClone(golden.snapshots[0]);reversed.blockCanonicals.reverse();expect(documentSourceSnapshotSchema.safeParse(reversed).success).toBe(false);
});
it('independently verifies source hash despite a matching rehashed artifact',async()=>{
 const s=await snapshot();s.source.hash='0'.repeat(64);s.artifactCanonical=canonicalIntegrationJson(documentSourceCanonicalContent(s as never));s.artifactHash=s.snapshotHash=await sha(s.artifactCanonical);expect(documentSourceSnapshotSchema.safeParse(s).success).toBe(true);await expect(verifyDocumentSourceSnapshot(s,sha)).rejects.toThrow();
});
it('preserves boolean-number distinction in captured source canonical proof',async()=>{
 const s=await snapshot();s.source.content.text=true;s.source.text='';expect(documentSourceSnapshotSchema.safeParse(s).success).toBe(false);
});
it('requires version-null block/page and unambiguous colon block authored edge IDs',()=>{
 const a=golden.evidenceResponses[0].anchor;expect(documentStructureAnchorSchema.safeParse({...a,value:{...a.value,page:1}}).success).toBe(false);
 const block=golden.evidenceResponses.find((r:{anchor:{value:{stable_object_id:string}}})=>r.anchor.value.stable_object_id.includes(':reference:')).anchor;
 expect(documentStructureAnchorSchema.safeParse(block).success).toBe(true);expect(documentStructureAnchorSchema.safeParse({...block,value:{...block.value,stable_object_id:block.value.stable_object_id.replace(':6:text:1',':5:text:1')}}).success).toBe(false);
});

it('uses native JS signed-zero serialization and recursive captured-message text',async()=>{
 const s=await snapshot();s.source.content=JSON.parse('{"signedZero":-0,"content":[{"text":"one"},{"content":["two",{"text":"three"}]}]}');s.source.text='one\ntwo\nthree';s.sourceCanonical=canonicalIntegrationJson(s.source.content);s.source.hash=await sha(s.sourceCanonical);s.artifactCanonical=canonicalIntegrationJson(documentSourceCanonicalContent(s as never));s.artifactHash=s.snapshotHash=await sha(s.artifactCanonical);expect(s.sourceCanonical).toContain('"signedZero":0');expect(await verifyDocumentSourceSnapshot(s,sha)).toHaveProperty('source.text','one\ntwo\nthree');
});

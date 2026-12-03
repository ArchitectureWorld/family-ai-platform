import { describe, expect, it } from 'vitest';
import {createHash} from 'node:crypto';
import * as contracts from '../src/index.js';
const api = contracts as unknown as Record<string, any>;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const header = {protocolVersion:1,workflowId:uuid(1),sessionId:uuid(2),sourceId:`canvas:session:${uuid(2)}`,sourceRevision:2,baseSourceRevision:1,transcriptVersion:2,title:'决定 😀',contentHash:'a'.repeat(64),scanId:uuid(3),eventId:uuid(4),scanMode:'full_snapshot',scanScope:'session_transcript',parserVersion:'canvas-process/1',authorizationFingerprint:'b'.repeat(64),expectedCount:3,pageSize:2};
const message = (n:number) => ({messageId:uuid(10+n),ordinal:n*7,role:'user',text:'决定',occurredAt:'2026-10-03T00:00:00Z'});
function schema(name:string) { expect(api[name],name).toBeDefined(); return api[name]; }
function digest(value:string) { return createHash('sha256').update(value,'utf8').digest('hex'); }
function cursor(offset:number) { expect(api.processScanCursorInput).toBeTypeOf('function'); return digest(api.processScanCursorInput(header,offset)); }
function page(offset=0) { return {...header,offset,cursor:offset===0?null:cursor(offset),nextCursor:offset===0?cursor(2):null,coverage:offset===0?'partial':'complete',truncated:false,completionMarker:offset!==0,messages:offset===0?[message(0),message(1)]:[message(2)]}; }
describe('immutable single-transcript process scan',()=>{
 it('exports distinct page, progress, completed and receipt schemas',()=>{ for(const name of ['canvasProcessScanPageSchema','canvasProcessScanProgressSchema','canvasProcessScanCompleteReceiptSchema','canvasProcessScanReceiptSchema']) schema(name); });
 it('accepts bounded pages with sparse ordinals and exact terminal closure',()=>{ for(const value of [page(),page(2)]) expect(schema('canvasProcessScanPageSchema').parse(value)).toEqual(value); });
 it('rejects tampered immutable header, partition, cursor and terminal metadata',()=>{
  const value=page(); for(const change of [{ownerRef:'forged'},{scanId:header.eventId},{sourceId:`canvas:session:${uuid(5)}`},{transcriptVersion:3},{baseSourceRevision:2},{expectedCount:0},{expectedCount:1001},{pageSize:0},{offset:1},{cursor:'c'.repeat(64)},{nextCursor:'invalid'},{completionMarker:true},{coverage:'complete'},{messages:[message(0)]},{messages:[message(0),message(0)]},{messages:[message(1),message(0)]},{pageSize:true},{expectedCount:1.5},{parserVersion:'other'},{scanScope:'project'}]) expect(schema('canvasProcessScanPageSchema').safeParse({...value,...change}).success,JSON.stringify(change)).toBe(false);
  for(const change of [{completionMarker:false},{nextCursor:cursor(2)},{coverage:'partial'},{truncated:true},{messages:[]}]) expect(schema('canvasProcessScanPageSchema').safeParse({...page(2),...change}).success).toBe(false);
 });
 it('retains failed/truncated bounded pages without terminal success',()=>{
  for(const change of [{coverage:'failed'},{truncated:true}]) expect(schema('canvasProcessScanPageSchema').safeParse({...page(),...change,nextCursor:null}).success).toBe(true);
  expect(schema('canvasProcessScanPageSchema').safeParse({...page(2),coverage:'failed'}).success).toBe(false);
 });
 it('binds cursors to the complete immutable header and produces cross-language hashes',()=>{
  expect(cursor(2)).toBe('6fcb15ea7dcf0bc358e5e03e466e3035e4ad9c30f1c0250d1e9cc0ca3916d000'); expect(cursor(2)).toBe(cursor(2));
  expect(digest(api.processScanCursorInput({...header,sourceRevision:3,transcriptVersion:3},2))).not.toBe(cursor(2));
  for(const [key,value] of Object.entries({...header,title:'other',scanId:uuid(6),eventId:uuid(7),contentHash:'c'.repeat(64),authorizationFingerprint:'d'.repeat(64),pageSize:1})) if(value!==header[key as keyof typeof header]) expect(digest(api.processScanCursorInput({...header,[key]:value},2))).not.toBe(cursor(2));
  expect(digest(api.processScanPayloadCanonical({z:'决定 😀',a:[1,null,true]}))).toBe('69411f42ee740a7a6b7ff0f3378cf1412e219575e47f20ddcee8e38a3b39b3aa');
 });
 it('keeps pending durable continuation separate from completed import receipts',()=>{
  const value={...header,state:'pending',pageOffset:0,pagePayloadHash:'c'.repeat(64),progress:{receivedCount:2,nextOffset:2,nextCursor:cursor(2)}};
  expect(schema('canvasProcessScanReceiptSchema').parse(value)).toEqual(value);
  for(const change of [{importReceipt:{}},{progress:{...value.progress,receivedCount:3}},{progress:{...value.progress,nextCursor:'invalid'}}]) expect(schema('canvasProcessScanReceiptSchema').safeParse({...value,...change}).success).toBe(false);
 });
 it('binds completed import identity and bounded non-destructive missing assessment',()=>{
  const value={...header,state:'completed',pageOffset:2,pagePayloadHash:'c'.repeat(64),receivedCount:3,importReceipt:{protocolVersion:1,eventId:header.eventId,sourceId:header.sourceId,sourceRevision:2,contentHash:header.contentHash,runId:'run:fixture',candidateCount:1},comparison:{status:'compared',baseSourceRevision:1,missingMessageIds:[uuid(50)]}};
  expect(schema('canvasProcessScanReceiptSchema').parse(value)).toEqual(value);
  for(const change of [{receivedCount:2},{pageOffset:0},{comparison:{...value.comparison,missingMessageIds:[uuid(50),uuid(50)]}},{comparison:{...value.comparison,baseSourceRevision:2}},{comparison:{status:'not_compared'}},{automaticWithdrawal:true}]) expect(schema('canvasProcessScanReceiptSchema').safeParse({...value,...change}).success).toBe(false);
  for(const key of ['eventId','sourceId','sourceRevision','contentHash']) expect(schema('canvasProcessScanReceiptSchema').safeParse({...value,importReceipt:{...value.importReceipt,[key]:key==='sourceRevision'?3:'forged'}}).success).toBe(false);
  for(const reason of ['no_baseline','unverified_baseline','scope_changed','parser_changed','authorization_changed']) expect(schema('canvasProcessScanReceiptSchema').safeParse({...value,comparison:{status:'not_compared',reason}}).success).toBe(true);
 });
 it('rejects ill-formed Unicode in the new scan while preserving old snapshot compatibility',()=>{
  for(const change of [{title:'\ud800'},{messages:[{...message(0),text:'\udfff'},message(1)]}]) expect(schema('canvasProcessScanPageSchema').safeParse({...page(),...change}).success).toBe(false);
  expect(()=>api.processScanCursorInput({...header,title:'\ud800'},2)).toThrow();
  expect(()=>api.processScanPayloadCanonical({text:'\udfff'})).toThrow();
 });
 it('keeps all generated scan schemas equal to the producer',async()=>{
  const {readFile}=await import('node:fs/promises'); const {z}=await import('zod');
  for(const [name,exportName] of [['process-scan-page-v1','canvasProcessScanPageSchema'],['process-scan-progress-v1','canvasProcessScanProgressSchema'],['process-scan-complete-receipt-v1','canvasProcessScanCompleteReceiptSchema'],['process-scan-receipt-v1','canvasProcessScanReceiptSchema']]) { const producer=schema(exportName!); expect(JSON.parse(await readFile(new URL(`../schemas/${name}.schema.json`,import.meta.url),'utf8'))).toEqual(z.toJSONSchema(producer)); }
 });
});

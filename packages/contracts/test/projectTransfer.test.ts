import {describe,it,expect} from "vitest";
import * as contracts from "../src/index.js";
const api=contracts as unknown as Record<string,{safeParse:(v:unknown)=>{success:boolean}}>;
const workflowId="11111111-1111-4111-8111-111111111111";
const request={schemaVersion:"project-transfer/1.0",workflowId,commandKey:"22222222-2222-4222-8222-222222222222",agentRef:"agent:personal-assistant",chatRef:"chat:source",messageRefs:["message:selected"]};
const snapshot={schemaVersion:"project-transfer/1.0",workflowId,transferRef:"project-transfer:source",state:"ready",snapshotHash:"sha256:"+"a".repeat(64),messages:[{messageRef:"message:selected",role:"user",text:"Only selected",attachmentRefs:["attachment:selected"]}],assets:[{attachmentRef:"attachment:selected",fileName:"note.txt",mediaType:"text/plain",sizeBytes:12,sha256:"b".repeat(64)}]};
describe("project-scoped transfer contract",()=>{
 it("exports strict target-scoped prepare and snapshot contracts",()=>{expect(api.projectTransferPrepareRequestSchema).toBeDefined();expect(api.projectTransferSnapshotSchema).toBeDefined();});
 it("accepts the exact selected messages and target without actor or browser scope",()=>{expect(api.projectTransferPrepareRequestSchema!.safeParse(request).success).toBe(true);});
 it("rejects claimed authority and duplicate source selections",()=>{for(const patch of [{actor:{role:"owner"}},{scope:"admin"},{messageRefs:["message:selected","message:selected"]}])expect(api.projectTransferPrepareRequestSchema!.safeParse({...request,...patch}).success).toBe(false);});
 it("accepts frozen selected text and associated assets",()=>{expect(api.projectTransferSnapshotSchema!.safeParse(snapshot).success).toBe(true);});
 it("rejects injected unselected assets and missing associated assets",()=>{expect(api.projectTransferSnapshotSchema!.safeParse({...snapshot,assets:[...snapshot.assets,{...snapshot.assets[0],attachmentRef:"attachment:unselected"}]}).success).toBe(false);expect(api.projectTransferSnapshotSchema!.safeParse({...snapshot,assets:[]}).success).toBe(false);});
 it("rejects duplicate message or asset rows and private owner chat metadata",()=>{for(const patch of [{messages:[...snapshot.messages,...snapshot.messages]},{assets:[...snapshot.assets,...snapshot.assets]},{chatRef:"chat:private"}])expect(api.projectTransferSnapshotSchema!.safeParse({...snapshot,...patch}).success).toBe(false);});
 it("does not accept browser claimed identity at finalize",()=>{const finalize={schemaVersion:"project-transfer/1.0",workflowId,transferRef:snapshot.transferRef,commandKey:request.commandKey};expect(api.projectTransferFinalizeRequestSchema!.safeParse(finalize).success).toBe(true);expect(api.projectTransferFinalizeRequestSchema!.safeParse({...finalize,personRef:"person:owner"}).success).toBe(false);});
});

it("bounds UTF-8 snapshot bytes at exactly 256KiB rather than character length",()=>{
 const messages=Array.from({length:100},(_,i)=>({messageRef:"message:m"+i,role:"user",text:"x",attachmentRefs:[]}));const value={...snapshot,messages,assets:[]};let remaining=262144-new TextEncoder().encode(JSON.stringify(value)).byteLength;
 for(const m of messages){const n=Math.min(remaining,11999);m.text+="x".repeat(n);remaining-=n;if(!remaining)break;}
 expect(remaining).toBe(0);expect(new TextEncoder().encode(JSON.stringify(value)).byteLength).toBe(262144);expect(api.projectTransferSnapshotSchema!.safeParse(value).success).toBe(true);
 messages[99]!.text+="x";expect(api.projectTransferSnapshotSchema!.safeParse(value).success).toBe(false);
 const multibyte={...snapshot,messages:Array.from({length:10},(_,i)=>({messageRef:"message:u"+i,role:"user",text:"中".repeat(10000),attachmentRefs:[]})),assets:[]};expect(JSON.stringify(multibyte).length).toBeLessThan(262144);expect(api.projectTransferSnapshotSchema!.safeParse(multibyte).success).toBe(false);
});
it("bounds message count and each message's associated assets",()=>{
 const messages=Array.from({length:100},(_,i)=>({messageRef:"message:m"+i,role:"user",text:"selected",attachmentRefs:[]}));expect(api.projectTransferSnapshotSchema!.safeParse({...snapshot,messages,assets:[]}).success).toBe(true);expect(api.projectTransferSnapshotSchema!.safeParse({...snapshot,messages:[...messages,{...messages[0],messageRef:"message:extra"}],assets:[]}).success).toBe(false);
 const assets=Array.from({length:11},(_,i)=>({...snapshot.assets[0],attachmentRef:"attachment:a"+i}));for(const count of [10,11]){const selected=assets.slice(0,count);expect(api.projectTransferSnapshotSchema!.safeParse({...snapshot,messages:[{...snapshot.messages[0],attachmentRefs:selected.map(a=>a.attachmentRef)}],assets:selected}).success).toBe(count===10);}
});
it("rejects private URL, nested authority, malformed target and hashes",()=>{
 for(const patch of [{workflowId:"not-a-workflow"},{snapshotHash:"bad"},{assets:[{...snapshot.assets[0],downloadUrl:"/private"}]},{messages:[{...snapshot.messages[0],actor:{role:"owner"}}]}])expect(api.projectTransferSnapshotSchema!.safeParse({...snapshot,...patch}).success).toBe(false);
 for(const patch of [{scope:"owner"},{workflowId:"not-a-workflow"},{actor:{personRef:"person:owner"}}])expect(api.projectTransferReadRequestSchema!.safeParse({schemaVersion:snapshot.schemaVersion,workflowId,transferRef:snapshot.transferRef,...patch}).success).toBe(false);
});

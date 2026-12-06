import assert from "node:assert/strict";
import {currentFamilyActionProof} from "./family-action-proof.mjs";
const TEST_KEY=Buffer.from("E".repeat(32));
let role="owner";
const authenticator={authenticate(ref:string,bearer:string){
 const map:Record<string,string>={ "session-one":"person-one","session-two":"person-two" };
 if(!map[ref]||bearer!=="fixture-token")return {status:"invalid"};
 return {status:"authenticated",context:{person:{personRef:map[ref]},family:{familyRef:"sample"},membership:{familyRole:role}}};
}};
const proof=(ref:string, action:string,args:Record<string,any>,confirmation:string|null)=>{
 role=ref==="session-one"?"owner":"adult";
 const request={headers:{authorization:"Bearer fixture-token","x-entry-session-ref":ref,"x-person-ref":"forged"}};
 return currentFamilyActionProof(request as never,{action,args,confirmation},{authenticator:authenticator as never,localKey:TEST_KEY,clock:()=>200000});
};
const bad={headers:{authorization:"Bearer wrong","x-entry-session-ref":"session-one"}};
assert.throws(()=>currentFamilyActionProof(bad as never,{action:"fixture.read",args:{},confirmation:null},{authenticator:authenticator as never,localKey:TEST_KEY,clock:()=>200000}));
assert.throws(()=>proof("session-one","fixture.configure",{value:1.5},null),/ACTION_PARAM_FORMAT/);
assert.throws(()=>proof("session-one","fixture.configure",{value:"长".repeat(2000)},null),/PRIVATE_ACTION_TOO_LARGE/);
const fixtures=["session-one","session-two"].map(ref=>[
  proof(ref,"fixture.configure",{value:"方案😀\u007f"},null),
  proof(ref,"fixture.read",{},null),proof(ref,"fixture.execute",{},"fixture-approval")
]);
process.stdout.write(JSON.stringify(fixtures));

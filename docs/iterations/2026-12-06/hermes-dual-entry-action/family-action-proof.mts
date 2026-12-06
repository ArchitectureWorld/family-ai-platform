import {createHmac, randomBytes} from "node:crypto";
import type {FastifyRequest} from "fastify";
import {requireEntryRequestWithSession, type EntrySessionAuthenticator} from "./entrySessionAuth.js";

type Part = string|boolean|null|number|Part[]|{[key:string]:Part};
type Command = { action:string; args:Record<string,Part>; confirmation:string|null };
const actionId = /^[a-z][a-z0-9_.-]{0,64}$/;
const opaqueRef = /^[!-~]{1,160}$/;
const canonical = (x:Part, depth=0):string => {
  if (depth>10) throw new Error("ACTION_TOO_DEEP");
  if (typeof x==="string") return JSON.stringify(x).replace(/[\x7f-\uffff]/g,c=>"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0"));
  if (x===null||typeof x==="boolean") return JSON.stringify(x);
  if (typeof x==="number"&&Number.isSafeInteger(x)) return JSON.stringify(x);
  if (Array.isArray(x)) return "["+x.map(v=>canonical(v,depth+1)).join(",")+"]";
  if (typeof x!=="object"||Object.getPrototypeOf(x)!==Object.prototype) throw new Error("ACTION_PARAM_FORMAT");
  const keys=Object.keys(x).sort();
  if (keys.some(k=>!actionId.test(k))) throw new Error("ACTION_PARAM_FORMAT");
  return "{"+keys.map(k=>canonical(k,depth+1)+":"+canonical(x[k],depth+1)).join(",")+"}";
};

// Never accepts actor details from the client body or the native Hermes shared key.
export function currentFamilyActionProof(request:FastifyRequest, command:Command, input:{
  authenticator:EntrySessionAuthenticator; localKey:Buffer; clock?:()=>number;
}) {
 const {context,entrySessionRef}=requireEntryRequestWithSession(request,input.authenticator);
 const role=context.membership.familyRole, person=context.person.personRef;
 if ((role!=="owner"&&role!=="adult")||!opaqueRef.test(person)||!opaqueRef.test(entrySessionRef))
   throw new Error("UNVERIFIED_ENTRY_SUBJECT");
 if (input.localKey.length!==32||!actionId.test(command.action)||typeof command.args!=="object"||
      !command.args||Array.isArray(command.args)||!(command.confirmation===null||opaqueRef.test(command.confirmation)))
   throw new Error("INVALID_PRIVATE_ACTION");
 const issued=Math.floor((input.clock?.()??Date.now())/1000);
 const body={ source:"family_entry", subject:person, event:entrySessionRef, nonce:randomBytes(16).toString("hex"),
   issued, expires:issued+20, action:command.action, args:command.args, confirmation:command.confirmation };
 const data=canonical(body);
 if (Buffer.byteLength(data)>2048) throw new Error("PRIVATE_ACTION_TOO_LARGE");
 const tag=createHmac("sha256",input.localKey).update("hermes-private-household-action-v1\0").update(data).digest("hex");
 return {body,tag};
}

import {open} from 'node:fs/promises';import {constants} from 'node:fs';import {checkAdmissionPath} from './native-path.mjs';
export function createSyntheticDiagnostics(limit=65536){
 const chunks=[];let bytes=0,truncated=false;
 return {capture(chunk){const b=Buffer.from(chunk);const take=Math.min(b.length,Math.max(0,limit-bytes));if(take)chunks.push(b.subarray(0,take));bytes+=take;if(take<b.length)truncated=true;},snapshot(){const text=Buffer.concat(chunks).toString('utf8');return text.split(/\r?\n/).map(line=>/token|cookie|authorization|bearer|api[_ -]?key|secret/i.test(line)?'[REDACTED_AUTH_LINE]':line.replace(/[A-Za-z0-9_+/=-]{32,}/g,'[REDACTED_OPAQUE]')).join('\n')+(truncated?'\n[TRUNCATED]':'');}};
}
export async function saveSyntheticDiagnostics(path,text){await checkAdmissionPath(path);const file=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await file.writeFile(text);await file.sync();}finally{await file.close();}}

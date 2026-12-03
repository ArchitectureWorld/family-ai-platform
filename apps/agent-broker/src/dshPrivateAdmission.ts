/** Reconstructed from verified deployed 153266f artifacts; not original source. */
import {validateDshInvocationProof, type DshInvocationProof} from './dshInvocationProof.js';
export interface DshAdmissionBody {op:'submit';sessionId:string;requestId:string;prompt:string;dshInvocationProof:DshInvocationProof}
import http from 'node:http';
import { isAbsolute } from 'node:path';
/** Fixed private local endpoint; never accepts URLs or an origin from model input. */
export interface DshCancelBody {op:'cancel';sessionId:string;requestId:string;dshInvocationProof:DshInvocationProof}
export interface DshCancelReceipt {accepted:true;requestId:string;turn:number}
export function submitDshPrivateAdmission(socketPath: string, body: DshAdmissionBody, timeoutMs: number): Promise<{accepted:true}> {
 return privateRequest(socketPath,'/submit',body,timeoutMs,value=>{if(JSON.stringify(value)!=='{"accepted":true}')throw Error();return {accepted:true};});
}
export async function cancelDshPrivateAdmission(socketPath:string,body:DshCancelBody,timeoutMs:number):Promise<DshCancelReceipt>{
 validateDshInvocationProof(body.dshInvocationProof,body.dshInvocationProof?.invocationRef,body.dshInvocationProof?.requestSha256);
 if(body.op!=='cancel'||!body.sessionId||!body.requestId)throw Error('DSH private cancellation unavailable');
 return privateRequest(socketPath,'/cancel',body,timeoutMs,value=>{
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error();
  const r=value as Record<string,unknown>;
  if(Object.keys(r).sort().join()!=='accepted,requestId,turn'||r.accepted!==true||r.requestId!==body.requestId||!Number.isSafeInteger(r.turn)||Number(r.turn)<1)throw Error();
  return {accepted:true,requestId:body.requestId,turn:Number(r.turn)};
 });
}
function privateRequest<T>(socketPath:string,path:'/submit'|'/cancel',body:DshAdmissionBody|DshCancelBody,timeoutMs:number,decode:(value:unknown)=>T):Promise<T>{
    if (!isAbsolute(socketPath) || socketPath.length > 100 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000)
        return Promise.reject(Error('DSH private admission unavailable'));
    const bytes = Buffer.from(JSON.stringify(body));
    if (bytes.length > 65536)
        return Promise.reject(Error('DSH private admission unavailable'));
    return new Promise((resolve, reject) => {
        let done = false;
        const fail = () => { if (!done) {
            done = true;
            clearTimeout(timer);
            reject(Error('DSH private admission unknown'));
        } req.destroy(); };
        const req = http.request({ socketPath, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': bytes.length } }, res => { const chunks: Buffer[] = []; let size = 0; res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 1024)
            fail();
        else
            chunks.push(chunk); }); res.on('aborted', fail); res.on('error', fail); res.on('end', () => { if (done)
            return; try {
            const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (res.statusCode !== 200)
                throw Error();
            const result=decode(value);
            done = true;
            clearTimeout(timer);
            resolve(result);
        }
        catch {
            fail();
        } }); });
        const timer = setTimeout(fail, timeoutMs);
        req.on('error', fail);
        req.end(bytes);
    });
}

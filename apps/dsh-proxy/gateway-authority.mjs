import {request} from 'node:http';import {isAbsolute,resolve} from 'node:path';
const deny=()=>Error('DSH_AUTHORITY_DENIED');
// requestImpl is a code-only test seam, never loaded from configuration.
export function createGatewayAuthority(socketPath,options={}){return createGatewayProjection(socketPath,options,false);}
export function createGatewayRegistry(socketPath,options={}){return createGatewayProjection(socketPath,options,true);}
function createGatewayProjection(socketPath,{requestImpl=request,deadlineMs=2000}={},registry=false){
 if(typeof socketPath!=='string'||!isAbsolute(socketPath)||resolve(socketPath)!==socketPath||socketPath.length>100||!Number.isInteger(deadlineMs)||deadlineMs<20||deadlineMs>10000)throw deny();
 return async(_identity,{signal,proof}={})=>{
  if(!proof||! /^[A-Za-z0-9_-]{43}$/.test(proof.token)||!/^invocation:[A-Za-z0-9._:-]+$/.test(proof.invocationRef)||! /^[a-f0-9]{64}$/.test(proof.requestSha256)||signal?.aborted)throw deny();
  return new Promise((yes,no)=>{let req,res,timer,settled=false;const finish=(err,value)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);res?.destroy();req?.destroy();err?no(deny()):yes(value);};const abort=()=>finish(deny());signal?.addEventListener('abort',abort,{once:true});timer=setTimeout(abort,deadlineMs);
   try{req=requestImpl({socketPath,path:registry?'/internal/dsh-invocation/registry':'/internal/dsh-invocation/verify',method:'POST',headers:{authorization:'Bearer '+proof.token,'content-type':'application/json'},maxHeaderSize:8192},response=>{res=response;if(response.statusCode!==200){finish(deny());return;}let body='',bytes=0;response.on('data',chunk=>{bytes+=Buffer.byteLength(chunk);if(bytes>16384){finish(deny());return;}body+=chunk;});response.on('error',abort);response.on('end',()=>{try{const value=JSON.parse(body);if(registry){if(!value||Object.keys(value).sort().join()!=='assignment,credentials,routes,version')throw deny();}else if(!value||Object.keys(value).sort().join()!=='authorized,billingRef,credentialRef,expiresAt,invocationRef,model,routeRef,subject,version'||value.authorized!==true||value.invocationRef!==proof.invocationRef)throw deny();finish(null,value);}catch{finish(deny());}});});req.on('error',abort);req.end(JSON.stringify({invocationRef:proof.invocationRef,requestSha256:proof.requestSha256}));}catch{finish(deny());}
  });
 };
}

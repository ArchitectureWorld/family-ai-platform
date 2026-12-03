import {streamApprovedVendor} from './central-sensenova.mjs';
import {createNonceFence} from './call-nonce.mjs';
import {readRequestProof} from './request-proof.mjs';
import {abortWait} from './abort-wait.mjs';
import {resolve,isAbsolute} from 'node:path';import {pathToFileURL} from 'node:url';import {readOwnerPrivateText,loadLocalToken} from './cli.mjs';import {createRouteAuthority} from './production-route.mjs';import {createMemberProxy,streamVendor} from './member-proxy.mjs';
const denied=()=>{throw Error('DSH_ROUTE_DENIED');};
export async function startProductionProxy(configPath,{approvedAdapters=new Map(),currentAuthorizationAdapter,transport=streamApprovedVendor}={}){
 const c=JSON.parse(await readOwnerPrivateText(configPath,16384));if(!c||Object.keys(c).sort().join()!=='deadlineMs,instance,localTokenFile,maxConcurrency,maxOutputTokens,maxRequestsPerDay,registryFile,stateDir')denied();for(const p of [c.localTokenFile,c.registryFile,c.stateDir])if(typeof p!=='string'||!isAbsolute(p)||resolve(p)!==p)denied();
 const instance=structuredClone(c.instance);const authority=createRouteAuthority(instance,async()=>JSON.parse(await readOwnerPrivateText(c.registryFile,262144)),approvedAdapters,currentAuthorizationAdapter);if(!Number.isInteger(c.deadlineMs)||c.deadlineMs<20||c.deadlineMs>120000)denied();let readiness;const startup=new AbortController(),timer=setTimeout(()=>startup.abort(),c.deadlineMs);try{readiness=await authority.preflight(startup.signal);await abortWait(loadLocalToken(c.localTokenFile),startup.signal);}finally{clearTimeout(timer);}
 // Local bearer path is bound to this immutable server-owned instance configuration.

 const claimNonce=await createNonceFence(c.stateDir);
 return createMemberProxy({...c,port:instance.proxyPort},{productionProfile:{instanceRef:instance.instanceRef,model:readiness.binding.model,provider:readiness.binding.provider,protocol:readiness.binding.protocol},loadLocalToken:()=>loadLocalToken(c.localTokenFile),loadKey:async()=>{throw Error('DSH_ROUTE_UNCONFIGURED');},authorizeRequest:async(signal,request)=>{const proof=readRequestProof(request);await claimNonce(proof);return authority.authorize(signal,proof);},beforeDispatch:(context,signal)=>authority.verify(context,signal),transport});
}
async function main(){if(process.argv.length!==4||process.argv[2]!=='--config')denied();const proxy=await startProductionProxy(process.argv[3]);process.stdout.write('DSH_PROXY_READY_AUTHORIZED_ROUTE\n');let stopping=false;const stop=()=>{if(stopping)return;stopping=true;void proxy.close().then(()=>{process.exitCode=0;},()=>{process.exitCode=1;});};process.on('SIGTERM',stop);process.on('SIGINT',stop);}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)void main().catch(()=>{process.stderr.write('DSH_PROXY_UNCONFIGURED_OR_DENIED\n');process.exitCode=1;});

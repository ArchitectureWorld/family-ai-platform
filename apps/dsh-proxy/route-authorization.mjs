import {SENSENOVA_PROFILE} from './sensenova-profile.mjs';
// Trusted server inputs only. This is immutable snapshot authorization, not live revocation.
const fail=()=>{throw Error('DSH_ROUTE_DENIED');};
const unconfigured=()=>{throw Error('DSH_ROUTE_UNCONFIGURED');};
const keys=['agentRef','familyRef','instanceRef','nativePort','personRef','product','proxyPort','serviceRef'];
function shape(o,fields){if(!o||typeof o!=='object'||Array.isArray(o)||Object.keys(o).sort().join()!==fields.slice().sort().join())fail();}
function ref(v,prefix){if(typeof v!=='string'||v.length>160||!new RegExp('^'+prefix+':[A-Za-z0-9][A-Za-z0-9._:-]*$').test(v))fail();}
function subject(s){shape(s,keys);for(const [k,p] of [['familyRef','family'],['personRef','person'],['serviceRef','service'],['agentRef','agent'],['instanceRef','instance']])ref(s[k],p);if(!s.agentRef.startsWith('agent:dsh-')||s.product!=='canvas'||!['nativePort','proxyPort'].every(k=>Number.isInteger(s[k])&&s[k]>=1024&&s[k]<=65535)||s.nativePort===s.proxyPort)fail();return JSON.stringify(keys.map(k=>s[k]));}
const deepFreeze=o=>{if(o&&typeof o==='object'){Object.values(o).forEach(deepFreeze);Object.freeze(o);}return o;};
export function resolveAuthorizedRoute(instance,assignment,routes=[],credentialProviders=[]){
 const identity=subject(instance);if(!Array.isArray(routes)||!Array.isArray(credentialProviders))fail();
 const instances=new Map(),ports=new Map(),people=new Map(),agents=new Map();
 function register(s){const id=subject(s);const person=JSON.stringify([s.familyRef,s.personRef,s.serviceRef,s.product]);if(agents.has(s.agentRef)&&agents.get(s.agentRef)!==id)fail();agents.set(s.agentRef,id);if(instances.has(s.instanceRef)&&instances.get(s.instanceRef)!==id||people.has(person)&&people.get(person)!==s.instanceRef)fail();instances.set(s.instanceRef,id);people.set(person,s.instanceRef);for(const port of [s.nativePort,s.proxyPort]){if(ports.has(port)&&ports.get(port)!==id)fail();ports.set(port,id);}return id;}
 register(instance);const routeIds=new Set(),sourceIds=new Set();
 for(const r of routes){shape(r,['routeRef','provider','protocol','endpoint','model','billingRef','subjects']);ref(r.routeRef,'route');ref(r.billingRef,'billing');if(routeIds.has(r.routeRef)||!((r.provider==='openai'&&r.protocol==='openai-responses'&&r.endpoint==='https://api.openai.com/v1/responses'&&r.model==='gpt-6.1-sol')||Object.entries(SENSENOVA_PROFILE).every(([k,v])=>r[k]===v))||!Array.isArray(r.subjects)||!r.subjects.length)fail();routeIds.add(r.routeRef);r.subjects.forEach(register);}
 for(const c of credentialProviders){shape(c,['credentialRef','routeRef','subjects','load']);ref(c.credentialRef,'credential');ref(c.routeRef,'route');if(sourceIds.has(c.credentialRef)||!routeIds.has(c.routeRef)||typeof c.load!=='function'||!Array.isArray(c.subjects)||!c.subjects.length)fail();sourceIds.add(c.credentialRef);c.subjects.forEach(register);const r=routes.find(r=>r.routeRef===c.routeRef);if(c.subjects.some(s=>!r.subjects.some(t=>subject(t)===subject(s))))fail();}
 if(!assignment)unconfigured();shape(assignment,['subject','routeRef','credentialRef']);ref(assignment.routeRef,'route');ref(assignment.credentialRef,'credential');if(subject(assignment.subject)!==identity)fail();
 const r=routes.find(r=>r.routeRef===assignment.routeRef),c=credentialProviders.find(c=>c.credentialRef===assignment.credentialRef);if(!r||!c)unconfigured();if(c.routeRef!==r.routeRef||!r.subjects.some(s=>subject(s)===identity)||!c.subjects.some(s=>subject(s)===identity))fail();
 const loader=c.load;const metadata=deepFreeze(structuredClone({instance,routeRef:r.routeRef,credentialRef:c.credentialRef,billingRef:r.billingRef,provider:r.provider,protocol:r.protocol,endpoint:r.endpoint,model:r.model}));
 return Object.freeze({...metadata,loadCredential:()=>loader()});
}

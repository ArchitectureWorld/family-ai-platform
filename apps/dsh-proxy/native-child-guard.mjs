// Synthetic native process only. Not a production policy or OS sandbox.
import net from 'node:net';import tls from 'node:tls';import http from 'node:http';import https from 'node:https';import dns from 'node:dns';import {syncBuiltinESMExports} from 'node:module';
const deny=()=>{throw Error('SYNTHETIC_NATIVE_NETWORK_DENIED');};const local=h=>h==='127.0.0.1'||h==='::1'||h==='[::1]';
function check(args){let a=args[0];if(Array.isArray(a))a=a[0];if(a instanceof URL||typeof a==='string'&&a.includes('://')){if(!local(new URL(a).hostname))deny();return;}if(typeof a==='number'){if(!local(typeof args[1]==='string'?args[1]:'127.0.0.1'))deny();return;}if(a&&typeof a==='object'){if(a.path&&!a.port){if(a.path!==process.env.DSH_SYNTHETIC_ADMISSION_SOCKET)deny();return;}if(!local(a.hostname??a.host??'127.0.0.1'))deny();return;}deny();}
const connect=net.Socket.prototype.connect;net.Socket.prototype.connect=function(...args){check(args);return connect.apply(this,args);};
for(const key of ['request','get']){https[key]=deny;const fn=http[key];http[key]=function(...args){check(args);return fn.apply(this,args);};}tls.connect=deny;
// Node's literal-IP listen path still calls dns.lookup. Resolve only these
// constants in-process; never call the system resolver or accept hostnames.
const literalResult=(host,options)=>{if(!local(host))deny();const address=host==='[::1]'?'::1':host;const family=address==='127.0.0.1'?4:6;return options?.all?[{address,family}]:{address,family};};
dns.lookup=(host,options,callback)=>{if(typeof options==='function'){callback=options;options={};}const result=literalResult(host,options);if(typeof callback!=='function')deny();queueMicrotask(()=>Array.isArray(result)?callback(null,result):callback(null,result.address,result.family));};
dns.promises.lookup=async(host,options)=>literalResult(host,options);
for(const key of ['resolve','resolve4','resolve6','resolveAny','resolveCaa','resolveCname','resolveMx','resolveNaptr','resolveNs','resolvePtr','resolveSoa','resolveSrv','resolveTxt','reverse']){dns[key]=deny;dns.promises[key]=deny;}

const fetch=globalThis.fetch;globalThis.fetch=(input,options)=>{const u=new URL(typeof input==='string'||input instanceof URL?input:input.url);if(u.protocol!=='http:'||!local(u.hostname))deny();return fetch(input,options);};syncBuiltinESMExports();

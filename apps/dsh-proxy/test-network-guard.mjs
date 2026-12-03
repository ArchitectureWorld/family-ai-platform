// Test-process hard guard independent of transport injection. Only explicit
// loopback TCP is permitted; accidental defaults cannot reach vendor/DNS hosts.
import https from 'node:https';import http from 'node:http';import net from 'node:net';import tls from 'node:tls';import {syncBuiltinESMExports} from 'node:module';import {after} from 'node:test';import assert from 'node:assert/strict';
const permittedSockets=new Set();export function allowTestSocket(path){if(typeof path!=='string'||!path.startsWith('/'))throw Error('INVALID_TEST_SOCKET');permittedSockets.add(path);}
let attempts=0;const deny=()=>{attempts++;throw Error('TEST_EXTERNAL_NETWORK_FORBIDDEN');};
const local=host=>host==='127.0.0.1'||host==='::1'||host==='[::1]';
function check(args){let a=args[0];if(Array.isArray(a))a=a[0];if(a instanceof URL||typeof a==='string'&&a.includes('://')){if(!local(new URL(a).hostname))deny();return;}if(a&&typeof a==='object'){if(permittedSockets.has(a.socketPath??a.path))return;if(a.path&&!a.port)deny();if(!local(a.hostname??a.host??'127.0.0.1'))deny();return;}if(typeof a==='number'){if(!local(typeof args[1]==='string'?args[1]:'127.0.0.1'))deny();return;}deny();}
const socketConnect=net.Socket.prototype.connect;net.Socket.prototype.connect=function(...args){check(args);return socketConnect.apply(this,args);};
for(const [object,key] of [[http,'request'],[http,'get'],[https,'request'],[https,'get'],[tls,'connect']]){const original=object[key];object[key]=function(...args){check(args);return original.apply(this,args);};}
const originalFetch=globalThis.fetch;globalThis.fetch=(input,options)=>{const url=typeof input==='string'||input instanceof URL?input:input.url;if(!local(new URL(url).hostname))deny();return originalFetch(input,options);};
syncBuiltinESMExports();after(()=>assert.equal(attempts,0,'a test attempted forbidden external networking'));

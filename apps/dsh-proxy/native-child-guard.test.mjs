import {test} from 'node:test';import assert from 'node:assert/strict';import {spawnSync} from 'node:child_process';import {fileURLToPath} from 'node:url';
const guard=fileURLToPath(new URL('./native-child-guard.mjs',import.meta.url));
test('synthetic child permits literal loopback lookup and listen but denies names DNS and HTTPS',()=>{const script=`import dns from 'node:dns';import http from 'node:http';import https from 'node:https';import assert from 'node:assert/strict';
for(const h of ['127.0.0.1','::1','[::1]']){const r=await dns.promises.lookup(h);assert.ok(['127.0.0.1','::1'].includes(r.address));}
await new Promise((yes,no)=>dns.lookup('127.0.0.1',{all:true},(e,r)=>{if(e)return no(e);assert.deepEqual(r,[{address:'127.0.0.1',family:4}]);yes();}));
assert.throws(()=>dns.lookup('api.openai.com',()=>{}),/DENIED/);assert.throws(()=>dns.resolve('localhost',()=>{}),/DENIED/);assert.throws(()=>https.get('https://127.0.0.1'),/DENIED/);
const server=http.createServer((q,r)=>r.end('synthetic'));await new Promise((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',yes);});await new Promise(r=>server.close(r));`;const r=spawnSync(process.execPath,['--import',guard,'--input-type=module','-e',script],{encoding:'utf8',timeout:5000,env:{PATH:process.env.PATH}});assert.equal(r.status,0,r.stderr);});

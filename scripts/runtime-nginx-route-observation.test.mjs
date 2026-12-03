import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,statSync,symlinkSync,linkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseStaticNginxRoute,observeNginxRoute,nginxReadOnly} from './runtime-nginx-route-observation.mjs';
const hash=c=>c.repeat(64),cid=hash('a');
const source=`server {
 listen 8793 ssl;
 server_name example.test;
 ssl_certificate /tls/server.crt;
 ssl_certificate_key /tls/server.key;
 ssl_protocols TLSv1.2 TLSv1.3;
 allow 127.0.0.1;
 allow 10.80.1.0/24;
 deny all;
 location / {
  proxy_http_version 1.1;
  proxy_set_header Host $host:$server_port;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Forwarded-Proto https;
  proxy_pass http://family:8790;
 }
}`;
const sha=s=>createHash('sha256').update(s).digest('hex');
function fixture(){
 const input={containerId:cid,imageId:'sha256:'+hash('b'),createdAt:'2026-10-09T03:21:17.160732883Z',hostConfigPath:'/private/family-nginx.conf',expectedRoute:{alias:'family',targetPort:8790,listenPort:8793}};
 const identity={id:cid,image:input.imageId,createdAt:input.createdAt,startedAt:'2026-10-27T11:05:07.929109836Z',pid:123,running:true,standardEntrypoint:true,standardCommand:true,mounts:[{source:input.hostConfigPath,destination:'/etc/nginx/conf.d/default.conf',type:'bind',rw:false}]};
 const file={device:1,inode:2,size:Buffer.byteLength(source),mtimeSeconds:1788670859};
 const calls=[];const run=(kind,id)=>{calls.push([kind,id]);return kind==='identity'?structuredClone(identity):kind==='stat'?{...file}:sha(source);};
 return {input,identity,file,calls,run,options:{run,readHost:()=>({source,file:{...file}})}};
}
test('limited parser proves only static configured route',()=>{const r=parseStaticNginxRoute(source);assert.deepEqual(r.route,{alias:'family',targetPort:8790,listenPort:8793,tls:true});assert.equal(r.sha256,sha(source));assert.ok(!JSON.stringify(r).includes('/tls'));});
for(const [name,alter] of [
 ['include',s=>s.replace('deny all;','deny all; include /private/secret;')],
 ['dynamic upstream',s=>s.replace('http://family:8790','http://$host:8790')],
 ['secret header',s=>s.replace('proxy_http_version 1.1;','proxy_http_version 1.1; proxy_set_header Authorization SECRET;')],
 ['second server',s=>s+' server {}'],
 ['nested location',s=>s.replace('proxy_http_version 1.1;','location /other {} proxy_http_version 1.1;')],
 ['duplicate proxy',s=>s.replace('proxy_pass http://family:8790;','proxy_pass http://family:8790; proxy_pass http://other:8790;')],
 ['comment',s=>s+' # SECRET'],
 ['path route',s=>s.replace('http://family:8790','http://family:8790/private')],
 ['tls secret path escape',s=>s.replace('/tls/server.key','/tls/../private/key')],
 ['extra ssl',s=>s.replace('TLSv1.2 TLSv1.3','TLSv1.2 TLSv1.3 SECRET')]
])test(name+' rejected without echo',()=>assert.throws(()=>parseStaticNginxRoute(alter(source)),/^Error: NGINX_CONFIG_UNSUPPORTED$/));
test('real observer bindings leave loaded/complete route unproven',()=>{const f=fixture(),r=observeNginxRoute(f.input,f.options);assert.equal(r.fileBindingVerified,true);assert.equal(r.loadedRouteVerified,false);assert.equal(r.deploymentAuthorized,false);assert.deepEqual(r.blockers,['CONFIG_GRAPH_UNVERIFIED','LOADED_ROUTE_UNVERIFIED']);assert.ok(f.calls.length>=6);assert.ok(!JSON.stringify(r).includes('/private'));});
for(const [name,change,code] of [
 ['wrong image',f=>f.identity.image='sha256:'+hash('c'),'PROXY_IDENTITY_MISMATCH'],
 ['writable mount',f=>f.identity.mounts[0].rw=true,'ROUTE_MOUNT_INVALID'],
 ['unexpected startup',f=>f.identity.standardCommand=false,'PROXY_IDENTITY_MISMATCH'],
 ['host replacement',f=>f.options.readHost=()=>({source,file:{...f.file,inode:3}}),'ROUTE_FILE_MISMATCH'],
 ['route mismatch',f=>f.input.expectedRoute.alias='wrong','ROUTE_MISMATCH']
])test(name+' blocks',()=>{const f=fixture();change(f);assert.ok(observeNginxRoute(f.input,f.options).blockers.includes(code));});
test('changed observed identity blocks',()=>{const f=fixture();let n=0;f.options.run=(k,id)=>k==='identity'&&++n>1?{...f.identity,pid:456}:f.run(k,id);assert.ok(observeNginxRoute(f.input,f.options).blockers.includes('OBSERVATION_CHANGED'));});
test('command failures masked',()=>{const f=fixture();f.options.run=()=>{throw Error('secret stderr');};const r=observeNginxRoute(f.input,f.options);assert.deepEqual(r.blockers,['OBSERVATION_FAILED']);assert.ok(!JSON.stringify(r).includes('secret'));});
test('command operation injection refused',()=>assert.throws(()=>nginxReadOnly('reload',cid,()=>assert.fail()),/COMMAND_INVALID/));

test('runner pins absolute executable, UID, socket, bounded clean execution',()=>{
 const calls=[];const execute=(file,args,options)=>{calls.push({file,args,options});return args.includes('inspect')?'{}':args.includes('/usr/bin/sha256sum')?'a'.repeat(64)+'  /etc/nginx/conf.d/default.conf\n':'1 2 510 100\n';};
 nginxReadOnly('identity',cid,execute);nginxReadOnly('stat',cid,execute);nginxReadOnly('hash',cid,execute);
 assert.ok(calls[1].args.includes('/bin/stat'));assert.ok(calls[2].args.includes('/usr/bin/sha256sum'));
 for(const c of calls){assert.equal(c.file,'/usr/bin/docker');assert.equal(c.options.shell,false);assert.equal(c.options.timeout,1500);assert.equal(c.options.maxBuffer,65536);assert.equal(c.options.killSignal,'SIGKILL');assert.deepEqual(Object.keys(c.options.env).sort(),['LANG','LC_ALL','PATH']);assert.ok(c.args.includes('unix:///var/run/docker.sock'));if(c.args.includes('exec')){assert.ok(c.args.includes('1000:1000'));assert.equal(c.args.at(-1),'/etc/nginx/conf.d/default.conf');}}
});
test('runner rejects timeout malformed oversized output without stderr',()=>{for(const execute of [()=>{throw Error('SECRET');},()=> 'x'.repeat(65537),()=>'{SECRET'])assert.throws(()=>nginxReadOnly('identity',cid,execute),/^Error: OBSERVATION_FAILED$/);});
function diskFixture(t){const f=fixture(),dir=mkdtempSync(join(tmpdir(),'nginx-route-test-')),path=join(dir,'route.conf');t.after(()=>rmSync(dir,{recursive:true,force:true}));writeFileSync(path,source,{mode:0o600});f.input.hostConfigPath=path;f.identity.mounts[0].source=path;const s=statSync(path);Object.assign(f.file,{device:s.dev,inode:s.ino,size:s.size,mtimeSeconds:Math.floor(s.mtimeMs/1000)});delete f.options.readHost;return {...f,dir,path};}
test('real host file reader with synthetic Docker facts verifies',t=>{const f=diskFixture(t),r=observeNginxRoute(f.input,f.options);assert.equal(r.fileBindingVerified,true);assert.equal(r.evidenceScope,'injected-observations');});
test('real host symlink rejected',t=>{const f=diskFixture(t),alias=join(f.dir,'alias.conf');symlinkSync(f.path,alias);f.input.hostConfigPath=alias;f.identity.mounts[0].source=alias;assert.equal(observeNginxRoute(f.input,f.options).fileBindingVerified,false);});
test('real host hardlink rejected',t=>{const f=diskFixture(t);linkSync(f.path,join(f.dir,'linked.conf'));assert.equal(observeNginxRoute(f.input,f.options).fileBindingVerified,false);});
test('real oversized host file rejected',t=>{const f=diskFixture(t);writeFileSync(f.path,'x'.repeat(65537));assert.equal(observeNginxRoute(f.input,f.options).fileBindingVerified,false);});

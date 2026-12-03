// Independent fixed route-file observer. It does not establish loaded Nginx state.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {openSync,closeSync,fstatSync,readSync,realpathSync,constants} from 'node:fs';
import {isAbsolute,normalize} from 'node:path';
import {isIP} from 'node:net';
const HASH=/^[a-f0-9]{64}$/, ROUTE='/etc/nginx/conf.d/default.conf',MAX=65536;
const fail=code=>{throw Error(code);};
const need=(value,code='OBSERVATION_INVALID')=>{if(!value)fail(code);};
const sha=source=>createHash('sha256').update(source).digest('hex');
function exact(v,keys){need(v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join('|')===[...keys].sort().join('|'));}
function stable(v){if(Array.isArray(v))return v.map(stable);if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])]));return v;}
const equal=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
function port(value){return typeof value==='string'&&/^[1-9][0-9]{0,4}$/.test(value)&&Number(value)<=65535;}
export function parseStaticNginxRoute(source){
 try{
  need(typeof source==='string'&&Buffer.byteLength(source)<=MAX&&source.length>0&&!/[^\x09\x0a\x0d\x20-\x7e]/.test(source)&&!/[#'"\\]/.test(source));
  const tokens=source.match(/[{};]|[^\s{};]+/g)??[];let i=0;
  function expect(value){need(tokens[i++]===value);}
  function directive(){const values=[];while(i<tokens.length&&![';','{','}'].includes(tokens[i]))values.push(tokens[i++]);expect(';');need(values.length>1);return values;}
  expect('server');expect('{');const server=[],location=[];let locations=0;
  while(i<tokens.length&&tokens[i]!=='}'){
   if(tokens[i]==='location'){need(++locations===1);expect('location');expect('/');expect('{');while(i<tokens.length&&tokens[i]!=='}')location.push(directive());expect('}');}
   else server.push(directive());
  }
  expect('}');need(i===tokens.length&&locations===1);
  const one=(rows,key)=>{const found=rows.filter(r=>r[0]===key);need(found.length===1);return found[0].slice(1);};
  need(server.every(r=>['listen','server_name','ssl_certificate','ssl_certificate_key','ssl_protocols','allow','deny'].includes(r[0])));
  const listen=one(server,'listen');need(listen.length===2&&port(listen[0])&&listen[1]==='ssl');
  const name=one(server,'server_name');need(name.length===1&&/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(name[0]));
  for(const key of ['ssl_certificate','ssl_certificate_key']){const v=one(server,key);need(v.length===1&&/^\/tls\/[A-Za-z0-9_-]+\.(pem|crt|key)$/.test(v[0]));}
  const protocols=one(server,'ssl_protocols');need(equal(protocols,['TLSv1.2','TLSv1.3']));
  need(equal(one(server,'deny'),['all']));const allow=server.filter(r=>r[0]==='allow');need(allow.length>=1&&allow.length<=8);
  for(const row of allow){need(row.length===2);const [ip,bits,...extra]=row[1].split('/');const version=isIP(ip);need(version!==0&&extra.length===0&&(bits===undefined||(/^(0|[1-9][0-9]{0,2})$/.test(bits)&&Number(bits)<=(version===4?32:128))));}
  // Access rule order matters: no allow may appear after deny-all.
  need(server.findIndex(r=>r[0]==='deny')>server.findLastIndex(r=>r[0]==='allow'));
  need(location.every(r=>['proxy_http_version','proxy_set_header','proxy_pass'].includes(r[0])));
  need(equal(one(location,'proxy_http_version'),['1.1']));
  const headers=location.filter(r=>r[0]==='proxy_set_header').map(r=>r.slice(1)).sort((a,b)=>a[0].localeCompare(b[0]));
  need(equal(headers,[['Host','$host:$server_port'],['X-Forwarded-For','$remote_addr'],['X-Forwarded-Proto','https']]));
  const upstream=one(location,'proxy_pass');need(upstream.length===1);
  const match=/^http:\/\/([a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}):([1-9][0-9]{0,4})$/.exec(upstream[0]);need(match&&port(match[2]));
  return {kind:'nginx-single-static-route-v1',sha256:sha(source),route:{alias:match[1],targetPort:Number(match[2]),listenPort:Number(listen[0]),tls:true}};
 }catch{fail('NGINX_CONFIG_UNSUPPORTED');}
}
function fileRecord(s){return {device:s.dev,inode:s.ino,size:s.size,mtimeSeconds:Math.floor(s.mtimeMs/1000)};}
function readHost(path){
 need(realpathSync(path)===path,'HOST_FILE_INVALID');let fd;
 try{
  fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);const before=fstatSync(fd);
  need(before.isFile()&&before.nlink===1&&before.size>0&&before.size<=MAX,'HOST_FILE_INVALID');
  const buffer=Buffer.alloc(MAX+1);let total=0,n;
  while((n=readSync(fd,buffer,total,buffer.length-total,null))>0){total+=n;need(total<=MAX,'HOST_FILE_INVALID');}
  const after=fstatSync(fd);need(equal(fileRecord(before),fileRecord(after))&&before.mtimeMs===after.mtimeMs&&before.ctimeMs===after.ctimeMs&&total===before.size,'HOST_FILE_INVALID');
  return {source:new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,total)),file:fileRecord(after)};
 }finally{if(fd!==undefined)closeSync(fd);}
}
const entry=JSON.stringify(JSON.stringify(['/docker-entrypoint.sh']));
const command=JSON.stringify(JSON.stringify(['nginx','-g','daemon off;']));
const FORMAT='{"id":{{json .Id}},"image":{{json .Image}},"createdAt":{{json .Created}},"startedAt":{{json .State.StartedAt}},"pid":{{.State.Pid}},"running":{{json .State.Running}},"standardEntrypoint":{{json (eq (json .Config.Entrypoint) '+entry+')}},"standardCommand":{{json (eq (json .Config.Cmd) '+command+')}},"mounts":[{{$first := true}}{{range .Mounts}}{{if not $first}},{{end}}{{$first = false}}{"source":{{json .Source}},"destination":{{json .Destination}},"type":{{json .Type}},"rw":{{json .RW}}}{{end}}]}';
export function nginxReadOnly(kind,id,execute=execFileSync){
 need(typeof id==='string'&&HASH.test(id),'COMMAND_INVALID');
 let args;
 if(kind==='identity')args=['container','inspect','--format',FORMAT,id];
 else if(kind==='stat')args=['exec','--user','1000:1000',id,'/bin/stat','-c','%d %i %s %Y',ROUTE];
 else if(kind==='hash')args=['exec','--user','1000:1000',id,'/usr/bin/sha256sum',ROUTE];
 else fail('COMMAND_INVALID');
 try{
  const raw=execute('/usr/bin/docker',['--host','unix:///var/run/docker.sock','--config','/nonexistent-family-readonly-config',...args],{encoding:'utf8',timeout:1500,maxBuffer:MAX,killSignal:'SIGKILL',shell:false,stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C'}});
  need(typeof raw==='string'&&Buffer.byteLength(raw)<=MAX);
  if(kind==='identity')return JSON.parse(raw);
  if(kind==='stat'){need(/^\d+ \d+ \d+ \d+\s*$/.test(raw));const [device,inode,size,mtimeSeconds]=raw.trim().split(' ').map(Number);return {device,inode,size,mtimeSeconds};}
  const m=/^([a-f0-9]{64})  \/etc\/nginx\/conf\.d\/default\.conf\s*$/.exec(raw);need(m);return m[1];
 }catch{fail('OBSERVATION_FAILED');}
}
function report(blockers,projection=null){return {kind:'nginx-route-file-observation-v1',fileBindingVerified:projection!==null,configuredRoute:projection?.route??null,routeFileSha256:projection?.sha256??null,loadedRouteVerified:false,configurationGraphVerified:false,continuousExclusion:false,deploymentAuthorized:false,releaseGates:{R1:false,R2:false,R3:false},blockers};}
export function observeNginxRoute(input,options={}){
 try{
  exact(input,['containerId','imageId','createdAt','hostConfigPath','expectedRoute']);need(HASH.test(input.containerId)&&/^sha256:[a-f0-9]{64}$/.test(input.imageId)&&typeof input.createdAt==='string'&&Number.isFinite(Date.parse(input.createdAt)));
  need(typeof input.hostConfigPath==='string'&&isAbsolute(input.hostConfigPath)&&normalize(input.hostConfigPath)===input.hostConfigPath&&input.hostConfigPath.endsWith('.conf')&&!/[\0\r\n]/.test(input.hostConfigPath));
  exact(input.expectedRoute,['alias','targetPort','listenPort']);need(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(input.expectedRoute.alias)&&Number.isInteger(input.expectedRoute.targetPort)&&Number.isInteger(input.expectedRoute.listenPort)&&port(String(input.expectedRoute.targetPort))&&port(String(input.expectedRoute.listenPort)));
 }catch{return report(['INPUT_INVALID']);}
 const run=options.run??nginxReadOnly,read=options.readHost??readHost,deadline=Date.now()+15000;
 function identity(){
  const v=run('identity',input.containerId);exact(v,['id','image','createdAt','startedAt','pid','running','standardEntrypoint','standardCommand','mounts']);
  need(v.id===input.containerId&&v.image===input.imageId&&v.createdAt===input.createdAt&&v.running===true&&v.standardEntrypoint===true&&v.standardCommand===true&&Number.isSafeInteger(v.pid)&&v.pid>0&&typeof v.startedAt==='string'&&Number.isFinite(Date.parse(v.startedAt)),'PROXY_IDENTITY_MISMATCH');
  need(Array.isArray(v.mounts)&&v.mounts.length<=64,'ROUTE_MOUNT_INVALID');
  for(const m of v.mounts){exact(m,['source','destination','type','rw']);need(typeof m.source==='string'&&typeof m.destination==='string'&&typeof m.type==='string'&&typeof m.rw==='boolean','ROUTE_MOUNT_INVALID');}
  const matching=v.mounts.filter(m=>m.destination===ROUTE);need(matching.length===1&&matching[0].source===input.hostConfigPath&&matching[0].type==='bind'&&matching[0].rw===false,'ROUTE_MOUNT_INVALID');return v;
 }
 function file(){const v=run('stat',input.containerId);exact(v,['device','inode','size','mtimeSeconds']);for(const n of Object.values(v))need(Number.isSafeInteger(n)&&n>=0,'ROUTE_FILE_MISMATCH');need(v.inode>0&&v.size>0&&v.size<=MAX,'ROUTE_FILE_MISMATCH');return v;}
 try{
  const before=identity(),namespaceBefore=file(),hashBefore=run('hash',input.containerId),host=read(input.hostConfigPath);
  exact(host,['source','file']);const parsed=parseStaticNginxRoute(host.source);
  need(equal(host.file,namespaceBefore)&&parsed.sha256===hashBefore,'ROUTE_FILE_MISMATCH');
  need(equal(parsed.route,{...input.expectedRoute,tls:true}),'ROUTE_MISMATCH');
  const hostAfter=read(input.hostConfigPath),namespaceAfter=file(),hashAfter=run('hash',input.containerId),after=identity();
  need(equal(before,after)&&equal(host,hostAfter)&&equal(namespaceBefore,namespaceAfter)&&hashBefore===hashAfter&&Date.now()<deadline,'OBSERVATION_CHANGED');
  return {...report(['CONFIG_GRAPH_UNVERIFIED','LOADED_ROUTE_UNVERIFIED'],parsed),evidenceScope:options.run||options.readHost?'injected-observations':'local-fixed-readonly-observation'};
 }catch(error){const codes=['PROXY_IDENTITY_MISMATCH','ROUTE_MOUNT_INVALID','HOST_FILE_INVALID','ROUTE_FILE_MISMATCH','ROUTE_MISMATCH','OBSERVATION_CHANGED','NGINX_CONFIG_UNSUPPORTED'];return report([codes.includes(error?.message)?error.message:'OBSERVATION_FAILED']);}
}

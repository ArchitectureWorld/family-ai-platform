/** Offline preflight only. No server start, files created, or production credentials. */
import {access,readFile,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative} from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {constants} from 'node:fs';

const release='0.2.2-rc.3';
const fields=['DSH_GATEWAY_DIST','DSH_BROKER_DIST','SUPERVISOR_DIST','DSH_ENGINE_NODE','DSH_ENGINE_CLI','DSH_NATIVE_PLUGIN'];
function inside(parent,path) {const rel=relative(parent,path);return rel!==''&&rel!=='..'&&!rel.startsWith('../')&&!isAbsolute(rel);}
export async function check(env=process.env,version=process.versions.node){
 const errors=[];
 if(!version.startsWith('22.'))errors.push('Use Node 22 for the Family/Gateway test harness and native SQLite ABI.');
 for(const name of fields)if(typeof env[name]!=='string'||!isAbsolute(env[name]))errors.push('Provide absolute '+name+'.');
 if(errors.length)return errors;
 const checked=async(label,fn)=>{try{await fn();}catch{errors.push(label);}};
 const gateway=join(env.DSH_GATEWAY_DIST,'app.js');
 await checked('Gateway build is absent or its locked native SQLite dependency cannot open an in-memory database.',async()=>{
  await access(gateway,constants.R_OK);
  const db=new (createRequire(gateway)('better-sqlite3'))(':memory:');
  try{if(db.prepare('SELECT 1 AS ok').get().ok!==1)throw Error('unexpected sqlite result');}finally{db.close();}
 });
 for(const [name,file] of [['DSH_BROKER_DIST','server.js'],['DSH_BROKER_DIST','dshParallelRunner.js'],['SUPERVISOR_DIST','dshEngineSupervisor.js'],['DSH_BROKER_DIST','dshEngineBridge.js']]){
  await checked(name+' missing '+file+'.',()=>access(join(env[name],file),constants.R_OK));
 }
 await checked('DSH_ENGINE_NODE must be the approved Node 24 executable.',async()=>{
  const node=await realpath(env.DSH_ENGINE_NODE);await access(node,constants.X_OK);
  if(!/^v24\./.test(execFileSync(node,['--version'],{encoding:'utf8',timeout:2000,env:{PATH:'/usr/bin:/bin'}})))throw Error('wrong native node');
 });
 await checked('Native CLI and plugin must be readable, pinned rc.3, and from the same private pnpm runtime copy.',async()=>{
  const cli=await realpath(env.DSH_ENGINE_CLI),plugin=await realpath(env.DSH_NATIVE_PLUGIN);
  for(const [path,name] of [[cli,'@deepseek-ai/dsh'],[plugin,'@deepseek-ai/dsh-agent-loop']]){
   await access(path,constants.R_OK);
   const pkg=JSON.parse(await readFile(join(dirname(path),'..','package.json'),'utf8'));
   if(pkg.name!==name||pkg.version!==release)throw Error('wrong pinned runtime');
  }
  const marker='/node_modules/.pnpm/';
  const index=cli.indexOf(marker);
  if(index===-1||!inside(cli.slice(0,index+marker.length),plugin))throw Error('unrelated plugin copy');
 });
 return errors;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 const errors=await check();
 if(errors.length){for(const error of errors)console.error(error);process.exitCode=1;}
 else console.log('Preflight passed; native acceptance has not been run.');
}

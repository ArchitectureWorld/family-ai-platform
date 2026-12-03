// Fixed inherited descriptor verification; not an authorization token or runner.
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const helper=fileURLToPath(new URL('./runtime_locked_consumer.py',import.meta.url));
const fail=()=>{throw new Error('RUNTIME_LOCK_CONTEXT_INVALID');};
export function requireConsumerLock(action,stage,paths,env=process.env){
  let context;
  try{
    const raw=env.FAMILY_RUNTIME_LOCK_CONTEXT;
    if(typeof raw!=='string'||Buffer.byteLength(raw)>8192)fail();
    context=JSON.parse(raw);
    if(!context||context.version!==1||context.action!==action||context.stage!==stage||!Array.isArray(context.records)||context.records.length!==(stage==='commit'?2:1))fail();
  }catch{fail();}
  const fds=context.records.flatMap(row=>[row?.parentFd,row?.lockFd]);
  if(fds.some(fd=>!Number.isSafeInteger(fd)||fd<3||fd>255)||new Set(fds).size!==fds.length)fail();
  function stdio(first=['ignore','pipe','pipe']){
    const values=Array.from({length:Math.max(...fds)+1},(_,i)=>i<3?first[i]:'ignore');
    for(const fd of fds)values[fd]=fd;
    return values;
  }
  function validate(current=paths){
    try{
      const output=execFileSync('python3',[helper,'validate'],{input:JSON.stringify({context,paths:current}),encoding:'utf8',stdio:stdio(['pipe','pipe','pipe']),timeout:15000,maxBuffer:65536});
      if(output!=='RUNTIME_LOCK_OK\n')fail();
    }catch{fail();}
  }
  validate();
  return {validate,stdio};
}
export function consumerStage(action){
  try{const c=JSON.parse(process.env.FAMILY_RUNTIME_LOCK_CONTEXT);if(c.action!==action)fail();return c.stage;}catch{fail();}
}

// Optional fixture-only admin observation. Never accepts an exclusion path list.
import {lstatSync,existsSync} from 'node:fs';
import {join} from 'node:path';
export function requireAdminObservation(runtimeRoot,env=process.env){
  if(!env.FAMILY_ADMIN_BARRIER_CONTEXT)return null;
  const invalid=()=>{throw new Error('ADMIN_BARRIER_OBSERVATION_INVALID');};
  let context;
  try{if(Buffer.byteLength(env.FAMILY_ADMIN_BARRIER_CONTEXT)>16384)invalid();context=JSON.parse(env.FAMILY_ADMIN_BARRIER_CONTEXT);}catch{invalid();}
  const f=context?.fds, fds=[f?.state,f?.root,f?.parent,f?.guard,...Object.values(f?.anchors??{})];
  if(fds.length!==6||fds.some(n=>!Number.isSafeInteger(n)||n<3||n>255)||new Set(fds).size!==6)invalid();
  function stdio(first=['ignore','pipe','pipe']){const v=Array.from({length:Math.max(...fds)+1},(_,i)=>i<3?first[i]:'ignore');for(const fd of fds)v[fd]=fd;return v;}
  function validate(){
    try{
      const v=JSON.parse(execFileSync('python3',[helper,'validate-admin'],{input:JSON.stringify(context),encoding:'utf8',stdio:stdio(['pipe','pipe','pipe']),timeout:15000,maxBuffer:16384}));
      if(v.contract!=='owned-admin-barriers-excluded-v1'||v.runtimeRoot!==runtimeRoot||v.deploymentAuthorized!==false||!Array.isArray(v.excluded)||v.excluded.length!==2)invalid();return v;
    }catch{invalid();}
  }
  const initial=validate();
  function filtered(records){
    const proof=validate();if(JSON.stringify(proof)!==JSON.stringify(initial))invalid();
    const byPath=new Map(proof.excluded.map(x=>[x.path,x]));const found=new Set();
    const result=records.filter(row=>{
      const expected=byPath.get(row.path);if(!expected)return true;
      const live=lstatSync(join(runtimeRoot,row.path));
      if(found.has(row.path)||row.type!=='file'||row.mode!==expected.mode||row.size!==expected.size||row.sha256!==expected.sha256||!live.isFile()||live.dev!==expected.device||live.ino!==expected.inode||live.nlink!==2)invalid();
      found.add(row.path);return false;
    });
    if(found.size!==2)invalid();validate();return result;
  }
  function destinationAbsent(root){for(const row of initial.excluded)if(existsSync(join(root,row.path)))invalid();}
  return {validate,filtered,destinationAbsent,stdio,proof:initial};
}

export function requireRestoreAdminObservation(stage,env=process.env){
  const raw=env.FAMILY_RESTORE_ADMIN_CONTEXT;if(!raw)return null;
  const invalid=()=>{throw new Error('RESTORE_ADMIN_OBSERVATION_INVALID');};
  let context;
  try{if(Buffer.byteLength(raw)>32768)invalid();context=JSON.parse(raw);}catch{invalid();}
  if(context?.stage!==stage)invalid();
  const f=context.fds;
  const fds=[f?.state,f?.common,f?.receipt,f?.guard,...Object.values(f?.roots??{}).flat(),...Object.values(f?.anchors??{}),...Object.values(f?.databases??{}).flatMap(x=>[x.parentFd,x.lockFd])];
  if(fds.some(n=>!Number.isSafeInteger(n)||n<3||n>255)||new Set(fds).size!==fds.length)invalid();
  function stdio(base=['ignore','pipe','pipe']){const v=Array.from({length:Math.max(base.length,Math.max(...fds)+1)},(_,i)=>base[i]??'ignore');for(const fd of fds)v[fd]=fd;return v;}
  function validate(){
    try{const p=JSON.parse(execFileSync('python3',[helper,'validate-restore-admin'],{input:JSON.stringify(context),encoding:'utf8',stdio:stdio(['pipe','pipe','pipe']),timeout:15000,maxBuffer:32768}));if(p.contract!=='fixed-restore-owned-barriers-v1'||p.stage!==stage||p.deploymentAuthorized!==false)invalid();return p;}catch{invalid();}
  }
  const initial=validate();
  function filtered(root,records,role='restored'){
    const p=validate(),view=p.roots?.[role];if(p.operationDigest!==initial.operationDigest||view?.runtimeRoot!==root||view.excluded?.length!==2)invalid();
    const byPath=new Map(view.excluded.map(x=>[x.path,x]));const found=new Set();
    const result=records.filter(row=>{const e=byPath.get(row.path);if(!e)return true;const live=lstatSync(join(root,row.path));if(found.has(row.path)||row.type!=='file'||row.mode!==e.mode||row.size!==e.size||row.sha256!==e.sha256||!live.isFile()||live.dev!==e.device||live.ino!==e.inode||live.nlink!==2)invalid();found.add(row.path);return false;});
    if(found.size!==2)invalid();validate();return result;
  }
  function snapshot(manifest,payload){
    const p=validate();const expected=p.roots.original.excluded.map(x=>x.path).sort();const proof=manifest.adminBarrierExclusions;
    if(manifest.manifestKind!=='runtime-snapshot-v2'||manifest.formatVersion!==2||proof?.contract!=='owned-admin-barriers-excluded-v1'||!Array.isArray(proof.excluded)||proof.excluded.length!==2||JSON.stringify(proof.excluded.map(x=>x.path).sort())!==JSON.stringify(expected))invalid();
    for(const path of expected)if(existsSync(join(payload,path)))invalid();
  }
  return {validate,filtered,snapshot,stdio,operationDigest:initial.operationDigest,authority:initial.authority};
}

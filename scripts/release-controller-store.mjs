// Linux fixture journal only. Hash chaining is consistency, never authorization.
import {createHash,randomUUID} from 'node:crypto';
import {constants,openSync,closeSync,fstatSync,lstatSync,realpathSync,readFileSync,readdirSync,writeFileSync,fsyncSync,linkSync,unlinkSync,mkdirSync} from 'node:fs';
import {dirname,isAbsolute,resolve,join,parse} from 'node:path';
import {reduceFixtureEvents} from './release-controller-model.mjs';
const ZERO='0'.repeat(64), MAX_RECORD=65536, MAX_EVENTS=512;
const HASH=/^[0-9a-f]{64}$/, RECORD=/^[0-9]{6}\.json$/, PENDING=/^\.pending-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fail=code=>{throw new Error(code);};
function exact(v,keys){if(v===null||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join('|')!==[...keys].sort().join('|'))fail('JOURNAL_RECORD_INVALID');}
function canonical(v){if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';if(v!==null&&typeof v==='object')return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';return JSON.stringify(v);}
const hash=v=>createHash('sha256').update(canonical(v)).digest('hex');
function head(v){exact(v,['sequence','digest']);if(!Number.isInteger(v.sequence)||v.sequence<0||v.sequence>MAX_EVENTS||typeof v.digest!=='string'||!HASH.test(v.digest))fail('HEAD_INVALID');return v;}
function directoryCheck(path,privateFinal=true){
  if(process.platform!=='linux'||typeof process.getuid!=='function'||typeof path!=='string'||!isAbsolute(path)||resolve(path)!==path||path===parse(path).root)fail('JOURNAL_PATH_INVALID');
  const uid=process.getuid();
  let current=parse(path).root;
  const components=path.slice(current.length).split('/');
  const chain=[current];for(const part of components){current=join(current,part);chain.push(current);}
  for(let i=0;i<chain.length;i++){
    const s=lstatSync(chain[i]);const last=i===chain.length-1;
    if(!s.isDirectory()||s.isSymbolicLink()||![0,uid].includes(s.uid))fail('JOURNAL_PATH_INVALID');
    if(last&&privateFinal){if(s.uid!==uid||(s.mode&0o077)!==0)fail('JOURNAL_DIRECTORY_PRIVATE_REQUIRED');}
    else if((s.mode&0o022)!==0&&(s.mode&0o1000)===0)fail('JOURNAL_ANCESTOR_WRITABLE');
  }
  if(realpathSync(path)!==path)fail('JOURNAL_PATH_INVALID');
}
function identity(path,fd){directoryCheck(path);const live=lstatSync(path),pinned=fstatSync(fd);if(live.dev!==pinned.dev||live.ino!==pinned.ino)fail('JOURNAL_DIRECTORY_REPLACED');}
function wrapped(fn){try{return fn();}catch(error){if(/^(JOURNAL_|HEAD_|CHECKPOINT_|EVENT|FIXTURE_|RECEIPT_|INTENT_|OPERATION_|SNAPSHOT_|STAGE_|NORMAL_|ROLLBACK_|DATA_)/.test(error?.message??''))throw error;fail('JOURNAL_IO_FAILED');}}
function withDirectory(path,fn){return wrapped(()=>{directoryCheck(path);const fd=openSync(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{identity(path,fd);const result=fn(fd,`/proc/self/fd/${fd}`);identity(path,fd);return result;}finally{closeSync(fd);}});}
function readRecord(path){const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const s=fstatSync(fd);if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)!==0||s.size>MAX_RECORD)fail('JOURNAL_RECORD_PRIVATE_REQUIRED');const bytes=readFileSync(fd);if(bytes.length!==s.size||bytes.length>MAX_RECORD)fail('JOURNAL_RECORD_INVALID');return bytes;}finally{closeSync(fd);}}
function loadPinned(base,checkpoint){
  const entries=readdirSync(base);if(entries.length>MAX_EVENTS+64)fail('JOURNAL_TOO_MANY_FILES');
  const names=[];let temporary=0;
  for(const name of entries){if(RECORD.test(name))names.push(name);else if(PENDING.test(name)){temporary++;readRecord(join(base,name));}else fail('JOURNAL_UNKNOWN_ENTRY');}
  if(temporary>64||names.length>MAX_EVENTS)fail('JOURNAL_TOO_MANY_FILES');
  names.sort();const events=[],digests=[];let previous=ZERO;
  for(let i=0;i<names.length;i++){
    if(names[i]!==String(i+1).padStart(6,'0')+'.json')fail('JOURNAL_SEQUENCE_GAP');
    let value,bytes;try{bytes=readRecord(join(base,names[i]));value=JSON.parse(bytes.toString('utf8'));}catch{fail('JOURNAL_RECORD_INVALID');}
    exact(value,['version','scope','sequence','previousDigest','event','digest']);
    if(value.version!==1||value.scope!=='fixture'||value.sequence!==i+1||value.previousDigest!==previous||typeof value.digest!=='string'||!HASH.test(value.digest))fail('JOURNAL_CHAIN_INVALID');
    const {digest,...payload}=value;if(hash(payload)!==digest)fail('JOURNAL_DIGEST_MISMATCH');
    if(!bytes.equals(Buffer.from(canonical(value)+'\n')))fail('JOURNAL_RECORD_NONCANONICAL');
    events.push(value.event);digests.push(digest);previous=digest;
  }
  const state=reduceFixtureEvents('fixture',events),current={sequence:names.length,digest:previous};
  if(checkpoint){head(checkpoint);if(checkpoint.sequence>names.length||(checkpoint.sequence===0?checkpoint.digest!==ZERO:digests[checkpoint.sequence-1]!==checkpoint.digest))fail('CHECKPOINT_MISMATCH');}
  return {head:current,state,events};
}
export function createFixtureJournal(path){return wrapped(()=>{directoryCheck(dirname(path),false);if(typeof path!=='string'||!isAbsolute(path)||resolve(path)!==path)fail('JOURNAL_PATH_INVALID');try{mkdirSync(path,{mode:0o700});}catch(error){if(error.code==='EEXIST')fail('JOURNAL_EXISTS');throw error;}return loadFixtureJournal(path);});}
export function loadFixtureJournal(path,checkpoint){return withDirectory(path,(_fd,base)=>loadPinned(base,checkpoint));}
export function appendFixtureEvent(path,expectedHead,event){
  return withDirectory(path,(fd,base)=>{
    head(expectedHead);const prior=loadPinned(base);
    if(prior.head.sequence!==expectedHead.sequence||prior.head.digest!==expectedHead.digest)fail('HEAD_CONFLICT');
    if(prior.head.sequence>=MAX_EVENTS)fail('JOURNAL_FULL');
    const state=reduceFixtureEvents('fixture',[...prior.events,event]);
    const payload={version:1,scope:'fixture',sequence:prior.head.sequence+1,previousDigest:prior.head.digest,event};
    const digest=hash(payload),bytes=Buffer.from(canonical({...payload,digest})+'\n');if(bytes.length>MAX_RECORD)fail('JOURNAL_RECORD_TOO_LARGE');
    const temporary=join(base,'.pending-'+randomUUID()),target=join(base,String(payload.sequence).padStart(6,'0')+'.json');
    let created=false;
    try{
      const out=openSync(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);created=true;
      try{writeFileSync(out,bytes);fsyncSync(out);}finally{closeSync(out);}
      identity(path,fd);
      try{linkSync(temporary,target);}catch(error){if(error.code==='EEXIST')fail('HEAD_CONFLICT');throw error;}
      fsyncSync(fd);identity(path,fd);
    }finally{if(created){unlinkSync(temporary);fsyncSync(fd);}}
    return {head:{sequence:payload.sequence,digest},state};
  });
}

import {open,lstat,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {trustedPath} from './credentials.mjs';
// Tombstones are intentionally never automatically removed. A timeout after claiming
// is not evidence of non-dispatch; only offline operator reconciliation may retire them.
export async function createNonceFence(stateDir){
 const directory=join(stateDir,'call-nonces');await trustedPath(join(stateDir,'state.json'));
 await mkdir(directory,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
 const parent=await open(stateDir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{await parent.sync();}finally{await parent.close();}
 const stat=await lstat(directory);if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid()||(stat.mode&0o777)!==0o700)throw Error('DSH_NONCE_UNSAFE');
 return async function claim(proof){
  if(!proof||! /^[A-Za-z0-9_-]{43}$/.test(proof.nonce))throw Error('DSH_NONCE_DENIED');
  // Hash nonce alone: changing token or invocation cannot make a used nonce fresh.
  const name=createHash('sha256').update(proof.nonce).digest('hex');
  let file;try{file=await open(join(directory,name),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);await file.writeFile('claimed\n');await file.sync();}catch{throw Error('DSH_NONCE_DENIED');}finally{await file?.close();}
  const dir=await open(directory,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_DIRECTORY);try{const now=await dir.stat();if(now.ino!==stat.ino||now.dev!==stat.dev)throw Error('DSH_NONCE_UNSAFE');await dir.sync();}finally{await dir.close();}
 };
}

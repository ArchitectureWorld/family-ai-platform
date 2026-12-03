import {lstat,realpath} from 'node:fs/promises';import {dirname,isAbsolute,resolve} from 'node:path';
export async function checkAdmissionPath(path){
 if(typeof path!=='string'||!isAbsolute(path)||resolve(path)!==path||Buffer.byteLength(path)>100)throw Error('DSH_PRIVATE_CONFIG_DENIED');
 const parent=dirname(path);if(await realpath(parent)!==parent)throw Error('DSH_PRIVATE_CONFIG_DENIED');
 for(let p=parent;;p=dirname(p)){const s=await lstat(p);const stickyRootTmp=p==='/tmp'&&s.uid===0&&(s.mode&0o1777)===0o1777;if(!s.isDirectory()||s.isSymbolicLink()||![0,process.getuid()].includes(s.uid)||((s.mode&0o022)!==0&&!stickyRootTmp))throw Error('DSH_PRIVATE_CONFIG_DENIED');if(p===parent&&(s.uid!==process.getuid()||(s.mode&0o777)!==0o700))throw Error('DSH_PRIVATE_CONFIG_DENIED');if(p==='/')break;}
 const exists=await lstat(path).catch(e=>{if(e.code==='ENOENT')return null;throw e;});if(exists)throw Error('DSH_PRIVATE_CONFIG_DENIED');
}

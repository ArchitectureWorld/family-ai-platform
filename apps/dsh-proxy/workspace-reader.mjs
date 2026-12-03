// Linux-only pinned-directory reader. No shell, writes, arbitrary roots or symlink traversal.
import {open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';
const deny=()=>{throw Error('DSH_WORKSPACE_READ_DENIED');};
export async function createWorkspaceReader(root){
 if(process.platform!=='linux'||typeof root!=='string'||!isAbsolute(root)||resolve(root)!==root||root==='/')deny();
 let directory=await open('/',constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{for(const segment of root.split('/').slice(1)){const next=await open(`/proc/self/fd/${directory.fd}/${segment}`,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);await directory.close();directory=next;}}catch(error){await directory.close();throw error;}
 const identity=await directory.stat();if(!identity.isDirectory()){await directory.close();deny();}
 let closed=false,active=0;const settled=[];
 return Object.freeze({async read(path,signal){
  if(closed||typeof path!=='string'||path.length>1024||path.includes('\\')||path.includes('\0')||path.split('/').some(s=>!s||s.startsWith('.')))deny();
  signal?.throwIfAborted();active++;const parts=path.split('/'),owned=[];let parent=directory;
  try{
   for(let i=0;i<parts.length;i++){
    signal?.throwIfAborted();const last=i===parts.length-1;
    const handle=await open(`/proc/self/fd/${parent.fd}/${parts[i]}`,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK|(last?0:constants.O_DIRECTORY));owned.push(handle);
    if(!last){parent=handle;continue;}
    const before=await handle.stat();if(!before.isFile()||before.nlink!==1||before.size>262144)deny();
    const buffer=Buffer.alloc(262145);let offset=0;
    while(offset<buffer.length){signal?.throwIfAborted();const {bytesRead}=await handle.read(buffer,offset,buffer.length-offset,offset);if(!bytesRead)break;offset+=bytesRead;}
    signal?.throwIfAborted();const after=await handle.stat();if(offset>262144||after.nlink!==1||before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)deny();
    return new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,offset));
   }
   deny();
  }catch{deny();}finally{for(const handle of owned.reverse())await handle.close();active--;if(active===0)for(const done of settled.splice(0))done();}
 },async close(){if(!closed){closed=true;if(active)await new Promise(r=>settled.push(r));await directory.close();}}});
}

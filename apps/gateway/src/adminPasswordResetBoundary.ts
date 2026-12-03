import {timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,resolve} from 'node:path';
import {isIPv4} from 'node:net';

export function isPrivateAdminOrigin(origin:string):boolean {
  try {
    const url=new URL(origin);
    if(url.protocol!=='https:'||url.origin!==origin||!isIPv4(url.hostname))return false;
    const [a,b]=url.hostname.split('.').map(Number);
    return a===10||(a===172&&b!==undefined&&b>=16&&b<=31)||(a===192&&b===168);
  }catch{return false;}
}

const markerPattern=/^[a-f0-9]{64}$/;
export function isPrivateResetIngress(
  origin:string, marker:string|undefined, method:string,
  headers:Record<string,string|string[]|undefined>
):boolean {
  if(!isPrivateAdminOrigin(origin)||!marker||!markerPattern.test(marker))return false;
  const supplied=headers['x-family-ai-lan-reset'];
  if(typeof supplied!=='string'||!markerPattern.test(supplied)||
    !timingSafeEqual(Buffer.from(marker,'hex'),Buffer.from(supplied,'hex'))||
    headers.host!==new URL(origin).host)return false;
  if(method==='GET')return true;
  return method==='POST'&&headers.origin===origin&&headers['sec-fetch-site']==='same-origin';
}

export async function readPrivateResetMarker(activationPath:string):Promise<string|undefined> {
  if(!isAbsolute(activationPath)||resolve(activationPath)!==activationPath||activationPath==='/')return undefined;
  try {
    const path=activationPath+'.lan-reset-ingress',directory=dirname(path);
    const parent=await lstat(directory),uid=process.getuid?.();
    if(!parent.isDirectory()||parent.uid!==uid||(parent.mode&0o777)!==0o700||
      await realpath(directory)!==directory)return undefined;
    const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const stat=await file.stat();
      if(!stat.isFile()||stat.uid!==uid||stat.nlink!==1||(stat.mode&0o777)!==0o600||
        (stat.size!==64&&stat.size!==65))return undefined;
      const buffer=Buffer.alloc(66);
      const {bytesRead}=await file.read(buffer,0,buffer.length,0);
      const [current,currentParent]=await Promise.all([lstat(path),lstat(directory)]);
      if(bytesRead!==stat.size||current.ino!==stat.ino||current.dev!==stat.dev||
        current.uid!==uid||current.nlink!==1||(current.mode&0o777)!==0o600||
        currentParent.ino!==parent.ino||currentParent.dev!==parent.dev||
        currentParent.uid!==uid||(currentParent.mode&0o777)!==0o700||
        await realpath(directory)!==directory)return undefined;
      if(bytesRead===65&&buffer[64]!==10)return undefined;
      const marker=buffer.subarray(0,64).toString('latin1');
      return markerPattern.test(marker)?marker:undefined;
    }finally{await file.close();}
  }catch{return undefined;}
}

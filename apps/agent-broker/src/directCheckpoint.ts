import { constants } from "node:fs";
import { open, lstat, mkdir, rename, unlink, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export interface SessionControlScope { actorContextRef: string; product: string; agentRef: string; localSessionRef: string; }
export interface TextCheckpoint { protocolVersion: 1; format: "direct-text-v1"; checkpointRef: string; historySha256: string; messageCount: number; externalSessionRef: string; state: "hibernated" | "restored"; }
const LIMIT = 128 * 1024;
const same = (a: SessionControlScope,b: SessionControlScope) => a.actorContextRef===b.actorContextRef && a.product===b.product && a.agentRef===b.agentRef && a.localSessionRef===b.localSessionRef;
const id = (value:string) => { if (!/^[a-z0-9][a-z0-9_-]{1,99}$/.test(value)) throw new Error("CHECKPOINT_INVALID"); return value; };
async function secureDirectory(path:string,create=false) {
  if(create) await mkdir(path,{mode:0o700});
  const info=await lstat(path); if(!info.isDirectory() || info.isSymbolicLink() || info.uid!==process.getuid?.() || (info.mode&0o777)!==0o700) throw new Error("CHECKPOINT_UNSAFE_PATH");
}
async function read(path:string):Promise<unknown> {
  const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {const stat=await fd.stat(); if(!stat.isFile() || stat.uid!==process.getuid?.() || (stat.mode&0o777)!==0o600 || stat.size>LIMIT) throw new Error("CHECKPOINT_UNSAFE_FILE"); return JSON.parse(await fd.readFile("utf8"));} finally {await fd.close();}
}
async function write(path:string,value:unknown) {
  const temporary=path+"."+randomUUID()+".tmp";
  const fd=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try {await fd.writeFile(JSON.stringify(value)); await fd.sync();} finally {await fd.close();}
  await rename(temporary,path); const directory=await open(join(path,".."),constants.O_RDONLY);try{await directory.sync();}finally{await directory.close();}
}
export function validateDirectHistory(value:unknown): {messages: {role:string;content:string}[];historySha256:string;messageCount:number} {
  if(!Array.isArray(value) || !value.length || value.length>200 || value.length%2!==0) throw new Error("CHECKPOINT_HISTORY_INVALID");
  const messages=value.map((item,index)=>{if(!item || typeof item!=="object" || Object.keys(item).sort().join(",")!=="content,role" || item.role!==(index%2===0?"user":"assistant") || typeof item.content!=="string" || !item.content.trim() || item.content.length>12000) throw new Error("CHECKPOINT_HISTORY_INVALID"); return {role:item.role as string,content:item.content as string};});
  const serialized=JSON.stringify(messages);if(Buffer.byteLength(serialized)>LIMIT-4096) throw new Error("CHECKPOINT_HISTORY_TOO_LARGE");
  return {messages,historySha256:createHash("sha256").update(serialized).digest("hex"),messageCount:messages.length};
}
export class DirectSessionCheckpoints {
  constructor(private readonly home:string,private readonly prefix:string) {}
  private async paths() {
    const config=await readFile(join(this.home,"config.yaml"),"utf8");
    if(!/^\s*direct_openai_compat:\s*true\s*$/m.test(config)) throw new Error("CHECKPOINT_UNSUPPORTED");
    const model=/^  default:\s*(\S+)\s*$/m.exec(config)?.[1];
    const base=/^  base_url:\s*(\S+)\s*$/m.exec(config)?.[1];
    const key=/^  api_key:\s*(\S+)\s*$/m.exec(config)?.[1];
    if(!model || !base || !key)throw new Error("CHECKPOINT_UNSUPPORTED");
    const providerSha256=createHash("sha256").update(JSON.stringify([model,base.replace(/\/$/,"")])).digest("hex");
    const store=join(this.home,"broker-sessions"); await secureDirectory(store);
    const checkpoints=join(store,"checkpoints");try{await secureDirectory(checkpoints,true);}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;await secureDirectory(checkpoints);}
    return {store,checkpoints,providerSha256};
  }
  private raw(ref:string) {if(!ref.startsWith(this.prefix)) throw new Error("CHECKPOINT_SCOPE_MISMATCH");return id(ref.slice(this.prefix.length));}
  async bind(scope:SessionControlScope,externalSessionRef:string, expectedTurn?: {prompt:string;output:string;invocationRef?:string;correlationRef?:string;completedAt?:string}) {
    const {store}=await this.paths();const raw=this.raw(externalSessionRef);const history=validateDirectHistory(await read(join(store,raw+".json")));
    if(expectedTurn && (history.messages.at(-2)?.content!==expectedTurn.prompt || history.messages.at(-1)?.content.trim()!==expectedTurn.output.trim()))throw new Error("CHECKPOINT_HISTORY_MISMATCH");
    const path=join(store,raw+".scope.json");try{const existing=await read(path) as SessionControlScope & {historySha256:string;messageCount:number};if(!same(existing,scope))throw new Error("CHECKPOINT_SCOPE_MISMATCH");
      if(history.messageCount<existing.messageCount || validateDirectHistory(history.messages.slice(0,existing.messageCount)).historySha256!==existing.historySha256)throw new Error("CHECKPOINT_HISTORY_MISMATCH");
    }catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
    await write(path,{...scope,historySha256:history.historySha256,messageCount:history.messageCount,...(expectedTurn?.invocationRef===undefined?{}:{audit:{invocationRef:expectedTurn.invocationRef,correlationRef:expectedTurn.correlationRef,completedAt:expectedTurn.completedAt}})});
  }
  async describe(scope:SessionControlScope,externalSessionRef:string) {
    const {store}=await this.paths();const raw=this.raw(externalSessionRef);const binding=await read(join(store,raw+".scope.json")) as SessionControlScope & {historySha256:string;messageCount:number};if(!same(binding,scope))throw new Error("CHECKPOINT_SCOPE_MISMATCH");
    const history=validateDirectHistory(await read(join(store,raw+".json")));if(history.historySha256!==binding.historySha256 || history.messageCount!==binding.messageCount)throw new Error("CHECKPOINT_HISTORY_MISMATCH");return {protocolVersion:1 as const,format:"direct-text-v1" as const,supported:true,externalSessionRef,historySha256:history.historySha256,messageCount:history.messageCount};
  }
  async checkpoint(scope:SessionControlScope,externalSessionRef:string,expected:string):Promise<TextCheckpoint> {
    const {store,checkpoints,providerSha256}=await this.paths();const raw=this.raw(externalSessionRef);
    const hash=createHash("sha256").update(JSON.stringify([scope.actorContextRef,scope.product,scope.agentRef,scope.localSessionRef,externalSessionRef,expected])).digest("hex").slice(0,32);
    const checkpointRef="checkpoint:"+[hash.slice(0,8),hash.slice(8,12),hash.slice(12,16),hash.slice(16,20),hash.slice(20)].join("-");
    const path=join(checkpoints,checkpointRef.slice(11)+".json");
    let receipt:TextCheckpoint;
    try {
      const existing=await read(path) as TextCheckpoint & {scope:SessionControlScope;messages:unknown;restoredSessionRef?:string};
      if(!same(existing.scope,scope) || existing.externalSessionRef!==externalSessionRef || existing.historySha256!==expected || validateDirectHistory(existing.messages).historySha256!==expected)throw new Error("CHECKPOINT_HISTORY_MISMATCH");
      if(existing.restoredSessionRef)throw new Error("CHECKPOINT_ALREADY_RESTORED");
      receipt={protocolVersion:1,format:"direct-text-v1",checkpointRef,historySha256:expected,messageCount:existing.messageCount,externalSessionRef,state:"hibernated"};
    }catch(error) {
      if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
      const description=await this.describe(scope,externalSessionRef);if(description.historySha256!==expected)throw new Error("CHECKPOINT_HISTORY_MISMATCH");
      const verifiedHistory=validateDirectHistory(await read(join(store,raw+".json")));if(verifiedHistory.historySha256!==expected)throw new Error("CHECKPOINT_HISTORY_MISMATCH");
      const messages=verifiedHistory.messages;
      receipt={protocolVersion:1,format:"direct-text-v1",checkpointRef,historySha256:expected,messageCount:messages.length,externalSessionRef,state:"hibernated"};
      const sourceBinding=await read(join(store,raw+".scope.json"));
      await write(path,{...receipt,scope,messages,sourceBinding,providerSha256});
    }
    for(const suffix of [".json",".scope.json"]) {try{await unlink(join(store,raw+suffix));}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}}
    const directory=await open(store,constants.O_RDONLY);try{await directory.sync();}finally{await directory.close();}
    return receipt;
  }
  async restore(scope:SessionControlScope,checkpointRef:string,expected:string):Promise<TextCheckpoint> {
    if(!/^checkpoint:[a-f0-9-]{36}$/.test(checkpointRef))throw new Error("CHECKPOINT_INVALID");
    const {store,checkpoints,providerSha256}=await this.paths();const path=join(checkpoints,checkpointRef.slice(11)+".json");
    const snapshot=await read(path) as TextCheckpoint & {scope:SessionControlScope;messages:unknown;restoredSessionRef?:string;providerSha256:string};
    if(snapshot.providerSha256!==providerSha256)throw new Error("CHECKPOINT_PROVIDER_CHANGED");
    if(!same(snapshot.scope,scope))throw new Error("CHECKPOINT_SCOPE_MISMATCH");
    const history=validateDirectHistory(snapshot.messages);if(history.historySha256!==expected || snapshot.historySha256!==expected || history.messageCount!==snapshot.messageCount)throw new Error("CHECKPOINT_HISTORY_MISMATCH");
    const externalSessionRef=snapshot.restoredSessionRef ?? this.prefix+"direct-restored-"+randomUUID().replaceAll("-","");
    const raw=this.raw(externalSessionRef);
    // Persist the selected new ID first so retry after a crash reuses the same session.
    if(!snapshot.restoredSessionRef) await write(path,{...snapshot,restoredSessionRef:externalSessionRef});
    try {
      const existing=validateDirectHistory(await read(join(store,raw+".json")));
      if(existing.historySha256!==expected) throw new Error("CHECKPOINT_ALREADY_RESUMED");
      if (!same(await read(join(store,raw+".scope.json")) as SessionControlScope,scope)) throw new Error("CHECKPOINT_SCOPE_MISMATCH");
    } catch(error) {
      if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
      await write(join(store,raw+".json"),history.messages);await write(join(store,raw+".scope.json"),{...scope,historySha256:history.historySha256,messageCount:history.messageCount});
    }
    return {protocolVersion:1,format:"direct-text-v1",checkpointRef,historySha256:expected,messageCount:history.messageCount,externalSessionRef,state:"restored"};
  }
}

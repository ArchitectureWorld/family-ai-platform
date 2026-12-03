import { readdirSync, readFileSync } from "node:fs";

interface ProcessIdentity { pid:number; parent:number; group:number; started:string; state:string; }
function identity(pid:number):ProcessIdentity|undefined {
  try {
    const raw=readFileSync(`/proc/${pid}/stat`,"utf8");
    const tail=raw.slice(raw.lastIndexOf(")")+2).split(" ");
    return {pid,parent:Number(tail[1]),group:Number(tail[2]),started:tail[19]!,state:tail[0]!};
  }catch{return undefined;}
}
export class ControlledProcessTree {
  private readonly tracked=new Map<number,ProcessIdentity>();
  constructor(private readonly root:number) {const value=identity(root);if(value)this.tracked.set(root,value);}
  snapshot():void {
    if(process.platform!=="linux")return;
    let all:ProcessIdentity[];
    try {all=readdirSync("/proc").filter(name=>/^\d+$/.test(name)).flatMap(name=>{const value=identity(Number(name));return value?[value]:[];});}catch{return;}
    let changed=true;
    while(changed){changed=false;for(const value of all){const parent=this.tracked.get(value.parent);if(!this.tracked.has(value.pid) && parent && identity(parent.pid)?.started===parent.started){this.tracked.set(value.pid,value);changed=true;}}}
  }
  private living():ProcessIdentity[] {return [...this.tracked.values()].filter(value=>{const current=identity(value.pid);return current?.started===value.started && current.state!=="Z" && current.state!=="X";});}
  signal(signal:NodeJS.Signals):void {
    this.snapshot();
    // Only signal a detached group when its snapshotted leader still has the
    // same Linux start time. Individual signals also catch setsid descendants.
    for(const value of this.living()) {
      try {if(value.group===value.pid)process.kill(-value.pid,signal);else process.kill(value.pid,signal);}catch{/* Reaped or identity changed. */}
    }
  }
  async waitForExit(maxMs=1000):Promise<boolean> {
    const deadline=Date.now()+maxMs;
    while(this.living().length){if(Date.now()>=deadline)return false;await new Promise(resolve=>setTimeout(resolve,10));}
    return true;
  }
}

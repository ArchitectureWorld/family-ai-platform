// Fixed v1 live observations plus strict parsing. V2 requires its own live adapter.
import {execFileSync,spawnSync} from 'node:child_process';
import {parseStopEvidence} from './runtime-stop-lease.mjs';
export function validateStopAdmission(value,now=Date.now()){
  if(value?.formatVersion!==1)throw new Error('STOP_EVIDENCE_VERSION_UNSUPPORTED');
  const e=parseStopEvidence(value),at=Date.parse(e.capturedAt),expires=Date.parse(e.expiresAt);
  if(e.scope==='formal-production')throw new Error('FORMAL_WRITER_SCOPE_UNVERIFIED');
  if(!Number.isSafeInteger(now)||now>=expires||now-at>=300000)throw new Error('STOP_EVIDENCE_EXPIRED');
  if(at-now>5000)throw new Error('STOP_EVIDENCE_FUTURE');
  return e;
}
export function checkStopped(value,admission=false){
  if(value?.formatVersion!==1)throw new Error('STOP_EVIDENCE_VERSION_UNSUPPORTED');
  const e=admission?validateStopAdmission(value):parseStopEvidence(value);
  if(e.scope==='formal-production')throw new Error('FORMAL_WRITER_SCOPE_UNVERIFIED');
  if(e.controller.kind==='docker-compose'){
    let rows;
    try{rows=JSON.parse(execFileSync('docker',['inspect','--format','{"Id":{{json .Id}},"Image":{{json .Image}},"Created":{{json .Created}},"State":{"Running":{{json .State.Running}},"Restarting":{{json .State.Restarting}},"Paused":{{json .State.Paused}},"Dead":{{json .State.Dead}},"Pid":{{json .State.Pid}}}}',e.controller.containerId],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15000,maxBuffer:1024*1024}));}catch{throw new Error('STOP_OBSERVATION_FAILED');}
    const c=rows;
    if(!c||c.Id!==e.controller.containerId||c.Image!==e.controller.imageId||c.Created!==e.controller.createdAt||c.State?.Running!==false||c.State?.Restarting!==false||c.State?.Paused!==false||c.State?.Dead!==false||c.State?.Pid!==0)throw new Error('STOP_LEASE_LOST');
  }else{
    const base=e.controller.kind==='systemd-user'?['--user']:[];
    const r=spawnSync('systemctl',[...base,'show','--property=ActiveState','--value',e.controller.unit],{encoding:'utf8',timeout:15000,maxBuffer:65536});
    if(r.status!==0||!['inactive','failed'].includes(r.stdout.trim()))throw new Error('STOP_OBSERVATION_FAILED');
  }
  if(e.expectedBind!=='none'){
    const r=spawnSync('ss',['-H','-ltn',`sport = :${e.expectedBind.split(':').at(-1)}`],{encoding:'utf8',timeout:15000,maxBuffer:65536});
    if(r.status!==0||r.stdout.trim())throw new Error('STOP_LISTENER_REAPPEARED');
  }
}

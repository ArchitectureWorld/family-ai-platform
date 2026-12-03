import {isAbsolute,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {openGatewayDatabase} from './database.js';
import {requireInheritedGatewayDatabaseLock} from './databaseLock.js';
import {loadDshGatewayDirectory} from './dshGatewayStartup.js';
import {preflightDshMember,provisionDshMember} from './dshMemberProvision.js';

function parse(argv:readonly string[]){
 const args=[...argv];const apply=args.includes('--apply');
 if(apply)args.splice(args.indexOf('--apply'),1);
 if(args.length!==8)throw Error('DSH_PROVISION_ARGUMENTS_INVALID');
 const values=new Map<string,string>();
 for(let i=0;i<args.length;i+=2){const key=args[i]!,value=args[i+1]!;
  if(!['--database','--directory-file','--agent-ref','--service-ref'].includes(key)||values.has(key)||value.startsWith('--'))throw Error('DSH_PROVISION_ARGUMENTS_INVALID');values.set(key,value);
 }
 const databasePath=values.get('--database')!,directoryFile=values.get('--directory-file')!,agentRef=values.get('--agent-ref')!,serviceRef=values.get('--service-ref')!;
 if(!isAbsolute(databasePath)||resolve(databasePath)!==databasePath||!isAbsolute(directoryFile)||!/^agent:dsh-[a-z0-9][a-z0-9._:-]{0,110}$/.test(agentRef)||!/^service:[a-z0-9][a-z0-9._:-]{1,126}$/.test(serviceRef))throw Error('DSH_PROVISION_ARGUMENTS_INVALID');
 return {databasePath,directoryFile,agentRef,serviceRef,apply};
}
/** Offline command. Even preflight uses the protected provision lease and may checkpoint
 * or change journal mode. It does not grant anything unless --apply is explicit. */
export function runDshMemberProvision(argv:readonly string[]){
 const input=parse(argv);
 const launchLock=requireInheritedGatewayDatabaseLock({role:'provision',databasePath:input.databasePath});
 try{
  launchLock.assertHeld();
  const directory=loadDshGatewayDirectory(input.directoryFile);
  const entry=directory.find(e=>e.agentRef===input.agentRef);
  if(!entry)throw Error('DSH_PROVISION_ARGUMENTS_INVALID');
  const lease=openGatewayDatabase(input.databasePath,{intent:'provision-existing'});
  const db=lease.database;let committed=false;
  const bound=()=>{launchLock.assertHeld();lease.assertBound();};
  try{
   bound();
   const [checkpoint]=db.pragma('wal_checkpoint(TRUNCATE)') as {busy:number;log:number;checkpointed:number}[];
   if(!checkpoint||checkpoint.busy!==0||checkpoint.log!==checkpoint.checkpointed||db.pragma('journal_mode = DELETE',{simple:true})!=='delete')throw Error('DSH_PROVISION_DATABASE_INVALID');
   bound();db.exec('BEGIN EXCLUSIVE');bound();
   const request={directory,entry,serviceRef:input.serviceRef};
   const checked=preflightDshMember(db,request);bound();
   // Crucially the dry run never calls the grant function, even in a rolled-back transaction.
   const result=input.apply?provisionDshMember(db,request):{serviceRef:checked.serviceRef,product:checked.product,ownerScope:checked.ownerScope};
   bound();db.exec(input.apply?'COMMIT':'ROLLBACK');committed=true;bound();
   return {status:input.apply?'ready' as const:'preflight' as const,offlineLockRequired:true,journalMayChange:true,...result};
  }finally{try{if(!committed&&db.inTransaction)db.exec('ROLLBACK');}finally{lease.close();}}
 }finally{launchLock.close();}
}
function main(){
 process.umask(0o077);
 try{
  if(process.argv.length===3&&process.argv[2]==='--help'){
   process.stdout.write('Offline only; requires inherited Gateway database lock. Preflight is default and does not grant access; it may checkpoint or change journal mode. Flags: --database PATH --directory-file PATH --agent-ref REF --service-ref REF [--apply]\n');return;
  }
  process.stdout.write(JSON.stringify(runDshMemberProvision(process.argv.slice(2)))+'\n');
 }catch(error){
  const code=error instanceof Error&&/^(?:GATEWAY_DATABASE_[A-Z_]+|DSH_(?:PROVISION|GATEWAY_CONFIGURATION|MEMBER_PROVISION)[A-Z_]*)$/.test(error.message)?error.message:'DSH_PROVISION_FAILED';
  process.stderr.write(code+'\n');process.exitCode=1;
 }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main();

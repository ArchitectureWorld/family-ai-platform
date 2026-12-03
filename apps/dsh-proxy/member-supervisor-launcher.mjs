import {createHash} from 'node:crypto';
import {lstat,realpath} from 'node:fs/promises';import {resolve,isAbsolute} from 'node:path';import {pathToFileURL} from 'node:url';
import {readOwnerPrivateText,loadLocalToken} from './cli.mjs';import {trustedPath} from './credentials.mjs';
const NAME='MEMBER_DSH_PROXY_TOKEN';let launching=false;
/** Credentials are temporary process memory only. No shell, argv token, new supervisor
 * lifecycle or implicit restart. The reviewed CLI remains responsible for shutdown. */
export async function launchMemberSupervisor(configPath){
 if(launching)throw Error('MEMBER_LAUNCHER_BLOCKED');launching=true;let assigned=false;const previous=process.env[NAME];
 try{
  const config=JSON.parse(await readOwnerPrivateText(configPath,16384));
  if(!config||Object.keys(config).sort().join()!=='localTokenFile,member,supervisorCliFile,supervisorConfigFile')throw Error();
  if(!['profile_a','profile_b'].includes(config.member))throw Error();
  for(const path of [config.localTokenFile,config.supervisorCliFile,config.supervisorConfigFile])if(typeof path!=='string'||!isAbsolute(path)||resolve(path)!==path)throw Error();
  // The deployed module itself must also be trusted private, canonical and regular.
  await trustedPath(config.supervisorCliFile);const code=await lstat(config.supervisorCliFile);if(!code.isFile()||code.uid!==process.getuid()||(code.mode&0o777)!==0o600||code.nlink!==1||await realpath(config.supervisorCliFile)!==config.supervisorCliFile)throw Error();
  await readOwnerPrivateText(config.supervisorConfigFile,16384);
  const {readSupervisorConfig,runSupervisorCli}=await import(pathToFileURL(config.supervisorCliFile));
  const supervisor=await readSupervisorConfig(config.supervisorConfigFile);
  if(supervisor.port!==(config.member==='profile_a'?32581:32582))throw Error();
  if(!Array.isArray(supervisor.credentialEnvRefs)||supervisor.credentialEnvRefs.length!==1||supervisor.credentialEnvRefs[0]!==NAME)throw Error();
  const patch=await readOwnerPrivateText(supervisor.patchFile,32768);
  if(createHash('sha256').update(patch.replace(/\r\n/g,'\n').trim()).digest('hex')!=={'profile_a': '7ebf1669e7438bab967c2d8b5cadd8b6af0c2fe918ac907273f2d986b023f18a', 'profile_b': '7fbbeab22298ba60c557c3a66b9177b5a398e43f99069d72e71ab0e3da17884f'}[config.member])throw Error();
  process.env[NAME]=await loadLocalToken(config.localTokenFile);assigned=true;
  // Pin the validated config snapshot: do not re-read a different credential allowlist.
  return await runSupervisorCli(['--config',config.supervisorConfigFile],{readConfig:async()=>supervisor});
 }catch{throw Error('MEMBER_LAUNCHER_BLOCKED');}
 finally{if(assigned){if(previous===undefined)delete process.env[NAME];else process.env[NAME]=previous;}launching=false;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 if(process.argv.length!==4||process.argv[2]!=='--config'){process.stderr.write('MEMBER_LAUNCHER_BLOCKED\n');process.exitCode=2;}
 else void launchMemberSupervisor(process.argv[3]).then(code=>{process.exitCode=code;},()=>{process.stderr.write('MEMBER_LAUNCHER_BLOCKED\n');process.exitCode=1;});
}

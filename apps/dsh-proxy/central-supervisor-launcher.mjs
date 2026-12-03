import {checkAdmissionPath} from './native-path.mjs';
import {centralNativePatch} from './central-native-patch.mjs';
import {createHash} from 'node:crypto';
import {lstat,realpath} from 'node:fs/promises';import {resolve,isAbsolute} from 'node:path';import {pathToFileURL} from 'node:url';
import {readOwnerPrivateText,loadLocalToken} from './cli.mjs';import {trustedPath} from './credentials.mjs';
const NAME='CENTRAL_DSH_PROXY_TOKEN';let launching=false;
/** Credentials are temporary process memory only. No shell, argv token, new supervisor
 * lifecycle or implicit restart. The reviewed CLI remains responsible for shutdown. */
export async function launchCentralSupervisor(configPath){
 if(launching)throw Error('CENTRAL_LAUNCHER_BLOCKED');launching=true;let assigned=false;const previous=process.env[NAME];
 try{
  const config=JSON.parse(await readOwnerPrivateText(configPath,16384));
  if(!config||Object.keys(config).sort().join()!=='admissionSocket,instance,localTokenFile,nativePluginFile,supervisorCliFile,supervisorConfigFile')throw Error();
  const expectedPatch=centralNativePatch(config);await checkAdmissionPath(config.admissionSocket);await trustedPath(config.nativePluginFile);const plugin=await lstat(config.nativePluginFile);if(!plugin.isFile()||plugin.uid!==process.getuid()||(plugin.mode&0o777)!==0o600||plugin.nlink!==1||await realpath(config.nativePluginFile)!==config.nativePluginFile)throw Error();
  for(const path of [config.localTokenFile,config.supervisorCliFile,config.supervisorConfigFile])if(typeof path!=='string'||!isAbsolute(path)||resolve(path)!==path)throw Error();
  // The deployed module itself must also be trusted private, canonical and regular.
  await trustedPath(config.supervisorCliFile);const code=await lstat(config.supervisorCliFile);if(!code.isFile()||code.uid!==process.getuid()||(code.mode&0o777)!==0o600||code.nlink!==1||await realpath(config.supervisorCliFile)!==config.supervisorCliFile)throw Error();
  await readOwnerPrivateText(config.supervisorConfigFile,16384);
  const {readSupervisorConfig,runSupervisorCli}=await import(pathToFileURL(config.supervisorCliFile));
  const supervisor=await readSupervisorConfig(config.supervisorConfigFile);
  if(supervisor.port!==config.instance.nativePort)throw Error();
  if(!Array.isArray(supervisor.credentialEnvRefs)||supervisor.credentialEnvRefs.length!==1||supervisor.credentialEnvRefs[0]!==NAME)throw Error();
  const patch=await readOwnerPrivateText(supervisor.patchFile,32768);
  if(patch.replace(/\r\n/g,'\n').trim()!==expectedPatch.trim())throw Error();
  process.env[NAME]=await loadLocalToken(config.localTokenFile);assigned=true;
  // Pin the validated config snapshot: do not re-read a different credential allowlist.
  return await runSupervisorCli(['--config',config.supervisorConfigFile],{readConfig:async()=>supervisor});
 }catch{throw Error('CENTRAL_LAUNCHER_BLOCKED');}
 finally{if(assigned){if(previous===undefined)delete process.env[NAME];else process.env[NAME]=previous;}launching=false;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 if(process.argv.length!==4||process.argv[2]!=='--config'){process.stderr.write('CENTRAL_LAUNCHER_BLOCKED\n');process.exitCode=2;}
 else void launchCentralSupervisor(process.argv[3]).then(code=>{process.exitCode=code;},()=>{process.stderr.write('CENTRAL_LAUNCHER_BLOCKED\n');process.exitCode=1;});
}

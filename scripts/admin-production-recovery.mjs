import {constants} from 'node:fs';
import {lstat,open,realpath,rm} from 'node:fs/promises';
import {dirname,isAbsolute,resolve} from 'node:path';
import {verifiedRecoveryOwner,verifiedPasswordResetOwner} from './admin-production-activate.mjs';
import {issueAdminPasswordRecovery,adminPasswordRecoveryPath,issueAdminPasswordReset,adminPasswordResetPath} from '../apps/gateway/dist/adminPasswordRecovery.js';
import {isPrivateAdminOrigin,readPrivateResetMarker} from '../apps/gateway/dist/adminPasswordResetBoundary.js';

// Run only after an operator has independently verified the existing owner and
// obtained authorization for private delivery. References record that evidence;
// they are not authentication proofs and no HTTP route can call this issuer.
export async function createProductionAdminRecovery({databasePath,adminEntryPath,activationPath,verifiedPersonRef,verificationMethod,verificationRef,secretOutputPath,selectedOrigin,additionalOrigin=process.env.GATEWAY_ADMIN_WEB_ADDITIONAL_ORIGIN,passwordReset=false}) {
 if(!['authenticated-owner-session','verified-private-contact'].includes(verificationMethod)||!/^verification:[a-zA-Z0-9][a-zA-Z0-9._:-]{1,126}$/.test(verificationRef??''))throw new Error('ADMIN_RECOVERY_VERIFICATION_REQUIRED');
 if(!isAbsolute(secretOutputPath??'')||resolve(secretOutputPath)!==secretOutputPath)throw new Error('ADMIN_RECOVERY_OUTPUT_INVALID');
 const directory=dirname(secretOutputPath),parent=await lstat(directory);
 if(!parent.isDirectory()||parent.isSymbolicLink()||(parent.mode&0o777)!==0o700||parent.uid!==process.getuid?.()||await realpath(directory)!==directory)throw new Error('ADMIN_RECOVERY_OUTPUT_INVALID');
 if(passwordReset&&!await readPrivateResetMarker(activationPath))throw new Error("ADMIN_RESET_INGRESS_REQUIRED");
 const verified=passwordReset?await verifiedPasswordResetOwner({databasePath,adminEntryPath,verifiedPersonRef,selectedOrigin,isPrivateAdminOrigin}):null;
 const owner=verified?.owner??await verifiedRecoveryOwner({databasePath,adminEntryPath,verifiedPersonRef,selectedOrigin,additionalOrigin});
 const handle=await open(secretOutputPath,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);let done=false;
 try{
  const current=await lstat(directory),file=await handle.stat();
  if(current.dev!==parent.dev||current.ino!==parent.ino||await realpath(directory)!==directory||!file.isFile()||file.nlink!==1||file.uid!==parent.uid||(file.mode&0o777)!==0o600)throw new Error('ADMIN_RECOVERY_OUTPUT_INVALID');
  const verification={method:verificationMethod,reference:verificationRef,personRef:verifiedPersonRef};
  const issued=verified
   ?await issueAdminPasswordReset({path:adminPasswordResetPath(activationPath),owner,verification,credentialFingerprint:verified.credentialFingerprint})
   :await issueAdminPasswordRecovery({path:adminPasswordRecoveryPath(activationPath),owner,verification});
  await handle.writeFile(JSON.stringify(issued)+'\n');await handle.sync();
  const dirHandle=await open(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{const info=await dirHandle.stat();if(info.dev!==parent.dev||info.ino!==parent.ino)throw new Error('ADMIN_RECOVERY_OUTPUT_INVALID');await dirHandle.sync();}finally{await dirHandle.close();}done=true;
  return {recoveryRef:issued.recoveryRef,expiresAt:issued.expiresAt,secretFileWritten:true};
 }finally{await handle.close();if(!done)await rm(secretOutputPath,{force:true});}
}
function argumentsFrom(argv){
 const passwordReset=argv[0]==='--password-reset';if(passwordReset)argv=argv.slice(1);
 const flags=['--database','--entry','--activation','--verified-owner','--verification-method','--verification-ref','--secret-output'];
 if(![flags.length*2,flags.length*2+2].includes(argv.length)||(argv.length===flags.length*2+2&&argv[flags.length*2]!=='--entry-origin')||flags.some((v,i)=>argv[i*2]!==v))throw new Error('ADMIN_RECOVERY_ARGUMENTS_INVALID');
 const args=Object.fromEntries(['databasePath','adminEntryPath','activationPath','verifiedPersonRef','verificationMethod','verificationRef','secretOutputPath'].map((v,i)=>[v,argv[i*2+1]]));
 if(argv.length===flags.length*2+2)args.selectedOrigin=argv[flags.length*2+1];
 if(passwordReset)args.passwordReset=true;
 return args;
}
if(import.meta.url===`file://${process.argv[1]}`){
 try{process.stdout.write(JSON.stringify(await createProductionAdminRecovery(argumentsFrom(process.argv.slice(2))))+'\n');}
 catch{process.stderr.write('ADMIN_PRODUCTION_RECOVERY_FAILED\n');process.exitCode=1;}
}

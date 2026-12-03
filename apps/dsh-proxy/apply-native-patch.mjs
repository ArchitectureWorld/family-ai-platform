import {isAbsolute} from 'node:path';import {patchNative} from './patch-native.mjs';
const [agent,pi]=process.argv.slice(2);if(process.argv.length!==4||![agent,pi].every(p=>typeof p==='string'&&isAbsolute(p)))throw Error('ABSOLUTE_COPIED_PACKAGE_PATHS_REQUIRED');
// Only a fresh private COPY of official rc3 is supported; never run on production.
const result=await patchNative(agent,pi);process.stdout.write(JSON.stringify(result,null,2)+'\n');

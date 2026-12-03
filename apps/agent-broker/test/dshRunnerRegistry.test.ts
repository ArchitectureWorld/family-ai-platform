import {it,expect} from 'vitest';
import {mkdtempSync,mkdirSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createDshRunnerRegistry} from '../src/dshRunnerRegistry.js';
const root=mkdtempSync(join(tmpdir(),'dsh-targets-'));
const target=(n:number)=>({ownerScope:'actor-context:'+String(n).repeat(64),product:'canvas' as const,agentRef:`agent:dsh-${n}`,endpoint:`http://127.0.0.1:${32000+n}`,stateDir:join(root,`state${n}`),workspace:join(root,`work${n}`),cookieFile:join(root,`cookie${n}`),model:{provider:'configured',model:'chosen'}});
it('keeps the runner registry empty unless explicit member targets are supplied',()=>{expect(createDshRunnerRegistry([]).size).toBe(0);expect(createDshRunnerRegistry([target(1),target(2)]).size).toBe(2);});
it('rejects endpoint reuse, owner reuse, overlapping state and workspace, and cookie aliasing',()=>{
 for(const bad of [{...target(2),endpoint:target(1).endpoint},{...target(2),ownerScope:target(1).ownerScope},{...target(2),stateDir:join(target(1).workspace,'child')},{...target(2),cookieFile:target(1).cookieFile}])expect(()=>createDshRunnerRegistry([target(1),bad])).toThrow();
});
it('canonicalizes symlinks before checking cross-member ownership',()=>{mkdirSync(target(1).workspace);symlinkSync(target(1).workspace,join(root,'alias'));expect(()=>createDshRunnerRegistry([target(1),{...target(2),workspace:join(root,'alias','child')}])).toThrow();});
it('never registers a Hermes identity or arbitrary remote endpoint as a DSH runner',()=>{for(const bad of [{...target(1),agentRef:'agent:hermes-jarvis'},{...target(1),endpoint:'http://10.80.1.2:3080'},{...target(1),ownerScope:'display-name:someone'}])expect(()=>createDshRunnerRegistry([bad])).toThrow();});

it('rejects filesystem root and symlinks to root as member directories',()=>{
 const alias=join(root,'root-alias');symlinkSync('/',alias);
 for(const workspace of ['/',alias])expect(()=>createDshRunnerRegistry([{...target(1),workspace},target(2)])).toThrow();
});

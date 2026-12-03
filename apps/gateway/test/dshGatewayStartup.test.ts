import {afterEach,expect,it,vi} from 'vitest';
import {chmodSync,linkSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {loadDshGatewayDirectory} from '../src/dshGatewayStartup.js';
import {buildProviderRuntime,loadGatewayConfig} from '../src/config.js';
const entry={serviceRef:'service:canvas',agentRef:'agent:dsh-alice',providerProfileRef:'provider-profile:dsh-alice',familyRef:'family:test',personRef:'person:alice',displayName:'Alice Work'};
const dirs:string[]=[];afterEach(()=>{vi.restoreAllMocks();for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});});
function file(value:unknown={agents:[entry]}){const dir=mkdtempSync(join(tmpdir(),'dsh-gateway-config-'));dirs.push(dir);const path=join(dir,'directory.json');writeFileSync(path,JSON.stringify(value),{mode:0o600});return path;}
it('defaults empty and preserves the full Hermes catalog',()=>{
 expect(loadDshGatewayDirectory()).toEqual([]);
 const runtime=buildProviderRuntime({mode:'broker',socketPath:'/tmp/unused.sock'});
 expect(runtime.agents.map(a=>a.agentRef)).toEqual(['agent:hermes-jarvis','agent:hermes-zzh','agent:hermes-nsy']);
});
it('loads identities only and registers a parallel real DSH adapter without replacing Hermes',async()=>{
 const dshAgents=loadDshGatewayDirectory(file());expect(dshAgents).toEqual([entry]);
 const runtime=buildProviderRuntime({mode:'broker',socketPath:'/tmp/unused.sock',dshAgents});
 expect(runtime.agents).toHaveLength(4);expect(runtime.agents.at(-1)).toMatchObject({agentRef:entry.agentRef,providerKind:'dsh'});
 expect(runtime.dshAgents).toEqual([entry]);
 const adapter=runtime.router.resolve(entry.providerProfileRef);
 expect(adapter.constructor.name).toBe('BrokerProviderAdapter');
 // Unsupported before transport proves this is the DSH adapter, not a Hermes alias.
 await expect((adapter as any).cancelFederated({})).rejects.toMatchObject({code:'BROKER_FEDERATION_UNSUPPORTED'});
});
it('rejects unknown keys, secret/endpoint fields, duplicate identities, invalid names and oversized files',()=>{
 for(const value of [{agents:[{...entry,serviceRef:undefined}]},{agents:[{...entry,token:'secret'}]},{agents:[{...entry,endpoint:'http://127.0.0.1:1234'}]},{agents:[entry],extra:true},{agents:[entry,entry]},{agents:[{...entry,displayName:'bad\nname'}]},{agents:[{...entry,agentRef:'agent:hermes-zzh'}]}])expect(()=>loadDshGatewayDirectory(file(value))).toThrow('DSH_GATEWAY_CONFIGURATION_INVALID');
 const path=file();writeFileSync(path,' '.repeat(65537));expect(()=>loadDshGatewayDirectory(path)).toThrow('DSH_GATEWAY_CONFIGURATION_INVALID');
});
it('rejects relative paths, public mode, symlinks and hardlinks',()=>{
 expect(()=>loadDshGatewayDirectory('relative.json')).toThrow('DSH_GATEWAY_CONFIGURATION_INVALID');
 const path=file();chmodSync(path,0o644);expect(()=>loadDshGatewayDirectory(path)).toThrow('DSH_GATEWAY_CONFIGURATION_INVALID');chmodSync(path,0o600);
 symlinkSync(path,path+'.link');expect(()=>loadDshGatewayDirectory(path+'.link')).toThrow('DSH_GATEWAY_CONFIGURATION_INVALID');
 linkSync(path,path+'.hard');expect(()=>loadDshGatewayDirectory(path)).toThrow('DSH_GATEWAY_CONFIGURATION_INVALID');
});
it('does not silently enable a DSH directory outside broker mode',()=>{
 expect(()=>loadGatewayConfig({GATEWAY_DEVICE_TOKEN:'a'.repeat(40),FAMILY_AI_PROVIDER_MODE:'fake',FAMILY_AI_DSH_DIRECTORY_FILE:file()})).toThrow('DSH_GATEWAY_CONFIGURATION_INVALID');
});

it('rejects a file not owned by the effective service account',()=>{
 const path=file();const uid=process.getuid!();vi.spyOn(process,'getuid').mockReturnValue(uid+1);
 expect(()=>loadDshGatewayDirectory(path)).toThrow('DSH_GATEWAY_CONFIGURATION_INVALID');
});

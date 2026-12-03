import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
let application: FastifyInstance | undefined;
let listener: ReturnType<typeof vi.fn>;
let oldUmask: number;
let businessImports: string[];
beforeEach(async()=>{
 oldUmask=process.umask();vi.resetModules();businessImports=[];
 vi.stubEnv('GATEWAY_MODE','production');vi.stubEnv('GATEWAY_MAINTENANCE','validation');vi.stubEnv('GATEWAY_WORKER_MODE','disabled');vi.stubEnv('GATEWAY_HOST','127.0.0.1');vi.stubEnv('GATEWAY_PORT','8790');
 vi.stubEnv('FAMILY_AI_PROVIDER_MODE','invalid-private-provider');vi.stubEnv('GATEWAY_DEVICE_TOKEN','');vi.stubEnv('GATEWAY_DATABASE_PATH','/synthetic-missing/business.sqlite');
 vi.doMock('../src/databaseLock.js',()=>({requireInheritedGatewayDatabaseLock:()=>({close:vi.fn()})}));
 vi.doMock('../src/app.js',()=>{businessImports.push('app');return {buildGatewayApp(){throw new Error('BUSINESS_APP_IMPORTED');}};});
 vi.doMock('../src/config.js',()=>{businessImports.push('config');return {loadGatewayConfig(){throw new Error('BUSINESS_CONFIG_IMPORTED');},buildProviderRuntime(){throw new Error('PROVIDER_BUILT');}};});
 vi.doMock('../src/maintenanceApp.js',async()=>{const actual=await vi.importActual<typeof import('../src/maintenanceApp.js')>('../src/maintenanceApp.js');return {buildMaintenanceApp(){application=actual.buildMaintenanceApp();listener=vi.spyOn(application,'listen').mockResolvedValue('http://127.0.0.1:8790');return application;}};});
 const once=process.once.bind(process);
 vi.spyOn(process,'once').mockImplementation(((event:string,callback:any)=>event==='SIGINT'||event==='SIGTERM'?process:once(event,callback)) as any);
});
afterEach(async()=>{await application?.close();application=undefined;process.umask(oldUmask);vi.restoreAllMocks();vi.unstubAllEnvs();for(const name of ['databaseLock','app','config','maintenanceApp'])vi.doUnmock(`../src/${name}.js`);vi.resetModules();});
it('actual index maintenance branch never loads business app/config despite invalid provider env',async()=>{
 await import('../src/index.js');expect(businessImports).toEqual([]);expect(listener).toHaveBeenCalledWith({host:'127.0.0.1',port:8790});
 expect((await application!.inject('/health')).json().maintenance).toBe('validation');expect((await application!.inject('/api/v1/me')).statusCode).toBe(503);
});
it('actual index rejects a partial control pair before business loading',async()=>{
 vi.stubEnv('GATEWAY_WORKER_MODE',undefined);await expect(import('../src/index.js')).rejects.toThrow('GATEWAY_MAINTENANCE_CONFIGURATION_INVALID');expect(application).toBeUndefined();expect(businessImports).toEqual([]);
});
it('actual index absent controls still chooses the business branch',async()=>{
 vi.stubEnv('GATEWAY_WORKER_MODE',undefined);vi.stubEnv('GATEWAY_MAINTENANCE',undefined);await expect(import('../src/index.js')).rejects.toThrow(/BUSINESS_(APP|CONFIG)_IMPORTED/);expect(application).toBeUndefined();
});

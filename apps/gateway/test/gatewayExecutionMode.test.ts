import { describe, expect, it } from 'vitest';
import { loadGatewayExecutionMode, loadGatewayListenerConfig } from '../src/gatewayExecutionMode.js';
const valid={GATEWAY_MODE:'production',GATEWAY_MAINTENANCE:'validation',GATEWAY_WORKER_MODE:'disabled'};
describe('gateway execution configuration',()=>{
 it('defaults to active with both new variables absent',()=>expect(loadGatewayExecutionMode({})).toEqual({maintenance:'off',worker:'enabled'}));
 it('accepts only the paired production maintenance profile',()=>expect(loadGatewayExecutionMode(valid)).toEqual({maintenance:'validation',worker:'disabled'}));
 for(const env of [{GATEWAY_MAINTENANCE:'validation'},{GATEWAY_WORKER_MODE:'disabled'},{...valid,GATEWAY_MODE:'development'},{...valid,GATEWAY_MODE:'test'},{...valid,GATEWAY_MODE:undefined},{...valid,GATEWAY_MAINTENANCE:''},{...valid,GATEWAY_MAINTENANCE:'off'},{...valid,GATEWAY_WORKER_MODE:'enabled'},{...valid,GATEWAY_WORKER_MODE:'0'},{...valid,GATEWAY_MAINTENANCE:'secret-invalid'}])it(`fails closed for ${JSON.stringify(env)}`,()=>expect(()=>loadGatewayExecutionMode(env)).toThrow('GATEWAY_MAINTENANCE_CONFIGURATION_INVALID'));
 it('does not inspect business configuration in maintenance',()=>expect(loadGatewayExecutionMode({...valid,FAMILY_AI_PROVIDER_MODE:'invalid-private',GATEWAY_DATABASE_PATH:'/missing',FAMILY_AI_ATTACHMENT_ROOT:'/missing',GATEWAY_DEVICE_TOKEN:''})).toEqual({maintenance:'validation',worker:'disabled'}));
 it('preserves default listener',()=>expect(loadGatewayListenerConfig({})).toEqual({host:'127.0.0.1',port:8790}));
 it('preserves approved container listener',()=>expect(loadGatewayListenerConfig({GATEWAY_HOST:'0.0.0.0',GATEWAY_CONTAINERIZED:'true',GATEWAY_PORT:'8791'})).toEqual({host:'0.0.0.0',port:8791}));
 for(const env of [{GATEWAY_HOST:'0.0.0.0'},{GATEWAY_HOST:'example.com'},{GATEWAY_HOST:'0.0.0.0',GATEWAY_CONTAINERIZED:'1'},{GATEWAY_PORT:'0'},{GATEWAY_PORT:'65536'},{GATEWAY_PORT:'-1'},{GATEWAY_PORT:'1.5'},{GATEWAY_PORT:''},{GATEWAY_PORT:'NaN'}])it(`rejects listener ${JSON.stringify(env)}`,()=>expect(()=>loadGatewayListenerConfig(env)).toThrow());
});

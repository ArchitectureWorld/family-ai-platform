import { expect, it } from 'vitest';
import { loadGatewayConfig } from '../src/config.js';
it('full business config loader refuses maintenance before provider/path validation',()=>{
 expect(()=>loadGatewayConfig({GATEWAY_MODE:'production',GATEWAY_MAINTENANCE:'validation',GATEWAY_WORKER_MODE:'disabled',FAMILY_AI_PROVIDER_MODE:'synthetic-invalid-provider'})).toThrow('GATEWAY_MAINTENANCE_REQUIRES_ISOLATED_ENTRY');
});
it('full business config loader rejects partial controls instead of returning active config',()=>{
 expect(()=>loadGatewayConfig({GATEWAY_DEVICE_TOKEN:'synthetic-long-enough-token',GATEWAY_MAINTENANCE:'validation'})).toThrow('GATEWAY_MAINTENANCE_CONFIGURATION_INVALID');
});

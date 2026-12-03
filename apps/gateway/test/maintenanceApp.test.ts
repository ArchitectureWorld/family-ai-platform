import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, lstatSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildGatewayApp } from '../src/app.js';
import { createGatewayProcessLifecycle } from '../src/gatewayProcessLifecycle.js';

const maintenance = { maintenance: 'validation', worker: 'disabled' } as const;
const roots: string[] = [];
const apps: Awaited<ReturnType<typeof buildGatewayApp>>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(a=>a.close())); roots.splice(0).forEach(p=>rmSync(p,{recursive:true,force:true})); vi.restoreAllMocks(); });
function options(extra = {}) { return { databasePath:'/nonexistent/maintenance-fixture/db.sqlite', databaseOpenRequest:{intent:'gateway-existing'}, deviceToken:'synthetic-maintenance-token', mode:'production', executionMode:maintenance, ...extra } as any; }
async function start(extra = {}) { const app=await buildGatewayApp(options(extra)); apps.push(app); return app; }
function inventory(root:string):unknown { return readdirSync(root).sort().map(name=>{const path=join(root,name),s=lstatSync(path);return [name,s.ino,s.mode,s.isDirectory()?inventory(path):createHash('sha256').update(readFileSync(path)).digest('hex')];}); }
describe('validation maintenance startup boundary',()=>{
 it('starts without touching a missing database or attachment directory and requires no provider',async()=>{
  const root=mkdtempSync(join(tmpdir(),'family-maintenance-'));roots.push(root);
  const before=inventory(root);const app=await start({databasePath:join(root,'missing','db.sqlite'),attachmentRoot:join(root,'missing-attachments')});
  expect((await app.inject('/health')).json()).toEqual({ok:true,protocolVersion:1,service:'family-ai-gateway-foundation',maintenance:'validation',worker:'disabled'});
  expect(inventory(root)).toEqual(before);
 });
 it('preserves database/WAL/config/attachments and existing lock inode, including invalid business bytes',async()=>{
  const root=mkdtempSync(join(tmpdir(),'family-maintenance-'));roots.push(root);mkdirSync(join(root,'attachments'));
  for(const name of ['db.sqlite','db.sqlite-wal','config.json','.family-ai-gateway.lock'])writeFileSync(join(root,name),'synthetic-'+name,{mode:0o600});
  writeFileSync(join(root,'attachments','pending-upload'),'synthetic attachment');const before=inventory(root);
  const app=await start({databasePath:join(root,'db.sqlite'),attachmentRoot:join(root,'attachments')});
  await app.inject('/api/v1/conversations');await app.close();expect(inventory(root)).toEqual(before);
 });
 it('does not inspect provider options, reconcile runtime data, or schedule cleanup',async()=>{
  const interval=vi.spyOn(globalThis,'setInterval');let touched=0;
  const input=options();for(const key of ['providerAdapter','providerRouter','configuredAgentRuntimes','databaseOpenRequest','attachmentRoot'])Object.defineProperty(input,key,{get(){touched++;throw new Error('business accessed');}});
  const app=await buildGatewayApp(input);apps.push(app);await app.ready();expect(touched).toBe(0);expect(interval).not.toHaveBeenCalled();
 });
 for(const method of ['GET','POST','PUT','PATCH','DELETE','OPTIONS','HEAD'] as const)it(`rejects ${method} business requests without input echo`,async()=>{
  const app=await start();const response=await app.inject({method,url:'/api/v1/admin/provider-costs?secret=synthetic-private',headers:{authorization:'Bearer synthetic-private'},...(method==='HEAD'?{}:{payload:'synthetic-private'})});
  expect(response.statusCode).toBe(503);expect(response.headers['cache-control']).toBe('no-store');expect(response.headers['retry-after']).toBe('30');expect(response.body).not.toContain('synthetic-private');
 });
 it('rejects malformed bodies before JSON parsing and does not expose UI/SSE',async()=>{
  const app=await start();for(const url of ['/api/v1/conversations','/admin/','/member/','/api/v1/events','/health']){
   const r=await app.inject({method:'POST',url,headers:{'content-type':'application/json'},payload:'{bad-private'});expect(r.statusCode).toBe(503);expect(r.body).not.toContain('bad-private');
  }
 });
 it('does not echo malformed request URLs or unknown private headers',async()=>{
  const app=await start();for(const url of ['/synthetic-private-%zz','/api/v1/%E0%A4%A?token=synthetic-private']){
   const r=await app.inject({url,headers:{'x-private-input':'synthetic-private'}});expect(r.statusCode).toBeGreaterThanOrEqual(400);expect(r.body).not.toContain('synthetic-private');
  }
 });
 it('keeps health compatible but explicitly maintenance, including HEAD',async()=>{
  const app=await start();const r=await app.inject('/health');expect(r.headers['cache-control']).toBe('no-store');expect(r.json().maintenance).toBe('validation');expect((await app.inject({method:'HEAD',url:'/health'})).statusCode).toBe(200);
 });
 for(const executionMode of [{maintenance:'validation',worker:'enabled'},{maintenance:'off',worker:'disabled'},null,{maintenance:'validation',worker:'disabled',extra:true}])it(`rejects malformed direct execution control ${JSON.stringify(executionMode)}`,async()=>{
  await expect(buildGatewayApp(options({executionMode}))).rejects.toThrow('GATEWAY_MAINTENANCE_CONFIGURATION_INVALID');
 });
 it('rejects maintenance in development before opening storage',async()=>{await expect(buildGatewayApp(options({mode:'development'}))).rejects.toThrow('GATEWAY_MAINTENANCE_CONFIGURATION_INVALID');});
 it('keeps the existing active-mode production provider requirement',async()=>{await expect(buildGatewayApp(options({executionMode:undefined}))).rejects.toThrow('production requires an explicit provider');});
 it('keeps lock ownership until maintenance app closes',async()=>{const app=await start();const events:string[]=[];app.addHook('onClose',async()=>{events.push('app');});const lifecycle=createGatewayProcessLifecycle({app,lock:{close(){events.push('lock');}}});await Promise.all([lifecycle.close(),lifecycle.close()]);expect(events).toEqual(['app','lock']);});
});

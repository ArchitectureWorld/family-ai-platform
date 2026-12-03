import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const root = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('scripts/release-build-inputs.json', root), 'utf8'));
const source = readFileSync(new URL('scripts/runtime-tool-manifest.mjs', root), 'utf8');
const declaration = source.match(/const toolPaths = (\[[\s\S]*?\]);/);
assert.ok(declaration, 'tool manifest must declare its exact input set');
const tools = JSON.parse(declaration[1]);
const paths = ['scripts/runtime_admin_restore.py', 'scripts/release-readonly-policy.mjs', 'scripts/runtime-stop-lease.mjs', 'scripts/release-controller-model.mjs', 'scripts/release-controller-store.mjs', 'scripts/runtime_existing_lock.py', 'scripts/runtime_locked_consumer.py', 'scripts/runtime-consumer-lock.mjs', 'scripts/runtime-stop-live.mjs', 'scripts/runtime-stop-network-observation.mjs', 'scripts/runtime_admin_barrier.py', 'scripts/runtime-nginx-route-observation.mjs', 'scripts/runtime_anchored_admin_barrier.py'];
for (const path of paths) test(`${path} is classified and sealed explicitly`, () => {
  assert.equal(manifest.rules.find(r => r.pattern === path)?.classification, 'runtime-build');
  assert.equal(tools.filter(p => p === path).length, 1);
});
for (const path of ['apps/gateway/src/gatewayExecutionMode.ts','apps/gateway/src/maintenanceApp.ts']) test(`${path} is included in the sealed entry dependencies`,()=>{
  assert.equal(tools.filter(p=>p===path).length,1);
});
const scripts = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).scripts;
for (const path of ['scripts/runtime_admin_restore_integration.test.py', 'scripts/runtime_admin_restore.test.py', 'scripts/runtime_admin_barrier_consumers.test.py', 'scripts/runtime_anchored_admin_barrier.test.py', 'scripts/runtime-nginx-route-observation.test.mjs', 'scripts/runtime_admin_barrier.test.py', 'scripts/runtime_locked_consumer.test.py', 'scripts/runtime-consumer-lock.test.mjs', 'scripts/runtime-stop-network-observation.test.mjs']) test(`${path} runs in the aggregate script gate`, () => {
  assert.ok(scripts['test:scripts'].split(/\s+/).includes(path));
});

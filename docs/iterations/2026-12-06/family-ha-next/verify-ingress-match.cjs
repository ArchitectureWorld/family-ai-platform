const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { runInNewContext } = require('node:vm');
const assert = require('node:assert/strict');
const source = readFileSync(process.argv[2], 'utf8');
const expectedHash = '6d130740225fee3fbfb6eeb5ea035b3e1fb6423961223973574eb1b855958c21';
assert([source, source.replace(/\n$/, '')].some(s => createHash('sha256').update(s).digest('hex') === expectedHash), 'Use the measured live matcher');
const groups = source.match(/^const managementGroups = new Set\(\[[\s\S]*?^\]\);/m)?.[0];
const fn = source.match(/^function permittedPath\(path\) \{[\s\S]*?^\}/m)?.[0];
assert(groups && fn);
const match = runInNewContext(groups + '\n' + fn + '\npermittedPath');
for (const [p, expected] of [
  ['/admin/', true],
  ['/api/v1/admin/home-assistant/readiness', false],
  ['/api/v1/admin/devices/home-assistant/readiness', true],
  ['/api/v1/admin/devicesX/home-assistant/readiness', false],
  ['/api/v1/admin/lan-access', false],
  ['/api/v1/admin/speakers/status', true],
  ['/api/v1/portal/context', true]
]) assert.equal(match(p), expected, p);
console.log('Pinned production matcher: 7/7 passed.');

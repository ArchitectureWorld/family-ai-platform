// Offline evidence consistency only. No process execution, network or Docker access.
import { pathToFileURL } from 'node:url';

const MAX_BYTES = 1024 * 1024;
const namePattern = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const revisionPattern = /^[a-f0-9]{40}$/;
const imagePattern = /^sha256:[a-f0-9]{64}$/;
function requireValue(condition) { if (!condition) throw new Error('INPUT_INVALID'); }
function object(value, keys) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value));
  requireValue(Object.keys(value).sort().join('\0') === [...keys].sort().join('\0'));
  return value;
}
function string(value, pattern) { requireValue(typeof value === 'string' && pattern.test(value)); return value; }
function integer(value, max = Number.MAX_SAFE_INTEGER) { requireValue(Number.isSafeInteger(value) && value > 0 && value <= max); return value; }
function timestamp(value) {
  requireValue(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$|^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value));
  const n = Date.parse(value); requireValue(Number.isFinite(n));
  requireValue(new Date(n).toISOString() === (value.length === 20 ? value.replace('Z','.000Z') : value));
  return n;
}
function array(value, max, empty = false) { requireValue(Array.isArray(value) && value.length <= max && (empty || value.length > 0)); return value; }
function unique(values) { requireValue(new Set(values).size === values.length); }
function runtime(value) {
  object(value, ['project','service','containerId','imageId','revision','startedAt','configDigest','mountsDigest','networks']);
  const networks = array(value.networks, 16).map(n => {
    object(n,['id','aliases']);
    const aliases = array(n.aliases,32).map(a=>string(a,namePattern)).sort(); unique(aliases);
    return {id:string(n.id,digestPattern),aliases};
  }).sort((a,b)=>a.id.localeCompare(b.id)); unique(networks.map(n=>n.id));
  return {project:string(value.project,namePattern),service:string(value.service,namePattern),containerId:string(value.containerId,digestPattern),imageId:string(value.imageId,imagePattern),revision:string(value.revision,revisionPattern),startedAt:timestamp(value.startedAt),configDigest:string(value.configDigest,digestPattern),mountsDigest:string(value.mountsDigest,digestPattern),networks};
}
function topology(value) {
  requireValue(value !== null && typeof value === 'object');
  if (value.kind === 'host-loopback') {
    object(value,['kind','host','port']); requireValue(value.host === '127.0.0.1');
    return {kind:value.kind,host:value.host,port:integer(value.port,65535)};
  }
  object(value,['kind','networkId','proxyContainerId','proxyImageId','proxyConfigDigest','proxyNetworkIds','targetService','targetAlias','targetPort']);
  requireValue(value.kind === 'internal-network');
  const proxyNetworkIds=array(value.proxyNetworkIds,16).map(id=>string(id,digestPattern)).sort(); unique(proxyNetworkIds);
  return {kind:value.kind,proxyNetworkIds,networkId:string(value.networkId,digestPattern),proxyContainerId:string(value.proxyContainerId,digestPattern),proxyImageId:string(value.proxyImageId,imagePattern),proxyConfigDigest:string(value.proxyConfigDigest,digestPattern),targetService:string(value.targetService,namePattern),targetAlias:string(value.targetAlias,namePattern),targetPort:integer(value.targetPort,65535)};
}
function path(value) {
  requireValue(typeof value === 'string' && value.length <= 240 && /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value));
  const parts = value.split('/');
  requireValue(parts.every(p=>p!=='.' && p!=='..' && !/^\.(?:git(?:$|\.)|env)/i.test(p) && !/^(?:secrets?|credentials?)(?:$|\.)|^node_modules$/i.test(p)));
  requireValue(!/\.(?:sqlite(?:-.*)?|db|pem|key|p12|pfx|credentials\.json|secrets\.json)$/i.test(value));
  return value;
}
function changes(value) {
  const rows = array(value,256).map(c=>{
    object(c,['path','beforeBlob','afterBlob','beforeMode','afterMode']);
    for (const side of ['before','after']) {
      const blob=c[side+'Blob'],mode=c[side+'Mode'];
      requireValue((blob === null && mode === null) || (typeof blob === 'string' && revisionPattern.test(blob) && ['100644','100755'].includes(mode)));
    }
    requireValue(c.beforeBlob !== null || c.afterBlob !== null);
    requireValue(c.beforeBlob !== c.afterBlob || c.beforeMode !== c.afterMode);
    return {path:path(c.path),beforeBlob:c.beforeBlob,afterBlob:c.afterBlob,beforeMode:c.beforeMode,afterMode:c.afterMode};
  }).sort((a,b)=>a.path.localeCompare(b.path));
  unique(rows.map(c=>c.path)); return rows;
}
function candidate(value) {
  object(value,['baseRevision','sourceRevision','imageId','manifestSha256','observedManifestSha256','archiveSha256','observedArchiveSha256','schemaHead','clientDatabaseVersion','changes']);
  const normalized={};
  for (const key of ['baseRevision','sourceRevision']) normalized[key]=string(value[key],revisionPattern);
  for (const key of ['manifestSha256','observedManifestSha256','archiveSha256','observedArchiveSha256']) normalized[key]=string(value[key],digestPattern);
  normalized.imageId=string(value.imageId,imagePattern);
  normalized.schemaHead=integer(value.schemaHead); normalized.clientDatabaseVersion=integer(value.clientDatabaseVersion);
  normalized.changes=changes(value.changes); return normalized;
}
function report(blockers, kind = null, count = 0) {
  return {kind:'family-release-readonly-report',version:1,status:blockers.length?'blocked':'consistent',evidenceScope:'supplied-offline-evidence-only',liveVerified:false,deploymentAuthorized:false,releaseGates:{R1:false,R2:false,R3:false},topology:kind,changeCount:count,blockers};
}
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export function evaluateReleaseEvidence(input, nowMs = Date.now()) {
  try {
    requireValue(Number.isFinite(nowMs));
    object(input,['version','kind','capturedAt','expected','observed','candidate','policy']);
    requireValue(input.version === 1 && input.kind === 'family-release-readonly-evidence');
    const at=timestamp(input.capturedAt);
    object(input.expected,['runtime','topology']); object(input.observed,['targets','topology']);
    object(input.policy,['schemaHead','clientDatabaseVersion','allowedChanges']);
    const expected=runtime(input.expected.runtime), targets=array(input.observed.targets,32,true).map(runtime);
    const wantedTopology=topology(input.expected.topology), actualTopology=topology(input.observed.topology);
    const c=candidate(input.candidate), allowed=changes(input.policy.allowedChanges);
    const policySchema=integer(input.policy.schemaHead),policyClient=integer(input.policy.clientDatabaseVersion);
    const blockers=[];
    if (nowMs-at>300000) blockers.push('EVIDENCE_EXPIRED');
    if (at-nowMs>5000) blockers.push('EVIDENCE_FUTURE');
    if (expected.startedAt>at || targets.some(t=>t.startedAt>at)) blockers.push('RUNTIME_TIME_INVALID');
    if (targets.length!==1) blockers.push('TARGET_NOT_UNIQUE');
    else if (!equal(expected,targets[0])) blockers.push('RUNTIME_DRIFT');
    if (!equal(wantedTopology,actualTopology)) blockers.push('TOPOLOGY_DRIFT');
    if (wantedTopology.kind==='internal-network') {
      const network=expected.networks.find(n=>n.id===wantedTopology.networkId);
      if (!wantedTopology.proxyNetworkIds.includes(wantedTopology.networkId) || !network?.aliases.includes(wantedTopology.targetAlias) || wantedTopology.targetService!==expected.service || wantedTopology.proxyContainerId===expected.containerId) blockers.push('TOPOLOGY_BINDING_INVALID');
    }
    if (c.baseRevision!==expected.revision) blockers.push('BASE_MISMATCH');
    if (c.sourceRevision===c.baseRevision || c.imageId===expected.imageId) blockers.push('CANDIDATE_INVALID');
    if (c.manifestSha256!==c.observedManifestSha256 || c.archiveSha256!==c.observedArchiveSha256) blockers.push('ARTIFACT_MISMATCH');
    if (c.schemaHead!==policySchema || c.clientDatabaseVersion!==policyClient) blockers.push('CAPABILITY_MISMATCH');
    if (!equal(c.changes,allowed)) blockers.push('CHANGESET_MISMATCH');
    return report(blockers,wantedTopology.kind,c.changes.length);
  } catch { return report(['INPUT_INVALID']); }
}
async function main() {
  let result;
  if (process.argv.length!==2) result=report(['CLI_ARGUMENTS_INVALID']);
  else {
    try {
      const chunks=[];let total=0;
      for await (const chunk of process.stdin) {
        total+=chunk.length;
        if(total>MAX_BYTES) { result=report(['INPUT_TOO_LARGE']); break; }
        chunks.push(chunk);
      }
      if(!result) result=evaluateReleaseEvidence(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch { result=report(['INPUT_INVALID']); }
  }
  process.stdout.write(JSON.stringify(result)+'\n');
  process.exitCode=result.status==='consistent'?0:2;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

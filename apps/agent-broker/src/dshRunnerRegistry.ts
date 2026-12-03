import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, relative, sep } from 'node:path';
import { DshParallelRunner, type DshParallelTarget } from './dshParallelRunner.js';
import { DshEngineBridge } from './dshEngineBridge.js';

function canonical(path: string): string {
  if (!isAbsolute(path)) throw new Error('DSH paths must be absolute');
  let current = resolve(path); const suffix: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) throw new Error('DSH path root unavailable');
    suffix.unshift(basename(current)); current = parent;
  }
  const result = join(realpathSync(current), ...suffix);
  if (dirname(result) === result) throw new Error('DSH target cannot be filesystem root');
  return result;
}
const contains = (parent: string, child: string) => { const rel = relative(parent, child); return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)); };
const overlaps = (a: string, b: string) => contains(a, b) || contains(b, a);

/** Explicit server-owned targets only. This does NOT grant a Family roster entitlement.
 * The existing authenticated Gateway must still authorize every invocation. Empty by default.
 * Parent directories must remain owner-only; this is not a same-UID OS sandbox. */
export function createDshRunnerRegistry(targets: readonly DshParallelTarget[]): ReadonlyMap<string, DshParallelRunner> {
  const endpoints = new Set<string>(); const owners = new Set<string>(); const agents = new Set<string>();
  const paths: string[] = [];
  const checked = targets.map(source => {
    const target = structuredClone(source);
    if (!/^actor-context:[a-f0-9]{64}$/.test(target.ownerScope) ||
        !/^agent:dsh-[a-z0-9][a-z0-9._:-]{0,110}$/.test(target.agentRef) ||
        !['canvas','family','me'].includes(target.product) ||
        !target.model.provider.trim() || !target.model.model.trim()) throw new Error('Invalid DSH target identity');
    const endpoint = new URL(target.endpoint);
    if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port ||
        endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash)
      throw new Error('Invalid DSH loopback endpoint');
    target.endpoint = endpoint.origin;
    const owner = JSON.stringify([target.ownerScope,target.product]);
    if (endpoints.has(target.endpoint) || owners.has(owner) || agents.has(target.agentRef)) throw new Error('Duplicate DSH member binding');
    endpoints.add(target.endpoint); owners.add(owner); agents.add(target.agentRef);
    target.workspace = canonical(target.workspace); target.stateDir = canonical(target.stateDir); target.cookieFile = canonical(target.cookieFile);
    if (target.admissionSocket !== undefined) {
      target.admissionSocket = canonical(target.admissionSocket);
      if (!contains(target.stateDir, target.admissionSocket) || target.admissionSocket === target.stateDir || target.admissionSocket.length > 100) throw Error('Private admission must be inside member state');
    }
    const ownPaths = [target.workspace,target.stateDir,target.cookieFile];
    if (ownPaths.some(p => paths.some(prior => overlaps(p,prior)))) throw new Error('Overlapping DSH member paths');
    // State and workspace must not contain one another, including credentials.
    for (let i=0;i<ownPaths.length;i++) for(let j=i+1;j<ownPaths.length;j++)
      if (overlaps(ownPaths[i]!,ownPaths[j]!)) throw new Error('Overlapping DSH target paths');
    paths.push(...ownPaths);
    return target;
  });
  return new Map(checked.map(target => [target.agentRef,new DshParallelRunner(target,new DshEngineBridge())]));
}

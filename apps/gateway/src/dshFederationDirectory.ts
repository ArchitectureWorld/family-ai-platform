/** Server-owned allowlist, not an entitlement grant. Every entry additionally needs
 * an existing live Family membership, assistant assignment and runtime binding. */
export interface DshFederationDirectoryEntry {
  serviceRef: string;
  agentRef: string;
  providerProfileRef: string;
  familyRef: string;
  personRef: string;
}
export function validateDshFederationDirectory(entries: readonly DshFederationDirectoryEntry[]): readonly DshFederationDirectoryEntry[] {
  if (!Array.isArray(entries)) throw new Error('DSH_DIRECTORY_INVALID');
  const agents = new Set<string>();
  const profiles = new Set<string>();
  return entries.map(entry => {
    if (!entry || !/^service:[a-z0-9][a-z0-9._:-]{1,126}$/.test(entry.serviceRef) || !/^agent:dsh-[a-z0-9][a-z0-9._:-]{0,110}$/.test(entry.agentRef) ||
        !/^provider-profile:dsh-[a-z0-9][a-z0-9._:-]{0,100}$/.test(entry.providerProfileRef) ||
        !/^family:[a-z0-9][a-z0-9._:-]{1,126}$/.test(entry.familyRef) ||
        !/^person:[a-z0-9][a-z0-9._:-]{1,126}$/.test(entry.personRef) ||
        agents.has(entry.agentRef) || profiles.has(entry.providerProfileRef)) throw new Error('DSH_DIRECTORY_INVALID');
    agents.add(entry.agentRef); profiles.add(entry.providerProfileRef);
    return Object.freeze({...entry});
  });
}

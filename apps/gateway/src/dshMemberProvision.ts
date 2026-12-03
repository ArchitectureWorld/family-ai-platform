import {createHash} from 'node:crypto';
import type {GatewayDatabase} from './database.js';
import {AgentManagementRepository} from './agentManagement.js';
import {validateDshGatewayDirectory,type DshGatewayDirectoryEntry} from './dshGatewayStartup.js';

/** Explicit operator action only: caller supplies a trusted private directory, owns the
 * existing Gateway database lock and must have authority to mount this exact member agent.
 * No startup/HTTP entrypoint, account creation, token access or implicit grant expansion. */
export interface DshMemberProvisionInput {directory:readonly DshGatewayDirectoryEntry[];entry:DshGatewayDirectoryEntry;serviceRef:string}
/** Validation only: no grants, writes or transaction side effects. */
export function preflightDshMember(db:GatewayDatabase,input:DshMemberProvisionInput){
 const directory=validateDshGatewayDirectory(input.directory);
 const [entry]=validateDshGatewayDirectory([input.entry]);
 if(!entry||!directory.some(e=>e.agentRef===entry.agentRef&&e.providerProfileRef===entry.providerProfileRef&&e.familyRef===entry.familyRef&&e.personRef===entry.personRef&&e.displayName===entry.displayName&&e.serviceRef===entry.serviceRef)||input.serviceRef!==entry.serviceRef||!/^service:[a-z0-9][a-z0-9._:-]{1,126}$/.test(input.serviceRef))throw Error('DSH_MEMBER_PROVISION_INVALID');
  const service=db.prepare("SELECT 1 FROM federation_services WHERE service_ref=? AND product='canvas' AND status='active' AND revoked_at IS NULL").get(input.serviceRef);
  const member=db.prepare(`SELECT 1 FROM persons p JOIN family_memberships fm ON fm.person_ref=p.person_ref
    JOIN families f ON f.family_ref=fm.family_ref WHERE p.person_ref=? AND f.family_ref=?
    AND p.status='active' AND f.status='active' AND fm.status='active'`).get(entry.personRef,entry.familyRef);
  const runtime=db.prepare(`SELECT 1 FROM agent_runtime_bindings rb JOIN provider_profiles pp ON pp.provider_profile_ref=rb.provider_profile_ref
    JOIN agents a ON a.agent_ref=rb.agent_ref WHERE rb.agent_ref=? AND rb.provider_profile_ref=? AND rb.status='active' AND pp.provider_kind='dsh'`).get(entry.agentRef,entry.providerProfileRef);
  // Native persistent history must never be transferred to a different person, even
  // when an earlier assignment was ended. Remapping requires separate reviewed migration.
  const alias=db.prepare('SELECT 1 FROM agent_runtime_bindings WHERE provider_profile_ref=? AND agent_ref<>? LIMIT 1').get(entry.providerProfileRef,entry.agentRef);
  const conflict=db.prepare(`SELECT 1 FROM assistant_assignments WHERE (agent_ref=? OR provider_profile_ref=?) AND
    (agent_ref<>? OR person_ref<>? OR provider_profile_ref<>? OR (status='active' AND is_default<>0)) LIMIT 1`).get(entry.agentRef,entry.providerProfileRef,entry.agentRef,entry.personRef,entry.providerProfileRef);
  if(!service||!member||!runtime||conflict||alias)throw Error('DSH_MEMBER_PROVISION_CONFLICT');
  return {entry,serviceRef:input.serviceRef,product:'canvas' as const,
    ownerScope:'actor-context:'+createHash('sha256').update(JSON.stringify([input.serviceRef,'canvas',entry.familyRef,entry.personRef])).digest('hex')};
}
export function provisionDshMember(db:GatewayDatabase,input:DshMemberProvisionInput){
 return db.transaction(()=>{
  const {entry,...result}=preflightDshMember(db,input);
  const mount=new AgentManagementRepository(db).mountMemberAgent({familyRef:entry.familyRef,personRef:entry.personRef,agentRef:entry.agentRef});
  if(mount.isDefault||mount.providerProfileRef!==entry.providerProfileRef)throw Error('DSH_MEMBER_PROVISION_CONFLICT');
  return {...result,mount};
 }).immediate();
}

import {it,expect} from 'vitest';
import {FederationRepository} from '../src/federationRepository.js';
import type {GatewayDatabase} from '../src/database.js';
const entry={serviceRef:'service:canvas',agentRef:'agent:dsh-a',providerProfileRef:'provider-profile:dsh-a',familyRef:'family:aa',personRef:'person:aa'};
it('refuses malformed or shared DSH directory configuration before database access',()=>{
 for(const bad of [{...entry,agentRef:'agent:hermes-zzh'},{...entry,providerProfileRef:'provider-profile:broker-zzh'},{...entry,familyRef:'display:name'}])expect(()=>new FederationRepository({} as GatewayDatabase,{dshAgents:[bad]})).toThrow();
 expect(()=>new FederationRepository({} as GatewayDatabase,{dshAgents:[entry,{...entry,personRef:'person:bb'}]})).toThrow();
});

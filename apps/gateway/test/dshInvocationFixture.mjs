/** SYNTHETIC ONLY: isolated SQLite accounts/assignments and explicit synthetic
 * model refs. No production key/source reader. Uses built Gateway+SDK modules.
 * Parent E2E must supply a real createAgentBroker socket, not hand-sign proofs. */
import {mkdtemp,rm} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {openGatewayDatabase} from '../dist/database.js';
import {FamilyDomainRepository} from '../dist/familyDomain.js';
import {DshInvocationAuthority} from '../dist/dshInvocationAuthority.js';
import {buildGatewayApp} from '../dist/app.js';
import {BrokerProviderAdapter,ProviderAdapterRouter} from '@family-ai/provider-adapter-sdk';

export async function createDshGatewayFixture({testDirectory,brokerSocketPath,nativePort=32581,proxyPort=32591,agentRef='agent:dsh-fixture',instanceRef='instance:fixture',routeRef='route:synthetic',credentialRef='credential:synthetic',billingRef='billing:synthetic',brokerLogger}){
 if(!isAbsolute(testDirectory)||!isAbsolute(brokerSocketPath))throw Error('SYNTHETIC_FIXTURE_PATH_REQUIRED');
 const root=await mkdtemp(join(testDirectory,'gw-fixture-'));
 const databasePath=join(root,'db.sqlite');const db=openGatewayDatabase(databasePath,{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'});let app;
 try{
  const setup=new FamilyDomainRepository(db).initializeFamily({familyName:'Synthetic test only',ownerName:'Synthetic member',deviceName:'Synthetic device',deviceCredential:'synthetic-device-'+randomUUID()});
  const familyRef=setup.family.familyRef,personRef=setup.owner.personRef,entry=setup.entries.personal;
  const providerProfileRef='provider-profile:dsh-fixture',serviceRef='service:canvas',serviceToken='synthetic-service-'+randomUUID(),now=new Date().toISOString();
  db.prepare('INSERT INTO agents VALUES(?,?,?)').run(agentRef,'Synthetic DSH',now);
  db.prepare('INSERT INTO provider_profiles VALUES(?,?,?,?)').run(providerProfileRef,'dsh','synthetic only',now);
  db.prepare('INSERT INTO agent_runtime_bindings VALUES(?,?,?,?,?)').run(agentRef,providerProfileRef,'active',now,now);
  db.prepare('INSERT INTO assistant_assignments(assignment_ref,person_ref,agent_ref,provider_profile_ref,status,effective_from,is_default) VALUES(?,?,?,?,?,?,?)').run('assistant-assignment:dsh-fixture',personRef,agentRef,providerProfileRef,'active',now,0);
  const subject={familyRef,personRef,serviceRef,product:'canvas',agentRef,instanceRef,nativePort,proxyPort};
  const approval={subject,providerProfileRef,routeRef,credentialRef,billingRef,model:'gpt-6.1-sol',version:1};
  const authority=new DshInvocationAuthority({approvals:[approval]}),authoritySocketPath=join(root,'authority.sock');
  const adapter=new BrokerProviderAdapter({socketPath:brokerSocketPath,targetAgentRef:agentRef,providerProfileRef,runtime:'dsh-local',maxDeadlineMs:30000,...(brokerLogger?{logger:brokerLogger}:{})});
  app=await buildGatewayApp({databasePath,databaseOpenRequest:{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'},deviceToken:'synthetic-device-token-'+randomUUID(),mode:'test',providerRouter:new ProviderAdapterRouter([[providerProfileRef,adapter]]),dshAgents:[{agentRef,providerProfileRef,familyRef,personRef,serviceRef}],dshInvocationBridge:{authority,socketPath:authoritySocketPath},federationServices:[{serviceRef,product:'canvas',token:serviceToken}]});
  await app.ready();
  const cookie=`family_ai_web_entry_session_ref=${entry.entrySessionRef}; family_ai_web_entry_token=${entry.token}`;
  async function login(){const response=await app.inject({method:'GET',url:'/api/v1/federation/session',headers:{authorization:`Bearer ${serviceToken}`,cookie}});if(response.statusCode!==204)throw Error('SYNTHETIC_LOGIN_FAILED');return response.headers['x-family-ai-context-ref'];}
  return {app,db,authority,subject,approval,authoritySocketPath,root,login,
   invoke:async({prompt='Synthetic test',invocationRef='invocation:'+randomUUID(),localSessionRef='local-session:synthetic',externalSessionRef}={})=>app.inject({method:'POST',url:'/api/v1/federation/invocations',headers:{authorization:`Bearer ${serviceToken}`},payload:{protocolVersion:1,actorContextRef:await login(),product:'canvas',agentRef,invocationRef,correlationRef:'correlation:'+randomUUID(),localSessionRef,prompt,timeoutMs:30000,resultPersistence:'durable-v1',...(externalSessionRef?{externalSessionRef}:{})}}),
   logout:()=>app.inject({method:'POST',url:'/api/v1/web-entry/logout',headers:{cookie,'x-family-ai-web-request':'1'}}),
   close:async()=>{await app.close();db.close();await rm(root,{recursive:true,force:true});}
  };
 }catch(error){await app?.close();db.close();await rm(root,{recursive:true,force:true});throw error;}
}

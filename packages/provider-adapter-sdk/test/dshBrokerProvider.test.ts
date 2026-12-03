import {it,expect} from 'vitest';
import {BrokerProviderAdapter} from '../src/brokerProvider.js';
const request={protocolVersion:1 as const,invocationRef:'invocation:test',correlationRef:'correlation:test',actorContextRef:'actor-context:test',agentRef:'agent:dsh-test',product:'canvas' as const,localSessionRef:'local-session:test',prompt:'hello',timeoutMs:1000,resultPersistence:'durable-v1' as const};
const adapter=()=>new BrokerProviderAdapter({socketPath:'/tmp/dsh-intentionally-missing.sock',targetAgentRef:request.agentRef,providerProfileRef:'provider-profile:dsh-test',runtime:'dsh-local'});
it('DSH is explicit opt-in and non-durable requests never dispatch',async()=>{
 expect(()=>new BrokerProviderAdapter({socketPath:'/tmp/missing',targetAgentRef:request.agentRef,providerProfileRef:'provider-profile:dsh-test'})).toThrow('BROKER_AGENT_NOT_CONFIGURED');
 await expect(adapter().invokeFederated(request)).rejects.toMatchObject({code:'BROKER_FEDERATION_REQUEST_INVALID'});
});
it('DSH transport failure is unknown, never a terminal failure',async()=>{
 await expect(adapter().invokeFederated(request,undefined,{requestSha256:'a'.repeat(64)})).rejects.toMatchObject({code:'BROKER_FEDERATION_EXECUTION_UNKNOWN'});
});
it('DSH cancel and checkpoint reject locally rather than signalling cancellation',async()=>{
 await expect(adapter().cancelFederated(request)).rejects.toMatchObject({code:'BROKER_FEDERATION_UNSUPPORTED'});
 await expect(adapter().controlSession('describe',request)).rejects.toMatchObject({code:'CHECKPOINT_UNSUPPORTED'});
});

import {describe,expect,it} from 'vitest';
import {createPersonalChatRequestSchema,personalChatListQuerySchema,personalChatOpenQuerySchema,personalChatResponseSchema,personalChatListResponseSchema} from '../src/personalChats.js';
const chat={chatRef:'chat:11111111-1111-4111-8111-111111111111',threadRef:'thread:22222222-2222-4222-8222-222222222222',agentRef:'agent:personal-assistant',scope:'personal',title:'新聊天',createdAt:'2026-10-03T00:00:00Z',lastActiveAt:'2026-10-03T00:00:00Z',lastSequence:0};
const create={protocolVersion:1,agentRef:chat.agentRef,scope:'personal',commandKey:'33333333-3333-4333-8333-333333333333'};
describe('additive independent personal Chat contract proposal',()=>{
 it('requires scoped agent and retry key, normalizes title, rejects caller identity',()=>{
  expect(createPersonalChatRequestSchema.parse(create)).toEqual({...create,title:'新聊天'});
  expect(createPersonalChatRequestSchema.parse({...create,title:'  工作外讨论  '})).toMatchObject({title:'工作外讨论'});
  for(const extra of [{personRef:'person:other'},{accountId:'other'},{deviceRef:'device:other'},{familyRef:'family:other'}])expect(createPersonalChatRequestSchema.safeParse({...create,...extra}).success).toBe(false);
  expect(createPersonalChatRequestSchema.safeParse({...create,scope:'family_admin'}).success).toBe(false);
  expect(createPersonalChatRequestSchema.safeParse({...create,commandKey:'bad'}).success).toBe(false);
 });
 it('bounds private pagination and allows owned-chat agent resolution when opening',()=>{
  expect(personalChatListQuerySchema.parse({agentRef:chat.agentRef})).toEqual({agentRef:chat.agentRef,scope:'personal',limit:30});
  expect(personalChatListQuerySchema.safeParse({agentRef:chat.agentRef,limit:'101'}).success).toBe(false);
  expect(personalChatListQuerySchema.safeParse({agentRef:chat.agentRef,beforeChatRef:'work:other'}).success).toBe(false);
  expect(personalChatOpenQuerySchema.parse({})).toEqual({scope:'personal'});
  expect(personalChatOpenQuerySchema.safeParse({personRef:'person:other'}).success).toBe(false);
  expect(personalChatOpenQuerySchema.safeParse({agentRef:chat.agentRef,scope:'family_admin'}).success).toBe(false);
 });
 it('returns native metadata without Project or provider secrets',()=>{
  expect(personalChatResponseSchema.parse({protocolVersion:1,chat})).toEqual({protocolVersion:1,chat});
  expect(personalChatResponseSchema.safeParse({protocolVersion:1,chat:{...chat,providerExternalSessionRef:'secret'}}).success).toBe(false);
  expect(personalChatResponseSchema.safeParse({protocolVersion:1,chat:{...chat,workflowId:'project'}}).success).toBe(false);
 });
 it('rejects mixed-agent, duplicate thread and unrelated pagination references',()=>{
  const list={protocolVersion:1,agentRef:chat.agentRef,scope:'personal',chats:[chat],nextBeforeChatRef:null};
  expect(personalChatListResponseSchema.safeParse(list).success).toBe(true);
  expect(personalChatListResponseSchema.safeParse({...list,chats:[{...chat,agentRef:'agent:other'}]}).success).toBe(false);
  expect(personalChatListResponseSchema.safeParse({...list,chats:[chat,{...chat,chatRef:'chat:other'}]}).success).toBe(false);
  expect(personalChatListResponseSchema.safeParse({...list,nextBeforeChatRef:'chat:foreign'}).success).toBe(false);
 });
});

import {createWorkFromPersonalChatRequestSchema} from '../src/personalChats.js';
import {knownSyncEventSchema} from '../src/sync.js';
it('native conversion has scoped distinct source refs and no Home fields',()=>{
 const request={protocolVersion:1,agentRef:chat.agentRef,title:'Work',goal:'Continue',sourceMessageRefs:['message:first'],decisions:[],openQuestions:[]};
 expect(createWorkFromPersonalChatRequestSchema.safeParse(request).success).toBe(true);
 expect(createWorkFromPersonalChatRequestSchema.safeParse({...request,sourceMessageRefs:['message:first','message:first']}).success).toBe(false);
 expect(createWorkFromPersonalChatRequestSchema.safeParse({...request,homeChatStreamRef:'home-chat:fake'}).success).toBe(false);
});
it('native conversion sync rejects Home metadata and mismatched conversion identity',()=>{
 const event={personRef:'person:owner',eventRef:'event:personal',eventSequence:1,eventType:'chat.personal.work.created',aggregateType:'chat_work_conversion',aggregateRef:'chat-work-conversion:first',threadRef:'thread:work',payload:{conversionRef:'chat-work-conversion:first',chatRef:chat.chatRef,workConversationRef:'work:first',sourceMessageRefs:['message:first']},occurredAt:'2026-10-03T00:00:00Z',createdAt:'2026-10-03T00:00:00Z'};
 expect(knownSyncEventSchema.safeParse(event).success).toBe(true);
 expect(knownSyncEventSchema.safeParse({...event,aggregateRef:'chat-work-conversion:other'}).success).toBe(false);
 expect(knownSyncEventSchema.safeParse({...event,payload:{...event.payload,homeChatStreamRef:'home-chat:fake'}}).success).toBe(false);
});

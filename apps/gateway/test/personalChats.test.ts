import { randomUUID,createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach,beforeEach,expect,it } from 'vitest';
import { buildGatewayApp } from '../src/app.js';
import { openGatewayDatabase } from '../src/database.js';
let app:Awaited<ReturnType<typeof buildGatewayApp>>, directory:string, headers:Record<string,string>,agentRef:string,adminHeaders:Record<string,string>,ownerRef:string;
beforeEach(async()=>{directory=mkdtempSync(join(tmpdir(),'personal-chats-'));app=await buildGatewayApp({databaseOpenRequest:{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'},databasePath:join(directory,'gateway.sqlite'),deviceToken:'personal-chat-test-token',mode:'test',configuredAgentRuntimes:[{agentRef:'agent:another',displayName:'Another fake',providerProfileRef:'provider-profile:another',providerKind:'fake'}]});const onboarding=await app.inject({method:'POST',url:'/api/v1/onboarding/family',headers:{authorization:'Bearer personal-chat-test-token','x-device-ref':'device:test'},payload:{familyName:'Test',ownerName:'Owner',deviceName:'Device'}});expect(onboarding.statusCode).toBe(201);const body=onboarding.json();ownerRef=body.owner.personRef;adminHeaders={authorization:`Bearer ${body.entries.admin.token}`,'x-entry-session-ref':body.entries.admin.entrySessionRef};const entry=body.entries.personal;headers={authorization:`Bearer ${entry.token}`,'x-entry-session-ref':entry.entrySessionRef};agentRef=entry.agentRef;});
afterEach(async()=>{await app.close();rmSync(directory,{recursive:true,force:true});});
async function create(commandKey=randomUUID(),title='新聊天'){return app.inject({method:'POST',url:'/api/v1/personal-chats',headers,payload:{protocolVersion:1,agentRef,scope:'personal',commandKey,title}});}
it('independent threads, semantic retry and unchanged Home',async()=>{const home=await app.inject({url:'/api/v1/chat?timezone=Etc%2FUTC',headers});const key=randomUUID();const first=await create(key);expect(first.statusCode).toBe(201);const second=await create();expect(second.statusCode).toBe(201);expect(second.json().chat.threadRef).not.toBe(first.json().chat.threadRef);expect((await create(key)).json().chat).toEqual(first.json().chat);expect((await create(key,'Changed')).statusCode).toBe(409);expect((await app.inject({url:'/api/v1/chat',headers})).json().chat.threadRef).toBe(home.json().chat.threadRef);});
it('stable private pages and owned cursor',async()=>{const a=(await create()).json().chat;const b=(await create()).json().chat;const page=await app.inject({url:`/api/v1/personal-chats?agentRef=${agentRef}&limit=1`,headers});expect(page.statusCode).toBe(200);const next=await app.inject({url:`/api/v1/personal-chats?agentRef=${agentRef}&limit=1&beforeChatRef=${page.json().nextBeforeChatRef}`,headers});expect(new Set([page.json().chats[0].chatRef,next.json().chats[0].chatRef])).toEqual(new Set([a.chatRef,b.chatRef]));expect((await app.inject({url:`/api/v1/personal-chats/${a.chatRef}?agentRef=${agentRef}`,headers})).statusCode).toBe(200);expect((await app.inject({url:`/api/v1/personal-chats?agentRef=${agentRef}&beforeChatRef=chat:foreign`,headers})).statusCode).toBe(404);});
it('native thread send/read and injected identity rejection',async()=>{expect((await app.inject({method:'POST',url:'/api/v1/personal-chats',headers,payload:{protocolVersion:1,agentRef,scope:'personal',commandKey:randomUUID(),personRef:'person:other'}})).statusCode).toBe(400);const chat=(await create()).json().chat;const sent=await app.inject({method:'POST',url:`/api/v1/threads/${chat.threadRef}/messages`,headers,payload:{protocolVersion:1,clientMessageId:randomUUID(),content:{type:'text',text:'Independent'},attachmentRefs:[],occurredAt:new Date().toISOString()}});expect(sent.statusCode).toBe(201);const messages=await app.inject({url:`/api/v1/threads/${chat.threadRef}/messages`,headers});expect(messages.statusCode).toBe(200);expect(messages.json().messages.some((m:{content:{text:string}})=>m.content.text==='Independent')).toBe(true);});

it('cross-device retries share one receipt and revoked device cannot replay',async()=>{
 const key=randomUUID(); const first=await create(key);expect(first.statusCode).toBe(201);
 const pairing=await app.inject({method:'POST',url:`/api/v1/admin/members/${encodeURIComponent(ownerRef)}/pairing-codes`,headers:{...adminHeaders,host:'gateway.example.test','x-forwarded-proto':'https'}});expect(pairing.statusCode,pairing.body).toBe(201);
 const material=pairing.json().pairing;
 const claim=await app.inject({method:'POST',url:'/api/v1/web-entry/pairing/claim',headers:{'x-family-ai-web-request':'1'},payload:{protocolVersion:2,pairingRef:material.pairingRef,code:material.code,installationId:randomUUID(),deviceCredential:'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',device:{displayName:'Second',browser:'Chromium',operatingSystem:'Linux',appVersion:'1'}}});expect(claim.statusCode).toBe(204);
 const cookies=claim.headers['set-cookie']; const cookie=(Array.isArray(cookies)?cookies:[cookies!]).map(value=>value.split(';')[0]).join('; ');
 const secondHeaders={cookie,'x-family-ai-web-request':'1'};
 const replay=await app.inject({method:'POST',url:'/api/v1/personal-chats',headers:secondHeaders,payload:{protocolVersion:1,agentRef,scope:'personal',commandKey:key,title:'新聊天'}});expect(replay.statusCode,replay.body).toBe(201);expect(replay.json().chat).toEqual(first.json().chat);
 const db=openGatewayDatabase(join(directory,'gateway.sqlite'),{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'});try{expect(db.prepare('SELECT count(*) AS n FROM personal_chat_conversations').get()).toMatchObject({n:1});db.prepare("UPDATE managed_devices SET status='revoked' WHERE device_ref != (SELECT device_ref FROM entry_bindings WHERE entry_binding_ref=(SELECT entry_binding_ref FROM entry_sessions WHERE entry_session_ref=?))").run(headers['x-entry-session-ref']);}finally{db.close();}
 const revoked=await app.inject({method:'POST',url:'/api/v1/personal-chats',headers:secondHeaders,payload:{protocolVersion:1,agentRef,scope:'personal',commandKey:key,title:'新聊天'}});expect(revoked.statusCode).toBe(403);
});
it('conversion accepts only messages from the selected private native thread',async()=>{
 const first=(await create()).json().chat,other=(await create()).json().chat;
 async function send(threadRef:string){const sent=await app.inject({method:'POST',url:`/api/v1/threads/${threadRef}/messages`,headers,payload:{protocolVersion:1,clientMessageId:randomUUID(),content:{type:'text',text:'Source'},attachmentRefs:[],occurredAt:new Date().toISOString()}});expect(sent.statusCode).toBe(201);return sent.json().message.messageRef;}
 const own=await send(first.threadRef),foreign=await send(other.threadRef);
 const command={protocolVersion:1,agentRef,title:'Explicit Work',goal:'Continue selected Chat',decisions:[],openQuestions:[],sourceMessageRefs:[foreign]};
 const url=`/api/v1/personal-chats/${first.chatRef}/work-conversions`;
 expect((await app.inject({method:'POST',url,headers,payload:command})).statusCode).toBe(400);
 const converted=await app.inject({method:'POST',url,headers,payload:{...command,sourceMessageRefs:[own]}});expect(converted.statusCode,converted.body).toBe(201);expect(converted.json().conversion).toMatchObject({chatRef:first.chatRef,sourceMessageRefs:[own]});expect(converted.json().conversation.threadRef).not.toBe(first.threadRef);
});
it('concurrent create attempts and restart preserve one command identity',async()=>{
 const key=randomUUID();const responses=await Promise.all(Array.from({length:5},()=>create(key)));expect(responses.every(r=>r.statusCode===201)).toBe(true);expect(new Set(responses.map(r=>r.json().chat.chatRef)).size).toBe(1);const expected=responses[0]!.json().chat;await app.close();app=await buildGatewayApp({databaseOpenRequest:{intent:'test-create-or-existing',simulate:'migrate-create-or-existing'},databasePath:join(directory,'gateway.sqlite'),deviceToken:'personal-chat-test-token',mode:'test',configuredAgentRuntimes:[{agentRef:'agent:another',displayName:'Another fake',providerProfileRef:'provider-profile:another',providerKind:'fake'}]});expect((await create(key)).json().chat).toEqual(expected);
});
it('unmount denies native read/send/convert and creation receipt replay',async()=>{
 const key=randomUUID(),chat=(await create(key)).json().chat;
 const unmount=await app.inject({method:'DELETE',url:`/api/v1/admin/members/${encodeURIComponent(ownerRef)}/agent-mounts/${encodeURIComponent(agentRef)}`,headers:adminHeaders});expect(unmount.statusCode,unmount.body).toBe(200);
 const requests=[{url:`/api/v1/personal-chats/${chat.chatRef}?agentRef=${agentRef}`},{url:`/api/v1/personal-chats?agentRef=${agentRef}`},{url:`/api/v1/threads/${chat.threadRef}/messages`},{method:'POST' as const,url:`/api/v1/threads/${chat.threadRef}/messages`,payload:{protocolVersion:1,clientMessageId:randomUUID(),content:{type:'text',text:'Denied'},attachmentRefs:[],occurredAt:new Date().toISOString()}},{method:'POST' as const,url:`/api/v1/personal-chats/${chat.chatRef}/work-conversions`,payload:{protocolVersion:1,agentRef,title:'Denied',goal:'Denied',sourceMessageRefs:['message:unknown'],decisions:[],openQuestions:[]}}];
 for(const request of requests){const result=await app.inject({...request,headers});expect([401,403,404,409]).toContain(result.statusCode);expect(result.body).not.toContain(chat.title);}
 expect([401,403,404,409]).toContain((await create(key)).statusCode);
});
it('same command under another person cannot leak receipt, list, count or cursor',async()=>{
 const key=randomUUID(),original=(await create(key)).json().chat;
 const member=await app.inject({method:'POST',url:'/api/v1/admin/members',headers:adminHeaders,payload:{displayName:'Another',familyRole:'adult'}});expect(member.statusCode).toBe(201);const personRef=member.json().member.personRef;
 const pairing=await app.inject({method:'POST',url:`/api/v1/admin/members/${encodeURIComponent(personRef)}/pairing-codes`,headers:{...adminHeaders,host:'gateway.example.test','x-forwarded-proto':'https'}});expect(pairing.statusCode,pairing.body).toBe(201);
 const material=pairing.json().pairing;
 const claim=await app.inject({method:'POST',url:'/api/v1/web-entry/pairing/claim',headers:{'x-family-ai-web-request':'1'},payload:{protocolVersion:2,pairingRef:material.pairingRef,code:material.code,installationId:randomUUID(),deviceCredential:'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA',device:{displayName:'Other',browser:'Chromium',operatingSystem:'Linux',appVersion:'1'}}});expect(claim.statusCode,claim.body).toBe(204);
 const cookies=claim.headers['set-cookie'];const cookie=(Array.isArray(cookies)?cookies:[cookies!]).map(value=>value.split(';')[0]).join('; ');const otherHeaders={cookie,'x-family-ai-web-request':'1'};
 const list=await app.inject({url:`/api/v1/personal-chats?agentRef=${agentRef}`,headers:otherHeaders});expect(list.statusCode,list.body).toBe(200);expect(list.json().chats).toEqual([]);expect(list.json().nextBeforeChatRef).toBeNull();
 const replay=await app.inject({method:'POST',url:'/api/v1/personal-chats',headers:otherHeaders,payload:{protocolVersion:1,agentRef,scope:'personal',commandKey:key,title:'新聊天'}});expect(replay.statusCode,replay.body).toBe(201);expect(replay.json().chat.chatRef).not.toBe(original.chatRef);
 const all=await app.inject({url:'/api/v1/personal-chats?scope=personal',headers:otherHeaders});expect(all.statusCode).toBe(200);expect(all.json().chats.every((c:{chatRef:string})=>c.chatRef!==original.chatRef)).toBe(true);
 for(const url of [`/api/v1/personal-chats/${original.chatRef}?scope=personal`,`/api/v1/personal-chats?scope=personal&beforeChatRef=${original.chatRef}`,`/api/v1/personal-chats/${original.chatRef}?agentRef=${agentRef}`,`/api/v1/personal-chats?agentRef=${agentRef}&beforeChatRef=${original.chatRef}`,`/api/v1/threads/${original.threadRef}/messages`]){const denied=await app.inject({url,headers:otherHeaders});expect(denied.statusCode,denied.body).toBe(404);expect(denied.body).not.toContain(original.title);}
});

it('same key across mounted agents creates distinct authorized receipts and refuses cross-agent open',async()=>{
 const key=randomUUID(),original=(await create(key)).json().chat;
 const mount=await app.inject({method:'POST',url:`/api/v1/admin/members/${encodeURIComponent(ownerRef)}/agent-mounts`,headers:adminHeaders,payload:{agentRef:'agent:another'}});expect(mount.statusCode,mount.body).toBe(201);
 const other=await app.inject({method:'POST',url:'/api/v1/personal-chats',headers,payload:{protocolVersion:1,agentRef:'agent:another',scope:'personal',commandKey:key,title:'新聊天'}});expect(other.statusCode,other.body).toBe(201);expect(other.json().chat.chatRef).not.toBe(original.chatRef);
 for(const url of [`/api/v1/personal-chats/${original.chatRef}?agentRef=agent:another`,`/api/v1/personal-chats?agentRef=agent:another&beforeChatRef=${original.chatRef}`])expect((await app.inject({url,headers})).statusCode).toBe(404);
 const ownList=await app.inject({url:'/api/v1/personal-chats?agentRef=agent:another',headers});expect(ownList.json().chats.map((c:{chatRef:string})=>c.chatRef)).toEqual([other.json().chat.chatRef]);
});

it('native selected-message conversion command replays one Work and denies changed payload or unmounted cached replay',async()=>{
 const chat=(await create()).json().chat;
 const sent=await app.inject({method:'POST',url:`/api/v1/threads/${chat.threadRef}/messages`,headers,payload:{protocolVersion:1,clientMessageId:randomUUID(),content:{type:'text',text:'Synthetic attachment source'},attachmentRefs:[],occurredAt:new Date().toISOString()}});expect(sent.statusCode).toBe(201);
 const messages=(await app.inject({url:`/api/v1/threads/${chat.threadRef}/messages`,headers})).json().messages;
 const command={protocolVersion:1,agentRef,title:'Synthetic private project',goal:'Selected source only',sourceMessageRefs:[messages[0].messageRef],decisions:[],openQuestions:[],commandKey:randomUUID()};
 const convert=(payload=command)=>app.inject({method:'POST',url:`/api/v1/personal-chats/${chat.chatRef}/work-conversions`,headers,payload});
 const [one,two]=await Promise.all([convert(),convert()]);expect(one.statusCode,one.body).toBe(201);expect(two.json()).toEqual(one.json());
 expect((await convert({...command,title:'Changed'})).statusCode).toBe(409);
 await app.close();app=await buildGatewayApp({databaseOpenRequest:{intent:'test-create-or-existing',simulate:'gateway-existing'},databasePath:join(directory,'gateway.sqlite'),deviceToken:'personal-chat-test-token',mode:'test',configuredAgentRuntimes:[{agentRef:'agent:another',displayName:'Another fake',providerProfileRef:'provider-profile:another',providerKind:'fake'}]});expect((await convert()).json()).toEqual(one.json());
 const database=new Database(join(directory,'gateway.sqlite'));
 try{expect(database.prepare('SELECT count(*) AS n FROM personal_chat_work_conversions').get()).toEqual({n:1});}finally{database.close();}
 const unmount=await app.inject({method:'DELETE',url:`/api/v1/admin/members/${encodeURIComponent(ownerRef)}/agent-mounts/${encodeURIComponent(agentRef)}`,headers:adminHeaders});expect(unmount.statusCode,unmount.body).toBe(200);
 expect((await convert()).statusCode).toBeGreaterThanOrEqual(400);
});
it('all-agent history preserves fixed binding, global cursor and revoked-mount isolation',async()=>{
 const first=(await create(randomUUID(),'Original agent chat')).json().chat;
 const mounted=await app.inject({method:'POST',url:`/api/v1/admin/members/${ownerRef}/agent-mounts`,headers:adminHeaders,payload:{agentRef:'agent:another'}});
 expect(mounted.statusCode,mounted.body).toBe(201);
 const second=await app.inject({method:'POST',url:'/api/v1/personal-chats',headers,payload:{protocolVersion:1,agentRef:'agent:another',scope:'personal',commandKey:randomUUID(),title:'Second agent chat'}});
 expect(second.statusCode,second.body).toBe(201);
 const page=await app.inject({url:'/api/v1/personal-chats?scope=personal&limit=1',headers});expect(page.statusCode,page.body).toBe(200);
 const next=await app.inject({url:`/api/v1/personal-chats?scope=personal&limit=1&beforeChatRef=${page.json().nextBeforeChatRef}`,headers});
 expect(new Set([page.json().chats[0].chatRef,next.json().chats[0].chatRef])).toEqual(new Set([first.chatRef,second.json().chat.chatRef]));
 const explicit=await app.inject({url:`/api/v1/personal-chats/${first.chatRef}?agentRef=${agentRef}&scope=personal`,headers});expect(explicit.json().chat).not.toHaveProperty('agentDisplayName');expect((await app.inject({url:`/api/v1/personal-chats?agentRef=${agentRef}`,headers})).json().chats[0]).not.toHaveProperty('agentDisplayName');
 const opened=await app.inject({url:`/api/v1/personal-chats/${first.chatRef}?scope=personal`,headers});expect(opened.statusCode).toBe(200);expect(opened.json().chat.agentRef).toBe(agentRef);expect(opened.json().chat.agentDisplayName).toBeTruthy();
 expect((await app.inject({url:`/api/v1/personal-chats/${first.chatRef}?agentRef=agent:another`,headers})).statusCode).toBe(404);
 await app.inject({method:'DELETE',url:`/api/v1/admin/members/${ownerRef}/agent-mounts/${agentRef}`,headers:adminHeaders});
 const hidden=await app.inject({url:'/api/v1/personal-chats?scope=personal',headers});expect(hidden.statusCode,hidden.body).toBe(200);expect(hidden.json().chats.map((c:{chatRef:string})=>c.chatRef)).toEqual([second.json().chat.chatRef]);
 expect((await app.inject({url:`/api/v1/personal-chats/${first.chatRef}?scope=personal`,headers})).statusCode).toBe(403);
 expect((await app.inject({url:`/api/v1/personal-chats?scope=personal&beforeChatRef=${first.chatRef}`,headers})).statusCode).toBe(403);
});

it('names default private chats from the first own text without changing persisted titles or message history',async()=>{
 const chat=(await create()).json().chat;
 const open=()=>app.inject({url:`/api/v1/personal-chats/${chat.chatRef}?scope=personal`,headers});
 expect((await open()).json().chat.title).toBe('新聊天');
 const text='  周末旅行 🚀\n  整理项目与知识  ';
 const sent=await app.inject({method:'POST',url:`/api/v1/threads/${chat.threadRef}/messages`,headers,payload:{protocolVersion:1,clientMessageId:randomUUID(),content:{type:'text',text},attachmentRefs:[],occurredAt:new Date().toISOString()}});
 expect(sent.statusCode,sent.body).toBe(201);
 expect((await open()).json().chat.title).toBe('周末旅行 🚀 整理项目与知识');
 const next=await app.inject({method:'POST',url:`/api/v1/threads/${chat.threadRef}/messages`,headers,payload:{protocolVersion:1,clientMessageId:randomUUID(),content:{type:'text',text:'后续问题不会改名'},attachmentRefs:[],occurredAt:new Date().toISOString()}});expect(next.statusCode,next.body).toBe(201);
 const list=await app.inject({url:'/api/v1/personal-chats?scope=personal',headers});
 expect(list.json().chats.find((c:{chatRef:string})=>c.chatRef===chat.chatRef).title).toBe('周末旅行 🚀 整理项目与知识');
 const db=new Database(join(directory,'gateway.sqlite'));try{
  expect(db.prepare('SELECT title FROM personal_chat_conversations WHERE chat_ref=?').get(chat.chatRef)).toEqual({title:'新聊天'});
  expect(db.prepare("SELECT content_text FROM thread_messages WHERE thread_ref=? AND actor_type='person' ORDER BY thread_sequence LIMIT 1").get(chat.threadRef)).toEqual({content_text:text});
 }finally{db.close();}
 await app.close();app=await buildGatewayApp({databaseOpenRequest:{intent:'test-create-or-existing',simulate:'gateway-existing'},databasePath:join(directory,'gateway.sqlite'),deviceToken:'personal-chat-test-token',mode:'test',configuredAgentRuntimes:[{agentRef:'agent:another',displayName:'Another fake',providerProfileRef:'provider-profile:another',providerKind:'fake'}]});
 expect((await open()).json().chat.title).toBe('周末旅行 🚀 整理项目与知识');
});

it('keeps custom and empty chat titles and bounds emoji display topics under the existing contract',async()=>{
 const custom=(await create(randomUUID(),'我的项目讨论')).json().chat;
 const generated=(await create()).json().chat;
 const empty=(await create()).json().chat;
 for(const chat of [custom,generated]){
  const sent=await app.inject({method:'POST',url:`/api/v1/threads/${chat.threadRef}/messages`,headers,payload:{protocolVersion:1,clientMessageId:randomUUID(),content:{type:'text',text:'🚀'.repeat(80)},attachmentRefs:[],occurredAt:new Date().toISOString()}});expect(sent.statusCode,sent.body).toBe(201);
 }
 const list=(await app.inject({url:'/api/v1/personal-chats?scope=personal',headers})).json().chats;
 expect(list.find((c:{chatRef:string})=>c.chatRef===custom.chatRef).title).toBe('我的项目讨论');
 expect(list.find((c:{chatRef:string})=>c.chatRef===empty.chatRef).title).toBe('新聊天');
 expect(list.find((c:{chatRef:string})=>c.chatRef===generated.chatRef).title).toBe('🚀'.repeat(48)+'…');
 await app.inject({method:'DELETE',url:`/api/v1/admin/members/${ownerRef}/agent-mounts/${agentRef}`,headers:adminHeaders});
 expect((await app.inject({url:`/api/v1/personal-chats/${generated.chatRef}?scope=personal`,headers})).statusCode).toBe(403);
 expect((await app.inject({url:'/api/v1/personal-chats?scope=personal',headers})).json().chats).toEqual([]);
});


it('ignores whitespace-only attachment messages before the first meaningful private topic',async()=>{
 const chat=(await create()).json().chat,bytes=Buffer.from('synthetic attachment');
 const begun=await app.inject({method:'POST',url:'/api/v1/attachments/uploads',headers,payload:{protocolVersion:1,fileName:'note.txt',mediaType:'text/plain',sizeBytes:bytes.length}});expect(begun.statusCode,begun.body).toBe(201);
 const attachmentRef=begun.json().attachmentRef,sha256=createHash('sha256').update(bytes).digest('hex');
 const chunk=await app.inject({method:'PUT',url:`/api/v1/attachments/uploads/${attachmentRef}/chunks/0`,headers:{...headers,'content-type':'application/octet-stream','content-length':String(bytes.length),'x-family-ai-chunk-sha256':sha256},payload:bytes});expect(chunk.statusCode,chunk.body).toBe(200);
 const completed=await app.inject({method:'POST',url:`/api/v1/attachments/uploads/${attachmentRef}/complete`,headers,payload:{protocolVersion:1,sha256,chunkCount:1}});expect(completed.statusCode,completed.body).toBe(200);
 for(const [text,attachmentRefs] of [['\u00a0\n\t ',[attachmentRef]],['真正的聊天主题',[]]] as const){
  const sent=await app.inject({method:'POST',url:`/api/v1/threads/${chat.threadRef}/messages`,headers,payload:{protocolVersion:1,clientMessageId:randomUUID(),content:{type:'text',text},attachmentRefs,occurredAt:new Date().toISOString()}});expect(sent.statusCode,sent.body).toBe(201);
 }
 const opened=await app.inject({url:`/api/v1/personal-chats/${chat.chatRef}?scope=personal`,headers});expect(opened.statusCode).toBe(200);expect(opened.json().chat.title).toBe('真正的聊天主题');
});

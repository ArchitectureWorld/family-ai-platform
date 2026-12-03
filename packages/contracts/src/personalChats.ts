import {z} from 'zod';
import {interactionThreadRefSchema, workConversationSchema, workConversationRefSchema} from './chatWork.js';
/** Additive proposal. Existing CHAT_WORK_PROTOCOL_VERSION and Home Chat schemas stay unchanged. */
export const PERSONAL_CHATS_PROTOCOL_VERSION=1 as const;
const version=z.literal(PERSONAL_CHATS_PROTOCOL_VERSION);
const messageRefSchema=z.string().regex(/^message:[a-z0-9][a-z0-9._:-]{1,126}$/);
const agentRef=z.string().regex(/^agent:[a-z0-9][a-z0-9._:-]{1,126}$/);
export const personalChatRefSchema=z.string().regex(/^chat:[a-z0-9][a-z0-9._:-]{1,126}$/);
const scope=z.literal('personal');
const title=z.string().trim().min(1).max(120);
export const createPersonalChatRequestSchema=z.object({protocolVersion:version,agentRef,scope,commandKey:z.uuid(),title:title.default('新聊天')}).strict();
export const personalChatListQuerySchema=z.object({agentRef:agentRef.optional(),scope:scope.default('personal'),limit:z.coerce.number().int().min(1).max(100).default(30),beforeChatRef:personalChatRefSchema.optional()}).strict();
export const personalChatOpenParamsSchema=z.object({chatRef:personalChatRefSchema}).strict();
export const personalChatOpenQuerySchema=z.object({agentRef:agentRef.optional(),scope:scope.default('personal')}).strict();
export const personalChatSchema=z.object({chatRef:personalChatRefSchema,threadRef:interactionThreadRefSchema,agentRef,agentDisplayName:z.string().trim().min(1).max(320).optional(),scope,title,createdAt:z.string().datetime({offset:true}),lastActiveAt:z.string().datetime({offset:true}),lastSequence:z.number().int().nonnegative()}).strict();
export const personalChatResponseSchema=z.object({protocolVersion:version,chat:personalChatSchema}).strict();
export const personalChatListResponseSchema=z.object({protocolVersion:version,agentRef:agentRef.optional(),scope,chats:z.array(personalChatSchema).max(100),nextBeforeChatRef:personalChatRefSchema.nullable()}).strict().superRefine((value,context)=>{
 const chats=new Set<string>(),threads=new Set<string>();
 for(const chat of value.chats){if((value.agentRef!==undefined&&chat.agentRef!==value.agentRef)||chat.scope!==value.scope||chats.has(chat.chatRef)||threads.has(chat.threadRef)){context.addIssue({code:'custom',message:'Inconsistent private Chat list'});break;}chats.add(chat.chatRef);threads.add(chat.threadRef);}
 if(value.nextBeforeChatRef!==null&&value.nextBeforeChatRef!==value.chats.at(-1)?.chatRef)context.addIssue({code:'custom',message:'Cursor must be the final returned authorized Chat'});
});
export type PersonalChat=z.infer<typeof personalChatSchema>;
export type CreatePersonalChatRequest=z.infer<typeof createPersonalChatRequestSchema>;

export const createWorkFromPersonalChatRequestSchema=z.object({protocolVersion:version,commandKey:z.string().min(1).max(200).optional(),agentRef,title:z.string().trim().min(1).max(120),goal:z.string().trim().min(1).max(4000),sourceMessageRefs:z.array(messageRefSchema).min(1).max(100),decisions:z.array(z.string().trim().min(1).max(1000)).max(50),openQuestions:z.array(z.string().trim().min(1).max(1000)).max(50)}).strict().superRefine((value,ctx)=>{if(new Set(value.sourceMessageRefs).size!==value.sourceMessageRefs.length)ctx.addIssue({code:'custom',message:'Source message refs must be unique'});});
export const createWorkFromPersonalChatResponseSchema=z.object({protocolVersion:version,conversation:workConversationSchema,conversion:z.object({conversionRef:z.string().regex(/^chat-work-conversion:[a-z0-9][a-z0-9._:-]{1,126}$/),chatRef:personalChatRefSchema,sourceMessageRefs:z.array(messageRefSchema).min(1).max(100),workConversationRef:workConversationRefSchema,createdAt:z.string().datetime({offset:true})}).strict()}).strict().superRefine((value,ctx)=>{if(value.conversion.workConversationRef!==value.conversation.workConversationRef)ctx.addIssue({code:'custom',message:'Conversion target mismatch'});});

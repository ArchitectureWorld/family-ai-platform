import { createHash, randomUUID } from "node:crypto";
import type {
  PersonalChat,
  AttachmentPublicMetadata,
  ChatWorkConversion,
  DailyEpisode,
  HomeChatStream,
  ThreadActor,
  ThreadMessage,
  ThreadMessageContent,
  ThreadMessageOrigin,
  WorkConversation,
  WorkConversationStatus,
  WorkProgressSnapshot
} from "@family-ai/contracts";
import {
  executionLinkSchema,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_MESSAGE_ATTACHMENT_BYTES,
  resourceRefSchema
} from "@family-ai/contracts";
import type { ExecutionLink, ResourceRef } from "@family-ai/contracts";
import type { GatewayDatabase } from "./database.js";
import { AgentManagementRepository } from "./agentManagement.js";
import { requireAdminAgentAssignment } from "./adminWorkspace.js";
import { GatewayDomainError } from "./service.js";

const PERSONAL_AGENT_REF = "agent:personal-assistant";

export interface HomeChatRecord {
  chat: HomeChatStream;
  currentEpisode: DailyEpisode | null;
}

export interface ThreadAccessContext {
  personRef: string;
  familyRef: string | null;
  entryAudience: "personal" | "family_admin";
  agentRef: string;
}

export interface ThreadMessagePage {
  threadRef: string;
  messages: ThreadMessage[];
  nextBeforeSequence: number | null;
}

export interface ChatWorkConversionRecord extends ChatWorkConversion {
  decisions: string[];
  openQuestions: string[];
}

export interface CreateWorkFromChatResult {
  conversation: WorkConversation;
  conversion: ChatWorkConversion;
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function integrationPayloadHash(value: object): string {
  const canonical = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonical);
    if (input && typeof input === "object") {
      return Object.fromEntries(
        Object.entries(input)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, item]) => [key, canonical(item)])
      );
    }
    return input;
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)), "utf8")
    .digest("hex");
}

function mapExecutionLink(row: Record<string, unknown>): ExecutionLink {
  const status = String(row.status);
  return executionLinkSchema.parse({
    linkRef: String(row.link_ref),
    workConversationRef: String(row.work_conversation_ref),
    externalResource: {
      schemaVersion: "resource-ref/1.0",
      system: String(row.external_system),
      kind: String(row.external_kind),
      id: String(row.external_resource_ref),
      uri: `ai://${String(row.external_system)}/${String(row.external_kind)}/${String(row.external_resource_ref)}`
    },
    rootSession: {
      schemaVersion: "resource-ref/1.0",
      system: "super-canvas",
      kind: "session",
      id: String(row.root_session_ref),
      uri: `ai://super-canvas/session/${String(row.root_session_ref)}`
    },
    status,
    deepLink: nullableString(row.deep_link),
    sourceSequence: Number(row.source_sequence),
    createdByPersonRef: String(row.created_by_person_ref),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    revokedAt: nullableString(row.revoked_at)
  });
}

function requirePerson(db: GatewayDatabase, personRef: string): void {
  const row = db.prepare(
    "SELECT 1 FROM persons WHERE person_ref = ? AND status = 'active'"
  ).get(personRef);
  if (!row) {
    throw new GatewayDomainError(
      "PERSON_NOT_FOUND",
      404,
      "permission",
      false,
      "没有找到这个家庭成员。"
    );
  }
}

function threadNotFound(): GatewayDomainError {
  return new GatewayDomainError(
    "THREAD_NOT_FOUND",
    404,
    "permission",
    false,
    "没有找到这个对话线程。"
  );
}

function workNotFound(): GatewayDomainError {
  return new GatewayDomainError(
    "WORK_NOT_FOUND",
    404,
    "permission",
    false,
    "没有找到这个 Work。"
  );
}

function chatSourceInvalid(): GatewayDomainError {
  return new GatewayDomainError(
    "CHAT_SOURCE_INVALID",
    400,
    "validation",
    false,
    "Chat 转 Work 的来源消息无效。"
  );
}

function messageInvalid(message: string): GatewayDomainError {
  return new GatewayDomainError(
    "THREAD_MESSAGE_INVALID",
    400,
    "validation",
    false,
    message
  );
}

function threadMessageConflict(): GatewayDomainError {
  return new GatewayDomainError(
    "THREAD_MESSAGE_CONFLICT",
    409,
    "conflict",
    false,
    "同一个客户端消息编号已经用于不同内容。"
  );
}

function attachmentNotFound(): GatewayDomainError {
  return new GatewayDomainError(
    "ATTACHMENT_NOT_FOUND",
    404,
    "permission",
    false,
    "没有找到这个附件。"
  );
}

function attachmentNotReady(): GatewayDomainError {
  return new GatewayDomainError(
    "ATTACHMENT_NOT_READY",
    409,
    "conflict",
    false,
    "附件尚未上传完成，或已经随其他消息发送。"
  );
}

function mapHomeChatRecord(row: Record<string, unknown>): HomeChatRecord {
  const currentEpisodeRef = nullableString(row.daily_episode_ref);
  const currentEpisode: DailyEpisode | null = currentEpisodeRef
    ? {
        dailyEpisodeRef: currentEpisodeRef,
        homeChatStreamRef: String(row.home_chat_stream_ref),
        threadRef: String(row.thread_ref),
        localDate: String(row.local_date),
        timezone: String(row.timezone),
        startedAt: String(row.started_at),
        endedAt: nullableString(row.ended_at),
        boundaryReason: row.boundary_reason as DailyEpisode["boundaryReason"],
        archiveStatus: row.archive_status as DailyEpisode["archiveStatus"],
        archiveVersion: Number(row.archive_version),
        lastMessageSequence: Number(row.last_message_sequence)
      }
    : null;

  return {
    chat: {
      threadRef: String(row.thread_ref),
      threadKind: "home_chat",
      personRef: String(row.person_ref),
      agentRef: String(row.agent_ref),
      lastSequence: Number(row.thread_last_sequence),
      createdAt: String(row.thread_created_at),
      lastActiveAt: String(row.thread_last_active_at),
      homeChatStreamRef: String(row.home_chat_stream_ref),
      status: row.home_chat_status as HomeChatStream["status"],
      currentEpisodeRef
    },
    currentEpisode
  };
}

function mapWorkConversation(row: Record<string, unknown>): WorkConversation {
  return {
    threadRef: String(row.thread_ref),
    threadKind: "work",
    personRef: String(row.person_ref),
    agentRef: String(row.agent_ref),
    lastSequence: Number(row.last_sequence),
    createdAt: String(row.created_at),
    lastActiveAt: String(row.last_active_at),
    workConversationRef: String(row.work_conversation_ref),
    title: String(row.title),
    goal: String(row.goal),
    summary: String(row.summary),
    status: row.status as WorkConversationStatus,
    archivedAt: nullableString(row.archived_at)
  };
}

function mapThreadActor(row: Record<string, unknown>): ThreadActor {
  switch (row.actor_type) {
    case "person":
      return {
        type: "person",
        personRef: String(row.actor_person_ref)
      };
    case "assistant":
      return {
        type: "assistant",
        assignmentRef: String(row.actor_assignment_ref),
        agentRef: String(row.actor_agent_ref),
        providerProfileRef: String(row.actor_provider_profile_ref)
      };
    case "agent":
      return {
        type: "agent",
        agentRef: String(row.actor_agent_ref),
        providerProfileRef: String(row.actor_provider_profile_ref)
      };
    case "system":
      return {
        type: "system",
        systemRef: String(row.actor_system_ref)
      };
    default:
      throw new Error(`Unsupported Thread actor type: ${String(row.actor_type)}`);
  }
}

function mapAttachmentMetadata(
  row: Record<string, unknown>
): AttachmentPublicMetadata {
  const attachmentRef = String(row.attachment_ref);
  return {
    attachmentRef,
    fileName: String(row.file_name),
    mediaType: String(row.detected_media_type),
    sizeBytes: Number(row.size_bytes),
    sha256: String(row.sha256),
    downloadUrl: `/api/v1/attachments/${encodeURIComponent(attachmentRef)}`
  };
}

function mapThreadMessage(
  row: Record<string, unknown>,
  attachments: AttachmentPublicMetadata[] = []
): ThreadMessage {
  const language = nullableString(row.content_language);
  const content: ThreadMessageContent = language
    ? {
        type: "text",
        text: String(row.content_text),
        language
      }
    : {
        type: "text",
        text: String(row.content_text)
      };

  return {
    messageRef: String(row.message_ref),
    threadRef: String(row.thread_ref),
    threadSequence: Number(row.thread_sequence),
    clientMessageId: String(row.client_message_id),
    actor: mapThreadActor(row),
    origin: {
      deviceRef: nullableString(row.origin_device_ref),
      connectionRef: nullableString(row.origin_connection_ref),
      entryAudience: row.entry_audience as ThreadMessageOrigin["entryAudience"]
    },
    content,
    attachments,
    occurredAt: String(row.occurred_at),
    createdAt: String(row.created_at)
  };
}

function parseStringArray(value: unknown): string[] {
  const parsed = JSON.parse(String(value)) as unknown;
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new Error("Stored Chat Work string array is invalid");
  }
  return parsed;
}

function mapWorkProgressSnapshot(row: Record<string, unknown>): WorkProgressSnapshot {
  const deadlines = JSON.parse(String(row.deadlines_json)) as WorkProgressSnapshot["deadlines"];
  return {
    workConversationRef: String(row.work_conversation_ref),
    status: row.status as WorkConversationStatus,
    phaseSummary: String(row.phase_summary),
    incompleteTasks: parseStringArray(row.incomplete_tasks_json),
    risks: parseStringArray(row.risks_json),
    pendingConfirmations: parseStringArray(row.pending_confirmations_json),
    deadlines,
    updatedAt: String(row.updated_at)
  };
}

function normalizedRequired(value: string, field: "title" | "goal"): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new GatewayDomainError(
      "REQUEST_INVALID",
      400,
      "validation",
      false,
      field === "title" ? "Work 标题不能为空。" : "Work 目标不能为空。"
    );
  }
  return normalized;
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function logicalMessageFingerprint(input: {
  actor: ThreadActor;
  content: ThreadMessageContent;
  occurredAt: string;
  attachmentRefs?: readonly string[];
}): string {
  return canonicalJson({
    actor: input.actor,
    content: input.content,
    occurredAt: input.occurredAt,
    attachmentRefs: input.attachmentRefs ?? []
  });
}

function actorColumns(actor: ThreadActor): {
  actorType: ThreadActor["type"];
  personRef: string | null;
  assignmentRef: string | null;
  agentRef: string | null;
  providerProfileRef: string | null;
  systemRef: string | null;
} {
  switch (actor.type) {
    case "person":
      return {
        actorType: actor.type,
        personRef: actor.personRef,
        assignmentRef: null,
        agentRef: null,
        providerProfileRef: null,
        systemRef: null
      };
    case "assistant":
      return {
        actorType: actor.type,
        personRef: null,
        assignmentRef: actor.assignmentRef,
        agentRef: actor.agentRef,
        providerProfileRef: actor.providerProfileRef,
        systemRef: null
      };
    case "agent":
      return {
        actorType: actor.type,
        personRef: null,
        assignmentRef: null,
        agentRef: actor.agentRef,
        providerProfileRef: actor.providerProfileRef,
        systemRef: null
      };
    case "system":
      return {
        actorType: actor.type,
        personRef: null,
        assignmentRef: null,
        agentRef: null,
        providerProfileRef: null,
        systemRef: actor.systemRef
      };
  }
}

export class ChatWorkDomainRepository {
  private readonly agentManagement: AgentManagementRepository;

  constructor(
    private readonly db: GatewayDatabase,
    private readonly now: () => Date = () => new Date(),
    agentManagement?: AgentManagementRepository
  ) {
    this.agentManagement = agentManagement ?? new AgentManagementRepository(db, now);
  }

  requireActiveAgent(personRef: string, agentRef: string): void {
    this.agentManagement.requireActiveMount(personRef, agentRef);
  }

  createPersonalChat(input: {personRef: string; agentRef: string; commandKey: string; title: string}): PersonalChat {
    // Current mount authorization precedes receipt lookup, including retries.
    this.requireActiveAgent(input.personRef, input.agentRef);
    const title = normalizedRequired(input.title, "title");
    const payloadHash = integrationPayloadHash({protocolVersion: 1, agentRef: input.agentRef, scope: "personal", title});
    return this.db.transaction(() => {
      const receipt = this.db.prepare(`SELECT payload_hash, chat_ref FROM personal_chat_create_receipts
        WHERE person_ref=? AND agent_ref=? AND entry_audience='personal' AND operation='create-personal-chat' AND command_key=?`)
        .get(input.personRef,input.agentRef,input.commandKey) as {payload_hash:string;chat_ref:string}|undefined;
      if (receipt) {
        if (receipt.payload_hash !== payloadHash) throw new GatewayDomainError("IDEMPOTENCY_CONFLICT",409,"conflict",false,"命令内容已改变。");
        return this.getPersonalChat(input.personRef,input.agentRef,receipt.chat_ref);
      }
      const chatRef=`chat:${randomUUID()}`, threadRef=`thread:${randomUUID()}`, now=this.now().toISOString();
      this.db.prepare(`INSERT INTO interaction_threads(thread_ref,person_ref,family_ref,agent_ref,entry_audience,thread_kind,last_sequence,created_at,last_active_at)
        VALUES(?,?,NULL,?,'personal','personal_chat',0,?,?)`).run(threadRef,input.personRef,input.agentRef,now,now);
      this.db.prepare(`INSERT INTO personal_chat_conversations(chat_ref,thread_ref,person_ref,agent_ref,entry_audience,thread_kind,title,created_at)
        VALUES(?,?,?,?,'personal','personal_chat',?,?)`).run(chatRef,threadRef,input.personRef,input.agentRef,title,now);
      this.db.prepare(`INSERT INTO personal_chat_create_receipts(person_ref,agent_ref,entry_audience,operation,command_key,payload_hash,chat_ref,created_at)
        VALUES(?,?,'personal','create-personal-chat',?,?,?,?)`).run(input.personRef,input.agentRef,input.commandKey,payloadHash,chatRef,now);
      return this.getPersonalChat(input.personRef,input.agentRef,chatRef);
    })();
  }

  getPersonalChat(personRef:string,agentRef:string|undefined,chatRef:string): PersonalChat {
    const includeAgentMetadata=agentRef===undefined;
    if(agentRef===undefined){
      const owned=this.db.prepare("SELECT agent_ref FROM personal_chat_conversations WHERE chat_ref=? AND person_ref=? AND entry_audience='personal' AND thread_kind='personal_chat'").get(chatRef,personRef) as {agent_ref:string}|undefined;
      if(!owned)throw threadNotFound();agentRef=owned.agent_ref;
    }
    const mount=this.agentManagement.requireActiveMount(personRef,agentRef);
    const row=this.db.prepare(`SELECT c.chat_ref,c.thread_ref,c.agent_ref,c.title,c.created_at,t.last_active_at,t.last_sequence
      FROM personal_chat_conversations c JOIN interaction_threads t ON t.thread_ref=c.thread_ref
      AND t.person_ref=c.person_ref AND t.agent_ref=c.agent_ref AND t.entry_audience=c.entry_audience AND t.thread_kind=c.thread_kind
      WHERE c.chat_ref=? AND c.person_ref=? AND c.agent_ref=? AND c.entry_audience='personal' AND c.thread_kind='personal_chat' AND t.family_ref IS NULL`)
      .get(chatRef,personRef,agentRef) as Record<string,unknown>|undefined;
    if(!row) throw threadNotFound();
    // A display topic only: leave the stored title, create receipt and transcript intact.
    // Authorization and exact native-thread ownership have already been checked above.
    let title=String(row.title);
    if(title==="新聊天"){
      const messages=this.db.prepare(`SELECT content_text FROM thread_messages
        WHERE thread_ref=? AND actor_type='person' AND actor_person_ref=?
          AND entry_audience='personal' AND content_type='text' AND content_text<>''
        ORDER BY thread_sequence ASC`).iterate(String(row.thread_ref),personRef);
      for(const value of messages){
        const topic=(value as {content_text:string}).content_text.replace(/\s+/gu," ").trim();
        if(!topic)continue;
        const points=Array.from(topic);title=points.slice(0,48).join("")+(points.length>48?"…":"");break;
      }
    }
    return {chatRef:String(row.chat_ref),threadRef:String(row.thread_ref),agentRef:String(row.agent_ref),...(includeAgentMetadata?{agentDisplayName:mount.displayName}:{}),scope:"personal",title,createdAt:String(row.created_at),lastActiveAt:String(row.last_active_at),lastSequence:Number(row.last_sequence)};
  }

  listPersonalChats(input:{personRef:string;agentRef?:string;limit:number;beforeChatRef?:string}):{chats:PersonalChat[];nextBeforeChatRef:string|null} {
    const refs=input.agentRef===undefined?this.agentManagement.listCatalog().flatMap(agent=>{
      try{return [this.agentManagement.requireActiveMount(input.personRef,agent.agentRef).agentRef];}
      catch(error){if(error instanceof GatewayDomainError&&error.category==='permission')return [];throw error;}
    }):[input.agentRef];
    if(input.agentRef!==undefined)this.requireActiveAgent(input.personRef,input.agentRef);
    const cursor=input.beforeChatRef?this.getPersonalChat(input.personRef,input.agentRef,input.beforeChatRef):null;
    const rows=this.db.prepare(`SELECT chat_ref FROM personal_chat_conversations
      WHERE person_ref=? AND agent_ref IN (${refs.map(()=>'?').join(',')||'NULL'}) AND entry_audience='personal' AND thread_kind='personal_chat'
      ${cursor?"AND (created_at < ? OR (created_at = ? AND chat_ref < ?))":""}
      ORDER BY created_at DESC,chat_ref DESC LIMIT ?`).all(input.personRef,...refs,...(cursor?[cursor.createdAt,cursor.createdAt,cursor.chatRef]:[]),input.limit+1) as {chat_ref:string}[];
    const chats=rows.slice(0,input.limit).map(row=>this.getPersonalChat(input.personRef,input.agentRef,row.chat_ref));
    return {chats,nextBeforeChatRef:rows.length>input.limit?chats.at(-1)!.chatRef:null};
  }

  private replayWorkCommand<T extends {conversation:WorkConversation}>(input:{personRef:string;agentRef:string;sourceKind:'personal'|'home';sourceRef:string;commandKey?:string | undefined},payloadHash:string): T | null {
    if(input.commandKey === undefined) return null;
    if(input.commandKey.length<1 || input.commandKey.length>200) throw new GatewayDomainError('REQUEST_INVALID',400,'validation',false,'转换命令标识不正确。');
    const receipt=this.db.prepare(`SELECT payload_hash,work_conversation_ref,result_json FROM chat_work_command_receipts WHERE person_ref=? AND agent_ref=? AND source_kind=? AND source_ref=? AND command_key=?`).get(input.personRef,input.agentRef,input.sourceKind,input.sourceRef,input.commandKey) as {payload_hash:string;work_conversation_ref:string;result_json:string}|undefined;
    if(!receipt) return null;
    if(!this.getWorkConversation(input.personRef,input.agentRef,receipt.work_conversation_ref)) throw threadNotFound();
    if(receipt.payload_hash!==payloadHash) throw new GatewayDomainError('CHAT_WORK_COMMAND_CONFLICT',409,'conflict',false,'转换命令已经用于不同内容。');
    return JSON.parse(receipt.result_json) as T;
  }

  private storeWorkCommand(input:{personRef:string;agentRef:string;sourceKind:'personal'|'home';sourceRef:string;commandKey?:string | undefined},payloadHash:string,result:{conversation:WorkConversation},now:string):void {
    if(input.commandKey === undefined) return;
    this.db.prepare(`INSERT INTO chat_work_command_receipts(person_ref,agent_ref,source_kind,source_ref,command_key,payload_hash,work_conversation_ref,result_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)`).run(input.personRef,input.agentRef,input.sourceKind,input.sourceRef,input.commandKey,payloadHash,result.conversation.workConversationRef,JSON.stringify(result),now);
  }

  createWorkFromPersonalChat(input:{personRef:string;agentRef:string;chatRef:string;title:string;goal:string;sourceMessageRefs:string[];decisions:string[];openQuestions:string[];commandKey?:string | undefined}) {
    const chat=this.getPersonalChat(input.personRef,input.agentRef,input.chatRef);
    if(!input.sourceMessageRefs.length || new Set(input.sourceMessageRefs).size!==input.sourceMessageRefs.length) throw chatSourceInvalid();
    const title=normalizedRequired(input.title,"title"),goal=normalizedRequired(input.goal,"goal");
    return this.db.transaction(()=>{
      this.requireThread({personRef:input.personRef,agentRef:input.agentRef,entryAudience:"personal",threadRef:chat.threadRef});
      const rows=this.db.prepare(`SELECT message_ref FROM thread_messages WHERE thread_ref=? AND message_ref IN (${input.sourceMessageRefs.map(()=>"?").join(",")})`).all(chat.threadRef,...input.sourceMessageRefs);
      if(rows.length!==input.sourceMessageRefs.length) throw chatSourceInvalid();
      const receiptScope={personRef:input.personRef,agentRef:input.agentRef,sourceKind:'personal' as const,sourceRef:chat.chatRef,commandKey:input.commandKey};
      const payloadHash=integrationPayloadHash({title,goal,sourceMessageRefs:input.sourceMessageRefs,decisions:input.decisions,openQuestions:input.openQuestions});
      const replay=this.replayWorkCommand<{conversation:WorkConversation;conversion:{conversionRef:string;chatRef:string;sourceMessageRefs:string[];workConversationRef:string;createdAt:string}}>(receiptScope,payloadHash);
      if(replay) return replay;
      const now=this.now().toISOString();
      const conversation=this.insertWorkConversation({personRef:input.personRef,agentRef:input.agentRef,title,goal,now});
      const conversionRef=`chat-work-conversion:${randomUUID()}`;
      this.db.prepare(`INSERT INTO personal_chat_work_conversions(conversion_ref,person_ref,agent_ref,chat_ref,work_conversation_ref,decisions_json,open_questions_json,created_at) VALUES(?,?,?,?,?,?,?,?)`)
        .run(conversionRef,input.personRef,input.agentRef,chat.chatRef,conversation.workConversationRef,JSON.stringify(input.decisions),JSON.stringify(input.openQuestions),now);
      const insert=this.db.prepare(`INSERT INTO personal_chat_work_conversion_messages(conversion_ref,message_ref,source_order) VALUES(?,?,?)`);
      input.sourceMessageRefs.forEach((ref,index)=>insert.run(conversionRef,ref,index));
      this.db.prepare(`INSERT INTO person_event_sequences(person_ref,last_sequence,updated_at) VALUES(?,1,?) ON CONFLICT(person_ref) DO UPDATE SET last_sequence=last_sequence+1,updated_at=excluded.updated_at`).run(input.personRef,now);
      const eventRef=`event:${randomUUID()}`;
      this.db.prepare(`INSERT INTO domain_events(event_ref,person_ref,event_sequence,event_type,aggregate_type,aggregate_ref,thread_ref,payload_json,occurred_at,created_at)
        VALUES(?,?,(SELECT last_sequence FROM person_event_sequences WHERE person_ref=?),'chat.personal.work.created','chat_work_conversion',?,?,?,?,?)`)
        .run(eventRef,input.personRef,input.personRef,conversionRef,conversation.threadRef,JSON.stringify({conversionRef,chatRef:chat.chatRef,workConversationRef:conversation.workConversationRef,sourceMessageRefs:input.sourceMessageRefs}),now,now);
      this.db.prepare(`INSERT INTO outbox_events(event_ref,status,attempt_count,available_at,claimed_by,claimed_until,published_at,last_error_json,updated_at) VALUES(?,'pending',0,?,NULL,NULL,NULL,NULL,?)`).run(eventRef,now,now);
      const result={conversation,conversion:{conversionRef,chatRef:chat.chatRef,sourceMessageRefs:input.sourceMessageRefs,workConversationRef:conversation.workConversationRef,createdAt:now}};
      this.storeWorkCommand(receiptScope,payloadHash,result,now);
      return result;
    })();
  }

  ensureHomeChat(input: {
    personRef: string;
    agentRef?: string;
    timezone: string;
    localDate?: string;
  }): HomeChatRecord {
    const agentRef = input.agentRef ?? PERSONAL_AGENT_REF;
    this.agentManagement.requireActiveMount(input.personRef, agentRef);
    const existing = this.getHomeChat(input.personRef, agentRef);
    if (existing) return existing;

    requirePerson(this.db, input.personRef);
    const create = this.db.transaction(() => {
      this.agentManagement.requireActiveMount(input.personRef, agentRef);
      const concurrentExisting = this.getHomeChat(input.personRef, agentRef);
      if (concurrentExisting) return concurrentExisting;

      const now = this.now().toISOString();
      const localDate = input.localDate ?? now.slice(0, 10);
      const threadRef = `thread:${randomUUID()}`;
      const homeChatStreamRef = `home-chat:${randomUUID()}`;
      const dailyEpisodeRef = `daily-episode:${randomUUID()}`;

      this.db.prepare(
        `INSERT INTO interaction_threads
         (thread_ref, person_ref, family_ref, agent_ref, entry_audience,
          thread_kind, last_sequence, created_at, last_active_at)
         VALUES(?, ?, NULL, ?, 'personal', 'home_chat', 0, ?, ?)`
      ).run(threadRef, input.personRef, agentRef, now, now);
      this.db.prepare(
        `INSERT INTO home_chat_streams
         (home_chat_stream_ref, thread_ref, person_ref, agent_ref, entry_audience, status)
         VALUES(?, ?, ?, ?, 'personal', 'active')`
      ).run(homeChatStreamRef, threadRef, input.personRef, agentRef);
      this.db.prepare(
        `INSERT INTO daily_episodes
         (daily_episode_ref, home_chat_stream_ref, thread_ref, local_date, timezone,
          started_at, ended_at, boundary_reason, archive_status, archive_version,
          last_message_sequence)
         VALUES(?, ?, ?, ?, ?, ?, NULL, 'initial', 'open', 0, 0)`
      ).run(
        dailyEpisodeRef,
        homeChatStreamRef,
        threadRef,
        localDate,
        input.timezone,
        now
      );

      const created = this.getHomeChat(input.personRef, agentRef);
      if (!created) throw new Error("Home Chat was not readable after creation");
      return created;
    });

    return create();
  }

  getHomeChat(
    personRef: string,
    agentRef: string = PERSONAL_AGENT_REF
  ): HomeChatRecord | null {
    try {
      this.agentManagement.requireActiveMount(personRef, agentRef);
    } catch (error) {
      if (error instanceof GatewayDomainError && error.code === "AGENT_NOT_MOUNTED") {
        return null;
      }
      throw error;
    }
    const row = this.db.prepare(
      `SELECT t.thread_ref,
              t.person_ref,
              t.agent_ref,
              t.last_sequence AS thread_last_sequence,
              t.created_at AS thread_created_at,
              t.last_active_at AS thread_last_active_at,
              h.home_chat_stream_ref,
              h.status AS home_chat_status,
              e.daily_episode_ref,
              e.local_date,
              e.timezone,
              e.started_at,
              e.ended_at,
              e.boundary_reason,
              e.archive_status,
              e.archive_version,
              e.last_message_sequence
       FROM home_chat_streams h
       JOIN interaction_threads t
         ON t.thread_ref = h.thread_ref
        AND t.person_ref = h.person_ref
        AND t.thread_kind = 'home_chat'
       LEFT JOIN daily_episodes e
         ON e.home_chat_stream_ref = h.home_chat_stream_ref
        AND e.thread_ref = h.thread_ref
        AND e.archive_status = 'open'
       WHERE h.person_ref = ? AND h.agent_ref = ?
         AND h.entry_audience = 'personal' AND h.status = 'active'`
    ).get(personRef, agentRef) as Record<string, unknown> | undefined;
    return row ? mapHomeChatRecord(row) : null;
  }

  ensureAdminHomeChat(context: ThreadAccessContext): HomeChatRecord {
    this.requireAdminContext(context);
    const existing = this.getAdminHomeChat(context);
    if (existing) return existing;
    const create = this.db.transaction(() => {
      this.requireAdminContext(context);
      const concurrent = this.getAdminHomeChat(context);
      if (concurrent) return concurrent;
      const now = this.now().toISOString();
      const threadRef = `thread:${randomUUID()}`;
      const homeChatStreamRef = `home-chat:${randomUUID()}`;
      this.db.prepare(
        `INSERT INTO interaction_threads
         (thread_ref, person_ref, family_ref, agent_ref, entry_audience,
          thread_kind, last_sequence, created_at, last_active_at)
         VALUES(?, ?, ?, ?, 'family_admin', 'home_chat', 0, ?, ?)`
      ).run(
        threadRef,
        context.personRef,
        context.familyRef,
        context.agentRef,
        now,
        now
      );
      this.db.prepare(
        `INSERT INTO home_chat_streams
         (home_chat_stream_ref, thread_ref, person_ref, agent_ref, entry_audience, status)
         VALUES(?, ?, ?, ?, 'family_admin', 'active')`
      ).run(homeChatStreamRef, threadRef, context.personRef, context.agentRef);
      const created = this.getAdminHomeChat(context);
      if (!created) throw new Error("Admin Home Chat was not readable after creation");
      return created;
    });
    return create();
  }

  getAdminHomeChat(context: ThreadAccessContext): HomeChatRecord | null {
    this.requireAdminContext(context);
    const row = this.db.prepare(
      `SELECT t.thread_ref, t.person_ref, t.agent_ref,
              t.last_sequence AS thread_last_sequence,
              t.created_at AS thread_created_at,
              t.last_active_at AS thread_last_active_at,
              h.home_chat_stream_ref, h.status AS home_chat_status,
              NULL AS daily_episode_ref, NULL AS local_date, NULL AS timezone,
              NULL AS started_at, NULL AS ended_at, NULL AS boundary_reason,
              NULL AS archive_status, NULL AS archive_version,
              NULL AS last_message_sequence
       FROM home_chat_streams h
       JOIN interaction_threads t
         ON t.thread_ref = h.thread_ref
        AND t.person_ref = h.person_ref
        AND t.agent_ref = h.agent_ref
        AND t.entry_audience = h.entry_audience
        AND t.thread_kind = 'home_chat'
       WHERE t.family_ref = ? AND h.person_ref = ? AND h.agent_ref = ?
         AND h.entry_audience = 'family_admin' AND h.status = 'active'`
    ).get(
      context.familyRef,
      context.personRef,
      context.agentRef
    ) as Record<string, unknown> | undefined;
    return row ? mapHomeChatRecord(row) : null;
  }

  createWorkConversation(input: {
    personRef: string;
    agentRef?: string;
    title: string;
    goal: string;
  }): WorkConversation {
    const agentRef = input.agentRef ?? PERSONAL_AGENT_REF;
    requirePerson(this.db, input.personRef);
    this.agentManagement.requireActiveMount(input.personRef, agentRef);
    const title = normalizedRequired(input.title, "title");
    const goal = normalizedRequired(input.goal, "goal");
    const create = this.db.transaction(() => this.insertWorkConversation({
      personRef: input.personRef,
      agentRef,
      title,
      goal,
      now: this.now().toISOString()
    }));
    return create();
  }

  getWorkConversation(
    personRef: string,
    agentRefOrWorkConversationRef: string,
    maybeWorkConversationRef?: string
  ): WorkConversation | null {
    const agentRef = maybeWorkConversationRef === undefined
      ? PERSONAL_AGENT_REF
      : agentRefOrWorkConversationRef;
    const workConversationRef = maybeWorkConversationRef ?? agentRefOrWorkConversationRef;
    try {
      this.agentManagement.requireActiveMount(personRef, agentRef);
    } catch (error) {
      if (error instanceof GatewayDomainError && error.code === "AGENT_NOT_MOUNTED") {
        return null;
      }
      throw error;
    }
    const row = this.db.prepare(
      `SELECT t.thread_ref, t.person_ref, t.agent_ref, t.last_sequence,
              t.created_at, t.last_active_at,
              w.work_conversation_ref, w.title, w.goal, w.summary, w.status, w.archived_at
       FROM work_conversations w
       JOIN interaction_threads t
         ON t.thread_ref = w.thread_ref
        AND t.person_ref = w.person_ref
        AND t.thread_kind = 'work'
       WHERE w.work_conversation_ref = ? AND w.person_ref = ?
         AND w.agent_ref = ? AND w.entry_audience = 'personal'`
    ).get(workConversationRef, personRef, agentRef) as Record<string, unknown> | undefined;
    return row ? mapWorkConversation(row) : null;
  }

  listWorkConversations(
    personRef: string,
    agentRef: string = PERSONAL_AGENT_REF
  ): WorkConversation[] {
    this.agentManagement.requireActiveMount(personRef, agentRef);
    const rows = this.db.prepare(
      `SELECT t.thread_ref, t.person_ref, t.agent_ref, t.last_sequence,
              t.created_at, t.last_active_at,
              w.work_conversation_ref, w.title, w.goal, w.summary, w.status, w.archived_at
       FROM work_conversations w
       JOIN interaction_threads t
         ON t.thread_ref = w.thread_ref
        AND t.person_ref = w.person_ref
        AND t.thread_kind = 'work'
       WHERE w.person_ref = ? AND w.agent_ref = ? AND w.entry_audience = 'personal'
       ORDER BY t.last_active_at DESC, t.created_at DESC, w.work_conversation_ref`
    ).all(personRef, agentRef) as Array<Record<string, unknown>>;
    return rows.map(mapWorkConversation);
  }

  createExecutionLink(input: {
    personRef: string;
    agentRef?: string;
    workConversationRef: string;
    idempotencyKey: string;
    externalResource: ResourceRef;
    rootSession: ResourceRef;
    deepLink: string;
    sourceSequence: number;
  }): ExecutionLink {
    const externalResource = resourceRefSchema.parse(input.externalResource);
    const rootSession = resourceRefSchema.parse(input.rootSession);
    if (
      externalResource.system !== "super-canvas" ||
      externalResource.kind !== "workflow" ||
      rootSession.system !== "super-canvas" ||
      rootSession.kind !== "session"
    ) {
      throw new GatewayDomainError(
        "EXECUTION_LINK_TARGET_INVALID",
        400,
        "validation",
        false,
        "Execution link target must be a Canvas Workflow and root Session."
      );
    }
    if (!Number.isSafeInteger(input.sourceSequence) || input.sourceSequence < 0) {
      throw new GatewayDomainError(
        "EXECUTION_LINK_SOURCE_SEQUENCE_INVALID",
        400,
        "validation",
        false,
        "Execution link source sequence is invalid."
      );
    }
    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey.length < 8 || idempotencyKey.length > 160) {
      throw new GatewayDomainError(
        "EXECUTION_LINK_IDEMPOTENCY_INVALID",
        400,
        "validation",
        false,
        "Execution link idempotency key is invalid."
      );
    }
    const work = input.agentRef
      ? this.getWorkConversation(input.personRef, input.agentRef, input.workConversationRef)
      : this.getWorkConversation(input.personRef, input.workConversationRef);
    if (!work) throw workNotFound();
    const payloadHash = integrationPayloadHash({
      workConversationRef: input.workConversationRef,
      externalResource,
      rootSession,
      deepLink: input.deepLink,
      sourceSequence: input.sourceSequence
    });
    return this.db.transaction(() => {
      const replay = this.db.prepare(
        `SELECT l.* FROM work_external_links l
         JOIN work_conversations w
           ON w.work_conversation_ref = l.work_conversation_ref
         WHERE l.idempotency_key = ? AND w.person_ref = ?`
      ).get(idempotencyKey, input.personRef) as Record<string, unknown> | undefined;
      if (replay) {
        if (String(replay.payload_sha256) !== payloadHash) {
          throw new GatewayDomainError(
            "EXECUTION_LINK_CONFLICT",
            409,
            "conflict",
            false,
            "The same idempotency key was used with a different payload."
          );
        }
        return mapExecutionLink(replay);
      }
      const active = this.db.prepare(
        `SELECT 1 FROM work_external_links l
         JOIN work_conversations w
           ON w.work_conversation_ref = l.work_conversation_ref
         WHERE l.work_conversation_ref = ? AND w.person_ref = ?
           AND l.external_system = ? AND l.external_kind = ?
           AND l.external_resource_ref = ? AND l.status = 'active'`
      ).get(
        input.workConversationRef,
        input.personRef,
        externalResource.system,
        externalResource.kind,
        externalResource.id
      );
      if (active) {
        throw new GatewayDomainError(
          "EXECUTION_LINK_EXISTS",
          409,
          "conflict",
          false,
          "This Canvas Workflow is already linked to the Work."
        );
      }
      const now = this.now().toISOString();
      const linkRef = `execution-link:${randomUUID()}`;
      this.db.prepare(
        `INSERT INTO work_external_links
         (link_ref, work_conversation_ref, external_system, external_kind,
          external_resource_ref, root_session_ref, deep_link, source_sequence,
          idempotency_key, payload_sha256, status, created_by_person_ref,
          created_at, updated_at, revoked_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL)`
      ).run(
        linkRef,
        input.workConversationRef,
        externalResource.system,
        externalResource.kind,
        externalResource.id,
        rootSession.id,
        input.deepLink,
        input.sourceSequence,
        idempotencyKey,
        payloadHash,
        input.personRef,
        now,
        now
      );
      const row = this.db.prepare(
        "SELECT * FROM work_external_links WHERE link_ref = ?"
      ).get(linkRef) as Record<string, unknown>;
      return mapExecutionLink(row);
    })();
  }

  listExecutionLinks(
    personRef: string,
    workConversationRef: string,
    agentRef?: string
  ): ExecutionLink[] {
    const work = agentRef
      ? this.getWorkConversation(personRef, agentRef, workConversationRef)
      : this.getWorkConversation(personRef, workConversationRef);
    if (!work) throw workNotFound();
    const rows = this.db.prepare(
      `SELECT l.* FROM work_external_links l
       JOIN work_conversations w
         ON w.work_conversation_ref = l.work_conversation_ref
       WHERE l.work_conversation_ref = ? AND w.person_ref = ?
       ORDER BY l.created_at, l.link_ref`
    ).all(workConversationRef, personRef) as Array<Record<string, unknown>>;
    return rows.map(mapExecutionLink);
  }

  revokeExecutionLink(input: {
    personRef: string;
    agentRef?: string;
    workConversationRef: string;
    linkRef: string;
  }): ExecutionLink {
    const work = input.agentRef
      ? this.getWorkConversation(
        input.personRef,
        input.agentRef,
        input.workConversationRef
      )
      : this.getWorkConversation(input.personRef, input.workConversationRef);
    if (!work) throw workNotFound();
    return this.db.transaction(() => {
      const row = this.db.prepare(
        `SELECT l.* FROM work_external_links l
         JOIN work_conversations w
           ON w.work_conversation_ref = l.work_conversation_ref
         WHERE l.link_ref = ? AND l.work_conversation_ref = ? AND w.person_ref = ?`
      ).get(
        input.linkRef,
        input.workConversationRef,
        input.personRef
      ) as Record<string, unknown> | undefined;
      if (!row) throw workNotFound();
      if (String(row.status) === "revoked") return mapExecutionLink(row);
      const now = this.now().toISOString();
      this.db.prepare(
        `UPDATE work_external_links
         SET status = 'revoked', deep_link = NULL, revoked_at = ?, updated_at = ?
         WHERE link_ref = ? AND status = 'active'`
      ).run(now, now, input.linkRef);
      const updated = this.db.prepare(
        "SELECT * FROM work_external_links WHERE link_ref = ?"
      ).get(input.linkRef) as Record<string, unknown>;
      return mapExecutionLink(updated);
    })();
  }

  selectedWorkMessageRefs(input: {
    personRef: string;
    agentRef: string;
    workConversationRef: string;
    messageRefs: readonly string[];
  }): ResourceRef[] {
    const work = this.getWorkConversation(
      input.personRef,
      input.agentRef,
      input.workConversationRef
    );
    if (!work) throw workNotFound();
    const selected: ResourceRef[] = [];
    const query = this.db.prepare(
      `SELECT m.message_ref
       FROM thread_messages m
       JOIN work_conversations w ON w.thread_ref = m.thread_ref
       WHERE m.message_ref = ? AND w.work_conversation_ref = ?
         AND w.person_ref = ? AND w.agent_ref = ?`
    );
    for (const messageRef of input.messageRefs) {
      const row = query.get(
        messageRef,
        input.workConversationRef,
        input.personRef,
        input.agentRef
      ) as { message_ref: string } | undefined;
      if (!row) {
        throw new GatewayDomainError(
          "EXECUTION_LINK_MESSAGE_INVALID",
          400,
          "validation",
          false,
          "Selected message does not belong to this Work."
        );
      }
      selected.push(resourceRefSchema.parse({
        schemaVersion: "resource-ref/1.0",
        system: "family-ai",
        kind: "message",
        id: row.message_ref,
        uri: `ai://family-ai/message/${row.message_ref}`
      }));
    }
    return selected;
  }

  resolveExecutionWorkAgent(personRef: string, workConversationRef: string): string {
    const agentRef = this.resolveWorkAgent(personRef, workConversationRef);
    if (!agentRef) throw workNotFound();
    return agentRef;
  }

  createAdminWorkConversation(input: {
    context: ThreadAccessContext;
    title: string;
    goal: string;
  }): WorkConversation {
    this.requireAdminContext(input.context);
    const title = normalizedRequired(input.title, "title");
    const goal = normalizedRequired(input.goal, "goal");
    const create = this.db.transaction(() => {
      this.requireAdminContext(input.context);
      const now = this.now().toISOString();
      const threadRef = `thread:${randomUUID()}`;
      const workConversationRef = `work:${randomUUID()}`;
      this.db.prepare(
        `INSERT INTO interaction_threads
         (thread_ref, person_ref, family_ref, agent_ref, entry_audience,
          thread_kind, last_sequence, created_at, last_active_at)
         VALUES(?, ?, ?, ?, 'family_admin', 'work', 0, ?, ?)`
      ).run(
        threadRef,
        input.context.personRef,
        input.context.familyRef,
        input.context.agentRef,
        now,
        now
      );
      this.db.prepare(
        `INSERT INTO work_conversations
         (work_conversation_ref, thread_ref, person_ref, agent_ref, entry_audience,
          title, goal, summary, status, archived_at)
         VALUES(?, ?, ?, ?, 'family_admin', ?, ?, '', 'active', NULL)`
      ).run(
        workConversationRef,
        threadRef,
        input.context.personRef,
        input.context.agentRef,
        title,
        goal
      );
      const row = this.adminWorkRow(input.context, workConversationRef);
      if (!row) throw new Error("Admin Work Conversation was not readable after creation");
      return mapWorkConversation(row);
    });
    return create();
  }

  listAdminWorkConversations(context: ThreadAccessContext): WorkConversation[] {
    this.requireAdminContext(context);
    const rows = this.db.prepare(
      `SELECT t.thread_ref, t.person_ref, t.agent_ref, t.last_sequence,
              t.created_at, t.last_active_at,
              w.work_conversation_ref, w.title, w.goal, w.summary, w.status, w.archived_at
       FROM work_conversations w
       JOIN interaction_threads t
         ON t.thread_ref = w.thread_ref
        AND t.person_ref = w.person_ref
        AND t.agent_ref = w.agent_ref
        AND t.entry_audience = w.entry_audience
        AND t.thread_kind = 'work'
       WHERE t.family_ref = ? AND w.person_ref = ? AND w.agent_ref = ?
         AND w.entry_audience = 'family_admin'
       ORDER BY t.last_active_at DESC, t.created_at DESC, w.work_conversation_ref`
    ).all(
      context.familyRef,
      context.personRef,
      context.agentRef
    ) as Array<Record<string, unknown>>;
    return rows.map(mapWorkConversation);
  }

  appendThreadMessage(input: {
    personRef: string;
    familyRef?: string | null;
    attachmentFamilyRef?: string | null;
    agentRef?: string;
    entryAudience?: "personal" | "family_admin";
    threadRef: string;
    clientMessageId: string;
    actor: ThreadActor;
    origin: ThreadMessageOrigin;
    content: ThreadMessageContent;
    attachmentRefs?: string[];
    occurredAt: string;
  }): ThreadMessage {
    const agentRef = input.agentRef ?? PERSONAL_AGENT_REF;
    const entryAudience = input.entryAudience ?? "personal";
    const attachmentRefs = input.attachmentRefs ?? [];
    if (
      attachmentRefs.length > MAX_ATTACHMENTS_PER_MESSAGE ||
      new Set(attachmentRefs).size !== attachmentRefs.length
    ) {
      throw messageInvalid("每条消息最多挂载 10 个互不重复的附件。");
    }
    if (input.content.text.trim().length === 0 && attachmentRefs.length === 0) {
      throw messageInvalid("消息需要正文或至少一个附件。");
    }
    const append = this.db.transaction(() => {
      this.requireThread({
        personRef: input.personRef,
        familyRef: input.familyRef ?? null,
        agentRef,
        entryAudience,
        threadRef: input.threadRef
      });
      this.validateMessageProvenance(input.personRef, input.actor, input.origin);
      const existing = this.findMessageByClientId(input.threadRef, input.clientMessageId);
      if (existing) {
        if (existing.origin.deviceRef !== input.origin.deviceRef) {
          throw threadMessageConflict();
        }
        const existingFingerprint = logicalMessageFingerprint({
          actor: existing.actor,
          content: existing.content,
          occurredAt: existing.occurredAt,
          attachmentRefs: existing.attachments.map(
            (attachment) => attachment.attachmentRef
          )
        });
        const incomingFingerprint = logicalMessageFingerprint({
          ...input,
          attachmentRefs
        });
        if (existingFingerprint !== incomingFingerprint) {
          throw threadMessageConflict();
        }
        return existing;
      }

      const now = this.now().toISOString();
      let attachmentFamilyRef =
        input.attachmentFamilyRef ?? input.familyRef ?? null;
      let totalAttachmentBytes = 0;
      for (const attachmentRef of attachmentRefs) {
        const row = this.db.prepare(
          `SELECT a.*
           FROM attachments a
           JOIN family_memberships fm
             ON fm.family_ref = a.family_ref
            AND fm.person_ref = a.owner_person_ref
            AND fm.status = 'active'
           WHERE a.attachment_ref = ?
             AND a.owner_person_ref = ?
             AND (? IS NULL OR a.family_ref = ?)`
        ).get(
          attachmentRef,
          input.personRef,
          attachmentFamilyRef,
          attachmentFamilyRef
        ) as Record<string, unknown> | undefined;
        if (!row) throw attachmentNotFound();
        if (attachmentFamilyRef === null) {
          attachmentFamilyRef = String(row.family_ref);
        }
        if (
          row.state !== "ready" ||
          row.detected_media_type === null ||
          row.sha256 === null ||
          row.storage_key === null
        ) {
          throw attachmentNotReady();
        }
        totalAttachmentBytes += Number(row.size_bytes);
      }
      if (totalAttachmentBytes > MAX_MESSAGE_ATTACHMENT_BYTES) {
        throw messageInvalid("单条消息的附件总大小超过限制。");
      }

      const sequenceRow = this.db.prepare(
        `UPDATE interaction_threads
         SET last_sequence = last_sequence + 1, last_active_at = ?
         WHERE thread_ref = ? AND person_ref = ?
         RETURNING last_sequence`
      ).get(now, input.threadRef, input.personRef) as { last_sequence: number } | undefined;
      if (!sequenceRow) throw threadNotFound();

      const messageRef = `message:${randomUUID()}`;
      const actor = actorColumns(input.actor);
      this.db.prepare(
        `INSERT INTO thread_messages
         (message_ref, thread_ref, thread_sequence, client_message_id,
          actor_type, actor_person_ref, actor_assignment_ref, actor_agent_ref,
          actor_provider_profile_ref, actor_system_ref,
          origin_device_ref, origin_connection_ref, entry_audience,
          content_type, content_text, content_language, occurred_at, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'text', ?, ?, ?, ?)`
      ).run(
        messageRef,
        input.threadRef,
        sequenceRow.last_sequence,
        input.clientMessageId,
        actor.actorType,
        actor.personRef,
        actor.assignmentRef,
        actor.agentRef,
        actor.providerProfileRef,
        actor.systemRef,
        input.origin.deviceRef,
        input.origin.connectionRef,
        input.origin.entryAudience,
        input.content.text,
        input.content.language ?? null,
        input.occurredAt,
        now
      );
      for (const [attachmentOrder, attachmentRef] of attachmentRefs.entries()) {
        const attached = this.db.prepare(
          `UPDATE attachments
           SET state = 'attached', attached_at = ?
           WHERE attachment_ref = ? AND owner_person_ref = ?
             AND state = 'ready'`
        ).run(now, attachmentRef, input.personRef);
        if (attached.changes !== 1) throw attachmentNotReady();
        this.db.prepare(
          `INSERT INTO message_attachments
           (message_ref, attachment_ref, attachment_order)
           VALUES(?, ?, ?)`
        ).run(messageRef, attachmentRef, attachmentOrder);
      }
      this.db.prepare(
        `UPDATE daily_episodes
         SET last_message_sequence = ?
         WHERE thread_ref = ? AND archive_status = 'open'`
      ).run(sequenceRow.last_sequence, input.threadRef);

      const message = this.getMessageByRef(messageRef);
      if (!message) throw new Error("Thread Message was not readable after creation");
      return message;
    });

    return append.immediate();
  }

  /** Exact selected source rows for a durable project grant, never a reader impersonation. */
  readProjectTransferSource(input:{personRef:string;agentRef:string;chatRef?:string;threadRef?:string;messageRefs:string[]}):{threadRef:string;threadKind:'home_chat'|'personal_chat';messages:ThreadMessage[]} {
    const home = input.chatRef ? null : input.threadRef
      ? this.getHomeChat(input.personRef, input.agentRef)
      : this.ensureHomeChat({personRef:input.personRef,agentRef:input.agentRef,timezone:'Etc/UTC'});
    if (!input.chatRef && !home) throw threadNotFound();
    const selectedThread=input.chatRef?this.getPersonalChat(input.personRef,input.agentRef,input.chatRef).threadRef:home!.chat.threadRef;
    if(input.threadRef&&selectedThread!==input.threadRef)throw threadNotFound();
    this.requireThread({personRef:input.personRef,agentRef:input.agentRef,entryAudience:'personal',threadRef:selectedThread});
    const row=this.db.prepare("SELECT thread_kind FROM interaction_threads WHERE thread_ref=?").get(selectedThread) as {thread_kind:string}|undefined;
    if(!row||!['home_chat','personal_chat'].includes(row.thread_kind)||(!input.chatRef&&row.thread_kind!=='home_chat'))throw threadNotFound();
    if(!input.messageRefs.length||input.messageRefs.length>100||new Set(input.messageRefs).size!==input.messageRefs.length)throw chatSourceInvalid();
    const rows=this.db.prepare(`SELECT * FROM thread_messages WHERE thread_ref=? AND message_ref IN (${input.messageRefs.map(()=>'?').join(',')})`).all(selectedThread,...input.messageRefs) as Record<string,unknown>[];
    if(rows.length!==input.messageRefs.length)throw chatSourceInvalid();
    const attachments=this.attachmentsForMessageRefs(input.messageRefs);
    const byRef=new Map(rows.map(row=>[String(row.message_ref),row]));
    return {threadRef:selectedThread,threadKind:row.thread_kind as 'home_chat'|'personal_chat',messages:input.messageRefs.map(ref=>mapThreadMessage(byRef.get(ref)!,attachments.get(ref)??[]))};
  }

  listThreadMessages(input: {
    personRef: string;
    familyRef?: string | null;
    agentRef?: string;
    entryAudience?: "personal" | "family_admin";
    threadRef: string;
    beforeSequence?: number;
    limit?: number;
  }): ThreadMessagePage {
    this.requireThread({
      personRef: input.personRef,
      familyRef: input.familyRef ?? null,
      agentRef: input.agentRef ?? PERSONAL_AGENT_REF,
      entryAudience: input.entryAudience ?? "personal",
      threadRef: input.threadRef
    });
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const rows = input.beforeSequence === undefined
      ? this.db.prepare(
          `SELECT * FROM thread_messages
           WHERE thread_ref = ?
           ORDER BY thread_sequence DESC
           LIMIT ?`
        ).all(input.threadRef, limit + 1)
      : this.db.prepare(
          `SELECT * FROM thread_messages
           WHERE thread_ref = ? AND thread_sequence < ?
           ORDER BY thread_sequence DESC
           LIMIT ?`
        ).all(input.threadRef, input.beforeSequence, limit + 1);
    const typedRows = rows as Array<Record<string, unknown>>;
    const hasMore = typedRows.length > limit;
    const visibleRows = typedRows.slice(0, limit).reverse();
    const attachments = this.attachmentsForMessageRefs(
      visibleRows.map((row) => String(row.message_ref))
    );
    const messages = visibleRows.map((row) =>
      mapThreadMessage(
        row,
        attachments.get(String(row.message_ref)) ?? []
      )
    );
    return {
      threadRef: input.threadRef,
      messages,
      nextBeforeSequence: hasMore && messages.length > 0
        ? messages[0]!.threadSequence
        : null
    };
  }

  createWorkFromChat(input: {
    personRef: string;
    commandKey?: string;
    title: string;
    goal: string;
    source: {
      homeChatStreamRef: string;
      dailyEpisodeRef: string | null;
      messageRefs: string[];
    };
    decisions: string[];
    openQuestions: string[];
  }): CreateWorkFromChatResult {
    requirePerson(this.db, input.personRef);
    const title = normalizedRequired(input.title, "title");
    const goal = normalizedRequired(input.goal, "goal");
    if (
      input.source.messageRefs.length === 0 ||
      new Set(input.source.messageRefs).size !== input.source.messageRefs.length
    ) {
      throw chatSourceInvalid();
    }

    const create = this.db.transaction(() => {
      const homeChat = this.db.prepare(
        `SELECT h.thread_ref, h.agent_ref
         FROM home_chat_streams h
         JOIN interaction_threads t
           ON t.thread_ref = h.thread_ref
          AND t.person_ref = h.person_ref
          AND t.agent_ref = h.agent_ref
          AND t.entry_audience = h.entry_audience
          AND t.thread_kind = 'home_chat'
         WHERE h.home_chat_stream_ref = ?
           AND h.person_ref = ?
           AND h.entry_audience = 'personal'
           AND h.status = 'active'`
      ).get(
        input.source.homeChatStreamRef,
        input.personRef
      ) as { thread_ref: string; agent_ref: string } | undefined;
      if (!homeChat) throw chatSourceInvalid();
      this.agentManagement.requireActiveMount(input.personRef, homeChat.agent_ref);

      if (input.source.dailyEpisodeRef) {
        const episode = this.db.prepare(
          `SELECT 1 FROM daily_episodes
           WHERE daily_episode_ref = ?
             AND home_chat_stream_ref = ?
             AND thread_ref = ?`
        ).get(
          input.source.dailyEpisodeRef,
          input.source.homeChatStreamRef,
          homeChat.thread_ref
        );
        if (!episode) throw chatSourceInvalid();
      }

      const placeholders = input.source.messageRefs.map(() => "?").join(", ");
      const sourceRows = this.db.prepare(
        `SELECT message_ref FROM thread_messages
         WHERE thread_ref = ? AND message_ref IN (${placeholders})`
      ).all(
        homeChat.thread_ref,
        ...input.source.messageRefs
      ) as Array<{ message_ref: string }>;
      if (sourceRows.length !== input.source.messageRefs.length) {
        throw chatSourceInvalid();
      }

      this.requireThread({personRef:input.personRef,agentRef:homeChat.agent_ref,entryAudience:'personal',threadRef:homeChat.thread_ref});
      const receiptScope={personRef:input.personRef,agentRef:homeChat.agent_ref,sourceKind:'home' as const,sourceRef:input.source.homeChatStreamRef,commandKey:input.commandKey};
      const payloadHash=integrationPayloadHash({title,goal,source:input.source,decisions:input.decisions,openQuestions:input.openQuestions});
      const replay=this.replayWorkCommand<CreateWorkFromChatResult>(receiptScope,payloadHash);
      if(replay) return replay;
      const now = this.now().toISOString();
      const conversation = this.insertWorkConversation({
        personRef: input.personRef,
        agentRef: homeChat.agent_ref,
        title,
        goal,
        now
      });
      const conversionRef = `chat-work-conversion:${randomUUID()}`;
      this.db.prepare(
        `INSERT INTO chat_work_conversions
         (conversion_ref, person_ref, home_chat_stream_ref, daily_episode_ref,
          work_conversation_ref, decisions_json, open_questions_json, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        conversionRef,
        input.personRef,
        input.source.homeChatStreamRef,
        input.source.dailyEpisodeRef,
        conversation.workConversationRef,
        JSON.stringify(input.decisions),
        JSON.stringify(input.openQuestions),
        now
      );
      const insertMessage = this.db.prepare(
        `INSERT INTO chat_work_conversion_messages
         (conversion_ref, message_ref, source_order)
         VALUES(?, ?, ?)`
      );
      input.source.messageRefs.forEach((messageRef, sourceOrder) => {
        insertMessage.run(conversionRef, messageRef, sourceOrder);
      });

      const stored = this.getChatWorkConversion(input.personRef, conversionRef);
      if (!stored) throw new Error("Chat Work conversion was not readable after creation");
      const conversion: ChatWorkConversion = {
        conversionRef: stored.conversionRef,
        homeChatStreamRef: stored.homeChatStreamRef,
        dailyEpisodeRef: stored.dailyEpisodeRef,
        sourceMessageRefs: stored.sourceMessageRefs,
        workConversationRef: stored.workConversationRef,
        createdAt: stored.createdAt
      };
      const result={conversation,conversion};
      this.storeWorkCommand(receiptScope,payloadHash,result,now);
      return result;
    });

    return create.immediate();
  }

  getChatWorkConversion(
    personRef: string,
    conversionRef: string
  ): ChatWorkConversionRecord | null {
    const read = this.db.transaction(() => {
      const row = this.db.prepare(
        `SELECT c.conversion_ref, c.home_chat_stream_ref, c.daily_episode_ref,
                c.work_conversation_ref, c.decisions_json, c.open_questions_json,
                c.created_at, h.thread_ref AS source_thread_ref, h.agent_ref
         FROM chat_work_conversions c
         JOIN home_chat_streams h
           ON h.home_chat_stream_ref = c.home_chat_stream_ref
          AND h.person_ref = c.person_ref
          AND h.entry_audience = 'personal'
         JOIN interaction_threads source_thread
           ON source_thread.thread_ref = h.thread_ref
          AND source_thread.person_ref = h.person_ref
          AND source_thread.agent_ref = h.agent_ref
          AND source_thread.entry_audience = h.entry_audience
          AND source_thread.thread_kind = 'home_chat'
         JOIN work_conversations w
           ON w.work_conversation_ref = c.work_conversation_ref
          AND w.person_ref = c.person_ref
          AND w.agent_ref = h.agent_ref
          AND w.entry_audience = 'personal'
         JOIN interaction_threads work_thread
           ON work_thread.thread_ref = w.thread_ref
          AND work_thread.person_ref = w.person_ref
          AND work_thread.agent_ref = w.agent_ref
          AND work_thread.entry_audience = w.entry_audience
          AND work_thread.thread_kind = 'work'
         WHERE c.conversion_ref = ? AND c.person_ref = ?`
      ).get(conversionRef, personRef) as Record<string, unknown> | undefined;
      if (!row) return null;

      this.agentManagement.requireActiveMount(personRef, String(row.agent_ref));
      const messageRows = this.db.prepare(
        `SELECT conversion_message.message_ref
         FROM chat_work_conversion_messages conversion_message
         JOIN thread_messages message
           ON message.message_ref = conversion_message.message_ref
          AND message.thread_ref = ?
         WHERE conversion_message.conversion_ref = ?
         ORDER BY conversion_message.source_order`
      ).all(row.source_thread_ref, conversionRef) as Array<{ message_ref: string }>;
      return {
        conversionRef: String(row.conversion_ref),
        homeChatStreamRef: String(row.home_chat_stream_ref),
        dailyEpisodeRef: nullableString(row.daily_episode_ref),
        sourceMessageRefs: messageRows.map((item) => String(item.message_ref)),
        workConversationRef: String(row.work_conversation_ref),
        createdAt: String(row.created_at),
        decisions: parseStringArray(row.decisions_json),
        openQuestions: parseStringArray(row.open_questions_json)
      };
    });
    return read();
  }

  saveWorkProgressSnapshot(input: {
    personRef: string;
    snapshot: WorkProgressSnapshot;
  }): WorkProgressSnapshot {
    const save = this.db.transaction(() => {
      const agentRef = this.resolveWorkAgent(
        input.personRef,
        input.snapshot.workConversationRef
      );
      if (!agentRef) {
        throw workNotFound();
      }
      this.db.prepare(
        `INSERT INTO work_progress_snapshots
         (work_conversation_ref, status, phase_summary, incomplete_tasks_json, risks_json,
          pending_confirmations_json, deadlines_json, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(work_conversation_ref) DO UPDATE SET
           status = excluded.status,
           phase_summary = excluded.phase_summary,
           incomplete_tasks_json = excluded.incomplete_tasks_json,
           risks_json = excluded.risks_json,
           pending_confirmations_json = excluded.pending_confirmations_json,
           deadlines_json = excluded.deadlines_json,
           updated_at = excluded.updated_at`
      ).run(
        input.snapshot.workConversationRef,
        input.snapshot.status,
        input.snapshot.phaseSummary,
        JSON.stringify(input.snapshot.incompleteTasks),
        JSON.stringify(input.snapshot.risks),
        JSON.stringify(input.snapshot.pendingConfirmations),
        JSON.stringify(input.snapshot.deadlines),
        input.snapshot.updatedAt
      );
      const snapshot = this.getWorkProgressSnapshot(
        input.personRef,
        input.snapshot.workConversationRef
      );
      if (!snapshot) throw new Error("Work progress snapshot was not readable after save");
      return snapshot;
    });
    return save();
  }

  getWorkProgressSnapshot(
    personRef: string,
    workConversationRef: string
  ): WorkProgressSnapshot | null {
    const read = this.db.transaction(() => {
      const row = this.db.prepare(
        `SELECT p.work_conversation_ref, p.status, p.phase_summary, w.agent_ref,
                p.incomplete_tasks_json, p.risks_json, p.pending_confirmations_json,
                p.deadlines_json, p.updated_at
         FROM work_progress_snapshots p
         JOIN work_conversations w
           ON w.work_conversation_ref = p.work_conversation_ref
          AND w.entry_audience = 'personal'
         JOIN interaction_threads t
           ON t.thread_ref = w.thread_ref
          AND t.person_ref = w.person_ref
          AND t.agent_ref = w.agent_ref
          AND t.entry_audience = w.entry_audience
          AND t.thread_kind = 'work'
         WHERE p.work_conversation_ref = ? AND w.person_ref = ?`
      ).get(workConversationRef, personRef) as Record<string, unknown> | undefined;
      if (!row) return null;
      this.agentManagement.requireActiveMount(personRef, String(row.agent_ref));
      return mapWorkProgressSnapshot(row);
    });
    return read();
  }

  getAdminWorkProgressSnapshot(input: {
    context: ThreadAccessContext;
    workConversationRef: string;
  }): WorkProgressSnapshot | null {
    this.requireAdminContext(input.context);
    const row = this.db.prepare(
      `SELECT p.work_conversation_ref, p.status, p.phase_summary,
              p.incomplete_tasks_json, p.risks_json, p.pending_confirmations_json,
              p.deadlines_json, p.updated_at
       FROM work_progress_snapshots p
       JOIN work_conversations w
         ON w.work_conversation_ref = p.work_conversation_ref
        AND w.entry_audience = 'family_admin'
       JOIN interaction_threads t
         ON t.thread_ref = w.thread_ref
        AND t.person_ref = w.person_ref
        AND t.agent_ref = w.agent_ref
        AND t.entry_audience = w.entry_audience
        AND t.thread_kind = 'work'
       WHERE p.work_conversation_ref = ? AND t.family_ref = ?
         AND w.person_ref = ? AND w.agent_ref = ?`
    ).get(
      input.workConversationRef,
      input.context.familyRef,
      input.context.personRef,
      input.context.agentRef
    ) as Record<string, unknown> | undefined;
    return row ? mapWorkProgressSnapshot(row) : null;
  }

  resolveAdminWorkAgent(input: {
    familyRef: string;
    personRef: string;
    workConversationRef: string;
  }): string {
    const row = this.db.prepare(
      `SELECT w.agent_ref
       FROM work_conversations w
       JOIN interaction_threads t
         ON t.thread_ref = w.thread_ref
        AND t.person_ref = w.person_ref
        AND t.agent_ref = w.agent_ref
        AND t.entry_audience = w.entry_audience
        AND t.thread_kind = 'work'
       WHERE w.work_conversation_ref = ? AND t.family_ref = ?
         AND w.person_ref = ? AND w.entry_audience = 'family_admin'`
    ).get(
      input.workConversationRef,
      input.familyRef,
      input.personRef
    ) as { agent_ref: string } | undefined;
    if (!row) throw workNotFound();
    const agentRef = String(row.agent_ref);
    requireAdminAgentAssignment(this.db, {
      familyRef: input.familyRef,
      personRef: input.personRef,
      agentRef
    });
    return agentRef;
  }

  resolveThreadAgent(input: {
    personRef: string;
    familyRef?: string | null;
    entryAudience: "personal" | "family_admin";
    threadRef: string;
  }): string {
    const row = this.db.prepare(
      `SELECT family_ref, agent_ref, thread_kind FROM interaction_threads
       WHERE thread_ref = ? AND person_ref = ? AND entry_audience = ?`
    ).get(input.threadRef, input.personRef, input.entryAudience) as
      | { family_ref: string | null; agent_ref: string; thread_kind: string }
      | undefined;
    if (!row) throw threadNotFound();
    const agentRef = String(row.agent_ref);
    if (row.thread_kind === "personal_chat") {
      const native = this.db.prepare(`SELECT chat_ref FROM personal_chat_conversations WHERE thread_ref=? AND person_ref=? AND agent_ref=? AND entry_audience='personal' AND thread_kind='personal_chat'`).get(input.threadRef,input.personRef,agentRef);
      if(!native || input.entryAudience!=="personal" || row.family_ref!==null) throw threadNotFound();
    }
    if (input.entryAudience === "personal") {
      this.agentManagement.requireActiveMount(input.personRef, agentRef);
    } else {
      if (!input.familyRef || row.family_ref !== input.familyRef) throw threadNotFound();
      requireAdminAgentAssignment(this.db, {
        familyRef: input.familyRef,
        personRef: input.personRef,
        agentRef
      });
    }
    return agentRef;
  }

  requireThread(input: {
    personRef: string;
    familyRef?: string | null;
    agentRef: string;
    entryAudience: "personal" | "family_admin";
    threadRef: string;
  }): void {
    if (input.entryAudience === "personal") {
      this.agentManagement.requireActiveMount(input.personRef, input.agentRef);
    } else {
      if (!input.familyRef) throw threadNotFound();
      requireAdminAgentAssignment(this.db, {
        familyRef: input.familyRef,
        personRef: input.personRef,
        agentRef: input.agentRef
      });
    }
    const row = this.db.prepare(
      `SELECT 1 FROM interaction_threads t
       WHERE thread_ref = ? AND person_ref = ? AND agent_ref = ? AND entry_audience = ?
         AND family_ref IS ? AND (thread_kind != 'personal_chat' OR EXISTS (
           SELECT 1 FROM personal_chat_conversations c WHERE c.thread_ref=t.thread_ref AND c.person_ref=t.person_ref
           AND c.agent_ref=t.agent_ref AND c.entry_audience=t.entry_audience AND c.thread_kind=t.thread_kind))`
    ).get(
      input.threadRef,
      input.personRef,
      input.agentRef,
      input.entryAudience,
      input.entryAudience === "personal" ? null : input.familyRef
    );
    if (!row) throw threadNotFound();
  }

  private requireAdminContext(context: ThreadAccessContext): void {
    if (context.entryAudience !== "family_admin" || !context.familyRef) {
      throw threadNotFound();
    }
    requireAdminAgentAssignment(this.db, {
      familyRef: context.familyRef,
      personRef: context.personRef,
      agentRef: context.agentRef
    });
  }

  private adminWorkRow(
    context: ThreadAccessContext,
    workConversationRef: string
  ): Record<string, unknown> | null {
    const row = this.db.prepare(
      `SELECT t.thread_ref, t.person_ref, t.agent_ref, t.last_sequence,
              t.created_at, t.last_active_at,
              w.work_conversation_ref, w.title, w.goal, w.summary, w.status, w.archived_at
       FROM work_conversations w
       JOIN interaction_threads t
         ON t.thread_ref = w.thread_ref
        AND t.person_ref = w.person_ref
        AND t.agent_ref = w.agent_ref
        AND t.entry_audience = w.entry_audience
        AND t.thread_kind = 'work'
       WHERE w.work_conversation_ref = ? AND t.family_ref = ?
         AND w.person_ref = ? AND w.agent_ref = ?
         AND w.entry_audience = 'family_admin'`
    ).get(
      workConversationRef,
      context.familyRef,
      context.personRef,
      context.agentRef
    ) as Record<string, unknown> | undefined;
    return row ?? null;
  }

  private validateMessageProvenance(
    personRef: string,
    actor: ThreadActor,
    origin: ThreadMessageOrigin
  ): void {
    switch (actor.type) {
      case "person": {
        if (actor.personRef !== personRef || !origin.deviceRef) {
          throw messageInvalid("Person 消息的成员或设备来源无效。");
        }
        const binding = this.db.prepare(
          `SELECT 1
           FROM managed_devices d
           JOIN device_bindings b
             ON b.device_ref = d.device_ref
            AND b.status = 'active'
           LEFT JOIN family_memberships fm
             ON fm.family_ref = b.family_ref
            AND fm.person_ref = ?
            AND fm.status = 'active'
           WHERE d.device_ref = ?
             AND d.status = 'active'
             AND (
               (b.owner_scope = 'person' AND b.person_ref = ?) OR
               (b.owner_scope = 'family' AND fm.person_ref IS NOT NULL)
             )
           LIMIT 1`
        ).get(personRef, origin.deviceRef, personRef);
        if (!binding) {
          throw messageInvalid("这个设备不能代表当前家庭成员发送消息。");
        }
        return;
      }
      case "assistant": {
        const assignment = this.db.prepare(
          `SELECT 1 FROM assistant_assignments
           WHERE assignment_ref = ?
             AND person_ref = ?
             AND agent_ref = ?
             AND provider_profile_ref = ?
             AND status = 'active'`
        ).get(
          actor.assignmentRef,
          personRef,
          actor.agentRef,
          actor.providerProfileRef
        );
        if (!assignment) {
          throw messageInvalid("Assistant 消息的 Assignment 来源无效。");
        }
        return;
      }
      case "system":
        if (origin.entryAudience !== "system") {
          throw messageInvalid("System 消息必须使用 system audience。");
        }
        return;
      case "agent":
        return;
    }
  }

  private findMessageByClientId(
    threadRef: string,
    clientMessageId: string
  ): ThreadMessage | null {
    const row = this.db.prepare(
      `SELECT * FROM thread_messages
       WHERE thread_ref = ? AND client_message_id = ?`
    ).get(threadRef, clientMessageId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return mapThreadMessage(
      row,
      this.attachmentsForMessageRefs([String(row.message_ref)]).get(
        String(row.message_ref)
      ) ?? []
    );
  }

  private getMessageByRef(messageRef: string): ThreadMessage | null {
    const row = this.db.prepare(
      "SELECT * FROM thread_messages WHERE message_ref = ?"
    ).get(messageRef) as Record<string, unknown> | undefined;
    if (!row) return null;
    return mapThreadMessage(
      row,
      this.attachmentsForMessageRefs([messageRef]).get(messageRef) ?? []
    );
  }

  private attachmentsForMessageRefs(
    messageRefs: readonly string[]
  ): Map<string, AttachmentPublicMetadata[]> {
    const result = new Map<string, AttachmentPublicMetadata[]>();
    if (messageRefs.length === 0) return result;
    const placeholders = messageRefs.map(() => "?").join(", ");
    const rows = this.db.prepare(
      `SELECT ma.message_ref, ma.attachment_order,
              a.attachment_ref, a.file_name, a.detected_media_type,
              a.size_bytes, a.sha256
       FROM message_attachments ma
       JOIN attachments a ON a.attachment_ref = ma.attachment_ref
       WHERE ma.message_ref IN (${placeholders})
       ORDER BY ma.message_ref, ma.attachment_order`
    ).all(...messageRefs) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const messageRef = String(row.message_ref);
      const values = result.get(messageRef) ?? [];
      values.push(mapAttachmentMetadata(row));
      result.set(messageRef, values);
    }
    return result;
  }

  private insertWorkConversation(input: {
    personRef: string;
    agentRef: string;
    title: string;
    goal: string;
    now: string;
  }): WorkConversation {
    const threadRef = `thread:${randomUUID()}`;
    const workConversationRef = `work:${randomUUID()}`;
    this.db.prepare(
      `INSERT INTO interaction_threads
       (thread_ref, person_ref, family_ref, agent_ref, entry_audience,
        thread_kind, last_sequence, created_at, last_active_at)
       VALUES(?, ?, NULL, ?, 'personal', 'work', 0, ?, ?)`
    ).run(threadRef, input.personRef, input.agentRef, input.now, input.now);
    this.db.prepare(
      `INSERT INTO work_conversations
       (work_conversation_ref, thread_ref, person_ref, agent_ref, entry_audience,
        title, goal, summary, status, archived_at)
       VALUES(?, ?, ?, ?, 'personal', ?, ?, '', 'active', NULL)`
    ).run(
      workConversationRef,
      threadRef,
      input.personRef,
      input.agentRef,
      input.title,
      input.goal
    );

    const work = this.getWorkConversation(
      input.personRef,
      input.agentRef,
      workConversationRef
    );
    if (!work) throw new Error("Work Conversation was not readable after creation");
    return work;
  }

  private resolveWorkAgent(
    personRef: string,
    workConversationRef: string
  ): string | null {
    const row = this.db.prepare(
      `SELECT w.agent_ref
       FROM work_conversations w
       JOIN interaction_threads t
         ON t.thread_ref = w.thread_ref
        AND t.person_ref = w.person_ref
        AND t.agent_ref = w.agent_ref
        AND t.entry_audience = w.entry_audience
        AND t.thread_kind = 'work'
       WHERE w.work_conversation_ref = ? AND w.person_ref = ?
         AND w.entry_audience = 'personal'`
    ).get(workConversationRef, personRef) as { agent_ref: string } | undefined;
    if (!row) return null;
    const agentRef = String(row.agent_ref);
    this.agentManagement.requireActiveMount(personRef, agentRef);
    return agentRef;
  }
}

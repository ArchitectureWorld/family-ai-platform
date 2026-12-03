import type { FastifyInstance } from "fastify";
import {
  CHAT_WORK_PROTOCOL_VERSION,
  PERSONAL_CHATS_PROTOCOL_VERSION,
  createPersonalChatRequestSchema,
  personalChatListQuerySchema,
  personalChatOpenParamsSchema,
  personalChatOpenQuerySchema,
  personalChatResponseSchema,
  personalChatListResponseSchema,
  createWorkFromPersonalChatRequestSchema,
  createWorkFromPersonalChatResponseSchema,
  createExecutionLinkRequestSchema,
  createExecutionLinkResponseSchema,
  createWorkConversationRequestSchema,
  createWorkConversationResponseSchema,
  createWorkFromChatRequestSchema,
  createWorkFromChatResponseSchema,
  homeChatStreamResponseSchema,
  interactionThreadRefSchema,
  sendThreadMessageRequestSchema,
  sendThreadMessageResponseSchema,
  threadMessageListResponseSchema,
  executionLinkListResponseSchema,
  workConversationListResponseSchema,
  workConversationRefSchema,
  workProgressSnapshotResponseSchema
} from "@family-ai/contracts";
import { z } from "zod";
import type { ChatWorkDomainRepository } from "./chatWorkDomain.js";
import type { ChatWorkMessageService } from "./chatWorkMessageService.js";
import type { WorkExecutionLinkService } from "./workExecutionLinks.js";
import {
  requireEntryRequest,
  type EntrySessionAuthenticator
} from "./entrySessionAuth.js";
import { GatewayDomainError } from "./service.js";

const homeChatQuerySchema = z
  .object({
    agentRef: z.string().regex(/^agent:[a-z0-9][a-z0-9._:-]{1,126}$/).optional(),
    timezone: z.string().trim().min(1).max(80).optional()
  })
  .strict();

const workListQuerySchema = z
  .object({
    agentRef: z.string().regex(/^agent:[a-z0-9][a-z0-9._:-]{1,126}$/).optional()
  })
  .strict();

const threadParamsSchema = z
  .object({ threadRef: interactionThreadRefSchema })
  .strict();

const threadMessagesQuerySchema = z
  .object({
    beforeSequence: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().min(1).max(200).optional()
  })
  .strict();

const workProgressParamsSchema = z
  .object({ workConversationRef: workConversationRefSchema })
  .strict();

const executionLinkParamsSchema = z
  .object({
    workRef: workConversationRefSchema,
    linkRef: z.string().regex(/^execution-link:[a-z0-9][a-z0-9._:-]{1,126}$/).optional()
  })
  .strict();

function invalidRequest(message: string): GatewayDomainError {
  return new GatewayDomainError("REQUEST_INVALID", 400, "validation", false, message);
}

function selectedAgentRef(
  explicitAgentRef: string | undefined,
  defaultAgentRef: string | undefined
): string {
  const agentRef = explicitAgentRef ?? defaultAgentRef;
  if (!agentRef) {
    throw new GatewayDomainError(
      "AGENT_NOT_MOUNTED",
      409,
      "conflict",
      false,
      "请先挂载一个 Agent。"
    );
  }
  return agentRef;
}

function workProgressNotFound(): GatewayDomainError {
  return new GatewayDomainError(
    "WORK_PROGRESS_NOT_FOUND",
    404,
    "permission",
    false,
    "没有找到这个 Work 的进度。"
  );
}

function parseRequest<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalidRequest(message);
  return parsed.data;
}

function validatedTimeZone(value: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    return value;
  } catch {
    throw invalidRequest("时区不正确。");
  }
}

export function localDateForTimeZone(date: Date, timeZone: string): string {
  const values: Partial<Record<"year" | "month" | "day", string>> = {};
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date)) {
    if (part.type === "year" || part.type === "month" || part.type === "day") {
      values[part.type] = part.value;
    }
  }
  if (!values.year || !values.month || !values.day) {
    throw new Error("Unable to derive local date from timezone");
  }
  return `${values.year}-${values.month}-${values.day}`;
}

export function registerChatWorkRoutes(
  app: FastifyInstance,
  input: {
    repository: ChatWorkDomainRepository;
    messageService: ChatWorkMessageService;
    entryAuthenticator: EntrySessionAuthenticator;
    executionLinks?: WorkExecutionLinkService;
    now?: () => Date;
  }
): void {
  const now = input.now ?? (() => new Date());

  const executionLinks = (): WorkExecutionLinkService => {
    if (!input.executionLinks) {
      throw new GatewayDomainError(
        "CANVAS_INTEGRATION_UNAVAILABLE",
        503,
        "availability",
        true,
        "超级画板执行链接尚未配置。"
      );
    }
    return input.executionLinks;
  };

  app.post("/api/v1/personal-chats",async(request,reply)=>{
    const context=requireEntryRequest(request,input.entryAuthenticator,"personal");
    const command=parseRequest(createPersonalChatRequestSchema,request.body,"Chat 创建请求不正确。");
    const chat=input.repository.createPersonalChat({personRef:context.person.personRef,agentRef:command.agentRef,commandKey:command.commandKey,title:command.title});
    return reply.code(201).send(personalChatResponseSchema.parse({protocolVersion:PERSONAL_CHATS_PROTOCOL_VERSION,chat}));
  });
  app.get("/api/v1/personal-chats",async request=>{
    const context=requireEntryRequest(request,input.entryAuthenticator,"personal");
    const query=parseRequest(personalChatListQuerySchema,request.query,"Chat 查询参数不正确。");
    return personalChatListResponseSchema.parse({protocolVersion:PERSONAL_CHATS_PROTOCOL_VERSION,...(query.agentRef?{agentRef:query.agentRef}:{}),scope:query.scope,...input.repository.listPersonalChats({personRef:context.person.personRef,...(query.agentRef?{agentRef:query.agentRef}:{}),limit:query.limit,...(query.beforeChatRef?{beforeChatRef:query.beforeChatRef}:{})})});
  });
  app.get("/api/v1/personal-chats/:chatRef",async request=>{
    const context=requireEntryRequest(request,input.entryAuthenticator,"personal");
    const params=parseRequest(personalChatOpenParamsSchema,request.params,"Chat 编号不正确。");
    const query=parseRequest(personalChatOpenQuerySchema,request.query,"Chat 查询参数不正确。");
    return personalChatResponseSchema.parse({protocolVersion:PERSONAL_CHATS_PROTOCOL_VERSION,chat:input.repository.getPersonalChat(context.person.personRef,query.agentRef,params.chatRef)});
  });
  app.post("/api/v1/personal-chats/:chatRef/work-conversions",async(request,reply)=>{
    const context=requireEntryRequest(request,input.entryAuthenticator,"personal");
    const params=parseRequest(personalChatOpenParamsSchema,request.params,"Chat 编号不正确。");
    const command=parseRequest(createWorkFromPersonalChatRequestSchema,request.body,"Chat 转 Work 请求不正确。");
    return reply.code(201).send(createWorkFromPersonalChatResponseSchema.parse({protocolVersion:PERSONAL_CHATS_PROTOCOL_VERSION,...input.repository.createWorkFromPersonalChat({...command,personRef:context.person.personRef,chatRef:params.chatRef})}));
  });

  app.get("/api/v1/chat", async (request) => {
    const context = requireEntryRequest(request, input.entryAuthenticator, "personal");
    const query = parseRequest(
      homeChatQuerySchema,
      request.query,
      "Chat 查询参数不正确。"
    );
    const agentRef = selectedAgentRef(query.agentRef, context.agent?.agentRef);
    const timeZone = query.timezone ? validatedTimeZone(query.timezone) : null;
    input.repository.requireActiveAgent(context.person.personRef, agentRef);
    let record = input.repository.getHomeChat(context.person.personRef, agentRef);
    if (!record) {
      if (!timeZone) {
        throw invalidRequest("首次打开 Chat 需要提供有效时区。");
      }
      record = input.repository.ensureHomeChat({
        personRef: context.person.personRef,
        agentRef,
        timezone: timeZone,
        localDate: localDateForTimeZone(now(), timeZone)
      });
    }
    return homeChatStreamResponseSchema.parse({
      protocolVersion: CHAT_WORK_PROTOCOL_VERSION,
      ...record
    });
  });

  app.get("/api/v1/work-conversations", async (request) => {
    const context = requireEntryRequest(request, input.entryAuthenticator, "personal");
    const query = parseRequest(
      workListQuerySchema,
      request.query,
      "Work 查询参数不正确。"
    );
    const agentRef = selectedAgentRef(query.agentRef, context.agent?.agentRef);
    return workConversationListResponseSchema.parse({
      protocolVersion: CHAT_WORK_PROTOCOL_VERSION,
      conversations: input.repository.listWorkConversations(
        context.person.personRef,
        agentRef
      )
    });
  });

  app.post("/api/v1/work-conversations", async (request, reply) => {
    const context = requireEntryRequest(request, input.entryAuthenticator, "personal");
    const command = parseRequest(
      createWorkConversationRequestSchema,
      request.body,
      "Work 标题、目标或协议版本不正确。"
    );
    const conversation = input.repository.createWorkConversation({
      personRef: context.person.personRef,
      agentRef: command.agentRef,
      title: command.title,
      goal: command.goal
    });
    return reply.code(201).send(createWorkConversationResponseSchema.parse({
      protocolVersion: CHAT_WORK_PROTOCOL_VERSION,
      conversation
    }));
  });

  app.post(
    "/api/v1/work-conversations/:workRef/execution-links",
    async (request, reply) => {
      const context = requireEntryRequest(
        request,
        input.entryAuthenticator,
        "personal"
      );
      const params = parseRequest(
        executionLinkParamsSchema,
        request.params,
        "Work 编号不正确。"
      );
      const command = parseRequest(
        createExecutionLinkRequestSchema,
        request.body,
        "执行链接请求不正确。"
      );
      const agentRef = input.repository.resolveExecutionWorkAgent(
        context.person.personRef,
        params.workRef
      );
      const link = await executionLinks().create({
        personRef: context.person.personRef,
        familyRef: context.family.familyRef,
        entrySessionRef: context.entrySessionRef,
        agentRef,
        workConversationRef: params.workRef,
        command
      });
      return reply.code(201).send(createExecutionLinkResponseSchema.parse({
        protocolVersion: CHAT_WORK_PROTOCOL_VERSION,
        link
      }));
    }
  );

  app.get(
    "/api/v1/work-conversations/:workRef/execution-links",
    async (request) => {
      const context = requireEntryRequest(
        request,
        input.entryAuthenticator,
        "personal"
      );
      const params = parseRequest(
        executionLinkParamsSchema,
        request.params,
        "Work 编号不正确。"
      );
      const agentRef = input.repository.resolveExecutionWorkAgent(
        context.person.personRef,
        params.workRef
      );
      return executionLinkListResponseSchema.parse({
        protocolVersion: CHAT_WORK_PROTOCOL_VERSION,
        links: executionLinks().list({
          personRef: context.person.personRef,
          agentRef,
          workConversationRef: params.workRef
        })
      });
    }
  );

  app.delete(
    "/api/v1/work-conversations/:workRef/execution-links/:linkRef",
    async (request) => {
      const context = requireEntryRequest(
        request,
        input.entryAuthenticator,
        "personal"
      );
      const params = parseRequest(
        executionLinkParamsSchema.required({ linkRef: true }),
        request.params,
        "执行链接编号不正确。"
      );
      const agentRef = input.repository.resolveExecutionWorkAgent(
        context.person.personRef,
        params.workRef
      );
      return createExecutionLinkResponseSchema.parse({
        protocolVersion: CHAT_WORK_PROTOCOL_VERSION,
        link: await executionLinks().revoke({
          personRef: context.person.personRef,
          familyRef: context.family.familyRef,
          entrySessionRef: context.entrySessionRef,
          agentRef,
          workConversationRef: params.workRef,
          linkRef: params.linkRef
        })
      });
    }
  );

  app.get("/api/v1/threads/:threadRef/messages", async (request) => {
    const context = requireEntryRequest(request, input.entryAuthenticator, "personal");
    const params = parseRequest(
      threadParamsSchema,
      request.params,
      "Thread 编号不正确。"
    );
    const query = parseRequest(
      threadMessagesQuerySchema,
      request.query,
      "消息分页参数不正确。"
    );
    const page = input.repository.listThreadMessages({
      personRef: context.person.personRef,
      agentRef: input.repository.resolveThreadAgent({
        personRef: context.person.personRef,
        entryAudience: "personal",
        threadRef: params.threadRef
      }),
      entryAudience: "personal",
      threadRef: params.threadRef,
      ...(query.beforeSequence === undefined
        ? {}
        : { beforeSequence: query.beforeSequence }),
      ...(query.limit === undefined ? {} : { limit: query.limit })
    });
    return threadMessageListResponseSchema.parse({
      protocolVersion: CHAT_WORK_PROTOCOL_VERSION,
      ...page
    });
  });

  app.post("/api/v1/threads/:threadRef/messages", async (request, reply) => {
    const context = requireEntryRequest(request, input.entryAuthenticator, "personal");
    const params = parseRequest(
      threadParamsSchema,
      request.params,
      "Thread 编号不正确。"
    );
    const command = parseRequest(
      sendThreadMessageRequestSchema,
      request.body,
      "消息内容或协议版本不正确。"
    );
    const result = await input.messageService.sendPersonMessage({
      personRef: context.person.personRef,
      attachmentFamilyRef: context.family.familyRef,
      deviceRef: context.device.deviceRef,
      threadRef: params.threadRef,
      clientMessageId: command.clientMessageId,
      content: command.content,
      attachmentRefs: command.attachmentRefs,
      occurredAt: command.occurredAt
    });
    return reply.code(201).send(sendThreadMessageResponseSchema.parse({
      protocolVersion: CHAT_WORK_PROTOCOL_VERSION,
      message: result.message
    }));
  });

  app.post("/api/v1/chat/work-conversions", async (request, reply) => {
    const context = requireEntryRequest(request, input.entryAuthenticator, "personal");
    const command = parseRequest(
      createWorkFromChatRequestSchema,
      request.body,
      "Chat 转 Work 请求或协议版本不正确。"
    );
    const result = input.repository.createWorkFromChat({
      personRef: context.person.personRef,
      ...(command.commandKey === undefined ? {} : {commandKey:command.commandKey}),
      title: command.title,
      goal: command.goal,
      source: command.source,
      decisions: command.decisions,
      openQuestions: command.openQuestions
    });
    return reply.code(201).send(createWorkFromChatResponseSchema.parse({
      protocolVersion: CHAT_WORK_PROTOCOL_VERSION,
      ...result
    }));
  });

  app.get(
    "/api/v1/work-conversations/:workConversationRef/progress",
    async (request) => {
      const context = requireEntryRequest(request, input.entryAuthenticator, "personal");
      const params = parseRequest(
        workProgressParamsSchema,
        request.params,
        "Work 编号不正确。"
      );
      const snapshot = input.repository.getWorkProgressSnapshot(
        context.person.personRef,
        params.workConversationRef
      );
      if (!snapshot) throw workProgressNotFound();
      return workProgressSnapshotResponseSchema.parse({
        protocolVersion: CHAT_WORK_PROTOCOL_VERSION,
        snapshot
      });
    }
  );
}

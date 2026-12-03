import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  attachmentChunkResponseSchema,
  attachmentCompleteRequestSchema,
  attachmentCompleteResponseSchema,
  attachmentPublicMetadataSchema,
  attachmentUploadCreateRequestSchema,
  attachmentUploadCreateResponseSchema,
  chatWorkConversionSchema,
  createWorkConversationRequestSchema,
  createWorkConversationResponseSchema,
  createWorkFromChatRequestSchema,
  createWorkFromChatResponseSchema,
  dailyEpisodeSchema,
  homeChatStreamResponseSchema,
  sendThreadMessageRequestSchema,
  sendThreadMessageResponseSchema,
  threadMessageListResponseSchema,
  threadMessageSchema,
  workConversationListResponseSchema,
  workConversationSchema,
  workProgressSnapshotResponseSchema
} from "../src/index.js";

function fixture(name: string): unknown {
  const path = fileURLToPath(new URL(`../fixtures/chat-work/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("Chat / Work protocol v1 read models", () => {
  it("accepts canonical read-model fixtures", () => {
    expect(homeChatStreamResponseSchema.parse(fixture("home-chat-response.json"))).toBeTruthy();
    expect(workConversationListResponseSchema.parse(fixture("work-list-response.json"))).toBeTruthy();
    expect(
      threadMessageListResponseSchema.parse(fixture("thread-message-list-response.json"))
    ).toBeTruthy();
  });

  it("requires an Agent reference on Home Chat and Work resources", () => {
    const homeChat = fixture("home-chat-response.json") as { chat: Record<string, unknown> };
    const workList = fixture("work-list-response.json") as {
      conversations: Array<Record<string, unknown>>;
    };
    const { agentRef: homeAgentRef, ...chatWithoutAgent } = homeChat.chat;
    const { agentRef: workAgentRef, ...workWithoutAgent } = workList.conversations[0] ?? {};

    expect(homeAgentRef).toBe("agent:personal-assistant");
    expect(workAgentRef).toBe("agent:personal-assistant");
    expect(homeChatStreamResponseSchema.safeParse({ ...homeChat, chat: chatWithoutAgent }).success).toBe(
      false
    );
    expect(workConversationSchema.safeParse(workWithoutAgent).success).toBe(false);
  });

  it("keeps the current Episode consistent with the Home Chat", () => {
    const response = fixture("home-chat-response.json") as {
      chat: Record<string, unknown>;
      currentEpisode: Record<string, unknown>;
    };
    expect(
      homeChatStreamResponseSchema.safeParse({
        ...response,
        currentEpisode: {
          ...response.currentEpisode,
          threadRef: "thread:another-chat"
        }
      }).success
    ).toBe(false);
  });

  it("requires message pages to belong to one thread in sequence order", () => {
    const response = fixture("thread-message-list-response.json") as {
      messages: Record<string, unknown>[];
    };
    expect(
      threadMessageListResponseSchema.safeParse({
        ...response,
        messages: [
          response.messages[0],
          {
            ...response.messages[1],
            threadSequence: 1
          }
        ]
      }).success
    ).toBe(false);
    expect(
      threadMessageListResponseSchema.safeParse({
        ...response,
        messages: [
          response.messages[0],
          {
            ...response.messages[1],
            threadRef: "thread:another-chat"
          }
        ]
      }).success
    ).toBe(false);
  });
});

describe("Chat / Work protocol v1 commands", () => {
  const sendMessage = {
    protocolVersion: 1,
    clientMessageId: "web-chat-0003",
    occurredAt: "2026-07-23T08:03:00.000Z",
    content: {
      type: "text",
      text: "开始实现这个 Work。",
      language: "zh-CN"
    }
  } as const;

  it("accepts canonical command and progress fixtures", () => {
    expect(
      createWorkConversationRequestSchema.parse(fixture("create-work-request.json"))
    ).toBeTruthy();
    expect(
      createWorkFromChatRequestSchema.parse(fixture("create-work-from-chat-request.json"))
    ).toBeTruthy();
    expect(workProgressSnapshotResponseSchema.parse(fixture("work-progress-response.json"))).toBeTruthy();
    expect(sendThreadMessageRequestSchema.parse(sendMessage)).toEqual({
      ...sendMessage,
      attachmentRefs: []
    });
  });

  it("requires an Agent reference when creating Work", () => {
    const request = fixture("create-work-request.json") as Record<string, unknown>;
    const { agentRef, ...withoutAgent } = request;

    expect(agentRef).toBe("agent:personal-assistant");
    expect(createWorkConversationRequestSchema.safeParse(withoutAgent).success).toBe(false);
  });

  it("preserves message text exactly and rejects padded client message IDs", () => {
    const messageWithMeaningfulWhitespace = {
      ...sendMessage,
      content: {
        ...sendMessage.content,
        text: "  保留原始空格。  "
      }
    } as const;

    expect(
      sendThreadMessageRequestSchema.parse(messageWithMeaningfulWhitespace).content.text
    ).toBe("  保留原始空格。  ");
    expect(
      sendThreadMessageRequestSchema.safeParse({
        ...sendMessage,
        clientMessageId: " web-chat-0003 "
      }).success
    ).toBe(false);
  });

  it("accepts verified attachment metadata and bounded resumable upload envelopes", () => {
    const attachment = {
      attachmentRef: "attachment:018f47a2-1f10-7a3d-8c2d-61f369284f19",
      fileName: "report.pdf",
      mediaType: "application/pdf",
      sizeBytes: 1234,
      sha256: "a".repeat(64),
      downloadUrl:
        "/api/v1/attachments/attachment%3A018f47a2-1f10-7a3d-8c2d-61f369284f19"
    };

    expect(attachmentPublicMetadataSchema.parse(attachment)).toEqual(attachment);
    expect(attachmentUploadCreateRequestSchema.parse({
      protocolVersion: 1,
      fileName: "report.pdf",
      mediaType: "application/pdf",
      sizeBytes: 1234
    })).toBeTruthy();
    expect(attachmentUploadCreateResponseSchema.parse({
      protocolVersion: 1,
      attachmentRef: attachment.attachmentRef,
      chunkBytes: 8388608,
      chunkCount: 1,
      receivedChunkIndexes: [],
      expiresAt: "2026-07-30T08:03:00.000Z"
    })).toBeTruthy();
    expect(attachmentChunkResponseSchema.parse({
      protocolVersion: 1,
      attachmentRef: attachment.attachmentRef,
      chunkIndex: 0,
      receivedBytes: 1234,
      sha256: "b".repeat(64),
      replayed: false
    })).toBeTruthy();
    expect(attachmentCompleteRequestSchema.parse({
      protocolVersion: 1,
      sha256: attachment.sha256,
      chunkCount: 1
    })).toBeTruthy();
    expect(attachmentCompleteResponseSchema.parse({
      protocolVersion: 1,
      attachment
    })).toBeTruthy();
  });

  it("allows attachment-only commands but rejects an empty message body", () => {
    const attachmentRef =
      "attachment:018f47a2-1f10-7a3d-8c2d-61f369284f19";

    expect(sendThreadMessageRequestSchema.safeParse({
      ...sendMessage,
      content: { type: "text", text: "" },
      attachmentRefs: [attachmentRef]
    }).success).toBe(true);
    expect(sendThreadMessageRequestSchema.safeParse({
      ...sendMessage,
      content: { type: "text", text: "   " },
      attachmentRefs: []
    }).success).toBe(false);
    expect(sendThreadMessageRequestSchema.safeParse({
      ...sendMessage,
      attachmentRefs: [attachmentRef, attachmentRef]
    }).success).toBe(false);
    expect(sendThreadMessageRequestSchema.safeParse({
      ...sendMessage,
      attachmentRefs: Array.from(
        { length: 11 },
        (_, index) => `attachment:file-${index}`
      )
    }).success).toBe(false);
  });

  it("allows attachment-only stored messages and defaults old messages to no attachments", () => {
    const response = fixture("thread-message-list-response.json") as {
      messages: Record<string, unknown>[];
    };
    const message = response.messages[0]!;
    expect(threadMessageSchema.parse(message).attachments).toEqual([]);
    expect(threadMessageSchema.safeParse({
      ...message,
      content: { type: "text", text: "" },
      attachments: [{
        attachmentRef: "attachment:018f47a2-1f10-7a3d-8c2d-61f369284f19",
        fileName: "report.pdf",
        mediaType: "application/pdf",
        sizeBytes: 1234,
        sha256: "a".repeat(64),
        downloadUrl:
          "/api/v1/attachments/attachment%3A018f47a2-1f10-7a3d-8c2d-61f369284f19"
      }]
    }).success).toBe(true);
    expect(threadMessageSchema.safeParse({
      ...message,
      content: { type: "text", text: " " },
      attachments: []
    }).success).toBe(false);
  });

  it("accepts canonical response envelopes", () => {
    const workList = fixture("work-list-response.json") as {
      conversations: Record<string, unknown>[];
    };
    const messageList = fixture("thread-message-list-response.json") as {
      messages: Record<string, unknown>[];
    };
    const conversionRequest = fixture("create-work-from-chat-request.json") as {
      source: {
        homeChatStreamRef: string;
        dailyEpisodeRef: string | null;
        messageRefs: string[];
      };
    };
    const conversion = {
      conversionRef: "chat-work-conversion:alice-0001",
      homeChatStreamRef: conversionRequest.source.homeChatStreamRef,
      dailyEpisodeRef: conversionRequest.source.dailyEpisodeRef,
      sourceMessageRefs: conversionRequest.source.messageRefs,
      workConversationRef: "work:family-ai-platform",
      createdAt: "2026-07-23T10:05:00.000Z"
    };

    expect(
      createWorkConversationResponseSchema.parse({
        protocolVersion: 1,
        conversation: workList.conversations[0]
      })
    ).toBeTruthy();
    expect(
      sendThreadMessageResponseSchema.parse({
        protocolVersion: 1,
        message: messageList.messages[0]
      })
    ).toBeTruthy();
    expect(chatWorkConversionSchema.parse(conversion)).toEqual(conversion);
    expect(
      createWorkFromChatResponseSchema.parse({
        protocolVersion: 1,
        conversation: workList.conversations[0],
        conversion
      })
    ).toBeTruthy();
  });

  it.each([
    ["personRef", "person:alice"],
    ["deviceRef", "device:web-alice"]
  ])("rejects trusted identity field %s in a Work command", (field, value) => {
    const request = fixture("create-work-request.json") as Record<string, unknown>;
    expect(createWorkConversationRequestSchema.safeParse({ ...request, [field]: value }).success).toBe(
      false
    );
  });

  it.each([
    ["personRef", "person:alice"],
    ["agentRef", "agent:personal-assistant"],
    ["providerProfileRef", "provider-profile:fake-local"],
    ["deviceRef", "device:web-alice"],
    ["connectionRef", "connection:web-20260723"],
    ["origin", { deviceRef: "device:web-alice" }]
  ])("rejects trusted identity or origin field %s in a message command", (field, value) => {
    expect(sendThreadMessageRequestSchema.safeParse({ ...sendMessage, [field]: value }).success).toBe(
      false
    );
  });

  it("rejects unsupported versions and unknown private fields", () => {
    const request = fixture("create-work-request.json") as Record<string, unknown>;
    expect(createWorkConversationRequestSchema.safeParse({ ...request, protocolVersion: 2 }).success).toBe(
      false
    );
    expect(createWorkConversationRequestSchema.safeParse({ ...request, databaseId: 42 }).success).toBe(
      false
    );
  });

  it("requires unique source message references for Chat to Work", () => {
    const request = fixture("create-work-from-chat-request.json") as {
      source: Record<string, unknown>;
    };
    expect(
      createWorkFromChatRequestSchema.safeParse({
        ...request,
        source: {
          ...request.source,
          messageRefs: ["message:chat-0001", "message:chat-0001"]
        }
      }).success
    ).toBe(false);
  });

  it("keeps conversion records unique and aligned with the returned Work", () => {
    const workList = fixture("work-list-response.json") as {
      conversations: Record<string, unknown>[];
    };
    const request = fixture("create-work-from-chat-request.json") as {
      source: {
        homeChatStreamRef: string;
        dailyEpisodeRef: string | null;
        messageRefs: string[];
      };
    };
    const conversion = {
      conversionRef: "chat-work-conversion:alice-0002",
      homeChatStreamRef: request.source.homeChatStreamRef,
      dailyEpisodeRef: request.source.dailyEpisodeRef,
      sourceMessageRefs: request.source.messageRefs,
      workConversationRef: "work:family-ai-platform",
      createdAt: "2026-07-23T10:06:00.000Z"
    };

    expect(
      chatWorkConversionSchema.safeParse({
        ...conversion,
        sourceMessageRefs: ["message:chat-0001", "message:chat-0001"]
      }).success
    ).toBe(false);
    expect(
      createWorkFromChatResponseSchema.safeParse({
        protocolVersion: 1,
        conversation: workList.conversations[0],
        conversion: {
          ...conversion,
          workConversationRef: "work:another-conversation"
        }
      }).success
    ).toBe(false);
  });
});

describe("Chat / Work protocol v1 cross-field invariants", () => {
  it("keeps open and archived Episode fields consistent", () => {
    const response = fixture("home-chat-response.json") as {
      currentEpisode: Record<string, unknown>;
    };
    const episode = response.currentEpisode;
    expect(
      dailyEpisodeSchema.safeParse({
        ...episode,
        endedAt: "2026-07-23T23:00:00.000Z"
      }).success
    ).toBe(false);
    expect(
      dailyEpisodeSchema.safeParse({
        ...episode,
        archiveStatus: "archived",
        archiveVersion: 1,
        endedAt: null
      }).success
    ).toBe(false);
  });

  it("keeps archived Work fields consistent", () => {
    const response = fixture("work-list-response.json") as {
      conversations: Record<string, unknown>[];
    };
    const active = response.conversations[0];
    expect(
      workConversationSchema.safeParse({
        ...active,
        status: "archived",
        archivedAt: null
      }).success
    ).toBe(false);
    expect(
      workConversationSchema.safeParse({
        ...active,
        archivedAt: "2026-07-23T12:00:00.000Z"
      }).success
    ).toBe(false);
  });

  it("requires a device origin for Person messages", () => {
    const response = fixture("thread-message-list-response.json") as {
      messages: Record<string, unknown>[];
    };
    const message = response.messages[0];
    const origin = message.origin as Record<string, unknown>;
    expect(
      threadMessageSchema.safeParse({
        ...message,
        origin: {
          ...origin,
          deviceRef: null
        }
      }).success
    ).toBe(false);
  });

  it("requires Provider traceability for Assistant and Agent messages", () => {
    const response = fixture("thread-message-list-response.json") as {
      messages: Record<string, unknown>[];
    };
    const assistantMessage = response.messages[1];
    const assistantActor = assistantMessage.actor as Record<string, unknown>;
    const { providerProfileRef, ...assistantWithoutProvider } = assistantActor;

    expect(providerProfileRef).toBe("provider-profile:fake-local");
    expect(
      threadMessageSchema.safeParse({
        ...assistantMessage,
        actor: assistantWithoutProvider
      }).success
    ).toBe(false);
    expect(
      threadMessageSchema.safeParse({
        ...assistantMessage,
        actor: {
          type: "agent",
          agentRef: "agent:work-executor",
          providerProfileRef: "provider-profile:fake-local"
        }
      }).success
    ).toBe(true);
    expect(
      threadMessageSchema.safeParse({
        ...assistantMessage,
        actor: {
          type: "agent",
          agentRef: "agent:work-executor"
        }
      }).success
    ).toBe(false);
  });

  it("requires the system audience for System messages", () => {
    const response = fixture("thread-message-list-response.json") as {
      messages: Record<string, unknown>[];
    };
    const message = response.messages[1];
    expect(
      threadMessageSchema.safeParse({
        ...message,
        actor: {
          type: "system",
          systemRef: "system:daily-archive"
        },
        origin: {
          deviceRef: null,
          connectionRef: null,
          entryAudience: "personal"
        }
      }).success
    ).toBe(false);
  });
});

 it('pairs optional upload command identity with a whole-file digest and retains legacy uploads',()=>{
   const base={protocolVersion:1,fileName:'synthetic.txt',mediaType:'text/plain',sizeBytes:8};
   expect(attachmentUploadCreateRequestSchema.safeParse(base).success).toBe(true);
   expect(attachmentUploadCreateRequestSchema.safeParse({...base,commandKey:'stable-key',expectedSha256:'a'.repeat(64)}).success).toBe(true);
   for(const bad of [{...base,commandKey:'stable-key'},{...base,expectedSha256:'a'.repeat(64)},{...base,commandKey:'',expectedSha256:'a'.repeat(64)},{...base,commandKey:'x'.repeat(201),expectedSha256:'a'.repeat(64)},{...base,commandKey:'stable-key',expectedSha256:'A'.repeat(64)},{...base,commandKey:'stable-key',expectedSha256:'a'.repeat(64),owner:'forged'}]) expect(attachmentUploadCreateRequestSchema.safeParse(bad).success).toBe(false);
 });

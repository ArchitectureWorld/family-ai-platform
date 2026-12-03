import { z } from "zod";
import { CHAT_WORK_PROTOCOL_VERSION } from "./chatWork.js";

const protocolVersionSchema = z.literal(CHAT_WORK_PROTOCOL_VERSION);
const timestampSchema = z.string().datetime({ offset: true });
const displayNameSchema = z.string().trim().min(1).max(80);

function refSchema(prefix: string) {
  return z.string().regex(new RegExp(`^${prefix}:[a-z0-9][a-z0-9._:-]{1,126}$`));
}

const personRefSchema = refSchema("person");
const assignmentRefSchema = refSchema("assignment");
export const agentRefSchema = refSchema("agent");
export const providerProfileRefSchema = refSchema("provider-profile");

export const agentRuntimeStatusSchema = z.enum(["idle", "working", "problem"]);

const agentStatusLabelSchema = z.enum(["空闲", "工作中", "有问题"]);
const publicProblemSchema = z
  .enum([
    "Agent 尚未配置。",
    "Agent 当前无法连接。",
    "Agent 状态尚未初始化。",
    "Agent 任务执行超时。",
    "Agent 最近一次调用失败。"
  ])
  .nullable();

export const agentHealthStatusSchema = z.enum(["online", "degraded", "offline", "unknown"]);
export const recentAgentInvocationSchema = z.object({
  status: z.enum(["none", "succeeded", "failed"]),
  completedAt: timestampSchema.nullable(),
  errorCode: z.enum(["PROVIDER_TIMEOUT", "PROVIDER_UNAVAILABLE", "PROVIDER_RESPONSE_INVALID", "PROVIDER_CANCELLED", "PROVIDER_SESSION_NOT_FOUND"]).nullable(),
  publicError: z.enum(["调用超时。", "调用暂不可用。", "调用结果无效。", "调用已取消。", "调用会话已失效。", "最近一次调用失败。"]).nullable(),
  source: z.literal("gateway_invocation_history")
}).strict().refine(value => {
  if (value.status === "none") return value.completedAt === null && value.errorCode === null && value.publicError === null;
  if (value.completedAt === null) return false;
  if (value.status === "succeeded") return value.errorCode === null && value.publicError === null;
  const errors = { PROVIDER_TIMEOUT: "调用超时。", PROVIDER_UNAVAILABLE: "调用暂不可用。", PROVIDER_RESPONSE_INVALID: "调用结果无效。", PROVIDER_CANCELLED: "调用已取消。", PROVIDER_SESSION_NOT_FOUND: "调用会话已失效。" };
  return value.publicError === (value.errorCode === null ? "最近一次调用失败。" : errors[value.errorCode]);
}, { message: "Invocation evidence must match its outcome" });

export const recentAgentFailureSchema = z.object({
  completedAt: timestampSchema,
  errorCode: z.enum(["PROVIDER_TIMEOUT", "PROVIDER_UNAVAILABLE", "PROVIDER_RESPONSE_INVALID", "PROVIDER_CANCELLED", "PROVIDER_SESSION_NOT_FOUND"]).nullable(),
  publicError: z.enum(["调用超时。", "调用暂不可用。", "调用结果无效。", "调用已取消。", "调用会话已失效。", "最近一次调用失败。"]),
  source: z.literal("gateway_invocation_history")
}).strict().refine(value => recentAgentInvocationSchema.safeParse({ ...value, status: "failed" }).success);

export const agentCatalogItemSchema = z
  .object({
    agentRef: agentRefSchema,
    displayName: displayNameSchema,
    status: agentRuntimeStatusSchema,
    statusLabel: agentStatusLabelSchema,
    activeTurnCount: z.number().int().nonnegative(),
    lastCheckedAt: timestampSchema,
    publicProblem: publicProblemSchema,
    healthStatus: agentHealthStatusSchema.optional(),
    healthCheckedAt: timestampSchema.nullable().optional(),
    recentInvocation: recentAgentInvocationSchema.optional(),
    lastFailure: recentAgentFailureSchema.nullable().optional()
  })
  .strict();

export const mountedAgentSchema = z
  .object({
    assignmentRef: assignmentRefSchema,
    agentRef: agentRefSchema,
    displayName: displayNameSchema,
    providerProfileRef: providerProfileRefSchema,
    isDefault: z.boolean(),
    status: agentRuntimeStatusSchema,
    statusLabel: agentStatusLabelSchema
  })
  .strict();

export const adminAgentCatalogResponseSchema = z
  .object({
    protocolVersion: protocolVersionSchema,
    agents: z.array(agentCatalogItemSchema).max(500)
  })
  .strict();

const memberAgentMountsResponseBaseSchema = z
  .object({
    protocolVersion: protocolVersionSchema,
    personRef: personRefSchema,
    defaultAgentRef: agentRefSchema.nullable(),
    mountedAgents: z.array(mountedAgentSchema).max(100)
  })
  .strict();

function validateMountedAgentSelection(
  value: z.infer<typeof memberAgentMountsResponseBaseSchema>,
  context: z.RefinementCtx
) {
  const seenAgentRefs = new Set<string>();
  for (const [index, mountedAgent] of value.mountedAgents.entries()) {
    if (seenAgentRefs.has(mountedAgent.agentRef)) {
      context.addIssue({
        code: "custom",
        path: ["mountedAgents", index, "agentRef"],
        message: "mountedAgents must not contain duplicate Agent references"
      });
    }
    seenAgentRefs.add(mountedAgent.agentRef);
  }

  const defaultMounts = value.mountedAgents.filter((mountedAgent) => mountedAgent.isDefault);
  if (value.defaultAgentRef === null) {
    if (defaultMounts.length !== 0) {
      context.addIssue({
        code: "custom",
        path: ["mountedAgents"],
        message: "a member without a defaultAgentRef must not mark a mounted Agent as default"
      });
    }
    return;
  }

  const matchingMounts = value.mountedAgents.filter(
    (mountedAgent) => mountedAgent.agentRef === value.defaultAgentRef
  );
  if (
    matchingMounts.length !== 1 ||
    !matchingMounts[0]?.isDefault ||
    defaultMounts.length !== 1
  ) {
    context.addIssue({
      code: "custom",
      path: ["defaultAgentRef"],
      message: "defaultAgentRef must identify the only mounted default Agent"
    });
  }
}

export const memberAgentMountsResponseSchema = memberAgentMountsResponseBaseSchema.superRefine(
  validateMountedAgentSelection
);

export const mountMemberAgentRequestSchema = z
  .object({
    agentRef: agentRefSchema
  })
  .strict();

export const setDefaultAgentRequestSchema = z
  .object({
    agentRef: agentRefSchema.nullable()
  })
  .strict();

export type AgentRuntimeStatus = z.infer<typeof agentRuntimeStatusSchema>;
export type AgentCatalogItem = z.infer<typeof agentCatalogItemSchema>;
export type MountedAgent = z.infer<typeof mountedAgentSchema>;
export type AdminAgentCatalogResponse = z.infer<typeof adminAgentCatalogResponseSchema>;
export type MemberAgentMountsResponse = z.infer<typeof memberAgentMountsResponseSchema>;
export type MountMemberAgentRequest = z.infer<typeof mountMemberAgentRequestSchema>;
export type SetDefaultAgentRequest = z.infer<typeof setDefaultAgentRequestSchema>;

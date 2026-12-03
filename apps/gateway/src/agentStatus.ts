import {CHAT_INVOCATION_TOTAL_MS} from "@family-ai/provider-adapter-sdk";
import type { ProviderAdapterResolver } from "@family-ai/provider-adapter-sdk";
import { ChatWorkProviderRepository } from "./chatWorkProvider.js";
import type { GatewayDatabase } from "./database.js";

type RuntimeStatus = "active" | "disabled" | "missing";
type HealthStatus = "online" | "degraded" | "offline" | "unknown";

export interface AgentStatusInput {
  runtime: RuntimeStatus;
  health: HealthStatus;
  pending: number;
  stalePending: number;
  latestFailedAt: string | null;
  latestSucceededAt: string | null;
  checkedAt: string;
  privateError?: unknown;
  latestFailureCode?: string | null;
  healthCheckedAt?: string | null;
}

export interface AgentStatusSnapshot {
  status: "idle" | "working" | "problem";
  statusLabel: "空闲" | "工作中" | "有问题";
  activeTurnCount: number;
  lastCheckedAt: string;
  publicProblem: string | null;
  healthStatus: HealthStatus;
  healthCheckedAt: string | null;
  lastFailure: { completedAt: string; errorCode: string | null; publicError: string; source: "gateway_invocation_history" } | null;
  recentInvocation: { status: "none" | "succeeded" | "failed"; completedAt: string | null; errorCode: string | null; publicError: string | null; source: "gateway_invocation_history" };
}

const PUBLIC_PROBLEMS = {
  runtime_missing: "Agent 尚未配置。",
  health_failed: "Agent 当前无法连接。",
  health_unknown: "Agent 状态尚未初始化。",
  turn_stalled: "Agent 任务执行超时。",
} as const;

function failedAfterSuccess(input: AgentStatusInput): boolean {
  return input.latestFailedAt !== null &&
    (
      input.latestSucceededAt === null ||
      Date.parse(input.latestFailedAt) > Date.parse(input.latestSucceededAt)
    );
}

const INVOCATION_ERRORS: Record<string, string> = {
  PROVIDER_TIMEOUT: "调用超时。", PROVIDER_UNAVAILABLE: "调用暂不可用。",
  PROVIDER_RESPONSE_INVALID: "调用结果无效。", PROVIDER_CANCELLED: "调用已取消。",
  PROVIDER_SESSION_NOT_FOUND: "调用会话已失效。"
};

export function statusFor(input: AgentStatusInput): AgentStatusSnapshot {
  const failed = failedAfterSuccess(input);
  const errorCode = input.latestFailedAt && input.latestFailureCode && Object.hasOwn(INVOCATION_ERRORS, input.latestFailureCode)
    ? input.latestFailureCode : null;
  const diagnostics = {
    lastFailure: input.latestFailedAt === null ? null : {
      completedAt: input.latestFailedAt,
      errorCode,
      publicError: errorCode ? INVOCATION_ERRORS[errorCode]! : "最近一次调用失败。",
      source: "gateway_invocation_history" as const
    },
    healthStatus: input.health,
    healthCheckedAt: input.healthCheckedAt ?? null,
    recentInvocation: {
      status: failed ? "failed" as const : input.latestSucceededAt ? "succeeded" as const : "none" as const,
      completedAt: failed ? input.latestFailedAt : input.latestSucceededAt,
      errorCode: failed ? errorCode : null,
      publicError: failed ? errorCode ? INVOCATION_ERRORS[errorCode]! : "最近一次调用失败。" : null,
      source: "gateway_invocation_history" as const
    }
  };
  let problem: keyof typeof PUBLIC_PROBLEMS | null = null;
  if (input.runtime !== "active") problem = "runtime_missing";
  else if (input.health === "unknown") problem = "health_unknown";
  else if (input.health !== "online") problem = "health_failed";
  else if (input.stalePending > 0) problem = "turn_stalled";

  if (problem !== null) {
    return {
      ...diagnostics,
      status: "problem",
      statusLabel: "有问题",
      activeTurnCount: input.pending,
      lastCheckedAt: input.checkedAt,
      publicProblem: PUBLIC_PROBLEMS[problem]
    };
  }
  if (input.pending > 0) {
    return {
      ...diagnostics,
      status: "working",
      statusLabel: "工作中",
      activeTurnCount: input.pending,
      lastCheckedAt: input.checkedAt,
      publicProblem: null
    };
  }
  return {
    ...diagnostics,
    status: "idle",
    statusLabel: "空闲",
    activeTurnCount: 0,
    lastCheckedAt: input.checkedAt,
    publicProblem: null
  };
}

interface CachedHealth {
  status: HealthStatus;
  cachedAtMs: number;
}

export interface AgentStatusServiceOptions {
  now?: () => Date;
  healthCacheMs?: number;
  timeoutMs?: number;
  graceMs?: number;
}

export class AgentStatusService {
  private readonly now: () => Date;
  private readonly healthCacheMs: number;
  private readonly timeoutMs: number;
  private readonly graceMs: number;
  private readonly healthCache = new Map<string, CachedHealth>();
  private readonly turns: ChatWorkProviderRepository;

  constructor(
    private readonly db: GatewayDatabase,
    private readonly providers: ProviderAdapterResolver,
    options: AgentStatusServiceOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.healthCacheMs = options.healthCacheMs ?? 5000;
    this.timeoutMs = options.timeoutMs ?? CHAT_INVOCATION_TOTAL_MS;
    this.graceMs = options.graceMs ?? 5000;
    this.turns = new ChatWorkProviderRepository(db, this.now);
  }

  async snapshot(agentRef: string): Promise<AgentStatusSnapshot> {
    const checkedAt = this.now();
    const runtime = this.db.prepare(
      `SELECT provider_profile_ref, status
       FROM agent_runtime_bindings
       WHERE agent_ref = ?`
    ).get(agentRef) as
      | { provider_profile_ref: string; status: "active" | "disabled" }
      | undefined;
    const turns = this.turns.statusFacts(
      agentRef,
      new Date(
        checkedAt.getTime() - this.timeoutMs - this.graceMs
      ).toISOString()
    );

    const health = runtime?.status === "active"
      ? await this.healthFor(runtime.provider_profile_ref, checkedAt.getTime())
      : { status: "offline" as const, cachedAtMs: null };
    return statusFor({
      runtime: runtime?.status ?? "missing",
      health: health.status,
      healthCheckedAt: health.cachedAtMs === null ? null : new Date(health.cachedAtMs).toISOString(),
      latestFailureCode: turns.latestFailureCode ?? null,
      pending: turns.pending,
      stalePending: turns.stalePending,
      latestFailedAt: turns.latestFailedAt,
      latestSucceededAt: turns.latestSucceededAt,
      checkedAt: checkedAt.toISOString()
    });
  }

  async allSnapshots(): Promise<ReadonlyMap<string, AgentStatusSnapshot>> {
    const rows = this.db.prepare(
      "SELECT agent_ref FROM agents ORDER BY agent_ref"
    ).all() as Array<{ agent_ref: string }>;
    const snapshots = await Promise.all(rows.map(async (row) => [
      String(row.agent_ref),
      await this.snapshot(String(row.agent_ref))
    ] as const));
    return new Map(snapshots);
  }

  private async healthFor(
    providerProfileRef: string,
    checkedAtMs: number
  ): Promise<CachedHealth> {
    const cached = this.healthCache.get(providerProfileRef);
    if (
      cached !== undefined &&
      checkedAtMs >= cached.cachedAtMs &&
      checkedAtMs - cached.cachedAtMs < this.healthCacheMs
    ) {
      return cached;
    }

    let status: HealthStatus = "unknown";
    try {
      const health = await this.providers.resolve(providerProfileRef).health();
      if (health.providerProfiles.includes(providerProfileRef) && ["online", "degraded", "offline"].includes(health.status)) {
        status = health.status;
      }
    } catch {
      status = "unknown";
    }
    const observation = { status, cachedAtMs: checkedAtMs };
    this.healthCache.set(providerProfileRef, observation);
    return observation;
  }
}

# Family AI Platform 稳定总架构

- 状态：稳定基线
- 初版：2026-07-21；跨系统边界复核：2026-12-13
- 适用仓库：`ArchitectureWorld/family-ai-platform`

## 1. 产品定义

Family AI Platform（简称 Family AI）是个人 AI 生产体系的上位智能中枢。用户决定目标并授权；个人助理理解意图、拆解任务、协调执行和汇总结果；家庭管家负责家庭共同事务。Gateway 校验身份与授权并按绑定路由，不做自然语言规划。

平台唯一的服务端业务权威是：

```text
Family AI Gateway
```

Gateway 负责：

- Family / Person 与身份解析；
- 入口账号和设备绑定；
- 个人助理绑定与受控 Agent 路由；
- Chat / Work 对象与消息管理；
- 多终端同步；
- 权限、隐私和入口终端的交互能力判断（不等于生产节点能力登记）；
- Provider Adapter 调用；
- 平台任务、事件、通知和输出分发。

Hermes、Codex、OpenClaw Agent Team 等位于 Gateway 后方，不自行承担平台身份、会话和多终端状态权威。

### 1.1 系统分工

| 系统或角色 | 权威范围 | 与 Family AI 的关系 |
|---|---|---|
| Manager | 设备、Harness、Agent、软件与插件能力，资源匹配、策略版本、网络代理与版本部署 | Family AI 下级的生产资源与运行环境管理系统。Family AI 面板可作为策略管理入口，不能另存一套生效规则。节点采用同一产品，连接能力按配置启用。 |
| Tool Hub | 专项工作资产（Skill、程序、规则等）与生产软件集成（插件、Adapter、MCP）两条并列能力线 | 横向提供版本和兼容性定义；Manager 消费发布，不另立发布源。Tool Hub 不派发运行任务。 |
| AI Super Canvas | 项目画布、Workflow、编辑交互和工作语境 | 保留自身编辑与流程状态，按引用关联 Family Work；科研是 Canvas 项目类型，不是独立平台。 |
| ME-System | ME-Who 负责个人知识，ME-Brain 负责项目知识与证据 | 只按授权提供必要上下文。平台消息不是长期知识，候选须经审核；Canvas 与 Gateway 均不另建知识权威。 |
| Harness 与专业软件 | 原生会话和实际执行；业务程序掌握专项任务、依据与交付版本 | 按授权执行并回传可验证引用，不直接改写 Gateway 数据。 |
| Project Control Tower | 跨仓研发边界、决策与证据索引 | 不参与运行时授权、资源调度或任务队列。 |

### 1.2 一次工作与多次执行

`Work` 是用户持续跟进的事项；`Execution` 是一次执行；`Native Session` 是 Harness 的原生上下文；`Domain Task` 由专业业务程序定义。一个 Work 可以关联多次执行和多个原生会话，关联不等于共用主键、复制历史或转移业务权威。

目标链路：Gateway 验证入口与授权、保存用户请求 → 代理人提出结构化任务 → Gateway 在授权范围内向 Manager 请求匹配，记录所用规则和能力版本 → 受控 Harness 调用专业软件 → 校验执行回执和版本化成果，更新原 Work。独立任务可并行，同一写入目标只允许获准的写入者。断线后先对账；没有执行证据就保留未知状态，不静默换端或重复写入。

这是职责与验收要求，**不是现有 Fleet 联通声明**。现有接口、限制和验收样板见[开发交接](../development/2026-12-13-family-ai-architecture-handoff.md)。

## 2. 一个平台，一个 Gateway

第一版及可预见的家庭自部署阶段采用：

```text
1 个逻辑 Gateway
1 个物理 Gateway 实例 / 容器
1 个主要数据库
N 个终端连接
N 个 Person
N 个 Chat / Work
N 个 Agent / Provider
```

不按终端、成员、Agent 或 Provider 分裂 Gateway。

Hermes 可分别承载家庭管家与个人助理的语义处理，按角色使用不同的 Hermes 运行网关或配置。它们是角色运行环境，不是产品 Gateway；Agent Broker 也不是第二个 Chat / Work 后端。

错误方式：按入口或运行环境另建产品 Gateway。

```text
Web Gateway
Mobile Gateway
DIY Gateway
Hermes Gateway
```

正确方式（逻辑示意，非各终端与 Provider 已交付清单）：

```text
Web ───────────┐
iOS ───────────┤
HarmonyOS ─────┼── Family AI Gateway ── Provider Adapters ── Hermes / Codex / OpenClaw
DIY ───────────┤
Admin Web ─────┘
```

第一版继续使用模块化单体，不引入微服务、Kubernetes、Redis 分布式锁或多副本部署。

## 3. 单 Gateway 不等于串行系统

Gateway 必须同时处理多个连接、输入、会话、任务、Provider 调用和终端输出。

并发原则：

```text
不同 Person：并行
同一 Person 的 Chat 与不同 Work：并行
不同 Work Conversation：并行
不同执行任务：依赖和写入范围允许时并行
文件处理、通知和终端输出：并行
同一连续上下文线程的 Agent 回合：有序
```

稳定处理流程：

```text
并行接收输入
→ 服务端解析身份与权限
→ 消息 / 命令快速落库
→ 按最小一致性范围分配执行 Lane
→ 不同 Lane 并行调用 Agent / Provider
→ 同一 Lane 内有序提交上下文
→ 并行向终端推送状态和结果
```

局部串行键应对应需要连续上下文的对象，例如：

```text
chat:<home_stream_id>
work:<conversation_id>
execution:<execution_id>
```

不得对整个 Gateway 加全局串行锁。

## 4. 统一对象，而不是统一界面

所有终端共享同一套服务端对象：

```text
Family
└── Person
    ├── Identities
    ├── EntryBindings
    ├── Devices / DeviceBindings
    ├── AssistantAssignments
    ├── HomeChatStreams（按个人 Agent 隔离）
    ├── WorkConversations
    ├── 经授权的知识引用（ME-System）
    ├── Tasks
    └── Permissions
```

终端只负责差异化：

- 输入方式；
- 输出形式；
- 页面结构；
- 信息密度；
- 设备能力；
- 隐私级别；
- 交互深度。

终端不能各自维护独立身份、Chat、Conversation、记忆或任务状态。

## 5. 身份、连接、对话和记忆必须分离

稳定概念边界：

```text
Person
= 家庭成员的永久内部身份

Identity / EntryBinding
= 外部账号、手机号或凭证如何解析到 Person

Device / Connection
= 用户从哪个设备、入口或连接进入

Chat
= 个人入口下每个 Person + Agent 组合的长期日常对话流

Work Conversation
= 一个明确事项的独立工作上下文

Memory
= ME-System 权威持有的长期知识，区别于平台对话上下文

Provider Session
= Provider 侧短期连续性缓存，不是真相来源
```

手机号只用于首次认领、恢复和重新绑定，不作为永久内部主键。

客户端不得通过消息字段自行声明并决定 `person_id`。Gateway 必须依据已认证的入口凭证或设备凭证，通过 `EntryBinding` 在服务端解析 Person。

## 6. Chat / Work 双模式

### 6.1 Chat

```text
同一 Person + 已挂载的同一 Agent
至多一个有效的个人 HomeChatStream
该组合在获授权的个人终端间共享
通过 DailyEpisode 分段归档
```

Chat 负责日常、临时、轻量和连续交流。默认助理可直接进入，切换已挂载的 Agent 时必须切换对应的上下文。

### 6.2 Work

```text
一个 Person
多个 Work Conversation
每个 Conversation 对应一个具体事项
跨端长期推进
```

Work 负责项目设计、科研、文件分析、开发任务、长期讨论和需要执行 Agent 的复杂事项。

### 6.3 相互转换

Chat 转 Work 时生成结构化转换包，不复制全部 Chat 历史：

- 标题；
- 目标；
- 相关消息片段；
- 已确认结论；
- 待解决问题；
- 相关文件。

Work 回流 Chat 时只同步：

- 当前状态；
- 阶段结论；
- 未完成任务；
- 风险；
- 待用户确认项。

## 7. 原始数据与 Provider 状态

对平台会话而言，Gateway 持久化的消息、事件、摘要和结构化上下文是真相来源。不能用会话摘要推定原生执行已经成功。

```text
Platform Message / Context Store
= Source of Truth

Provider external_session_ref
= 可丢失、可重建的运行优化
```

真实 Provider Session 可能过期、截断、删除或因模型切换失效。平台必须能够依据原始消息、Context Summary 和 Active Context Capsule 重建 Provider 上下文。

## 8. 多终端策略

```text
Web
= 全功能个人工作台 + 家庭管理入口

iOS
= 第一优先个人随身入口，默认 Chat，轻量 Work，通知与现场采集

HarmonyOS
= 与 iOS 同级，第一版先保持产品一致，再逐步增强多设备接续

DIY Hardware
= 语音优先、场景化、能力受限的个人或家庭共享入口
```

DIY 设备通过统一 Gateway 接入，不直接连接 Hermes：

```text
DIY Device
→ Device / Entry Resolve
→ Chat or Work
→ Personal Assistant
→ Terminal Output Adapter
```

## 9. Gateway Foundation 与后续演进

已经合入 `main` 的 Gateway Foundation 提供：

- Node / TypeScript workspace 基线；
- `contracts`；
- `provider-adapter-sdk`；
- Fastify Gateway；
- SQLite migration；
- 设备 Token Hash 认证；
- Conversation / Message 基础能力；
- Provider Session 持久化；
- 授权、幂等、事务和重启恢复；
- Docker 本机安全边界和一键验收。

Foundation 是技术内核，其早期对象：

```text
members
devices
member_agent_bindings
conversations
```

属于第一阶段验证模型，不等同于正式的 Family / Person / Identity / EntryBinding / Chat / Work 领域模型。

现有主线已在 Foundation 之上实现 Family / Person、双入口、Chat / Work、事件与同步、Member Web，以及可配置的 Agent Broker；源码能力不自动等于生产可用。

## 10. 终端开发依赖顺序

以下是依赖顺序，不是当前待办清单：

```text
Foundation Hardening
→ Family / Person / Identity / EntryBinding / Device / AssistantAssignment
→ HomeChatStream / DailyEpisode / WorkConversation
→ 并行输入输出与异步事件骨架
→ Web 参考入口与最小管理能力
→ iOS
→ HarmonyOS
→ DIY
```

下一阶段仍应坚持最小闭环，不同时展开所有子系统。

## 11. 第一版明确不做

- 多 Gateway 副本和高可用集群；
- 微服务拆分；
- Kafka 等消息基础设施；
- 高级声纹和自动多人识别；
- 完整知识图谱；
- 多 Agent 可视化编排；
- 完整离线 Agent；
- 公网正式部署与复杂组织级 RBAC。

## 12. 最终稳定结论

> Family AI Platform 采用单实例、模块化单体 Gateway。Gateway 是 Family AI 的身份、授权、Chat / Work、消息和用户可见状态的唯一业务权威。Gateway 对输入、读取、不同上下文、任务执行、Provider 调用和终端输出进行并发处理，仅在同一个需要连续上下文的 Chat Stream、Work Conversation 或执行资源内部保持有序。平台统一的是身份、状态和领域对象，终端差异化的是交互方式与输出能力。

# Family AI Platform 架构文档

本目录是 `family-ai-platform` 后续开发的**唯一权威架构入口**。跨仓关系遵循 Project Control Tower 的分工；本仓接口是否存在看源码，是否已启用看相应环境的验收记录。

## 文档层级

1. [`00-family-ai-platform-stable-architecture.md`](./00-family-ai-platform-stable-architecture.md)：当前稳定总架构与系统边界；
2. [`01-identity-and-binding.md`](./01-identity-and-binding.md)：Family、Person、Identity、EntryBinding、Device 与 AssistantAssignment；
3. [`01a-family-manager-and-dual-entry.md`](./01a-family-manager-and-dual-entry.md)：家庭管家、FamilyManagerAssignment，以及同一 Person / Device 上的 Admin / Personal 双入口；
4. [`02-chat-work-domain.md`](./02-chat-work-domain.md)：Chat / Work 双模型、归档、转换和上下文边界；
5. [`03-single-gateway-concurrency.md`](./03-single-gateway-concurrency.md)：单 Gateway、并行输入输出和局部有序执行；
6. [`04-multi-terminal-strategy.md`](./04-multi-terminal-strategy.md)：Web、iOS、HarmonyOS 与 DIY 的 1+N 多终端策略。

## 文档权威性

- 本目录记录已经确认并稳定的架构结论；
- `01a` 是对 `01` 中“个人助理分配”边界的正式补充：家庭管理必须读取 FamilyManagerAssignment，不能复用 Person 的 AssistantAssignment；
- `docs/reviews/` 记录阶段性 Review、风险和建议，不直接替代本目录；
- `docs/archive/` 保存讨论过程中形成的原始文档，不作为新开发的直接实现规格；
- Foundation 设计、实现计划和验收记录继续保留在原有 `docs/superpowers/`、`docs/development/` 与 `docs/acceptance/` 目录。

## 当前开发基线

[2026-12-13 架构交接](../development/2026-12-13-family-ai-architecture-handoff.md)区分源码、待验证的资源调度和验收条件。

- 已有：单 Gateway、SQLite、Family / Person、双入口、按 Agent 隔离的个人 Chat / Work、Provider Adapter、Agent Broker、可选 Canvas 执行链接与联邦接口。
- 目标：个人工作台统一呈现聊天、Canvas 项目和 ME 知识；Manager 按授权匹配生产资源，执行结果回到原 Work。
- 不混用：Foundation 的 `members / devices / conversations` 仅是早期模型，不能替代正式身份和 Chat / Work 对象。Agent 目录、联邦探测和执行链接不是生产设备清单、任务回执或验收结论。

## 开发规则

开始任何新的功能分支前，必须：

1. 从最新 `main` 创建独立分支；
2. 明确变更对应本目录中的哪一项架构；
3. 发现冲突时先更新架构文档并完成 Review，再修改代码；
4. 不为未来不确定的集群化、微服务或复杂权限提前引入基础设施；
5. 第一版继续采用单 Gateway、单数据库、模块化单体。

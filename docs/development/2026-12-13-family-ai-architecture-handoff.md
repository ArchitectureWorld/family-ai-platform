# Family AI 架构复核与开发交接 · 2026-12-13

- 复核基线：本仓 `main` 的 `54572e8c9f6823315212b3c78e63a349f684e1e0`，含统一工作台变更 #42。变更仅涉及文档，以[稳定架构](../architecture/README.md)为准。
- 结论：现有 Gateway 可以沿用。把工作台、Agent 调用和生产资源调度混为一体，会把“已打开画板”或“助理已回复”误判为“生产任务已完成”。

## 从入口追到执行边界

| 核对点 | 当前源码能证明什么 | 不能据此认定 |
|---|---|---|
| [工作台](../../deploy/family-workbench/shell.mjs)与[个人页](../../apps/gateway/member-public/index.html) | 私有外壳切换个人 / 家庭管理，家居 3D 属于管理区。个人页是 Chat / Work，Work 提供超级画板操作。 | 聊天、Canvas 项目、ME 知识三入口都已接通，或管理员可读私人内容。 |
| [身份](../../apps/gateway/src/entrySessionAuth.ts)、[数据约束](../../apps/gateway/src/database.ts)与[会话](../../apps/gateway/src/chatWorkDomain.ts) | Session、绑定、设备和 audience 分别校验；V7 起有效个人流按 Person + Agent 唯一。Work 进度读取也查归属和有效挂载。 | 一个 Person 的所有 Agent 共用历史；入口设备就是执行设备。 |
| [工作链接](../../apps/gateway/src/workExecutionLinks.ts)与[路由](../../apps/gateway/src/chatWorkRoutes.ts) | 已授权的 Work 以 `family-work-to-canvas/1.1` 传递服务端摘要及选定引用；链接保存 Workflow、根 Session、深链及来源序列。未配置时接口可返回 `503 CANVAS_INTEGRATION_UNAVAILABLE`。 | 获得链接即取得项目知识权限或原生执行回执。 |
| [联邦路由](../../apps/gateway/src/federationRoutes.ts)、[范围](../../apps/gateway/src/federationRepository.ts)与[服务](../../apps/gateway/src/federationService.ts) | 外部服务限定 `canvas`、`me`；服务探测与用户授权分开。调用前复核服务、调用者上下文和 Agent。 | 在联邦接口内添加一个调用方名称就能支持 Manager，或获取 ME 的权威知识。 |
| [Provider 配置](../../apps/gateway/src/config.ts)、[适配器](../../packages/provider-adapter-sdk/src/brokerProvider.ts)与[Broker 目录](../../apps/agent-broker/src/catalog.ts) | Broker 模式调用受控的 Hermes 目标；[联邦契约](../../packages/contracts/src/federation.ts)区分 `invocationRef`、`localSessionRef` 与 `externalSessionRef`。 | 当前目录是 Manager Fleet 设备发现服务，或 Agent 调用成功就等于专业成果通过验收。 |

## 下一次联调：先验一个 Blender 任务

这是待验收的跨系统约定，不是已发布 API。复用 Gateway 现有授权和原 Work；生产资源匹配由 Manager 完成，不把个人 Agent 挂载改成设备清单。

候选关联字段：`workRef`（原事项）、`executionRef`（一次执行）、执行目标的 `deviceRef`、`capabilityRef` 与版本、`nativeSessionRef`（原生上下文）、`artifactRef` 与 `digest`（可核验成果）。应明确标注引用的来源及用途，不能将入口设备和执行设备混为一个字段。

1. **授权与匹配**：记录原 Work、授权范围、任务幂等键、匹配规则版本和所选生产设备、Harness、能力版本。联邦上下文中的 `deviceRef` 只描述入口。不得向资源匹配层传整段私人对话。
2. **执行与回流**：在获准的 Harness 启动 Blender 样板。取得对应原生会话和执行回执后，重新打开实际文件，核对来源版本、文件摘要与归属，结果在原 Work 可查。不能把 Provider 会话引用改名后充当执行回执。
3. **失败对照**：错身份或授权过期不派发；设备离线或能力版本不符不静默换端；断线后先查原执行，结果不明标为未知。同一请求重试不得重复创建 Work 或写入成果；同键内容变更应拒绝。撤销授权后，不得从缓存或历史链接取得结果。

## 交付边界

文档静态核对范围：相对链接、源码标识、职责与名称、变更文件范围。关联回归用例可从[工作台](../../deploy/family-workbench/workbench.test.mjs)、[链接服务](../../apps/gateway/test/workExecutionLinksService.test.ts)和[联邦路由](../../apps/gateway/test/federationRoutes.test.ts)进入，引用测试源码不等于本轮运行通过。

- SKIP：应用测试、类型检查、构建、Docker build、dev-up、acceptance、浏览器和真实 Provider。本轮不修改程序、配置、数据库或发布物；没有新增正式部署、跨端验收或 Fleet 联通证据。
- 回滚：仅回退本次文档提交，无需数据迁移、服务重启或设备变更。

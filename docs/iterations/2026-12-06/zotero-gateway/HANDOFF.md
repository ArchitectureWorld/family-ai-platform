# Canvas 科研项目 · 个人 Zotero 只读预览
2026-12-06 · 隔离候选，未部署、未查询真实 Zotero、未加对外 HTTP 入口。

## 交付内容
- `ResearchZoteroPanel.tsx`：科研项目内部「我的 Zotero 文献」区，只显示本人查询的文献标题和类型；区分未接入、查询中、无匹配、暂不可读取与已标示的模拟预览。无写入、同步、分享、记忆、自动上传、导入或第三方模型调用。主动点击才查询；无预加载。项目、身份或授权世代变化时按 `scopeKey` 重挂载，中止旧请求；`isCurrent` 防止仍存在的异步回复向不再选中的项目写入界面。
- `researchZotero.ts`：仅供既有私有 Fastify 组合使用的候选处理器。重新验证个人会话、当前显式科研项目归属（第一版只开放该项目 owner，家庭成人仍能查自己拥有的科研项目），仅转发长度受限的关键词，以当前原始请求调用 Zotero 私有查阅。搜索期间撤销权限则不返回已取结果；拒绝跨项目或角色伪造，不回落其他库。纯字面标题及类型投影，不传 item ID、节点、URL、账户标识、原文、摘要、笔记、附件。返回 no-store，敏感参数不进 URL，路由日志静默。
- 真实 Fastify `app.inject` 覆盖 7 组测试（两个模拟个人项目、交叉拒绝、身份与项目撤消竞态、无回退、严格输入、故障、空结果）；实际 React SSR 两个视图（未接入与标记清晰的预览）通过。没有真浏览器的交互验收。Mock actor 仅测试文件存在。

## 私有接线顺序，默认关
1. Canvas 可参考本地快照 AI-Super-Canvas `35d56da00c6150232d12d9c126a33d6c94b64a0e` 的 `apps/web/src/components/product-workbench.tsx` 中 `ProjectContentPanel` 的选中项目生命周期：其 `identity.personRef`、`project.id`、`documentGeneration` 组合决定 scope；切换或撤销权限时旧面板失效。该 SHA 是候选参考，未宣称等同部署版。禁止把私有搜索结果放入共享的总览、项目稿件、工作区保存结果、Canvas 发布或 Graph 索引。
2. 后端必须核实线上真实源码中 Canvas 个人身份如何映射到 Family `EntrySessionAuthenticator` audience `personal`，以及 owner 对当前 workflow 的源权限；不要将浏览器送的 `personRef`、项目类型或路由参数当权限；对于未实配科研标签的项目不要启用。组装 `authenticatePersonal`/ `authorizeProject` 时必须采用可信会话与项目存储。只有已验证拥有者、同一家庭、已确认为科研项目的交集才可进此操作，禁用时仍保持无注册地址。
3. 在已经审查的同源入口/私有网关后显式注册；不公开这个路径，不转发个人会话凭证到 Zotero。生产侧给浏览器的 read 闭包用既有鉴权请求机制串联这次选中项目，并遵守该机制 CSRF / Origin 规则（当前候选不自建 Cookie 入口）。不使用凭证转发容器外的 HTTP 端口。重用 Family 候选 `6c949ff` 的 `createPrivateZoteroLookup` 进行真实签名 Unix socket 状态验证；Broker 按两份独立的、经授权注册的实例身份路由，不把端口、密钥、凭证或私有资料给浏览器。网关无对应配置时功能保持关；只有已验证注册本人、私有通信链路、前端 ACL 与禁用信号后才逐账号开启。
4. 接线后测试两个授权真实会话各自从本项目访问自己的文献；负例用无权项目、人员/会话切换、撤销、坏实例。日志只记安全的状态码和成功次数，不记录关键词、标题、账号或路径，亦不回显搜索文本到项目。

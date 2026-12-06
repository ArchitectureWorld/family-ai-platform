# Family AI / Canvas · Zotero 双个人身份接线候选

## 核对
- GitHub `Family AI main` 和 `checkpoint/family-iterations-20261206` 的入口会话文件是同一 blob `27c3c4cf07030550f684e2ff3516c7c952882ebd`；checkpoint 的 FamilyDomain blob 为 `504a590c53efec2407cce3422622a816e654e08a`。两份与云端已测试源逐字相同。Checkpoint 尚无 `zoteroPrivateLookup.ts`。
- 已核候选私有 broker：`6c949ff` 已实现签名 Unix socket，并独立从 personal 会话求身份；不需要传浏览器提供的 Zotero 身份、不公开 broker。此前 Admin-YR 已存在两个隔离实例，但 Family 尚未挂载并启用功能；这里没有使用真实账号、标题、凭证或访问 Admin-YR。
- 本轮代码是隔离候选，并非生产部署或远程提交。未改 broker、Canvas 主代码、应用入口。

## 结果
- `bindResearchZotero.ts` 使用真实 EntrySessionAuthenticator；依可信项目查询复核 ownerPersonRef、familyRef、research 和 active。没有明确启用、缺少私有 lookup 则无路由。服务调用保持请求凭证在 Family 内，仅私有 broker 获得签名后的身份和限长检索。
- `researchZotero.ts` 原有后置会话和项目复查持续有效；响应仅标题/类型，no-store，不把搜索结果并入项目、图谱、模型上下文和日志。
- `binding.test.ts` 使用 Node 内置 SQLite 的最小合成架构，跑真实 Family 会话 SQL，不 mock actor；两个合成账号均只进入各自研究项目。两个反向访问、管理员入口、伪身份、混配 token、缺项目以及调用期撤销均拒绝；未配接线时 404。broker 与项目查询仍是合成边界，不宣称测过线上实例或 Canvas ACL。

## 安全接入顺序
1. 将候选两个服务源放在 Gateway 源目录，同目录将 `./gateway/entrySessionAuth.js` 改为 `./entrySessionAuth.js`。不要将 fixture 注册到应用。
2. 把 ownerPersonRef/项目类型/active 接到可信 Canvas 项目存储（不从前端字段推断），确认 Family personRef 和 Canvas owner 已做可信映射；该查询必须仅依据项目 ID，返回经过验证的归属，而不是用户传来的 grant。保留 fail-closed 和二次校验。
3. 将 6c949ff 私有桥整体审查后再接 `createPrivateZoteroLookup`。配置默认关闭，两个独立实例分别授权；保证带会话凭证的 API 受 Family 同源入口保护。请勿单独挂公开 Canvas 服务或配置默认账号。
4. Canvas 面板只挂到个人科研项目，项目切换/撤权清空；继续保持只读。上线前用两个授权合成会话和演示库做同源 UI、撤销、跨项目、断开无回落测试。两套真实授权后，只可用无命中关键词或仅状态回执验证，勿把实际标题复制到测试输出。

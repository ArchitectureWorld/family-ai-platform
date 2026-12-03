# Family AI Blender 派单｜首版验收

只做一个固定任务：在 blender-linux 的 Blender 新建 2m 立方体，另起 Blender 进程复读并核对 8 个顶点。服务不接受任何脚本、命令、输出路径、用户文件或其他机器作为任务参数。

## 操作

Family AI 隔离版管理页「派单管理」：编辑草稿 → 发布 → 观察规则版本与 Hermes 的确认版本 → 查看任务记录／选中任务高亮图谱。选择老版并「回退并发布」会发布一个新版本，旧任务保留初始规则。暂停只拦新派单和尚未开始的旧排队任务，不杀运行进程，不换机器。消息超时按同一请求 ID 查询或重试，不重复生成成果。设备心跳超过 30 秒不当作可用。

## 验证

在锁定基线 77a8e169ce4febe63c8520370a52b115661c2beb 上，用 Node 22 构建：

```sh
npm ci
npm run build:gateway
node --experimental-strip-types --test apps/gateway/test/blenderDispatch*.node-test.mjs
```

`verify-browser.mjs` 启动具有真实 Family AI Gateway 认证的临时后台和假数据，使用 Chromium 测试点击、管理员权限、规则热更新、图谱和回退。需要按环境设置 PLAYWRIGHT_MODULE、CHROMIUM_BIN。它使用 HTTP 客户端模拟 Hermes/Worker 请求，并不运行 Blender。

`verify-csadi-linux.mjs` 在私有临时目录用相同策略/API 代码和独立数据库运行，调用 Hermes 插件的 Python handler、blender-linux 实际 Blender 5.3.0。传入本机已核验的 Blender 绝对路径、一个新建 0700 运行目录和本集成源码目录。此真机试验用临时管理凭证，不包含已登录的现网 Family AI，也不是已部署 Hermes 的对话。

Hermes 测试机 原生 Hermes 通过临时家目录验证了两个插件工具能注册。参照 [Hermes 官方插件接口](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/developer-guide/plugins/index.md)。试点没有安装现网插件，也没有调用 Hermes 模型或本地 Codex。

## 正式接入前

当前 buildGatewayApp 显式阻止在生产启用此试点。不要放宽开关直接接现网库。生产版本须将试点表纳入 Gateway 受保护 schema 迁移、回退和备份体系；按单一家庭和固定设备登记角色凭证及 Agent 授权；验证限流、心跳吊销、领取进程异常时的人工恢复；通过既有安全网络从 blender-linux worker 和 Hermes 测试机 Hermes 连到同一 Gateway；最后在管理员账号和真实 Hermes 对话中重新跑允许、暂停、回退三单。Manager 全机采集和其他设备路由不纳入此次固定试点。

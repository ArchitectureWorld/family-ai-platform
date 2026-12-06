# Family AI 统一工作台

> Execute with superpowers:executing-plans and test-driven-development.

目标：在现有家庭局域网管理地址用同一个工作台切换个人与家庭管理，3D 归入家庭管理，公网保持个人入口。

上线依赖已启用的家庭局域网管理授权和 Gateway 专用 Unix socket。此目录提供入口配置和网页资源，需要用现有的私有管理入口配置生成部署文件。家居模型及平面数据由授权环境提供。

1. 在隔离环境验证切换和延迟加载。私有管理页面作为顶层工作台，个人页在同源面板中保持实例与独立的已配对会话。现有管理员 Unix socket 和专用管理员 Cookie 继续负责管理授权。个人请求仍走普通 Gateway，自己的 Cookie 继续由 Gateway 鉴权。
2. 把家居模型取用限制在私有管理入口。验证个人旧路径及公网管理路由关闭。管理区先呈现北露台现有矢量平面，选择室内或南露台时仅加载所选场景。使用本地打包的现有 Three.js 及无损 gzip 预压缩资产。
3. 用桌面与手机宽度验证个人/管理切换、草稿保持、刷新、管理授权、家居页首屏零模型请求以及两份模型分别加载。通过限制访问源及同源框架策略保留点击劫持防护。公网入口独立复验。

参考：[HA 面板视图](https://www.home-assistant.io/dashboards/views/)、[图片元素](https://www.home-assistant.io/dashboards/picture-elements/)、[ha-floorplan](https://github.com/ExperienceLovelace/ha-floorplan)、[model-viewer 延迟加载](https://modelviewer.dev/examples/loading/)。沿用现有素材和工具，无新增 HA 依赖。

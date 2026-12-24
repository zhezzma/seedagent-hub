# 空间 (Spaces)

通用可视化小应用底座：让 AI 按需创建、迭代并与用户实时协同操作持久化小应用（如任务看板、记账本、阅读清单、排期表等）。

## 核心能力

- **侧栏一键直达**：在左侧栏独立展示可折叠的「空间」分组，支持置顶、重命名、删除、折叠态浮层快速切换以及「全部空间」总览页。
- **人机协同数据引擎**：每个空间拥有独立的集合（Collections）与键值（KV）原子存储，内置 `space_app` 与 `space_data` 两个 Agent 工具，聊天流内支持一键直达空间页面。
- **安全沙箱与主题原生融合**：小应用运行在无同源权限的沙箱 `iframe` 中，通过 `window.SeedApp` 桥接读写数据与宿主 UI，自动同步亮/暗主题色。

## 数据存储

每个空间直接对应目录 `<DATA_DIR>/extension-data/spaces/<appId>/`（包含 `manifest.json`、`index.html`、`data/*.json` 与 `assets/documents/<id>/document.md` 及同级 `assets/documents/<id>/images/*`、`assets/images/*`）。删除空间即删除整个目录。

集合的列表查询支持 `limit`、`offset`、`fields`，例如笔记列表仅获取标题、ID 和更新时间，选中后按路径读取独立 Markdown 文档；服务端仍使用原有 JSON 原子存储。沙箱可通过 `await SeedApp.ui.renderMarkdown(content)` 获得宿主生成的带样式 HTML（普通 Markdown、表格、代码高亮、数学公式；无主机文件访问或聊天专用交互）。需要直接编辑时，使用 `SeedApp.ui.mountMarkdownEditor(element, { content, onChange })`；客户端按需提供离线 Milkdown 资源，不在应用 HTML 中重复集成。笔记本示例见 `examples/notebook.md`。

## 页面历史

在空间顶部「源代码与数据 → 历史」可查看最近 12 份 HTML 版本、静态预览或源码，并确认恢复。只有实际修改 HTML 时才归档旧页面；恢复使用当前 `revision` 校验，生成新的版本并保留修改前页面。历史位于 `history/<revision>.html`，恢复不回退 `manifest` 其它字段、数据库集合或 KV。历史预览不运行脚本、不连接空间 RPC、不加载外链。若保存中断且 `manifest.revision` 尚未推进，下次访问会从同版本的快照恢复原页面，再继续操作；不会将未提交的 HTML 当作新版本。

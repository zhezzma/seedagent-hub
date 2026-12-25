---
name: spaces
description: 创建、迭代与操作用户的持久化可视化空间（小应用），如任务看板、记账本、阅读清单、习惯打卡、排期表等。用户希望“建一个小应用/看板/仪表盘/清单”或“往已有空间里记/改/查数据”时使用本技能。
---

# 空间（Spaces）开发与协同指南

用户的所有持久化小应用都托管在 `spaces` 扩展中，由两个按需加载的工具驱动；若当前工具表未提供所需工具，先用 `tool_search` 搜索其名称再直接调用：
- `space_app`：管理空间本身（`list` / `get` / `create` / `update` / `patch` / `delete`）。
- `space_data`：读写空间的持久化数据（`query` / `get` / `create` / `update` / `delete` / `batch` / `kv_get` / `kv_set` / `kv_delete`）。

## 一、日常协同（读写已有空间数据）

1. 若当前请求已附带 `appId`，直接使用它；否则先调用 `space_app({ action: "list" })` 找到目标空间。
2. 调用 `space_app({ action: "get", appId })` 查看其 `manifest.collections`（字段结构）与 `manifest.aiGuide`（操作约定）。
3. 使用 `space_data` 查询或变更数据；批量初始化或一次性多条变更优先用 `action: "batch"`。

## 二、创建新空间

1. 先设计清晰的 `collections` Schema 与简洁的 `aiGuide`（说明集合之间的关系和核心字段含义，确保以后任何新会话的 AI 都能准确读写）。
2. 调用 `space_app({ action: "create", appId, name, icon, description, collections, aiGuide, html })` 创建单文件自包含 `index.html`。大型页面按下方分段写入规则，先创建可运行的基础页面，再逐步补齐功能。
3. 如有初始数据，紧接着调用一次 `space_data({ action: "batch", appId, ops })` 写入合理示例或用户指定的数据。

## 三、迭代已有空间界面

- 先调用 `space_app({ action: "get", appId })` 读取当前 `html` 与 `manifest`；修改时传入 `expectedRevision: manifest.revision`，冲突后重新读取再修改。业务数据写入不改变源码版本。
- 局部微调界面或逻辑优先使用 `space_app({ action: "patch", appId, edits: [{ oldText, newText }] })`，避免整份重写。
- 禁止无故清空或破坏已有 `data/` 集合数据；如新增字段，明确更新 Schema 与必要的现有记录，不保留旧格式兼容分支。

### 大型页面分段写入（新建和迭代都适用）

- 预计源码较长、接近单次工具调用输出限制，或者任务包含多个较大业务模块时，**禁止一次性生成或重写整个 HTML**。按可独立完成的模块（页面结构、样式、数据读取、业务交互等）拆分；每次只提交一个短小、完整的改动。
- 新建大型页面：先用 `create` 保存可正常打开的最小完整 HTML（含闭合标签、基础样式和初始化逻辑），在需要扩展的位置预留唯一注释锚点，再用多次 `patch` 分段插入模块。不要先写半截标签或未闭合的脚本。
- 已有页面：优先 `patch` 精确修改相关片段，不重写无关源码。每段以唯一、实际存在的原文或注释为锚点；相互依赖的改动应放进同一次 patch，确保每次保存后都是可运行的完整页面。
- 每次成功保存后调用 `get` 获取最新 `manifest.revision`（已知源码时可传 `includeHtml: false`），下次 patch 使用该版本。若失败、冲突或会话中断，重新读取最新源码和版本，从已完成的部分继续，不重复覆盖或删除已有应用与数据。
- 全部模块完成后重新读取源码，检查 HTML/CSS/JS 完整性、数据 API 与主要交互，清理无用锚点；能够验证运行时就验证。只有完成全部计划功能才报告完成。不要把分段写入变成多文件应用。

## 四、单文件 `index.html` 编写规范

1. **离线自包含**：HTML + `<style>` + `<script>` 全写在一个文件内；**禁止引用任何外网 CDN**（如 unpkg / cdnjs / tailwind CDN / Google Fonts）。
2. **禁止使用 `localStorage` 存业务数据**：所有业务数据一律通过 `window.SeedApp.db` 持久化，界面偏好（如当前选中的 tab/看板）走 `window.SeedApp.kv`。
3. **响应式与宿主主题融合**：宿主会自动向页面注入基础样式与实时 DaisyUI 主题变量，请直接使用以下 CSS 变量配色（不要写死白底黑字）：
   - 背景层级：`var(--color-base-100)`、`var(--color-base-200)`、`var(--color-base-300)`
   - 文字色：`var(--color-base-content)`（次要文字可用 `color-mix(in oklab, var(--color-base-content) 60%, transparent)`）
   - 语义色：`var(--color-primary)` / `var(--color-primary-content)`、`var(--color-info)`、`var(--color-success)`、`var(--color-warning)`、`var(--color-error)`
   - 边框圆角：`var(--space-border)`、`var(--radius-box)`、`var(--radius-field)`
4. **实时双向同步**：页面启动时必须注册 `SeedApp.onDataChange(() => reload())`，确保 AI 用 `space_data` 修改数据或另一端更新时画面自动刷新。
5. **交互完整**：支持桌面与窄屏/移动端布局、提供清晰空状态、删除前用 `await SeedApp.ui.confirm(...)` 确认、操作完成可给轻量 `SeedApp.ui.toast(...)`。

6. **外链跳转**：使用 `<a href="https://example.com" target="_blank" rel="noopener noreferrer">链接</a>`；宿主在用户实际点击时打开 HTTP(S) 外链，无需 `window.open`、Tauri API 或放宽沙箱权限。`javascript:` 等非 HTTP(S) 外链不会打开。

## 五、`window.SeedApp` 运行时 API 速查

```js
SeedApp.appId                                         // 当前空间 ID
SeedApp.env                                           // { theme: "light" | "dark", locale: string, isMobile: boolean }
SeedApp.onEnvChange((env) => {})                      // 返回退订函数
SeedApp.onDataChange((ev) => {})                      // ev: { collection?, kind, ts }，返回退订函数

await SeedApp.db.list(collection, { where?, q?, sort?, limit?, offset?, fields? })
await SeedApp.db.get(collection, id)
await SeedApp.db.create(collection, data)             // 自动分配 id/createdAt/updatedAt
await SeedApp.db.update(collection, id, patch, { expectedUpdatedAt? }) // 可选版本检查，防止覆盖其他端的修改
await SeedApp.db.remove(collection, id)
await SeedApp.db.batch([
  { op: "create", collection, id?, data },
  { op: "update", collection, id, data },
  { op: "remove", collection, id },
  { op: "delete_where", collection, where },  // 单条原子条件级联删除（不受记录数上限限制）
])

// 文件均为当前空间相对路径；图片保存原始二进制，Markdown 正文保存 UTF-8 .md
await SeedApp.files.list()
const image = await SeedApp.files.upload(file)          // PNG/JPEG/GIF/WebP, <=10 MiB; 独立图片，image.path
const blob = await SeedApp.files.read(image.path)       // Blob；展示用 URL.createObjectURL，卸载后 revoke
const doc = await SeedApp.files.createText("# 记录")     // doc.path 为 assets/documents/<id>/document.md；doc.version、doc.content
const owned = await SeedApp.files.upload(file, doc.path) // 文档专属图片；返回空间相对的完整图片路径
const current = await SeedApp.files.readText(doc.path)
await SeedApp.files.writeText(doc.path, markdown, current.version) // 原子写、409 冲突时重新读取
await SeedApp.files.remove(doc.path)                   // 删除文档及其专属图片目录；独立图片可单独删除

await SeedApp.kv.get(key)
await SeedApp.kv.set(key, value)
await SeedApp.kv.remove(key)

SeedApp.ui.toast(msg, type)                           // type: "info" | "success" | "warning" | "error"
await SeedApp.ui.confirm(message, { title?, danger? })
await SeedApp.ui.copy(text)
await SeedApp.ui.renderMarkdown(content)              // 返回带样式的安全 Markdown HTML，直接写入预览容器 innerHTML
const editor = await SeedApp.ui.mountMarkdownEditor(element, {
  content: "# 笔记", readonly: false, documentPath: doc.path,
  onChange: markdown => { /* debounce db.update; markdown is the source of truth */ }
})
editor.getMarkdown()
editor.setMarkdown(markdown)                           // 宿主更新，不触发 onChange
await editor.insertImage(file)                         // 粘贴/拖入也自动上传；绑定 documentPath 时正文使用 images/… 相对引用
editor.setReadonly(true)
await editor.destroy()                                // 切换/卸载前释放
const dispose = await SeedApp.ui.mountMarkdownPreview(element, markdown, doc.path) // 只读预览；可省略第三个参数，仅解析独立空间图片
dispose()                                             // 切换或卸载前释放图片 Blob URL
SeedApp.ui.askAI(prompt)                              // 开启新会话，宿主自动附加当前 appId 并预填指令，等待用户发送
```

大集合优先使用分页及字段投影，例如 `db.list("notes", { sort: "-updatedAt", limit: 50, offset: 0, fields: ["title"] })`，返回记录始终包含 id、createdAt、updatedAt。点击后才用 db.get 读取索引记录，再用 files.readText 按 path 读取正文；Markdown 预览直接使用宿主渲染接口，无须引入 CDN。支持普通 Markdown、代码高亮、表格、数学公式；不执行原始 HTML，不解析宿主本地文件，不包含聊天专用交互组件。

可参考同目录 `examples/notebook.md`：笔记集合 `notes` 记录 `title` 与 `path`，正文保存在 assets/documents/<id>/document.md，文档专属图片保存在同目录 images/；正文使用 images/<hash>.<ext> 相对引用。普通独立图片仍保存在 assets/images/。只分页读取标题，选中记录后按 path 读取正文并挂载 Milkdown。AI 可使用 space_data 的 file_list、file_create_text、file_read_text、file_write_text、file_delete 操作文件；修改正文前读取 version，保存后更新笔记索引的标题/时间。删除单篇笔记时移除该文档目录及专属图片，其他文档和独立图片不受影响；删除整个空间时连同全部 assets 一起移除。请使用 `space_app.create` 安装为用户空间，不要把示例数据写入正式目录。

## 六、空间内的 AI 操作

创建或迭代空间时，可以按实际业务需要添加 AI 按钮，例如任务看板的「AI 拆解任务」、记账本的「分析本月支出」、阅读清单的「总结这条笔记」。不必给每个功能都加 AI，也不要在空间中另外实现聊天 UI 或直连模型接口。

```js
// 在用户点击业务按钮时调用；用真实集合名和记录 ID 描述目标。
SeedApp.ui.askAI("读取 tasks 集合中 ID 为 task_123 的任务，拆解为子任务并写入相应集合");
SeedApp.ui.askAI("分析本月 transactions 的支出，给出分类总结和建议");
```

- 只在用户主动点击 AI 操作时调用；不要在页面加载、自动刷新或数据事件回调中触发。
- 宿主自动附加当前空间的真实 `appId`，进入新会话并预填提示词，不自动发送。页面不需要自己传空间 ID。
- 提示词尽量只携带任务目标、稳定的记录 ID、集合名和必要筛选条件，不复制整个数据库或无关敏感信息。
- 用户发送后，AI 先通过 `space_app.get`（即 `space_app({ action: "get", appId })`）了解结构与操作约定，再通过 `space_data` 查询相关记录；只有用户要求写回时才修改数据，分析类请求可以只在聊天中返回结果。
- 写回后由现有 `SeedApp.onDataChange` 触发页面重新读取并渲染；无需为 AI 操作另建状态存储或新 API。

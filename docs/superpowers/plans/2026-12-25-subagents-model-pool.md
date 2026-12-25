# 动态子代理模型池 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 点击「添加模型」新增一行，每行用独立的可搜索下拉菜单选模；由主 AI 在用户允许的池中按点名或任务标签委派。

**Architecture:** 从现有扩展配置读取一份模型池，设置、目录、补全和创建共用同一套筛选规则。SDK `ModelPicker` 负责下拉交互，原前后台创建事务负责落定新子会话的模型；主会话、预设和已有工人保持独立。

**Tech Stack:** TypeScript、Vue 3、@seedagent/sdk、Hono、TypeBox、Vitest、SeedCode Playwright。

**Spec:** [动态子代理模型池与任务标签](../specs/2026-12-25-subagents-model-pool-design.md)

## Global Constraints

- 下文 `S` = `src/extensions/subagents`，`T` = `tests/extensions/subagents`，`C` = 相邻的 `../seedcode`。Hub 不导入相邻仓库的私有源码；C 只涉及现有隔离测试套件。
- `quick`、`coding`、`reasoning` 沿用设计表格原文。允许自定义，不要求逐模型填写说明，不引入模型分级或分类请求。
- 允许池只约束动态新建的显式覆盖。省略时继承，点名不可用时不得静默切换。别名按创建时解析；`provider/model` 只切第一个 `/`。
- 先阅读相关文件全篇；每项先写行为测试，看见目标断言失败，再改实现。每项通过后运行 `git diff --check`，按仓库 AGENTS.md 未获明确授权不得提交、推送、部署或接触正式数据。
- 各任务在 Hub 根目录执行，C 的脚本用 `npm --prefix ../seedcode`。只使用独立测试数据与本地仿真提供商，不发起真实付费请求。

## Review Focus

1. 两空行都没有模型 ID：渲染身份不得相同，删除首行不能转移别名或标签（任务 2、5）。
2. 原模型丢失授权：可以保留或移除，但不能再次启用；组合 PUT 失败不写入任何字段（任务 1）。
3. 无预设时仍须展示池；关自动选择后保留手动点名，说明中的换行不能破坏指令边界（任务 3）。
4. 同名后台工人、前台重放在别名删除后仍可复用；同一参数用于真正新建则必须失败（任务 3）。
5. 补全后更改别名绑定不能改变插入的明确目标；提交卡不能把新别名当成实际运行模型（任务 4、5）。

---

### Task 1: 设置读写与候选校验

**Files:** 新建 `S/model-pool.ts`、`S/model-pool-types.ts`、`T/model-pool.test.ts`；修改 `S/settings-routes.ts`、`T/settings-routes.test.ts`。修改 `src/shared/model-selection.ts` 仅导出现有 `groupsFromEntries(entries: unknown[]): ModelGroupOption[]` 供全量目录复用。原设置的归一化复用 `S/extension-mounts.ts`。

**Interfaces:** `PoolEntry = { provider:string; model:string; enabled:boolean; alias?:string; tags:string[] }`；`PoolSettings = { autoSelectModel:boolean; modelPool:PoolEntry[]; customTags:{id:string;name:string;description?:string}[]; tagDescriptionOverrides:Partial<Record<'quick'|'coding'|'reasoning',string>> }`。`GET/PUT /settings` 在原响应上追加 `PoolSettings`、`modelGroups`、`unavailableGroups`（均为 `ModelGroupOption[]`）和 `builtinTags`（`{id,name,description}[]`）。`getAvailablePool(): Promise<PoolEntry[]>` 返回启用与授权交集；`resolvePoolModel(ref:string, pool:readonly PoolEntry[])` 返回 `{ok:true;provider:string;model:string}|{ok:false;message:string}`。

- [x] **1.** 添加空配置、部分更新、重复引用、别名冲突、标签越界、授权撤销和目录异常用例。在现有 `buildApp()` 测试夹具中增加可切换的聊天目录，断言：

```ts
expect((await (await buildApp().request('/api/extensions/subagents/settings')).json()).payload)
    .toMatchObject({autoSelectModel:true,modelPool:[],customTags:[],tagDescriptionOverrides:{}})
const pool = [{provider:'p',model:'x/y',alias:'Dev',tags:['coding'],enabled:true}]
expect(resolvePoolModel('dev',pool)).toMatchObject({ok:true,provider:'p',model:'x/y'})
expect(resolvePoolModel('q/x/y',pool)).toMatchObject({ok:false})
```

- [x] **2.** `npx vitest run tests/extensions/subagents/{model-pool,settings-routes}.test.ts`：确认新接口缺失或响应断言失败。
- [x] **3.** 实现类型和三条默认说明；复用 `parseModelRef`、`listAuthorizedModelGroups`，全量目录只在设置页读取。按完整身份判重，别名去首尾空白、禁 `/`、不区分大小写，标签 ID 稳定且不可冒用内置 ID。无目录时仅允许原有失效项保留、禁用或移除。
- [x] **4.** 合并已存字段和本次提交字段后统一校验；拒绝新建或重新启用不可用模型，错误不得改动同包提交的旧设置。通过后一次 `ctx.config.update` 合并本次提交的全部新旧设置字段，GET 与 PUT 使用同一响应构造函数。额外提供 `GET /model-pool`，仅返回 `{models: {provider:string;model:string;alias?:string}[]}` 给补全，不含未授权项、全目录、凭据或设置详情。
- [x] **5.** 重跑第 2 步和 `npm run typecheck`；验证旧配置和新增断言全部通过。

### Task 2: 每行独立下拉与共享标签

**Files:** 修改 `S/ui-src/SettingsPanel.vue`；新增 `S/ui-src/ModelPoolEditor.vue`、`S/ui-src/model-pool-editor.ts`、`T/model-pool-editor.test.ts`。

**Interfaces:** 使用任务 1 对外类型；编辑草稿 `PoolDraftRow = PoolEntry & {rowKey:number}`，`newPoolRow(): PoolDraftRow`，`selectRowModel(row: PoolDraftRow, ref:string): PoolDraftRow`，`serializeRows(rows:readonly PoolDraftRow[]): PoolEntry[]`。键只用于 Vue，不落盘。设置页持有草稿与保存状态，编辑组件用 `v-model` 回传变动。

- [x] **1.** 固定切换行、删除首行、空行校验、删除自定义标签、恢复单项默认说明的预期：

```ts
const a = newPoolRow(), b = newPoolRow()
expect(a.rowKey).not.toBe(b.rowKey)
expect(a.model).toBe('')
const changed = selectRowModel({...b,alias:'dev',enabled:false,tags:['coding']},'p/x/y')
expect(changed).toMatchObject({rowKey:b.rowKey,provider:'p',model:'x/y',alias:'dev',enabled:false,tags:['coding']})
expect(serializeRows([changed])[0]).not.toHaveProperty('rowKey')
```

- [x] **2.** `npx vitest run tests/extensions/subagents/model-pool-editor.test.ts`，确认草稿能力缺失。
- [x] **3.** 用独立行键实现增删换；“添加模型”只追加空行。UI 不导入含服务端 SDK 的 `model-selection.ts`，按选择值在当前分组反查提供商和完整模型 ID，或按首个 `/` 拆分。每行一个 SDK `ModelPicker`，`variant="panel"`、显示提供商、传入按完整 ID 排除其他行已占项的分组，响应 `select`，保留当前项。已失效条目显示原引用与警告；不可用目录折叠置灰。窄屏允许换行。禁止空行提交并提示具体行。
- [x] **4.** 加入自动选择开关、别名、按行多选、全局说明编辑与恢复、自定义标签增改及确认删除。引用用 ID，删标签清理全部引用。接入 `applyPayload`、`currentSnapshot`、`saveSettings`，复用 `ExtensionSettingsShell` 和中英文文案；保存失败保留草稿，成功以返回值重建干净快照。
- [x] **5.** 重跑第 2 步并执行 `node scripts/build-official.mjs --only subagents`；要求草稿测试通过且 Vue 产物构建成功。实际控件行为由任务 5 检验。

### Task 3: 目录、动态工具参数和新建边界

**Files:** 修改 `S/index.ts`、`S/model-pool.ts`、`S/executor.ts`、`S/background.ts`；测试 `T/index.test.ts`、`T/extension-factory.test.ts`、`T/foreground.test.ts`、`T/background.test.ts`、`T/resume.test.ts`。

**Interfaces:** 新增 `agent.model?: string`，只在动态对象上；使用任务 1 的 `resolvePoolModel`。在新建调用的运行参数中传递 `modelOverride?: ReturnType<typeof resolvePoolModel>`，不写入预设或长期 profile。`formatModelCatalog(settings:PoolSettings,pool:readonly PoolEntry[]):string` 返回独立目录段。

- [x] **1.** 在现成 durable 夹具里验证对象和 JSON 字符串参数、前后台跨提供商创建、空串与失效项拒绝、未传继承、重放/复用保持原模型。目录单测用同一标签的两个模型：

```ts
const settings = {autoSelectModel:true,modelPool:[],customTags:[],tagDescriptionOverrides:{coding:'按现有规范\n补测试'}}
const entry = {provider:'p',model:'a',enabled:true,tags:['coding']}
const text = formatModelCatalog(settings,[entry,{...entry,model:'b'}])
expect(text).toContain('p/a'); expect(text).toContain('p/b')
expect(text.match(/按现有规范 补测试/g)).toHaveLength(1)
expect(formatModelCatalog({...settings,autoSelectModel:false},[entry])).not.toContain('按现有规范')
```

- [x] **2.** `npx vitest run tests/extensions/subagents/{index,extension-factory,foreground,background,resume}.test.ts`：观察新增目录或动态模型断言失败。
- [x] **3.** 更新 `EphemeralSubagentDef`、参数错误提示和工具描述。独立组合预设与模型目录，无工具不注入，空池短路。只输出被引用的标签说明并单行化。提示优先点名、歧义澄清、无匹配省略；关闭自动选择时只说明点名路径。
- [x] **4.** 仅动态显式指定时在事务外读取最新可用池，保存成功或错误结果。前台先查 slot，后台先查 reporter 与同名工人；只有新建路径才应用校验错误，并在创建锚点/会话前结束。成功时将提供商和模型成对传入原配置解析，复用原思考档逻辑；不要改 `resume`、`send` 的选模策略。
- [x] **5.** 重跑第 2 步及 `npx vitest run tests/extensions/subagents/agent-change.test.ts`，检查失败创建没有持久化副作用、旧预设和手动换模测试仍通过。

### Task 4: 输入补全和模型展示

**Files:** 修改 `S/ui-src/bg-agents-bar.ts`、`S/ui-src/trace-helpers.ts`、`S/ui-src/SubagentToolCard.vue`、`S/types.ts`、`S/executor.ts`、`S/background.ts`、`S/README.md`；新增 `S/ui-src/model-mentions.ts`、`T/model-mentions.test.ts`，修改 `T/tool-card-history.test.ts`。

**Interfaces:** `modelMentions(query:string, models:readonly Pick<PoolEntry,'provider'|'model'|'alias'>[]):TriggerCompletionItem[]|null`。结果行区分 `selectedModelRef?:string`（新建快照）与 `actualModelRef?:string`（助手消息）；老历史缺字段就不展示。

- [x] **1.** 测试别名、完整引用、无结果不接管，旧卡片不凭参数推断实际模型；确认补全后重绑 `dev`，断言原插入文本仍解析为 `beta/family/b` 或明确不可用而不是新绑定：

```ts
const items = [{provider:'beta',model:'family/b',alias:'dev'}]
expect(modelMentions('dev',items)?.[0].insertText).toBe('model:beta/family/b')
expect(modelMentions('other',items)).toBeNull()
```

- [x] **2.** `npx vitest run tests/extensions/subagents/{model-mentions,tool-card-history}.test.ts`，确认新断言失败。
- [x] **3.** 在 `activate` 注册 `#` 查询可用池，失败或无匹配返回 `null`，卸载注销；不改 `@`。模型引用在确认时固定。提交卡只使用新建快照，实际运行模型从助手消息读取；不改后台回报协议。README 补充逐行设置、点名及继承示例。
- [x] **4.** 重跑第 2 步，验证历史行、缺失数据与无匹配路径。执行 `npx vitest run tests/extensions/subagents && npm run check && node scripts/build-official.mjs --only subagents`，核对失败及跳过项。

### Task 5: 隔离浏览器验收与评审

**Files:** 修改 `C/e2e/stack.ts`，新增 `C/e2e/subagent-model-pool.spec.ts`。复用 `C/e2e/fixtures.ts`、`C/e2e/extensions.spec.ts` 的登录、临时栈和真实委派流程。

**Interfaces:** 测试提供商增加 `e2e-worker-model`，记录本次测试请求实际携带的 `model` 与任务标识；扩展脚本仅对新用例的精确测试消息生效，原请求仍用 `e2e-model`。

- [x] **1.** 先用页面与真实请求断言覆盖新路径：

```ts
const add = page.getByRole('button',{name:/^(添加模型|Add model)$/})
await add.click(); await add.click()
const rows = page.getByTestId('subagent-model-row')
await expect(rows).toHaveCount(2)
await expect(rows.nth(1).getByRole('button',{name:/请选择模型|Select model/i})).toBeVisible()
```

- [x] **2.** `npm --prefix ../seedcode run test:e2e -- e2e/subagent-model-pool.spec.ts --project=desktop` 验证第二个本地模型尚不存在。再在隔离服务注册该模型，校验请求、非流式及流式返回使用对应 ID。实际测试交互用行内定位或对等的无障碍定位。
- [x] **3.** 验证两个菜单独立，切换保留别名、标签和开关，删除再保存重开不串行。检查未选行错误、自定义标签删除与恢复默认、`#` 插入、`@` 路径补全、前后台指定与继承的实际请求、卡片与轨迹。使用真实前后端和本地确定性工具调用，不将其当作真实模型的语义选模评测。
- [x] **4.** `npm --prefix ../seedcode run check`，再执行 `npm --prefix ../seedcode run test:e2e -- e2e/subagent-model-pool.spec.ts e2e/extensions.spec.ts`，要求桌面 Web（desktop，1440×900）和移动 Web（mobile，390×844）都跑到且无失败；检查截图中的弹层定位、滚动、关闭和窄屏布局。修复后重跑受影响检查。
- [x] **5.** 两仓分别核对 `git status --short -uall`、`git diff --check` 与实际改动，独立评审整个变更，处理阻塞问题并复验。按真实结果报告测试、跳过项与限制，不提交或重启真实服务。

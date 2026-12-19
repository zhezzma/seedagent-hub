# judge 扩展

通用结构化裁判模型通道：pi-ai **classifier 协议**（`Models.classify`）的服务端接入。给 agent 一个「不生成文本、直接出类型化判断」的工具——bool（概率）/ choice（选项+置信度）/ score（量规分值），无幻觉、无解析失败面。

## 组成

| 文件 | 职责 |
|---|---|
| `index.ts` | `export const extension`（工具装配） |
| `provider.ts` | `defaultModel` 配置读取 |
| `core.ts` | classifier 调用与模型引用解析 `runClassifierJudge` / `parseModelRef`（供 `judge-tool.ts` 使用） |
| `judge-tool.ts` | `judge` 工具（主 agent 决策入口，structuredOutput 面向嵌套调用） |
| `settings-routes.ts` | 默认裁判模型 REST 设置路由（`GET/PUT /settings`，配合 `ui-src/SettingsPanel.vue`，校验 classifier 面） |
| `routes.ts` | 设置表单 facet 注册（无控制路由） |

> judge 只消费模型注册表里的 classifier 模型，不负责端点接入——模型接入是模型层（pi-ai 内置目录）的职责。注册表里有哪些 classifier 模型，设置表单里就能选哪些；chat 模型不受支持（工具硬拒）。

## 配置（config.json → extensions.judge）

```json
{ "defaultModel": "my-provider/my-classifier" }
```

- `defaultModel`：`"provider/model"` 引用式，设置表单里选（级联下拉），工具未显式传 `model` 参数时使用

## 语义

- 非 classifier 模型在工具层硬拒——judge 不做 prompt 模拟裁判
- `state` 原样透传（string 即 TypeSafe 官方形态）；bool 问题缺省补判断标准
- `stopReason !== "stop"` 一律抛错（含 errorMessage），不静默返回空答案

## 语义边界

- classifier 模型不生成文本，只出概率/选择；需要生成文本的判断不要用本工具
- `judge` 工具拒绝非 classifier 模型；`directCall` / `/direct` 路由同样拒绝（chat 语义通道）

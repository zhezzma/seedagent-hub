# 钩子（hooks）

进程级生命周期事件钩子扩展：在 7 个服务端事件上运行用户配置的命令，stdin 收 JSON
payload，env 追加 `SEEDAGENT_*` 变量。配置存 `extensions.hooks` 节点，附
`/api/extensions/hooks`（basePath 由宿主按扩展 id 分配）HTTP CRUD。

## 事件（spec §3 全文）

| 事件 | 触发时机 | 匹配器 | 拦截 | 谁在等 |
|---|---|---|---|---|
| SessionStart | 新建会话后。来源包括网页新建、/new、定时任务、微信 | 不用 | 否 | 新建会话的调用方，会话创建接口会晚返回 |
| UserPromptSubmit | 用户消息提交时。来源包括网页、微信、定时任务、/steer、/followup，以及 /retry 和 /edit 重发的消息 | 不用 | 否 | 消息投递，模型会晚开始 |
| PreToolUse | 工具执行前 | 工具名 | 退出码 2 或脚本返回 `{ block }` | 工具执行 |
| PostToolUse | 工具执行成功后，结果落盘前 | 工具名 | 否 | 结果落盘，模型会晚继续 |
| PostToolUseFailure | 工具结果为错误时，包括执行失败、被拦截、参数错误、中止 | 工具名 | 否 | 同上。中止类结果一律不等（见 spec §5.4） |
| ServerStart | 服务开始监听后 | 不用 | 否 | 没人等，一律后台 |
| ServerStop | 服务收到 SIGINT 或 SIGTERM 时 | 不用 | 否 | 关机流程，一律等待，超时最长 30 秒 |

以下情况不触发：

- SessionStart：fork、克隆、/reset（原地清空，会话 id 不变）、重启后重新激活的会话、子代理的子会话。
- UserPromptSubmit：扩展内部注入的消息，比如问卷或提问的答案、goal 续跑（这些直接调用 ActiveSession，不经过 SessionCore）。/continue 续跑和子代理子会话也不触发。
- ServerStop：进程被强杀时不触发。包括 Windows 桌面版退出和「重启服务」（都用 `taskkill /F`）、崩溃、SIGKILL。
- ServerStart：在扩展管理里重新启用 hooks 扩展时不补发。

## stdin 字段

子进程 stdin 收到一行 JSON（snake_case，字段名对齐 Claude Code），随后 stdin 关闭。
子进程不读 stdin 时产生的 EPIPE 会被忽略。环境变量追加 `SEEDAGENT_HOOK_EVENT`、
`SEEDAGENT_AGENT_ID`、`SEEDAGENT_SESSION_ID`、`SEEDAGENT_TOOL_NAME`，有值才设置——
简单 shell 钩子不装 jq 也能用。payload 里的每个字符串值都先过脱敏链再写入。

| 字段 | 适用事件 |
|---|---|
| `hook_event_name`、`hook_id`、`cwd` | 全部 |
| `custom` | 填了自定义字段 JSON 时 |
| `session_id`、`agent_id` | 会话、消息、工具事件 |
| `tool_name`、`tool_input`、`tool_use_id` | 工具事件 |
| `tool_response`：结果文本，略去图片，截断到 32KB | PostToolUse |
| `error`：错误文本，截断到 8KB；`error_code`：诊断码，如 `blocked`、`invalid_arguments`、`aborted` | PostToolUseFailure |
| `prompt`、`mode`：取值 `prompt`、`steer`、`followUp` | UserPromptSubmit |
| `port` | ServerStart |
| `signal` | ServerStop |

## 退出码约定

- 退出码 0：成功。
- 退出码 2，事件是 PreToolUse，且没开后台：拦截工具调用，原因取 stderr（去首尾空白，
  截断 2000 字）；stderr 为空时用「钩子拦截了此操作：<状态消息或命令>」。多条钩子
  并行跑完后再汇总，只要有一个退出码是 2 就拦截，各条原因换行拼接。
- 其他非 0 退出码、超时、启动失败：记 warn 日志，原操作照常进行，不拦截。
- stdout 不回传给模型也不写日志；stderr 只在失败时写日志，截断到 500 字。
- 超时/中止会杀掉整个进程树；ServerStart 一律后台，ServerStop 一律等待（上限 30 秒）。

## JS/TS 脚本模式（`runMode: "script"`）

无需手写 `node` 命令、stdin JSON 解析和退出码协议，直接把一个 `.js` / `.cjs` / `.mjs` / `.ts` / `.cts` / `.mts` 文件挂到事件上：

```ts
// D:\Workspace\scripts\guard.ts
export default async (input) => {
    if (input.hook_event_name === "PreToolUse" && input.tool_name === "Bash") {
        const cmd = String(input.tool_input?.command ?? "");
        if (/\brm\s+-rf\b/.test(cmd)) return { block: `禁止 rm -rf：${cmd}` };
    }
    return undefined; // 不拦截
};
```

契约与规则：

- **函数签名**：脚本必须默认导出一个函数 `export default async (input) => result`（也支持同步函数、CJS `module.exports = fn` 与 `__esModule` 双层 `default`）。
- **入参 `input`**：字段与上文 stdin JSON 完全一致，同样先过脱敏链；环境变量追加 `SEEDAGENT_*`，且剥离宿主敏感变量与 `NODE_OPTIONS`（避免 dev 下的 `--import tsx` 等影响 `.ts` 行为）。
- **返回值语义**：
  - PreToolUse 时返回 `{ block: "原因" }` 拦截工具调用（原因去首尾空白截断 2000 字）；返回 `{ block: true }` 或空白串使用默认拦截文案；多条钩子与退出码 2 混合并行按序换行拼接。
  - 非 PreToolUse 事件返回 `{ block }` 记 warn 日志并忽略。
  - 其他返回值（`undefined`、`null`、原始值、数组、`{ block: false }`、无 `block` 属性的对象）一律视为不拦截。
  - 返回值须可 JSON 序列化；抛出异常、默认导出非函数、加载失败或返回不可序列化值（如 BigInt）以 `script-error` 记 warn 日志并放行。
- **工作目录与生命周期**：每次触发独立启动新进程（不跨次共享状态，改脚本即生效），`process.cwd()` 即钩子 cwd；超时/中止会杀掉整棵进程树。函数 `return` 后进程立即退出（不会因脚本残留 `setInterval` 或 keep-alive 连接拖到超时）；若需子进程在脚本返回后继续后台运行，请自行在 `spawn` 时设 `detached: true` 并调用 `unref()`。
- **退出码协议仍有效**：若脚本在返回前自行调用 `process.exit(n)`（未返回 IPC 结果），仍按退出码与 stderr 规则处理（如退出码 2 拦截）。
- **不要在脚本内调用 `process.send` / `process.disconnect`**：IPC 通道是结果通道，脚本自己发出的消息会被当作脚本结果（例如伪造 `{ block }`），自行断开则会被视为失败退出。
- **扩展名大小写敏感**：Node 按小写扩展名判定模块格式，`Guard.TS` / `GUARD.JS` 在保存时即被拒绝，请改为小写文件名。
- **TypeScript 与依赖**：使用 Node 原生类型剥离，仅支持可擦除类型语法（不支持 `enum`、`namespace`、参数属性、`import x = require()` 等）。第三方依赖按脚本所在目录向上查找 `node_modules`——桌面版打包会裁剪宿主 `node_modules`，开发环境能跑不代表桌面版能跑，优先使用 `node:*` 内置模块与全局 `fetch`。
- **Node 来源**：使用与宿主服务端相同的可执行文件（`process.execPath`：桌面版即随包 `node.exe`，开发/系统安装即启动服务端的 node）。
- **已知限制**：若未来宿主改为 Node SEA 单文件分发，`process.execPath` 不再是通用 node，届时 `script` 模式需改为显式 node 路径。

## 配置示例

`extensions.hooks` 节点下每条钩子条目的字段形状（`id`、`createdAt`、`updatedAt`
由服务端生成，写入时无需提供）：

```json
{
    "version": 1,
    "hooks": [
        {
            "id": "b3c1d2a4-0000-4000-8000-000000000001",
            "event": "PreToolUse",
            "runMode": "shell",
            "command": "bash",
            "args": ["-c", "echo hook fired"],
            "timeoutSec": 60,
            "background": false,
            "statusMessage": "检查工具调用",
            "matcher": "Bash",
            "agents": "*",
            "custom": { "notify": true },
            "enabled": true
        },
        {
            "id": "b3c1d2a4-0000-4000-8000-000000000002",
            "event": "PreToolUse",
            "runMode": "process",
            "command": "node",
            "args": ["D:/scripts/guard.js"],
            "timeoutSec": 120,
            "background": false,
            "statusMessage": "",
            "matcher": "",
            "agents": ["main", "reviewer"],
            "enabled": true
        },
        {
            "id": "b3c1d2a4-0000-4000-8000-000000000003",
            "event": "PreToolUse",
            "runMode": "script",
            "command": "D:/scripts/guard.ts",
            "args": [],
            "shell": "",
            "timeoutSec": 60,
            "background": false,
            "statusMessage": "脚本安全检查",
            "matcher": "Bash",
            "agents": "*",
            "enabled": true
        }
    ]
}
```

| 字段 | 说明 |
|---|---|
| `id` | 服务端生成的 UUID，存量条目缺少会被跳过 |
| `enabled` | 默认 `true`，布尔值 |
| `event` | 7 个事件之一（见上表） |
| `runMode` | `"shell"`（Shell 命令）、`"process"`（spawn argv）或 `"script"`（JS/TS 脚本） |
| `command` | 必填，非空 ≤2000 字；`script` 模式须为绝对路径或 `~/` 开头，以 `.js/.cjs/.mjs/.ts/.cts/.mts` 结尾且首尾不带引号 |
| `args` | 字符串数组，≤100 项，只在 process 模式使用（`script` 模式忽略） |
| `shell` | 只在 shell 模式使用（`script` 模式忽略），`""` 表示默认 shell：优先用全局 `shellPath`；否则 Windows 上自动探测 bash（通常是 Git Bash），探测不到才退回 cmd.exe；POSIX 上退回 `/bin/sh`。命令字符串按该 shell 的语法解析——bash 会把未加引号的 `\` 当转义符吞掉，Windows 路径须写成 `"D:\path\x.ps1"` 或 `D:/path/x.ps1`，或改用 `process` 模式（argv 直传不经 shell） |
| `matcher` | 只对工具事件生效，≤500 字，`""` 表示所有工具；服务器事件强制为空 |
| `background` | 默认 `false`，只在 shell 模式生效；`process`/`script` 模式强制 `false`，ServerStart 强制 `true` |
| `timeoutSec` | 整数 1–600，默认 60；ServerStop 最大 30 |
| `statusMessage` | ≤200 字，只写进服务端日志 |
| `custom` | 可选，必须是 JSON 对象，序列化 ≤16KB，原样放进 stdin payload |
| `agents` | `"*"`（全部 agent）或非空字符串数组；服务器事件强制 `"*"` |
| `createdAt` / `updatedAt` | ISO 时间，服务端生成并维护 |

保存（POST/PUT）时额外校验：命令将由 POSIX shell 解析（`shell` 为 `""` 且探测到 bash，或 `shell` 为 bash/sh/zsh 等——含裸名）且含未加引号的盘符路径（`D:\x\y.ps1`）时返回 400，提示加双引号、改正斜杠或改用 process 模式；`shell` 为 cmd/powershell 或 process 模式不受影响。存量配置出现同样情况在每次重新加载配置时记一条 warn，照常执行。

## 安全提示

**钩子以 seedagent 服务进程的身份自动执行任意命令**：它能读写服务进程可达的一切
文件与网络资源，包括所有 agent 的凭据与数据。只配置你完全理解其行为的命令；
来自他人的配置在导入前逐条审查。

## 生命周期

`routes.ts` 的 onStart 订阅 4 个宿主钩子（`session.start` / `prompt.submit` /
`server.start` / `server.stop`，`ownerExtensionId: "hooks"`）并桥接给
`dispatchHooks`；onStop 注销全部订阅并 `killAllRunning()` 收尸在飞钩子进程
（ServerStop 事件之外的进程级兜底）。在扩展管理里关掉 hooks，所有钩子即停止运行。

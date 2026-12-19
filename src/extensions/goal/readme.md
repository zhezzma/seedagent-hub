# Goal 自动续跑

`/goal` 命令驱动的自动多轮续跑：每轮回复结束后自动发送下一条消息继续推进，由 LLM 裁判判断任务何时真正完成或需要中止。

## 用法

```
/goal <开始消息> [--turns N] [--turn-prompt 文本] [--judge-model provider/model] [--judge-prompt 文本]
```

**示例**：`/goal 部署并验证服务 --turns 20 --judge-model openai/gpt-4o`

## 控制命令

| 命令 | 作用 |
|---|---|
| `/goal restart` | 重新开始 |
| `/goal resume` | 恢复续跑 |
| `/goal help` | 查看帮助 |

停止不走命令：状态条 ⏹ 按钮（busy 期也可用）；`/goal off` 已移除。

## 参数

| 参数 | 说明 |
|---|---|
| `--turns` | 最大自动轮数；不传则不限（仅由裁判/中止/异常停止） |
| `--turn-prompt` | 每轮自动发送的消息；缺省为内置「完成核对」纪律 |
| `--judge-model` | 指定裁判模型并启用裁判，格式 `provider/model` |
| `--judge-prompt` | 自定义裁判业务规则并启用裁判（用 session 模型） |

## 设置面板

可为未显式传参的 `/goal` 提供默认值：默认轮数、默认裁判模型、默认续跑消息。**命令行显式参数永远优先于设置面板默认值。**

## 注意

- 建议始终配裁判（`--judge-model` 或 `--judge-prompt`），否则只能靠轮数上限或状态条 ⏹ 按钮停止；
- 裁判判定「完成」或「应中止」时续跑自动结束，无需人工干预。

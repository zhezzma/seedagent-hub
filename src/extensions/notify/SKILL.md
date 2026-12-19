---
name: notify
description: Use when the user explicitly asks to be notified after the current task finishes, regardless of success, failure, or blocked outcome.
---

# Notify

## Overview

当主人明确要求“做完通知我”“无论结果怎样都告诉我”时，这个技能把通知变成强制收尾步骤。

目标很简单：当前任务结束时，发出一条最终通知。

## When to Use

在当前任务里，用户明确表达以下意图时使用：

- 完成后通知我
- 推送完告诉我
- 无论结果怎样都通知我
- 做完提醒我
- 卡住也告诉我
- let me know when done
- notify me no matter what happens

不要在这些情况下触发：

- 普通礼貌语，例如“辛苦了”
- 一般性重视表达，例如“这事很重要”
- 没有明确通知意图的后续指令

## Rules

- 一旦用户提出通知要求，`notify` 就是**强制收尾步骤**
- 当前任务结束时，**最终只发送一次通知**
- 通知必须发生在最终主回复之前
- 无论结果是 **完成**、**失败**、还是 **阻塞**，都必须通知
- “需要确认”“缺少参数”“等待用户回复”都算 **阻塞**
- 通知内容默认只写：**结果 + 一句话原因**
- 不要把通知写成长汇报
- 不要猜 `notify api`、`notify script`、`current session id`
- 除非用户明确要求无会话通知，否则默认带上当前 `session id`

## Runtime Context

优先使用运行时注入值：

- `notify api`、`notify script`：来自本扩展注入的 `## Notify Runtime Context` 段
- `current session id`：来自系统提示词 `## 运行时` 段的 `会话:` 值（对外 sessionId，
  格式 `${agentId}-${数字}`，如 `main-26977`）——服务端 API 只认这个格式，
  不得传裸数字或自行编造

默认调用方式：

```bash
bash "<notify script>" \
  --url "<notify api>" \
  --message "<结果 + 一句话原因>" \
  --title "墨渊" \
  --type info \
  --session-id "<current session id>"
```

规则：

- 所有目标（含本地 loopback）都强制 Bearer token：服务端不豁免任何来源（SSH 反向隧道中继使回环不可信）
- notify.sh 自动继承 `BEARER_TOKEN` / `SEEDAGENT_NOTIFY_TOKEN` 环境变量，也可用 `--token` 显式传入（必填；均未提供时直接报错退出）
- 如果 `current session id` 缺失，可以省略该参数，但不能伪造值

## Examples

完成：

```bash
bash "<notify script>" \
  --url "<notify api>" \
  --message "任务已完成：seedcode 已提交并推送" \
  --title "墨渊" \
  --type info \
  --session-id "<current session id>"
```

失败：

```bash
bash "<notify script>" \
  --url "<notify api>" \
  --message "任务失败：git push 被远端拒绝" \
  --title "墨渊" \
  --type error \
  --session-id "<current session id>"
```

阻塞：

```bash
bash "<notify script>" \
  --url "<notify api>" \
  --message "任务被阻塞：缺少 Bearer Token" \
  --title "墨渊" \
  --type warning \
  --session-id "<current session id>"
```

## Failure Cases

以下情况都算通知失败：

- `notify script` 路径不存在
- `notify script` 不可执行
- `notify api` 缺失
- 通知命令退出码非 0

失败时规则：

- 不要假装通知已经发出
- 最终主回复里必须明确写出：**通知发送失败**
- 即使通知失败，也要正常汇报任务结果

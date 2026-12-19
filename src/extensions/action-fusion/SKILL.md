---
name: action-fusion
description: 编辑或写入文件后需要立刻验证（跑测试/构建/启动/检查）时，把验证命令放进 then_run 参数与编辑合并成一次调用，省掉单独一轮 bash。适用于 edit/write 工具的常规验证场景。
---

# Action Fusion

## Overview

编辑/写入文件后紧跟一条验证命令（测试、构建、重启、检查）是 agent 最高频的固定动作。Action Fusion 让你在**同一次工具调用里**完成「改文件 + 跑验证」：edit/write 的工具定义多了一个可选参数 `then_run`。

## When to Use

编辑后**下一步几乎确定**是验证时使用：

- 改完代码 → 跑相关测试 / 类型检查 / 构建；
- 写完配置 → 重启服务 / 重新加载；
- 写完脚本 → 执行一次确认能跑；
- 生成文件 → chmod / 安装 / 注册。

不要用的场景：

- 还需要先看文件内容才知道要改什么（先 read，再 edit）；
- 验证命令依赖上一条命令的输出（先 bash，看结果再决定）；
- 只是想看一眼文件（read 即可）。

## 用法

```json
{
  "tool": "edit",
  "path": "src/app.ts",
  "edits": [{ "oldText": "...", "newText": "..." }],
  "then_run": { "command": "npm test -- src/app.test.ts", "timeout": 120 }
}
```

- 编辑/写入**成功** → 同轮执行 `then_run.command`，返回编辑结果 + 命令输出（`[then_run:succeeded]` 或 `[then_run:failed] exit=N`）；
- 编辑/写入**失败** → 命令跳过（`[then_run:skipped]`），不会在坏修改上跑验证；
- 命令**非零退出** → 编辑保留，失败原因随输出返回（`[then_run:failed]`）——按照失败输出继续修复即可；
- 命令**被门禁拦截**（shell-gate 危险命令/交互命令、permission-gate 审批拒绝）→ 同样以 `[then_run:skipped]` 返回原因。

## 注意

- **优先把只读验证类命令放进 then_run**（测试/构建/lint/启动检查）；避免把与验证无关的突变类命令塞进来叠加副作用；
- `then_run` 里的命令经 **bash 工具**执行——shell-gate / permission-gate 的门禁规则对它完全生效，不会绕过审批；
- 同一文件有多个融合编辑并行时，按文件串行执行，命令看到的是自己那次突变后的状态；
- 若命令执行前检测到文件被并发修改，命令自动跳过（`[then_run:skipped]` 附原因），重新评估后再操作。

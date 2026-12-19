# 定时任务（scheduler）

进程级调度扩展：cron 定时任务 + agent 心跳（HEARTBEAT.md 驱动）+ 结果投递（WS 通知）+
执行日志，附 `schedule_task` agent 工具与 `/api/extensions/scheduler/*` HTTP CRUD。

## 数据流

cron tick / 心跳 tick → runJob → 解析 executionTarget（newSession / existingSession）
→ agentHost.prompt → 摘要 assistant 回复 → deliveryDispatcher 投递 → taskLogger 落盘。

## 配置

心跳全局配置存 `extensions.scheduler` 命名空间（设置表单可改）：
`{ every, sessionMode, deliveryTargets }`。心跳只对 agent 目录下存在非空
`HEARTBEAT.md` 的 agent 执行。

## 单例

模块级单例（globalThis Symbol.for 钉扎，A4 删除已回退——其「无双宇宙场景」论断
被实证推翻：extension-loader 原生 import 失败会静默落 jiti 另开缓存宇宙，双链
触达的模块各持一份实例）。三件套各自钉扎：seedagent.scheduler /
seedagent.deliveryDispatcher / seedagent.TaskLogger。

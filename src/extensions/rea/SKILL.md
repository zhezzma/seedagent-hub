---
name: rea
description: REA（Reverse Engineer Anything）在 seedagent 中的接入说明：rea 逆向工具经 MCP 子系统以 mcp__rea__ 前缀接入，本技能是扩展随包身份技能（启用状态 = 扩展开关）。做逆向分析任务（分析二进制 / Electron 应用 / .NET / APK / 网站 / pcap）时先读本技能确认工具可用性与正确用法。
---

# REA in seedagent（seedagent 适配注记）

本环境的 REA 由 seedagent 的 **rea 扩展**托管，与上游 `npx rea-agents setup` 的接入方式**不同**：

## 工具从哪来

- 工具面 = MCP 托管条目（id=`rea`），工具名前缀 **`mcp__rea__`**（如 `mcp__rea__analyze_javascript_application`）。
- 条目注册/注销随扩展开关自动发生，**不需要也不应该**手工改 MCP 配置来修复 rea。
- workflow 方法论在 `reverse-engineer-anything` 技能（vendor 安装位，设置面板下载）。

## 连接类障碍的处理路径（替代上游的 npx setup/doctor）

1. seedcode 扩展面板：确认 rea 扩展已启用。
2. rea 扩展设置面板：「安装 / 更新依赖」补装运行时与技能包。
3. MCP 管理页：查看 `rea` 条目连接状态（stderrTail 有启动错误详情）。
4. node 版本不符（rea 要求 `^22.19.0 || ^24.11.0 || >=26.0.0`）：设置面板「node 可执行文件路径」指向受支持版本。

下文 vendor 技能里的 `npx -y rea-agents@latest ...` 恢复指令在本环境**仅作诊断参考**，不要据此改写 seedagent 配置。

## 能力预期

静态 JS/Electron、.NET、SQLite、pcap 摘要等纯 Node 能力开箱即用；native（Hopper/Ghidra/IDA）、APK（JADX+JDK）、固件（Binwalk/Unblob）需服务器自装引擎后才有。

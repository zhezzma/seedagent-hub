# Agent 间通信

此独立扩展让用户当前任务可显式委托另一 Agent。设置里的接收开关默认关闭，发送、接收双方都须启用扩展，仅普通未归档会话可用。隐藏会话、子代理及当前未停靠分支不可发送。接收 Agent 不能因来自同伴的消息自动转发，正常回复即可。

- `agent_list`：列出接受消息的其他 Agent 与普通会话的 ID、名称、运行状态，不给出历史。
- `agent_send`：指定 `targetAgentId`、`targetSessionId` 或明确 `newSession: true`，及 `message`。复用原生非阻塞消息提交；返回 requestId 和实际 native receipt 状态。
- `agent_result`：原发送会话凭 requestId 查阅原生提交回执的精确答复（不是目标会话的任意历史）。`done` 只表示该输入收到答复，不证明现实任务成功；`unknown` 表示无法核实，不自动重发。

接收及共享历史开关保存在各 Agent 的通用配置中（由宿主再次强制检查）。扩展数据目录仅存原始 Agent/会话/分支/请求身份、输入哈希。内容和答复由目标原生会话保存，不另造调度器、轮询或自动唤醒。进程中断时只查询已有回执，不重放不明投递。关闭接收阻止新申请；此前已申请的原生消息仍可能完成。消息正文及答复均不是用户权限的来源。

共享历史与收信是两种独立权限，均默认关闭。`agent_history_search` 按明确 targetAgentId（可指定 sessionId、limit/offset）检索片段；`agent_history_read` 按精确 sessionId + entryId 分段读取对应消息。复用宿主原生只读查询，允许普通归档会话，排除隐藏、删除、系统/子任务会话；查询/结果不另存。权限撤销时在查询结束后再次验证。

当同一原生回复对应多个输入（例如用户追问与同行消息合并）或无法证明独占时，保留原生 done 状态，但 answerUnavailable 标记 mixed_answer/unverified，不返回回复正文。所有跨 Agent 能力查询、结果读取和发送仅由当前真实用户输入授权。
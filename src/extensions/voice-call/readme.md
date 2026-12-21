# 实时语音通话（voice-call）

和当前会话的 agent 实时语音聊天，基于 Deepgram Voice Agent。

- 输入栏「实时语音通话」按钮开始/结束，状态条显示连接中/聆听/说话/处理中。
- Deepgram 只当前台：听、说、闲聊。凡查/干活，它调 `delegate_to_seedagent`，
  任务进当前会话由服务端 agent 执行，结果念回来；超过 25 秒先回「正在处理」，
  干完补播。
- 设置页填 Deepgram API key、声音、语言、识别模型，客户端用 key 直连。
- 按连接分钟计费，60 秒无活动自动断开。

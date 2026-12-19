/**
 * team-chat 扩展共享常量（单一事实源）。
 *
 * 零依赖：服务端（group-space / auto-decider）与 ui-src 浏览器 bundle 均可安全引用。
 * group-space.ts 含 node:fs/@/ 宿主导入，不可从 ui-src 引用，故常量独立成文件。
 */

/** 群聊 hub agent 固定 id（群 = hub agent 库内的一条会话，见 group-space.ts 架构注释）。 */
export const HUB_AGENT_ID = "team-chat-hub";

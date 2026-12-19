# external-links

侧边栏「外部链接」悬浮菜单的链接清单扩展（纯路由型 + 设置表单，无 agent 工具面）。

## 数据

- 存储：`<DATA_DIR>/extension-data/external-links/external-links.json`（扩展自管理，key-rotator 同款模式）
- 形状：`{ links: [{ id, name, url, createdAt }] }`

## 端点

- `GET /api/extensions/external-links/links` — 只读清单（侧边栏悬浮菜单数据源）

## 管理（设置表单，卡片式交互）

- 顶部「新增链接」卡片：填名称（可留空，显示时回退 URL 域名）与 URL（http/https），
  点「添加」**即时生效**（rpc addLink，服务端回推新树，新卡即时出现）
- 每条链接一张卡片：卡片上「删除」按钮**即时生效**（rpc deleteLink）；
  名称/URL 可内联编辑，点底部「保存」统一落盘（同 URL 保留原 id/createdAt）
- 校验与上限：http(s) 闸门、最多 100 条、名称 100 字符、URL 2048 字符（拒收非截断）
- 即时刷新机制：rpc 响应携带 `updateComponents + updateDataModel(root)` 回推整棵新表单，
  客户端 A2UIFormDialog 就地换树换模（协议消息本就存在，弹层从"丢弃告警"改为"就地应用"）

# 网页搜索（Web Search）

安装并启用此官方扩展后，Agent 获得 `web_search` 工具。在扩展设置中选择：

- **Tavily**：只调用 Tavily，basic 搜索。
- **Keenable**：只调用 Keenable，可选择 Pro（索引搜索）或 Realtime（实时搜索）。
- **混合**：并行调用两个平台各一次，按各平台排名交错合并，重复 URL 去重并标注所有返回该 URL 的平台。每个平台独立计费，可能产生两次请求费用；部分平台故障会明确报告，成功平台结果仍可使用。不会重试或隐式回退。

工具参数：`query` 搜索关键词，`maxResults` 返回的总结果数（默认 10，1–20）。请求超时 15 秒，取消会停止在途搜索，不调用外部模型。

API Key 在扩展设置中填写；多个 Key 用英文冒号分隔，一次随机选用一个。混合模式需要两个平台均有 Key。不使用 Keenable 的 keyless 端点，也不自动从环境变量或旧宿主配置读取 Key。设置仅保留必要字段：

```json
{
  "mode": "tavily",
  "keenableMode": "pro",
  "apiKeys": {
    "tavily": [],
    "keenable": []
  }
}
```

文件位于 `DATA_DIR/extension-data/web-search/config.json`，通过宿主凭据接口读写，与凭据保护机制一致。启用凭据加密后请通过设置 UI 管理，不直接编辑加密文件。旧内置工具配置不自动迁移，用户自行填写 Key。设置读取 API 只返回 Key 数量，不返回 Key。若配置不可读取会报错，不覆盖内容。同一凭据域的宿主可通过显式选择 `web-search` 进行加密配置快照同步，仅同步已登记的凭据文件；远端缺失时保留本地设置。

官方接口文档：
- [Tavily Search](https://docs.tavily.com/documentation/api-reference/endpoint/search)
- [Keenable Search](https://docs.keenable.ai/api-reference/search)
- [Keenable 用量费用](https://docs.keenable.ai/guides/cost-at-volume)

价格与余额以平台账户为准；此扩展不自动发起测试请求、不估算实际账单。

搜索设置及 API Key 仅服务器所有者可修改；已配对设备只能查看搜索模式与已保存 Key 数量，不返回 Key 明文。

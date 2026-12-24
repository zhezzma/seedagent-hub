# Key 轮询（key-rotator，凭证层轮换）

为模型提供商配置多 API Key 轮流使用：每次凭据读取（credential read）时按序
轮转或随机挑选 key；错误命中关键词时自动禁用当前 key 并按固定分钟或到明天
0 点解冻；池内全部 key 禁用时直接报错（不回退 `auth.json` / `models.json` 原始主 key），直至到点恢复或手工解禁。

## 工作原理（pi-ai CredentialStore 装饰器）

```
LLM 请求（任意路径）→ credential store read(provider)
                       └─ credentialStoreWithRotation 装饰器（routes.ts 注册
                          的 wrapper，经 hostHooks credential.store.wrap）
                          → 未配置 / 轮询池为空 / 扩展已停用 → 透传底层 store
                          → 池非空但全部 key 禁用 → 直接抛出明确错误（含 providerId 与最近 recoverAt）
                          → 否则 pickKey(provider) → { type: "api_key", key }

Agent 会话 → GenerationTask.afterResponse：assistant 错误（防御判定：
              stopReason 开放枚举或面）→ reportProviderError(provider,
              errorMessage) → 命中 matchText 时禁用最近 pick 的 key
```

- **轮换**在 credential 层完成，key 与发起中的请求一一对应——没有「补丁下一
  请求生效」的 off-by-one；
- **100ms 复用窗口**：直连路径的同一请求会对凭据读两次（resolveModel 的
  checkAuth 与 streamSimple），窗口内复用同一 key，避免偶数 key 下
  round-robin 坍缩为恒选同一 key；
- **10s 归因窗口**：错误事件距 pick 超过 10s 时无法确定属于哪个 key，放弃
  禁用（宁可放过不误禁）；
- **disabledExtensions 热停**：wrapper 注册不可逆，装饰器在每次 read 时惰性
  查全局禁用开关，停用后立即透传且不再归属新禁用；
- **direct-call 边界**：direct-call（memory-search、裁判等非会话直连）走同一
  credential wrapper，轮换生效；但其错误不经会话事件，不触发自动禁用。

## 配置

WebUI → 扩展设置 →「Key 轮询」：`models.json` 中每个已配置 `apiKey` 且非无鉴权（`authMode !== "none"`）的
provider 一张卡片（keys、轮询策略、matchText、解冻方式、固定分钟数）。落盘
为独立 JSON `<DATA_DIR>/extension-data/key-rotator/key-rotator.json`，扩展自管理；外部手改文件后 mtime
变化自动重载。

```jsonc
{
  "providers": {
    "<providerId>": {
      "strategy": "round-robin",        // round-robin 按序 | random 随机
      "autoDisable": {
        "matchText": "429",             // 错误文本包含此关键词才禁用；留空 = 关闭
        "recover": "fixed",             // fixed 固定分钟 | until-midnight 到明天本地 0 点
        "fixedMinutes": 30
      },
      "keys": [                          // 轮换池：明文 key 字符串
        { "key": "sk-aaaa", "disabled": false, "recoverAt": null },
        { "key": "sk-bbbb", "disabled": false, "recoverAt": null }
      ]
    }
  }
}
```

### 保存语义

- 与现有 key **按 key 值合并**：已有 key 保留禁用/恢复状态，删除的移除，新增的
  重置启用——保存表单不会意外解冻冷却中的 key；要手动解冻，先删掉该行保存、
  再重新添加。

## 自动禁用与解冻

| 项 | 说明 |
|---|---|
| 触发 | assistant 错误文本包含 `matchText`（如 `"429"`，依赖上游错误文案格式） |
| 归因 | lastPick + 10s 归因窗口（超窗放弃，不误禁健康 key） |
| 解冻 | `fixed`：N 分钟后；`until-midnight`：明天本地 0 点。轮询时惰性解冻并写回文件 |
| 池耗尽 | 池非空且全部 key 禁用时直接抛错（含 providerId 与最近 `recoverAt`），绝不回退主 key，直至恢复或手工解禁 |
| 停用 | 扩展管理页 disable 后 wrapper 惰性热停（轮换/禁用全部停用） |

## 覆盖边界与限制

- 仅列出 `models.json` 中 `apiKey` 非空且非无鉴权（`authMode !== "none"`）的 provider；**不支持** OAuth 订阅型、带 env 的
  网关型凭据（如 cloudflare/vertex）、无鉴权 provider（`authMode: "none"`）；
- 轮换 key 以 `{ type: "api_key", key }` 形式返回，鉴权由 pi-ai provider 层完成；
- 停止词即匹配文本：纯空白/空串关闭自动禁用，不会命中一切错误。

## 可靠性设计

- **不炸请求链路**：配置损坏/解析失败容错为空配置；所有 fs 异常只告警；
- **mtime 缓存**：`get()` 处于请求热路径，文件未变时零内容读取；
- **原子写**：同目录临时文件 + rename，新文件强制 0600；崩溃残留的临时文件在
  初始化时按 1h 时限清扫；
- **消毒层**：读入与保存双侧统一清洗——不可见字符剥离、重复项去重、原型键
  （`__proto__` 等）防护、上限封顶（1000 provider / 100 key / key 4096 字符 /
  matchText 1024 / fixedMinutes 1～527040），非法条目丢弃而非报错；
- **模块级单例**：运行时为 globalThis Symbol.for（seedagent.key-rotator.runtime）
  钉扎单例（A4 删除已回退——「无双宇宙」论断被实证推翻，且本扩展实际在用：
  错误上报链（index.ts）与 routes 链双链触达 runtime）。

## 文件

| 文件 | 职责 |
|---|---|
| `index.ts` | 扩展本体：GenerationTask afterResponse 错误上报（defineExtension 官方形态） |
| `routes.ts` | 路由注册：credential-store wrapper 注册（轮换本体）+ 设置表单挂载 |
| `rotator.ts` | 轮换策略核心（pickKey / reportProviderError / credentialStoreWithRotation 装饰器） |
| `config.ts` | 配置读写（mtime 缓存、原子写、消毒） |
| `settings-form.ts` | WebUI 设置表单（provider 卡片渲染与保存合并/校验逻辑） |
| `runtime.ts` | 进程级单例 + 崩溃残留临时文件清扫 |


### 本地凭据保护

凭据 JSON 由宿主通用存取接口读写；未启用保护时保持现有文件格式，启用后宿主只接受受保护数据，读取/解密错误不会当成空配置或自动覆盖。启用现有数据的保护时，请先停止服务，再由用户明确运行宿主离线迁移，并逐项指定 `--extension-file key-rotator/key-rotator.json`；不自动猜测扩展文件或迁移其他设置。轮换配置全部在该文件；旧进程可能遗留的临时文件应由用户在离线迁移前检查处理。

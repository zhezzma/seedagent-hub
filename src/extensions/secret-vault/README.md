# secret-vault 扩展设计文档

**日期**: 2026-03-09 **状态**: 设计定稿 **作者**: 小段

---

## 1. 问题陈述

当 agent 执行涉及认证的 shell 命令时（如 `git clone` 私有仓库、`curl` 调用需要
API key 的接口），密钥存在以下泄露路径：

1. **LLM 上下文污染**：LLM 生成含密钥的命令，密钥进入会话历史，每次 LLM 调用都随
   messages 传送出去
2. **Tool Result 回显**：命令输出可能包含密钥原文（如 `echo $TOKEN`、错误日志）
3. **Prompt Injection 攻击**：恶意内容诱导 LLM 打印或传输密钥

---

## 2. 目标

- LLM **永远**不在上下文中看到任何密钥的真实值
- 命令**正常执行**，密钥在 OS 执行层注入
- 历史记录、日志中**不出现**真实密钥
- 对 LLM 的使用习惯改变**最小**（沿用 `{{secret:NAME}}` 占位符语法，自然直觉）
- **显式优于隐式**：哪些字段是密钥由 manifest.json 明确定义，不自动猜测

---

## 3. 架构

### 3.1 五道防线

```
┌─────────────────────────────────────────────────────────────┐
│                        LLM 上下文                            │
│  命令: git clone https://{{secret:GITHUB_TOKEN}}@...        │
│  历史: git clone https://[REDACTED:GITHUB_TOKEN]@...        │
└───────────────────────┬─────────────────────────────────────┘
                        │ before_agent_start（第一次）
                        ▼
┌─────────────────────────────────────────────────────────────┐
│     防线 1: system prompt 注入 (before_agent_start 钩子)     │
│     告知 LLM 可用密钥名+用途，只注入一次（injected flag）    │
└───────────────────────┬─────────────────────────────────────┘
                        │ tool_call 事件
                        ▼
┌─────────────────────────────────────────────────────────────┐
│     防线 2: 占位符注入 (tool_call 钩子)                      │
│     {{secret:GITHUB_TOKEN}} → ghp_realxxx...                │
│     直接 mutate event.input（同一对象引用），零额外开销       │
└───────────────────────┬─────────────────────────────────────┘
                        │ OS 层执行
                        ▼
┌─────────────────────────────────────────────────────────────┐
│     防线 3: 输出脱敏 (tool_result 钩子)                      │
│     stdout/stderr 中的真实密钥值 → [REDACTED:GITHUB_TOKEN]  │
└───────────────────────┬─────────────────────────────────────┘
                        │ 结果返回给 LLM
                        ▼
┌─────────────────────────────────────────────────────────────┐
│     防线 4: 上下文清洁 (context 钩子)                        │
│     每次 LLM 调用前扫描全部 messages，防止历史污染           │
└─────────────────────────────────────────────────────────────┘

防线 0: mtime 指纹懒重载（每次生成/ shell 执行前比对目录指纹，变更自动重扫，不在 session 切换时重复）
```

### 3.2 `tool_call` Input Mutation 机制

查阅 `pi-coding-agent` 源码 `wrapper.js`，确认：

```js
// wrapper.js 第 42 行
const callResult = await runner.emitToolCall({
    type: "tool_call",
    toolName: tool.name,
    toolCallId,
    input: params,   // ← params 对象引用传入事件
});

// wrapper.js 第 57 行
const result = await tool.execute(toolCallId, params, ...);  // ← 同一个 params
```

**结论**：在 `tool_call` handler 里直接修改
`event.input.command`，工具执行时自动使用修改后的值。无需 block +
re-exec，零额外开销。

### 3.3 占位符语法

```bash
git clone https://{{secret:GITHUB_TOKEN}}@github.com/user/repo.git
curl -H "Authorization: Bearer {{secret:CLOUDFLARE_API_TOKEN}}" https://...
GITHUB_TOKEN={{secret:GITHUB_TOKEN}} some-tool
```

---

## 4. Credentials 目录规范

### 4.1 目录结构

```
<DATA_DIR>/extension-data/secret-vault/credentials/
├── github/
│   ├── credential.json     ← 实际密钥数据
│   └── manifest.json       ← 描述文件（定义哪些字段是密钥）
├── cloudflare/
│   ├── credential.json
│   └── manifest.json
├── seedmail/
│   ├── credential.json
│   └── manifest.json
├── clawhub/
│   ├── credential.json
│   └── manifest.json
├── gog-auth/
│   ├── credential.json
│   └── manifest.json
├── gog-google-oauth/
│   ├── credential.json     ← 顶层展平，不使用嵌套结构
│   └── manifest.json
└── gotify/
    ├── credential.json
    └── manifest.json
```

**两个固定文件名**（不可更改）：

- `credential.json`：存储密钥数据，结构自由，但**顶层字段**直接映射
- `manifest.json`：描述规范，结构固定（见下）

> ⚠️ `credential.json` 应保持顶层平铺，不使用嵌套对象。如原始文件有嵌套（如
> Google OAuth），迁移时展平。

### 4.2 manifest.json 规范

```json
{
    "name": "服务名称（展示用）",
    "description": "服务整体描述",
    "secrets": {
        "SECRET_NAME": {
            "field": "credential.json 中的字段名",
            "description": "密钥用途描述，注入到 system prompt"
        }
    },
    "params": {
        "GITHUB_USERNAME": {
            "value": "octocat",
            "description": "GitHub 用户名"
        },
        "REPO_OWNER": {
            "value": "my-org",
            "description": "仓库所属组织"
        }
    }
}
```

| 字段          | 必填 | 说明                                                              |
| ------------- | ---- | ----------------------------------------------------------------- |
| `name`        | ✅   | 服务名，展示用                                                    |
| `description` | ✅   | 服务整体说明                                                      |
| `secrets`     | ✅   | 密钥映射：`SECRET_NAME` → `{ field, description }`                |
| `params`      | ❌   | 公开参数：`PARAM_NAME` → `{ value, description }`，不保护、不脱敏 |

## 5. 组件设计

### 5.1 文件结构

```
src/extensions/secret-vault/
├── index.ts    # 扩展入口，注册所有钩子
├── vault.ts    # SecretVault 类（注入/脱敏/列表）
└── loader.ts   # 从 credentials 目录按 manifest 加载密钥
```

### 5.2 SecretVault 类（vault.ts）

```typescript
interface SecretEntry {
    name: string;
    value: string;
    description: string;
}
interface ParamEntry {
    name: string;
    value: string;
    description: string;
}
interface ServiceInfo {
    name: string;
    description: string;
    dir: string;
    secrets: SecretEntry[];
    params: ParamEntry[];
}

class SecretVault {
    private services: ServiceInfo[];
    private reverseEntries: Array<{ value: string; name: string }>; // 按长度降序

    addService(info: ServiceInfo): void;
    clear(): void; // reload 时重置
    listServices(): ServiceInfo[];
    list(): Array<{ name: string; description: string }>; // 不含真实值
    hasPlaceholder(text: string): boolean;
    inject(text: string): { result: string; unknowns: string[] };
    redact(text: string): string; // split+join，避免正则特殊字符问题
}
```

**脱敏关键设计**：`reverseEntries` 按 `value.length`
降序排列，长值优先替换，防止短值是长值子串导致误脱敏。

### 5.3 Loader（loader.ts）

- 并发读取所有服务目录（`Promise.all`）
- **mtime 缓存**：进程内 `Map<path, { mtime, parsed }>`，跨 reload 保留
- reload 时若文件未变化（mtime 相同），零 I/O，纯内存操作
- 静默跳过缺少 `manifest.json` 或 `credential.json` 的目录

### 5.4 事件钩子（index.ts）

| 钩子                 | 触发时机          | 作用                                               |
| -------------------- | ----------------- | -------------------------------------------------- |
| `before_agent_start` | 每次 agent 开始前 | 注入 system prompt（injected flag 保证只注入一次） |
| `tool_call`          | LLM 调用 bash 前  | 占位符注入（mutate input.command）                 |
| `tool_result`        | bash 执行后       | 输出脱敏                                           |
| `context`            | 每次 LLM 调用前   | 历史消息清洁                                       |

---

## 6. 性能设计

| 场景                  | 行为                                                                   |
| --------------------- | ---------------------------------------------------------------------- |
| 首次调用             | 扫描指纹 + 读取所有 credential.json + manifest.json，写入 mtime 缓存   |
| session 切换          | 无操作，vault 内存常驻                                                 |
| credentials 变更后    | 下次生成/ shell 执行时指纹比对，变化即 clear + 重扫；未变化零文件 I/O  |

> 已知局限：指纹基于 mtime，受内核粗粒度时钟限制（ext4 ~4ms/jiffy），
> 「同一 jiffy 内写入后立即触发」会漏检，且需再次变更 mtime 才自愈。
> 生产场景写入与下轮生成间隔远超 jiffy，不触发。
| tool_call（无占位符） | 仅检测正则，提前返回                                                   |
| tool_result（无密钥） | 对比前后字符串，相同则返回 undefined（不触发修改）                     |
| context（历史干净）   | 同上，无修改时返回 undefined                                           |

---

## 7. 错误处理

| 场景                         | 处理方式                            |
| ---------------------------- | ----------------------------------- |
| 引用未知密钥名               | block 命令，告知可用密钥列表和语法  |
| credentials 目录不存在       | warn 日志，扩展正常启动（功能降级） |
| manifest/credential 解析失败 | warn 日志，跳过该服务，继续加载其他 |
| 字段值为空字符串             | 不加入 reverseEntries，避免误脱敏   |

---

## 8. 安全边界

- 密钥只存在于**进程内存**，不写入任何文件或日志
- `vault.list()` 只返回密钥**名**和**描述**，不返回值
- 脱敏是 best-effort：基于已加载的已知密钥，无法防御未加载的密钥
- 不防御 LLM 被诱导逐字符打印密钥（高级攻击，超出范围）

---

## 9. 不在范围内（YAGNI）

- ❌ 密钥轮换 / TTL
- ❌ 加密存储（文件系统权限已足够）
- ❌ 细粒度权限（哪个 LLM 可访问哪个密钥）
- ❌ 审计日志
- ❌ loader 支持嵌套字段路径（credential.json 保持顶层平铺即可）

---

## 10. 验收标准

- [ ] `echo "{{secret:GITHUB_TOKEN}}"` 执行结果返回给 LLM 时显示
      `[REDACTED:GITHUB_TOKEN]`
- [ ] `git clone https://{{secret:GITHUB_TOKEN}}@github.com/user/repo.git`
      成功，LLM 历史无真实 token
- [ ] 引用 `{{secret:NONEXISTENT}}` 时命令被 block，LLM 收到可用密钥列表
- [ ] `/secrets` 命令列出所有密钥名+描述，无真实值
- [ ] 新增/修改 credential 后，下一次对话或 shell 调用自动生效（免重启）
- [ ] 未变化的文件在重扫时不触发文件读取（mtime 缓存生效）


### 本地凭据保护

凭据 JSON 由宿主通用存取接口读写；未启用保护时保持现有文件格式，启用后宿主只接受受保护数据，读取/解密错误不会当成空配置或自动覆盖。启用现有数据的保护时，请先停止服务，再由用户明确运行宿主离线迁移，并逐项指定 `--extension-file secret-vault/credentials/<dir>/credential.json`；不自动猜测扩展文件或迁移其他设置。每个真实账号目录单独指定；manifest.json 是描述和非敏感参数，不包含在凭据文件保护范围。

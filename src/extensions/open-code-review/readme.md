# open-code-review

seedagent 对 [alibaba/open-code-review](https://github.com/alibaba/open-code-review)（`ocr` CLI）的集成扩展。

- `code_review` 工具：`path`（必填，目标 git 仓库目录）+ review（未提交 diff）/ scan（整目录，`scanPath` 参数可透传 `--path` 限定范围）两种模式，行级发现 + severity 排序输出。
- 审查模型：**默认使用当前会话的模型**（`ctx.model`）零配置开箱即用；也可在扩展设置面板取消勾选「使用当前 session 模型」自定义 `reviewModel`（provider/model 级联下拉）。凭据从 seedagent 模型注册表解析，仅经环境变量注入 ocr 子进程；headers 型认证的 provider 会显式报错（ocr 只支持 token 型）。
- 注入的环境变量：`OCR_LLM_URL` / `OCR_LLM_TOKEN` / `OCR_LLM_MODEL` / `OCR_USE_ANTHROPIC`（anthropic 协议时）/ `OCR_ENABLE_TELEMETRY=0` / `OCR_NO_UPDATE=1`（禁 launcher 更新外呼）/ registry 附加 env。
- 配置：application.json 的 `extensions["open-code-review"]` 区块（与其他扩展同惯例）：兜底超时 `timeoutMinutes`（默认 15，上限 120）+ 可选审查模型 `reviewModel`（`"provider/model"` 合串，缺省跟随会话模型；配置后模型不在注册表会显式报错，不静默回退），均可在 settings-form 可视化配置；会话无模型且未配置 reviewModel 时工具报错。
- `OCR_BIN` 可覆盖二进制路径（信任边界：该变量允许指向任意可执行文件，仅应由信任环境设置）。
- 依赖：不随包内置。ocr（`@alibaba-group/open-code-review` launcher + 平台二进制）经扩展设置面板「安装 / 更新」按钮按需下载到数据目录（`<DATA_DIR>/ocr/`）；`OCR_BIN` 环境变量仍可覆盖。
- 技能：`skills/open-code-review/SKILL.md`，只进 /command 会话列表（UI 技能面板不显示），可被 agent 级 `disabledSkills` 单独关闭；扩展总开关在扩展面板（`disabledExtensions`）。

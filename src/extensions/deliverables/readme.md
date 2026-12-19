# deliverables — 产出物收集

每轮 AI 回复结束（`run_end`）时，汇报本会话本轮实际产生的文件变更：新建 / 修改 / 删除，
前端 `DeliverablesPanel` 中点击文件可直接打开 diff（git 区域）或文件内容。

## 采集模型

候选来源（仅工具输入；输出文本提及不作候选，见下）→ git 验证（最终关卡）：

| 来源 | 置信 | 说明 |
|---|---|---|
| `write` / `edit` 的 `path` 参数 | 高 | write 在 `tool_execution_start` 时 `existsSync` 判新建/覆盖 |
| `bash` / `powershell` 命令文本的写语法目标（`rm`/`del`/`mv` 源+目标/`cp` 目标/`tee`/`>` 重定向等，cd 线程化解析相对路径，Windows 特殊设备名排除；引号区间内的命令词/重定向符是数据不是语法——`echo "use > bar.md"` 不产生幻影写目标） | 低 | 必须被 git 确认 + pre-state/mtime 归因门 |
| 命令全文（含 heredoc 脚本体）的路径提及（带引号的任意字母扩展/含 `/`；无引号仅白名单扩展，压掉 io.open/os.path.join 等代码标识符；仅常规文件，目录不入册） | 低（mention） | 收集撒大网、验证做裁决：cd 线索拼路径，裸名全树定位（剪枝 Library/node_modules 等，grep.ts 同源清单）；仓内走 git+mtime 门，区域外走 mtime 门+并行让位 |

python/node 脚本的写动作在代码里（`io.open(p,'w')`），写语法抽取结构性看不见
（gamer-50134 实测：python3 - <<EOF 改 spec 文档整轮零候选，且文档在无 git
仓目录，脚本归因的枚举器也为空 → 双盲）。提及是比写语法目标更弱的证据：
提及≠动作，所以额外过并行让位（他方认领/他方 shell 窗口重叠即让位，
宁漏勿报；提及不参与 toolClaims 认领（提及不是动作，不能挡并行会话的
提及候选归因）。提及的 mtime 判据收紧为「落本会话自身 shell 窗口」：
脚本写盘必在自身窗口内，外部写入者轮内任意时刻的改动不冒领。

git 验证规则（run_end 时全仓 `git status`）：

- 候选 ∩ 变化表 → 报出（带 repo + porcelain 状态 → 前端可点 diff）
- 删除候选（rm/git rm/mv 源）需 pre-state 证据：tool_execution_start 时刻的
  existsSync 快照（shellExisted）——执行前不存在的路径不认领（rm -f 幻影
  文件/并行会话已删的路径）
- （repo 内）低置信候选 status 干净 → 丢弃（只是被提到，没真改；git 的干净
  判定可信，避免 cp 同内容误报）
- （repo 内）低置信候选命中 git 变化 → 仍需 mtime 归因门（mtime ≥ 本轮开始
  − 容差）：git 脏 ≠ 本轮所致。两个例外：显式 rm 目标（change=deleted）
  文件已消失无 mtime，git D + 本轮命令成功 + pre-state 快照即证据；
  start 快照证明本轮新建的目标（shellExisted === false，mv/cp/重定向目标）
  豁免——同盘 rename 保留源文件 mtime，mv 既有文件的目标 mtime 必早于
  本轮开始，无豁免则目标侧系统性漏报。write/edit（高置信）本轮调用成功
  即本轮落盘，无需此门
- 输出文本路径不作候选（v1.1 移除）：提及≠动作——grep/vitest/ls 的输出
  列出并行会话/历史文件即误报（实测 35444 六连、36781 reply-prediction）。
  脚本间接产出的兜底是命令全文的提及宽收集（上表 mention 行）
- 区域外（workspace 外/无仓目录）：git 无法裁决，以文件系统实效直报——
  rm 目标已消失（且非本轮 write 新建的净零——只新建的「写了又删」才是
  净零，覆盖写后删是净删除，不豁免）→ 删除；tool-input 写目标在盘上 →
  修改（低置信候选同仓内标准补 mtime 门：区域外无 git 关卡，「在盘上」
  不等于本轮改过；start 快照证新建的豁免）；提及候选必须 mtime 新 +
  无他方认领/窗口重叠。tool-output 路径提及不作候选（仓内仍走 git 确认）
- 变化表中不在候选的文件一律不报——git 与 mtime 是验证手段，不是产出
  来源：无工具输入证据（write/edit/写语法/提及）的变更不冒领。曾以
  「mtime 撞窗反推脚本产出」兜底 `python build.py` 类脚本间接写，但只读
  命令的执行窗口与外部写入（用户手改/IDE 自动保存）在 mtime 证据上无法
  区分（2414 实测：用户在 Unity 保存 prefab 恰落只读 git diff 命令窗口，
  被冒领为本会话「脚本产出」）——宁漏勿报，反向归因已移除
- 候选在册但 status 干净 → 补查 `git log --since`（AI 中途 commit 把变化移出了
  status；--name-status 字母作 change 源，新建后提交报 created）→ 报出并带
  commit 短哈希。低置信/提及候选同样适用（gamer-50566），但需 mtime 旁证：
  本会话脚本真写盘必落自身 shell 窗口（commit 不改 mtime，own-window 复判
  仍有效——同时兑底 --since 同秒历史提交混入与并行会话提交的冒领）；提及
  再叠加他方认领/窗口让位（与 status 脏分支同标准）；deleted 候选同样过
  pre-state 门（rm -f 幻影/并行会话已删不冒领）。log 未命中时低置信
  维持丢弃（没真改）；高置信 + 文件在盘 → `git check-ignore` 裁决：
  ignored（git 无法作证的真产出）→ 报出但不打 diff；非 ignored 的
  干净（tracked 空转 write/被外部还原，无净变化）→ 丢弃（git 干净本身
  是「无变化」硬证据）。check-ignore 失败时保守报出

失败的工具调用不入册（`toolResult.isError`），防止「edit 失败但文件本来就有历史脏改」
被冒领为本轮产出。

## 并行写入者认领让位

同一工作区内多个会话可并行（独立 fork 各自的会话身份）。并行会话的
write/edit/shell 写目标与提及候选的 mtime 门同刻重叠时，环境证据分不清
「我的命令期间改的」和「并行写入者同刻写的」（实测：并行会话的 edit
曾被 mtime 撞窗归因冒领）。裁决机制：

- **认领登记**：各会话的工具执行在 `tool_execution_start` 时刻对写目标
  （绝对路径）登记认领（模块级 `Map<abs, Map<sessionId, at>>` 按会话分槽，
  TTL 30min、总量 2000 上限）；失败调用的认领保留（「我试过改它」仍是
  排除他人误领的证据）
- **让位**：提及候选的 mtime 门发现目标已被其他会话认领 → 不报
  （直接证据 > mtime 推定）；本会话自己的工具输入主路不受影响
- **shell 窗口让位**：提及候选的 mtime 须落本会话自身 shell 窗口——
  各会话的 bash/powershell 执行时段登记（start 开窗 / end+run_end 闭窗，
  TTL 同认领），若其他会话窗口也覆盖该 mtime → 双会话窗口重叠歧义 →
  不报（宁漏勿报；完全同步歧义下本会话自己的提及产出同样不报，
  写目标直接可见的 cat>/重定向仍正常报出）
- heredoc 体在候选抽取前整段摘除（体内引号无 shell 语义，不摘会被引号
  剥离链式错配吃掉 `cat > gen.py <<'EOF'` 头部写目标——main-3816/3774
  同步测试实测）

## 已知边界

- 脚本内拼接的文件名（`f"{base}.bak"`）字面不可见：提及收集无能为力，
  仓内与区域外均漏报（反向归因已移除，无行为证据不冒领——宁漏勿报）。
  定位扫描有预算上限（20 万条目/名 10 命中），超大树静默截断

- `.gitignore` 区域的产出只报不打 diff（点击直接看文件；由
  `git check-ignore` 裁决，空转 write 不再混入）
- 轮内改回原样（净零变化）不报——git 视角无变化，本就该如此；净零豁免
  只认「本轮 write 新建后删」（覆盖写后删是净删除，pre-state+命令成功+
  文件消失证据链完整，照报 deleted）；git status D 是轮末终态硬证据，
  写动作标签（modified）让位于删除终态
- 脚本间接产出（拼接文件名/深链写盘/nohup 后台延迟落盘）不作反向兜底
  → 漏报；命令文本可见的脚本写盘由提及宽收集承接
- `rm` 未跟踪文件：git 盲区，凭「命令成功 + 执行前存在（pre-state 快照）+
  文件已消失 + 非本轮 write 新建的净零」直报（无 diff 可点）；`;` 连接下 rm 段失败
  但整条命令成功、heredoc 体内的命令文本等启发式边角可能误报（低概率，
  git commit 段已守卫）
- 失败命令的 start 快照同样入册（start 时刻不知成败）：失败写命令记下
  `shellExisted=false` 后，若该路径恰好被并行会话创建且本会话另一命令
  提及——`=== false` 的新建豁免会跳过 mention 让位门（四重巧合的窄
  冒领面，接受：修复需重构快照时序，收益不成比）
- 子代理会话是独立 conversation，其写盘不在本观察者的分支条目内；
  主会话 git 状态里它们表现为"无法归因的变更"而被跳过（不冒领优先）
- 展示口径是"每轮增量"（followUp 连续追问时每段报自己的产出）

## 汇报通道

`active.postCustomMessage("deliverables", { files, summary })`——同 notify /
question-render 先例：落 transcript、刷新重连后可见、不进 LLM 上下文。

实时送达：run_end 收尾工作登记进 `sharedRunEndWork()` 契约
（`@/agent/contracts/run-end-work.ts`）——流式端点写 done 前排空（3s 上限），
回执先于 done 接序到达，done 恒为流的最后一条事件。超时放行时降级为
刷新可见（durable 兑底）。

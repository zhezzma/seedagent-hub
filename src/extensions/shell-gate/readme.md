# Shell 门禁（shell-gate）

非交互宿主（rpc-only）下的交互式命令**拦截**扩展（原名 `interactive-shell`，2026-10 更名——本扩展不提供交互 shell，而是拦截需要交互终端的命令；对齐 `permission-gate` 命名）：识别需要交互终端的命令并**拒绝执行**，返回占位失败结果（fail-closed），避免交互式 CLI 在无终端宿主里挂死。

守门点有两处，共用 `@/utils/interactive-commands.ts` 的同一份检测与文案：

- 模型路径：bash 工具的 `before_tool` 会话钩子（旧 `user_bash` 事件在 0.87.1 HookMap 已不存在）——模型驱动的 bash 执行全部走 bash 工具，命中即 block；
- 用户路径：宿主 `!`/`!!` 命令在 `CommandHandler.handleBashCommand` 前置检查（2026-10 补齐，旧实现完全绕过守门，`!vim`/`!ssh` 会直接挂死）。

## 自动识别

以下命令会被自动判定为交互式并拦截：

- 编辑器：`vim` `nvim` `vi` `nano` `emacs` `pico` `micro` `helix(hx)` `kakoune`
- 分页器：`less` `more` `most`
- Git 交互操作：`git add -p/-i` `git stash -p` `git reset -p` `git checkout -p` `git difftool` `git mergetool` 等

子命令级识别：按 `&&`/`||`/`;`/`|`/换行切分且感知引号，`cd x && vim a`、`cat x | less`、多行粘贴的 `echo hi\nvim file` 均能命中，而 `git commit -m` / `git rebase --abort` 等非交互变体不误拦。

## `!i` 前缀

未被自动识别但确实需要交互终端的命令（如 `git commit` 不带 `-m`、登录类 CLI），可加 `!i` 前缀显式标记：

```
!i git commit
!i gh auth login
```

在本宿主中 `!i` **不会**真正交互执行——它显式声明意图，使命令命中守门拿到干净的占位拒绝，而不是漏拦后在无终端宿主里挂死。

## 拦截行为

命中的 bash 工具调用被 `before_tool` 钩子 block，`!` 命令被前置检查拦截，均返回占位原因：

```
(interactive commands are not supported by this host)
```

## 已知边界

- 环境变量前缀（`PAGER=less git log`）与前导包装（`sudo vim`）暂不识别，仍会漏拦——前缀剥离属检测策略变更，待立项；
- 非 TUI 宿主下不接管终端、不运行命令——需要真交互请在有终端的本地环境执行。

/**
 * Windows 路径检测（保存校验用，纯字符串函数，不依赖平台与 shell 探测）：
 * 找出 shell 命令里会被 bash 吞掉反斜杠的盘符路径。
 *
 * bash 解析命令字符串时，未加引号的 `\` 是转义符：`D:\x\y.ps1` → `D:xy.ps1`，
 * PowerShell 随即报 -File 文件不存在（退出码 127）。引号内（"..." / '...'）的反斜杠
 * 是字面量、`\\` 是用户有意的转义（解析为单个 `\`），两者都不是问题。
 *
 * 已知边界（有意不处理，记在这里免得重新踩）：
 * - 假阳性：heredoc 体内（只转义 `\$ \\ \` \n`）与 `# 注释`里的 `D:\x` 会被拦——文案里的
 *   「改用正斜杠」是通用出口；
 * - 假阴性：`C:\\x\y`（只看冒号后第一个 `\`）、`$'D:\x'`（ANSI-C 引号被当普通单引号剥掉）。
 */

/** 引号包裹段："..."（含 `\.` 转义，避免 `"a\"b"` 提前闭合）与 '...'。 */
const QUOTED_SPAN_RE = /"(?:[^"\\]|\\.)*"|'[^']*'/g;

/**
 * 首个未加引号的盘符路径（`X:\` 且反斜杠后不紧跟第二个 `\`），取到下一个空白或
 * shell 元字符为止；没有则 undefined。
 */
export function findUnquotedWindowsPath(command: string): string | undefined {
    // 先剥掉引号段：bash 下引号内的反斜杠是字面量，不算问题
    const stripped = command.replace(QUOTED_SPAN_RE, "");
    // `\b` 保证盘符前不是字母数字（`ABC:\x` 不是路径）；`(?!\\)` 排除用户有意的 `\\`
    return stripped.match(/\b[A-Za-z]:\\(?!\\)[^\s"'`|&;<>()$]*/)?.[0];
}

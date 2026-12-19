export type FileStatus = "M" | "A" | "D" | "R" | "C" | "U" | "T" | "?";

export interface FileChange {
    path: string;
    status: FileStatus;
    oldPath?: string;
}

export interface ParsedStatus {
    branch: string | null;
    upstream: string | null;
    ahead: number;
    behind: number;
    staged: FileChange[];
    unstaged: FileChange[];
    untracked: FileChange[];
}

const RENAME_OR_COPY = new Set(["R", "C"]);

/** 解析 `git status --porcelain=v1 -b -uall -z` 的 stdout */
export function parsePorcelainV1Z(stdout: string): ParsedStatus {
    // -z 模式下整个 stdout 用 NUL 分隔；末尾通常带 NUL，split 后会有一个空段
    const segs = stdout.split("\0");
    if (segs.length > 0 && segs[segs.length - 1] === "") segs.pop();

    const result: ParsedStatus = {
        branch: null,
        upstream: null,
        ahead: 0,
        behind: 0,
        staged: [],
        unstaged: [],
        untracked: [],
    };

    if (segs.length === 0) return result;

    // 第一条：branch header
    const header = segs[0];
    if (header.startsWith("## ")) {
        parseBranchHeader(header.slice(3), result);
    }

    let i = 1;
    while (i < segs.length) {
        const line = segs[i];
        if (line.length < 3) {
            i++;
            continue;
        }
        const x = line[0];
        const y = line[1];
        // 普通记录格式：XY<space><path>
        const path = line.slice(3);

        // 防御：path 为空时跳过（git 不会真的产生这种输出，纯防 buffer 错切）
        if (!path) {
            i++;
            continue;
        }

        if (x === "?" && y === "?") {
            result.untracked.push({ path, status: "?" });
            i++;
            continue;
        }

        let oldPath: string | undefined;
        if (RENAME_OR_COPY.has(x) || RENAME_OR_COPY.has(y)) {
            // 下一段是 oldPath
            oldPath = segs[i + 1];
            i += 2;
        } else {
            i++;
        }

        if (x !== " " && x !== "?") {
            result.staged.push({
                path,
                status: x as FileStatus,
                ...(oldPath ? { oldPath } : {}),
            });
        }
        if (y !== " " && y !== "?") {
            result.unstaged.push({
                path,
                status: y as FileStatus,
                ...(oldPath ? { oldPath } : {}),
            });
        }
    }

    return result;
}

function parseBranchHeader(header: string, out: ParsedStatus): void {
    // 形态（已知 git 输出的所有 branch header）：
    //   "main"
    //   "main...origin/main"
    //   "main...origin/main [ahead 1, behind 2]"
    //   "main...origin/main [gone]"           upstream 被删
    //   "HEAD (no branch)"                    旧版 git 的 detach 表述
    //   "(HEAD detached at abc123)"           git ≥ 2.x 的 detach 表述
    //   "(HEAD detached from origin/main)"
    //   "No commits yet on main"              空仓库
    if (
        header.startsWith("HEAD (no branch)") ||
        /^\(HEAD detached (at|from) /.test(header)
    ) {
        out.branch = null;
        return;
    }
    if (header.startsWith("No commits yet on ")) {
        out.branch = header.slice("No commits yet on ".length).trim() || null;
        return;
    }

    const trackingMatch = header.match(/^(.+?)\.\.\.(\S+)(?:\s+\[(.+)\])?$/);
    if (trackingMatch) {
        out.branch = trackingMatch[1];
        out.upstream = trackingMatch[2];
        const meta = trackingMatch[3];
        if (meta) {
            const aheadM = meta.match(/ahead (\d+)/);
            const behindM = meta.match(/behind (\d+)/);
            if (aheadM) out.ahead = parseInt(aheadM[1], 10);
            if (behindM) out.behind = parseInt(behindM[1], 10);
            // [gone] 不影响 ahead/behind，已是默认 0
        }
        return;
    }

    // 没有 upstream（纯本地分支）
    out.branch = header.trim() || null;
}

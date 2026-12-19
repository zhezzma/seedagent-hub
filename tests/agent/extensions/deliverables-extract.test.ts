/**
 * deliverables 纯函数层单测（extract.ts）：候选抽取正则、git 状态归并、
 * 路径归一、仓发现。采集→git 验证模型的采集侧正确性锚点。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
    buildStatusMap,
    changeOf,
    discoverRepos,
    extractShellMentionedPaths,
    extractShellWriteTargets,
    locateByBasenames,
    toAbsPath,
    tokenize,
} from "@/extensions/deliverables/extract.js";
import type { ParsedStatus } from "@/server/workspace/parse-status.js";

const CWD = "D:/ws/proj";

describe("toAbsPath", () => {
    it("相对路径按 cwd 解析并统一正斜杠", () => {
        expect(toAbsPath("src/foo.ts", CWD)).toBe("D:/ws/proj/src/foo.ts");
    });
    it("绝对路径原样保留（剥 Windows 扩展前缀与 UNC 前缀，跨平台折叠 ..）", () => {
        expect(toAbsPath("D:\\x\\y.ts", CWD)).toBe("D:/x/y.ts");
        expect(toAbsPath("\\\\?\\D:\\x\\y.ts", CWD)).toBe("D:/x/y.ts");
        expect(toAbsPath("D:\\a\\b\\..\\c.ts", CWD)).toBe("D:/a/c.ts");
        expect(toAbsPath("\\\\?\\UNC\\server\\share\\dir\\a.ts", CWD)).toBe("//server/share/dir/a.ts");
        expect(toAbsPath("//server/share/dir/../a.ts", CWD)).toBe("//server/share/a.ts");
        expect(toAbsPath("../other/file.ts", CWD)).toBe("D:/ws/other/file.ts");
    });
    it("双前导斜杠歧义：跨平台 UNC 语义优先（既有取舍，复审 P2 判定为设计不变量而非缺陷）", () => {
        // `//a/b` 在 POSIX 上是手误双斜杠、在 Windows 上是 UNC——字典上不可区分。
        // 本仓选择「跨平台 UNC 优先」（Windows 部署的 UNC 路径在 Linux 会话里也会出现），
        // 上方 `//server/share` 用例已固化；此处钉住该取舍，避免再被当作 bug 反复"修"。
        // UNC 语义一以贯之：//tmp 视作共享根，`..` 不能上溯到根之外（Node win32 同款）
        // cwd 用 POSIX 形态：即便宿主是 Linux，双前导斜杠仍按 UNC（不随上下文降级）
        expect(toAbsPath("//tmp/foo/../bar.ts", "/workspace/proj")).toBe("//tmp/foo/bar.ts");
    });
    it("剥首尾引号与空白", () => {
        expect(toAbsPath(' "out/a.js" ', CWD)).toBe("D:/ws/proj/out/a.js");
    });
    it("空串返回空串", () => {
        expect(toAbsPath("", CWD)).toBe("");
    });
});

describe("tokenize", () => {
    it("引号内空格不切分、flag 跳过", () => {
        expect(tokenize('-rf "a b.txt" c.log')).toEqual(["a b.txt", "c.log"]);
    });
});

describe("extractShellWriteTargets（输入侧候选）", () => {
    it("rm 带 flag + 多目标", () => {
        expect(extractShellWriteTargets("rm -rf temp.log cache/old.dat")).toEqual([
            { path: "temp.log", deleted: true },
            { path: "cache/old.dat", deleted: true },
        ]);
    });
    it("git rm 也算删除（删除语法属于 rm 家族）", () => {
        expect(extractShellWriteTargets("git rm -f src/old.ts")).toContainEqual({ path: "src/old.ts", deleted: true });
    });
    it("PowerShell：Remove-Item / Move-Item", () => {
        expect(extractShellWriteTargets("Remove-Item -Force temp.log")).toContainEqual({ path: "temp.log", deleted: true });
        expect(extractShellWriteTargets("Move-Item a.ts b.ts")).toEqual([
            { path: "a.ts", deleted: true },
            { path: "b.ts", deleted: false },
        ]);
    });
    it("mv/cp 取末操作数（目标）；mv 家族源操作数也算删除，cp 源不删", () => {
        expect(extractShellWriteTargets("mv src/a.ts dst/a.ts")).toEqual([
            { path: "src/a.ts", deleted: true },
            { path: "dst/a.ts", deleted: false },
        ]);
        expect(extractShellWriteTargets("cp a.js dist/a.js")).toEqual([{ path: "dist/a.js", deleted: false }]);
        expect(extractShellWriteTargets("git mv old.ts new.ts")).toEqual([
            { path: "old.ts", deleted: true },
            { path: "new.ts", deleted: false },
        ]);
    });
    it("多行引号串整体剥离：commit 消息/node -e 脚本文本不产生候选", () => {
        const commitCmd = `git commit -m "feat: x
- shell 删除候选（rm/git rm/mv 源）需 pre-state 快照
- cd 线程化解析（cd sub && rm a.log 相对路径不错位）；git commit 段守卫"`;
        expect(extractShellWriteTargets(commitCmd)).toEqual([]);
        expect(extractShellWriteTargets('node -e "const a = 1;\nrmUnused(x)\ncp(x, y)"')).toEqual([]);
    });
    it("单行引号串保留（含空格的路径）", () => {
        expect(extractShellWriteTargets('rm "a b.txt"')).toEqual([{ path: "a b.txt", deleted: true }]);
    });
    it("Windows 特殊设备名不作候选（existsSync 恒真）", () => {
        expect(extractShellWriteTargets("npm test > NUL 2>&1")).toEqual([]);
        expect(extractShellWriteTargets("node x.js > NUL.txt")).toEqual([]);
        expect(extractShellWriteTargets("python build.py 2> /dev/null")).toEqual([]);
        expect(extractShellWriteTargets("node x.js > out.log")).toEqual([{ path: "out.log", deleted: false }]);
    });
    it("重定向目标（> / >> / 2>）", () => {
        expect(extractShellWriteTargets("python build.py > out.log")).toContainEqual({ path: "out.log", deleted: false });
        expect(extractShellWriteTargets("npm test 2> err.txt")).toContainEqual({ path: "err.txt", deleted: false });
    });
    it("引号内的 > 不是重定向（幻影写目标，低-4）", () => {
        // 引号串是数据不是语法：`use > bar.md` 是 echo 的输出文本——修复前
        // 重定向正则在原始文本扫描捕获 bar.md" 剥引号成写语法等级候选，
        // 绕过提及级并行让位门（证据等级倒挂）
        expect(extractShellWriteTargets('echo "use > bar.md"')).toEqual([]);
        expect(extractShellWriteTargets("grep 'a > b' src/*.ts")).toEqual([]);
        expect(extractShellWriteTargets('sed "s/>//g" in.md > out.md')).toEqual([{ path: "out.md", deleted: false }]);
        // 引号包目标仍是真重定向（含空格路径靠它）
        expect(extractShellWriteTargets('echo hi > "my file.txt"')).toEqual([{ path: "my file.txt", deleted: false }]);
    });
    it("引号内的命令词不是命令（幻影删除/移动目标，低-4 同族）", () => {
        // `please rm foo.md` 是 echo 的输出文本；rm 前的空格命中命令词正则
        expect(extractShellWriteTargets('echo "please rm foo.md"')).toEqual([]);
        expect(extractShellWriteTargets('echo "mv a.ts to trash"')).toEqual([]);
        // 引号包真目标仍正常
        expect(extractShellWriteTargets('rm "a b.txt"')).toEqual([{ path: "a b.txt", deleted: true }]);
    });
    it("只读命令不产生候选", () => {
        expect(extractShellWriteTargets("cat src/a.ts && ls -la src/")).toEqual([]);
        expect(extractShellWriteTargets("grep foo src/*.ts")).toEqual([]);
    });
    it("git commit（提交不是写文件）不产生候选", () => {
        expect(extractShellWriteTargets("git commit -m 'x'")).toEqual([]);
    });
    it("未引号的 commit 消息里出现命令词不误配（git commit 段守卫）", () => {
        expect(extractShellWriteTargets("git commit -m rm legacy && echo done")).toEqual([]);
    });
    it("cd 线程化：相对段累积，目标挂 hint 前缀", () => {
        expect(extractShellWriteTargets("cd scratch-dlv && rm debug.log")).toEqual([{ path: "scratch-dlv/debug.log", deleted: true }]);
        expect(extractShellWriteTargets("cd sub && cd deeper && mv a.ts b.ts")).toContainEqual({ path: "sub/deeper/b.ts", deleted: false });
    });
    it("绝对 cd 替换 hint（跨平台含 Windows 盘符）；绝对写目标不拼前序相对 cdHint；cd - / ~ 不可解保持不变", () => {
        expect(extractShellWriteTargets('cd "D:/ws/x" && rm a.log')).toEqual([{ path: "D:/ws/x/a.log", deleted: true }]);
        expect(extractShellWriteTargets('cd sub && cd "D:/ws/x" && rm a.log')).toEqual([{ path: "D:/ws/x/a.log", deleted: true }]);
        expect(extractShellWriteTargets('cd sub && echo hi > "D:/out/a.log"')).toEqual([{ path: "D:/out/a.log", deleted: false }]);
        expect(extractShellWriteTargets("cd sub && cd - && rm a.log")).toEqual([{ path: "sub/a.log", deleted: true }]);
    });
    it("PowerShell Set-Location 线程化", () => {
        expect(extractShellWriteTargets("Set-Location sub; Remove-Item -Force x.tmp")).toEqual([{ path: "sub/x.tmp", deleted: true }]);
    });
    it("2>&1 的 fd 数字不作目标", () => {
        expect(extractShellWriteTargets("npm test 2>&1")).toEqual([]);
    });
    it("heredoc 体摘除：cd+cat>file<<'EOF' 的写目标不再被引号错配剥掉（main-3816 实测形态）", () => {
        // 修复前：引号剥离把 cd 路径引号与 python 体内引号链式错配成「多行引号串」，
        // ` && cat > gen.py <<'EOF'` 整段被剥 → gen.py 零抽取 → 认领缺失 → 并行会话冒领
        const cmd = 'cd "D:/ws/scratch" && cat > gen.py <<\'EOF\'\nfrom pathlib import Path\n\nPath("report.txt").write_text("generated by gen.py\\n", encoding="utf-8")\nprint("done")\nEOF\npython gen.py && cat report.txt';
        expect(extractShellWriteTargets(cmd)).toEqual([{ path: "D:/ws/scratch/gen.py", deleted: false }]);
    });
    it("heredoc 体摘除：未加引号标记（<<EOF）与带尾随命令同样适用", () => {
        expect(extractShellWriteTargets("cat <<EOF > f.txt\nsome line\nEOF")).toEqual([{ path: "f.txt", deleted: false }]);
        expect(extractShellWriteTargets("cat > g.py <<PY\nx = 1\nPY\necho ok")).toEqual([{ path: "g.py", deleted: false }]);
    });
    it("heredoc 摘除吞尾换行：体后跟带引号的 echo 段不再被引号错配吃掉（main-3816 重测实测）", () => {
        // 修复前：摘体残留换行，引号剥离把 cd 引号与 echo "---" 引号错配成多行串，
        // ` && cat > gen.py <<PY` 头部整段被剥 → gen.py 零抽取（上轮同形状无后续
        // echo 引号段才幸免）
        const cmd = 'cd "D:/ws/s2" && cat > gen.py <<\'PY\'\nfrom datetime import datetime, timezone\nlines = [\n    "# report.txt",\n    f"generated_at: {datetime.now(timezone.utc).isoformat()}",\n]\nprint("wrote")\nPY\npython gen.py && echo "--- gen.py ---" && cat gen.py && echo "--- report.txt ---" && cat report.txt';
        expect(extractShellWriteTargets(cmd)).toEqual([{ path: "D:/ws/s2/gen.py", deleted: false }]);
    });
    it("heredoc 摘除不破多行引号消息剥离（回归）", () => {
        expect(extractShellWriteTargets('git commit -m "title\nrm a.log\ncd sub"')).toEqual([]);
    });
});

describe("buildStatusMap + changeOf（git 验证面）", () => {
    const parsed = (staged: Array<[string, string]>, unstaged: Array<[string, string]>, untracked: string[]): ParsedStatus => ({
        branch: "main",
        upstream: null,
        ahead: 0,
        behind: 0,
        staged: staged.map(([path, status]) => ({ path, status })),
        unstaged: unstaged.map(([path, status]) => ({ path, status })),
        untracked: untracked.map((path) => ({ path, status: "?" })),
    });

    it("staged+unstaged 并存合并 XY，mode 取工作区优先", () => {
        const map = buildStatusMap(parsed([["a.ts", "A"]], [["a.ts", "M"]], []));
        const change = map.get("a.ts")!;
        expect(change.x).toBe("A");
        expect(change.y).toBe("M");
        expect(change.mode).toBe("unstaged");
        // A 优先于 M：新文件又改过 → created
        expect(changeOf(change)).toBe("created");
    });
    it("仅 staged → mode=staged", () => {
        const map = buildStatusMap(parsed([["b.ts", "M"]], [], []));
        expect(map.get("b.ts")!.mode).toBe("staged");
        expect(changeOf(map.get("b.ts")!)).toBe("modified");
    });
    it("untracked → created + untracked mode", () => {
        const map = buildStatusMap(parsed([], [], ["new.ts"]));
        expect(changeOf(map.get("new.ts")!)).toBe("created");
        expect(map.get("new.ts")!.mode).toBe("untracked");
    });
    it("D 删除 / R 重命名优先级", () => {
        const map = buildStatusMap(parsed([["gone.ts", "D"]], [["old.ts", "R"]], []));
        expect(changeOf(map.get("gone.ts")!)).toBe("deleted");
        expect(changeOf(map.get("old.ts")!)).toBe("renamed");
    });
});

describe("extractShellMentionedPaths（脚本体提及宽收集）", () => {
    it("gamer-50134 实拍命令形状：cd + python3 heredoc，脚本体里的裸文件名被收下", () => {
        const command = [
            "cd /root/.seedagent/agents/gamer/workspace/docs/superpowers/specs && python3 - <<'EOF'",
            "import io",
            "p = '2026-10-12-unified-room-system-design.md'",
            "s = io.open(p, encoding='utf-8').read()",
            "s = s.replace('旧词', '新词')",
            "io.open(p, 'w', encoding='utf-8').write(s)",
            "EOF",
        ].join("\n");
        const { paths, cdHint } = extractShellMentionedPaths(command);
        expect(cdHint).toBe("/root/.seedagent/agents/gamer/workspace/docs/superpowers/specs");
        expect(paths).toContain("2026-10-12-unified-room-system-design.md");
        // 噪声不入册：代码标识符（点后缀不在白名单）、模式字符串、编码名
        expect(paths).not.toContain("io.open");
        expect(paths).not.toContain("s.replace");
        expect(paths).not.toContain("utf-8");
        expect(paths).not.toContain("旧词");
        expect(paths).not.toContain("EOF");
    });
    it("带引号的任意字母扩展都收；无引号裸 token 只收白名单扩展", () => {
        const { paths } = extractShellMentionedPaths("cat 'data/结果.bin'; echo done.txt >> log; python3 script.py");
        expect(paths).toContain("data/结果.bin"); // 含 / 且带引号
        expect(paths).toContain("done.txt"); // 裸 token + 白名单扩展
        expect(paths).toContain("script.py");
    });
    it("排除：flag、URL、纯数字、日期、设备名、单字母模式", () => {
        const { paths } = extractShellMentionedPaths("sed -n '53,75p' x.md --since=2026-10-12 curl https://a.com/b > NUL 'w' 'utf-8'");
        expect(paths).toEqual(["x.md"]);
    });
    it("cdHint 抗体内污染：heredoc 体里的 cd 文本/注释不覆盖头部真实 cd（评审 #1）", () => {
        const command = [
            "cd docs/specs && python3 - <<'OUTER'",
            "# cd backups before write",
            "os.chdir('/opt/app')  # cd /opt/app",
            "p = 'x.md'",
            "OUTER",
        ].join("\n");
        const { cdHint, paths } = extractShellMentionedPaths(command);
        expect(cdHint).toBe("docs/specs"); // 体内 cd 文本是数据不是语法
        expect(paths).toContain("x.md"); // 提及仍在全文上收
    });
    it("相对 cd 累积成线索；绝对 Windows cd 替换前序相对线索；最后一个 cd 生效", () => {
        const { cdHint } = extractShellMentionedPaths("cd docs && cd superpowers/specs && python3 - <<'EOF'\np='x.md'\nEOF");
        expect(cdHint).toBe("docs/superpowers/specs");
        const { cdHint: winHint } = extractShellMentionedPaths('cd docs && cd "D:/ws/specs" && python3 - <<\'EOF\'\np=\'x.md\'\nEOF');
        expect(winHint).toBe("D:/ws/specs");
    });
    it("空命令/无 cd", () => {
        expect(extractShellMentionedPaths("")).toEqual({ paths: [], cdHint: undefined });
        expect(extractShellMentionedPaths("python3 -c 'print(1)'").paths).toEqual([]);
    });
});

describe("locateByBasenames（裸名全树定位）", () => {
    const tempDirs: string[] = [];
    afterEach(() => {
        for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });
    it("按名定位；剪枝引擎缓存目录；同名多匹配全返回", async () => {
        const root = mkdtempSync(join(tmpdir(), "dlv-loc-"));
        tempDirs.push(root);
        mkdirSync(join(root, "docs", "specs"), { recursive: true });
        writeFileSync(join(root, "docs", "specs", "x.md"), "1");
        mkdirSync(join(root, "other"), { recursive: true });
        writeFileSync(join(root, "other", "x.md"), "2");
        // 剪枝目录里的同名文件不可见
        mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
        writeFileSync(join(root, "node_modules", "pkg", "x.md"), "3");
        mkdirSync(join(root, "Library"), { recursive: true });
        writeFileSync(join(root, "Library", "x.md"), "4");
        const hits = (await locateByBasenames(root, new Set(["x.md"]))).get("x.md")!;
        expect(hits).toHaveLength(2);
        expect(hits.some((hit) => hit.endsWith("docs/specs/x.md"))).toBe(true);
        expect(hits.some((hit) => hit.endsWith("other/x.md"))).toBe(true);
    });
    it("空名集零成本返回", async () => {
        expect(await locateByBasenames("/no-such-dir", new Set())).toEqual(new Map());
    });
    it("时间预算耗尽时静默截断返回已命中项", async () => {
        const root = mkdtempSync(join(tmpdir(), "dlv-loc-budget-"));
        tempDirs.push(root);
        mkdirSync(join(root, "sub"), { recursive: true });
        writeFileSync(join(root, "sub", "target.md"), "1");
        const located = await locateByBasenames(root, new Set(["target.md"]), 10, 200_000, 0);
        expect(located.get("target.md")).toEqual([]);
    });
});

describe("discoverRepos", () => {
    const tempDirs: string[] = [];
    afterEach(() => {
        for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });
    const makeRepo = (dir: string): void => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, ".git"), "stub");
    };

    it("根仓 → '.'；一级子仓；.worktrees/* 子仓", () => {
        const root = mkdtempSync(join(tmpdir(), "dlv-"));
        tempDirs.push(root);
        makeRepo(root);
        makeRepo(join(root, "subrepo"));
        makeRepo(join(root, ".worktrees", "wt1"));
        const repos = discoverRepos(root);
        const relPaths = repos.map((repo) => repo.relPath).sort();
        expect(relPaths).toEqual([".worktrees/wt1", ".", "subrepo"].sort());
        // 长前缀优先匹配交给调用方排序；这里验证 worktree absPath 落位
        expect(repos.find((repo) => repo.relPath === ".worktrees/wt1")!.absPath).toBe(join(root, ".worktrees", "wt1"));
    });
    it("非 git 目录 → 空表", () => {
        const root = mkdtempSync(join(tmpdir(), "dlv-"));
        tempDirs.push(root);
        expect(discoverRepos(root)).toEqual([]);
    });
});

/**
 * 内置预设与 agent 清单解析（纯逻辑，不起子进程）。
 *
 * 规则：三个内置预设（agy / claude / codex）在 PATH 上探测到可执行文件即自动
 * 启用，无需配置；配置里同别名的条目是覆盖（cwd / env / args，disabled 关掉）；
 * 显式写了 command 就不再探测（用户自己负责命令存在）；自定义别名可以用
 * preset: "<id>" 借预设的启动方式。没启用的原因（未安装 / 已禁用 / 配置无效）随结果
 * 带出——设置卡与启动日志的唯一出处。
 *
 * PATH 探测用临时目录 + 真实文件（含「同名目录」「无执行位」「空 PATH 段」这些坑）。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { AGENT_PRESETS, findExecutable } from "@/extensions/acp-agents/presets.js";
import {
    DEFAULT_HANDSHAKE_TIMEOUT_MS,
    DEFAULT_IDLE_TIMEOUT_MS,
    DEFAULT_PROMPT_TIMEOUT_MS,
    DEFAULT_STALL_TIMEOUT_MS,
    enabledAgents,
    loadConfig,
    resolveAgents,
    resolveGroups,
    resolveTimeouts,
    sanitizeToolId,
    type AcpAgentsConfig,
} from "@/extensions/acp-agents/config.js";
import { setAcpContext } from "@/extensions/acp-agents/ctx.js";

const getExtensionConfig = vi.fn(() => undefined as unknown);
setAcpContext({
    config: { get: getExtensionConfig },
    paths: { vendorDir: (s = "") => join(tmpdir(), "acp-config-test-vendor", s) },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
} as any);

const tempDirs: string[] = [];
afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** 造一个目录当 PATH 段：按名字放文件（缺省可执行），extra 决定形态。 */
function pathDir(files: Array<{ name: string; mode?: number; dir?: boolean }>): string {
    const dir = mkdtempSync(join(tmpdir(), "acp-path-"));
    tempDirs.push(dir);
    for (const file of files) {
        const target = join(dir, file.name);
        if (file.dir) {
            mkdirSync(target);
            continue;
        }
        writeFileSync(target, "#!/bin/sh\nexit 0\n");
        chmodSync(target, file.mode ?? 0o755);
    }
    return dir;
}
const BIN = Object.fromEntries(AGENT_PRESETS.map((preset) => [preset.id, preset.command]));
/** 探测全中（测试里「机器上三个都装了」）/ 全不中的桩。 */
const allInstalled = { findExecutable: (name: string) => (Object.values(BIN).includes(name) ? `/usr/local/bin/${name}` : undefined) };
const noneInstalled = { findExecutable: () => undefined };
const names = (resolved: ReturnType<typeof resolveAgents>) => resolved.agents.map((agent) => agent.alias);

describe("内置预设（启动命令对照各自官方文档 / 包元数据核实）", () => {
    it("三个：agy acp、claude-agent-acp、codex-acp；agy 已不在列（被 Antigravity 取代）", () => {
        expect(AGENT_PRESETS.map((preset) => [preset.id, preset.command, preset.args])).toEqual([
            ["agy", "agy", ["acp"]],
            ["claude", "claude-agent-acp", []],
            ["codex", "codex-acp", []],
        ]);
        for (const preset of AGENT_PRESETS) {
            expect(preset.displayName).toBeTruthy();
            expect(preset.install).toBeTruthy();
        }
        expect(AGENT_PRESETS.find((preset) => preset.id === "agy")).toMatchObject({
            displayName: "Antigravity",
            install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
            login: "agy acp --login",
            source: { kind: "script", posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash", verifyBin: "agy" },
        });
        expect(AGENT_PRESETS.find((preset) => preset.id === "claude")!.source).toEqual({ kind: "npm", package: "@agentclientprotocol/claude-agent-acp", bin: "claude-agent-acp" });
        expect(AGENT_PRESETS.find((preset) => preset.id === "codex")!.source).toEqual({ kind: "npm", package: "@agentclientprotocol/codex-acp", bin: "codex-acp" });
    });
});

describe("findExecutable：PATH 上的可执行文件探测", () => {
    it("按 PATH 顺序命中第一个；返回绝对路径", () => {
        const first = pathDir([{ name: "agy" }]);
        const second = pathDir([{ name: "agy" }]);
        expect(findExecutable("agy", { pathEnv: `${first}${delimiter}${second}` })).toBe(join(first, "agy"));
        expect(findExecutable("agy", { pathEnv: `${second}${delimiter}${first}` })).toBe(join(second, "agy"));
    });

    it("找不到 / 没执行位 / 同名的是目录 / PATH 为空 → undefined", () => {
        const dir = pathDir([{ name: "agy", mode: 0o644 }, { name: "codex-acp", dir: true }]);
        // 执行位校验只在 POSIX 生效（win32 不看 mode 位）
        if (process.platform !== "win32") expect(findExecutable("agy", { pathEnv: dir, platform: "linux", homeDir: "" })).toBeUndefined();
        expect(findExecutable("codex-acp", { pathEnv: dir, homeDir: "", localAppData: "" })).toBeUndefined();
        expect(findExecutable("agy", { pathEnv: "", homeDir: "", localAppData: "" })).toBeUndefined();
        // 空 PATH 段（相对路径语义，指当前目录）一律跳过，不拿 cwd 里的同名文件充数
        expect(findExecutable("agy", { pathEnv: delimiter, homeDir: "", localAppData: "" })).toBeUndefined();
    });

    it("PATH 上没有时查兜底目录：~/.local/bin（agy 官方脚本装这里）、/opt/homebrew/bin、/usr/local/bin", () => {
        const home = pathDir([]);
        const localBin = join(home, ".local", "bin");
        mkdirSync(localBin, { recursive: true });
        writeFileSync(join(localBin, "agy"), "#!/bin/sh\n");
        chmodSync(join(localBin, "agy"), 0o755);
        // 兜底目录是 POSIX 行为：显式传 platform:"linux" 使该用例在 Windows 上同样可验证
        const empty = pathDir([]);
        expect(findExecutable("agy", { pathEnv: empty, homeDir: home, platform: "linux" })).toBe(join(localBin, "agy"));
        // PATH 上有的优先于兜底目录（用户自己的安装不被覆盖）
        const custom = pathDir([{ name: "agy" }]);
        expect(findExecutable("agy", { pathEnv: custom, homeDir: home, platform: "linux" })).toBe(join(custom, "agy"));
    });

    it("PATH 上没有时查 Windows 兜底目录：%LOCALAPPDATA%\\agy\\bin（install.ps1 落点）与 WinGet\\Links", () => {
        const localAppData = pathDir([]);
        const agyBin = join(localAppData, "agy", "bin");
        mkdirSync(agyBin, { recursive: true });
        writeFileSync(join(agyBin, "agy.exe"), "");
        const empty = pathDir([]);
        expect(findExecutable("agy", { pathEnv: empty, platform: "win32", pathext: ".exe;.cmd", localAppData, homeDir: "" })).toBe(join(agyBin, "agy.exe"));
        // PATH 上有的优先于兜底目录
        const custom = pathDir([{ name: "agy.exe" }]);
        expect(findExecutable("agy", { pathEnv: custom, platform: "win32", pathext: ".exe;.cmd", localAppData, homeDir: "" })).toBe(join(custom, "agy.exe"));
    });

    it("缺省读 process.env.PATH；win32 按 PATHEXT 补扩展名（只要文件存在）", () => {
        // win32 只要求文件存在（不看执行位）。真实 PATHEXT 是大写 .CMD，由 Windows 文件系统忽略大小写匹配；
        // Linux 上测不了忽略大小写，这里用同大小写的 .cmd 测「补扩展名」这段逻辑
        const dir = pathDir([{ name: "agy.cmd", mode: 0o644 }]);
        expect(findExecutable("agy", { pathEnv: dir, platform: "win32", pathext: ".com;.cmd", homeDir: "", localAppData: "" })).toBe(join(dir, "agy.cmd"));
        expect(findExecutable("agy", { pathEnv: dir, platform: "win32", pathext: ".EXE", homeDir: "", localAppData: "" })).toBeUndefined();
        // Windows 全局 npm 会在同目录放无后缀 POSIX sh 与 .cmd：PATHEXT 必须优先于裸名
        const npmBin = pathDir([{ name: "claude-agent-acp", mode: 0o644 }, { name: "claude-agent-acp.cmd", mode: 0o644 }]);
        expect(findExecutable("claude-agent-acp", { pathEnv: npmBin, platform: "win32", pathext: ".exe;.cmd" })).toBe(join(npmBin, "claude-agent-acp.cmd"));
        // 不动真实 PATH：缺省分支只断言 node 自己能被找到（process.execPath 所在目录在 PATH 上是本机事实）
        expect(findExecutable("definitely-not-a-real-binary-xyz")).toBeUndefined();
    });

    it("win32 下过滤 PATHEXT 中非 .com/.exe/.bat/.cmd 的脚本后缀（不误命中 .js/.vbs/.msc）", () => {
        const dir = pathDir([
            { name: "agy.js", mode: 0o644 },
            { name: "agy.vbs", mode: 0o644 },
            { name: "agy.msc", mode: 0o644 },
        ]);
        expect(
            findExecutable("agy", {
                pathEnv: dir,
                platform: "win32",
                pathext: ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.MSC",
                homeDir: "",
                localAppData: "",
            }),
        ).toBeUndefined();
    });

    it("显式传 platform:'linux' 且 pathEnv 为冒号分隔的 POSIX 路径时，即使在 Windows 宿主机也按 ':' 拆分", () => {
        const posixBinDir = join(process.cwd(), "node_modules", ".bin").replace(/^[A-Za-z]:/, "").replace(/\\/g, "/");
        const found = findExecutable("vitest", {
            platform: "linux",
            pathEnv: `/nonexistent-acp-dir:${posixBinDir}`,
            homeDir: "",
        });
        expect(found).toBe(join(posixBinDir, "vitest"));
    });
});

describe("resolveAgents / enabledAgents", () => {
    it("零配置：PATH 上有的预设自动启用（保留探测到的绝对路径 + 预设参数），没有的不进表", () => {
        const resolved = resolveAgents({}, {
            findExecutable: (name) => (name === BIN.agy ? "/usr/bin/agy" : undefined),
        });
        expect(resolved.agents).toEqual([
            { alias: "agy", config: { command: "/usr/bin/agy", args: ["acp"], displayName: "Antigravity" } },
        ]);
        // 没装的预设进 skipped（missing），带安装指引——设置卡据此告诉用户怎么装
        expect(resolved.skipped.map((item) => [item.alias, item.reason])).toEqual([
            ["claude", "missing"],
            ["codex", "missing"],
        ]);
        expect(resolved.skipped[0].detail).toContain(AGENT_PRESETS.find((preset) => preset.id === "claude")!.install);
    });

    it("什么都没装也没配置：清单为空（扩展仍可装载）", () => {
        const resolved = resolveAgents({}, noneInstalled);
        expect(resolved.agents).toEqual([]);
        expect(resolved.skipped.map((item) => item.reason)).toEqual(["missing", "missing", "missing"]);
    });

    it("同别名条目是覆盖：cwd / env / args 来自配置，command 仍取预设（照常探测）", () => {
        const resolved = resolveAgents(
            { agents: { agy: { cwd: "/srv/app", env: { GEMINI_API_KEY: "x" }, args: ["acp", "--debug"] } } },
            allInstalled,
        );
        // 按别名排序：agy < claude < codex
        expect(resolved.agents).toEqual([
            {
                alias: "agy",
                config: { command: "/usr/local/bin/agy", args: ["acp", "--debug"], env: { GEMINI_API_KEY: "x" }, cwd: "/srv/app", displayName: "Antigravity" },
            },
            { alias: "claude", config: { command: "/usr/local/bin/claude-agent-acp", args: [], displayName: "Claude Code" } },
            { alias: "codex", config: { command: "/usr/local/bin/codex-acp", args: [], displayName: "Codex" } },
        ]);
    });

    it("protocol 是透传字段：配置写了就原样进解析结果，没写就没有（由 client 自己协商）", () => {
        const forced = resolveAgents({ agents: { claude: { protocol: "v1" } } }, allInstalled);
        expect(forced.agents.find((agent) => agent.alias === "claude")!.config).toEqual({
            command: "/usr/local/bin/claude-agent-acp",
            args: [],
            displayName: "Claude Code",
            protocol: "v1",
        });
        // 没写就是 undefined（不是 null、不是默认值）：client 据「有没有」决定协商还是强制
        expect(resolveAgents({}, allInstalled).agents.map((agent) => agent.config.protocol)).toEqual([undefined, undefined, undefined]);
    });

    it("disabled 关掉预设（装了也不启用），不报成问题", () => {
        const resolved = resolveAgents({ agents: { claude: { disabled: true } } }, allInstalled);
        expect(names(resolved)).toEqual(["agy", "codex"]);
        expect(resolved.skipped).toEqual([{ alias: "claude", reason: "disabled", detail: "已禁用" }]);
    });

    it("显式写了 command 就不探测（命令由用户负责），其余字段照常合并", () => {
        const resolved = resolveAgents(
            { agents: { codex: { command: "npx", args: ["-y", "@agentclientprotocol/codex-acp"] } } },
            noneInstalled,
        );
        expect(resolved.agents).toEqual([
            { alias: "codex", config: { command: "npx", args: ["-y", "@agentclientprotocol/codex-acp"], displayName: "Codex" } },
        ]);
    });

    it("自定义别名：preset 简写借预设的启动方式（照常探测），可再覆盖字段；内置同名预设照常自动启用", () => {
        const resolved = resolveAgents({ agents: { "front-end": { preset: "claude", cwd: "/repo/web" } } }, {
            findExecutable: (name) => (name === BIN.claude ? "/bin/claude-agent-acp" : undefined),
        });
        // 装了 claude-agent-acp：内置 claude 与借它的 front-end 都进表，各是各的工具
        expect(resolved.agents).toEqual([
            { alias: "claude", config: { command: "/bin/claude-agent-acp", args: [], displayName: "Claude Code" } },
            { alias: "front-end", config: { command: "/bin/claude-agent-acp", args: [], cwd: "/repo/web", displayName: "Claude Code" } },
        ]);
    });

    it("自定义别名配错了不进表并说明原因：未知 preset / 既无 command 也无 preset", () => {
        const resolved = resolveAgents(
            { agents: { ghost: { preset: "nope" }, empty: { cwd: "/x" }, fine: { command: "ls", cwd: "/x" } } },
            noneInstalled,
        );
        expect(names(resolved)).toEqual(["fine"]);
        const invalid = resolved.skipped.filter((item) => item.reason === "invalid");
        expect(invalid.map((item) => item.alias)).toEqual(["empty", "ghost"]);
        expect(invalid[0].detail).toContain("command");
        expect(invalid[1].detail).toContain("nope");
    });

    it("预设没装时记一条带安装指引的日志；配错了记 error 级日志（经 log 的 level 区分）", () => {
        const lines: Array<[string, string]> = [];
        const log = (level: "info" | "warn" | "error", line: string) => lines.push([level, line]);
        resolveAgents({ agents: { ghost: { preset: "nope" } } }, { ...noneInstalled, log });
        expect(lines.filter(([level]) => level === "info")).toHaveLength(3);
        expect(lines.find(([, line]) => line.includes("Antigravity"))![1]).toContain(AGENT_PRESETS[0].install);
        expect(lines.filter(([level]) => level === "warn").map(([, line]) => line)[0]).toContain("nope");
    });

    it("别名组：成员都在启用清单里才成组；缺成员/空组整组丢弃并 warn（不生成半残工具）", () => {
        const log = vi.fn();
        const cfg: AcpAgentsConfig = {
            groups: {
                review: { agents: ["claude", "codex"], strategy: "race" },
                broken: { agents: ["claude", "ghost"] },
                empty: { agents: [] },
            },
        };
        const resolved = resolveAgents(cfg, { ...allInstalled, log });
        expect(resolveGroups(cfg, resolved, log)).toEqual([{ name: "review", agents: ["claude", "codex"], strategy: "race" }]);
        expect(log.mock.calls.filter(([level, line]) => level === "warn" && /broken|empty/.test(line))).toHaveLength(2);
    });

    it("别名组缺省策略是 failover；组名与已有 agent 别名撞名时 agent 条目优先、组丢弃", () => {
        const log = vi.fn();
        const cfg: AcpAgentsConfig = { groups: { review: { agents: ["claude"] } } };
        expect(resolveGroups(cfg, resolveAgents({}, allInstalled), log)).toEqual([{ name: "review", agents: ["claude"], strategy: "failover" }]);
        const clash = resolveGroups(cfg, { agents: [{ alias: "review", config: { command: "review", args: [] } }], skipped: [] }, log);
        expect(clash).toEqual([]);
        expect(log.mock.calls.filter(([level]) => level === "warn")).toHaveLength(1);
    });

    it("enabledAgents = resolveAgents().agents：按别名排序（工具表稳定），与真实 PATH 无关的部分可复现", () => {
        const config: AcpAgentsConfig = { agents: { zeta: { command: "z" }, alpha: { command: "a" } } };
        expect(enabledAgents(config, noneInstalled).map((agent) => agent.alias)).toEqual(["alpha", "zeta"]);
        expect(enabledAgents(config, allInstalled).map((agent) => agent.alias)).toEqual(["agy", "alpha", "claude", "codex", "zeta"]);
    });

    it("防御异常配置：agents 条目为 null 不崩溃、保留工具名与清洗重名被拦截、group.agents 非数组安全忽略", () => {
        const log = vi.fn();
        const raw = {
            agents: {
                broken: null,
                status: { command: "x" },
                "front-end": { command: "a" },
                front_end: { command: "b" },
            },
            groups: {
                bad: { agents: "front-end" },
            },
        } as unknown as AcpAgentsConfig;
        const resolved = resolveAgents(raw, { ...noneInstalled, log });
        // localeCompare 下 "front_end" 排在 "front-end" 之前，前者胜出、后者因清洗重名被跳过
        expect(resolved.agents.map((a) => a.alias)).toEqual(["front_end"]);
        expect(resolved.skipped.find((s) => s.alias === "broken")).toMatchObject({ reason: "invalid" });
        expect(resolved.skipped.find((s) => s.alias === "status")).toMatchObject({ reason: "invalid" });
        expect(resolved.skipped.find((s) => s.alias === "front-end")).toMatchObject({ reason: "invalid" });
        expect(resolveGroups(raw, resolved, log)).toEqual([]);
    });

    it("默认模型 / 思考深度 / 模式：非空字符串去空白后透传，空串忽略", () => {
        const resolved = resolveAgents(
            {
                agents: {
                    agy: { model: " claude-opus-5-5 ", thoughtLevel: " high ", mode: " auto " },
                    claude: { model: "   ", thoughtLevel: "", mode: "plan" },
                },
            },
            allInstalled,
        );
        const agy = resolved.agents.find((a) => a.alias === "agy")?.config;
        const claude = resolved.agents.find((a) => a.alias === "claude")?.config;
        expect(agy).toMatchObject({ model: "claude-opus-5-5", thoughtLevel: "high", mode: "auto" });
        expect(claude?.model).toBeUndefined();
        expect(claude?.thoughtLevel).toBeUndefined();
        expect(claude?.mode).toBe("plan");
    });

    it("env / cwd / protocol 校验：过滤非字符串 env 项、拒绝非对象 env、清洗空白 cwd、忽略非法 protocol 并 warn", () => {
        const logs: Array<[string, string]> = [];
        const log = (level: "info" | "warn", line: string) => logs.push([level, line]);
        const raw = {
            agents: {
                good: {
                    command: "echo",
                    cwd: "  /srv/repo  ",
                    protocol: "v2",
                    env: { OK: "1", NUM: 42, NIL: null },
                },
                bad: {
                    command: "echo",
                    cwd: "   ",
                    protocol: "v3",
                    env: ["not-an-object"],
                },
            },
        } as unknown as AcpAgentsConfig;
        const resolved = resolveAgents(raw, { ...noneInstalled, log });
        const good = resolved.agents.find((a) => a.alias === "good")!.config;
        const bad = resolved.agents.find((a) => a.alias === "bad")!.config;
        expect(good.cwd).toBe("/srv/repo");
        expect(good.protocol).toBe("v2");
        expect(good.env).toEqual({ OK: "1" });
        expect(bad.cwd).toBeUndefined();
        expect(bad.protocol).toBeUndefined();
        expect(bad.env).toBeUndefined();
        const warns = logs.filter(([level]) => level === "warn").map(([, line]) => line);
        expect(warns.some((line) => line.includes("good") && line.includes("env"))).toBe(true);
        expect(warns.some((line) => line.includes("bad") && line.includes("cwd"))).toBe(true);
        expect(warns.some((line) => line.includes("bad") && line.includes("protocol"))).toBe(true);
        expect(warns.some((line) => line.includes("bad") && line.includes("env"))).toBe(true);
    });

    it("超时配置校验：handshakeTimeoutMs <= 0 或非法值回退默认 60s，其余超时允许 0 但拒绝负数/非法值", () => {
        expect(
            resolveTimeouts({
                handshakeTimeoutMs: 0,
                promptTimeoutMs: 0,
                idleTimeoutMs: -5,
                stallTimeoutMs: Number.NaN,
            }),
        ).toEqual({
            handshakeTimeoutMs: DEFAULT_HANDSHAKE_TIMEOUT_MS,
            promptTimeoutMs: 0,
            idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
            stallTimeoutMs: DEFAULT_STALL_TIMEOUT_MS,
        });
        expect(
            resolveTimeouts({
                handshakeTimeoutMs: -100,
                promptTimeoutMs: 120_000,
                idleTimeoutMs: 0,
                stallTimeoutMs: 0,
            }),
        ).toEqual({
            handshakeTimeoutMs: DEFAULT_HANDSHAKE_TIMEOUT_MS,
            promptTimeoutMs: 120_000,
            idleTimeoutMs: 0,
            stallTimeoutMs: 0,
        });
        expect(resolveTimeouts({ handshakeTimeoutMs: 15_000 }).handshakeTimeoutMs).toBe(15_000);

        getExtensionConfig.mockReturnValue({ handshakeTimeoutMs: 0 } as never);
        try {
            expect(resolveTimeouts(loadConfig()).handshakeTimeoutMs).toBe(DEFAULT_HANDSHAKE_TIMEOUT_MS);
            getExtensionConfig.mockReturnValue({ handshakeTimeoutMs: -1 } as never);
            expect(resolveTimeouts(loadConfig()).handshakeTimeoutMs).toBe(DEFAULT_HANDSHAKE_TIMEOUT_MS);
            getExtensionConfig.mockReturnValue({ handshakeTimeoutMs: 12_000 } as never);
            expect(resolveTimeouts(loadConfig()).handshakeTimeoutMs).toBe(12_000);
        } finally {
            getExtensionConfig.mockReset();
        }
    });

    it("sanitizeToolId：所有非 [a-zA-Z0-9_] 字符替换为下划线", () => {
        expect(sanitizeToolId("front-end")).toBe("front_end");
        expect(sanitizeToolId("my/agent:1")).toBe("my_agent_1");
        expect(sanitizeToolId("claude_2")).toBe("claude_2");
    });
});

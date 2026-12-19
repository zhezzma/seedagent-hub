/**
 * hooks 保存校验：命令将由 POSIX shell 解析且含未加引号的盘符路径（`X:\...`）时，
 * POST/PUT 返回 400 并提示修法；存量配置出现同样情况只记 warn、照常执行。
 * runner 的平台/shell 判定与 config/logger 全部 mock，只测纯逻辑与 HTTP 契约；
 * parsedByPosixShell 本身的真实判定见 parsed-by-posix-shell.test.ts。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/extensions/hooks/runner.js", () => ({ parsedByPosixShell: vi.fn() }));

const configApi = { get: vi.fn(), update: vi.fn() };
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

import { parsedByPosixShell } from "@/extensions/hooks/runner.js";
import { createHookRoutes } from "@/extensions/hooks/server-routes.js";
import { listHooks, validateHookInput, windowsPathIssue } from "@/extensions/hooks/store.js";
import { findUnquotedWindowsPath } from "@/extensions/hooks/windows-path.js";

const underPosixShell = vi.mocked(parsedByPosixShell);
const BROKEN = "powershell -NoProfile -ExecutionPolicy Bypass -File D:\\Apps\\x.ps1";

/** 与 store.test.ts 同款：校验失败直接抛，拿到的就是 createHook 会写入的形状。 */
function mustValidate(raw: unknown) {
    const result = validateHookInput(raw);
    if (!result.ok) throw new Error(`unexpected rejection: ${result.message}`);
    return result.value;
}

describe("findUnquotedWindowsPath", () => {
    it("裸反斜杠盘符路径：命中并取整个路径 token", () => {
        expect(findUnquotedWindowsPath("powershell -NoProfile -File D:\\Applications\\seedcode\\data\\sync-from-remote.ps1"))
            .toBe("D:\\Applications\\seedcode\\data\\sync-from-remote.ps1");
    });
    it("双引号包裹：不算", () => {
        expect(findUnquotedWindowsPath('-File "D:\\Applications\\x.ps1"')).toBeUndefined();
    });
    it("单引号包裹：不算", () => {
        expect(findUnquotedWindowsPath("-File 'D:\\Applications\\x.ps1'")).toBeUndefined();
    });
    it("正斜杠：不算", () => {
        expect(findUnquotedWindowsPath("-File D:/Applications/x.ps1")).toBeUndefined();
    });
    it("用户有意写成 \\\\（bash 解析为单个反斜杠）：不算", () => {
        expect(findUnquotedWindowsPath("-File D:\\\\Applications\\\\x.ps1")).toBeUndefined();
    });
    it("多个路径取第一个", () => {
        expect(findUnquotedWindowsPath("copy C:\\a\\b D:\\c\\d")).toBe("C:\\a\\b");
    });
    it("双引号内的单引号不干扰后续检测", () => {
        expect(findUnquotedWindowsPath('echo "it\'s" E:\\x')).toBe("E:\\x");
    });
    it("双引号内含 \\\" 转义不提前闭合", () => {
        expect(findUnquotedWindowsPath('"D:\\"x" E:\\y')).toBe("E:\\y");
    });
    it("紧贴选项等号也能命中", () => {
        expect(findUnquotedWindowsPath("--root=C:\\data")).toBe("C:\\data");
    });
    it("紧贴标点时在标点处截断", () => {
        expect(findUnquotedWindowsPath("run D:\\x\\y.ps1;")).toBe("D:\\x\\y.ps1");
        expect(findUnquotedWindowsPath("run D:\\x\\y.ps1&& ls")).toBe("D:\\x\\y.ps1");
    });
    it("路径含空格：bash 以空格分词，只取到片段", () => {
        expect(findUnquotedWindowsPath("run D:\\My Files\\x.ps1")).toBe("D:\\My");
    });
    it("非盘符的反斜杠不视为 Windows 路径", () => {
        expect(findUnquotedWindowsPath("echo \\foo\\bar")).toBeUndefined();
    });
    it("ABC:\\x 不是路径（盘符前不能是字母数字）", () => {
        expect(findUnquotedWindowsPath("echo ABC:\\x")).toBeUndefined();
    });
    it("http:// 之类不命中", () => {
        expect(findUnquotedWindowsPath("curl http://x/y")).toBeUndefined();
    });
});

describe("windowsPathIssue", () => {
    beforeEach(() => underPosixShell.mockReset());

    it("经 POSIX shell 解析 + 裸反斜杠路径：返回含原路径、被吞后的样子与修法的提示", () => {
        underPosixShell.mockReturnValue(true);
        const msg = windowsPathIssue({ runMode: "shell", shell: "", command: BROKEN });
        expect(msg).toContain("D:\\Apps\\x.ps1");
        expect(msg).toContain("D:Appsx.ps1");
        expect(msg).toContain("D:/Apps/x.ps1");
        expect(msg).toContain("process");
    });
    it("路径含空格被截断：提示给完整路径加引号，不给片段的正斜杠写法", () => {
        underPosixShell.mockReturnValue(true);
        const msg = windowsPathIssue({ runMode: "shell", shell: "", command: "run D:\\My Files\\x.ps1" })!;
        expect(msg).toContain("「D:\\My」");
        expect(msg).toContain("完整路径");
        expect(msg).not.toContain("D:/My");
    });
    it("经 POSIX shell 解析但路径已加引号：无问题", () => {
        underPosixShell.mockReturnValue(true);
        expect(windowsPathIssue({ runMode: "shell", shell: "", command: 'powershell -File "D:\\Apps\\x.ps1"' })).toBeUndefined();
    });
    it("parsedByPosixShell 为 false（shell 为 cmd/powershell、process 模式）：裸反斜杠也无问题", () => {
        underPosixShell.mockReturnValue(false);
        expect(windowsPathIssue({ runMode: "shell", shell: "cmd", command: BROKEN })).toBeUndefined();
        expect(windowsPathIssue({ runMode: "process", shell: "", command: BROKEN })).toBeUndefined();
    });
    it("命令里没有 Windows 路径时不触发 shell 探测", () => {
        underPosixShell.mockReturnValue(true);
        expect(windowsPathIssue({ runMode: "shell", shell: "", command: "echo hello && ls D:/x" })).toBeUndefined();
        expect(underPosixShell).not.toHaveBeenCalled();
    });
});

describe("listHooks 对存量配置：只警告不跳过", () => {
    beforeEach(() => {
        underPosixShell.mockReset();
        configApi.get.mockReset();
        logger.warn.mockReset();
    });

    it("裸反斜杠路径的钩子仍被列出，同一份配置只记一次 warn", () => {
        underPosixShell.mockReturnValue(true);
        const entry = { ...mustValidate({ event: "ServerStart", runMode: "shell", shell: "", command: BROKEN }), id: "h1", createdAt: "t", updatedAt: "t" };
        configApi.get.mockReturnValue({ hooks: [entry] });
        expect(listHooks(configApi as never, logger as never).map((h) => h.id)).toEqual(["h1"]);
        expect(listHooks(configApi as never, logger as never).map((h) => h.id)).toEqual(["h1"]);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn.mock.calls[0]![0]).toContain("D:\\Apps\\x.ps1");
    });
    it("不经 POSIX shell 解析的存量条目不记 warn", () => {
        underPosixShell.mockReturnValue(false);
        const entry = { ...mustValidate({ event: "ServerStart", runMode: "shell", shell: "cmd", command: BROKEN }), id: "h1", createdAt: "t", updatedAt: "t" };
        configApi.get.mockReturnValue({ hooks: [entry] });
        expect(listHooks(configApi as never, logger as never).map((h) => h.id)).toEqual(["h1"]);
        expect(logger.warn).not.toHaveBeenCalled();
    });
});

describe("hooks 路由保存校验", () => {
    const app = createHookRoutes({ config: configApi as never, log: logger as never });
    const json = (b: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    const body = { event: "ServerStart", runMode: "shell", shell: "", command: BROKEN, statusMessage: "t" };

    beforeEach(() => {
        underPosixShell.mockReset();
        configApi.get.mockReset();
        configApi.update.mockReset();
    });

    it("POST：会被 shell 吞反斜杠时 400 并带提示", async () => {
        underPosixShell.mockReturnValue(true);
        const res = await app.request("/", json(body));
        expect(res.status).toBe(400);
        const payload = await res.json();
        expect(payload.ok).toBe(false);
        expect(payload.error).toContain("D:\\Apps\\x.ps1");
    });
    it("POST：不会吞时照常创建", async () => {
        underPosixShell.mockReturnValue(false);
        const res = await app.request("/", json(body));
        expect(res.status).toBe(201);
    });
    it("PUT：会被吞时 400，不触碰存储", async () => {
        underPosixShell.mockReturnValue(true);
        configApi.get.mockReturnValue({ hooks: [{ ...body, id: "h1", createdAt: "t", updatedAt: "t" }] });
        const res = await app.request("/h1", { ...json(body), method: "PUT" });
        expect(res.status).toBe(400);
        expect(configApi.update).not.toHaveBeenCalled();
    });
});

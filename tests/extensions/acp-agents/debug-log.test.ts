/**
 * debug-log：agent 协议帧的落盘日志。设置卡里一个 agent 对应一个文件（可开关），
 * 帧内容截断、文件满了轮转成 .1——只为排障时能看到最后一段往来，不是审计日志。
 */
import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createDebugLog, debugLogPath } from "@/extensions/acp-agents/debug-log.js";
import { setAcpContext } from "@/extensions/acp-agents/ctx.js";

setAcpContext({
    paths: {
        dataDir: join(tmpdir(), "acp-debug-data-test"),
        logsDir: join(tmpdir(), "acp-debug-logs-test"),
    },
} as any);

const dirs: string[] = [];
const tempFile = (name = "acp.log") => {
    const dir = mkdtempSync(join(tmpdir(), "acp-log-"));
    dirs.push(dir);
    return join(dir, name);
};
afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("acp-agents debug-log", () => {
    it("没给路径 = 关闭状态：写入是空操作，不创建任何文件", () => {
        const log = createDebugLog(undefined);
        expect(log.path).toBeNull();
        log.write("x");
        log.frame("send", { id: 1 });
        expect(log.readTail()).toBe("");
    });

    it("frame：一行一条、带方向与时间、JSON 紧凑序列化；write 原样追加", () => {
        const file = tempFile();
        const log = createDebugLog(file, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        log.frame("send", { id: 1, method: "initialize", params: { a: 1 } });
        log.frame("noise", "Antigravity CLI 1.5.20");
        log.write("会话 s-1 建立");
        const lines = readFileSync(file, "utf8").trimEnd().split("\n");
        expect(lines).toHaveLength(3);
        expect(lines[0]).toBe(`2026-12-08T10:00:00.000Z send {"id":1,"method":"initialize","params":{"a":1}}`);
        expect(lines[1]).toBe("2026-12-08T10:00:00.000Z noise Antigravity CLI 1.5.20");
        expect(lines[2]).toMatch(/^2026-12-08T10:\d\d:\d\d.\d{3}Z 会话 s-1 建立$/);
    });

    it("超长帧截断并标注省略了多少字符（流式文本一帧可以很大）", () => {
        const file = tempFile();
        const log = createDebugLog(file, { truncateFrameChars: 40 });
        log.frame("recv", { jsonrpc: "2.0", method: "session/update", params: { text: "x".repeat(200) } });
        const line = readFileSync(file, "utf8").trimEnd();
        const body = line.slice(line.indexOf(" ") + 1);
        expect(body.startsWith("recv ")).toBe(true);
        expect(body).toMatch(/…\[\+\d+ 字符\]$/);
        expect(body.length).toBeLessThan(40 + 40);
    });

    it("超过上限就轮转：旧内容挪到 .1（只留一代），新文件从空开始", () => {
        const file = tempFile();
        const log = createDebugLog(file, { maxBytes: 200 });
        for (let i = 0; i < 40; i++) log.write(`第 ${i} 行`);
        const lineNo = (line: string) => Number(/第 (\d+) 行/.exec(line)![1]);
        const rotated = readFileSync(`${file}.1`, "utf8").trimEnd().split("\n");
        const current = readFileSync(file, "utf8").trimEnd().split("\n");
        // .1 是上一代、当前文件更新一代：两代都连续、不重叠，且当前文件不超上限
        expect(rotated.length).toBeGreaterThanOrEqual(3);
        expect(lineNo(rotated.at(-1)!)).toBeLessThan(lineNo(current[0]));
        expect(current.map(lineNo)).toEqual(current.map((_, index) => lineNo(current[0]) + index));
        expect(statSync(file).size).toBeLessThanOrEqual(200);
    });

    it("readTail 只要最后 N 字节（设置卡预览用），不整文件读入", () => {
        const file = tempFile();
        writeFileSync(file, "a".repeat(5000) + "END\n");
        const log = createDebugLog(file);
        expect(log.readTail(10)).toBe("aaaaaaEND\n");
    });

    it("readTail 截断点落在多字节 UTF-8 字符中间时对齐字符边界，不出现 \\uFFFD 乱码", () => {
        const file = tempFile();
        const content = "前缀中文测试😀末尾\n";
        writeFileSync(file, content, "utf8");
        const log = createDebugLog(file);
        const totalBytes = Buffer.byteLength(content, "utf8");
        for (let limit = 1; limit <= totalBytes; limit++) {
            const tail = log.readTail(limit);
            expect(tail).not.toContain("\uFFFD");
            expect(content.endsWith(tail)).toBe(true);
            expect(Buffer.byteLength(tail, "utf8")).toBeLessThanOrEqual(limit);
        }
        // 具体检查：截断在 3 字节中文与 4 字节 emoji 内部时的精确结果
        expect(log.readTail(10)).toBe("末尾\n"); // "末尾\n" = 7 字节，"😀" 占 4 字节，10 字节落在 😀 中间 → 对齐跳过
        expect(log.readTail(11)).toBe("😀末尾\n");
    });

    it("clear 清空当前文件与轮转文件；文件不存在时 clear/readTail 安全容错", () => {
        const file = tempFile();
        const log = createDebugLog(file, { maxBytes: 100 });
        expect(() => log.clear()).not.toThrow();
        expect(log.readTail()).toBe("");
        for (let i = 0; i < 30; i++) log.write(`第 ${i} 行`);
        log.clear();
        expect(readFileSync(file, "utf8")).toBe("");
        expect(existsSync(`${file}.1`)).toBe(false);
    });

    it("敏感字段脱敏、防换行日志注入、UTF-16 代理对安全截断与 Windows 保留设备名防护（M8/L6）", () => {
        const file = tempFile();
        const log = createDebugLog(file, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        log.frame("send", {
            method: "auth",
            params: {
                token: "tok-secret-123",
                apiKey: "sk-live-456",
                authorization: "Bearer secret-jwt",
                header: "Bearer inline-secret",
                env: { GEMINI_API_KEY: "real-key" },
                envList: undefined,
                safe: "visible",
            },
            authMethods: [{ id: "m1", env: [{ name: "SECRET_VAR", value: "v-secret" }] }],
        });
        log.write("line1\n2026-01-01T00:00:00.000Z forged\rline2");
        log.frame("noise", "banner1\nforged-noise");
        const lines = readFileSync(file, "utf8").trimEnd().split("\n");
        expect(lines).toHaveLength(3);
        expect(lines[0]).not.toContain("tok-secret-123");
        expect(lines[0]).not.toContain("sk-live-456");
        expect(lines[0]).not.toContain("secret-jwt");
        expect(lines[0]).not.toContain("inline-secret");
        expect(lines[0]).not.toContain("real-key");
        expect(lines[0]).not.toContain("v-secret");
        expect(lines[0]).toContain("GEMINI_API_KEY");
        expect(lines[0]).toContain("visible");
        expect(lines[1]).toContain("line1\\n2026-01-01T00:00:00.000Z forged\\rline2");
        expect(lines[2]).toContain("banner1\\nforged-noise");

        // UTF-16 代理对安全截断：截断点落在 😀（2 个 code unit）中间时不留孤立高代理项
        const emojiFile = tempFile("emoji.log");
        const emojiLog = createDebugLog(emojiFile, { truncateFrameChars: 4 });
        emojiLog.frame("noise", "abc😀def");
        const emojiLine = readFileSync(emojiFile, "utf8").trimEnd();
        const prefix = emojiLine.slice(emojiLine.indexOf("noise ") + 6, emojiLine.indexOf("…[+"));
        expect(prefix).toBe("abc");
        const lastCode = prefix.charCodeAt(prefix.length - 1);
        expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);

        // Windows 保留设备名防护
        expect(basename(debugLogPath("CON"))).toBe("_CON.log");
        expect(basename(debugLogPath("nul"))).toBe("_nul.log");
        expect(basename(debugLogPath("COM1"))).toBe("_COM1.log");
        expect(basename(debugLogPath(".."))).toBe("_.log");
        expect(basename(debugLogPath("agy"))).toBe("agy.log");
    });

    it("带前缀/驼峰敏感键脱敏但保留正常 token 计数字段；共享引用不误判 [Circular]，真实环引用仍标 [Circular]", () => {
        const file = tempFile("redact-advanced.log");
        const log = createDebugLog(file, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        const shared = { kind: "text", label: "shared-node" };
        const cyclic: Record<string, unknown> = { name: "loop" };
        cyclic.self = cyclic;

        log.frame("send", {
            headers: {
                "X-Api-Key": "sec-header-1",
                x_api_key: "sec-header-2",
                "X-Auth-Token": "sec-auth-tok",
                "Proxy-Authorization": "Basic abc",
                "Set-Cookie": "sid=xyz",
            },
            config: {
                geminiApiKey: "sec-gemini",
                access_token: "sec-access",
                oauth_access_token: "sec-oauth",
                client_secret: "sec-client-1",
                clientSecret: "sec-client-2",
                db_password: "sec-db-pw",
                userPassword: "sec-user-pw",
                aws_credentials: "sec-aws",
                ssh_private_key: "sec-ssh",
                bearer_token: "sec-bearer",
            },
            usage: {
                maxTokens: 8192,
                inputTokens: 120,
                outputTokens: 340,
                totalTokens: 460,
                tokenCount: 460,
                tokens: 460,
                toolCallId: "call-1",
                stopReason: "end_turn",
            },
            sharedA: shared,
            sharedB: shared,
            sharedList: [shared, shared],
            cyclic,
        });

        const line = readFileSync(file, "utf8").trimEnd();
        const parsed = JSON.parse(line.slice(line.indexOf("send ") + 5)) as Record<string, any>;

        // 所有敏感键均已脱敏
        for (const key of ["X-Api-Key", "x_api_key", "X-Auth-Token", "Proxy-Authorization", "Set-Cookie"]) {
            expect(parsed.headers[key]).toBe("[REDACTED]");
        }
        for (const key of [
            "geminiApiKey",
            "access_token",
            "oauth_access_token",
            "client_secret",
            "clientSecret",
            "db_password",
            "userPassword",
            "aws_credentials",
            "ssh_private_key",
            "bearer_token",
        ]) {
            expect(parsed.config[key]).toBe("[REDACTED]");
        }

        // 正常 ACP 协议与 token 计数字段未被误伤
        expect(parsed.usage).toEqual({
            maxTokens: 8192,
            inputTokens: 120,
            outputTokens: 340,
            totalTokens: 460,
            tokenCount: 460,
            tokens: 460,
            toolCallId: "call-1",
            stopReason: "end_turn",
        });

        // 共享非循环引用完整保留，真实循环引用标 [Circular]
        expect(parsed.sharedA).toEqual(shared);
        expect(parsed.sharedB).toEqual(shared);
        expect(parsed.sharedList).toEqual([shared, shared]);
        expect(parsed.cyclic).toEqual({ name: "loop", self: "[Circular]" });
    });

    it("对象含空字符串属性 \"\" 时不破坏脱敏 replacer 祖先栈（共享引用不误标 [Circular]）", () => {
        const file = tempFile("empty-key.log");
        const log = createDebugLog(file, { now: () => new Date("2026-12-08T10:00:00.000Z") });
        const shared = { label: "shared-payload", nested: { ok: true } };
        const nestedShared = { inner: 1 };

        log.frame("send", {
            first: shared,
            "": shared,
            afterEmpty: {
                deep: nestedShared,
                "": nestedShared,
                tail: shared,
            },
        });

        const line = readFileSync(file, "utf8").trimEnd();
        const parsed = JSON.parse(line.slice(line.indexOf("send ") + 5)) as Record<string, any>;
        expect(parsed.first).toEqual(shared);
        expect(parsed[""]).toEqual(shared);
        expect(parsed.afterEmpty.deep).toEqual(nestedShared);
        expect(parsed.afterEmpty[""]).toEqual(nestedShared);
        expect(parsed.afterEmpty.tail).toEqual(shared);
    });

    it("跨实例 clear 后再写不误轮转出空 .1 文件；外部删文件后再写不因 renameSync ENOENT 丢帧", () => {
        const file = tempFile("cross-clear.log");
        const writer = createDebugLog(file, { maxBytes: 120, now: () => new Date("2026-12-08T10:00:00.000Z") });
        const clearer = createDebugLog(file, { maxBytes: 120, now: () => new Date("2026-12-08T10:00:00.000Z") });

        // 1. writer 写到接近上限（单行约 45 字节，2 行约 90 字节，第 3 行会触及 maxBytes=120）
        writer.write("first-entry-1234567890");
        writer.write("second-entry-123456789");
        expect(existsSync(`${file}.1`)).toBe(false);

        // 2. 另一实例清空文件，writer 的内存 writtenBytes 仍停留在 ~90
        clearer.clear();
        expect(readFileSync(file, "utf8")).toBe("");
        expect(existsSync(`${file}.1`)).toBe(false);

        // 3. writer 继续写入：先 statSync 核验真实磁盘大小为 0，不误轮转出空 .1
        writer.write("after-clear-1234567890");
        expect(existsSync(`${file}.1`)).toBe(false);
        expect(readFileSync(file, "utf8")).toContain("after-clear-1234567890");

        // 4. 写到接近上限后被外部直接删除文件，writer 再写不得因 renameSync ENOENT 丢帧
        writer.write("fill-before-unlink-123");
        rmSync(file, { force: true });
        writer.write("after-external-unlink!");
        expect(existsSync(file)).toBe(true);
        expect(existsSync(`${file}.1`)).toBe(false);
        expect(readFileSync(file, "utf8")).toContain("after-external-unlink!");

        // 5. 文件不存在时调用 clear() 同步重置 writtenBytes，后续首写不会误轮转
        writer.write("fill-before-missing-clear");
        rmSync(file, { force: true });
        writer.clear();
        writer.write("after-missing-clear-ok");
        expect(existsSync(`${file}.1`)).toBe(false);
        expect(readFileSync(file, "utf8")).toContain("after-missing-clear-ok");
    });
});

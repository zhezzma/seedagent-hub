import { fixtureCredentials } from "./credential-fixture.js";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SecretVault } from "@/extensions/secret-vault/vault.js";
import { loadCredentials } from "@/extensions/secret-vault/loader.js";

function makeVault(secrets: Array<{ name: string; value: string }>): SecretVault {
    const vault = new SecretVault();
    vault.addService({
        name: "test-svc",
        description: "测试服务",
        dir: "test-svc",
        secrets: secrets.map((s) => ({ ...s, description: s.name })),
        params: [],
    });
    return vault;
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("SecretVault.redact（单趟快筛正则 + 最长优先精确替换）", () => {
    it("重叠密钥（短值是长值子串）：无论注册顺序如何，长值优先脱敏逐字节等价", () => {
        const v1 = makeVault([
            { name: "SHORT", value: "ghp_abc" },
            { name: "LONG", value: "ghp_abc_extended_999" },
        ]);
        const v2 = makeVault([
            { name: "LONG", value: "ghp_abc_extended_999" },
            { name: "SHORT", value: "ghp_abc" },
        ]);
        const sample = "first=ghp_abc_extended_999 second=ghp_abc third=ghp_abc_extended_999";
        const expected = "first=[REDACTED:LONG] second=[REDACTED:SHORT] third=[REDACTED:LONG]";
        expect(v1.redact(sample)).toBe(expected);
        expect(v2.redact(sample)).toBe(expected);
    });

    it("交叉重叠密钥：命中快筛后走最长优先精确替换循环", () => {
        const vault = makeVault([
            { name: "A", value: "token_123456" },
            { name: "B", value: "3456_suffix" },
        ]);
        expect(vault.redact("x=token_123456_suffix")).toBe("x=[REDACTED:A]_suffix");
        expect(vault.redact("y=3456_suffix")).toBe("y=[REDACTED:B]");
    });

    it("含正则元字符的密文：按字面量精确快筛与替换，不误匹配相似文本", () => {
        const metaSecret = "sk-a.b+c*d?e^f$g(h)[i]{j}|k\\l";
        const vault = makeVault([{ name: "META", value: metaSecret }]);

        const splitSpy = vi.spyOn(String.prototype, "split");
        // 将 '.' 替换为 'X' 的近似文本不得命中快筛正则
        const nearMiss = "sk-aXb+c*d?e^f$g(h)[i]{j}|k\\l";
        expect(vault.redact(nearMiss)).toBe(nearMiss);
        expect(splitSpy).not.toHaveBeenCalled();

        // 真正字面量命中并替换
        expect(vault.redact(`val=${metaSecret}!`)).toBe("val=[REDACTED:META]!");
        expect(splitSpy).toHaveBeenCalled();
    });

    it("无密文文本零分配快退：不触发 split/join 替换循环，原样返回", () => {
        const vault = makeVault([
            { name: "K1", value: "secret_alpha_111" },
            { name: "K2", value: "secret_beta_222" },
        ]);
        const splitSpy = vi.spyOn(String.prototype, "split");

        const plain = "ordinary log line without any credentials";
        expect(vault.redact(plain)).toBe(plain);
        expect(vault.redact("")).toBe("");
        expect(splitSpy).not.toHaveBeenCalled();

        // 连续交替命中/未命中验证正则无 stateful lastIndex 残留
        expect(vault.redact("hit secret_alpha_111")).toBe("hit [REDACTED:K1]");
        splitSpy.mockClear();
        expect(vault.redact(plain)).toBe(plain);
        expect(splitSpy).not.toHaveBeenCalled();
        expect(vault.redact("hit secret_beta_222")).toBe("hit [REDACTED:K2]");
    });

    it("空 vault 与 clear() 后：anySecretRegex 为 null，零替换快退", () => {
        const empty = new SecretVault();
        const splitSpy = vi.spyOn(String.prototype, "split");
        expect(empty.redact("anything")).toBe("anything");
        expect(splitSpy).not.toHaveBeenCalled();

        const vault = makeVault([{ name: "K1", value: "secret_val" }]);
        expect(vault.redact("secret_val")).toBe("[REDACTED:K1]");

        vault.clear();
        splitSpy.mockClear();
        expect(vault.redact("secret_val")).toBe("secret_val");
        expect(splitSpy).not.toHaveBeenCalled();
    });

    it("快筛正则模式超过 256KB：安全降级为逐条扫描，不打崩装载且正确脱敏（含长值优先）", () => {
        const longSecret = `sk_huge_${"A".repeat(260 * 1024)}`;
        const shortSecret = "sk_huge_AAA";
        const vault = makeVault([
            { name: "SHORT", value: shortSecret },
            { name: "HUGE", value: longSecret },
        ]);

        // 快筛正则降级为 null，仍走最长优先逐条扫描
        const splitSpy = vi.spyOn(String.prototype, "split");
        expect(vault.redact(`a=${longSecret} b=${shortSecret}`)).toBe("a=[REDACTED:HUGE] b=[REDACTED:SHORT]");
        expect(splitSpy).toHaveBeenCalled();
    });

    it("RegExp 构造抛错时捕获并降级为逐条扫描，不打崩整库装载", () => {
        const OriginalRegExp = globalThis.RegExp;
        const RegExpSpy = vi.spyOn(globalThis, "RegExp").mockImplementation(function (pattern: string | RegExp, flags?: string) {
            if (typeof pattern === "string" && pattern.includes("secret_compile_fail")) {
                throw new SyntaxError("simulated regex compile failure");
            }
            return new OriginalRegExp(pattern, flags);
        } as unknown as typeof RegExp);

        try {
            const vault = makeVault([{ name: "FAIL_RE", value: "secret_compile_fail_xyz" }]);
            expect(vault.redact("val=secret_compile_fail_xyz!")).toBe("val=[REDACTED:FAIL_RE]!");
        } finally {
            RegExpSpy.mockRestore();
        }
    });
});

describe("loadCredentials fileCache 清理（P19）", () => {
    it("已删除服务目录的凭据文件从 fileCache 剔除，不滞留旧明文", async () => {
        const credsDir = mkdtempSync(join(tmpdir(), "secret-vault-p19-"));
        const svcDir = join(credsDir, "svc-a");
        const fixedTime = new Date("2026-01-01T00:00:00.000Z");

        const writeSvc = (token: string) => {
            mkdirSync(svcDir, { recursive: true });
            const manifestPath = join(svcDir, "manifest.json");
            const credPath = join(svcDir, "credential.json");
            writeFileSync(
                manifestPath,
                JSON.stringify({
                    name: "svc-a",
                    description: "test",
                    secrets: { SVC_TOKEN: { field: "token", description: "tok" } },
                }),
            );
            writeFileSync(credPath, JSON.stringify({ token }));
            utimesSync(manifestPath, fixedTime, fixedTime);
            utimesSync(credPath, fixedTime, fixedTime);
        };

        try {
            writeSvc("old_secret_value_111");
            const v1 = new SecretVault();
            await loadCredentials(v1, credsDir, fixtureCredentials(credsDir));
            expect(v1.redact("x=old_secret_value_111")).toBe("x=[REDACTED:SVC_TOKEN]");

            // 删除服务目录后再次扫描，应剔除 fileCache 中的旧路径条目
            rmSync(svcDir, { recursive: true, force: true });
            const v2 = new SecretVault();
            await loadCredentials(v2, credsDir, fixtureCredentials(credsDir));
            expect(v2.listServices()).toEqual([]);

            // 用完全相同 mtime 重建不同明文：若旧缓存未剔除会命中 mtime 缓存返回旧值
            writeSvc("new_secret_value_222");
            const v3 = new SecretVault();
            await loadCredentials(v3, credsDir, fixtureCredentials(credsDir));
            expect(v3.redact("x=new_secret_value_222")).toBe("x=[REDACTED:SVC_TOKEN]");
            expect(v3.redact("x=old_secret_value_111")).toBe("x=old_secret_value_111");
        } finally {
            rmSync(credsDir, { recursive: true, force: true });
        }
    });

    it('相对目录 "." / "" 同样经 resolve 规范化绝对路径，删除服务后能正确清理 fileCache', async () => {
        const credsDir = mkdtempSync(join(tmpdir(), "secret-vault-rel-"));
        const svcDir = join(credsDir, "svc-rel");
        const fixedTime = new Date("2026-01-02T00:00:00.000Z");
        const prevCwd = process.cwd();

        const writeSvc = (token: string) => {
            mkdirSync(svcDir, { recursive: true });
            const manifestPath = join(svcDir, "manifest.json");
            const credPath = join(svcDir, "credential.json");
            writeFileSync(
                manifestPath,
                JSON.stringify({
                    name: "svc-rel",
                    description: "test",
                    secrets: { REL_TOKEN: { field: "token", description: "tok" } },
                }),
            );
            writeFileSync(credPath, JSON.stringify({ token }));
            utimesSync(manifestPath, fixedTime, fixedTime);
            utimesSync(credPath, fixedTime, fixedTime);
        };

        try {
            process.chdir(credsDir);

            // 1) "." 相对路径写入缓存 → 删除服务后用 "." 重扫应清理缓存
            writeSvc("rel_old_secret_111");
            const v1 = new SecretVault();
            await loadCredentials(v1, ".", fixtureCredentials("."));
            expect(v1.redact("x=rel_old_secret_111")).toBe("x=[REDACTED:REL_TOKEN]");

            rmSync(svcDir, { recursive: true, force: true });
            const v2 = new SecretVault();
            await loadCredentials(v2, ".", fixtureCredentials("."));
            expect(v2.listServices()).toEqual([]);

            writeSvc("rel_new_secret_222");
            const v3 = new SecretVault();
            await loadCredentials(v3, ".", fixtureCredentials("."));
            expect(v3.redact("x=rel_new_secret_222")).toBe("x=[REDACTED:REL_TOKEN]");
            expect(v3.redact("x=rel_old_secret_111")).toBe("x=rel_old_secret_111");

            // 2) "" 空相对路径同样与 "."/绝对路径命中同一规范化键并能清理
            rmSync(svcDir, { recursive: true, force: true });
            const v4 = new SecretVault();
            await loadCredentials(v4, "", fixtureCredentials(""));
            expect(v4.listServices()).toEqual([]);

            writeSvc("rel_third_secret_333");
            const v5 = new SecretVault();
            await loadCredentials(v5, credsDir, fixtureCredentials(credsDir));
            expect(v5.redact("x=rel_third_secret_333")).toBe("x=[REDACTED:REL_TOKEN]");
            expect(v5.redact("x=rel_new_secret_222")).toBe("x=rel_new_secret_222");
        } finally {
            process.chdir(prevCwd);
            rmSync(credsDir, { recursive: true, force: true });
        }
    });
});

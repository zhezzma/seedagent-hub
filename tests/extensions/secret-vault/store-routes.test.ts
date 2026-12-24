import { credentialsStore } from "@/extensions/secret-vault/paths.js";
import { fixtureCredentials } from "./credential-fixture.js";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRegistry } from "@earendil-works/pi-durable";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const fixtureDir = await vi.hoisted(async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join: pathJoin } = await import("node:path");
    return mkdtempSync(pathJoin(tmpdir(), "seedagent-vault-crud-"));
});

vi.mock("@/config/paths.js", () => ({
    paths: {
        root: fixtureDir,
        extensionDataDir: (id: string) => join(fixtureDir, "extension-data", id),
    },
}));

vi.mock("@/utils/logger.js", () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/agent/extension/extension-gating.js", () => ({
    isExtensionContributionDisabled: async () => false,
    isExtensionGloballyDisabled: () => false,
    extensionVisibility: async () => () => true,
    firstVisible: (items: ReadonlyArray<{ owner?: string }>, isVisible: (owner: string | undefined) => boolean) =>
        items.find((item) => isVisible(item.owner)),
}));

vi.mock("@/agent/session/session-ops.js", () => ({
    sessionOps: {
        ensure: vi.fn(async (id: string) => ({ id, postCustomMessage: vi.fn() })),
    },
}));

import {
    activate,
    ensureCredentialsLoaded,
    extension,
    resetCredentialsLoadForTest,
} from "@/extensions/secret-vault/index.js";
import { createSecretVaultRoutes } from "@/extensions/secret-vault/server-routes.js";
import {
    createEmptyDraft,
    draftFromRecord,
    draftToPayload,
    normalizeSecretNameInput,
    serializeDraftForDirtyCheck,
    slugifyServiceDir,
    validateDraftClient,
} from "@/extensions/secret-vault/ui-src/vault-logic.js";
import * as loaderMod from "@/extensions/secret-vault/loader.js";

const activation = activate(createMockExtensionContext({
    id: "secret-vault",
    dataRoot: fixtureDir,
    overrides: {
        host: { credentials: fixtureCredentials(join(fixtureDir, "extension-data", "secret-vault", "credentials")) },
        paths: {
            dataDir: join(fixtureDir, "extension-data", "secret-vault"),
        },
    },
}));
const redactText = activation.contributions!.textRedactor!;

const credRoot = join(fixtureDir, "extension-data", "secret-vault", "credentials");

function makeApp() {
    return createSecretVaultRoutes();
}

beforeEach(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
    mkdirSync(fixtureDir, { recursive: true });
    resetCredentialsLoadForTest();
});

afterEach(() => {
    vi.useRealTimers();
    rmSync(fixtureDir, { recursive: true, force: true });
});

describe("secret-vault CRUD HTTP 接口", () => {
    it("reads opaque protected payloads only through host and refuses mutations on decrypt failure",async()=>{
        const app=makeApp();
        const dir=join(credRoot,"protected");mkdirSync(dir,{recursive:true});
        const file=join(dir,"credential.json");
        const opaque="sealed fixture, not JSON";
        writeFileSync(file,opaque);
        writeFileSync(join(dir,"manifest.json"),JSON.stringify({name:"Protected",description:"fixture",secrets:{TOKEN:{field:"token",description:"fixture"}}}));
        const read=vi.spyOn(credentialsStore(),"readJson").mockImplementation(<T,>(relative:string)=> {
            expect(relative).toBe("credentials/protected/credential.json");
            return {token:"synthetic-decrypted-value"} as T;
        });
        const write=vi.spyOn(credentialsStore(),"writeJson");
        try {
            const loaded=await app.request("/services/protected");
            expect(loaded.status).toBe(200);
            expect((await loaded.json()).payload.service.secrets[0].value).toBe("synthetic-decrypted-value");
            read.mockImplementation(()=>{throw new Error("simulated bad ciphertext");});
            expect((await app.request("/services")).status).toBe(503);
            const body=JSON.stringify({name:"Protected",description:"",secrets:[{name:"TOKEN",field:"token",value:"replacement",description:""}]});
            expect((await app.request("/services/protected",{method:"PUT",headers:{"content-type":"application/json"},body})).status).toBe(503);
            expect((await app.request("/services/protected",{method:"DELETE"})).status).toBe(503);
            expect(write).not.toHaveBeenCalled();
            expect(readFileSync(file,"utf8")).toBe(opaque);
        } finally {read.mockRestore();write.mockRestore();}
    });
    it("完整生命周期：空列表 → 新增(201) → 查询 → 更新(200) → 删除(200)", async () => {
        const app = makeApp();

        // 1. 初始空列表 + 禁止缓存响应头
        const list0 = await app.request("/services");
        expect(list0.status).toBe(200);
        expect(list0.headers.get("cache-control")).toBe("no-store");
        expect(list0.headers.get("vary")).toBe("Authorization");
        const list0Json = (await list0.json()) as { ok: boolean; payload: { services: unknown[]; credentialsDir: string } };
        expect(list0Json.ok).toBe(true);
        expect(list0Json.payload.services).toEqual([]);
        expect(list0Json.payload.credentialsDir).toBe(credRoot);

        // 2. 新增账号
        const createRes = await app.request("/services", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                dir: "github",
                name: "GitHub",
                description: "GitHub 访问凭据",
                secrets: [
                    { name: "GITHUB_TOKEN", value: "ghp_initial_secret_123", description: "PAT" },
                ],
                params: [
                    { name: "GITHUB_USER", value: "octocat", description: "用户名" },
                ],
            }),
        });
        expect(createRes.status).toBe(201);
        const created = (await createRes.json()) as { ok: boolean; payload: { service: { dir: string; secrets: Array<{ field: string; value: string }> } } };
        expect(created.ok).toBe(true);
        expect(created.payload.service.dir).toBe("github");
        expect(created.payload.service.secrets[0]).toMatchObject({
            name: "GITHUB_TOKEN",
            field: "github_token",
            value: "ghp_initial_secret_123",
        });

        // 校验磁盘文件格式
        const manifestOnDisk = JSON.parse(readFileSync(join(credRoot, "github", "manifest.json"), "utf-8"));
        const credOnDisk = JSON.parse(readFileSync(join(credRoot, "github", "credential.json"), "utf-8"));
        expect(manifestOnDisk).toEqual({
            name: "GitHub",
            description: "GitHub 访问凭据",
            secrets: { GITHUB_TOKEN: { field: "github_token", description: "PAT" } },
            params: { GITHUB_USER: { value: "octocat", description: "用户名" } },
        });
        expect(credOnDisk).toEqual({ github_token: "ghp_initial_secret_123" });

        // 3. 单条查询（含明文值，供前端 password + 眼睛查看）
        const getRes = await app.request("/services/github");
        expect(getRes.status).toBe(200);
        const getJson = (await getRes.json()) as { ok: boolean; payload: { service: { name: string; secrets: Array<{ value: string }> } } };
        expect(getJson.payload.service.name).toBe("GitHub");
        expect(getJson.payload.service.secrets[0]!.value).toBe("ghp_initial_secret_123");

        // 4. 更新账号（修改密钥值、新增第二个密钥、移除 params）
        const updateRes = await app.request("/services/github", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                name: "GitHub Enterprise",
                description: "企业账号",
                secrets: [
                    { name: "GITHUB_TOKEN", field: "github_token", value: "ghp_updated_456", description: "新 PAT" },
                    { name: "GH_WEBHOOK_SECRET", value: "whsec_abc", description: "Webhook" },
                ],
                params: [],
            }),
        });
        expect(updateRes.status).toBe(200);
        const updatedManifest = JSON.parse(readFileSync(join(credRoot, "github", "manifest.json"), "utf-8"));
        const updatedCred = JSON.parse(readFileSync(join(credRoot, "github", "credential.json"), "utf-8"));
        expect(updatedManifest.params).toBeUndefined();
        expect(updatedCred).toEqual({
            github_token: "ghp_updated_456",
            gh_webhook_secret: "whsec_abc",
        });

        // 5. 删除账号
        const delRes = await app.request("/services/github", { method: "DELETE" });
        expect(delRes.status).toBe(200);
        expect(existsSync(join(credRoot, "github"))).toBe(false);

        const afterDel = await app.request("/services/github");
        expect(afterDel.status).toBe(404);
    });

    it("参数与安全校验：非法 dir / 保留名 / 重复 dir(409) / 非法密钥名 / 跨账号重名密钥(400)", async () => {
        const app = makeApp();

        // 非法 dir / 路径穿越 / Windows 保留名
        for (const badDir of ["../evil", "GitHub", "a/b", "con", "nul", ""]) {
            const res = await app.request("/services", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ dir: badDir, name: "Bad", description: "", secrets: [] }),
            });
            expect(res.status, `dir=${badDir}`).toBe(400);
        }

        // 先建一个正常账号
        const ok1 = await app.request("/services", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                dir: "stripe",
                name: "Stripe",
                description: "",
                secrets: [{ name: "STRIPE_KEY", value: "sk_test_1", description: "" }],
            }),
        });
        expect(ok1.status).toBe(201);

        // 重复 dir → 409
        const dupDir = await app.request("/services", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                dir: "stripe",
                name: "Stripe 2",
                description: "",
                secrets: [],
            }),
        });
        expect(dupDir.status).toBe(409);

        // 跨服务重名密钥 → 400
        const crossDup = await app.request("/services", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                dir: "stripe-backup",
                name: "Stripe Backup",
                description: "",
                secrets: [{ name: "STRIPE_KEY", value: "sk_test_2", description: "" }],
            }),
        });
        expect(crossDup.status).toBe(400);

        // 非法密钥名（小写） / 空密钥值 → 400
        const badSecretName = await app.request("/services/stripe", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                name: "Stripe",
                description: "",
                secrets: [{ name: "stripe_lower", value: "abc", description: "" }],
            }),
        });
        expect(badSecretName.status).toBe(400);

        const emptySecretVal = await app.request("/services/stripe", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                name: "Stripe",
                description: "",
                secrets: [{ name: "STRIPE_KEY", value: "   ", description: "" }],
            }),
        });
        expect(emptySecretVal.status).toBe(400);

        // 更新/删除不存在的账号 → 404
        const missingPut = await app.request("/services/nonexistent", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "X", description: "", secrets: [] }),
        });
        expect(missingPut.status).toBe(404);

        const missingDel = await app.request("/services/nonexistent", { method: "DELETE" });
        expect(missingDel.status).toBe(404);
    });

    it("P0/P1 安全回归：拒绝改写或误删无 manifest.json 的非凭据子目录、大小写别名、空白填充与原型污染键", async () => {
        const app = makeApp();

        // 1. 无 manifest.json 的普通子目录（如 legacy/backup）不得被 PUT 劫持或 DELETE 递归删除
        const legacyDir = join(credRoot, "legacy");
        mkdirSync(legacyDir, { recursive: true });
        writeFileSync(join(legacyDir, "notes.txt"), "important");

        const putLegacy = await app.request("/services/legacy", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Hijack", description: "", secrets: [] }),
        });
        expect(putLegacy.status).toBe(404);
        expect(existsSync(join(legacyDir, "manifest.json"))).toBe(false);

        const delLegacy = await app.request("/services/legacy", { method: "DELETE" });
        expect(delLegacy.status).toBe(404);
        expect(existsSync(join(legacyDir, "notes.txt"))).toBe(true);

        // 2. 大小写精确匹配 + 前后空白拒绝
        const okCreate = await app.request("/services", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                dir: "github",
                name: "GitHub",
                description: "",
                secrets: [{ name: "GITHUB_TOKEN", value: "ghp_case_test", description: "" }],
            }),
        });
        expect(okCreate.status).toBe(201);

        // 大小写不一致的 GET/PUT/DELETE 均返回 404（避免 Windows 大小写不敏感导致自身重名或误删）
        expect((await app.request("/services/GitHub")).status).toBe(404);
        expect((await app.request("/services/GitHub", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                name: "GitHub",
                description: "",
                secrets: [{ name: "GITHUB_TOKEN", value: "ghp_case_test_2", description: "" }],
            }),
        })).status).toBe(404);
        expect((await app.request("/services/GitHub", { method: "DELETE" })).status).toBe(404);

        // 带空白填充的 dir 返回 400
        expect((await app.request("/services/%20github%20")).status).toBe(400);

        // 3. 原型污染键在 field / params 中被拒绝
        const protoField = await app.request("/services/github", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                name: "GitHub",
                description: "",
                secrets: [{ name: "GITHUB_TOKEN", field: "__proto__", value: "v", description: "" }],
            }),
        });
        expect(protoField.status).toBe(400);

        const protoParam = await app.request("/services/github", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                name: "GitHub",
                description: "",
                secrets: [],
                params: [{ name: "constructor", value: "v", description: "" }],
            }),
        });
        expect(protoParam.status).toBe(400);
    });
});

describe("方案 B：写接口立即失效热装载（1 秒冷却窗口内立即可用）", () => {
    it("冷却窗口内通过 POST/PUT/DELETE 修改凭据 → 脱敏、afterTool、beforeRequest、section 立即使用新表", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(10_000_000);

        const app = makeApp();
        const registry = createRegistry();
        registry.install(extension);

        try {
            // 首次装载（空目录）→ 进入 1 秒冷却窗口
            await ensureCredentialsLoaded();
            const sectionEntry = registry.snapshot().sections().map(({ section }) => section).find((s) => s.key === "secret-vault")!;
            expect(await sectionEntry.render({} as never, {} as never)).toBeUndefined();

            // 推进仅 100ms（仍在 1000ms 冷却期内），通过写接口新增凭据
            vi.setSystemTime(10_000_100);
            const createRes = await app.request("/services", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    dir: "cf",
                    name: "Cloudflare",
                    description: "CF API",
                    secrets: [{ name: "CF_TOKEN", value: "cf_real_token_v1", description: "API Token" }],
                }),
            });
            expect(createRes.status).toBe(201);

            // 仍在冷却期内（100ms），但写接口已归零冷却与指纹 → 全部防线立即识别新密钥
            expect(await redactText("hdr cf_real_token_v1")).toBe("hdr [REDACTED:CF_TOKEN]");
            const sysBlock = (await sectionEntry.render({} as never, {} as never)) as string;
            expect(sysBlock).toContain("`CF_TOKEN`");

            // 模拟同 jiffy 覆写：先把当前文件 mtime 固定，然后 PUT 修改密钥值并将 mtime 压回同值
            const credFile = join(credRoot, "cf", "credential.json");
            const manifestFile = join(credRoot, "cf", "manifest.json");
            const fixedStamp = new Date(10_000_000);
            utimesSync(credFile, fixedStamp, fixedStamp);
            utimesSync(manifestFile, fixedStamp, fixedStamp);
            await ensureCredentialsLoaded({ force: true });

            vi.setSystemTime(10_000_250); // 距上次装载仅 150ms（冷却期内）
            const putRes = await app.request("/services/cf", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    name: "Cloudflare",
                    description: "CF API",
                    secrets: [{ name: "CF_TOKEN", field: "cf_token", value: "cf_rotated_token_v2", description: "API Token" }],
                }),
            });
            expect(putRes.status).toBe(200);
            // 即使文件系统 mtime 落在同一 jiffy，写接口失效也已清掉 loadedFingerprint 与 loader fileCache
            utimesSync(credFile, fixedStamp, fixedStamp);
            utimesSync(manifestFile, fixedStamp, fixedStamp);

            // 热态 afterTool / beforeRequest 也必须立即感知新密钥（不再用旧表）
            const toolHook = extension.hooks!.find((h) => h.task === "pi.tool")!.handlers as {
                afterTool: (call: unknown, result: unknown, ctx: unknown, api: unknown) => Promise<{ output: Array<{ text: string }> } | undefined>;
            };
            const afterRes = await toolHook.afterTool(
                { type: "toolCall", id: "t1", name: "bash", arguments: {} },
                { output: [{ type: "text", text: "new=cf_rotated_token_v2 old=cf_real_token_v1" }], isError: false },
                { conversationId: 1 },
                {},
            );
            expect(afterRes?.output[0]?.text).toBe("new=[REDACTED:CF_TOKEN] old=cf_real_token_v1");

            // 冷却期内通过 DELETE 删除凭据 → 立即从脱敏表移除
            vi.setSystemTime(10_000_400);
            const delRes = await app.request("/services/cf", { method: "DELETE" });
            expect(delRes.status).toBe(200);

            expect(await redactText("val=cf_rotated_token_v2")).toBe("val=cf_rotated_token_v2");
            expect(await sectionEntry.render({} as never, {} as never)).toBeUndefined();
        } finally {
            registry.uninstall(extension);
        }
    });

    it("非写接口直接改盘仍保留 1 秒冷却降噪（未退化为每次都 stat）", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(20_000_000);
        await ensureCredentialsLoaded();

        // 直接写盘（不经 HTTP 写接口）
        mkdirSync(join(credRoot, "manual"), { recursive: true });
        writeFileSync(join(credRoot, "manual", "credential.json"), JSON.stringify({ key: "manual_secret_xyz" }));
        writeFileSync(join(credRoot, "manual", "manifest.json"), JSON.stringify({
            name: "Manual",
            description: "",
            secrets: { MANUAL_KEY: { field: "key", description: "" } },
        }));

        // 500ms 内仍命中 1 秒冷却
        vi.setSystemTime(20_000_500);
        expect(await redactText("manual_secret_xyz")).toBe("manual_secret_xyz");

        // 超过 1000ms 自动热装载
        vi.setSystemTime(20_001_200);
        expect(await redactText("manual_secret_xyz")).toBe("[REDACTED:MANUAL_KEY]");
    });

    it("在飞重载期间原子替换（不泄明文）+ 中途被写接口失效时发起方自动重扫至最新表", async () => {
        const app = makeApp();
        // 先写入 v1 并装载到在线 vault
        expect((await app.request("/services", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                dir: "svc",
                name: "Svc",
                description: "",
                secrets: [{ name: "SVC_KEY", value: "secret_v1_online", description: "" }],
            }),
        })).status).toBe(201);
        await ensureCredentialsLoaded();
        expect(await redactText("k=secret_v1_online")).toBe("k=[REDACTED:SVC_KEY]");

        // 拦截 loadCredentials：第一次调用挂起模拟慢速盘 I/O，挂起期间：
        // 1) 在线 vault 仍须保持 v1 完整（不得因提前 clear 出现空窗）；
        // 2) HTTP PUT 写入 v2 并触发 invalidateCredentialsCache()；
        // 3) 放行后，本次 ensureCredentialsLoaded 须自动追扫至 v2 再 resolve。
        const realLoad = loaderMod.loadCredentials;
        let releaseFirst!: () => void;
        let firstEntered!: () => void;
        const firstEnteredPromise = new Promise<void>((r) => { firstEntered = r; });
        const firstGate = new Promise<void>((r) => { releaseFirst = r; });
        let calls = 0;
        const loadSpy = vi.spyOn(loaderMod, "loadCredentials").mockImplementation(async (v, dir, credentials, warn) => {
            calls++;
            if (calls === 1) {
                firstEntered();
                await firstGate;
            }
            return realLoad(v, dir, credentials, warn);
        });

        try {
            // 先外部改盘触发需要重载，启动在飞装载
            writeFileSync(join(credRoot, "svc", "credential.json"), JSON.stringify({ svc_key: "secret_v1_disk" }));
            const bump = new Date(Date.now() + 10_000);
            utimesSync(join(credRoot, "svc", "credential.json"), bump, bump);
            const inFlight = ensureCredentialsLoaded({ force: true });
            await firstEnteredPromise;

            // 在飞 I/O 窗口内：同步钩子读到的在线 vault 依然完整脱敏 v1（无空窗）
            const toolHook = extension.hooks!.find((h) => h.task === "pi.tool")!.handlers as {
                afterTool: (call: unknown, result: unknown, ctx: unknown, api: unknown) => Promise<{ output: Array<{ text: string }> } | undefined>;
            };
            const midRedacted = await toolHook.afterTool(
                { type: "toolCall", id: "t1", name: "bash", arguments: {} },
                { output: [{ type: "text", text: "during=secret_v1_online" }], isError: false },
                { conversationId: 1 },
                {},
            );
            expect(midRedacted?.output[0]?.text).toBe("during=[REDACTED:SVC_KEY]");

            // 在飞期间 HTTP PUT 写入 v2（触发方案 B 失效）
            const putRes = await app.request("/services/svc", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    name: "Svc",
                    description: "",
                    secrets: [{ name: "SVC_KEY", field: "svc_key", value: "secret_v2_latest", description: "" }],
                }),
            });
            expect(putRes.status).toBe(200);

            // 放行首次慢 I/O → 循环自动补扫第 2 轮 → inFlight resolve 时已持有 v2
            releaseFirst();
            await inFlight;
            expect(calls).toBe(2);
            expect(await redactText("k=secret_v2_latest")).toBe("k=[REDACTED:SVC_KEY]");
        } finally {
            loadSpy.mockRestore();
        }
    });
});

describe("vault-logic 前端纯函数", () => {
    const tr = (zh: string) => zh;

    it("slugifyServiceDir 与 normalizeSecretNameInput 正确规范化用户输入", () => {
        expect(slugifyServiceDir("  GitHub Enterprise! ")).toBe("github-enterprise");
        expect(slugifyServiceDir("my_service_01")).toBe("my_service_01");
        expect(normalizeSecretNameInput("github-token 1")).toBe("GITHUB_TOKEN_1");
    });

    it("validateDraftClient 拦截缺失名称、非法密钥名、重复项，通过合法草稿", () => {
        const draft = createEmptyDraft();
        expect(validateDraftClient(draft, true, tr)).toContain("账号名称");

        draft.name = "GitHub";
        draft.dir = "github";
        draft.secrets[0]!.name = "GITHUB_TOKEN";
        draft.secrets[0]!.value = "ghp_123";
        expect(validateDraftClient(draft, true, tr)).toBeNull();

        const snap1 = serializeDraftForDirtyCheck(draft);
        draft.secrets[0]!.value = "ghp_456";
        expect(serializeDraftForDirtyCheck(draft)).not.toBe(snap1);
    });

    it("draftToPayload 对与既有 customField 碰撞的派生 field 自动加后缀消歧", () => {
        const draft = draftFromRecord({
            dir: "github",
            name: "GitHub",
            description: "",
            secrets: [{ name: "GITHUB_TOKEN", field: "token", value: "ghp_1", description: "" }],
            params: [],
        });
        draft.secrets.push({
            uid: "row_new",
            name: "TOKEN",
            field: "token",
            customField: false,
            value: "ghp_2",
            description: "",
        });
        const payload = draftToPayload(draft, false) as { secrets: Array<{ name: string; field: string }> };
        expect(payload.secrets).toEqual([
            { name: "GITHUB_TOKEN", field: "token", value: "ghp_1", description: "" },
            { name: "TOKEN", field: "token_2", value: "ghp_2", description: "" },
        ]);
    });
});

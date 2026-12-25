import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
    askAiWithSpace,
    assembleSpaceHtml,
    startCreateSpaceChat,
} from "@/extensions/spaces/ui-src/spaces-shared.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const UI_DIR = resolve(REPO_ROOT, "src/extensions/spaces/ui-src");

describe("spaces UI 纯逻辑与沙箱安全契约", () => {
    it("assembleSpaceHtml 注入主题变量、instanceId 双向校验与 window.SeedApp，且安全转义 '<'", () => {
        const out = assembleSpaceHtml(
            "<!DOCTYPE html><html><head><title>Demo</title></head><body><h1>Hi</h1></body></html>",
            {
                appId: "demo",
                instanceId: "demo:1:abc",
                env: { theme: "dark", locale: "zh-CN", isMobile: false },
                themeVars: {
                    "--color-base-100": "oklch(25% 0.01 250)",
                    "--color-primary": "oklch(65% 0.2 260)",
                },
            },
        );

        expect(out).toContain('id="__seed_space_theme__"');
        expect(out).toContain("--color-base-100: oklch(25% 0.01 250);");
        expect(out).toContain('id="__seed_space_bridge__"');
        expect(out).toContain('"instanceId":"demo:1:abc"');
        expect(out).toContain("msg.instanceId !== instanceId");
        expect(out).toContain("window.SeedApp = Object.freeze");
        expect(out).toContain('rpc("ui.renderMarkdown", { content: content })');
        expect(out).toContain('document.addEventListener("click"');
        expect(out).toContain('if (!ev.isTrusted) return');
        expect(out).toContain('rpc("ui.openExternalLink", { url: anchor.getAttribute("href") })');
        expect(out.indexOf("__seed_space_bridge__")).toBeLessThan(out.indexOf("<title>Demo</title>"));

        const escaped = assembleSpaceHtml("<html><head></head><body></body></html>", {
            appId: "safe",
            instanceId: "safe:1:xyz",
            env: { theme: "light", locale: "</script><script>alert(1)</script>", isMobile: false },
            themeVars: {},
        });
        expect(escaped).not.toContain("</script><script>alert(1)</script>");
        expect(escaped).toContain("\\u003c/script>");
    });

    it("askAiWithSpace 总是打开新会话并预填修改提示词，不读取或复用上一个会话", () => {
        const navigate = vi.fn();
        const fillInput = vi.fn();
        const get = vi.fn(() => { throw new Error("不应读取上一个会话"); });
        const ctx = { state: { get }, ui: { navigate }, input: { fillInput } } as any;

        askAiWithSpace(ctx, "修改看板");
        expect(get).not.toHaveBeenCalled();
        expect(navigate).toHaveBeenCalledExactlyOnceWith("/new");
        expect(fillInput).toHaveBeenCalledExactlyOnceWith("修改看板");
        expect(navigate.mock.invocationCallOrder[0]).toBeLessThan(fillInput.mock.invocationCallOrder[0]);
    });

    it("空间内 AI 操作带上宿主绑定的 appId，预填新会话且不自动发送", () => {
        for (const [locale, expected] of [
            ["zh-CN", "当前空间（appId: kanban）\n任务：拆解 task_123"],
            ["en-US", "Current space (appId: kanban)\nTask: 拆解 task_123"],
        ]) {
            const navigate = vi.fn();
            const fillInput = vi.fn();
            const ctx = { locale, ui: { navigate }, input: { fillInput } } as any;
            askAiWithSpace(ctx, "拆解 task_123", "kanban");
            expect(navigate).toHaveBeenCalledExactlyOnceWith("/new");
            expect(fillInput).toHaveBeenCalledExactlyOnceWith(expected);
            expect(navigate.mock.invocationCallOrder[0]).toBeLessThan(fillInput.mock.invocationCallOrder[0]);
        }
    });

    it("startCreateSpaceChat 直接跳 /new 并预填「帮我创建一个新的空间小应用：」", () => {
        const navigate = vi.fn();
        const fillInput = vi.fn();
        const ctx = {
            locale: "zh-CN",
            ui: { navigate },
            input: { fillInput },
        } as any;

        startCreateSpaceChat(ctx);
        expect(navigate).toHaveBeenCalledWith("/new");
        expect(fillInput).toHaveBeenCalledWith("帮我创建一个新的空间小应用：");
    });

    it("SpaceFrame、Sidebar、HomePage、AppPage、ToolCard 与 SourceModal 遵循精简契约与沙箱红线", () => {
        const frameSrc = readFileSync(resolve(UI_DIR, "SpaceFrame.vue"), "utf-8");
        expect(frameSrc).toContain('sandbox="allow-scripts allow-forms allow-downloads"');
        expect(frameSrc).not.toContain("allow-same-origin");
        expect(frameSrc).toContain(':key="frameKey"');
        expect(frameSrc).toContain("if (!win || !reqInstanceId || !reqAppId || ev.source !== win) return");
        expect(frameSrc).toContain("msg.instanceId !== reqInstanceId");
        expect(frameSrc).toContain('!navigator.userActivation?.isActive');
        expect(frameSrc).toContain('url.protocol !== "https:" && url.protocol !== "http:"');
        expect(frameSrc).toContain('ctx.ui.openExternalLink(url.href)');
        expect(frameSrc).toContain("askAiWithSpace(ctx, prompt, targetAppId)");
        expect(frameSrc).toContain("if (!prompt) return false;");
        expect(frameSrc).toContain("if (activeInstanceId.value !== reqInstanceId || iframeRef.value?.contentWindow !== sourceWin) return");
        expect(frameSrc).toContain("if (err?.code === 404) return null");
        expect(frameSrc).toContain("let metaSeq = 0");
        expect(frameSrc).toContain("metaSeq !== metaAtStart");
        expect(frameSrc).toContain("if (loading.value) return;");
        expect(frameSrc).toContain("encodeKvKey(params.key)");
        expect(frameSrc).toContain("void refreshMetaOnly(props.appId)");
        expect(frameSrc).toMatch(/ev\.kind === "ui_updated" \|\| ev\.kind === "app_created"\) \{\s*void loadApp\(props\.appId\)/);
        expect(frameSrc).toContain("loadSeq += 1");
        expect(frameSrc).toContain("{ replay: false }");

        const sidebarSrc = readFileSync(resolve(UI_DIR, "SpacesSidebarSection.vue"), "utf-8");
        expect(sidebarSrc).toContain("{ replay: false }");
        expect(sidebarSrc).toContain("if (seq !== fetchSeq) return");
        expect(sidebarSrc).toContain("if (renamingId.value !== app.id) return");
        expect(sidebarSrc).toContain("function cancelRename()");
        expect(sidebarSrc).toContain("function onGlobalKeydown");
        expect(sidebarSrc).toContain('document.addEventListener("pointerdown", onGlobalPointerDown, true)');
        expect(sidebarSrc).toContain('document.removeEventListener("pointerdown", onGlobalPointerDown, true)');
        expect(sidebarSrc).toContain('window.addEventListener("blur", closeMenus)');
        expect(sidebarSrc).toContain('window.removeEventListener("blur", closeMenus)');
        expect(sidebarSrc).toContain('window.addEventListener("resize", updateFloatingPosition)');
        expect(sidebarSrc).toContain('window.removeEventListener("resize", updateFloatingPosition)');
        expect(sidebarSrc).toContain('window.visualViewport?.addEventListener("resize", updateFloatingPosition)');
        expect(sidebarSrc).toContain('window.visualViewport?.removeEventListener("resize", updateFloatingPosition)');
        expect(sidebarSrc).toContain('ev.composedPath()');
        expect(sidebarSrc).toContain("navigateToSpacesHome(ctx, props.closeSidebar)");
        expect(sidebarSrc).not.toContain("startCreateSpaceChat");
        expect(sidebarSrc).not.toContain("PlusIcon");
        expect(sidebarSrc).not.toContain("tabular-nums");
        expect(sidebarSrc).toContain("lg:group-hover/space-section:opacity-100");
        expect(sidebarSrc).not.toContain("openModal");

        const homeSrc = readFileSync(resolve(UI_DIR, "SpacesHomePage.vue"), "utf-8");
        expect(homeSrc).toContain("{ replay: false }");
        expect(homeSrc).toContain("if (seq !== fetchSeq) return");
        expect(homeSrc).not.toContain("#seed-ext-route-actions");
        expect(homeSrc).not.toContain("submitIdea");
        expect(homeSrc).not.toContain("templates");
        expect(homeSrc).toContain('@click="startCreateSpaceChat(ctx)"');
        expect(homeSrc).toContain('t("添加空间", "Add Space")');
        expect(homeSrc).toContain('class="w-full space-y-4"');
        expect(homeSrc).not.toContain("max-w-5xl");
        expect(homeSrc).toContain("grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4");
        expect(homeSrc).toContain("card bg-base-200 border border-base-300 shadow-sm");
        expect(homeSrc).toContain("mt-auto pt-2 border-t border-base-300");

        const toolCardSrc = readFileSync(resolve(UI_DIR, "SpaceToolCard.vue"), "utf-8");
        expect(toolCardSrc).not.toContain("openSpacePreview");
        expect(toolCardSrc).toContain("<ToolCard");
        expect(toolCardSrc).toContain("normalizeToolArgs(props.args)");
        expect(toolCardSrc).toContain('props.state === "success"');
        expect(toolCardSrc).toContain(':title="summaryText"');
        expect(toolCardSrc).toContain('#actions');
        expect(toolCardSrc).not.toContain("function formatJson");
        expect(toolCardSrc).not.toContain("my-1");

        const appPageSrc = readFileSync(resolve(UI_DIR, "SpaceAppPage.vue"), "utf-8");
        expect(appPageSrc).toContain('props.setTitle?.(appId.value || t("空间", "Space"))');
        expect(appPageSrc).toContain("() => props.setTitle");

        const sourceModalSrc = readFileSync(resolve(UI_DIR, "SpaceSourceModal.vue"), "utf-8");
        expect(sourceModalSrc).toContain('typeof parsed !== "object" || Array.isArray(parsed)');
        expect(sourceModalSrc).toContain("collections: parsed.collections ?? null");
        expect(sourceModalSrc).toContain("expectedRevision: loadedRevision.value");
        expect(sourceModalSrc).toContain('if (current === "data") void loadData()');
        expect(sourceModalSrc).toContain("silent: true");

        for (const file of ["SpacesSidebarSection.vue", "SpaceAppPage.vue"]) {
            const src = readFileSync(resolve(UI_DIR, file), "utf-8");
            expect(src, file).toContain('data-seed-ext-scope="spaces"');
        }
    });
});

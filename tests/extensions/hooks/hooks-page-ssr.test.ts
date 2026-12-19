/**
 * HooksPage 表单渲染测试（SSR）：真实编译 SFC 并 renderToString，断言每种「事件 × 运行方式」
 * 组合下该显示的字段控件都在 HTML 里、不该显示的不在。
 *
 * 背景：此前「高级设置」区用 daisyUI 折叠组件，字段在 SSR/HTML 层面一直都在——真凶是
 * 扩展自己的 Tailwind 产物把与 daisyUI 组件同名的那组工具类生成在最高优先级的
 * ext-utilities 层，压过宿主 daisyUI 的组件规则，内容整块不可见。本套 SSR 测试抓不住
 * CSS 层叠导致的视觉不可见（下方的产物断言才是那道防线），它防的是模板结构回归：
 * 字段控件被 v-if 错误隐藏、或换用其他折叠机制。已知盲区：mock 掉 ext-ui-sdk 绕过
 * __SEED_SHARED__/inject 真实契约；emptyHookForm 打桩绕过 openEdit 回填路径与
 * 编辑元信息区（ID/创建/更新时间），那条路径由 hooks-logic.test.ts 的往返测试覆盖。
 *
 * 表单初始态经 emptyHookForm 打桩设为目标组合（SSR 一次性渲染无法点击切换）。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createSSRApp, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { describe, expect, it, vi } from "vitest";

const injectedContext = {
    locale: "zh",
    state: { get: () => ({ agents: [] }) },
    api: { ext: async () => ({ hooks: [] }), get: async () => [] },
    ui: { toast: { success() {} }, hasHeaderSlot: () => false, confirm: async () => false },
};

vi.mock("@seedagent/sdk/ui", () => ({
    useHostContext: () => injectedContext,
    pickLocaleText: (_locale: string, d: { zh: string; en: string }) => d.zh,
}));

let formOverride: { event: string; runMode: "shell" | "process" | "script" } | undefined;
vi.mock("@/extensions/hooks/ui-src/hooks-logic.js", async (importOriginal) => {
    const mod = await importOriginal<typeof import("@/extensions/hooks/ui-src/hooks-logic.js")>();
    return { ...mod, emptyHookForm: () => ({ ...mod.emptyHookForm(), ...(formOverride ?? {}) }) };
});

import HooksPage from "@/extensions/hooks/ui-src/HooksPage.vue";
import { HOOK_EVENTS, isServerEvent, isToolEvent, type HookEvent, type HookRunMode } from "@/extensions/hooks/ui-src/hooks-logic.js";

const LABELS = {
    enabled: "启用",
    background: "后台运行",
    scope: "作用范围",
    matcher: "工具匹配器",
    command: "命令",
    scriptPath: "脚本路径",
    args: "参数（每行一个）",
    shell: "Shell 路径",
    timeout: "超时（秒）",
    status: "状态日志说明",
    custom: "自定义 JSON 字段",
} as const;

async function renderForm(event: HookEvent, runMode: HookRunMode): Promise<string> {
    formOverride = { event, runMode };
    const html = await renderToString(createSSRApp({ render: () => h(HooksPage) }));
    formOverride = undefined;
    return html;
}

describe("HooksPage 编辑表单：每种事件 × 运行方式的字段可见性（SSR 渲染）", () => {
    for (const event of HOOK_EVENTS) {
        for (const runMode of ["shell", "process", "script"] as const) {
            it(`${event} / ${runMode}`, async () => {
                const html = await renderForm(event, runMode);
                const has = (label: string) => expect(html, `应显示「${label}」`).toContain(label);
                const hasNot = (label: string) => expect(html, `不应显示「${label}」`).not.toContain(label);

                // 常显字段
                has(LABELS.enabled);
                has(LABELS.background);
                if (runMode === "script") has(LABELS.scriptPath); else has(LABELS.command);
                has(LABELS.timeout);
                has(LABELS.status);
                has(LABELS.custom);
                // 条件字段
                if (isToolEvent(event)) has(LABELS.matcher); else hasNot(LABELS.matcher);
                if (isServerEvent(event)) hasNot(LABELS.scope); else has(LABELS.scope);
                if (runMode === "process") has(LABELS.args); else hasNot(LABELS.args);
                if (runMode === "shell") has(LABELS.shell); else hasNot(LABELS.shell);
                if (runMode === "script") {
                    expect(html).toContain("export default async (input)");
                    expect(html).toMatch(/type="checkbox"[^>]*disabled/);
                }
            });
        }
    }

    it("高级区不再用折叠组件（无 collapse 类名，超时字段直接可见）", async () => {
        const html = await renderForm("PreToolUse", "shell");
        expect(html).not.toMatch(/class="[^"]*\bcollapse\b/);
        expect(html).toContain(LABELS.timeout);
    });

    it("产物 CSS 不得生成与 daisyUI 组件同名的冲突工具类（.collapse 等会压掉宿主组件规则）", async () => {
        // 扩展 Tailwind 产物落在最高优先级的 ext-utilities 层；同名工具类（与 daisyUI
        // 组件同名的那组：折叠/表格/滤镜等）会静默压过宿主组件规则，这正是「字段在
        // HTML 里但整块不可见」那次事故的根因。模板已不用这些类名，此断言防止任何人
        // （或注释字样）让 Tailwind 重新生成它们。
        // 构建到临时目录再检查产物 __css，避免依赖预构建的 dist/（CI 中 npm test 先于 build-official 运行）。
        const tmpDir = mkdtempSync(join(tmpdir(), "hooks-css-test-"));
        try {
            const { buildExtension } = await import("../../../packages/sdk/bin/build-ext.mjs");
            await buildExtension({ extDir: resolve("src/extensions/hooks"), outDir: tmpDir });
            const mjs = readFileSync(join(tmpDir, "ui", "hooks-page.mjs"), "utf8");
            const css = /__css\s*[:=]\s*(["'`])([\s\S]*?)\1/.exec(mjs)?.[2] ?? "";
            expect(css, "hooks-page.mjs 构建产物未找到 __css").not.toBe("");
            for (const dangerous of [".collapse{", ".table{", ".filter{"]) {
                expect(css, `产物 __css 含冲突工具类 ${dangerous}`).not.toContain(dangerous);
            }
        } finally {
            rmSync(tmpDir, { recursive: true, force: true });
        }
    }, 30_000);

    it("ServerStart：后台运行开关为禁用且锁定为开", async () => {
        const html = await renderForm("ServerStart", "shell");
        expect(html).toMatch(/type="checkbox"[^>]*checked[^>]*disabled|disabled[^>]*checked/);
    });

    it("PreToolUse / script：显示脚本模式选项、新拦截描述与锁定关态的后台运行开关", async () => {
        const html = await renderForm("PreToolUse", "script");
        expect(html).toContain("JS/TS 脚本");
        expect(html).toContain("退出码 2 或脚本返回 { block } 可拦截");
        expect(html).toContain("脚本模式固定同步执行");
        expect(html).toContain("D:\\scripts\\guard.ts");
    });
});

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { parsePiViews } from "@seedagent/sdk";
import { activate, extension } from "@/extensions/spaces/index.js";
import { SPACES_CHANGED_EVENT } from "@/extensions/spaces/events.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");
const EXT_DIR = resolve(REPO_ROOT, "src/extensions/spaces");

describe("spaces 扩展清单、技能与路由挂载契约", () => {
    let tempRoot = "";

    afterEach(() => {
        if (tempRoot) {
            rmSync(tempRoot, { recursive: true, force: true });
            tempRoot = "";
        }
    });

    it("package.json 声明合法的 4 个视图槽位与根 SKILL.md", () => {
        const pkg = JSON.parse(readFileSync(join(EXT_DIR, "package.json"), "utf-8"));
        expect(pkg.name).toBe("spaces");
        expect(pkg.pi.id).toBe("spaces");
        expect(pkg.pi.category).toBe("productivity");
        expect(pkg.pi.extensions).toEqual(["./index.ts"]);

        const parsed = parsePiViews(pkg.pi.views, { strict: true, extId: "spaces" });
        expect(parsed.map((v) => `${v.id}:${v.slot}`)).toEqual([
            "sidebar:sidebar-section",
            "app:page",
            "home:page",
            "tool-card:tool-card",
        ]);

        const toolCard = parsed.find((v) => v.id === "tool-card");
        expect(toolCard?.match?.toolNames).toEqual(["space_app", "space_data"]);

        for (const v of pkg.pi.views) {
            expect(existsSync(resolve(EXT_DIR, v.src))).toBe(true);
        }
        expect(existsSync(join(EXT_DIR, "SKILL.md"))).toBe(true);
    });

    it("activate(ctx) 注册工具、声明事件名并挂载 HTTP 路由", async () => {
        tempRoot = mkdtempSync(join(tmpdir(), "spaces-manifest-test-"));
        const dataDir = join(tempRoot, "data", "spaces");
        const ctx = createMockExtensionContext({
            id: "spaces",
            overrides: {
                paths: { dataDir },
            },
        });

        expect(extension.name).toBe("spaces");
        const activation = await activate(ctx);
        expect(activation.extension?.name).toBe("spaces");
        expect(activation.contributions?.eventNames).toEqual([SPACES_CHANGED_EVENT]);

        const app = new Hono();
        await activation.server!.mountRoutes!(app, "/api/extensions/spaces");

        const appsRes = await app.request("/api/extensions/spaces/apps");
        expect(appsRes.status).toBe(200);
        const appsJson = (await appsRes.json()) as any;
        expect(appsJson.ok).toBe(true);
        expect(appsJson.payload.apps).toEqual([]);
    });
});

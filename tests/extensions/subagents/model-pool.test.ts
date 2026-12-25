import { expect, it, vi } from "vitest";
import * as pool from "@/extensions/subagents/model-pool.js";
import { getSubagentContext, setSubagentContext } from "@/extensions/subagents/ctx.js";
import { installTestPool } from "./model-pool-fixture.js";

const entry = { provider: "p", model: "x/y", alias: "Dev", enabled: true, tags: ["coding"] };

it("resolves aliases at creation and never substitutes a different provider or a disabled model", () => {
    const other = { ...entry, provider: "q", alias: "Alt" };
    const rows = [entry, other];
    expect(pool.resolvePoolModel("dev", rows)).toEqual({ ok: true, provider: "p", model: "x/y" });
    expect(pool.resolvePoolModel("q/x/y", rows)).toEqual({ ok: true, provider: "q", model: "x/y" });
    expect(pool.resolvePoolModel("dev", [{ ...other, alias: "Dev" }])).toMatchObject({ provider: "q" });
    for (const ref of ["", "p/x/y", "dev", "x/y", "Q/x/y", "q/X/y", "unknown"]) {
        expect(pool.resolvePoolModel(ref, [{ ...entry, enabled: false }, other])).toMatchObject({ ok: false });
    }
});

it("accepts the `model:provider/model` reference that # completion inserts, after any exact alias match", () => {
    expect(pool.resolvePoolModel("model:p/x/y", [entry])).toEqual({ ok: true, provider: "p", model: "x/y" });
    const literal = { ...entry, provider: "q", alias: "model:dev" };
    expect(pool.resolvePoolModel("model:dev", [literal])).toMatchObject({ provider: "q" });
    // only a full reference is retried: a disabled name must never fall back to a different alias
    expect(pool.resolvePoolModel("model:dev", [{ ...literal, enabled: false }, { ...entry, provider: "r", alias: "dev" }])).toMatchObject({ ok: false });
    expect(pool.resolvePoolModel("model:nope", [entry]).message).toContain("p/x/y（别名：Dev）");
});

it("drops a built-in description override edited back to the default text and rejects a custom tag reusing a built-in id", () => {
    const base = { modelPool: [], customTags: [] };
    const coding = pool.builtinTags.find(tag => tag.id === "coding")!;
    expect(pool.parsePoolSettings({ ...base, tagDescriptionOverrides: { coding: ` ${coding.description} ` } }))
        .toEqual({ ok: true, value: { autoSelectModel: true, modelPool: [], customTags: [], tagDescriptionOverrides: {} } });
    expect(pool.parsePoolSettings({ ...base, customTags: [{ id: "coding", name: "文档" }] })).toMatchObject({ ok: false });
});

it("asks the authorized catalog only for an enabled pool and renders untagged or undescribed entries plainly", async () => {
    setSubagentContext({ id: "subagents", log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }, models: {}, config: {} } as never);
    const config = installTestPool();
    const catalog = vi.fn(getSubagentContext().models.listAuthorizedCatalog);
    getSubagentContext().models.listAuthorizedCatalog = catalog;
    const settings = pool.parsePoolSettings(config.get()).value;
    const available = await pool.getAvailablePool(settings);
    expect(available.map(row => `${row.provider}/${row.model}`)).toEqual(["worker/x/y", "worker/b"]);
    expect(catalog).toHaveBeenCalledTimes(1);
    catalog.mockClear();
    const disabled = { provider: "worker", model: "x/y", enabled: false, tags: [] };
    expect(await pool.getAvailablePool({ ...settings, modelPool: [] })).toEqual([]);
    expect(await pool.getAvailablePool({ ...settings, modelPool: [disabled] })).toEqual([]);
    expect(catalog).not.toHaveBeenCalled();

    const rows = [{ provider: "worker", model: "b", enabled: true, tags: [] }, { provider: "other", model: "hidden", enabled: true, alias: "Docs", tags: ["doc", "coding"] }];
    const text = pool.formatModelCatalog({ ...settings, customTags: [{ id: "doc", name: "文档" }] }, rows);
    expect(text).toContain("- worker/b：通用");
    expect(text).toContain("- other/hidden（别名：Docs）：文档、编程开发");
    expect(text).not.toContain("文档：");
    expect(text.match(/按现有规范 补测试/g)).toHaveLength(1);
    const manual = pool.formatModelCatalog({ ...settings, autoSelectModel: false }, [rows[0]]);
    expect(manual.endsWith("- worker/b")).toBe(true);
    expect(manual).not.toMatch(/通用|按现有规范/);
});

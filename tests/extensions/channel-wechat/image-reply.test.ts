import { describe, expect, it } from "vitest";
import { setWechatContext } from "@/extensions/channel-wechat/ctx.js";

const registeredCapabilities = new Map<string, Set<string>>();
setWechatContext({
    host: {
        contracts: {
            toolsForCapability: (cap: string) => [...(registeredCapabilities.get(cap) ?? [])],
        },
        media: {
            extractMarkdownImageUrls: (text: string) => {
                const out: string[] = [];
                const re = /!\[[^\]]*\]\(\s*<?(\/assets\/[^>\s)]+)>?/g;
                let m: RegExpExecArray | null;
                while ((m = re.exec(text)) !== null) out.push(m[1]!);
                return out;
            },
        },
    },
} as any);

const sharedToolCapabilities = () => ({
    register: (cap: string, tool: string) => {
        let s = registeredCapabilities.get(cap);
        if (!s) {
            s = new Set();
            registeredCapabilities.set(cap, s);
        }
        s.add(tool);
        return () => s!.delete(tool);
    },
});
import {
    createMarkdownImageStreamFilter,
    extractAssetUrls,
    extractGeneratedImageUrlsFromMessages,
    getCurrentTurnMessages,
    stripMarkdownImages,
    stripSuccessfullySentMarkdownImages,
    buildDeliveredImageReplyText,
} from "@/extensions/channel-wechat/image-reply.js";

describe("channel-wechat image-reply", () => {
    it("跨流式 flush 暂存并移除 Markdown 图片，不泄漏图片语法", () => {
        const filter = createMarkdownImageStreamFilter();

        expect(filter.push("正文前缀\n![预览](/assets/images/")).toBe("正文前缀\n");
        expect(filter.push("session/s1/a.png)\n正文后缀")).toBe("\n正文后缀");
        expect(filter.finish()).toBe("");
    });

    it("在感叹号强断句边界暂存尾部，仍能移除下一块开始的图片语法", () => {
        const filter = createMarkdownImageStreamFilter();

        expect(filter.push("正文!")).toBe("正文");
        expect(filter.push("[预览](/assets/images/session/s1/a.png)后文")).toBe("后文");
        expect(filter.finish()).toBe("");
    });

    it("compaction 改变历史消息数量后仍按最后一条 user 定位当前 turn", () => {
        const current = getCurrentTurnMessages([
            { role: "assistant", content: [{ type: "text", text: "压缩后的历史" }] },
            { role: "user", content: [{ type: "text", text: "请生成图片" }] },
            { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "generate_image" }] },
            { role: "toolResult", toolCallId: "call-1", toolName: "generate_image", content: [] },
            { role: "assistant", content: [{ type: "text", text: "完成" }] },
        ]);

        expect(current).toHaveLength(4);
        expect(current[0].role).toBe("user");
        expect(current[2].role).toBe("toolResult");
    });

    it("发送失败且 assistant 未包含 URL 时追加可见地址", () => {
        const url = "/assets/images/session/s1/fallback.png";
        expect(buildDeliveredImageReplyText("图片已生成。", [url], new Set())).toBe(
            `图片已生成。\n${url}`,
        );
    });

    it("只移除成功发送的 Markdown 图片，失败图片保留为可见降级", () => {
        const first = "/assets/images/session/s1/a.png";
        const second = "/assets/images/session/s1/b.png";
        const text = `成功：![](${first})\n失败：![](${second})`;

        expect(stripSuccessfullySentMarkdownImages(text, new Set([first]))).toBe(
            `成功：\n失败：![](${second})`,
        );
    });

    it("只移除成功发送且带 title/尖括号地址的 Markdown 图片", () => {
        const first = "/assets/images/session/s1/a.png";
        const second = "/assets/images/session/s1/b.png";
        const text = `成功：![一](<${first}> "预览")
失败：![二](${second} "保留")`;

        expect(stripSuccessfullySentMarkdownImages(text, new Set([first]))).toBe(
            `成功：
失败：![二](${second} "保留")`,
        );
    });

    it("finish 时丢弃未闭合的 Markdown 图片候选，避免泄漏和正文重复", () => {
        const filter = createMarkdownImageStreamFilter();

        expect(filter.push("普通文本 ![尚未写完")).toBe("普通文本 ");
        expect(filter.finish()).toBe("");
    });

    it("finish 时释放强断句边界暂存的单独感叹号正文", () => {
        const filter = createMarkdownImageStreamFilter();

        expect(filter.push("完成了!")).toBe("完成了");
        expect(filter.finish()).toBe("!");
    });

    it("降级追加 URL 时用精确匹配，避免路径前缀误判已可见", () => {
        const shortUrl = "/assets/images/session/s1/a.png";
        const longUrl = "/assets/images/session/s1/a.png.backup";
        // visibleText 含 shortUrl 子串，但不应吞掉 longUrl 的降级追加。
        expect(buildDeliveredImageReplyText(`保留 ${shortUrl}`, [longUrl], new Set())).toBe(
            `保留 ${shortUrl}\n${longUrl}`,
        );
    });

    it("extractGeneratedImageUrlsFromMessages 仅提取已注册 image-generation 能力工具的结果，忽略 bash/read 等无关工具", () => {
        const unregister = sharedToolCapabilities().register("image-generation", "custom_img_tool");
        try {
            const messages = [
                {
                    role: "toolResult",
                    toolCallId: "c1",
                    toolName: "bash",
                    content: [{ type: "text", text: "ls output: /assets/images/session/s1/old.png" }],
                },
                {
                    role: "toolResult",
                    toolCallId: "c2",
                    toolName: "read",
                    content: [{ type: "text", text: "log mentions /assets/images/session/s1/from-read.png" }],
                },
                {
                    role: "toolResult",
                    toolCallId: "c3",
                    toolName: "custom_img_tool",
                    content: [{ type: "text", text: "Saved: /assets/images/session/s1/new.png" }],
                },
            ];

            expect(extractGeneratedImageUrlsFromMessages(messages)).toEqual([
                "/assets/images/session/s1/new.png",
            ]);
        } finally {
            unregister();
        }
    });

    it("extractGeneratedImageUrlsFromMessages 在无任何 image-generation 能力工具注册时返回空数组", () => {
        const messages = [
            {
                role: "toolResult",
                toolCallId: "c1",
                toolName: "bash",
                content: [{ type: "text", text: "/assets/images/session/s1/old.png" }],
            },
        ];

        expect(extractGeneratedImageUrlsFromMessages(messages)).toEqual([]);
    });
});

describe("extractAssetUrls", () => {
    it("从纯文本中提取所有 /assets URL", () => {
        const text = [
            "通过 xxx 生成了 2 张图片。",
            "/assets/images/session/s1/a.png",
            "/assets/images/session/s1/b.jpg",
        ].join("\n");

        expect(extractAssetUrls(text)).toEqual([
            "/assets/images/session/s1/a.png",
            "/assets/images/session/s1/b.jpg",
        ]);
    });

    it("无 URL 时返回空数组", () => {
        expect(extractAssetUrls("纯文本回复")).toEqual([]);
    });

    it("忽略非 /assets 开头的 URL", () => {
        expect(extractAssetUrls("参考 https://example.com/img.png")).toEqual([]);
    });

    it("也能从 Markdown 图片语法中提取 URL", () => {
        expect(extractAssetUrls("![](/assets/images/session/x/y.png)")).toEqual([
            "/assets/images/session/x/y.png",
        ]);
    });

    it("剥离紧贴 URL 尾部的中英文标点", () => {
        expect(extractAssetUrls("地址：/assets/images/session/s1/a.png。")).toEqual([
            "/assets/images/session/s1/a.png",
        ]);
        expect(extractAssetUrls("地址：/assets/images/session/s1/a.png,")).toEqual([
            "/assets/images/session/s1/a.png",
        ]);
        expect(extractAssetUrls("见 /assets/images/session/s1/a.png!")).toEqual([
            "/assets/images/session/s1/a.png",
        ]);
    });
});

describe("stripMarkdownImages", () => {
    it("移除 Markdown 图片语法，保留周围文字", () => {
        const input = "这是生成的图：\n![](/assets/images/session/x/y.png)\n请看效果。";
        const result = stripMarkdownImages(input);
        expect(result).toBe("这是生成的图：\n\n请看效果。");
    });

    it("移除带 alt 文本的图片语法", () => {
        const input = "![酿酒弹窗](/assets/images/session/a/b.png)";
        expect(stripMarkdownImages(input)).toBe("");
    });

    it("移除带 title、尖括号地址和转义 alt 的图片语法", () => {
        const input = [
            '![标题](/assets/images/session/a/title.png "预览")',
            "![尖括号](</assets/images/session/a/angle.webp>)",
            "![a\\]b](/assets/images/session/a/escaped.jpg)",
        ].join("\n");

        expect(stripMarkdownImages(input)).toBe("\n\n");
    });

    it("不影响非 /assets 开头的 Markdown 链接", () => {
        const input = "参考 [文档](https://example.com/doc) 和 ![](/assets/x.png)";
        const result = stripMarkdownImages(input);
        expect(result).toBe("参考 [文档](https://example.com/doc) 和 ");
    });

    it("空字符串安全", () => {
        expect(stripMarkdownImages("")).toBe("");
    });

    it("无图片时原样返回", () => {
        const input = "纯文本回复，没有图片。";
        expect(stripMarkdownImages(input)).toBe(input);
    });
});

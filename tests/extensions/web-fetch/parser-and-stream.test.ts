import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebFetchTool, htmlToText } from "../../../src/extensions/web-fetch/index.js";
import type { FetchPage } from "../../../src/extensions/web-fetch/transport.js";

// Preserve the original parser/bounded-stream contract tests with an explicitly injected response source.
const fixturePage: FetchPage = async (url, _config, signal) => ({ response: await fetch(url.href, { signal }), finalUrl: url.href });
const webFetchTool = createWebFetchTool({ fetchPage: fixturePage });

function textOf(result: { output?: Array<{ type: string; text?: string }> }): string {
    return (result.output ?? []).map((b) => b.text ?? "").join("\n");
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe("web_fetch 工具：超时、主动中止与有界流式读取", () => {
    it("body 流超时时中止读取并返回超时提示", async () => {
        let streamCancelled = false;
        const stallingBody = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode("<html><body>partial "));
            },
            pull() {
                // 永远挂起，等待 timeout signal 触发中止
                return new Promise(() => {});
            },
            cancel() {
                streamCancelled = true;
            },
        });

        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(stallingBody, {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
            })
        );

        const tool = createWebFetchTool({ timeoutMs: 80, fetchPage: fixturePage });
        const result = await tool.execute(
            { url: "https://example.com/slow-body" },
            {} as never,
            { abortSignal: new AbortController().signal } as never
        );

        expect(textOf(result)).toContain("请求超时");
        expect((result.details as any)?.error).toBe("Request timeout");
        expect(streamCancelled).toBe(true);
    });

    it("context.abortSignal 主动中止时立即停止并区分超时提示（预中止与读流中途均生效）", async () => {
        // 1) 预中止：不发起 fetch
        const preAborted = new AbortController();
        preAborted.abort();
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        const preResult = await webFetchTool.execute(
            { url: "https://example.com/pre-abort" },
            {} as never,
            { abortSignal: preAborted.signal } as never
        );
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(textOf(preResult)).toContain("请求已取消");
        expect(textOf(preResult)).not.toContain("请求超时");
        expect((preResult.details as any)?.error).toBe("Request aborted");

        // 2) body 流读取中途主动中止
        let streamCancelled = false;
        const userController = new AbortController();
        const hangingStream = new ReadableStream<Uint8Array>({
            pull() {
                return new Promise(() => {});
            },
            cancel() {
                streamCancelled = true;
            },
        });

        fetchSpy.mockResolvedValueOnce(
            new Response(hangingStream, {
                status: 200,
                headers: { "content-type": "text/plain" },
            })
        );

        setTimeout(() => userController.abort(), 30);

        const midResult = await webFetchTool.execute(
            { url: "https://example.com/mid-abort" },
            {} as never,
            { abortSignal: userController.signal } as never
        );

        expect(textOf(midResult)).toContain("请求已取消");
        expect(textOf(midResult)).not.toContain("请求超时");
        expect((midResult.details as any)?.error).toBe("Request aborted");
        expect(streamCancelled).toBe(true);
    });

    it("超大响应流（5MB+）在 2MB 原始字节上限处立即 cancel，不全量缓冲", async () => {
        const chunkSize = 64 * 1024; // 64KB
        const totalChunks = 96; // 6MB
        const chunkData = new Uint8Array(chunkSize).fill(0x61); // 'a'
        let chunksEmitted = 0;
        let cancelCalled = false;

        const hugeStream = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (chunksEmitted >= totalChunks) {
                    controller.close();
                    return;
                }
                chunksEmitted++;
                controller.enqueue(chunkData);
            },
            cancel() {
                cancelCalled = true;
            },
        });

        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(hugeStream, {
                status: 200,
                headers: { "content-type": "text/plain; charset=utf-8" },
            })
        );

        const result = await webFetchTool.execute(
            { url: "https://example.com/huge", maxLength: 20000 },
            {} as never,
            { abortSignal: new AbortController().signal } as never
        );

        const details = result.details as any;
        expect(cancelCalled).toBe(true);
        // 2MB / 64KB = 32 chunks；ReadableStream 内部队列可能预拉 1~2 块，但绝不会拉满 96 块（6MB）
        expect(chunksEmitted).toBeLessThan(40);
        expect(details.originalLength).toBe(2 * 1024 * 1024);
        expect(details.truncated).toBe(true);
        expect(details.textLength).toBe(20000);
        expect(textOf(result)).toContain("内容已截断");
    });

    it("response.body 为 null 时回退到 response.text()", async () => {
        const mockResponse = {
            ok: true,
            status: 200,
            statusText: "OK",
            headers: new Headers({ "content-type": "text/html" }),
            body: null,
            text: async () => "<html><head><title>Fallback</title></head><body><p>Hello</p></body></html>",
        } as unknown as Response;

        vi.spyOn(globalThis, "fetch").mockResolvedValue(mockResponse);

        const result = await webFetchTool.execute(
            { url: "https://example.com/no-body" },
            {} as never,
            {} as never
        );

        expect(textOf(result)).toContain("# Fallback");
        expect(textOf(result)).toContain("Hello");
        expect((result.details as any)?.truncated).toBe(false);
    });

    it("极大 maxLength（1_000_000）时原始读取上限被 4MB 硬封顶", async () => {
        const chunkSize = 64 * 1024;
        const totalChunks = 128; // 8MB
        const chunkData = new Uint8Array(chunkSize).fill(0x62); // 'b'
        let chunksEmitted = 0;
        let cancelCalled = false;

        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (chunksEmitted >= totalChunks) {
                    controller.close();
                    return;
                }
                chunksEmitted++;
                controller.enqueue(chunkData);
            },
            cancel() {
                cancelCalled = true;
            },
        });

        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(stream, {
                status: 200,
                headers: { "content-type": "text/plain; charset=utf-8" },
            })
        );

        const result = await webFetchTool.execute(
            { url: "https://example.com/max-cap", maxLength: 1_000_000 },
            {} as never,
            { abortSignal: new AbortController().signal } as never
        );

        const details = result.details as any;
        expect(cancelCalled).toBe(true);
        // 4MB / 64KB = 64 chunks，绝不会拉满 128 块（8MB）
        expect(chunksEmitted).toBeLessThan(72);
        expect(details.originalLength).toBe(4 * 1024 * 1024);
        expect(details.truncated).toBe(true);
    });
});

describe("web_fetch htmlToText：实体解码、Markdown 转换与防 ReDoS", () => {
    it("正确转换常见 HTML 结构并跳过 script/style/nav/footer/注释", () => {
        const html = [
            "<!DOCTYPE html><html><head><title>T</title><style>.a{color:red}</style></head>",
            "<body>",
            "<nav><a href=\"/home\">Home</a></nav>",
            "<!-- secret comment -->",
            "<script>var x = '<b>should not appear</b>';</script>",
            "<h1>Main Title</h1>",
            "<p>Hello <strong>Bold</strong> and <em>Italic</em> with <a href=\"https://example.com\" title=\"t\">Link</a></p>",
            "<pre><code>const n = 1;</code></pre>",
            "<ul><li>One</li><li>Two</li></ul>",
            "<img src=\"x.png\" alt=\"Logo\" />",
            "<footer>Copyright</footer>",
            "</body></html>",
        ].join("");

        const out = htmlToText(html);
        expect(out).toContain("# Main Title");
        expect(out).toContain("**Bold**");
        expect(out).toContain("*Italic*");
        expect(out).toContain("[Link](https://example.com)");
        expect(out).toContain("```\nconst n = 1;\n```");
        expect(out).toContain("- One");
        expect(out).toContain("- Two");
        expect(out).toContain("[Logo]");
        expect(out).not.toContain("should not appear");
        expect(out).not.toContain("secret comment");
        expect(out).not.toContain("Home");
        expect(out).not.toContain("Copyright");
    });

    it("数字实体支持 > 0xFFFF（emoji）且越界/代理项码点安全兜底不抛错", () => {
        const html = "<p>&#128512; &#x1F680; &amp;lt; &#999999999; &#x110000; &#xD800; &#0;</p>";
        const out = htmlToText(html);
        expect(out).toContain("😀");
        expect(out).toContain("🚀");
        // 单趟解码不把 &amp;lt; 二次解码为 <
        expect(out).toContain("&lt;");
        // 越界 / 代理项 / 0 保留原文且不抛 RangeError
        expect(out).toContain("&#999999999;");
        expect(out).toContain("&#x110000;");
        expect(out).toContain("&#xD800;");
        expect(out).toContain("&#0;");
    });

    it("100KB+ 畸形未闭合标签恶意 HTML 在 200ms 内完成解析（防 ReDoS）", async () => {
        const payloads = [
            "<a ".repeat(40_000),                           // 120KB 未闭合 <a
            "<img ".repeat(25_000),                         // 125KB 未闭合 <img
            '<a href="https://e.com">x'.repeat(5_000),      // 130KB 大量未闭合 <a>
            "<script>".repeat(15_000),                      // 120KB 未闭合 <script>
            "<!--".repeat(30_000),                          // 120KB 未闭合注释
            "<".repeat(110_000),                            // 110KB 连续 <
            "<title>".repeat(20_000) + "<p>ok</p>",         // 140KB 未闭合 <title>
        ];

        for (const payload of payloads) {
            const start = performance.now();
            const text = htmlToText(payload);
            const elapsed = performance.now() - start;
            expect(typeof text).toBe("string");
            expect(elapsed).toBeLessThan(200);
        }

        // 覆盖 web_fetch 整链（含 extractTitle）对 140KB 恶意未闭合 title HTML
        const maliciousDoc = "<title>".repeat(20_000) + "<a ".repeat(35_000);
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(maliciousDoc, {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
            })
        );
        const start = performance.now();
        const res = await webFetchTool.execute(
            { url: "https://example.com/malicious" },
            {} as never,
            {} as never
        );
        expect(performance.now() - start).toBeLessThan(200);
        expect((res.details as any)?.title).toBe("");
    });

    it("UTF-16 变长小写字符 İstanbul 后 <script>/<h1>/<a>/<title> 无下标漂移，且 </scriptfoo> 不提前截断", async () => {
        const html = [
            "<!DOCTYPE html><html><head>",
            "<meta name=\"city\" content=\"İstanbul İstanbul İİİ\">",
            "<TITLE>İstanbul Guide</TITLE>",
            "</head><body>",
            "<p>Welcome to İstanbul</p>",
            "<SCRIPT>const fake = '</scriptfoo><b>LEAKED</b>';</SCRIPT>",
            "<h1>After İstanbul</h1>",
            "<p>Visit <a href=\"https://istanbul.example\">Bosphorus</a></p>",
            "</body></html>",
        ].join("");

        const text = htmlToText(html);
        expect(text).toContain("Welcome to İstanbul");
        expect(text).toContain("# After İstanbul");
        expect(text).toContain("[Bosphorus](https://istanbul.example)");
        expect(text).not.toContain("LEAKED");
        expect(text).not.toContain("scriptfoo");

        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(html, {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
            }),
        );
        const res = await webFetchTool.execute({ url: "https://example.com/istanbul" }, {} as never, {} as never);
        expect((res.details as any)?.title).toBe("İstanbul Guide");
        expect(textOf(res)).toContain("# İstanbul Guide");
    });

    it("extractTitle 保留 A < B 比较符并跳过自闭合 <title/> 找到后续真实 <title>", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");

        fetchSpy.mockResolvedValueOnce(
            new Response("<html><head><title>A < B</title></head><body><p>math</p></body></html>", {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
            }),
        );
        const resMath = await webFetchTool.execute({ url: "https://example.com/math" }, {} as never, {} as never);
        expect((resMath.details as any)?.title).toBe("A < B");
        expect(textOf(resMath)).toContain("# A < B");

        fetchSpy.mockResolvedValueOnce(
            new Response(
                "<html><body><svg><title/></svg><title>Real</title><p>body</p></body></html>",
                {
                    status: 200,
                    headers: { "content-type": "text/html; charset=utf-8" },
                },
            ),
        );
        const resSvg = await webFetchTool.execute({ url: "https://example.com/svg" }, {} as never, {} as never);
        expect((resSvg.details as any)?.title).toBe("Real");
        expect(textOf(resSvg)).toContain("# Real");
    });

    it("非属性撇号（a<b, it's true / a<b it's true）与超长未闭合标签按普通文本回退，不吞后续正文", () => {
        const text1 = htmlToText("<p>a<b, it's true</p><p>after comma</p>");
        expect(text1).toContain("a<b, it's true");
        expect(text1).toContain("after comma");

        const text2 = htmlToText("<p>a<b it's true</p><p>after space</p>");
        expect(text2).toContain("a<b it's true");
        expect(text2).toContain("after space");

        // 单标签超 16KB 未闭合时不吞后续正文
        const hugeAttr = `<div data-x="${"z".repeat(20_000)}"><p>still visible</p>`;
        const text3 = htmlToText(hugeAttr);
        expect(text3).toContain("still visible");

        // 合法属性值内包含 `>` 与撇号仍正常解析
        const text4 = htmlToText(`<a href="https://e.com" title="a > b & it's ok">Click</a>`);
        expect(text4).toBe("[Click](https://e.com)");
    });

    it("非 void 标签自闭合不输出孤立 Markdown 标记，<img alt=logo/> 不带出结尾斜杠", () => {
        const html = [
            "<p>start",
            "<i/><em/><b/><strong/><code/><h1/><h2/><li/><blockquote/><td/><th/><a href=\"https://e.com\"/>",
            "<img alt=logo/>",
            "end</p>",
            "<br/><hr/>",
        ].join("");
        const out = htmlToText(html);
        expect(out).toContain("start[logo]end");
        expect(out).not.toContain("[logo/]");
        expect(out).not.toContain("*");
        expect(out).not.toContain("`");
        expect(out).not.toContain("#");
        expect(out).not.toContain("- ");
        expect(out).not.toContain("> ");
        expect(out).not.toContain("| ");
        // void 标签 <hr/> 仍正常输出分隔线
        expect(out).toContain("---");
    });
});

describe("bounded rendered output", () => {
    it("stops accumulating repeated relative hrefs resolved against a very long URL", async () => {
        const { htmlToTextBounded } = await import("../../../src/extensions/web-fetch/parser.js");
        const html = '<a href="#x">x</a>'.repeat(80_000);
        const base = "https://example.com/docs?q=" + "a".repeat(8000);
        const parsed = htmlToTextBounded(html, base, 1024);
        expect(parsed.truncated).toBe(true);
        expect(parsed.text.length).toBeLessThanOrEqual(1024);
        expect(parsed.text).toContain("[x](https://example.com/docs?q=");
        expect(htmlToTextBounded('<p>A</p>', base, 100)).toEqual({ text: "A", truncated: false });
    });

    it("returns deeply nested large JSON readably without pretty-print amplification", async () => {
        const raw = "[".repeat(3000) + "0" + "]".repeat(3000);
        const tool = createWebFetchTool({ fetchPage: async url => ({
            response: new Response(raw, { headers: { "Content-Type": "application/json" } }), finalUrl: url.href,
        }) });
        const result = await tool.execute({url:"https://example.com/json",maxLength:7000},{} as never,{} as never);
        expect(result.details).toMatchObject({textLength:raw.length,truncated:false});
        expect(textOf(result)).toContain(raw);
    });
});

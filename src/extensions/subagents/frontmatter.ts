/**
 * 上游 pi-coding-agent 0.87.x dist/utils/frontmatter.js（移植参考，包已移除）。
 *
 * 单路径逐字移植（JS→TS 标注）：yaml 驱动的 frontmatter 解析
 * （`parseFrontmatter`）。yaml 自 pi-ai 传递依赖提升为
 * 直接依赖（package.json dependencies）。
 */
import { parse } from "yaml";
/**
 * 上游 pi-coding-agent 0.87.x dist/utils/text.js（移植参考，包已移除）。
 *
 * 单路径逐字移植（JS→TS 标注）：stripBom/splitBom（UTF-8 BOM 剥离）。
 */

/** Split a leading UTF-8 byte order mark from decoded text. */
function splitBom(content: string): { bom: string; text: string } {
    return content.startsWith("\uFEFF") ? { bom: "\uFEFF", text: content.slice(1) } : { bom: "", text: content };
}

/** Remove a leading UTF-8 byte order mark from decoded text. */
function stripBom(content: string): string {
    return splitBom(content).text;
}


const normalizeNewlines = (value: string) => value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

const extractFrontmatter = (content: string) => {
    const normalized = normalizeNewlines(stripBom(content));
    if (!normalized.startsWith("---")) {
        return { yamlString: null, body: normalized };
    }
    const endIndex = normalized.indexOf("\n---", 3);
    if (endIndex === -1) {
        return { yamlString: null, body: normalized };
    }
    return {
        yamlString: normalized.slice(4, endIndex),
        body: normalized.slice(endIndex + 4).trim(),
    };
};

export const parseFrontmatter = <T = Record<string, unknown>>(content: string): { frontmatter: T; body: string } => {
    const { yamlString, body } = extractFrontmatter(content);
    if (!yamlString) {
        return { frontmatter: {} as T, body };
    }
    const parsed = parse(yamlString);
    return { frontmatter: (parsed ?? {}) as T, body };
};

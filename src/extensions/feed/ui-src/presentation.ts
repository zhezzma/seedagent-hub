import {
    AcademicCapIcon, ArchiveBoxIcon, BeakerIcon, BoltIcon, BookOpenIcon, BugAntIcon, ChartBarIcon, CircleStackIcon,
    CodeBracketIcon, CommandLineIcon, CpuChipIcon, CubeIcon, DocumentTextIcon, FilmIcon, GlobeAltIcon,
    LightBulbIcon, MapIcon, NewspaperIcon, PaintBrushIcon, PuzzlePieceIcon, RocketLaunchIcon, SignalIcon,
    SparklesIcon, SwatchIcon,
} from "@heroicons/vue/24/outline";
import { safeHttps, type FeedPost } from "./api";

const glyphs = [DocumentTextIcon, CodeBracketIcon, CubeIcon, SwatchIcon, NewspaperIcon, AcademicCapIcon,
    ArchiveBoxIcon, BeakerIcon, BoltIcon, BookOpenIcon, BugAntIcon, ChartBarIcon, CircleStackIcon, CommandLineIcon,
    CpuChipIcon, FilmIcon, GlobeAltIcon, LightBulbIcon, MapIcon, PaintBrushIcon, PuzzlePieceIcon, RocketLaunchIcon,
    SignalIcon, SparklesIcon];
const palette = ["#305067", "#5b406c", "#34564b", "#754c36", "#3c4a78", "#6c4054", "#525831", "#434b60"];
// The reference uses roughly five lines of body text on a phone. Count Latin text at half width,
// prefer a sentence break, and leave the full summary untouched for details and discussion.
const previewBudget = 88;
export function summarize(text: string): { copy: string; shortened: boolean } {
    const copy = text.replace(/\s+/g, " ").trim();
    let width = 0, end = 0, sentence = 0, word = 0;
    for (const char of copy) {
        width += /[\x00-\xff]/.test(char) ? 0.55 : 1;
        if (width > previewBudget) {
            const cut = sentence || (word >= end - 20 ? word : end);
            return { copy: copy.slice(0, cut).trimEnd() + (sentence ? "" : "…"), shortened: true };
        }
        end += char.length;
        if (width >= previewBudget * 0.68 && /[。！？!?]/.test(char)) sentence = end;
        if (char === " ") word = end;
    }
    return { copy, shortened: false };
}

export function presentPosts(posts: readonly FeedPost[], expanded: ReadonlySet<string> = new Set()) {
    const used = new Set<number>();
    return posts.map(item => {
        const url = safeHttps(item.url), host = url ? new URL(url).hostname : "";
        const hash = Array.from(item.id).reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 0);
        const preferred = /(?:^|\.)(?:github\.com|gitlab\.com|codeberg\.org)$/.test(host) ? 1
            : /\b(?:unity|godot|unreal|blender)\b/i.test(item.title) ? 2
            : /\bkenney\b|素材/i.test(item.title) ? 3 : hash % glyphs.length;
        // Reserve distinct shapes in the first screenful/page, including posts about the same product.
        let slot = preferred;
        for (let offset = 1; used.has(slot); offset++) {
            slot = (preferred + offset) % glyphs.length + Math.floor(offset / glyphs.length) * glyphs.length;
        }
        used.add(slot);
        const icon = glyphs[slot % glyphs.length], color = palette[(slot + Math.floor(slot / glyphs.length)) % palette.length];
        const preview = summarize(item.summary);
        const shortened = preview.shortened;
        const copy = shortened && expanded.has(item.id) ? item.summary : preview.copy;
        return { item, url, icon, color, shortened, copy };
    });
}

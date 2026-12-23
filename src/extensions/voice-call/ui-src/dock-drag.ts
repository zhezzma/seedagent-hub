/**
 * dock-drag.ts — 悬浮竖胶囊拖拽与左右贴边纯计算模块。
 *
 * 规则（PC 与移动端统一）：
 * - 按住拖动超过 6px 进入拖拽态，自由跟随指针在可视安全区内移动；
 * - 松手后按胶囊中心点相对可停靠区域的中线自动吸贴左边缘或右边缘；
 * - 窗口缩放/横竖屏切换时按已停靠的边重新贴边并钳制纵向边界；
 * - 位置持久化到 localStorage（失败静默回落默认停靠）。
 */

export type DockSide = "left" | "right";

export interface DockRect {
    viewportWidth: number;
    viewportHeight: number;
    boxWidth: number;
    boxHeight: number;
    edgeMargin?: number;
    leftInset?: number;
    rightInset?: number;
    topInset?: number;
    bottomInset?: number;
}

export interface DockPosition {
    side: DockSide;
    /** 胶囊左上角 x（像素，fixed 坐标系）。 */
    x: number;
    /** 胶囊左上角 y（像素，fixed 坐标系）。 */
    y: number;
}

export const DRAG_THRESHOLD_PX = 6;
const DEFAULT_EDGE_MARGIN = 10;
const DEFAULT_TOP_INSET = 72;
const DEFAULT_BOTTOM_INSET = 96;
const STORAGE_KEY = "seedagent:voice-call:dock-pos";

export function clampY(y: number, rect: DockRect): number {
    const topInset = rect.topInset ?? DEFAULT_TOP_INSET;
    const bottomInset = rect.bottomInset ?? DEFAULT_BOTTOM_INSET;
    // 软键盘弹出或矮横屏导致视口小于 topInset + boxHeight 时自动收缩顶部留白，避免胶囊底部被裁出屏幕
    const effectiveTop = Math.max(0, Math.min(topInset, rect.viewportHeight - rect.boxHeight));
    const maxY = Math.max(effectiveTop, rect.viewportHeight - rect.boxHeight - bottomInset);
    return Math.min(maxY, Math.max(effectiveTop, Math.round(y)));
}

export function clampX(x: number, rect: DockRect): number {
    const margin = rect.edgeMargin ?? DEFAULT_EDGE_MARGIN;
    const leftInset = Math.max(margin, rect.leftInset ?? margin);
    const rightInset = Math.max(margin, rect.rightInset ?? margin);
    const maxX = Math.max(leftInset, rect.viewportWidth - rect.boxWidth - rightInset);
    return Math.min(maxX, Math.max(leftInset, Math.round(x)));
}

/** 计算指定停靠边（left/right）对应的贴边 x 坐标（尊重横屏刘海/灵动岛安全区）。 */
export function snapXForSide(side: DockSide, rect: DockRect): number {
    const margin = rect.edgeMargin ?? DEFAULT_EDGE_MARGIN;
    const leftInset = Math.max(margin, rect.leftInset ?? margin);
    const rightInset = Math.max(margin, rect.rightInset ?? margin);
    if (side === "left") return Math.round(leftInset);
    return Math.max(Math.round(leftInset), Math.round(rect.viewportWidth - rect.boxWidth - rightInset));
}

/** 松手吸附：按距离实际左右停靠点的远近，而不是全窗口中线判定。 */
export function snapToNearestEdge(currentX: number, currentY: number, rect: DockRect): DockPosition {
    const midpoint = (snapXForSide("left", rect) + snapXForSide("right", rect)) / 2;
    const side: DockSide = currentX < midpoint ? "left" : "right";
    return {
        side,
        x: snapXForSide(side, rect),
        y: clampY(currentY, rect),
    };
}

/** 根据已保存的停靠边 + 纵向比例计算初始/resize 后的安全坐标。 */
export function resolveDockedPosition(
    saved: { side: DockSide; yRatio: number } | null,
    rect: DockRect,
): DockPosition {
    const side: DockSide = saved?.side === "left" ? "left" : "right";
    const defaultY = Math.round(rect.viewportHeight * 0.24);
    const rawY = saved ? saved.yRatio * rect.viewportHeight : defaultY;
    return {
        side,
        x: snapXForSide(side, rect),
        y: clampY(rawY, rect),
    };
}

export function loadSavedDockPosition(): { side: DockSide; yRatio: number } | null {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as { side?: unknown; yRatio?: unknown };
        if (parsed.side !== "left" && parsed.side !== "right") return null;
        if (typeof parsed.yRatio !== "number" || !Number.isFinite(parsed.yRatio)) return null;
        return { side: parsed.side, yRatio: Math.min(1, Math.max(0, parsed.yRatio)) };
    } catch {
        return null;
    }
}

export function saveDockPosition(side: DockSide, y: number, viewportHeight: number): void {
    if (viewportHeight <= 0) return;
    try {
        const yRatio = Math.min(1, Math.max(0, y / viewportHeight));
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ side, yRatio }));
    } catch {
        // 隐私模式或配额受限时静默忽略
    }
}

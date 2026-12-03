/**
 * 图片遮挡数据（M4·FR4 + v4.1 图片遮挡 2.0）。
 * 数据存块自定义属性 custom-lv-occlusion；坐标为相对图片包围盒的归一化值（0-1）。
 * 100% 向后兼容存量 v1 `{x,y,w,h}` 矩形数组，并升级 v2 模式（hide-all-guess-one / hide-one-guess-one）、
 * 组别编号 `group` 与可选框上标签 `label`。
 */

export type OcclusionMode = "hide-all-guess-one" | "hide-one-guess-one";

export const DEFAULT_OCCLUSION_MODE: OcclusionMode = "hide-all-guess-one";

export interface OcclusionRect {
    /** 0-1 归一化 */
    x: number;
    y: number;
    w: number;
    h: number;
    /** 组别编号（正整数 >= 1）：同组在「全遮猜一」模式下同时作为当前考核目标脉冲高亮 */
    group?: number;
    /** 可选框上提示/标签（亦可用于打字自检回忆核对） */
    label?: string;
}

export interface OcclusionData {
    v: 1 | 2;
    mode?: OcclusionMode;
    activeGroup?: number;
    rects: OcclusionRect[];
}

export const ATTR_LV_OCCLUSION = "custom-lv-occlusion";
export const LEGACY_ATTR_LV_OCCLUSION = "lv-occlusion";

export function isValidOcclusionMode(value: unknown): value is OcclusionMode {
    return value === "hide-all-guess-one" || value === "hide-one-guess-one";
}

function normalizeOcclusionRect(raw: OcclusionRect): OcclusionRect {
    const out: OcclusionRect = {
        x: raw.x,
        y: raw.y,
        w: raw.w,
        h: raw.h,
    };
    if (typeof raw.group === "number" && Number.isInteger(raw.group) && raw.group >= 1) {
        out.group = raw.group;
    }
    if (typeof raw.label === "string") {
        const trimmed = raw.label.trim();
        if (trimmed) out.label = trimmed;
    }
    return out;
}

export function parseOcclusion(attrs: Record<string, string>): OcclusionData | null {
    const raw = attrs[ATTR_LV_OCCLUSION] || attrs[LEGACY_ATTR_LV_OCCLUSION];
    if (!raw) {
        return null;
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.rects) || !parsed.rects.every(isValidOcclusionRect)) {
            return null;
        }
        if (parsed.v === 1) {
            const out: OcclusionData = {
                v: 1,
                rects: parsed.rects.map(normalizeOcclusionRect),
            };
            if (isValidOcclusionMode(parsed.mode)) out.mode = parsed.mode;
            if (typeof parsed.activeGroup === "number" && Number.isInteger(parsed.activeGroup) && parsed.activeGroup >= 1) {
                out.activeGroup = parsed.activeGroup;
            }
            return out;
        }
        if (parsed.v === 2 && isValidOcclusionMode(parsed.mode)) {
            const out: OcclusionData = {
                v: 2,
                mode: parsed.mode,
                rects: parsed.rects.map(normalizeOcclusionRect),
            };
            if (typeof parsed.activeGroup === "number" && Number.isInteger(parsed.activeGroup) && parsed.activeGroup >= 1) {
                out.activeGroup = parsed.activeGroup;
            }
            return out;
        }
    } catch {
        // 宽容解析
    }
    return null;
}

export function isValidOcclusionRect(value: unknown): value is OcclusionRect {
    if (!value || typeof value !== "object") return false;
    const rect = value as Partial<OcclusionRect>;
    const { x, y, w, h, group, label } = rect;
    const baseValid = typeof x === "number" && typeof y === "number" && typeof w === "number" && typeof h === "number"
        && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)
        && x >= 0 && y >= 0 && w > 0 && h > 0
        && x + w <= 1.000001 && y + h <= 1.000001;
    if (!baseValid) return false;
    if (group !== undefined && (typeof group !== "number" || !Number.isInteger(group) || group < 1)) return false;
    if (label !== undefined && typeof label !== "string") return false;
    return true;
}

export function serializeOcclusion(data: OcclusionData): Record<string, string> {
    const json = JSON.stringify(data);
    // 只写标准键 custom-lv-occlusion（内核 attributes 表可索引）。
    // 历史裸键 lv-occlusion 只在 parseOcclusion 的读取侧做兼容回填，绝不在保存侧回写——
    // 否则遮挡 JSON 会在块 IAL 里双份落盘（数据零污染红线 + IAL 体积翻倍）。
    return {
        [ATTR_LV_OCCLUSION]: json,
    };
}

export function emptyOcclusion(): OcclusionData {
    return { v: 1, rects: [] };
}

export function createOcclusionV2(
    rects: OcclusionRect[],
    mode: OcclusionMode = DEFAULT_OCCLUSION_MODE,
    activeGroup?: number,
): OcclusionData {
    const normalizedRects = rects.map(normalizeOcclusionRect);
    const out: OcclusionData = {
        v: 2,
        mode,
        rects: normalizedRects,
    };
    if (typeof activeGroup === "number" && Number.isInteger(activeGroup) && activeGroup >= 1) {
        out.activeGroup = activeGroup;
    }
    return out;
}

export function isOcclusionV2(data: OcclusionData | null | undefined): boolean {
    if (!data) return false;
    return data.v === 2
        || isValidOcclusionMode(data.mode)
        || data.rects.some((r) => r.group !== undefined || Boolean(r.label));
}

export function resolveOcclusionMode(data: OcclusionData | null | undefined): OcclusionMode {
    if (data?.mode === "hide-one-guess-one") return "hide-one-guess-one";
    return DEFAULT_OCCLUSION_MODE;
}

export function getOcclusionRectGroup(rect: OcclusionRect | undefined, index: number): number {
    if (rect && typeof rect.group === "number" && Number.isInteger(rect.group) && rect.group >= 1) {
        return rect.group;
    }
    return index + 1;
}

export function getOcclusionTargetGroups(data: OcclusionData | null | undefined): number[] {
    if (!data?.rects?.length) return [];
    const groups = new Set<number>();
    data.rects.forEach((r, idx) => {
        groups.add(getOcclusionRectGroup(r, idx));
    });
    return [...groups].sort((a, b) => a - b);
}

export function resolveActiveOcclusionGroup(
    data: OcclusionData | null | undefined,
    overrideGroup?: number,
): number | null {
    const groups = getOcclusionTargetGroups(data);
    if (groups.length === 0) return null;
    if (typeof overrideGroup === "number" && groups.includes(overrideGroup)) {
        return overrideGroup;
    }
    if (data && typeof data.activeGroup === "number" && groups.includes(data.activeGroup)) {
        return data.activeGroup;
    }
    return groups[0];
}

export type OcclusionRectRole = "target" | "other" | "other-open";

export function getOcclusionRectRole(
    data: OcclusionData | null | undefined,
    index: number,
    overrideGroup?: number,
): OcclusionRectRole {
    if (!data || !data.rects[index]) return "other";
    if (!isOcclusionV2(data)) return "target";
    const activeGroup = resolveActiveOcclusionGroup(data, overrideGroup);
    const rectGroup = getOcclusionRectGroup(data.rects[index], index);
    if (rectGroup === activeGroup) return "target";
    return resolveOcclusionMode(data) === "hide-one-guess-one" ? "other-open" : "other";
}

export function checkOcclusionTypedGuess(
    data: OcclusionData | null | undefined,
    overrideGroup: number | undefined,
    rawInput: string,
): { hasExpectedLabel: boolean; matched: boolean; expectedLabels: string[] } {
    if (!data?.rects?.length) {
        return { hasExpectedLabel: false, matched: false, expectedLabels: [] };
    }
    const activeGroup = resolveActiveOcclusionGroup(data, overrideGroup);
    const expectedLabels = data.rects
        .filter((r, i) => getOcclusionRectGroup(r, i) === activeGroup && Boolean(r.label?.trim()))
        .map((r) => r.label!.trim());
    if (expectedLabels.length === 0) {
        return { hasExpectedLabel: false, matched: false, expectedLabels: [] };
    }
    const normInput = String(rawInput ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    const matched = normInput.length > 0 && expectedLabels.some(
        (lbl) => lbl.toLowerCase().replace(/\s+/g, " ") === normInput,
    );
    return { hasExpectedLabel: true, matched, expectedLabels };
}

export interface OcclusionBox {
    l: number;
    t: number;
    w: number;
    h: number;
}

/**
 * 找到卡面里被遮挡的图片/画布。只在卡面内容区里找，且图片优先：
 * 卡面外层还有来源面包屑、按钮等界面图标（同样是 svg），排在图片前面会被误当成遮挡目标。
 */
export function findOcclusionTarget(container: HTMLElement | null): HTMLElement | SVGElement | null {
    if (!container) return null;
    const scope = container.querySelector<HTMLElement>(".lv-card-content") ?? container;
    return scope.querySelector<HTMLElement>("img")
        ?? scope.querySelector<HTMLElement>("canvas")
        ?? scope.querySelector<SVGElement>("svg:not(.lv-occl-overlay)");
}

/**
 * 计算容器内部图片/画布相对容器滚动可视区的几何包围盒
 */
export function calculateOcclusionBox(
    container: HTMLElement | null,
    hasOcclusion: boolean
): OcclusionBox | null {
    if (!container || !hasOcclusion) return null;
    const img = findOcclusionTarget(container);
    if (!img) return null;

    const cardRect = container.getBoundingClientRect();
    const imageRect = img.getBoundingClientRect();
    return {
        l: imageRect.left - cardRect.left + container.scrollLeft,
        t: imageRect.top - cardRect.top + container.scrollTop,
        w: imageRect.width,
        h: imageRect.height,
    };
}

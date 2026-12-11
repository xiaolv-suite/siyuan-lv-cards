/**
 * 图片遮挡数据（M4·FR4 + v4.1 图片遮挡 2.0）。
 * 数据存块自定义属性 custom-lv-occlusion；坐标为相对图片包围盒的归一化值（0-1）。
 * 100% 向后兼容存量 v1 `{x,y,w,h}` 矩形数组，并升级 v2 模式（hide-all-guess-one / hide-one-guess-one）、
 * 组别编号 `group` 与可选框上标签 `label`。
 */

export type OcclusionMode = "hide-all-guess-one" | "hide-one-guess-one";

export const DEFAULT_OCCLUSION_MODE: OcclusionMode = "hide-all-guess-one";

/** 遮挡形状：插件自建历史数据只有矩形；3.9 原生还支持椭圆与多边形。 */
export type OcclusionShapeKind = "rectangle" | "ellipse" | "polygon";

export interface OcclusionPoint {
    /** 0-1 归一化（相对整图） */
    x: number;
    y: number;
}

export interface OcclusionRect {
    /** 0-1 归一化（多边形的外接包围盒） */
    x: number;
    y: number;
    w: number;
    h: number;
    /** 组别编号（正整数 >= 1）：同组在「全遮猜一」模式下同时作为当前考核目标脉冲高亮 */
    group?: number;
    /** 可选框上提示/标签（亦可用于打字自检回忆核对） */
    label?: string;
    /** 3.9 原生形状；缺省 = rectangle（完全向后兼容旧数据）。 */
    shape?: OcclusionShapeKind;
    /** 多边形顶点（shape === "polygon" 时必需；相对整图归一化）。 */
    points?: OcclusionPoint[];
}

/** 3.9 原生遮挡可见区域（裁剪/局部放大）：相对整图归一化。 */
export interface OcclusionRegion {
    x: number;
    y: number;
    w: number;
    h: number;
}

export interface OcclusionData {
    v: 1 | 2;
    mode?: OcclusionMode;
    activeGroup?: number;
    rects: OcclusionRect[];
    /** 有值时遮罩/坐标都相对该可视子区（overlay 会据此收缩定位盒）。 */
    visibleRegion?: OcclusionRegion;
    /** 3.9 原生解析块（答案面追加展示）。 */
    explanationBlockID?: string;
    /** 3.9 原生逐组揭示顺序（groupID 列表）。 */
    stepOrder?: string[];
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
    if (raw.shape === "ellipse" || raw.shape === "polygon") {
        out.shape = raw.shape;
    }
    if (Array.isArray(raw.points)) {
        const points = raw.points
            .filter(point => point && Number.isFinite(Number(point.x)) && Number.isFinite(Number(point.y)))
            .map(point => ({ x: Number(point.x), y: Number(point.y) }));
        if (points.length >= 3) out.points = points;
    }
    if (out.shape === "polygon" && !out.points) delete out.shape;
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
    const { x, y, w, h, group, label, shape, points } = rect;
    const baseValid = typeof x === "number" && typeof y === "number" && typeof w === "number" && typeof h === "number"
        && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)
        && x >= 0 && y >= 0 && w > 0 && h > 0
        && x + w <= 1.000001 && y + h <= 1.000001;
    if (!baseValid) return false;
    if (group !== undefined && (typeof group !== "number" || !Number.isInteger(group) || group < 1)) return false;
    if (label !== undefined && typeof label !== "string") return false;
    if (shape !== undefined && shape !== "rectangle" && shape !== "ellipse" && shape !== "polygon") return false;
    if (points !== undefined) {
        if (!Array.isArray(points)) return false;
        if (shape === "polygon" && points.length < 3) return false;
        for (const point of points) {
            if (!point || typeof point !== "object") return false;
            const px = Number((point as OcclusionPoint).x);
            const py = Number((point as OcclusionPoint).y);
            if (!Number.isFinite(px) || !Number.isFinite(py)) return false;
            if (px < -0.000001 || py < -0.000001 || px > 1.000001 || py > 1.000001) return false;
        }
    }
    if (shape === "polygon" && (!Array.isArray(points) || points.length < 3)) return false;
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

/** 3.9 `FlashcardV2ImageOcclusionConfig`（getRenderModel.source.generationConfig）结构子集。 */
export interface V2ImageOcclusionShapeInput {
    id?: string;
    /** rectangle / ellipse / polygon（3.9 原生三种形状）。 */
    type?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    /** 椭圆圆心/半径写法（部分宿主形态）。 */
    cx?: number;
    cy?: number;
    rx?: number;
    ry?: number;
    /** 多边形顶点：支持 `{x,y}`、`[x,y]` 或扁平 `[x1,y1,x2,y2]`。 */
    points?: Array<{ x?: number; y?: number } | number[]>;
    vertices?: Array<{ x?: number; y?: number } | number[]>;
    label?: string;
    answer?: string;
}

export interface V2ImageOcclusionGroupInput {
    id?: string;
    shapeIDs?: string[];
    occlusionIDs?: string[];
    displayOrder?: number;
}

/** 单张图的裁剪/可见区域（相对整图归一化；也接受 width/height 命名）。 */
export interface V2ImageOcclusionRegionInput {
    x?: number;
    y?: number;
    w?: number;
    width?: number;
    h?: number;
    height?: number;
}

export interface V2ImageOcclusionConfigInput {
    assetID?: string;
    shapes?: V2ImageOcclusionShapeInput[];
    groups?: V2ImageOcclusionGroupInput[];
    frontMode?: string;
    /** 3.9 原生裁剪/局部显示区域。 */
    visibleRegion?: V2ImageOcclusionRegionInput;
    /** 3.9 原生逐组揭示顺序（groupID 或 shapeID 列表）。 */
    stepOrder?: string[];
    /** 3.9 原生解析块（答案面追加展示，避免被当成遮挡目标）。 */
    explanationBlockID?: string;
    /** 多图遮挡：每张图一份 imageConfig。 */
    images?: V2ImageOcclusionConfigInput[];
    imageConfigs?: V2ImageOcclusionConfigInput[];
    /** 单图配置也可能嵌在 imageConfig 字段里。 */
    imageConfig?: V2ImageOcclusionConfigInput;
}

export interface V2OcclusionImageFace {
    assetID?: string;
    /** 可直接喂给 ReviewOcclusionOverlay 的插件遮挡数据（v2 语义，组号 1..n）。 */
    data: OcclusionData;
    /** 本卡对应的考核组号（variantData.groupID → groups 顺序号）。 */
    activeGroup?: number;
    /** 裁剪/可见区域：overlay 的定位盒会被收缩到该子区。 */
    visibleRegion?: OcclusionRegion;
    stepOrder?: string[];
    explanationBlockID?: string;
}

export interface V2ImageOcclusionFaceData extends V2OcclusionImageFace {
    /** 原生卡片的组 ID（排查/日志用）。 */
    groupID?: string;
    /** 同一卡源的多图遮挡（按当前卡的 assetID 定位要复习的那张图）。 */
    images?: V2OcclusionImageFace[];
}

/**
 * 当前复习的遮挡图 assetID（模块内桥接）。
 *
 * `review.svelte` 的 `calculateOcclusionBox(cardEl, hasOcclusion)` 不携带遮挡数据，
 * 多图块会永远贴在第一张图上；本模块在映射原生 imageConfig 时记住当前卡的 assetID，
 * 供 box 计算与 `findOcclusionTarget` 定位。显式传入 assetID 时以参数为准（便于单测与后续接线）。
 */
let currentOcclusionTargetAssetID = "";

export function rememberOcclusionTargetAssetID(assetID: unknown): void {
    currentOcclusionTargetAssetID = String(assetID ?? "").trim();
}

export function peekOcclusionTargetAssetID(): string {
    return currentOcclusionTargetAssetID;
}

export function resetOcclusionTargetAssetID(): void {
    currentOcclusionTargetAssetID = "";
}

function readV2OcclusionMode(variantData: Record<string, unknown>, config: V2ImageOcclusionConfigInput): OcclusionMode {
    const raw = String(variantData.frontMode ?? config.frontMode ?? "").trim().toLowerCase();
    return raw.includes("current") ? "hide-one-guess-one" : "hide-all-guess-one";
}

const coordEpsilon = 0.000001;
const clampCoord = (value: number, min = 0, max = 1): number => Math.min(max, Math.max(min, value));

function normalizeShapeKind(raw: unknown): OcclusionShapeKind | null {
    const value = String(raw ?? "").trim().toLowerCase();
    if (!value) return "rectangle";
    if (value === "rectangle" || value === "rect" || value === "box" || value === "square") return "rectangle";
    if (value === "ellipse" || value === "oval" || value === "circle") return "ellipse";
    if (value === "polygon" || value === "poly" || value === "freeform" || value === "lasso") return "polygon";
    return null;
}

function readShapePoints(shape: V2ImageOcclusionShapeInput): OcclusionPoint[] {
    const raw = Array.isArray(shape.points) ? shape.points : (Array.isArray(shape.vertices) ? shape.vertices : []);
    const out: OcclusionPoint[] = [];
    if (raw.length > 0 && raw.every(item => typeof item === "number")) {
        const flat = raw as unknown as number[];
        for (let i = 0; i + 1 < flat.length; i += 2) {
            const x = Number(flat[i]);
            const y = Number(flat[i + 1]);
            if (Number.isFinite(x) && Number.isFinite(y)) out.push({ x, y });
        }
        return out;
    }
    for (const item of raw as Array<{ x?: number; y?: number } | number[]>) {
        if (Array.isArray(item)) {
            const x = Number(item[0]);
            const y = Number(item[1]);
            if (Number.isFinite(x) && Number.isFinite(y)) out.push({ x, y });
            continue;
        }
        const x = Number(item?.x);
        const y = Number(item?.y);
        if (Number.isFinite(x) && Number.isFinite(y)) out.push({ x, y });
    }
    return out;
}

function normalizeRegion(raw: V2ImageOcclusionRegionInput | null | undefined): OcclusionRegion | null {
    if (!raw || typeof raw !== "object") return null;
    const x = Number(raw.x);
    const y = Number(raw.y);
    const w = Number(raw.w ?? raw.width);
    const h = Number(raw.h ?? raw.height);
    if (![x, y, w, h].every(value => Number.isFinite(value))) return null;
    const left = clampCoord(x);
    const top = clampCoord(y);
    const width = clampCoord(w, coordEpsilon, Math.max(coordEpsilon, 1 - left));
    const height = clampCoord(h, coordEpsilon, Math.max(coordEpsilon, 1 - top));
    if (width <= 0 || height <= 0) return null;
    return { x: left, y: top, w: width, h: height };
}

/** 把整图归一化坐标映射到裁剪区内部坐标（visibleRegion 语义）。 */
function projectRectIntoRegion(rect: OcclusionRect, region: OcclusionRegion): OcclusionRect | null {
    const right = Math.min(rect.x + rect.w, region.x + region.w);
    const bottom = Math.min(rect.y + rect.h, region.y + region.h);
    const left = Math.max(rect.x, region.x);
    const top = Math.max(rect.y, region.y);
    if (right <= left || bottom <= top) return null;
    const projected: OcclusionRect = {
        ...rect,
        x: clampCoord((left - region.x) / region.w),
        y: clampCoord((top - region.y) / region.h),
        w: clampCoord((right - left) / region.w),
        h: clampCoord((bottom - top) / region.h),
    };
    if (rect.points) {
        projected.points = rect.points.map((point) => ({
            x: clampCoord((point.x - region.x) / region.w),
            y: clampCoord((point.y - region.y) / region.h),
        }));
    }
    return projected;
}

function buildImageOcclusionFace(
    entry: V2ImageOcclusionConfigInput,
    variant: Record<string, unknown>,
): V2OcclusionImageFace | null {
    const rawShapes = Array.isArray(entry.shapes) ? entry.shapes : [];
    if (rawShapes.length === 0) return null;
    const stepOrder = Array.isArray(entry.stepOrder)
        ? entry.stepOrder.map(value => String(value).trim()).filter(Boolean)
        : [];
    const visibleRegion = normalizeRegion(entry.visibleRegion) ?? undefined;

    const groups = (Array.isArray(entry.groups) ? entry.groups : [])
        .filter((g): g is V2ImageOcclusionGroupInput =>
            Boolean(g) && typeof g === "object" && Array.isArray(g.shapeIDs) && g.shapeIDs.length > 0)
        .map((g, index) => ({
            id: typeof g.id === "string" ? g.id : "",
            shapeIDs: (g.shapeIDs ?? []).map((sid) => String(sid)),
            order: typeof g.displayOrder === "number" && Number.isFinite(g.displayOrder) ? g.displayOrder : index,
        }));
    // stepOrder 优先于 displayOrder：原生逐组揭示顺序就是组号顺序（G1 = 第一步）。
    const orderOf = (group: { id: string; shapeIDs: string[]; order: number }): number => {
        if (stepOrder.length === 0) return group.order;
        const groupIndex = group.id ? stepOrder.indexOf(group.id) : -1;
        if (groupIndex >= 0) return groupIndex;
        for (const shapeID of group.shapeIDs) {
            const shapeIndex = stepOrder.indexOf(shapeID);
            if (shapeIndex >= 0) return shapeIndex;
        }
        return group.order + stepOrder.length;
    };
    groups.sort((a, b) => orderOf(a) - orderOf(b));

    const groupNumberByShapeID = new Map<string, number>();
    groups.forEach((group, index) => {
        for (const shapeID of group.shapeIDs) {
            if (!groupNumberByShapeID.has(shapeID)) groupNumberByShapeID.set(shapeID, index + 1);
        }
    });

    const rects: OcclusionRect[] = [];
    let ungroupedCount = 0;
    for (const shape of rawShapes) {
        if (!shape || typeof shape !== "object") continue;
        const kind = normalizeShapeKind(shape.type);
        if (!kind) continue; // 未知形状交给调用方保持「无遮挡」，绝不猜几何
        const points = kind === "polygon" ? readShapePoints(shape) : [];
        let rect: OcclusionRect;
        if (kind === "polygon") {
            if (points.length < 3) continue;
            const xs = points.map(p => p.x);
            const ys = points.map(p => p.y);
            const minX = Math.min(...xs);
            const minY = Math.min(...ys);
            const maxX = Math.max(...xs);
            const maxY = Math.max(...ys);
            rect = {
                x: clampCoord(minX),
                y: clampCoord(minY),
                w: clampCoord(maxX - minX),
                h: clampCoord(maxY - minY),
                shape: "polygon",
                points: points.map(p => ({ x: clampCoord(p.x), y: clampCoord(p.y) })),
            };
        } else if (kind === "ellipse"
            && [shape.cx, shape.cy, shape.rx].every(value => Number.isFinite(Number(value)))) {
            // 圆心+半径写法 → 外接矩形
            const cx = Number(shape.cx);
            const cy = Number(shape.cy);
            const rx = Math.abs(Number(shape.rx));
            const ry = Math.abs(Number(shape.ry ?? shape.rx));
            rect = {
                x: clampCoord(cx - rx),
                y: clampCoord(cy - ry),
                w: clampCoord(rx * 2),
                h: clampCoord(ry * 2),
                shape: "ellipse",
            };
        } else {
            rect = {
                x: clampCoord(Number(shape.x)),
                y: clampCoord(Number(shape.y)),
                w: clampCoord(Number(shape.width)),
                h: clampCoord(Number(shape.height)),
                ...(kind === "ellipse" ? { shape: "ellipse" as const } : {}),
            };
        }
        if (!isValidOcclusionRect(rect)) continue;
        const shapeID = typeof shape.id === "string" ? shape.id : "";
        const grouped = shapeID ? groupNumberByShapeID.get(shapeID) : undefined;
        rect.group = grouped ?? (groups.length + 1 + ungroupedCount++);
        const label = String(shape.answer ?? shape.label ?? "").trim();
        if (label) rect.label = label;
        rects.push(rect);
    }
    if (rects.length === 0) return null;

    const variantGroupIDs: string[] = [];
    for (const key of ["groupID", "groupId", "groupIDs", "groupIds"]) {
        const value = variant[key];
        if (typeof value === "string" && value.trim() && !variantGroupIDs.includes(value.trim())) variantGroupIDs.push(value.trim());
        if (Array.isArray(value)) {
            for (const item of value) {
                const id = String(item ?? "").trim();
                if (id && !variantGroupIDs.includes(id)) variantGroupIDs.push(id);
            }
        }
    }
    let activeGroup: number | undefined;
    for (const groupID of variantGroupIDs) {
        const index = groups.findIndex(group => group.id === groupID);
        if (index >= 0) {
            activeGroup = index + 1;
            break;
        }
    }
    if (activeGroup === undefined && Array.isArray(variant.shapeIDs)) {
        for (const sid of variant.shapeIDs) {
            const mapped = typeof sid === "string" ? groupNumberByShapeID.get(sid) : undefined;
            if (mapped !== undefined) {
                activeGroup = mapped;
                break;
            }
        }
    }

    const projectedRects = visibleRegion
        ? rects.map(rect => projectRectIntoRegion(rect, visibleRegion)).filter((rect): rect is OcclusionRect => Boolean(rect))
        : rects;
    if (projectedRects.length === 0) return null;

    const data: OcclusionData = {
        v: 2,
        mode: readV2OcclusionMode(variant, entry),
        rects: projectedRects,
    };
    if (activeGroup !== undefined) data.activeGroup = activeGroup;
    if (visibleRegion) data.visibleRegion = visibleRegion;
    if (stepOrder.length > 0) data.stepOrder = stepOrder;
    const explanationBlockID = String(entry.explanationBlockID ?? "").trim();
    if (explanationBlockID) data.explanationBlockID = explanationBlockID;
    return {
        data,
        ...(activeGroup !== undefined ? { activeGroup } : {}),
        ...(visibleRegion ? { visibleRegion } : {}),
        ...(stepOrder.length > 0 ? { stepOrder } : {}),
        ...(explanationBlockID ? { explanationBlockID } : {}),
        ...(typeof entry.assetID === "string" && entry.assetID ? { assetID: entry.assetID } : {}),
    };
}

function collectV2ImageConfigs(cfg: V2ImageOcclusionConfigInput): V2ImageOcclusionConfigInput[] {
    for (const key of ["images", "imageConfigs"] as const) {
        const list = cfg[key];
        if (Array.isArray(list) && list.length > 0) {
            // 顶层 frontMode / stepOrder 作为每张图的默认值下传。
            return list
                .filter((entry): entry is V2ImageOcclusionConfigInput => Boolean(entry) && typeof entry === "object")
                .map(entry => ({
                    ...entry,
                    frontMode: entry.frontMode ?? cfg.frontMode,
                    visibleRegion: entry.visibleRegion ?? cfg.visibleRegion,
                    stepOrder: entry.stepOrder ?? cfg.stepOrder,
                    explanationBlockID: entry.explanationBlockID ?? cfg.explanationBlockID,
                }));
        }
    }
    if (Array.isArray(cfg.shapes) && cfg.shapes.length > 0) return [cfg];
    if (cfg.imageConfig && typeof cfg.imageConfig === "object") {
        const nested = cfg.imageConfig;
        return [{
            ...nested,
            assetID: nested.assetID ?? cfg.assetID,
            frontMode: nested.frontMode ?? cfg.frontMode,
        }];
    }
    return [];
}

/** 多图卡：按 variant 携带的 assetID 选当前复习图（缺省取第一张）。 */
function pickVariantAssetID(variant: Record<string, unknown>): string {
    for (const key of ["assetID", "assetId", "imageAssetID", "imageID", "imageId"]) {
        const value = variant[key];
        if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
}

function assetIDsMatch(left: string | undefined, right: string): boolean {
    const a = String(left ?? "").trim();
    const b = String(right ?? "").trim();
    if (!a || !b) return false;
    if (a === b) return true;
    const decode = (value: string): string => {
        try { return decodeURIComponent(value); } catch { return value; }
    };
    const da = decode(a);
    const db = decode(b);
    if (da === db) return true;
    if (da.includes(db) || db.includes(da)) return true;
    const baseA = da.split("/").pop() ?? da;
    const baseB = db.split("/").pop() ?? db;
    return Boolean(baseA && baseB && (baseA === baseB || baseA.includes(baseB) || baseB.includes(baseA)));
}

/**
 * 3.9 原生（V2 advanced）图片遮挡卡 → 插件遮挡 2.0 数据。
 *
 * 原生卡的遮挡几何只存在于 `source.generationConfig`（assetID/shapes/groups/frontMode），
 * 卡本身的考核组在 `card.variantData`（groupID/shapeIDs/frontMode）；块属性里没有
 * `custom-lv-occlusion`。复习页若只读块属性就会「有红框、无遮罩」，正面直接泄题，
 * 因此这里把原生配置映射成与插件内旧卡同构的 OcclusionData：
 * - 组号按 `stepOrder`（逐组揭示顺序）或 `displayOrder` 排序后取 1..n；
 * - 形状支持 rectangle / ellipse / polygon（多边形保留顶点，overlay 按顶点绘制）；
 * - `visibleRegion` 把形状投影到裁剪子区，坐标相对该子区归一化；
 * - 多图卡按 `images[]` 分别映射，并用 variant.assetID 选出本卡要复习的那张图；
 * - 未归组的形状各自独占一组，避免被并入别人的考核组而提前揭晓；
 * - 非法几何（越界/非有限数/未知形状）单条跳过，不猜坐标；
 * - `hideCurrent → hide-one-guess-one`、`hideAllAnswerOne → hide-all-guess-one`。
 * 无有效形状返回 null（调用方保持「无遮挡」原行为）。
 */
export function buildOcclusionFromImageConfig(
    config: unknown,
    variantData?: unknown,
): V2ImageOcclusionFaceData | null {
    if (!config || typeof config !== "object") return null;
    const cfg = config as V2ImageOcclusionConfigInput;
    const variant = (variantData && typeof variantData === "object")
        ? variantData as Record<string, unknown>
        : {};
    const imageConfigs = collectV2ImageConfigs(cfg);
    if (imageConfigs.length === 0) return null;
    const faces = imageConfigs
        .map(entry => buildImageOcclusionFace(entry, variant))
        .filter((face): face is V2OcclusionImageFace => Boolean(face));
    if (faces.length === 0) return null;

    const wantedAssetID = pickVariantAssetID(variant);
    const active = (wantedAssetID && faces.find(face => assetIDsMatch(face.assetID, wantedAssetID))) || faces[0];
    rememberOcclusionTargetAssetID(active.assetID ?? "");

    const variantGroupID = typeof variant.groupID === "string"
        ? variant.groupID.trim()
        : (typeof variant.groupId === "string" ? variant.groupId.trim() : "");
    return {
        ...active,
        ...(variantGroupID ? { groupID: variantGroupID } : {}),
        ...(faces.length > 1 ? { images: faces } : {}),
    };
}

/**
 * 复习面遮挡数据取值优先级：块属性（插件自建/旧卡）优先，其次原生 V2 imageConfig。
 * 旧卡行为保持不变（不额外带考核组覆盖）；两处都没有则视为普通卡（无遮罩）。
 */
export function resolveReviewOcclusion(
    attrOcclusion: OcclusionData | null | undefined,
    v2Face: V2ImageOcclusionFaceData | null | undefined,
): { data: OcclusionData | null; activeGroup?: number } {
    if (attrOcclusion) {
        // 旧卡（块属性）没有 assetID 语义：清掉上一张原生多图卡记住的目标图，避免贴错图。
        rememberOcclusionTargetAssetID("");
        return { data: attrOcclusion };
    }
    if (v2Face) {
        rememberOcclusionTargetAssetID(v2Face.assetID ?? "");
        return {
            data: v2Face.data,
            ...(v2Face.activeGroup !== undefined ? { activeGroup: v2Face.activeGroup } : {}),
        };
    }
    rememberOcclusionTargetAssetID("");
    return { data: null };
}

function imageSourceOf(image: Element): string {
    const el = image as HTMLImageElement;
    const candidates = [
        el.currentSrc,
        el.getAttribute("src"),
        el.getAttribute("data-src"),
        el.getAttribute("data-original"),
    ];
    return candidates.find(value => typeof value === "string" && value.trim()) ?? "";
}

function imageMatchesAssetID(image: Element, assetID: string): boolean {
    const source = imageSourceOf(image);
    if (!source) return false;
    return assetIDsMatch(source, assetID);
}

/**
 * 找到卡面里被遮挡的图片/画布。只在卡面内容区里找，且图片优先：
 * 卡面外层还有来源面包屑、按钮等界面图标（同样是 svg），排在图片前面会被误当成遮挡目标。
 *
 * 多图块：传入 `assetID`（或本模块记住的当前原生卡 assetID）时按资源名定位对应图片，
 * 绝不再无脑贴第一张图。找不到匹配再退回第一张图（不改变旧卡行为）。
 */
export function findOcclusionTarget(
    container: HTMLElement | null,
    assetID?: string | null,
): HTMLElement | SVGElement | null {
    if (!container) return null;
    const scope = container.querySelector<HTMLElement>(".lv-card-content") ?? container;
    const wanted = String(assetID ?? currentOcclusionTargetAssetID ?? "").trim();
    const images = Array.from(scope.querySelectorAll<HTMLElement>("img"));
    if (wanted) {
        const matched = images.find(image => imageMatchesAssetID(image, wanted));
        if (matched) return matched;
    }
    return images[0]
        ?? scope.querySelector<HTMLElement>("canvas")
        ?? scope.querySelector<SVGElement>("svg:not(.lv-occl-overlay)");
}

export interface ImageSize {
    width: number;
    height: number;
}

/**
 * 图片元素盒内「实际被绘制出来」的图片矩形（相对元素盒左上角）。
 *
 * `object-fit: contain`（复习卡样式，见 ReviewCardBody.svelte）在元素盒宽高比与图片原始比例
 * 不一致时会在盒内留下 letterbox 空白。遮罩必须贴在实际绘制的图片上，而不是元素盒上；
 * 否则长图/带内联 width·height 的图会整体缩放、偏移，甚至画到图片之外盖住下方的自检 HUD。
 * 纯函数，便于单测；无法取得自然尺寸时退化为整盒（旧行为）。
 */
export function computePaintedImageRect(
    element: ImageSize | null | undefined,
    natural: ImageSize | null | undefined,
    objectFit: string | null | undefined,
): ImageSize & { left: number; top: number } {
    const ew = Math.max(0, Number(element?.width) || 0);
    const eh = Math.max(0, Number(element?.height) || 0);
    const nw = Math.max(0, Number(natural?.width) || 0);
    const nh = Math.max(0, Number(natural?.height) || 0);
    if (!ew || !eh || !nw || !nh) {
        return { left: 0, top: 0, width: ew, height: eh };
    }
    const fit = String(objectFit || "fill").trim().toLowerCase();
    if (fit === "none") {
        return { left: (ew - nw) / 2, top: (eh - nh) / 2, width: nw, height: nh };
    }
    if (fit !== "contain" && fit !== "cover" && fit !== "scale-down") {
        return { left: 0, top: 0, width: ew, height: eh };
    }
    const containScale = Math.min(ew / nw, eh / nh);
    const coverScale = Math.max(ew / nw, eh / nh);
    let scale: number;
    if (fit === "cover") scale = coverScale;
    else if (fit === "scale-down") scale = Math.min(1, containScale);
    else scale = containScale;
    const width = nw * scale;
    const height = nh * scale;
    return { left: (ew - width) / 2, top: (eh - height) / 2, width, height };
}

function readNaturalImageSize(target: HTMLElement | SVGElement): ImageSize | null {
    const el = target as HTMLImageElement & HTMLCanvasElement & SVGSVGElement;
    if (typeof el.naturalWidth === "number" && typeof el.naturalHeight === "number"
        && el.naturalWidth > 0 && el.naturalHeight > 0) {
        return { width: el.naturalWidth, height: el.naturalHeight };
    }
    if (typeof el.width === "number" && typeof el.height === "number"
        && el.width > 0 && el.height > 0) {
        return { width: el.width, height: el.height };
    }
    try {
        const box = el.getBBox?.();
        if (box && box.width > 0 && box.height > 0) {
            return { width: box.width, height: box.height };
        }
    } catch {
        // 不可见/未渲染的 SVG 抛错即回退元素盒
    }
    return null;
}

function readObjectFit(target: Element): string {
    try {
        const view = target.ownerDocument?.defaultView;
        const fit = view?.getComputedStyle?.(target as Element)?.objectFit;
        return fit || "";
    } catch {
        return "";
    }
}

/**
 * 计算容器内部图片/画布相对容器滚动可视区的几何包围盒。
 * 使用实际绘制矩形（object-fit 感知），并补偿容器的边框与滚动偏移。
 * 多图块可传 `assetID` 指定要贴合的那张图（缺省用映射原生 imageConfig 时记住的图）。
 */
export function calculateOcclusionBox(
    container: HTMLElement | null,
    hasOcclusion: boolean,
    assetID?: string | null,
): OcclusionBox | null {
    if (!container || !hasOcclusion) return null;
    const img = findOcclusionTarget(container, assetID);
    if (!img) return null;

    const cardRect = container.getBoundingClientRect();
    const imageRect = img.getBoundingClientRect();
    const painted = computePaintedImageRect(
        { width: imageRect.width, height: imageRect.height },
        readNaturalImageSize(img),
        readObjectFit(img),
    );
    const borderLeft = Number(container.clientLeft) || 0;
    const borderTop = Number(container.clientTop) || 0;
    return {
        l: imageRect.left - cardRect.left - borderLeft + painted.left + container.scrollLeft,
        t: imageRect.top - cardRect.top - borderTop + painted.top + container.scrollTop,
        w: painted.width,
        h: painted.height,
    };
}

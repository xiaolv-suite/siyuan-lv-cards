/**
 * SiYuan 3.9 Flashcard V2 图片遮挡卡（原生高级卡源）入组。
 *
 * 背景：插件早期在 V2 Active 下把 `mode:"occlusion"` 也塞进 `createQuickSources`，
 * 结果被内核固化成 `SourceType:"block"` 的普通块卡；原生复习/管理看不到遮挡类型，
 * 与插件内 `custom-lv-occlusion` 渲染不一致（见 3.9 适配审计 M2）。
 *
 * 本模块按 3.9 v3.9.0 契约（kernel/apicontract/flashcard_v2.go:39-56、458-500，
 * kernel/flashcard/advanced.go、generation.go）把插件遮挡数据映射成
 * `createAdvancedSource` 的 `mode:"imageOcclusion"` + `imageConfig`：
 * - shapes：每个遮挡框一条 `rectangle`（归一化坐标，clamp 到 [0,1]，避免内核 bounds 校验失败）；
 * - groups：按插件 `rect.group` 分组，`group-<n>` 作为稳定 groupID（卡身份来自 `group:<id>`）；
 * - frontMode：`hide-all-guess-one → hideAllAnswerOne`、`hide-one-guess-one → hideCurrent`；
 * - assetID：从块 Markdown 的首个图片资源里取，内核会校验它确实属于该块 DOM。
 *
 * 幂等：内核 `CreateAdvancedSource` 对卡源与引用使用 `RequireAbsent`，重复保存会报
 * "already exists"，因此先读 `getEntity`，存在则走 `updateAdvancedSource`
 * （保留卡片排期与历史），不存在才创建；并发冲突再取一次修订重试一次。
 *
 * 缓存/失败策略与 `enrollCardsDualTrack` 的 createQuickSources 分支保持一致：
 * 写请求 4s 超时、不重试；失败原样抛给调用方，绝不静默回退成 quick 块卡。
 */
import { getBlockAttrs, getBlockMarkdown } from "./siyuan";
import {
    createAdvancedFlashcardSource,
    getFlashcardEntity,
    hasV2TransportAvailable,
    queryFlashcards,
    setFlashcardReviewSetMemberships,
    updateAdvancedFlashcardSource,
    type FlashcardV2AdvancedSourceResult,
} from "./v2-client";
import {
    getOcclusionRectGroup,
    isValidOcclusionRect,
    parseOcclusion,
    resolveOcclusionMode,
    type OcclusionData,
} from "../core/occlusion";

export const IMAGE_OCCLUSION_SOURCE_TYPE = "image-occlusion";
export const IMAGE_OCCLUSION_ADVANCED_MODE = "imageOcclusion";

/** 与 due-shared 的 createQuickSources 分支保持一致的写请求口径（4s、不重试）。 */
const WRITE_OPTIONS = { timeoutMs: 4000, readOnly: false, retries: 0 } as const;
const READ_OPTIONS = { timeoutMs: 4000, readOnly: true, retries: 1 } as const;

export interface ImageOcclusionShapeSpec {
    id: string;
    type: "rectangle";
    x: number;
    y: number;
    width: number;
    height: number;
    label?: string;
    answer?: string;
}

export interface ImageOcclusionGroupSpec {
    id: string;
    shapeIDs: string[];
    displayOrder: number;
}

export interface ImageOcclusionConfigSpec {
    assetID: string;
    shapes: ImageOcclusionShapeSpec[];
    groups: ImageOcclusionGroupSpec[];
    frontMode: "hideAllAnswerOne" | "hideCurrent";
}

export interface ImageOcclusionEnrollResult {
    sourceIDs: string[];
    cardIDs: string[];
    sources: Array<{ id: string }>;
    cards: Array<{ id: string }>;
    sourceType: typeof IMAGE_OCCLUSION_SOURCE_TYPE;
    membershipIDs: string[];
    advanced: unknown;
}

export interface EnrollImageOcclusionOptions {
    blockID: string;
    deckID?: string;
    /** 已解析的遮挡数据（省略时从块属性 custom-lv-occlusion 读取） */
    data?: OcclusionData | null;
    /** 图片资源路径（省略时从块 Markdown 解析） */
    assetID?: string;
    operationID?: string;
    createdAt?: number;
}

const coordEpsilon = 0.000001;
const roundCoord = (value: number): number => Math.round(value * 1e6) / 1e6;
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

export function makeOcclusionOperationID(): string {
    try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
    } catch {}
    return `lv-occl-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 稳定卡源 ID：同一块永远落到同一卡源，保存/重试不会产生第二张卡。 */
export function buildImageOcclusionSourceID(blockID: string): string {
    const clean = String(blockID ?? "").trim();
    return clean ? `lv-occlusion-${clean}` : "";
}

/** 从块 Markdown 的图片引用里取资源路径（`![alt](assets/x.png)` 或内联 `<img src>`）。 */
export function extractOcclusionAssetID(markdown: string): string {
    const src = String(markdown ?? "");
    const angleMatch = /!\[[^\]]*\]\(\s*<([^>]+)>/.exec(src);
    const mdMatch = /!\[[^\]]*\]\(\s*([^)\s]+)/.exec(src);
    const htmlMatch = /<img[^>]+src=["']([^"']+)["']/i.exec(src);
    const raw = (angleMatch?.[1] ?? mdMatch?.[1] ?? htmlMatch?.[1] ?? "").trim();
    if (!raw) return "";
    return raw.split(/[?#]/)[0].trim();
}

/**
 * 插件遮挡数据 → 3.9 `FlashcardV2ImageOcclusionConfig`。
 * 坐标 clamp 到 [0,1]（插件允许 1.000001 容差，内核 apply 形状校验是严格 `> 1`）。
 */
export function buildImageOcclusionConfig(
    data: OcclusionData | null | undefined,
    assetID: string,
): ImageOcclusionConfigSpec {
    const asset = String(assetID ?? "").trim();
    const rects = (Array.isArray(data?.rects) ? data.rects : []).filter(isValidOcclusionRect);
    if (!asset) {
        throw new Error("未找到图片资源（assetID），无法创建思源原生遮挡卡");
    }
    if (rects.length === 0) {
        throw new Error("遮挡区域为空，无法创建思源原生遮挡卡");
    }
    const shapes: ImageOcclusionShapeSpec[] = rects.map((rect, index) => {
        const x = clamp(roundCoord(rect.x), 0, 1 - coordEpsilon);
        const y = clamp(roundCoord(rect.y), 0, 1 - coordEpsilon);
        // 内核严格校验 x+width <= 1（无容差），留 1e-9 余量避免浮点进位越界。
        const maxWidth = Math.max(coordEpsilon, 1 - x - 1e-9);
        const maxHeight = Math.max(coordEpsilon, 1 - y - 1e-9);
        const width = clamp(roundCoord(rect.w), coordEpsilon, maxWidth);
        const height = clamp(roundCoord(rect.h), coordEpsilon, maxHeight);
        const shape: ImageOcclusionShapeSpec = {
            id: `shape-${index + 1}`,
            type: "rectangle",
            x,
            y,
            width,
            height,
        };
        const label = typeof rect.label === "string" ? rect.label.trim() : "";
        if (label) {
            shape.label = label;
            // 原生输入核对读 Answer，等同插件内 self-check 的标签答案。
            shape.answer = label;
        }
        return shape;
    });
    const groupMemberIDs = new Map<number, string[]>();
    rects.forEach((rect, index) => {
        const group = getOcclusionRectGroup(rect, index);
        const list = groupMemberIDs.get(group) ?? [];
        list.push(shapes[index].id);
        groupMemberIDs.set(group, list);
    });
    const groups: ImageOcclusionGroupSpec[] = [...groupMemberIDs.keys()]
        .sort((a, b) => a - b)
        .map((groupNumber, displayOrder) => ({
            id: `group-${groupNumber}`,
            shapeIDs: groupMemberIDs.get(groupNumber) ?? [],
            displayOrder,
        }));
    return {
        assetID: asset,
        shapes,
        groups,
        frontMode: resolveOcclusionMode(data) === "hide-one-guess-one" ? "hideCurrent" : "hideAllAnswerOne",
    };
}

export function buildImageOcclusionSourcePayload(params: {
    blockID: string;
    imageConfig: ImageOcclusionConfigSpec;
    operationID: string;
    createdAt: number;
    sourceID: string;
}): Record<string, unknown> {
    return {
        operationID: params.operationID,
        sourceID: params.sourceID,
        mode: IMAGE_OCCLUSION_ADVANCED_MODE,
        blockIDs: [params.blockID],
        imageConfig: params.imageConfig,
        createdAt: params.createdAt,
    };
}

const isAlreadyExistsError = (error: unknown): boolean =>
    /already exists/i.test(String((error as any)?.message ?? error ?? ""));

const isRevisionConflictError = (error: unknown): boolean =>
    /revision conflict/i.test(String((error as any)?.message ?? error ?? ""));

/**
 * 已存在的原生遮挡卡源（含思源原生面板创建的随机 sourceID）：
 * 同一图片块只保留一个遮挡卡源，避免插件保存后出现第二张重复卡。
 */
async function findExistingOcclusionSourceID(blockID: string): Promise<string> {
    try {
        const data = await queryFlashcards({
            query: {
                version: 1,
                root: { operator: "predicate", field: "primaryBlockID", comparator: "equal", value: blockID },
            },
            options: {
                now: Date.now(),
                includeInactive: true,
                includeSuspended: true,
                includeBuried: true,
                includePaused: true,
            },
        }, READ_OPTIONS);
        const cards = Array.isArray(data?.cards) ? data.cards : [];
        for (const item of cards as any[]) {
            const sourceType = String(item?.sourceType ?? "").trim();
            const sourceStatus = String(item?.sourceStatus ?? "").trim();
            const sourceID = String(item?.card?.sourceID ?? "").trim();
            if (sourceType === IMAGE_OCCLUSION_SOURCE_TYPE && sourceStatus !== "deleted" && sourceID) {
                return sourceID;
            }
        }
    } catch {
        // 读取失败按“不存在”处理，随后 create 的 already exists 分支仍会兜底到更新。
    }
    return "";
}

async function readSourceRevision(sourceID: string): Promise<{ revisionID: string; deleted: boolean } | null> {
    const data = await getFlashcardEntity(
        { entityType: "cardSource", entityID: sourceID },
        READ_OPTIONS,
    );
    const revisionID = String(data?.revision?.revisionID ?? "").trim();
    if (!data?.found || !revisionID) return null;
    return { revisionID, deleted: data.revision?.deleted === true };
}

async function updateSourceWithRetry(
    sourceID: string,
    buildPayload: (expectedRevisionID: string, operationID: string) => Record<string, unknown>,
    initialRevisionID?: string,
): Promise<FlashcardV2AdvancedSourceResult> {
    let revisionID = initialRevisionID;
    for (let attempt = 0; attempt < 2; attempt++) {
        if (!revisionID) {
            const revision = await readSourceRevision(sourceID);
            if (!revision) throw new Error("思源原生遮挡卡源不存在或已被删除，无法更新");
            if (revision.deleted) throw new Error("该块的原生遮挡卡源已被删除，请先在思源原生闪卡里恢复后再保存");
            revisionID = revision.revisionID;
        }
        try {
            return await updateAdvancedFlashcardSource(
                buildPayload(revisionID, makeOcclusionOperationID()),
                WRITE_OPTIONS,
            );
        } catch (error) {
            if (attempt === 0 && isRevisionConflictError(error) && !isAlreadyExistsError(error)) {
                revisionID = undefined;
                continue;
            }
            throw error;
        }
    }
    throw new Error("思源原生遮挡卡源更新失败：修订冲突");
}

/** 只对一张卡 → setReviewSetMemberships（`mode:"include"` 幂等，重复入组无副作用）。 */
async function applyReviewSetMembership(deckID: string, cardIDs: string[]): Promise<string[]> {
    if (!deckID || cardIDs.length === 0) return [];
    const data = await setFlashcardReviewSetMemberships({
        operationID: makeOcclusionOperationID(),
        reviewSetID: deckID,
        cardIDs,
        mode: "include",
        changedAt: Date.now(),
    }, WRITE_OPTIONS);
    const memberships = (data as any)?.memberships;
    if (Array.isArray(memberships)) {
        return memberships.map((item: any) => String(item?.id ?? item ?? "")).filter(Boolean);
    }
    if (memberships && typeof memberships === "object") {
        return Object.values(memberships)
            .map((item: any) => String(item?.id ?? ""))
            .filter(Boolean);
    }
    return [];
}

function normalizeAdvancedResult(sourceID: string, raw: any): ImageOcclusionEnrollResult {
    const created = Array.isArray(raw?.cards?.created) ? raw.cards.created : [];
    const updated = Array.isArray(raw?.cards?.updated) ? raw.cards.updated : [];
    const unchanged = Array.isArray(raw?.cards?.unchanged) ? raw.cards.unchanged : [];
    const cardIDs: string[] = [];
    for (const id of [...created, ...updated, ...unchanged]) {
        const clean = String(id ?? "").trim();
        if (clean && !cardIDs.includes(clean)) cardIDs.push(clean);
    }
    const resolvedSourceID = String(raw?.sourceRevision?.entityID ?? sourceID).trim() || sourceID;
    return {
        sourceIDs: [resolvedSourceID],
        cardIDs,
        sources: [{ id: resolvedSourceID }],
        cards: cardIDs.map(id => ({ id })),
        sourceType: IMAGE_OCCLUSION_SOURCE_TYPE,
        membershipIDs: [],
        advanced: raw,
    };
}

/** V2 Active 下把一块图片遮挡写成 3.9 原生高级遮挡卡源，并加入卡包（如给出 deckID）。 */
export async function enrollImageOcclusionAdvanced(
    options: EnrollImageOcclusionOptions,
): Promise<ImageOcclusionEnrollResult> {
    const blockID = String(options.blockID ?? "").trim();
    if (!blockID) throw new Error("遮挡卡入组缺少块 ID");
    if (!hasV2TransportAvailable()) {
        throw new Error("当前宿主不支持思源闪卡 V2 接口，无法创建原生遮挡卡");
    }

    let data = options.data ?? null;
    if (!data) {
        const attrs = await getBlockAttrs(blockID).catch(() => ({} as Record<string, string>));
        data = parseOcclusion(attrs ?? {});
    }
    if (!data) {
        throw new Error("未找到遮挡数据（custom-lv-occlusion），请先在图片上框选遮挡区域");
    }
    let assetID = String(options.assetID ?? "").trim();
    if (!assetID) {
        const markdown = await getBlockMarkdown(blockID).catch(() => "");
        assetID = extractOcclusionAssetID(markdown);
    }
    const imageConfig = buildImageOcclusionConfig(data, assetID);
    const existingSourceID = await findExistingOcclusionSourceID(blockID);
    const sourceID = existingSourceID || buildImageOcclusionSourceID(blockID);
    const createdAt = Number(options.createdAt) > 0 ? Number(options.createdAt) : Date.now();
    const buildUpdatePayload = (expectedRevisionID: string, operationID: string) => {
        const payload = buildImageOcclusionSourcePayload({
            blockID,
            imageConfig,
            operationID,
            createdAt,
            sourceID,
        });
        // 3.9 updateAdvancedSource 没有 createdAt 字段；不带多余字段更贴近原生载荷。
        delete payload.createdAt;
        return { ...payload, expectedRevisionID, updatedAt: createdAt };
    };

    const existing = await readSourceRevision(sourceID);
    let raw: any;
    if (existing) {
        if (existing.deleted) {
            throw new Error("该块的原生遮挡卡源已被删除，请先在思源原生闪卡里恢复后再保存");
        }
        raw = await updateSourceWithRetry(sourceID, buildUpdatePayload, existing.revisionID);
    } else {
        try {
            raw = await createAdvancedFlashcardSource(
                buildImageOcclusionSourcePayload({
                    blockID,
                    imageConfig,
                    operationID: options.operationID || makeOcclusionOperationID(),
                    createdAt,
                    sourceID,
                }),
                WRITE_OPTIONS,
            );
        } catch (error) {
            if (!isAlreadyExistsError(error)) throw error;
            // 并发/旧版本已写入同 ID 卡源：按最新修订改为更新，避免同一块出现第二张卡。
            raw = await updateSourceWithRetry(sourceID, buildUpdatePayload);
        }
    }

    const result = normalizeAdvancedResult(sourceID, raw);
    if (options.deckID && result.cardIDs.length > 0) {
        result.membershipIDs = await applyReviewSetMembership(options.deckID, result.cardIDs);
    }
    return result;
}

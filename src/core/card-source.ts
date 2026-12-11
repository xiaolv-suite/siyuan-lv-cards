/**
 * 闪卡来源判定统一入口（SiYuan 3.9 Flashcard V2 双轨）
 *
 * 背景：3.9 V2 新建的卡源不会写 `custom-riff-decks` 等旧 IAL 标记，
 * 因此任何「这个块是不是闪卡 / 属于哪个卡组」的判断都必须按以下优先级：
 *
 *   1. V2 Active：`/api/flashcard/queryCards` 以 `blockID` / `primaryBlockID` 精确探测；
 *   2. DOM：块元素上的 `data-flashcard-source="true"`（思源 3.9 原生卡源标记）；
 *   3. IAL 兜底：`custom-riff-decks` / `custom-riff-title` 等旧版属性；
 *   - `data-flashcard-source="false"` 永远最高优先级，明确排除。
 *
 * 本模块保持零 I/O、零 siyuan 依赖，可直接在 Node 单测环境加载；
 * 需要发真实 queryCards 请求时由调用方注入 `probeV2`。
 */

import {
    isBlockFlashcardExcluded,
    isBlockV2FlashcardSource,
    parseIalAttrs,
} from "./block-attributes";

export type CardSourceChannel = "excluded" | "none" | "v2-query" | "dom" | "ial";

export interface CardSourceVerdict {
    isCard: boolean;
    channel: CardSourceChannel;
}

export interface CardSourceInput {
    /** 块 ID（仅用于 V2 探测，可为空） */
    blockID?: string;
    /** 块 IAL 字符串或属性字典 */
    ial?: string | Record<string, string> | null;
    /** 块 DOM 元素（protyle 块元素） */
    element?: { getAttribute?: (name: string) => string | null } | null;
    /** 当前 V2 迁移状态；只有 Active 才探测 queryCards */
    v2State?: string | null;
    /**
     * 注入的 V2 单块探测函数：
     * - true：queryCards 命中；
     * - false：确认未命中（可继续 DOM/IAL 兜底，兼容 Legacy 卡）；
     * - null/undefined：无法确认（旧版本或无传输层），继续兜底。
     */
    probeV2?: (blockID: string) => Promise<boolean | null | undefined>;
}

/** 旧版 IAL / 卡源属性：出现任意一个即视为闪卡来源。 */
export const CARD_IAL_MARKER_ATTRS = [
    "custom-riff-decks",
    "custom-flashcard-deck",
    "custom-deck",
    "custom-card-deck",
    "custom-card-group",
    "custom-card-pack",
    "custom-riff-title",
    "custom-lv-question",
    "custom-lv-answer",
    "custom-riff-answer",
    "custom-card-answer",
    "custom-card-title",
    "custom-flashcard-answer",
    "custom-lv-card-type",
    "custom-lv-attr-subtype",
] as const;

/** 旧版卡组属性：出现任意一个即视为块已登记进某个卡组。 */
const DECK_IAL_ATTRS = [
    "custom-riff-decks",
    "custom-flashcard-deck",
    "custom-deck",
    "custom-card-deck",
    "custom-card-group",
    "custom-card-pack",
] as const;

/**
 * IAL 字符串 / 属性字典 / DOM 元素是否带旧版或 V2 卡源标记（不含 explicit false 判定）。
 * 注意：仅看「有没有标记」，排除态请使用 isBlockFlashcardExcluded / resolveCardSource。
 */
export function hasCardSourceMarker(
    source?: string | Record<string, string> | { getAttribute?: (name: string) => string | null } | null,
): boolean {
    if (!source) return false;
    if (typeof source === "string") {
        if (isBlockV2FlashcardSource(source)) return true;
        const attrs = parseIalAttrs(source);
        if (CARD_IAL_MARKER_ATTRS.some(key => Object.prototype.hasOwnProperty.call(attrs, key))) return true;
        return /\bcustom-(?:riff-decks|riff-title|flashcard-deck|deck|card-deck|card-group|card-pack|card-answer|flashcard-answer)\b/.test(source);
    }
    if (typeof (source as any).getAttribute === "function") {
        return isBlockV2FlashcardSource(source as any)
            || CARD_IAL_MARKER_ATTRS.some(key => {
                const value = (source as any).getAttribute?.(key);
                return value !== null && value !== undefined;
            });
    }
    if (typeof source === "object") {
        return isBlockV2FlashcardSource(source)
            || CARD_IAL_MARKER_ATTRS.some(key => Object.prototype.hasOwnProperty.call(source, key));
    }
    return false;
}

/**
 * 同步判定：排除标记 → DOM → IAL 兜底（无 V2 网络探测）。
 * 适合菜单、块助手、纯函数扫描等无法/不必发 queryCards 的场景。
 */
export function resolveCardSourceSync(input: {
    ial?: string | Record<string, string> | null;
    element?: { getAttribute?: (name: string) => string | null } | null;
}): CardSourceVerdict {
    const { ial, element } = input;
    if (isBlockFlashcardExcluded(element) || isBlockFlashcardExcluded(ial)) {
        return { isCard: false, channel: "excluded" };
    }
    if (element && isBlockV2FlashcardSource(element)) {
        return { isCard: true, channel: "dom" };
    }
    if (hasCardSourceMarker(element)) {
        return { isCard: true, channel: "dom" };
    }
    if (isBlockV2FlashcardSource(ial) || hasCardSourceMarker(ial)) {
        return { isCard: true, channel: "ial" };
    }
    return { isCard: false, channel: "none" };
}

/**
 * 异步统一判定：V2 queryCards → DOM → IAL。
 * `probeV2` 只在 v2State === "Active" 时调用；异常一律降级到 DOM/IAL 兜底，不阻塞菜单。
 */
export async function resolveCardSource(input: CardSourceInput): Promise<CardSourceVerdict> {
    const { blockID, ial, element, v2State, probeV2 } = input;
    if (isBlockFlashcardExcluded(element) || isBlockFlashcardExcluded(ial)) {
        return { isCard: false, channel: "excluded" };
    }
    const cleanID = String(blockID ?? "").trim();
    if (cleanID && v2State === "Active" && typeof probeV2 === "function") {
        try {
            const hit = await probeV2(cleanID);
            if (hit === true) {
                return { isCard: true, channel: "v2-query" };
            }
        } catch {
            // 内核不可达/契约差异：继续 DOM/IAL 兜底，避免菜单整体失效。
        }
    }
    if (element && (isBlockV2FlashcardSource(element) || hasCardSourceMarker(element))) {
        return { isCard: true, channel: "dom" };
    }
    if (isBlockV2FlashcardSource(ial) || hasCardSourceMarker(ial)) {
        return { isCard: true, channel: "ial" };
    }
    return { isCard: false, channel: "none" };
}

/** 便捷布尔封装：带 V2 探测的统一「是否闪卡」判断。 */
export async function isBlockCardSource(input: CardSourceInput): Promise<boolean> {
    return (await resolveCardSource(input)).isCard;
}

/** 卡组登记判定：V2 卡源集合命中即为已入组；否则回落到旧 IAL 卡组属性。 */
export function isBlockEnrolledInDeck(
    blockID: string,
    ial?: string | Record<string, string> | null,
    v2CardBlockIDs?: ReadonlySet<string> | null,
): boolean {
    const clean = String(blockID ?? "").trim();
    if (clean && v2CardBlockIDs?.has(clean)) return true;
    if (isBlockFlashcardExcluded(ial)) return false;
    if (!ial) return false;
    if (typeof ial === "string") {
        const attrs = parseIalAttrs(ial);
        return DECK_IAL_ATTRS.some(key => Object.prototype.hasOwnProperty.call(attrs, key));
    }
    return DECK_IAL_ATTRS.some(key => Object.prototype.hasOwnProperty.call(ial, key));
}

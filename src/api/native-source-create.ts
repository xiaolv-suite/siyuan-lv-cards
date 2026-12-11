/**
 * 3.9 原生标准卡型创建网关（`createBasicSource` / `createAdvancedSource`）。
 *
 * 为什么单独成文件：现有 `due-shared.enrollCardsDualTrack` 只覆盖「quick 块卡 + 图片遮挡」，
 * 挖空 / 选择 / 多行 / 打字卡 / 有序卡仍走旧的 IAL + Riff 路径，在 V2 Active 下会制造
 * 「原生卡源 + 旧卡组」双写分歧。这里按 3.9 内核真实请求契约补齐 6 种标准卡型的原生创建，
 * 供 Alt+Q、AI 制卡、快捷制卡、外部桥接统一调用。
 *
 * 请求契约来自 3.9 桌面 bundle `main.<hash>.js`（逐字段对齐，勿凭记忆改）：
 *  - 基础卡（`/api/flashcard/createBasicSource`）：
 *      {sourceID, blockIDs, direction, reviewSetIDs?, operationID, createdAt}
 *      direction ∈ "forward" | "reverse" | "bidirectional" | "closed"（原生对话框同款枚举）
 *  - 高级卡（`/api/flashcard/createAdvancedSource`）：
 *      {sourceID, expectedRevisionID?, mode, blockIDs, clozeGroups?, inlineOcclusions?,
 *       imageConfig?, correctOptionIndexes?, randomizeOptions?, distractorQuery?,
 *       dynamicDistractors?, typedConfig?, reviewSetIDs?, operationID, createdAt}
 *      mode ∈ "cloze" | "orderedSingle" | "orderedCards" | "multiLineAll" | "multiLineSteps" |
 *             "typedAnswer" | "choiceSingle" | "choiceMultiple" | "imageOcclusion"
 *  - 已有原生卡源回填模式（bundle `md()` 的同等映射）：
 *      ordered → modeHint==="orderedCards" ? orderedCards : orderedSingle
 *      choice  → generationConfig.mode==="multiple" ? choiceMultiple : choiceSingle
 *      multi-line → generationConfig.revealMode==="steps" ? multiLineSteps : multiLineAll
 *      typed-answer → typedAnswer；image-occlusion → imageOcclusion；其余 → cloze
 */

import { fetchSyncPost } from "siyuan";
import {
    createBasicFlashcardSource,
    createAdvancedFlashcardSource,
    setFlashcardReviewSetMemberships,
    type FlashcardV2AdvancedSourceResult,
} from "./v2-client";

export type NativeBasicDirection = "forward" | "reverse" | "bidirectional" | "closed";

export type NativeAdvancedMode =
    | "cloze"
    | "orderedSingle"
    | "orderedCards"
    | "multiLineAll"
    | "multiLineSteps"
    | "typedAnswer"
    | "choiceSingle"
    | "choiceMultiple"
    | "imageOcclusion";

export interface NativeTypedConfig {
    caseSensitive?: boolean;
    ignoreDiacritics?: boolean;
    fuzzyMaxDistance?: number;
    fuzzyMaxRatio?: number;
    trimWhitespace?: boolean;
    collapseWhitespace?: boolean;
}

export interface NativeCreateBasicInput {
    sourceID: string;
    blockIDs: string[];
    direction?: NativeBasicDirection;
    reviewSetIDs?: string[];
    operationID?: string;
    createdAt?: number;
}

export interface NativeCreateAdvancedInput {
    sourceID: string;
    blockIDs: string[];
    mode: NativeAdvancedMode;
    expectedRevisionID?: string;
    clozeGroups?: Array<{ id: string; displayOrder: number; blockIDs?: string[]; occlusionIDs?: string[] }>;
    inlineOcclusions?: Array<{ id: string; blockID: string; displayOrder: number }>;
    imageConfig?: Record<string, unknown>;
    correctOptionIndexes?: number[];
    randomizeOptions?: boolean;
    distractorQuery?: Record<string, unknown>;
    dynamicDistractors?: number;
    typedConfig?: NativeTypedConfig;
    reviewSetIDs?: string[];
    operationID?: string;
    createdAt?: number;
}

export interface NativeCreateResult {
    sourceID: string;
    revisionID?: string;
    cardIDs: string[];
}

export class NativeSourceCreateError extends Error {
    public readonly issues: string[];

    constructor(message: string, issues: string[] = []) {
        super(issues.length > 0 ? `${message}: ${issues.join("; ")}` : message);
        this.name = "NativeSourceCreateError";
        this.issues = issues;
    }
}

function newOpID(): string {
    try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
    } catch {
        // 受限环境兜底
    }
    return `lv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function uniqueIDs(ids: readonly (string | null | undefined)[]): string[] {
    return [...new Set(ids.map(id => String(id ?? "").trim()).filter(Boolean))];
}

const BASIC_DIRECTIONS: readonly NativeBasicDirection[] = ["forward", "reverse", "bidirectional", "closed"];

/** 基础卡（单块/多块合并，含双向与关闭方向）载荷构造，纯函数 */
export function buildBasicSourcePayload(input: NativeCreateBasicInput): Record<string, unknown> {
    const issues: string[] = [];
    const sourceID = String(input.sourceID ?? "").trim();
    if (!sourceID) issues.push("sourceID 不能为空");
    const blockIDs = uniqueIDs(input.blockIDs ?? []);
    if (blockIDs.length === 0) issues.push("blockIDs 不能为空");
    const direction = input.direction ?? "bidirectional";
    if (!BASIC_DIRECTIONS.includes(direction)) {
        issues.push(`direction 只能是 ${BASIC_DIRECTIONS.join(" / ")}（原生枚举）`);
    }
    if (issues.length > 0) throw new NativeSourceCreateError("基础卡载荷不合法", issues);
    return {
        sourceID,
        blockIDs,
        direction,
        reviewSetIDs: uniqueIDs(input.reviewSetIDs ?? []),
        operationID: input.operationID ?? newOpID(),
        createdAt: input.createdAt ?? Date.now(),
    };
}

/** 高级卡各模式的块数与必填项校验（与原生高级卡对话框的 disabled 条件对齐） */
export function validateAdvancedInput(input: NativeCreateAdvancedInput): string[] {
    const issues: string[] = [];
    const blockIDs = uniqueIDs(input.blockIDs ?? []);
    if (blockIDs.length === 0) issues.push("blockIDs 不能为空");
    switch (input.mode) {
        case "choiceSingle":
        case "choiceMultiple": {
            if (blockIDs.length < 3) issues.push("选择题至少需要 3 个块（题干 + 多个选项）");
            const indexes = input.correctOptionIndexes ?? [];
            if (indexes.length === 0) issues.push("选择题必须指定至少 1 个正确选项下标");
            if (input.mode === "choiceSingle" && indexes.length > 1) {
                issues.push("单选题只能有 1 个正确选项下标");
            }
            if (indexes.some(index => !Number.isInteger(index) || index < 0)) {
                issues.push("correctOptionIndexes 必须是 ≥0 的整数");
            }
            break;
        }
        case "multiLineAll":
        case "multiLineSteps":
            if (blockIDs.length < 2) issues.push("多行卡至少需要 2 个块");
            break;
        case "typedAnswer":
            if (blockIDs.length < 2) issues.push("打字卡至少需要 2 个块（题面 + 标准答案）");
            break;
        case "orderedSingle":
        case "orderedCards":
        case "cloze":
            if (blockIDs.length === 0) issues.push("该模式至少需要 1 个块");
            break;
        case "imageOcclusion":
            if (blockIDs.length !== 1) issues.push("图片遮挡卡只能绑定 1 张图片块");
            if (!input.imageConfig) issues.push("图片遮挡卡必须提供 imageConfig");
            break;
        default:
            issues.push(`未知高级卡模式：${String((input as { mode?: string }).mode)}`);
    }
    if ((input.correctOptionIndexes ?? []).some(index => index > 50)) {
        issues.push("correctOptionIndexes 下标超出合理范围");
    }
    return issues;
}

/** 高级卡载荷构造，纯函数（typedConfig 缺省值与原生快捷制卡一致） */
export function buildAdvancedSourcePayload(input: NativeCreateAdvancedInput): Record<string, unknown> {
    const issues = validateAdvancedInput(input);
    const sourceID = String(input.sourceID ?? "").trim();
    if (!sourceID) issues.push("sourceID 不能为空");
    if (issues.length > 0) throw new NativeSourceCreateError("高级卡载荷不合法", issues);

    const isChoice = input.mode === "choiceSingle" || input.mode === "choiceMultiple";
    const payload: Record<string, unknown> = {
        sourceID,
        mode: input.mode,
        blockIDs: uniqueIDs(input.blockIDs),
        reviewSetIDs: uniqueIDs(input.reviewSetIDs ?? []),
        operationID: input.operationID ?? newOpID(),
        createdAt: input.createdAt ?? Date.now(),
    };
    if (input.expectedRevisionID) payload.expectedRevisionID = input.expectedRevisionID;
    if (input.clozeGroups && input.clozeGroups.length > 0) payload.clozeGroups = input.clozeGroups;
    if (input.inlineOcclusions && input.inlineOcclusions.length > 0) payload.inlineOcclusions = input.inlineOcclusions;
    if (input.imageConfig) payload.imageConfig = input.imageConfig;
    if (isChoice) {
        payload.correctOptionIndexes = [...(input.correctOptionIndexes ?? [])];
        payload.randomizeOptions = input.randomizeOptions !== false;
        if (input.distractorQuery) {
            payload.distractorQuery = input.distractorQuery;
            const count = Number(input.dynamicDistractors ?? 3);
            payload.dynamicDistractors = Math.min(50, Math.max(1, Math.floor(Number.isFinite(count) ? count : 3)));
        }
    }
    if (input.mode === "typedAnswer") {
        payload.typedConfig = {
            caseSensitive: input.typedConfig?.caseSensitive ?? false,
            ignoreDiacritics: input.typedConfig?.ignoreDiacritics ?? false,
            fuzzyMaxDistance: input.typedConfig?.fuzzyMaxDistance,
            fuzzyMaxRatio: input.typedConfig?.fuzzyMaxRatio ?? 0.1,
            trimWhitespace: input.typedConfig?.trimWhitespace ?? true,
            collapseWhitespace: input.typedConfig?.collapseWhitespace ?? true,
        };
    }
    return payload;
}

/** 从高级卡创建/更新响应里抽取卡片 ID（内核返回 `cards.created/updated` 或 revision 批） */
export function extractCreatedCardIDs(result: FlashcardV2AdvancedSourceResult | Record<string, unknown> | null | undefined): string[] {
    const out: string[] = [];
    const push = (value: unknown) => {
        const id = String(value ?? "").trim();
        if (id && !out.includes(id)) out.push(id);
    };
    const data = (result ?? {}) as Record<string, any>;
    for (const key of ["created", "updated"] as const) {
        const list = data?.cards?.[key];
        if (Array.isArray(list)) for (const item of list) push(typeof item === "string" ? item : item?.entityID ?? item?.id);
    }
    if (Array.isArray(data?.cardIDs)) for (const id of data.cardIDs) push(id);
    if (Array.isArray(data?.batch?.changes)) {
        for (const change of data.batch.changes) {
            if (change?.revision?.entityType === "card") push(change.revision.entityID);
        }
    }
    return out;
}

/** 原生基础卡创建（单块/多块合并，块内存量卡源直接命中原生接口，不改原文） */
export async function createNativeBasicSource(input: NativeCreateBasicInput): Promise<NativeCreateResult> {
    const payload = buildBasicSourcePayload(input);
    const result = await createBasicFlashcardSource(payload);
    return {
        sourceID: String(payload.sourceID),
        revisionID: String((result as any)?.sourceRevision?.revisionID ?? "") || undefined,
        cardIDs: extractCreatedCardIDs(result as Record<string, unknown>),
    };
}

/** 原生高级卡创建（挖空/选择/多行/打字/有序/遮挡统一入口） */
export async function createNativeAdvancedSource(input: NativeCreateAdvancedInput): Promise<NativeCreateResult> {
    const payload = buildAdvancedSourcePayload(input);
    const result = await createAdvancedFlashcardSource(payload);
    return {
        sourceID: String(payload.sourceID),
        revisionID: String((result as any)?.sourceRevision?.revisionID ?? "") || undefined,
        cardIDs: extractCreatedCardIDs(result as Record<string, unknown>),
    };
}

/**
 * 补入组：原生创建时可直接带 reviewSetIDs，但「已存在的卡加入卡组」必须另走成员关系接口。
 * 失败时抛出，由调用方决定是否回滚卡源。
 */
export async function enrollNativeCardsIntoReviewSets(cardIDs: readonly string[], reviewSetIDs: readonly string[]): Promise<void> {
    const ids = uniqueIDs(cardIDs);
    if (ids.length === 0) return;
    for (const reviewSetID of uniqueIDs(reviewSetIDs)) {
        await setFlashcardReviewSetMemberships({
            operationID: newOpID(),
            reviewSetID,
            cardIDs: ids,
            mode: "include",
            changedAt: Date.now(),
        });
    }
}

/** 已有原生卡源 → 高级卡编辑模式（与内核 `md()` 映射一致，供「编辑原生卡」入口回填） */
export function resolveAdvancedModeForSource(payload: Record<string, unknown> | null | undefined): NativeAdvancedMode {
    if (!payload) return "cloze";
    const sourceType = String(payload.sourceType ?? "");
    const config = (payload.generationConfig ?? {}) as Record<string, unknown>;
    switch (sourceType) {
        case "ordered":
            return payload.modeHint === "orderedCards" ? "orderedCards" : "orderedSingle";
        case "image-occlusion":
            return "imageOcclusion";
        case "choice":
            return config.mode === "multiple" ? "choiceMultiple" : "choiceSingle";
        case "multi-line":
            return config.revealMode === "steps" ? "multiLineSteps" : "multiLineAll";
        case "typed-answer":
            return "typedAnswer";
        default:
            return "cloze";
    }
}

/** 单个块能否直接走基础卡（多块合并优先直调 createBasicSource(blockIDs)，连超级块都免改原文） */
export function canCreateBasicSourceForBlocks(blockIDs: readonly string[]): boolean {
    return uniqueIDs(blockIDs).length > 0;
}

// ---------------------------------------------------------------------------
// 原生「标记复习」切换（cloze / ordered 卡源的 ==高亮== 是卡面唯一事实来源）
// ---------------------------------------------------------------------------

export type NativeMarkReviewMode = "together" | "individual";

export interface NativeMarkReviewPreview {
    confirmation: string;
    kept: number;
    created: number;
    retired: number;
}

/**
 * 切换某块在一个已有卡源里的标记复习模式（cloze / ordered 专用）。
 *
 * 3.9 原生是两阶段：先拿预览（kept/created/retired 三数）给用户确认，再带 confirmation
 * 提交。这里把两段拆成两个函数，UI 才能如实展示影响面，绝不静默改动用户标注。
 */
export async function previewNativeMarkReview(input: {
    sourceID: string;
    blockID: string;
    mode: NativeMarkReviewMode;
    updatedAt?: number;
}): Promise<NativeMarkReviewPreview | null> {
    const sourceID = String(input.sourceID ?? "").trim();
    const blockID = String(input.blockID ?? "").trim();
    if (!sourceID || !blockID) {
        throw new NativeSourceCreateError("标记复习预览缺少 sourceID / blockID");
    }
    if (input.mode !== "together" && input.mode !== "individual") {
        throw new NativeSourceCreateError(`未知标记复习模式：${String(input.mode)}`, ["只支持 together / individual"]);
    }
    const post = (fetchSyncPost as any);
    if (typeof post !== "function") throw new NativeSourceCreateError("当前环境没有内核传输层");
    const resp: any = await post("/api/flashcard/changeMarkReview", {
        sourceID,
        blockID,
        mode: input.mode,
        updatedAt: input.updatedAt ?? Date.now(),
    });
    if (resp?.code !== 0) {
        throw new NativeSourceCreateError(`标记复习预览失败：${resp?.msg ?? resp?.code ?? "unknown"}`);
    }
    const data = resp?.data ?? null;
    if (!data) return null;
    return {
        confirmation: String(data.confirmation ?? ""),
        kept: Number(data.kept ?? 0),
        created: Number(data.created ?? 0),
        retired: Number(data.retired ?? 0),
    };
}

/** 带 confirmation 提交标记复习切换；返回内核是否真的 applied */
export async function applyNativeMarkReview(input: {
    sourceID: string;
    blockID: string;
    mode: NativeMarkReviewMode;
    confirmation: string;
    updatedAt?: number;
}): Promise<boolean> {
    if (!input.confirmation) {
        throw new NativeSourceCreateError("标记复习提交缺少 confirmation（必须先跑预览让用户确认影响面）");
    }
    const post = (fetchSyncPost as any);
    if (typeof post !== "function") throw new NativeSourceCreateError("当前环境没有内核传输层");
    const resp: any = await post("/api/flashcard/changeMarkReview", {
        sourceID: String(input.sourceID ?? "").trim(),
        blockID: String(input.blockID ?? "").trim(),
        mode: input.mode,
        updatedAt: input.updatedAt ?? Date.now(),
        confirmation: input.confirmation,
    });
    if (resp?.code !== 0) {
        throw new NativeSourceCreateError(`标记复习提交失败：${resp?.msg ?? resp?.code ?? "unknown"}`);
    }
    return resp?.data?.applied === true;
}

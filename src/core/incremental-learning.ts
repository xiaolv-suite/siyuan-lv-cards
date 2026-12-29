/**
 * 小驴闪卡 · 渐进学习（Incremental Learning）与两级调度解耦核心规约
 * 
 * 落实 Issue #19 第二期中枢指令：
 * 1. 两套调度引擎物理隔离（Two-Tier Schedulers）：
 *    - 严禁将大段粗糙摘录卡直接扔进 FSRS 遗忘曲线算法；
 *    - 设立轻量级摘录箱与独立轮转队列，不污染原生 FSRS 的 R, S, D 参数；
 * 2. 接收小驴拾遗渐进摘录并保留完整血缘（Extract with Lineage）：
 *    - 自动追加原文反链：`> 来源：((sourceBlockId "原文标题"))`；
 *    - 打上 `custom-lv-card-type: "extract"`、`custom-lv-source-doc`、`custom-lv-source-block`；
 * 3. Dismiss 机制（解散归档生命周期）：
 *    - 提炼出原子卡后一键 Dismiss（或快捷键 Ctrl+D）；
 *    - 打上 `custom-lv-dismissed: "true"`，彻底移出日常复习队列，卡片与反链永久归档；
 * 4. 最小信息过载警示（Quality Guard）：
 *    - 字数 > 250 或挖空 > 3 时温和气泡提示拆分。
 * 5. 真·渐进阅读隔离队列（WO-09 / 闭环 CARDS-003）：
 *    - 粗摘录只进独立队列文件（数据键见 PROGRESSIVE_QUEUE_STORAGE_KEY），
 *      不生成 V2 source、不写任何排期字段、不占到期数；
 *    - 队列按「到期 + 手动优先级 + 来源权重」确定性排序，支持置顶与降权；
 *    - 阅读断点记录块 ID / PDF 页码 / 滚动比例，损坏断点安全回退到开头；
 *    - 只有用户显式确认（可选 AI 精炼）后才生成标准原子卡并保留来源引用。
 */

export const ATTR_LV_CARD_TYPE = "custom-lv-card-type";
export const ATTR_LV_SOURCE_DOC = "custom-lv-source-doc";
export const ATTR_LV_SOURCE_BLOCK = "custom-lv-source-block";
export const ATTR_LV_DISMISSED = "custom-lv-dismissed";

export type LvCardType = "atomic" | "extract";

export interface ExtractEnvelope {
    requestId?: string;
    content: string;
    sourceBlockId: string;
    sourceDocId?: string;
    sourceTitle?: string;
    tags?: string[];
}

export interface ExtractCardMetadata {
    attrs: Record<string, string>;
    markdown: string;
}

/**
 * 判断卡片是否为大段粗加工摘录卡
 */
export function isExtractCard(attrs?: Record<string, string> | null): boolean {
    if (!attrs) return false;
    return attrs[ATTR_LV_CARD_TYPE] === "extract";
}

/**
 * 判断卡片是否已被解散归档（Dismissed）
 */
export function isDismissedCard(attrs?: Record<string, string> | null): boolean {
    if (!attrs) return false;
    return attrs[ATTR_LV_DISMISSED] === "true";
}

/**
 * 判定卡片是否应当绕过内核 FSRS 算法
 * 规则：
 * 1. 任何已 Dismiss 的卡片严禁进入复习排期；
 * 2. 任何粗糙摘录卡（extract）在提炼为原子问答/挖空前，严禁记入 FSRS 稳定性与难度矩阵。
 */
export function shouldBypassFsrs(attrs?: Record<string, string> | null): boolean {
    return isDismissedCard(attrs) || isExtractCard(attrs);
}

/**
 * 生成带原文反链血缘的摘录卡正文与属性
 */
export function buildExtractCard(envelope: ExtractEnvelope): ExtractCardMetadata {
    const rawContent = String(envelope.content ?? "").trim();
    const sourceBlock = String(envelope.sourceBlockId ?? "").trim();
    const sourceTitle = String(envelope.sourceTitle ?? "原文上下文").replace(/["\n\r]/g, " ").trim();

    const backlink = sourceBlock ? `\n\n> 来源：(( ${sourceBlock} "${sourceTitle}" ))` : "";
    const markdown = `${rawContent}${backlink}`.trim();

    const attrs: Record<string, string> = {
        [ATTR_LV_CARD_TYPE]: "extract",
        [ATTR_LV_DISMISSED]: "false",
    };
    if (sourceBlock) attrs[ATTR_LV_SOURCE_BLOCK] = sourceBlock;
    if (envelope.sourceDocId?.trim()) attrs[ATTR_LV_SOURCE_DOC] = envelope.sourceDocId.trim();

    return { attrs, markdown };
}

/**
 * 生成 Dismiss 解散归档属性补丁
 */
export function buildDismissAttrs(): Record<string, string> {
    return {
        [ATTR_LV_DISMISSED]: "true",
    };
}

/**
 * 从普通复习队列中过滤掉已被 Dismiss 的卡片
 */
export function filterDismissedFromQueue<T extends { id?: string; blockID?: string; cardID?: string }>(
    queue: readonly T[],
    dismissedBlockIDs: ReadonlySet<string>,
): T[] {
    return queue.filter(item => {
        const id = item.blockID ?? item.id ?? item.cardID ?? "";
        return !dismissedBlockIDs.has(id);
    });
}

export interface OverloadInspection {
    overloaded: boolean;
    charCount: number;
    clozeCount: number;
    suggestion?: string;
}

export type LearnabilityIssueKind =
    | "overlong"
    | "answer-too-long"
    | "multi-question"
    | "too-many-clozes"
    | "ambiguous-pronoun"
    | "answer-leak";

export interface LearnabilityIssue {
    kind: LearnabilityIssueKind;
    label: string;
    detail: string;
}

export interface CardSplitDraft {
    q: string;
    a: string;
}

export interface LearnabilityInspection {
    overloaded: boolean;
    charCount: number;
    clozeCount: number;
    issues: LearnabilityIssue[];
    suggestion?: string;
    splitDrafts: CardSplitDraft[];
}

const CODE_OR_MATH_BLOCK = /```[\s\S]*?```|`[^`\n]+`|\$\$[\s\S]*?\$\$|\$(?!\{)[^$\n]+\$/g;
const AMBIGUOUS_PRONOUN_HEAD = /^(它|它们|他们|她们|这个|那个|这些|那些|该|上述|其中|此|this|these)\s*[^，。；？?]{0,6}(是|有|的|指|作用|功能|意义|区别|影响|特点)/i;
const GENERIC_SHORT_ANSWERS = new Set(["是", "否", "有", "无", "对", "错", "是的", "不是", "yes", "no", "true", "false"]);

function normalizeForLeak(text: string): string {
    return String(text ?? "")
        .normalize("NFC")
        .toLowerCase()
        .replace(/[\s\p{P}]/gu, "");
}

function splitProseClauses(raw: string): string[] {
    const text = String(raw ?? "").trim();
    if (!text) return [];
    // 先按换行/序号切分，再按分号或连续问句切分（保护代码块与公式内部符号）
    const placeholders: string[] = [];
    const masked = text.replace(CODE_OR_MATH_BLOCK, match => {
        const idx = placeholders.push(match) - 1;
        return `__LV_PROTECTED_${idx}__`;
    });
    const restore = (segment: string) =>
        segment.replace(/__LV_PROTECTED_(\d+)__/g, (_, i) => placeholders[Number(i)] ?? "").trim();

    const byLine = masked
        .split(/\r?\n+/)
        .map(line => line.replace(/^\s*(?:[-*•]|\d+[.)、]|[（(]\d+[)）]|[①②③④⑤⑥⑦⑧⑨⑩])\s*/, "").trim())
        .filter(Boolean);
    if (byLine.length >= 2) {
        return byLine.map(restore).filter(Boolean);
    }

    const bySemicolon = masked
        .split(/[;；]+/)
        .map(part => part.trim())
        .filter(Boolean);
    if (bySemicolon.length >= 2) {
        return bySemicolon.map(restore).filter(Boolean);
    }

    const byQuestion = masked
        .split(/(?<=[?？])\s*/)
        .map(part => part.trim())
        .filter(Boolean);
    if (byQuestion.length >= 2) {
        return byQuestion.map(restore).filter(Boolean);
    }

    return [restore(masked)].filter(Boolean);
}

/**
 * 为复合问答或多挖空卡片生成可一键应用的原子拆卡草案。
 */
export function proposeCardSplits(input: {
    question: string;
    answer?: string;
    template?: "qa" | "cloze" | "superblock" | "whole";
}): CardSplitDraft[] {
    const q = String(input.question ?? "").trim();
    const a = String(input.answer ?? "").trim();

    // 1. 单块多处 ==挖空==：按每处挖空独立生成一张原子挖空卡（其余挖空还原为上下文）
    const clozeMatches = [...q.matchAll(/(?<!=)==(?!=)([\s\S]*?)(?<!=)==(?!=)/g)];
    if (clozeMatches.length >= 2 && !a) {
        return clozeMatches.map((targetMatch, targetIdx) => {
            let currentIdx = 0;
            const singleClozeMd = q.replace(/(?<!=)==(?!=)([\s\S]*?)(?<!=)==(?!=)/g, (_full, inner) => {
                const keepMask = currentIdx === targetIdx;
                currentIdx += 1;
                return keepMask ? `==${inner}==` : String(inner);
            });
            return {
                q: singleClozeMd,
                a: String(targetMatch[1] ?? "").trim(),
            };
        }).filter(draft => draft.q && draft.a);
    }

    // 2. 快速制卡挖空模板：题干含多处 ____，答案以分号/逗号/换行分隔
    const blankParts = q.split("____");
    if (blankParts.length >= 3 && a) {
        const blankCount = blankParts.length - 1;
        const answerParts = a.split(/[;；,，、\r\n]+/).map(s => s.trim()).filter(Boolean);
        return Array.from({ length: blankCount }, (_, targetIdx) => {
            const singleBlankQ = blankParts.reduce((acc, part, idx) => {
                if (idx === 0) return part;
                const fillText = answerParts[idx - 1] ?? a;
                return acc + (idx - 1 === targetIdx ? "____" : fillText) + part;
            }, "");
            return {
                q: singleBlankQ.trim(),
                a: answerParts[targetIdx] ?? a,
            };
        });
    }

    // 3. 问答/超级块：题干或答案可拆分为多个并列子句
    const qClauses = splitProseClauses(q);
    const aClauses = splitProseClauses(a);

    if (qClauses.length >= 2 && aClauses.length === qClauses.length) {
        return qClauses.map((qPart, idx) => ({
            q: qPart,
            a: aClauses[idx],
        }));
    }

    if (qClauses.length >= 2 && a) {
        return qClauses.map((qPart, idx) => ({
            q: qPart,
            a: aClauses[idx] ?? a,
        }));
    }

    if (q && aClauses.length >= 2 && (a.length > 80 || aClauses.length >= 3)) {
        const baseQ = q.replace(/[?？:：]+$/, "").trim();
        return aClauses.map((aPart, idx) => {
            const kvMatch = aPart.match(/^([^：:]{2,18})[：:]\s*(.+)$/);
            if (kvMatch) {
                return {
                    q: `${baseQ} —— ${kvMatch[1].trim()}？`,
                    a: kvMatch[2].trim(),
                };
            }
            return {
                q: `${baseQ}（要点 ${idx + 1}）？`,
                a: aPart,
            };
        });
    }

    return [];
}

/**
 * 入组前可学性软检查（C1）：
 * 检测内容过长、答案过长、单卡多问、挖空过多、指代不明与答案泄漏，并生成一键拆卡建议。
 * 属于软提醒（advisory），不阻断合法的专业公式、代码或多段卡片入组。
 */
export function inspectCardLearnability(input: {
    question: string;
    answer?: string;
    template?: "qa" | "cloze" | "superblock" | "whole";
}): LearnabilityInspection {
    const q = String(input.question ?? "").trim();
    const a = String(input.answer ?? "").trim();
    const combined = a ? `${q} ${a}` : q;

    const cleanedText = combined
        .replace(/>\s*来源：\(\([^\)]+\)\)/g, " ")
        .replace(/==([\s\S]*?)==/g, "$1")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, "");

    const charCount = cleanedText.length;
    const markedClozes = [...combined.matchAll(/==([\s\S]*?)==/g)];
    const blankPlaceholders = [...q.matchAll(/____/g)];
    const clozeCount = markedClozes.length > 0 ? markedClozes.length : blankPlaceholders.length;

    const issues: LearnabilityIssue[] = [];

    if (charCount > 250) {
        issues.push({
            kind: "overlong",
            label: "内容过长",
            detail: `当前共 ${charCount} 字（建议单卡 ≤ 250 字）`,
        });
    }

    const cleanAnswerLen = a.replace(CODE_OR_MATH_BLOCK, " ").replace(/\s+/g, "").length;
    const longestClozeLen = markedClozes.reduce((max, m) => Math.max(max, String(m[1] ?? "").trim().length), 0);
    if (cleanAnswerLen > 120 || longestClozeLen > 120) {
        const len = Math.max(cleanAnswerLen, longestClozeLen);
        issues.push({
            kind: "answer-too-long",
            label: "答案过长",
            detail: `单处答案达 ${len} 字，复习时难以完整回忆，建议提炼关键词或拆卡`,
        });
    }

    if (clozeCount > 3) {
        issues.push({
            kind: "too-many-clozes",
            label: "挖空过多",
            detail: `包含 ${clozeCount} 处挖空（建议单卡 ≤ 3 处）`,
        });
    }

    const qProse = q.replace(CODE_OR_MATH_BLOCK, " ").replace(/(?<!=)==(?!=)[\s\S]*?(?<!=)==(?!=)/g, " ").trim();
    const questionMarks = qProse.match(/[?？]/g)?.length ?? 0;
    const hasSemicolonMulti = /[;；]/.test(qProse);
    if (questionMarks >= 2 || hasSemicolonMulti) {
        issues.push({
            kind: "multi-question",
            label: "单卡多问",
            detail: questionMarks >= 2
                ? `题干含 ${questionMarks} 个问号，建议一卡只问一件事`
                : "题干含分号并列子句，建议拆分为独立原子卡",
        });
    }

    if (AMBIGUOUS_PRONOUN_HEAD.test(qProse)) {
        issues.push({
            kind: "ambiguous-pronoun",
            label: "指代不明",
            detail: "题干以「它/这个/上述」等代词开头，脱离原文档复习时可能丢失上下文",
        });
    }

    if (a) {
        const qWithoutBlank = normalizeForLeak(q.replace(/____/g, " ").replace(/(?<!=)==(?!=)[\s\S]*?(?<!=)==(?!=)/g, " "));
        const aNorm = normalizeForLeak(a);
        if (aNorm.length >= 2 && !GENERIC_SHORT_ANSWERS.has(aNorm) && qWithoutBlank.includes(aNorm)) {
            issues.push({
                kind: "answer-leak",
                label: "答案泄漏",
                detail: "题干中已直接出现答案文本，正面会提前剧透",
            });
        }
    }

    const splitDrafts = proposeCardSplits(input);
    const overloaded = issues.length > 0;
    let suggestion: string | undefined;
    if (overloaded) {
        const summary = issues.map(i => `${i.label}（${i.detail}）`).join("；");
        suggestion = `💡 可学性提示：${summary}。建议坚守最小信息原则，拆分为原子卡或提炼核心问答。`;
    }

    return {
        overloaded,
        charCount,
        clozeCount,
        issues,
        suggestion,
        splitDrafts,
    };
}

/**
 * 最小信息原则检查（Minimum Information Principle / Quality Guard）
 * 规约：
 * 1. 纯正文字符数 > 250；
 * 2. 挖空数 > 3；
 * 命中任一条件即触发温和气泡建议。
 */
export function checkMinimumInformationPrinciple(markdown: string): OverloadInspection {
    const raw = String(markdown ?? "");
    // 清理 markdown 标记与反链引用计算纯字符数
    const cleanedText = raw
        .replace(/>\s*来源：\(\([^\)]+\)\)/g, " ")
        .replace(/(?<!=)==(?!=)([\s\S]*?)(?<!=)==(?!=)/g, "$1")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, "");

    const charCount = cleanedText.length;
    const clozeMatches = [...raw.matchAll(/(?<!=)==(?!=)([\s\S]*?)(?<!=)==(?!=)/g)];
    const blankMatches = [...raw.matchAll(/____/g)];
    const clozeCount = clozeMatches.length > 0 ? clozeMatches.length : blankMatches.length;

    const isCharOver = charCount > 250;
    const isClozeOver = clozeCount > 3;

    if (isCharOver || isClozeOver) {
        let reason = "";
        if (isCharOver && isClozeOver) {
            reason = `此卡信息量较大（${charCount} 字 / ${clozeCount} 处挖空）`;
        } else if (isCharOver) {
            reason = `此卡内容较长（${charCount} 字）`;
        } else {
            reason = `此卡挖空过多（${clozeCount} 处挖空）`;
        }
        return {
            overloaded: true,
            charCount,
            clozeCount,
            suggestion: `💡 ${reason}，建议坚守最小信息原则，拆分为原子卡或提炼核心问答。`,
        };
    }

    return {
        overloaded: false,
        charCount,
        clozeCount,
    };
}

/* =========================================================================
 * 真·渐进阅读隔离队列（WO-09）
 *
 * 三层铁律：
 * 1) 物理隔离：队列只落 PROGRESSIVE_QUEUE_STORAGE_KEY / PROGRESSIVE_POSITION_STORAGE_KEY
 *    两个独立数据文件，与 FSRS（review log / V2 source / due 队列）没有任何共享键；
 *    粗摘录在确认前零排期字段、零 V2 source、零到期数。
 * 2) 可复现排序：权重是纯函数（到期天数 + 手动优先级 + 来源权重 + 置顶/降权），
 *    同权重按 createdAt、id 升序兜底，保证任意机器、任意次运行顺序一致。
 * 3) 人工闸门：promoteProgressiveExtract 必须显式 confirmedByUser，绝不自动转入 FSRS。
 * ========================================================================= */

/** 渐进阅读队列（粗摘录）独立数据键：与 FSRS 存储物理分离 */
export const PROGRESSIVE_QUEUE_STORAGE_KEY = "incremental-reading-queue.json";
/** 阅读断点独立数据键：只存块 ID / PDF 页码 / 滚动比例 */
export const PROGRESSIVE_POSITION_STORAGE_KEY = "incremental-reading-positions.json";
export const PROGRESSIVE_QUEUE_VERSION = 1 as const;

/** 渐进状态标记（只出现在「已确认/已转卡」的原子卡上，粗摘录本身没有块） */
export const ATTR_LV_PROGRESSIVE_STATE = "custom-lv-progressive-state";
export const ATTR_LV_PROGRESSIVE_ID = "custom-lv-progressive-id";
export const ATTR_LV_SOURCE_REF = "custom-lv-source-ref";

export type ProgressiveExtractSource = "glean" | "inbox" | "document-review" | "manual";
export type ProgressiveExtractStatus = "rough" | "confirmed" | "promoted" | "dismissed";
export type ReadingPositionKind = "scroll" | "pdf" | "block";

export const PROGRESSIVE_EXTRACT_SOURCES: readonly ProgressiveExtractSource[] = [
    "glean",
    "inbox",
    "document-review",
    "manual",
];
export const PROGRESSIVE_EXTRACT_STATUSES: readonly ProgressiveExtractStatus[] = [
    "rough",
    "confirmed",
    "promoted",
    "dismissed",
];
export const READING_POSITION_KINDS: readonly ReadingPositionKind[] = ["scroll", "pdf", "block"];

/** 来源权重：拾遗/文档温故摘录天然更值得先读，手工临时摘录最低 */
export const PROGRESSIVE_SOURCE_WEIGHT: Record<ProgressiveExtractSource, number> = {
    "document-review": 1.2,
    glean: 1.1,
    inbox: 1,
    manual: 0.9,
};

const PROGRESSIVE_WEIGHT_PINNED = 1000;
const PROGRESSIVE_WEIGHT_DEMOTED = -1000;
const PROGRESSIVE_WEIGHT_PRIORITY_STEP = 10;
const PROGRESSIVE_WEIGHT_SOURCE_STEP = 5;
const PROGRESSIVE_WEIGHT_OVERDUE_DAY = 2;
const PROGRESSIVE_OVERDUE_CAP_DAYS = 30;
const PROGRESSIVE_PRIORITY_LIMIT = 5;
const PROGRESSIVE_DAY_MS = 86_400_000;
const BLOCK_ID_PATTERN = /^[0-9a-zA-Z-]{1,64}$/;

export interface ProgressiveExtract {
    id: string;
    /** 拾遗/按钮请求的幂等键：同一 requestId 只入队一次 */
    requestId?: string;
    content: string;
    source: ProgressiveExtractSource;
    status: ProgressiveExtractStatus;
    tags: string[];
    /** 手动优先级 -5 ~ 5（0 为默认），权重 = 优先级 × 10 */
    manualPriority: number;
    /** 来源权重系数，默认取 PROGRESSIVE_SOURCE_WEIGHT */
    sourceWeight: number;
    pinned: boolean;
    demoted: boolean;
    /** 本条目「该读了」的时间戳；早于 now 即视为过期可读 */
    dueAt: number;
    createdAt: number;
    updatedAt: number;
    sourceBlockId?: string;
    sourceDocId?: string;
    sourceTitle?: string;
    promotedCardId?: string;
    promotedAt?: number;
}

export interface ProgressiveQueueData {
    version: typeof PROGRESSIVE_QUEUE_VERSION;
    extracts: ProgressiveExtract[];
}

/** 入队种子：来自拾遗事件、收件箱选中材料或文档温故摘录 */
export interface ProgressiveIngestSeed {
    content: string;
    source?: ProgressiveExtractSource;
    requestId?: string;
    sourceBlockId?: string;
    sourceDocId?: string;
    sourceTitle?: string;
    tags?: string[];
    dueAt?: number;
    manualPriority?: number;
    sourceWeight?: number;
}

export interface ProgressiveIngestReceipt {
    ok: boolean;
    kind: "extract";
    /** 粗摘录入队永不计入 FSRS，也不生成 V2 source */
    enrolled: false;
    fsrsWrites: 0;
    queueId?: string;
    duplicate?: boolean;
    code?: "empty" | "request-conflict";
    message?: string;
}

export interface ProgressiveIngestResult {
    queue: ProgressiveQueueData;
    extract: ProgressiveExtract | null;
    accepted: boolean;
    duplicate: boolean;
    receipt: ProgressiveIngestReceipt;
}

export interface ProgressiveQueueEntry {
    extract: ProgressiveExtract;
    weight: number;
    overdueDays: number;
}

export interface ProgressiveQueueStats {
    rough: number;
    confirmed: number;
    dueNow: number;
    pinned: number;
}

export interface ReadingPosition {
    docId: string;
    kind: ReadingPositionKind;
    /** 0 ~ 1，0 = 开头；损坏值一律判为不可恢复 */
    scrollRatio: number;
    blockId?: string;
    page?: number;
    totalPages?: number;
    updatedAt: number;
}

export interface ReadingPositionData {
    version: typeof PROGRESSIVE_QUEUE_VERSION;
    positions: Record<string, ReadingPosition>;
}

export interface ReadingPositionInput {
    docId: string;
    kind?: ReadingPositionKind;
    scrollRatio?: number;
    blockId?: string;
    page?: number;
    totalPages?: number;
}

export type ReadingPositionParse =
    | { ok: true; position: ReadingPosition }
    | { ok: false; reason: "missing" | "corrupt" };

export interface ReadingResumePlan {
    docId: string;
    mode: "start" | "scroll" | "block" | "page";
    kind: ReadingPositionKind;
    scrollRatio: number;
    blockId?: string;
    page?: number;
    /** 断点缺失或损坏时为 true（UI 应提示「已从开头继续」） */
    degraded: boolean;
    reason?: "missing" | "corrupt";
}

export interface ProgressivePromotionPlan {
    markdown: string;
    attrs: Record<string, string>;
    /** 标准思源块引用：(( blockId "title" )) */
    sourceRef: string;
}

export type ProgressivePromotionResult =
    | { ok: true; plan: ProgressivePromotionPlan }
    | { ok: false; code: "missing-extract" | "not-confirmed" | "empty-content" | "already-promoted"; message: string };

export function emptyProgressiveQueue(): ProgressiveQueueData {
    return { version: PROGRESSIVE_QUEUE_VERSION, extracts: [] };
}

export function emptyReadingPositions(): ReadingPositionData {
    return { version: PROGRESSIVE_QUEUE_VERSION, positions: {} };
}

function nonEmptyString(value: unknown, max = 2000): string {
    return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function normalizedTags(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const raw of value) {
        const tag = nonEmptyString(raw, 40).replace(/[\s,，]+/g, "-").replace(/^-+|-+$/g, "");
        if (!tag || seen.has(tag)) continue;
        seen.add(tag);
        tags.push(tag);
    }
    return tags;
}

/** 确定性短哈希（FNV-1a 双通道），与 external-card-intake 的 intakeIdentity 同族 */
function stableHash(parts: readonly string[]): string {
    const value = parts.join("\u0000");
    let a = 2166136261;
    let b = 3335557771;
    for (const char of value) {
        const n = char.codePointAt(0) ?? 0;
        a = Math.imul(a ^ n, 16777619);
        b = Math.imul(b ^ n, 2246822519);
    }
    return `${value.length.toString(36)}-${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
}

/** 队列条目标识：有 requestId 用请求键（幂等），否则用内容指纹（同一摘录重复入队自动合并） */
export function progressiveExtractId(
    seed: Pick<ProgressiveIngestSeed, "content" | "requestId" | "source" | "sourceBlockId" | "sourceDocId">,
): string {
    const requestId = nonEmptyString(seed.requestId, 200);
    if (requestId) return `req-${stableHash([requestId])}`;
    return `ext-${stableHash([
        String(seed.source ?? "manual"),
        String(seed.sourceDocId ?? ""),
        String(seed.sourceBlockId ?? ""),
        String(seed.content ?? "").trim(),
    ])}`;
}

function normalizeProgressiveExtract(raw: unknown): ProgressiveExtract | null {
    if (!raw || typeof raw !== "object") return null;
    const source = raw as Partial<ProgressiveExtract>;
    const content = String(source.content ?? "").trim();
    if (!content) return null;
    const kind: ProgressiveExtractSource = PROGRESSIVE_EXTRACT_SOURCES.includes(source.source as ProgressiveExtractSource)
        ? (source.source as ProgressiveExtractSource)
        : "manual";
    const createdAt = Number.isFinite(Number(source.createdAt)) ? Number(source.createdAt) : 0;
    const updatedAt = Number.isFinite(Number(source.updatedAt)) ? Number(source.updatedAt) : createdAt;
    const id = nonEmptyString(source.id, 80) || progressiveExtractId({ content, requestId: source.requestId, source: kind });
    return {
        id,
        content,
        source: kind,
        status: PROGRESSIVE_EXTRACT_STATUSES.includes(source.status as ProgressiveExtractStatus)
            ? (source.status as ProgressiveExtractStatus)
            : "rough",
        tags: normalizedTags(source.tags),
        manualPriority: Math.round(clampNumber(source.manualPriority, -PROGRESSIVE_PRIORITY_LIMIT, PROGRESSIVE_PRIORITY_LIMIT, 0)),
        sourceWeight: Math.round(clampNumber(source.sourceWeight, 0.1, 3, PROGRESSIVE_SOURCE_WEIGHT[kind]) * 100) / 100,
        pinned: source.pinned === true,
        demoted: source.demoted === true,
        dueAt: Number.isFinite(Number(source.dueAt)) ? Number(source.dueAt) : createdAt,
        createdAt,
        updatedAt,
        ...(nonEmptyString(source.requestId, 200) ? { requestId: nonEmptyString(source.requestId, 200) } : {}),
        ...(nonEmptyString(source.sourceBlockId, 80) ? { sourceBlockId: nonEmptyString(source.sourceBlockId, 80) } : {}),
        ...(nonEmptyString(source.sourceDocId, 80) ? { sourceDocId: nonEmptyString(source.sourceDocId, 80) } : {}),
        ...(nonEmptyString(source.sourceTitle, 300) ? { sourceTitle: nonEmptyString(source.sourceTitle, 300) } : {}),
        ...(nonEmptyString(source.promotedCardId, 80) ? { promotedCardId: nonEmptyString(source.promotedCardId, 80) } : {}),
        ...(Number.isFinite(Number(source.promotedAt)) ? { promotedAt: Number(source.promotedAt) } : {}),
    };
}

/** 白名单清洗：丢弃损坏条目、按 id 与 requestId 去重，其余原样保序 */
export function normalizeProgressiveQueue(raw: unknown): ProgressiveQueueData {
    const extracts = (raw as { extracts?: unknown })?.extracts;
    if (!Array.isArray(extracts)) return emptyProgressiveQueue();
    const seenIds = new Set<string>();
    const seenRequests = new Set<string>();
    const items: ProgressiveExtract[] = [];
    for (const candidate of extracts) {
        const item = normalizeProgressiveExtract(candidate);
        if (!item) continue;
        if (seenIds.has(item.id)) continue;
        if (item.requestId && seenRequests.has(item.requestId)) continue;
        seenIds.add(item.id);
        if (item.requestId) seenRequests.add(item.requestId);
        items.push(item);
    }
    return { version: PROGRESSIVE_QUEUE_VERSION, extracts: items };
}

export function findProgressiveExtract(data: ProgressiveQueueData, id: string): ProgressiveExtract | null {
    const key = nonEmptyString(id, 80);
    if (!key) return null;
    return data.extracts.find(item => item.id === key) ?? null;
}

export function countOverdueDays(dueAt: number, now: number): number {
    const diff = Number(now) - Number(dueAt);
    if (!Number.isFinite(diff) || diff <= 0) return 0;
    return Math.min(PROGRESSIVE_OVERDUE_CAP_DAYS, Math.floor(diff / PROGRESSIVE_DAY_MS));
}

/**
 * 队列权重（纯函数，可复现）：
 * 置顶 +1000 / 降权 -1000 / 手动优先级 ±5 → ±50 / 来源权重 ×5 / 过期每天 +2（封顶 30 天）。
 */
export function computeProgressiveWeight(extract: ProgressiveExtract, now: number = Date.now()): number {
    const overdueDays = countOverdueDays(extract.dueAt, now);
    const raw = (extract.pinned ? PROGRESSIVE_WEIGHT_PINNED : 0)
        + (extract.demoted ? PROGRESSIVE_WEIGHT_DEMOTED : 0)
        + extract.manualPriority * PROGRESSIVE_WEIGHT_PRIORITY_STEP
        + extract.sourceWeight * PROGRESSIVE_WEIGHT_SOURCE_STEP
        + overdueDays * PROGRESSIVE_WEIGHT_OVERDUE_DAY;
    return Math.round(raw * 100) / 100;
}

/**
 * 排序：权重降序 → createdAt 升序 → id 升序（三级兜底保证任何机器结果一致）。
 * 已转卡（promoted）与已移出（dismissed）不再参与轮转。
 */
export function rankProgressiveQueue(
    extracts: readonly ProgressiveExtract[],
    now: number = Date.now(),
): ProgressiveQueueEntry[] {
    const entries: ProgressiveQueueEntry[] = [];
    for (const extract of extracts) {
        if (extract.status === "promoted" || extract.status === "dismissed") continue;
        entries.push({ extract, weight: computeProgressiveWeight(extract, now), overdueDays: countOverdueDays(extract.dueAt, now) });
    }
    entries.sort((left, right) => {
        if (right.weight !== left.weight) return right.weight - left.weight;
        if (left.extract.createdAt !== right.extract.createdAt) return left.extract.createdAt - right.extract.createdAt;
        if (left.extract.id === right.extract.id) return 0;
        return left.extract.id < right.extract.id ? -1 : 1;
    });
    return entries;
}

export function progressiveQueueStats(data: ProgressiveQueueData, now: number = Date.now()): ProgressiveQueueStats {
    const stats: ProgressiveQueueStats = { rough: 0, confirmed: 0, dueNow: 0, pinned: 0 };
    for (const extract of data.extracts) {
        if (extract.status === "rough") stats.rough++;
        if (extract.status === "confirmed") stats.confirmed++;
        if (extract.pinned && extract.status !== "promoted" && extract.status !== "dismissed") stats.pinned++;
        if ((extract.status === "rough" || extract.status === "confirmed") && extract.dueAt <= now) stats.dueNow++;
    }
    return stats;
}

function resolveSourceWeight(seed: ProgressiveIngestSeed, source: ProgressiveExtractSource): number {
    if (Number.isFinite(Number(seed.sourceWeight))) {
        return Math.round(clampNumber(seed.sourceWeight, 0.1, 3, PROGRESSIVE_SOURCE_WEIGHT[source]) * 100) / 100;
    }
    return PROGRESSIVE_SOURCE_WEIGHT[source];
}

/**
 * 粗摘录入队（0 写入 FSRS）：
 * - 同一 requestId 重复投递 → 幂等回执（duplicate=true），不产生第二条；
 * - 同一 requestId 但内容不同 → request-conflict，绝不覆盖；
 * - 同一来源块 + 同一内容重复投递 → 合并到首条（幂等）；
 * - 入队过程不产生任何 due/排期/V2 source 字段。
 */
export function ingestProgressiveExtract(
    data: ProgressiveQueueData,
    seed: ProgressiveIngestSeed,
    now: number = Date.now(),
): ProgressiveIngestResult {
    const content = String(seed.content ?? "").trim();
    if (!content) {
        return {
            queue: data,
            extract: null,
            accepted: false,
            duplicate: false,
            receipt: { ok: false, code: "empty", message: "摘录内容为空", kind: "extract", enrolled: false, fsrsWrites: 0 },
        };
    }
    const source: ProgressiveExtractSource = PROGRESSIVE_EXTRACT_SOURCES.includes(seed.source as ProgressiveExtractSource)
        ? (seed.source as ProgressiveExtractSource)
        : "manual";
    const requestId = nonEmptyString(seed.requestId, 200);
    const id = progressiveExtractId({ content, requestId, source, sourceBlockId: seed.sourceBlockId, sourceDocId: seed.sourceDocId });

    const byRequest = requestId ? data.extracts.find(item => item.requestId === requestId) : undefined;
    if (byRequest) {
        if (byRequest.content.trim() !== content) {
            return {
                queue: data,
                extract: byRequest,
                accepted: false,
                duplicate: false,
                receipt: {
                    ok: false,
                    code: "request-conflict",
                    message: "同一 requestId 已对应另一条摘录，未覆盖原记录",
                    queueId: byRequest.id,
                    kind: "extract",
                    enrolled: false,
                    fsrsWrites: 0,
                },
            };
        }
        return {
            queue: data,
            extract: byRequest,
            accepted: false,
            duplicate: true,
            receipt: { ok: true, queueId: byRequest.id, duplicate: true, kind: "extract", enrolled: false, fsrsWrites: 0 },
        };
    }

    const existing = data.extracts.find(item => item.id === id);
    if (existing) {
        return {
            queue: data,
            extract: existing,
            accepted: false,
            duplicate: true,
            receipt: { ok: true, queueId: existing.id, duplicate: true, kind: "extract", enrolled: false, fsrsWrites: 0 },
        };
    }

    const extract: ProgressiveExtract = {
        id,
        content,
        source,
        status: "rough",
        tags: normalizedTags(seed.tags),
        manualPriority: Math.round(clampNumber(seed.manualPriority, -PROGRESSIVE_PRIORITY_LIMIT, PROGRESSIVE_PRIORITY_LIMIT, 0)),
        sourceWeight: resolveSourceWeight(seed, source),
        pinned: false,
        demoted: false,
        dueAt: Number.isFinite(Number(seed.dueAt)) ? Number(seed.dueAt) : now,
        createdAt: now,
        updatedAt: now,
        ...(requestId ? { requestId } : {}),
        ...(nonEmptyString(seed.sourceBlockId, 80) ? { sourceBlockId: nonEmptyString(seed.sourceBlockId, 80) } : {}),
        ...(nonEmptyString(seed.sourceDocId, 80) ? { sourceDocId: nonEmptyString(seed.sourceDocId, 80) } : {}),
        ...(nonEmptyString(seed.sourceTitle, 300) ? { sourceTitle: nonEmptyString(seed.sourceTitle, 300) } : {}),
    };
    data.extracts.push(extract);
    return {
        queue: data,
        extract,
        accepted: true,
        duplicate: false,
        receipt: { ok: true, queueId: extract.id, duplicate: false, kind: "extract", enrolled: false, fsrsWrites: 0 },
    };
}

function mutateExtract(
    data: ProgressiveQueueData,
    id: string,
    now: number,
    patch: (extract: ProgressiveExtract) => boolean,
): boolean {
    const extract = findProgressiveExtract(data, id);
    if (!extract) return false;
    const changed = patch(extract);
    if (changed) extract.updatedAt = now;
    return changed;
}

export function setProgressivePinned(data: ProgressiveQueueData, id: string, pinned: boolean, now: number = Date.now()): boolean {
    return mutateExtract(data, id, now, extract => {
        if (extract.pinned === (pinned === true)) return false;
        extract.pinned = pinned === true;
        if (extract.pinned) extract.demoted = false;
        return true;
    });
}

export function setProgressiveDemoted(data: ProgressiveQueueData, id: string, demoted: boolean, now: number = Date.now()): boolean {
    return mutateExtract(data, id, now, extract => {
        if (extract.demoted === (demoted === true)) return false;
        extract.demoted = demoted === true;
        if (extract.demoted) extract.pinned = false;
        return true;
    });
}

export function setProgressivePriority(data: ProgressiveQueueData, id: string, priority: number, now: number = Date.now()): boolean {
    const next = Math.round(clampNumber(priority, -PROGRESSIVE_PRIORITY_LIMIT, PROGRESSIVE_PRIORITY_LIMIT, 0));
    return mutateExtract(data, id, now, extract => {
        if (extract.manualPriority === next) return false;
        extract.manualPriority = next;
        return true;
    });
}

/** 用户确认可转卡：仍然 0 写入 FSRS，只是解锁「精炼/转卡」按钮 */
export function confirmProgressiveExtract(data: ProgressiveQueueData, id: string, now: number = Date.now()): boolean {
    return mutateExtract(data, id, now, extract => {
        if (extract.status !== "rough") return false;
        extract.status = "confirmed";
        return true;
    });
}

export function dismissProgressiveExtract(data: ProgressiveQueueData, id: string, now: number = Date.now()): boolean {
    return mutateExtract(data, id, now, extract => {
        if (extract.status === "dismissed" || extract.status === "promoted") return false;
        extract.status = "dismissed";
        return true;
    });
}

export function restoreProgressiveExtract(data: ProgressiveQueueData, id: string, now: number = Date.now()): boolean {
    return mutateExtract(data, id, now, extract => {
        if (extract.status !== "dismissed") return false;
        extract.status = "rough";
        return true;
    });
}

/** 转卡成功回写：记录生成的原子卡块 ID，队列条目退出轮转 */
export function markProgressivePromoted(
    data: ProgressiveQueueData,
    id: string,
    cardBlockId: string,
    now: number = Date.now(),
): boolean {
    return mutateExtract(data, id, now, extract => {
        extract.status = "promoted";
        extract.promotedCardId = nonEmptyString(cardBlockId, 80) || undefined;
        extract.promotedAt = now;
        return true;
    });
}

function buildSourceRef(extract: ProgressiveExtract): string {
    const blockId = nonEmptyString(extract.sourceBlockId, 80);
    if (!blockId) return "";
    const title = nonEmptyString(extract.sourceTitle, 300) || "原文上下文";
    return `(( ${blockId} "${title.replace(/["\r\n]/g, " ")}" ))`;
}

/**
 * 生成标准原子卡的入组契约（Markdown + 块属性）。调用方负责真正建块并走 V2 双轨入组。
 * 铁律：未显式 confirmedByUser 一律拒绝；内容为空拒绝；已转卡拒绝重复转入。
 * 产出不含任何 FSRS 排期字段（due/stability/difficulty/reps/lapses），排期只由内核在入组后生成。
 */
export function promoteProgressiveExtract(
    extract: ProgressiveExtract | null | undefined,
    options: { confirmedByUser: boolean; refinedContent?: string },
): ProgressivePromotionResult {
    if (!extract) {
        return { ok: false, code: "missing-extract", message: "队列条目不存在" };
    }
    if (options?.confirmedByUser !== true) {
        return { ok: false, code: "not-confirmed", message: "需要用户确认后才允许转入 FSRS" };
    }
    if (extract.status === "promoted") {
        return { ok: false, code: "already-promoted", message: "该摘录已生成标准卡" };
    }
    const content = String(options.refinedContent ?? extract.content ?? "").trim();
    if (!content) {
        return { ok: false, code: "empty-content", message: "摘录内容为空，无法生成标准卡" };
    }
    const sourceRef = buildSourceRef(extract);
    const markdown = sourceRef ? `${content}\n\n> 来源：${sourceRef}` : content;
    // 卡型不在这里硬编码：正文带 ==挖空== 自然成为挖空卡，问答/属性卡由精炼侧给出。
    // 这里只补「渐进来源 + 血缘」标记，排期与卡型仍由内核/V2 管线决定。
    const attrs: Record<string, string> = {
        [ATTR_LV_DISMISSED]: "false",
        [ATTR_LV_PROGRESSIVE_STATE]: "promoted",
        [ATTR_LV_PROGRESSIVE_ID]: extract.id,
    };
    if (extract.sourceBlockId) attrs[ATTR_LV_SOURCE_BLOCK] = extract.sourceBlockId;
    if (extract.sourceDocId) attrs[ATTR_LV_SOURCE_DOC] = extract.sourceDocId;
    if (sourceRef) attrs[ATTR_LV_SOURCE_REF] = sourceRef;
    return { ok: true, plan: { markdown, attrs, sourceRef } };
}

const FSRS_LEAK_PATTERNS = [
    /^custom-riff-(?:due|stability|difficulty|reps|lapses|elapsed|state|interval|last-review)/i,
    /^custom-lv-(?:due|stability|difficulty|reps|lapses|interval|last-review)/i,
    /fsrs/i,
    /^custom-v2-/i,
];

/** 排期字段探测器：返回命中 FSRS/V2 排期语义的属性键（应为空数组） */
export function progressiveFsrsLeaks(attrs?: Record<string, string | null | undefined> | null): string[] {
    if (!attrs) return [];
    return Object.keys(attrs).filter(key => FSRS_LEAK_PATTERNS.some(pattern => pattern.test(key))).sort();
}

/* ---------------- 阅读断点（滚动 / PDF 页码 / 块锚点） ---------------- */

export function isBlockIdLike(value: unknown): value is string {
    return typeof value === "string" && BLOCK_ID_PATTERN.test(value.trim());
}

function parsePositiveInt(value: unknown): number | null {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    const int = Math.floor(n);
    return int > 0 ? int : null;
}

/**
 * 断点解析：区分「没有断点」（missing）与「断点损坏」（corrupt）。
 * 损坏定义：缺 docId、kind 非法、滚动比例非数字/越界、PDF 页码缺失或超过总页数、
 * 块锚点 ID 非法。损坏一律由 resolveReadingResume 回退到开头。
 */
export function parseReadingPosition(raw: unknown): ReadingPositionParse {
    if (raw == null) return { ok: false, reason: "missing" };
    if (typeof raw !== "object") return { ok: false, reason: "corrupt" };
    const source = raw as Partial<ReadingPosition>;
    const docId = nonEmptyString(source.docId, 80);
    if (!docId) return { ok: false, reason: "corrupt" };
    const kind = source.kind as ReadingPositionKind;
    if (!READING_POSITION_KINDS.includes(kind)) return { ok: false, reason: "corrupt" };

    const ratioNumber = Number(source.scrollRatio);
    if (!Number.isFinite(ratioNumber) || ratioNumber < 0 || ratioNumber > 1) {
        return { ok: false, reason: "corrupt" };
    }

    const position: ReadingPosition = {
        docId,
        kind,
        scrollRatio: Math.round(ratioNumber * 10_000) / 10_000,
        updatedAt: Number.isFinite(Number(source.updatedAt)) ? Number(source.updatedAt) : 0,
    };

    if (kind === "pdf") {
        const page = parsePositiveInt(source.page);
        if (page === null) return { ok: false, reason: "corrupt" };
        const totalPages = parsePositiveInt(source.totalPages);
        if (totalPages !== null && page > totalPages) return { ok: false, reason: "corrupt" };
        position.page = page;
        if (totalPages !== null) position.totalPages = totalPages;
    }

    if (kind === "block") {
        if (!isBlockIdLike(source.blockId)) return { ok: false, reason: "corrupt" };
        position.blockId = String(source.blockId).trim();
    } else if (isBlockIdLike(source.blockId)) {
        position.blockId = String(source.blockId).trim();
    }

    return { ok: true, position };
}

export function normalizeReadingPositions(raw: unknown): ReadingPositionData {
    const positions = (raw as { positions?: unknown })?.positions;
    if (!positions || typeof positions !== "object") return emptyReadingPositions();
    const next: Record<string, ReadingPosition> = {};
    for (const [key, value] of Object.entries(positions as Record<string, unknown>)) {
        const parsed = parseReadingPosition(value);
        if (!parsed.ok) continue;
        next[parsed.position.docId || key] = parsed.position;
    }
    return { version: PROGRESSIVE_QUEUE_VERSION, positions: next };
}

export function getReadingPosition(data: ReadingPositionData, docId: string): ReadingPosition | null {
    const key = nonEmptyString(docId, 80);
    if (!key) return null;
    const parsed = parseReadingPosition(data.positions[key]);
    return parsed.ok ? parsed.position : null;
}

/**
 * 保存断点：滚动比例截断到 0~1；PDF 页码取正整数；块锚点 ID 非法时退化为滚动断点。
 * 损坏输入返回 null（不写入），避免把坏值持久化后污染下一次恢复。
 */
export function saveReadingPosition(
    data: ReadingPositionData,
    input: ReadingPositionInput,
    now: number = Date.now(),
): ReadingPosition | null {
    const docId = nonEmptyString(input?.docId, 80);
    if (!docId) return null;
    const ratio = Number(input.scrollRatio ?? 0);
    if (!Number.isFinite(ratio)) return null;

    const requestedKind = READING_POSITION_KINDS.includes(input.kind as ReadingPositionKind)
        ? (input.kind as ReadingPositionKind)
        : "scroll";
    const rawPage = parsePositiveInt(input.page);
    const totalPages = parsePositiveInt(input.totalPages);
    // 写入侧就与读取侧对齐：页码不得超过总页数，否则读回时会被判为损坏断点
    const page = rawPage !== null && totalPages !== null ? Math.min(rawPage, totalPages) : rawPage;
    const blockId = isBlockIdLike(input.blockId) ? String(input.blockId).trim() : "";

    let kind: ReadingPositionKind = requestedKind;
    if (kind === "pdf" && page === null) return null;
    // 块锚点缺失时退化为滚动断点；滚动模式下页码只作展示，恢复仍走滚动比例
    if (kind === "block" && !blockId) kind = "scroll";

    const position: ReadingPosition = {
        docId,
        kind,
        scrollRatio: Math.round(Math.min(1, Math.max(0, ratio)) * 10_000) / 10_000,
        updatedAt: Number.isFinite(now) ? now : Date.now(),
        ...(blockId ? { blockId } : {}),
        ...(page !== null ? { page } : {}),
        ...(totalPages !== null ? { totalPages } : {}),
    };
    data.positions[docId] = position;
    return position;
}

export function removeReadingPosition(data: ReadingPositionData, docId: string): boolean {
    const key = nonEmptyString(docId, 80);
    if (!key || !(key in data.positions)) return false;
    delete data.positions[key];
    return true;
}

/** 恢复计划：损坏/缺失断点一律安全回退到开头（degraded=true 供 UI 提示） */
export function resolveReadingResume(position: unknown): ReadingResumePlan {
    const parsed = parseReadingPosition(position);
    if (!parsed.ok) {
        const reason = (parsed as { reason: "missing" | "corrupt" }).reason;
        return {
            docId: (position as Partial<ReadingPosition> | null)?.docId ? String((position as Partial<ReadingPosition>).docId) : "",
            mode: "start",
            kind: "scroll",
            scrollRatio: 0,
            degraded: true,
            reason,
        };
    }
    const { position: saved } = parsed;
    const mode = saved.kind === "pdf" ? "page" : saved.kind === "block" ? "block" : "scroll";
    return {
        docId: saved.docId,
        mode,
        kind: saved.kind,
        scrollRatio: saved.scrollRatio,
        ...(saved.blockId ? { blockId: saved.blockId } : {}),
        ...(saved.page ? { page: saved.page } : {}),
        degraded: false,
    };
}

/* =========================================================================
 * 渐进阅读持久化门面（WO-09 接线）
 *
 * 核心只提供「可注入依赖的 store」与「跨分片桥」两件纯逻辑，宿主侧（bootstrap）
 * 负责把插件存储、内存状态与 UI 接上：
 *   - createProgressiveReadingStore：乐观写入 + 失败回滚 + 串行落盘，队列与断点
 *     各自独立文件，失败互不牵连；
 *   - globalThis 上的阅读断点桥：hub / review 是不同构建分片，模块级变量各有一份，
 *     只有挂到 globalThis 才能让复习页读到宿主安装的持久化实现。
 * ========================================================================= */

export interface ProgressiveReadingStoreDeps {
    loadQueue: () => Promise<unknown>;
    loadPositions: () => Promise<unknown>;
    saveQueue: (data: ProgressiveQueueData) => Promise<void>;
    savePositions: (data: ReadingPositionData) => Promise<void>;
    now?: () => number;
    onQueueChanged?: () => void;
    onPositionsChanged?: () => void;
}

export interface ProgressiveReadingStore {
    /** 启动期直接灌入已加载的存储内容（避免二次读盘） */
    hydrate(queue: unknown, positions: unknown): void;
    ensureLoaded(): Promise<void>;
    /** 读盘成功（或已被 hydrate）才允许写入，防止未加载就落盘覆盖旧数据 */
    ready(): boolean;
    queue(): ProgressiveQueueData;
    positions(): ReadingPositionData;
    mutateQueue(mutate: (queue: ProgressiveQueueData) => number | boolean | void): Promise<ProgressiveQueueData>;
    /** 同步变更 + 后台落盘（UI 适配器用：与收件箱 mutateInbox 语义一致） */
    mutateQueueSync(mutate: (queue: ProgressiveQueueData) => number | boolean | void): ProgressiveQueueData;
    readPosition(docId: string): ReadingPosition | null;
    savePosition(input: ReadingPositionInput): ReadingPosition | null;
    flushQueue(): Promise<void>;
    flushPositions(): Promise<void>;
}

function cloneJson<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

export function createProgressiveReadingStore(deps: ProgressiveReadingStoreDeps): ProgressiveReadingStore {
    const now = () => (deps.now ? deps.now() : Date.now());
    let queueData: ProgressiveQueueData = emptyProgressiveQueue();
    let positionsData: ReadingPositionData = emptyReadingPositions();
    let loaded = false;
    let readyFlag = false;
    let queueChain: Promise<unknown> = Promise.resolve();
    let positionsChain: Promise<unknown> = Promise.resolve();

    const store: ProgressiveReadingStore = {
        hydrate(queue, positions) {
            queueData = normalizeProgressiveQueue(queue);
            positionsData = normalizeReadingPositions(positions);
            loaded = true;
            readyFlag = true;
        },
        async ensureLoaded() {
            if (loaded) return;
            loaded = true;
            try {
                const [rawQueue, rawPositions] = await Promise.all([deps.loadQueue(), deps.loadPositions()]);
                queueData = normalizeProgressiveQueue(rawQueue);
                positionsData = normalizeReadingPositions(rawPositions);
                readyFlag = true;
            } catch {
                // 读盘失败按空队列起步：宁可少一次断点，也不能让复习页打不开
                queueData = emptyProgressiveQueue();
                positionsData = emptyReadingPositions();
            }
        },
        ready: () => readyFlag,
        queue: () => queueData,
        positions: () => positionsData,
        mutateQueue(mutate) {
            store.mutateQueueSync(mutate);
            return queueChain.then(() => queueData) as Promise<ProgressiveQueueData>;
        },
        mutateQueueSync(mutate) {
            const previous = cloneJson(queueData);
            const changed = mutate(queueData);
            if (changed === false || changed === 0) return queueData;
            const snapshot = cloneJson(queueData);
            deps.onQueueChanged?.();
            queueChain = queueChain.catch(() => undefined).then(async () => {
                try {
                    await deps.saveQueue(snapshot);
                } catch (error) {
                    // 落盘失败回滚到本次变更前的快照，并让订阅者重绘回旧状态
                    queueData = previous;
                    deps.onQueueChanged?.();
                    throw error;
                }
            });
            return queueData;
        },
        readPosition(docId) {
            return getReadingPosition(positionsData, docId);
        },
        savePosition(input) {
            const docId = String(input?.docId ?? "").trim();
            if (!docId) return null;
            const previous = positionsData.positions[docId];
            const saved = saveReadingPosition(positionsData, input, now());
            if (!saved) return null;
            // 内容未变的重复断点（同一滚动比例/页码/块）不触发落盘，降低阅读/复习滚动写盘频率。
            if (previous
                && previous.kind === saved.kind
                && previous.page === saved.page
                && previous.totalPages === saved.totalPages
                && previous.blockId === saved.blockId
                && previous.scrollRatio === saved.scrollRatio) {
                positionsData.positions[docId] = previous;
                return previous;
            }
            deps.onPositionsChanged?.();
            const snapshot = cloneJson(positionsData);
            positionsChain = positionsChain.catch(() => undefined).then(async () => {
                try {
                    await deps.savePositions(snapshot);
                } catch {
                    // 断点写失败只回滚该文档，避免拖累队列与其它文档
                    if (previous) positionsData.positions[docId] = previous;
                    else delete positionsData.positions[docId];
                    deps.onPositionsChanged?.();
                }
            });
            return saved;
        },
        async flushQueue() {
            await queueChain.catch(() => undefined);
        },
        async flushPositions() {
            await positionsChain.catch(() => undefined);
        },
    };
    return store;
}

/* ---- 跨分片阅读断点桥（hub / review 分片共享同一份实现） ---- */

const READING_BRIDGE_GLOBAL_KEY = "__lvReadingPositionBridge";

export interface ReadingPositionBridge {
    get: (docId: string) => ReadingPosition | null;
    save: (input: ReadingPositionInput) => void;
}

export function installReadingPositionBridge(bridge: ReadingPositionBridge): () => void {
    (globalThis as Record<string, unknown>)[READING_BRIDGE_GLOBAL_KEY] = bridge;
    return () => {
        if ((globalThis as Record<string, unknown>)[READING_BRIDGE_GLOBAL_KEY] === bridge) {
            (globalThis as Record<string, unknown>)[READING_BRIDGE_GLOBAL_KEY] = null;
        }
    };
}

export function hasReadingPositionBridge(): boolean {
    const bridge = (globalThis as Record<string, unknown>)[READING_BRIDGE_GLOBAL_KEY] as ReadingPositionBridge | null;
    return Boolean(bridge && typeof bridge.get === "function" && typeof bridge.save === "function");
}

/** 读取断点；未安装宿主桥时返回 null（复习页照常从头读） */
export function readReadingPosition(docId: string): ReadingPosition | null {
    const bridge = (globalThis as Record<string, unknown>)[READING_BRIDGE_GLOBAL_KEY] as ReadingPositionBridge | null;
    if (!bridge || typeof bridge.get !== "function") return null;
    try {
        return bridge.get(docId);
    } catch {
        return null;
    }
}

/** 写入断点；未安装宿主桥时静默丢弃（绝不为此阻塞阅读） */
export function writeReadingPosition(input: ReadingPositionInput): void {
    const bridge = (globalThis as Record<string, unknown>)[READING_BRIDGE_GLOBAL_KEY] as ReadingPositionBridge | null;
    if (!bridge || typeof bridge.save !== "function") return;
    try {
        bridge.save(input);
    } catch {
        /* 断点写失败不影响阅读 */
    }
}

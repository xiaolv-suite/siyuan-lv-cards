/**
 * 原生小驴闪卡分享包（.lvcards 单文件格式，P1 规划与生态互通）
 * 1. 结构纯净：单文件 JSON 规范（format: "lvcards.v1"），包含卡组定义、卡片正文、题型、助记便签与可选 FSRS 参数建议；
 * 2. 导入自动去重：依据正文指纹与 ID 对齐现有卡库，分类为新卡、重复项与修改项，杜绝重复导入；
 * 3. 本地优先：零云端账号依赖，支持直接文件分享、导入与离线归档。
 */

import { exceedsJsonNestingDepth, exceedsMarkdownNestingDepth, IMPORT_SECURITY_LIMITS, sanitizeImportedMarkdown } from "./import-sanitize";

export type LvCardKind = "qa" | "cloze" | "code" | "list";

export interface LvPackageCard {
    /** 卡片唯一标识（导入时供幂等与引用对齐） */
    id: string;
    /** 卡片正文（Markdown 格式，含 ==挖空== 或 问答排版） */
    markdown: string;
    /** 卡片题型 */
    kind: LvCardKind;
    /** 提炼的问题题干（可选） */
    question?: string;
    /** 提炼的参考答案（可选） */
    answer?: string;
    /** 助记便签 / 记忆线索（随卡流转） */
    memo?: string;
    /** 标签列表 */
    tags?: string[];
    /** 推荐的初始调度参数（供导入方参考） */
    fsrsParams?: {
        difficulty?: number;
        stability?: number;
    };
    /** 可选块属性（如考试题号、direct 属性问答背面等） */
    extraAttrs?: Record<string, string>;
}

export interface LvCardsPackage {
    /** 规范版本声明 */
    format: "lvcards.v1";
    /** 规范版本号 */
    version: number;
    /** 打包时间戳（毫秒） */
    createdAt: number;
    /** 生成工具声明 */
    generator: string;
    /** 卡组定义 */
    deck: {
        id: string;
        name: string;
        description?: string;
    };
    /** 卡片清单 */
    cards: LvPackageCard[];
    /** 统计元信息 */
    metadata?: {
        cardCount: number;
        tags?: string[];
    };
}

export interface LvCardsImportPreview {
    /** 卡组名称 */
    deckName: string;
    /** 分享包卡片总数 */
    total: number;
    /** 全新卡片清单（待新增） */
    newCards: LvPackageCard[];
    /** 完全重复卡片清单（内容一致，自动去重跳过） */
    duplicateCards: LvPackageCard[];
    /** 发生变动的卡片（ID 相同但内容改变） */
    updatedCards: {
        card: LvPackageCard;
        existing: { id: string; markdown: string };
    }[];
}

/** 仅归一化换行和首尾空白；保留代码缩进、内联空白及 Markdown 硬换行语义。 */
export function normalizeCardFingerprint(md: string): string {
    return (typeof md === "string" ? md : "")
        .replace(/\r\n?/g, "\n")
        .trim();
}

/** 插件代码层版本常量（与 package.json / plugin.json / README.md 保持四处一致） */
export const PLUGIN_VERSION = "2027.1.1";

/** A-C-05：.lvcards 导入安全上限与分批建档参数（超限在任何宿主写入前拒绝）。 */
export const LV_CARDS_IMPORT_LIMITS = {
    maxCards: 10_000,
    maxCardMarkdownChars: 200_000,
    maxTotalMarkdownChars: 5_000_000,
    maxPackageChars: 16_000_000,
    docBatchMaxCards: 200,
    docBatchMaxChars: 400_000,
} as const;

/** 将待导入卡片切成可安全建档/入组的批次（按卡数与累计正文字符双上限）。 */
export function planLvCardImportBatches<T extends { markdown: string }>(
    cards: T[],
    options: { maxCards?: number; maxChars?: number } = {},
): T[][] {
    const maxCards = Math.max(1, options.maxCards ?? LV_CARDS_IMPORT_LIMITS.docBatchMaxCards);
    const maxChars = Math.max(1, options.maxChars ?? LV_CARDS_IMPORT_LIMITS.docBatchMaxChars);
    const batches: T[][] = [];
    let batch: T[] = [];
    let chars = 0;
    for (const card of cards ?? []) {
        const mdChars = typeof card?.markdown === "string" ? card.markdown.length : 0;
        if (batch.length > 0 && (batch.length >= maxCards || chars + mdChars > maxChars)) {
            batches.push(batch);
            batch = [];
            chars = 0;
        }
        batch.push(card);
        chars += mdChars + 2;
    }
    if (batch.length > 0) batches.push(batch);
    return batches;
}

/**
 * 序列化小驴闪卡分享包为 JSON 字符串
 */
export function serializeLvCardsPackage(
    deck: { id: string; name: string; description?: string },
    cards: LvPackageCard[],
    options?: { generator?: string }
): string {
    const pkg: LvCardsPackage = {
        format: "lvcards.v1",
        version: 1,
        createdAt: Date.now(),
        generator: options?.generator ?? `siyuan-lv-cards/v${PLUGIN_VERSION}`,
        deck: {
            id: deck.id,
            name: deck.name.trim(),
            description: deck.description?.trim() || undefined,
        },
        cards: cards.map(c => ({
            id: c.id,
            markdown: c.markdown.trim(),
            kind: c.kind,
            question: c.question?.trim() || undefined,
            answer: c.answer?.trim() || undefined,
            memo: c.memo?.trim() || undefined,
            tags: c.tags?.length ? [...c.tags] : undefined,
            fsrsParams: c.fsrsParams ? { ...c.fsrsParams } : undefined,
            ...(c.extraAttrs && Object.keys(c.extraAttrs).length > 0 ? { extraAttrs: { ...c.extraAttrs } } : {}),
        })),
        metadata: {
            cardCount: cards.length,
            tags: [...new Set(cards.flatMap(c => c.tags ?? []))],
        },
    };
    return JSON.stringify(pkg, null, 2);
}

/** 清洗 .lvcards 卡组名称中的路径/控制符（保留普通展示字符交由 UI 转义），拦截 /、\、%、控制字符、换行与 ./.. 越级。 */
export function sanitizeLvCardsDeckName(raw: unknown, fallback = "分享卡组"): string {
    const cleaned = String(raw ?? "")
        .replace(/[/\\%\p{Cc}\p{Cf}\u2028\u2029\r\n]+/gu, " ")
        .replace(/(?:^|\s)\.\.?(?=\s|$)/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    const bounded = [...cleaned].slice(0, 80).join("").trim();
    if (!bounded || /^[.\s]+$/.test(bounded)) {
        return fallback;
    }
    return bounded;
}

/** 清洗 .lvcards 导出建档标题，额外剔除文件名非法字符。 */
export function sanitizeLvCardsDocTitle(raw: unknown, fallback = "分享卡组"): string {
    const cleaned = String(raw ?? "")
        .replace(/[/\\:<>|?*"~%\p{Cc}\p{Cf}\u2028\u2029\r\n]+/gu, " ")
        .replace(/(?:^|\s)\.\.?(?=\s|$)/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    const bounded = [...cleaned].slice(0, 80).join("").trim();
    if (!bounded || /^[.\s]+$/.test(bounded)) {
        return fallback;
    }
    return bounded;
}

/**
 * 解析并校验小驴闪卡分享包
 */
export function parseLvCardsPackage(raw: string): { ok: true; package: LvCardsPackage } | { ok: false; error: string } {
    if (!raw || typeof raw !== "string") {
        return { ok: false, error: "分享包内容为空" };
    }
    if (raw.length > LV_CARDS_IMPORT_LIMITS.maxPackageChars) {
        return { ok: false, error: `分享包体积超过上限（最多 ${LV_CARDS_IMPORT_LIMITS.maxPackageChars} 字符）` };
    }
    if (exceedsJsonNestingDepth(raw)) {
        return { ok: false, error: `分享包 JSON 嵌套超过上限（最多 ${IMPORT_SECURITY_LIMITS.maxNestingDepth} 层）` };
    }
    let parsed: any;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { ok: false, error: "分享包不是合法的 JSON 格式" };
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, error: "分享包根结构必须为 JSON 对象" };
    }

    if (parsed.format !== "lvcards.v1") {
        // JSON 对象可以包含不可调用的 toString/valueOf，不能直接对未知结构做字符串强制转换。
        const format = typeof parsed.format === "object" ? "unknown" : String(parsed.format ?? "unknown");
        return { ok: false, error: `不支持的分享包格式：${format}` };
    }

    if (!parsed.deck || typeof parsed.deck !== "object" || typeof parsed.deck.name !== "string" || !parsed.deck.name.trim()) {
        return { ok: false, error: "分享包缺少有效的卡组名称" };
    }
    const safeDeckName = sanitizeLvCardsDeckName(parsed.deck.name, "分享卡组");

    if (!Array.isArray(parsed.cards)) {
        return { ok: false, error: "分享包缺少卡片清单数据" };
    }
    if (parsed.cards.length > LV_CARDS_IMPORT_LIMITS.maxCards) {
        return {
            ok: false,
            error: `卡片数量超过上限（最多 ${LV_CARDS_IMPORT_LIMITS.maxCards} 张，实际 ${parsed.cards.length} 张）`,
        };
    }

    const reservedIds = new Set<string>(parsed.cards.flatMap(item =>
        item && typeof item.id === "string" && item.id.trim() ? [item.id.trim()] : []
    ));
    const cards: LvPackageCard[] = [];
    let totalMarkdownChars = 0;
    for (const [index, item] of parsed.cards.entries()) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            return { ok: false, error: `分享包第 ${index + 1} 张卡片缺少有效正文` };
        }
        const md = typeof item.markdown === "string" ? item.markdown.trim() : "";
        if (!md) return { ok: false, error: `分享包第 ${index + 1} 张卡片缺少有效正文` };
        if (md.length > LV_CARDS_IMPORT_LIMITS.maxCardMarkdownChars) {
            return {
                ok: false,
                error: `第 ${index + 1} 张卡片正文超过单卡上限（最多 ${LV_CARDS_IMPORT_LIMITS.maxCardMarkdownChars} 字符）`,
            };
        }
        if (exceedsMarkdownNestingDepth(md)) {
            return {
                ok: false,
                error: `第 ${index + 1} 张卡片正文嵌套超过上限（最多 ${IMPORT_SECURITY_LIMITS.maxNestingDepth} 层）`,
            };
        }
        const safeMd = sanitizeImportedMarkdown(md);
        const safeOptionalText = (value: unknown): string | undefined =>
            typeof value === "string" ? sanitizeImportedMarkdown(value) : undefined;
        totalMarkdownChars += md.length;
        if (totalMarkdownChars > LV_CARDS_IMPORT_LIMITS.maxTotalMarkdownChars) {
            return {
                ok: false,
                error: `卡片正文总长度超过上限（最多 ${LV_CARDS_IMPORT_LIMITS.maxTotalMarkdownChars} 字符）`,
            };
        }
        let id = typeof item.id === "string" ? item.id.trim() : "";
        if (!id) {
            // 同一文件重试时身份保持稳定，同时避免占用分享包内已有的显式 ID。
            const generatedId = `gen-${index + 1}`;
            id = generatedId;
            let suffix = 1;
            while (reservedIds.has(id)) id = `${generatedId}-${suffix++}`;
            reservedIds.add(id);
        }
        const rawExtraAttrs = item.extraAttrs && typeof item.extraAttrs === "object" && !Array.isArray(item.extraAttrs)
            ? Object.fromEntries(
                Object.entries(item.extraAttrs)
                    .filter(([k, v]) => typeof k === "string" && k.trim() && typeof v === "string")
                    .map(([k, v]) => [k, v as string])
            )
            : undefined;
        cards.push({
            id,
            markdown: safeMd,
            kind: ["qa", "cloze", "code", "list"].includes(item.kind) ? item.kind : "qa",
            question: safeOptionalText(item.question),
            answer: safeOptionalText(item.answer),
            memo: safeOptionalText(item.memo),
            tags: Array.isArray(item.tags) ? item.tags.filter(t => typeof t === "string") : undefined,
            fsrsParams: item.fsrsParams && typeof item.fsrsParams === "object" ? {
                difficulty: typeof item.fsrsParams.difficulty === "number" ? item.fsrsParams.difficulty : undefined,
                stability: typeof item.fsrsParams.stability === "number" ? item.fsrsParams.stability : undefined,
            } : undefined,
            ...(rawExtraAttrs && Object.keys(rawExtraAttrs).length > 0 ? { extraAttrs: rawExtraAttrs } : {}),
        });
    }

    return {
        ok: true,
        package: {
            format: "lvcards.v1",
            version: typeof parsed.version === "number" ? parsed.version : 1,
            createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now(),
            generator: typeof parsed.generator === "string" ? parsed.generator : "siyuan-lv-cards",
            deck: {
                id: typeof parsed.deck.id === "string" ? parsed.deck.id : "deck-imported",
                name: safeDeckName,
                description: typeof parsed.deck.description === "string" ? sanitizeImportedMarkdown(parsed.deck.description) : undefined,
            },
            cards,
            metadata: {
                cardCount: cards.length,
                tags: [...new Set(cards.flatMap(c => c.tags ?? []))],
            },
        },
    };
}

/**
 * 预览导入分享包：对比现有卡库，给出新卡、重复项与修改项分类
 */
export function previewLvCardsImport(
    pkg: LvCardsPackage,
    existingCards: { id: string; markdown: string }[]
): LvCardsImportPreview {
    const existingById = new Map<string, { id: string; markdown: string }>();
    const packageById = new Map<string, { id: string; markdown: string }>();
    const existingByFp = new Set<string>();

    for (const ec of existingCards) {
        const id = typeof ec.id === "string" ? ec.id.trim() : "";
        if (id) existingById.set(id, ec);
        existingByFp.add(normalizeCardFingerprint(ec.markdown));
    }

    const newCards: LvPackageCard[] = [];
    const duplicateCards: LvPackageCard[] = [];
    const updatedCards: LvCardsImportPreview["updatedCards"] = [];

    for (const card of pkg.cards) {
        const fp = normalizeCardFingerprint(card.markdown);
        const id = typeof card.id === "string" ? card.id.trim() : "";
        const existing = id ? existingById.get(id) ?? packageById.get(id) : undefined;

        if (existing) {
            if (normalizeCardFingerprint(existing.markdown) === fp) {
                duplicateCards.push(card);
            } else {
                updatedCards.push({ card, existing });
            }
        } else if (existingByFp.has(fp)) {
            duplicateCards.push(card);
        } else {
            newCards.push(card);
            existingByFp.add(fp);
        }

        // 即使首个条目已按正文去重，也保留身份以便后续同 ID 的不同正文显示为冲突。
        if (id && !packageById.has(id)) packageById.set(id, card);
    }

    return {
        deckName: pkg.deck.name,
        total: pkg.cards.length,
        newCards,
        duplicateCards,
        updatedCards,
    };
}

function escapeExamBlockLeading(line: string): string {
    return line
        .replace(/^(#{1,6})(?=\s|$)/, "\\$1")
        .replace(/^([>*+-])(?=\s|$)/, "\\$1")
        .replace(/^(\d+)\.(?=\s|$)/, "$1\\.")
        .replace(/^(`{3,}|~{3,})/, (m) => "\\" + m);
}

/**
 * 兼容解析小驴考试等外部工具导出的多块结构 `.lvcards` 卡片（含 `## 题目 ... --- ... ## 答案` 或结构化 question/answer 字段）：
 * 自动规范化为单块可入组 Markdown + 免侵入属性问答补丁（custom-lv-attr-subtype="direct" + custom-lv-answer）。
 * 原生单块闪卡（不含结构化拆分需求）原样透传，100% 向后兼容。
 */
export function normalizeImportedLvCard(card: LvPackageCard): { card: LvPackageCard; attrs?: Record<string, string> } {
    const rawMd = sanitizeImportedMarkdown(String(card.markdown ?? "").replace(/\r\n?/g, "\n").trim());
    const hasStructuredPair = Boolean(card.question?.trim() && card.answer?.trim());
    const examSectionMatch = rawMd.match(/^##\s*题目\s*\n+([\s\S]*?)\n+---\s*\n+##\s*答案\s*\n+([\s\S]*)$/);
    const looksMultiBlockExam = Boolean(examSectionMatch) || (hasStructuredPair && (rawMd.includes("\n\n") || /^##\s*题目/.test(rawMd)));

    if (!looksMultiBlockExam && !hasStructuredPair) {
        const directAns = sanitizeImportedMarkdown(card.extraAttrs?.["custom-lv-answer"]?.trim() ?? "");
        if (directAns) {
            const preserved: Record<string, string> = {
                ...card.extraAttrs,
                "custom-lv-card-type": card.extraAttrs?.["custom-lv-card-type"] || "qa",
                "custom-lv-attr-subtype": card.extraAttrs?.["custom-lv-attr-subtype"] || "direct",
                "custom-lv-answer": directAns,
            };
            return {
                card: {
                    ...card,
                    question: sanitizeImportedMarkdown(card.question?.trim() || rawMd),
                    answer: sanitizeImportedMarkdown(card.answer?.trim() || directAns),
                    extraAttrs: preserved,
                },
                attrs: preserved,
            };
        }
        return { card, attrs: card.extraAttrs };
    }
    // 若本身已经是合法单行挖空/分隔符问答且无多块结构，保持原样
    if (!looksMultiBlockExam && !rawMd.includes("\n\n") && /(?<!=)==(?!=)[\s\S]+?(?<!=)==(?!=)/.test(rawMd)) {
        return { card, attrs: card.extraAttrs };
    }

    const qSource = (card.question?.trim() || examSectionMatch?.[1]?.trim() || rawMd).trim();
    let aSource = sanitizeImportedMarkdown((card.answer?.trim() || examSectionMatch?.[2]?.trim() || "").trim());
    if (!qSource || !aSource) {
        return { card, attrs: card.extraAttrs };
    }
    // 剥离考试模板末尾附加的思路拓展引用，避免重复（memo 已独立承载）
    aSource = aSource.replace(/\n+>\s*💡\s*\*\*思路拓展[\s\S]*$/m, "").trim() || aSource;

    let singleBlockQ = escapeExamBlockLeading(qSource.replace(/\s*\n+\s*/g, " / ").trim());
    if (singleBlockQ.includes("==") && !/(?<!=)==(?!=)[\s\S]+?(?<!=)==(?!=)/.test(singleBlockQ)) {
        singleBlockQ = singleBlockQ.replace(/==/g, "＝");
    }
    const cleanA = sanitizeImportedMarkdown(aSource.replace(/\s*[\r\n]+\s*/g, " ").trim());
    const attrs: Record<string, string> = {
        ...(card.extraAttrs ?? {}),
        "custom-lv-card-type": "qa",
        "custom-lv-attr-subtype": "direct",
        "custom-lv-answer": cleanA,
    };
    if (card.id && !card.id.startsWith("gen-")) {
        attrs["custom-exam-card-qid"] = card.id;
    }

    return {
        card: {
            ...card,
            markdown: singleBlockQ,
            extraAttrs: attrs,
        },
        attrs,
    };
}

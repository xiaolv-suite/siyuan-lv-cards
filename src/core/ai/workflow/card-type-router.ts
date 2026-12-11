/**
 * WO-08 ① AI 直出 3.9 原生高级卡：多卡型自动路由（纯逻辑，node 可单测）。
 *
 * 背景：3.9 原生已把「分组挖空 / 选择 / 有序 / 多行 / 打字 / 超级块」做进内核
 * （`createAdvancedSource` / `createBasicSource`），但 AI 制卡链路只会解析 `[{q,a}]`，
 * 不管材料适合哪种卡型都吐问答卡。本模块负责：
 *
 *   1) 把模型回复解析成**带卡型**的草稿（`RoutedCardDraft`）；
 *   2) 模型没标卡型时按内容自动推断（`==…==` → 挖空；options/correct → 选择；
 *      items/steps → 有序；blocks → 超级块；q/a → 问答；属性问答由 `attr-qa` 显式声明）；
 *   3) 逐卡型做结构校验（选择题下标、有序项数、挖空标记非空…），不合格的**拒绝而不静默降级**；
 *   4) 生成稳定的内容键 `key`，供分块续跑与入库去重（同内容绝不建第二张卡）。
 *
 * 边界：本模块不联网、不写库、不 import siyuan；真正的创建动作在 `native-commit.ts`，
 * 由调用方注入创建网关（复用 WO-07 的 `createBasicSource`/`createAdvancedSource`/`createPluginCardSource`）。
 */

import { fnv1a } from "./provenance";

/** 支持自动路由的卡型（与 3.9 原生卡型一一对应） */
export const ROUTED_CARD_TYPES = [
    "qa",
    "cloze",
    "cloze-group",
    "choice",
    "ordered",
    "superblock",
    "typed-answer",
    "multi-line",
    "attr-qa",
] as const;

export type RoutedCardType = (typeof ROUTED_CARD_TYPES)[number];

/** 解析上限（防模型失控输出撑爆预览/落库；与 parseCards 的上界同量级） */
export const ROUTED_PARSE_LIMITS = {
    maxCards: 30,
    maxQuestionLen: 600,
    maxAnswerLen: 2000,
    maxBlockLen: 4000,
    maxBlocksPerCard: 12,
    maxOptions: 8,
    /** 批量原位属性问答一次最多多少张（用户可分批） */
    maxAttrQaBatch: 20,
} as const;

/** 原生创建计划（与 3.9 卡型契约对应；不在这里拼网络载荷） */
export type RoutedNativeTarget =
    | { kind: "basic"; direction: "forward" | "reverse" | "bidirectional" }
    | { kind: "advanced"; mode: NativeAdvancedModeName }
    | { kind: "plugin"; typeName: "attr-qa" | "exam-quiz" | "sequence" };

/** 3.9 `createAdvancedSource` 的合法 mode（与 native-source-create 的枚举保持一致，此处不 import 以免核心层依赖 api） */
export type NativeAdvancedModeName =
    | "cloze"
    | "orderedSingle"
    | "orderedCards"
    | "multiLineAll"
    | "multiLineSteps"
    | "typedAnswer"
    | "choiceSingle"
    | "choiceMultiple";

export interface RoutedChoiceOption {
    key: string;
    text: string;
    correct: boolean;
}

export interface RoutedCardDraft {
    /** 稳定内容键（同类型 + 同块内容 + 同选项的指纹），续跑与入库去重共用 */
    key: string;
    type: RoutedCardType;
    /** 落块用 Markdown；ordered / choice 等按数组顺序落成多个块 */
    blocks: string[];
    /** 原生创建目标（basic / advanced / plugin） */
    native: RoutedNativeTarget;
    /** 预览与质量门禁用的题面/答案（选择/有序等由 blocks 归并而来） */
    question: string;
    answer: string;
    options?: RoutedChoiceOption[];
    correctOptionIndexes?: number[];
    /** attr-qa 的卡源载荷（只写 V2 卡源，不改用户原文） */
    pluginData?: Record<string, unknown>;
    /** 原生渲染失败时的文本回退（3.9 硬要求：非空） */
    textFallback: string;
    /** 路由依据（模型声明 / 内容推断 / 用户指定），审计与 UI 展示用 */
    routedBy: "declared" | "inferred" | "user";
    /** 模型给出的适配理由（可选，不参与写入） */
    reason?: string;
}

export interface RoutedParseResult {
    cards: RoutedCardDraft[];
    /** 被拒绝的条目（含原因），UI 必须能看到而不是静默丢弃 */
    rejected: { index: number; reason: string }[];
    warnings: string[];
    /** 命中的卡型分布（UI 徽标/统计） */
    summary: Partial<Record<RoutedCardType, number>>;
}

const TYPE_ALIASES: Record<string, RoutedCardType> = {
    qa: "qa",
    q: "qa",
    qa_card: "qa",
    "问答": "qa",
    "问答卡": "qa",
    cloze: "cloze",
    "挖空": "cloze",
    "挖空卡": "cloze",
    "填空": "cloze",
    "cloze-group": "cloze-group",
    "cloze_group": "cloze-group",
    "分组挖空": "cloze-group",
    "分组填空": "cloze-group",
    choice: "choice",
    "选择": "choice",
    "选择题": "choice",
    "单选": "choice",
    "多选": "choice",
    ordered: "ordered",
    "有序": "ordered",
    "排序": "ordered",
    "有序卡": "ordered",
    superblock: "superblock",
    "超级块": "superblock",
    "超块": "superblock",
    "super-block": "superblock",
    "typed-answer": "typed-answer",
    typedanswer: "typed-answer",
    typed: "typed-answer",
    "打字": "typed-answer",
    "打字卡": "typed-answer",
    "multi-line": "multi-line",
    multiline: "multi-line",
    "多行": "multi-line",
    "多行卡": "multi-line",
    "attr-qa": "attr-qa",
    attrqa: "attr-qa",
    "属性问答": "attr-qa",
    "属性问答卡": "attr-qa",
};

/** 卡型归一：中英别名 → 标准卡型；未知返回 null（由调用方决定推断或拒绝） */
export function normalizeRoutedType(raw: unknown): RoutedCardType | null {
    const text = String(raw ?? "").trim().toLowerCase().replace(/\s+/g, "-");
    if (!text) return null;
    if ((ROUTED_CARD_TYPES as readonly string[]).includes(text)) return text as RoutedCardType;
    return TYPE_ALIASES[text] ?? TYPE_ALIASES[text.replace(/-/g, "")] ?? null;
}

function asText(value: unknown): string {
    return String(value ?? "").trim();
}

function asTextList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.map(item => (typeof item === "string" ? item : asText((item as any)?.text ?? (item as any)?.content ?? "")))
        .map(text => text.trim())
        .filter(Boolean);
}

/** 选择题选项归一：支持字符串数组、{text,correct} 数组、字母答案（"A"/["A","C"]） */
export function normalizeChoiceOptions(raw: any): { options: RoutedChoiceOption[]; correctIndexes: number[] } {
    const optionRaw: unknown[] = Array.isArray(raw?.options) ? raw.options : Array.isArray(raw?.choices) ? raw.choices : [];
    const options = optionRaw.map((item, index) => {
        if (typeof item === "string") {
            return { key: String.fromCharCode(65 + index), text: item.trim(), correct: false };
        }
        const obj = (item ?? {}) as Record<string, unknown>;
        const text = asText(obj.text ?? obj.content ?? obj.label ?? "");
        return {
            key: asText(obj.key ?? obj.id ?? String.fromCharCode(65 + index)) || String.fromCharCode(65 + index),
            text,
            correct: obj.correct === true || obj.isAnswer === true || obj.answer === true,
        };
    }).filter(option => option.text).slice(0, ROUTED_PARSE_LIMITS.maxOptions);

    // 正确答案三种写法：correctOptionIndexes / correct（下标数字/数组）/ answer（字母或文本）
    const indexes: number[] = [];
    const pushIndex = (value: unknown) => {
        const num = Number(value);
        if (Number.isInteger(num) && num >= 0 && num < options.length && !indexes.includes(num)) indexes.push(num);
    };
    const rawIndexes = raw?.correctOptionIndexes ?? raw?.correct_indexes ?? raw?.correct ?? raw?.answers;
    if (Array.isArray(rawIndexes)) rawIndexes.forEach(pushIndex);
    else if (rawIndexes !== undefined && typeof rawIndexes === "number") pushIndex(rawIndexes);

    const letterAnswer = asText(raw?.answer ?? raw?.correctAnswer ?? "");
    if (indexes.length === 0 && letterAnswer) {
        const letters = letterAnswer.toUpperCase().match(/[A-H]/g) ?? [];
        for (const letter of letters) pushIndex(letter.charCodeAt(0) - 65);
        if (indexes.length === 0) {
            const hit = options.findIndex(option => option.text === letterAnswer);
            if (hit >= 0) pushIndex(hit);
        }
    }

    options.forEach((option, index) => { option.correct = indexes.includes(index); });
    return { options, correctIndexes: indexes };
}

/** 卡型推断：模型没标 type 时按内容决定，顺序即优先级（强特征优先） */
export function inferRoutedType(raw: any): RoutedCardType {
    const type = normalizeRoutedType(raw?.type ?? raw?.cardType ?? raw?.card_type ?? raw?.variant);
    if (type) return type;
    const blocks = asTextList(raw?.blocks);
    const items = asTextList(raw?.items ?? raw?.steps);
    const options = Array.isArray(raw?.options) ? raw.options : Array.isArray(raw?.choices) ? raw.choices : [];
    const clozeText = asText(raw?.text ?? raw?.cloze ?? raw?.q ?? raw?.question);
    if (options.length >= 2 && (raw?.correct !== undefined || raw?.correctOptionIndexes !== undefined || raw?.answer !== undefined)) {
        return "choice";
    }
    if (items.length >= 2) return "ordered";
    if (blocks.length >= 2) return "superblock";
    if (raw?.clozeGroups !== undefined || raw?.blankGroups !== undefined) return "cloze-group";
    if (/==[^=]+==/.test(clozeText) || clozeText.includes("{{")) return "cloze";
    if (raw?.fields !== undefined || raw?.attrs !== undefined) return "attr-qa";
    return "qa";
}

/** attr-qa / exam-quiz 允许夹带的原生 pluginData 字段（只取白名单，绝不把模型任意字段写进卡源） */
function pickPluginData(raw: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of ["question", "answer", "hint", "subtype", "bidi", "title", "items", "kind", "stem", "options", "analysis", "judgeAnswer", "answerKeys"]) {
        if (raw[key] !== undefined) out[key] = raw[key];
    }
    return out;
}

/** 挖空辅助：把 `{{答案}}` / `**答案**`（无 == 时）统一成 3.9 原生 `==答案==` */
export function applyClozeMarks(text: string): string {
    let out = String(text ?? "");
    if (!/==[^=]+==/.test(out)) {
        out = out.replace(/\{\{([^{}]+)\}\}/g, "==$1==");
    }
    if (!/==[^=]+==/.test(out)) {
        out = out.replace(/\*\*([^*\n]+)\*\*/g, "==$1==");
    }
    return out;
}

function clip(text: string, max: number): string {
    return text.length > max ? text.slice(0, max) : text;
}

function stripMarks(markdown: string): string {
    return markdown
        .replace(/(?<!=)==(?!=)/g, "")
        .replace(/\{\{|\}\}/g, "")
        .replace(/\*\*([^*\n]+)\*\*/g, "$1")
        .replace(/^#+\s*/gm, "")
        .replace(/\s+/g, " ")
        .trim();
}

/** 内容键：类型 + 块内容（去标记空白）+ 选项正确性；同内容不同排版只算一张 */
export function routedCardKey(draft: Pick<RoutedCardDraft, "type" | "blocks" | "options">): string {
    const blocks = draft.blocks.map(block => stripMarks(block).toLowerCase());
    const options = (draft.options ?? []).map(option => `${stripMarks(option.text).toLowerCase()}:${option.correct ? 1 : 0}`);
    return `${draft.type}|${fnv1a(`${blocks.join("\u0001")}\u0002${options.join("\u0001")}`)}`;
}

function baseDraft(
    type: RoutedCardType,
    blocks: string[],
    native: RoutedNativeTarget,
    partial: { question: string; answer: string; textFallback?: string; reason?: string; routedBy: RoutedCardDraft["routedBy"] },
    extra: Partial<RoutedCardDraft> = {},
): RoutedCardDraft {
    const draft: RoutedCardDraft = {
        key: "",
        type,
        blocks,
        native,
        question: clip(partial.question, ROUTED_PARSE_LIMITS.maxQuestionLen),
        answer: clip(partial.answer, ROUTED_PARSE_LIMITS.maxAnswerLen),
        textFallback: clip(partial.textFallback || `${partial.question} → ${partial.answer}`, ROUTED_PARSE_LIMITS.maxAnswerLen),
        routedBy: partial.routedBy,
        ...(partial.reason ? { reason: partial.reason } : {}),
        ...extra,
    };
    draft.key = routedCardKey(draft);
    return draft;
}

/** 单条原始条目 → 草稿（返回 null 表示拒绝，reason 说明原因） */
function buildDraft(raw: any): { draft: RoutedCardDraft } | { reason: string } {
    if (!raw || typeof raw !== "object") return { reason: "条目不是对象" };
    const declared = normalizeRoutedType(raw.type ?? raw.cardType ?? raw.card_type ?? raw.variant);
    const type = declared ?? inferRoutedType(raw);
    const routedBy: RoutedCardDraft["routedBy"] = declared ? "declared" : "inferred";
    const reason = asText(raw.why ?? raw.reason ?? raw.note) || undefined;
    const rawBlocks = asTextList(raw.blocks).slice(0, ROUTED_PARSE_LIMITS.maxBlocksPerCard);

    switch (type) {
        case "qa": {
            const q = asText(raw.q ?? raw.question ?? raw.front ?? "");
            const a = asText(raw.a ?? raw.answer ?? raw.back ?? "");
            if (!q || !a) return { reason: "问答卡缺少题干或答案" };
            return {
                draft: baseDraft("qa", [`${clip(q, ROUTED_PARSE_LIMITS.maxQuestionLen)} ==${clip(a, ROUTED_PARSE_LIMITS.maxAnswerLen)}==`],
                    { kind: "basic", direction: "forward" }, { question: q, answer: a, reason, routedBy }),
            };
        }
        case "cloze": {
            const text = applyClozeMarks(asText(raw.text ?? raw.cloze ?? raw.content ?? raw.q ?? raw.question ?? ""));
            if (!text) return { reason: "挖空卡缺少正文" };
            if (!/==[^=]+==/.test(text)) return { reason: "挖空卡正文没有任何 ==挖空== 标记" };
            const answers = [...text.matchAll(/==([^=]+)==/g)].map(match => match[1].trim()).filter(Boolean);
            return {
                draft: baseDraft("cloze", [clip(text, ROUTED_PARSE_LIMITS.maxBlockLen)], { kind: "advanced", mode: "cloze" },
                    { question: stripMarks(text), answer: answers.join(" / "), reason, routedBy }),
            };
        }
        case "cloze-group": {
            const groups = asTextList(raw.blocks).length > 0 ? asTextList(raw.blocks) : asTextList(raw.groups);
            const texts = (groups.length > 0 ? groups : [asText(raw.text ?? raw.cloze ?? raw.content)])
                .map(text => applyClozeMarks(String(text ?? "")))
                .filter(text => /==[^=]+==/.test(text))
                .slice(0, ROUTED_PARSE_LIMITS.maxBlocksPerCard);
            if (texts.length === 0) return { reason: "分组挖空没有任何含 ==挖空== 的块" };
            const answers = texts.flatMap(text => [...text.matchAll(/==([^=]+)==/g)].map(match => match[1].trim()));
            return {
                draft: baseDraft("cloze-group", texts.map(text => clip(text, ROUTED_PARSE_LIMITS.maxBlockLen)),
                    { kind: "advanced", mode: "cloze" },
                    { question: texts.map(stripMarks).join(" / "), answer: answers.join(" / "), reason, routedBy }),
            };
        }
        case "choice": {
            const { options, correctIndexes } = normalizeChoiceOptions(raw);
            if (options.length < 2) return { reason: "选择题至少需要 2 个选项" };
            if (correctIndexes.length === 0) return { reason: "选择题未给出可识别的正确答案" };
            if (correctIndexes.length > 1 && raw?.multiple === false) return { reason: "单选题给了多个正确答案" };
            const stem = asText(raw.stem ?? raw.q ?? raw.question ?? raw.prompt ?? "");
            if (!stem) return { reason: "选择题缺少题干" };
            const multiple = correctIndexes.length > 1 || raw?.multiple === true || raw?.kind === "multiple";
            const answer = correctIndexes.map(index => `${options[index].key}. ${options[index].text}`).join("；");
            return {
                draft: baseDraft("choice",
                    [clip(stem, ROUTED_PARSE_LIMITS.maxQuestionLen), ...options.map(option => clip(option.text, ROUTED_PARSE_LIMITS.maxBlockLen))],
                    { kind: "advanced", mode: multiple ? "choiceMultiple" : "choiceSingle" },
                    { question: stem, answer, reason, routedBy },
                    { options, correctOptionIndexes: [...correctIndexes] }),
            };
        }
        case "ordered": {
            const items = asTextList(raw.items ?? raw.steps ?? raw.blocks);
            if (items.length < 2) return { reason: "有序卡至少需要 2 个有序项" };
            const variant = asText(raw.variant ?? raw.subtype);
            const cards = variant === "cards" || raw?.cards === true || raw?.onePerItem === true;
            return {
                draft: baseDraft("ordered", items.map(item => clip(item, ROUTED_PARSE_LIMITS.maxBlockLen)),
                    { kind: "advanced", mode: cards ? "orderedCards" : "orderedSingle" },
                    { question: asText(raw.stem ?? raw.title ?? raw.q ?? items[0]), answer: items.join(" → "), reason, routedBy }),
            };
        }
        case "superblock": {
            const blocks = (rawBlocks.length >= 2 ? rawBlocks : asTextList(raw.items)).slice(0, ROUTED_PARSE_LIMITS.maxBlocksPerCard);
            if (blocks.length < 2) return { reason: "超级块卡至少需要 2 个块（题面 + 答案）" };
            return {
                draft: baseDraft("superblock", blocks.map(block => clip(block, ROUTED_PARSE_LIMITS.maxBlockLen)),
                    { kind: "basic", direction: "forward" },
                    { question: blocks[0], answer: blocks.slice(1).join(" / "), reason, routedBy }),
            };
        }
        case "typed-answer": {
            const q = asText(raw.q ?? raw.question ?? raw.prompt ?? "");
            const a = asText(raw.a ?? raw.answer ?? "");
            const blocks = rawBlocks.length > 0 ? rawBlocks : [q, a];
            if (blocks.length < 2 || !q || !a) return { reason: "打字卡需要题面与标准答案两个块" };
            return {
                draft: baseDraft("typed-answer", blocks.map(block => clip(block, ROUTED_PARSE_LIMITS.maxBlockLen)),
                    { kind: "advanced", mode: "typedAnswer" }, { question: q, answer: a, reason, routedBy }),
            };
        }
        case "multi-line": {
            const lines = asTextList(raw.items ?? raw.lines ?? raw.steps);
            const blocks = rawBlocks.length >= 2 ? rawBlocks : [asText(raw.q ?? raw.question ?? raw.prompt ?? ""), ...lines];
            if (blocks.length < 2) return { reason: "多行卡至少需要 2 个块" };
            const steps = asText(raw.subtype ?? raw.variant) === "steps" || raw?.steps === true;
            return {
                draft: baseDraft("multi-line", blocks.map(block => clip(block, ROUTED_PARSE_LIMITS.maxBlockLen)),
                    { kind: "advanced", mode: steps ? "multiLineSteps" : "multiLineAll" },
                    { question: blocks[0], answer: blocks.slice(1).join(" / "), reason, routedBy }),
            };
        }
        case "attr-qa": {
            const question = asText(raw.q ?? raw.question ?? (raw.attrs as any)?.question ?? "");
            const answer = asText(raw.a ?? raw.answer ?? (raw.attrs as any)?.answer ?? "");
            if (!question || !answer) return { reason: "属性问答卡缺少问题或答案" };
            const pluginData = {
                ...pickPluginData(raw),
                question: clip(question, ROUTED_PARSE_LIMITS.maxQuestionLen),
                answer: clip(answer, ROUTED_PARSE_LIMITS.maxAnswerLen),
                textFallback: `${question} → ${answer}`,
            };
            return {
                draft: baseDraft("attr-qa", [`${clip(question, ROUTED_PARSE_LIMITS.maxQuestionLen)} ==${clip(answer, ROUTED_PARSE_LIMITS.maxAnswerLen)}==`],
                    { kind: "plugin", typeName: "attr-qa" },
                    { question, answer, reason, routedBy },
                    { pluginData }),
            };
        }
        default:
            return { reason: `未知卡型：${String(type)}` };
    }
}

/** 从模型回复里取 JSON 数组（容忍围栏与前后噪声；与 parseCards 同策略） */
function extractJsonArray(raw: string): unknown[] {
    let text = String(raw ?? "").trim();
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fence) text = fence[1];
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start >= 0 && end > start) text = text.slice(start, end + 1);
    const arr = JSON.parse(text);
    if (!Array.isArray(arr)) throw new Error("not an array");
    return arr.flatMap((item: unknown) => (Array.isArray(item) ? item : [item]));
}

/**
 * 解析模型回复为卡型草稿。
 * - 单条不合格只拒绝该条（记入 rejected，UI 明示），不整体失败；
 * - 同内容重复条目自动合并（保留第一条），避免同批重复建卡；
 * - 上限 `limit`（默认 ROUTED_PARSE_LIMITS.maxCards）。
 */
export function parseRoutedCards(raw: string, opts: { limit?: number } = {}): RoutedParseResult {
    const limit = Math.max(1, Math.min(opts.limit ?? ROUTED_PARSE_LIMITS.maxCards, ROUTED_PARSE_LIMITS.maxCards));
    const rejected: RoutedParseResult["rejected"] = [];
    const cards: RoutedCardDraft[] = [];
    const warnings: string[] = [];
    let items: unknown[];
    try {
        items = extractJsonArray(raw);
    } catch {
        return { cards: [], rejected: [{ index: -1, reason: "模型回复不是可解析的 JSON 数组" }], warnings, summary: {} };
    }
    const seen = new Set<string>();
    items.slice(0, limit * 2).forEach((item, index) => {
        const built = buildDraft(item);
        if ("reason" in built) {
            rejected.push({ index, reason: built.reason });
            return;
        }
        const card = built.draft;
        if (cards.length >= limit) {
            rejected.push({ index, reason: `超出本次上限 ${limit} 张` });
            return;
        }
        if (seen.has(card.key)) {
            warnings.push(`第 ${index + 1} 条与前面条目内容相同，已合并（不重复建卡）`);
            return;
        }
        seen.add(card.key);
        cards.push(card);
    });
    if (cards.length === 0 && items.length > 0 && rejected.length === 0) {
        warnings.push("模型回复里没有可用的卡片条目");
    }
    return { cards, rejected, warnings, summary: summarizeRoutedCards(cards) };
}

/** 卡型分布（UI 徽标、报告统计共用） */
export function summarizeRoutedCards(cards: readonly RoutedCardDraft[]): Partial<Record<RoutedCardType, number>> {
    const out: Partial<Record<RoutedCardType, number>> = {};
    for (const card of cards) out[card.type] = (out[card.type] ?? 0) + 1;
    return out;
}

/** UI 用的卡型短标签（不新增 i18n 键：向导内已有大量中文字面量，保持一致） */
export function routedTypeLabel(type: RoutedCardType): string {
    switch (type) {
        case "qa": return "问答";
        case "cloze": return "挖空";
        case "cloze-group": return "分组挖空";
        case "choice": return "选择";
        case "ordered": return "有序";
        case "superblock": return "超级块";
        case "typed-answer": return "打字";
        case "multi-line": return "多行";
        case "attr-qa": return "属性问答";
        default: return String(type);
    }
}

/**
 * 「自动路由」指令（追加在 system 提示词末尾）。
 * 只声明卡型与字段契约，不承诺任何写入权限；材料仍在 `<untrusted_data>` 围栏内。
 */
export const ROUTED_CARDS_INSTRUCTION = [
    "【卡型路由】先判断每条知识点最适合的 3.9 原生卡型，再按该卡型输出：",
    "- qa：问答，字段 {\"type\":\"qa\",\"q\":\"题面\",\"a\":\"答案\"}；",
    "- cloze：单空/多空挖空，字段 {\"type\":\"cloze\",\"text\":\"题干 ==答案== 其余文本\"}（必须用 == 包住答案）；",
    "- cloze-group：分组挖空，字段 {\"type\":\"cloze-group\",\"blocks\":[\"块1含==答案==\",\"块2含==答案==\"]}；",
    "- choice：选择题，字段 {\"type\":\"choice\",\"stem\":\"题干\",\"options\":[\"选项A\",\"选项B\",\"选项C\"],\"correctOptionIndexes\":[0],\"multiple\":false}；",
    "- ordered：有序卡，字段 {\"type\":\"ordered\",\"items\":[\"第1步\",\"第2步\",\"第3步\"]}；",
    "- superblock：超级块，字段 {\"type\":\"superblock\",\"blocks\":[\"题面块\",\"答案块\"]}；",
    "- typed-answer：打字作答，字段 {\"type\":\"typed-answer\",\"q\":\"题面\",\"a\":\"标准答案\"}；",
    "- multi-line：多行揭示，字段 {\"type\":\"multi-line\",\"q\":\"题面\",\"items\":[\"第1行\",\"第2行\"]}；",
    "- attr-qa：属性问答，字段 {\"type\":\"attr-qa\",\"q\":\"问题\",\"a\":\"答案\",\"hint\":\"可选提示\"}。",
    "只输出 JSON 数组，不要任何解释；每个知识点一张卡，不要为凑数拆碎同一断言；",
    "答案必须能在材料中找到依据，不得编造数值/结论。",
].join("\n");

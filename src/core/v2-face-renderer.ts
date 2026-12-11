/**
 * SiYuan v3.9 Flashcard V2 多类型卡面渲染与解析辅助（纯逻辑，仅在 review chunk 中使用）
 * 覆盖：quick / basic / cloze / ordered / image-occlusion / multi-line / typed-answer / choice / plugin。
 * 绝不把当前考核组之外的答案遮蔽、也不在正面泄题；严格脱离 .protyle-wysiwyg 运行。
 *
 * v3.9 原生卡协议对齐（WO-02）：
 * - 引用 role 携带实体后缀（`option:<optionID>` / `answer:<blockID>` / `step:<stepID>`），
 *   只按整串相等判断会把答案块留在正面 → 正面直接泄题；
 * - 分组挖空同时存在单数 `groupID` 与复数 `groupIDs/showGroups/occlusionIDs`；
 * - 有序/逐空卡用 `stepIDs/contextStepIDs` 指定当前步与上下文步；
 * - 选择题的会话选项顺序在 `sessionCard.optionOrder`，动态干扰项在 `sessionCard.dynamicOptions`；
 * - 输入答案卡由 `TypedAnswerConfig` 描述多个可接受答案，答案绝不能出现在正面。
 */

import { sanitizeReviewCardDomHtml, V2_ACCEPTED_ANSWERS_ATTR } from "./card-face";

export interface V2FacePlan {
    sourceType: string;
    frontRefIDs: string[];
    backRefIDs: string[];
    /** 首个考核组（向后兼容；完整集合见 activeGroupIDs）。 */
    activeGroupID?: string;
    activeGroupIDs: string[];
    activeOcclusionIDs: string[];
    activeStepID?: string;
    activeStepIDs: string[];
    contextStepIDs: string[];
    choiceOptionOrder?: string[];
    /** 本次会话实际选项（按 optionOrder 归一后的 optionID/blockID）。 */
    choiceOptionIDs: string[];
    choiceMode?: "single" | "multiple";
    revealMode?: "all" | "steps";
    frontMode?: "hideAllAnswerOne" | "hideCurrent";
    /** typed-answer 的可接受答案（仅答案面/判分使用，绝不进正面）。 */
    typedAnswers: string[];
    typedAnswerConfig?: V2TypedAnswerSpec;
    /** 原生图片遮挡卡的解析块（答案面追加展示）。 */
    explanationBlockID?: string;
    isMultiBlock: boolean;
}

const SIYUAN_BLOCK_ID_RE = /^\d{14}-[0-9a-z]{7}$/;

export function isSiyuanBlockId(value: unknown): value is string {
    return typeof value === "string" && SIYUAN_BLOCK_ID_RE.test(value.trim());
}

/** 非块实体类型：这些引用不能拿去 getBlockDOM，只能作为选项/答案元数据。 */
const NON_BLOCK_ENTITY_TYPES = new Set([
    "option",
    "answer",
    "field",
    "asset",
    "group",
    "shape",
    "step",
    "tag",
    "card",
    "source",
    "datum",
    "row",
    "attribute",
]);

/** 3.9 引用 role 采用 `<kind>:<id>` 形式（如 `option:opt-1`、`answer:202612...-abcdefg`）。 */
const REF_PREFIX_RE = /^([a-z][a-z0-9_-]*)\s*:\s*(.+)$/i;

export interface V2RoleParts {
    raw: string;
    /** 前缀种类（无前缀时为整串）。 */
    base: string;
    /** 前缀后的实体 ID（无前缀时为空串）。 */
    suffix: string;
}

export function splitV2Role(role: unknown): V2RoleParts {
    const raw = String(role ?? "").trim().toLowerCase();
    if (!raw) return { raw: "", base: "", suffix: "" };
    const match = REF_PREFIX_RE.exec(raw);
    if (!match) return { raw, base: raw, suffix: "" };
    return { raw, base: match[1], suffix: match[2].trim() };
}

export interface V2ReferenceTarget {
    /** 原始 entityID */
    rawID: string;
    /** 实体种类（block / option / answer / ...） */
    kind: string;
    /** 去掉前缀后的实体 ID */
    id: string;
    role: V2RoleParts;
    /** 可用于 getBlockDOM 的块 ID（不可用时为空串） */
    blockID: string;
}

function splitEntityPrefix(raw: string): { kind: string; id: string } {
    const match = REF_PREFIX_RE.exec(raw);
    if (!match) return { kind: "", id: raw };
    return { kind: match[1].toLowerCase(), id: match[2].trim() };
}

/** 形如块 ID 的实体引用：空串/非块实体前缀（option:/answer:/asset: 等）一律不算。 */
function isBlockEntityID(value: unknown): boolean {
    const raw = String(value ?? "").trim();
    if (!raw) return false;
    const { kind } = splitEntityPrefix(raw);
    return !kind || !NON_BLOCK_ENTITY_TYPES.has(kind);
}

/**
 * 解析一条 V2 引用：兼容 `entityID="option:<id>"`、`entityType="option"`、
 * `role="answer:<id>"` 三种 3.9 原生写法，绝不把非块实体误当块 ID 去取 DOM。
 */
export function resolveV2Reference(ref: any): V2ReferenceTarget {
    const role = splitV2Role(ref?.role);
    const rawID = String(ref?.entityID ?? ref?.id ?? "").trim();
    const entityType = String(ref?.entityType ?? "").trim().toLowerCase();
    const prefixed = splitEntityPrefix(rawID);
    const entityKind = entityType || prefixed.kind || "block";
    const id = prefixed.kind && NON_BLOCK_ENTITY_TYPES.has(prefixed.kind) ? prefixed.id : rawID;
    const isBlockEntity = !entityType || entityType === "block" || entityType === "doc" || entityType === "paragraph";
    const blockID = isBlockEntity && isBlockEntityID(id) ? id : "";
    return { rawID, kind: entityKind, id, role, blockID };
}

/** 从引用里取真实块 ID：只有块实体、且 ID 形如思源块 ID 时才返回，否则空串。 */
export function resolveV2RefBlockID(ref: any): string {
    return resolveV2Reference(ref).blockID;
}

/**
 * 从 V2 接口返回的条目（getSessionQueue / queryCards / getRenderModel）中提取真实思源块 ID；
 * 若条目为无块独立 V2 卡或仅携带 V2 Source UUID，则返回空串 ""（严禁把 sourceID UUID 误当块 ID）。
 */
export function resolveV2BlockID(item: any): string {
    if (!item || typeof item !== "object") return "";
    const candidates: unknown[] = [
        item.sourceBlockID,
        item.primaryRefID,
        item.source?.primaryRefID,
        item.blockID,
        item.card?.blockID,
    ];
    for (const c of candidates) {
        if (isBlockEntityID(c)) return String(c).trim();
    }
    if (Array.isArray(item.references)) {
        for (const ref of item.references) {
            const blockID = resolveV2RefBlockID(ref);
            if (blockID) return blockID;
        }
    }
    return "";
}

function escapeV2Html(raw: string): string {
    return raw
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function pickV2FieldText(val: unknown): string {
    if (typeof val === "string") return val.trim();
    if (val && typeof val === "object") {
        const obj = val as Record<string, unknown>;
        for (const k of ["text", "content", "markdown", "prompt", "question", "answer", "title", "label", "value"]) {
            if (typeof obj[k] === "string" && String(obj[k]).trim()) {
                return String(obj[k]).trim();
            }
        }
    }
    return "";
}

function textToSafeParagraphHtml(text: string): string {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length === 0) return "";
    return `<div class="p">${lines.map(l => `<p>${escapeV2Html(l)}</p>`).join("")}</div>`;
}

// ---- 输入答案（typed-answer） ----

export interface V2TypedAnswerSpec {
    /** 多个可接受答案（按配置顺序，答案面/判分使用）。 */
    answers: string[];
    caseSensitive: boolean;
    trim: boolean;
    collapseWhitespace: boolean;
    ignorePunctuation: boolean;
    ignoreToneMarks: boolean;
    /** 允许 1 个字符编辑距离的模糊匹配（等价配置里 `fuzzy` / `editDistance>0`）。 */
    fuzzy: boolean;
}

const TYPED_ANSWER_SOURCE_TYPES = new Set([
    "typed-answer",
    "typedanswer",
    "typed_answer",
    "input-answer",
    "inputanswer",
    "type-answer",
    "fill-answer",
]);

export function isV2TypedAnswerSourceType(sourceType: unknown): boolean {
    return TYPED_ANSWER_SOURCE_TYPES.has(String(sourceType ?? "").trim().toLowerCase());
}

function pushAnswerCandidate(out: string[], value: unknown): void {
    if (value === null || value === undefined) return;
    if (typeof value === "string") {
        const raw = value.trim();
        if (!raw) return;
        // 原生配置允许把多答案写成换行/分号/竖线分隔的一行；逗号可能属于答案本身，不拆。
        const parts = raw.includes("\n") ? raw.split(/\r?\n/) : raw.split(/\s*[;；|]\s*/);
        for (const part of parts) {
            const clean = part.trim();
            if (clean && !out.includes(clean)) out.push(clean);
        }
        return;
    }
    if (Array.isArray(value)) {
        for (const item of value) pushAnswerCandidate(out, item);
        return;
    }
    if (typeof value === "object") {
        const obj = value as Record<string, unknown>;
        for (const key of [
            "answers",
            "acceptedAnswers",
            "correctAnswers",
            "acceptableAnswers",
            "accepted",
            "text",
            "answer",
            "value",
            "content",
            "label",
        ]) {
            if (key in obj) pushAnswerCandidate(out, obj[key]);
        }
    }
}

function readBoolean(value: unknown, fallback: boolean): boolean {
    if (typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value !== 0;
    if (typeof value === "string") {
        const raw = value.trim().toLowerCase();
        if (raw === "true" || raw === "1" || raw === "yes") return true;
        if (raw === "false" || raw === "0" || raw === "no") return false;
    }
    return fallback;
}

/**
 * 提取 3.9 `TypedAnswerConfig`（多可接受答案 + 大小写/空白/标点/音调/模糊规则）。
 * 兼容 renderModel（source.generationConfig / card.variantData / template）与裸 card。
 */
export function resolveV2TypedAnswerSpec(modelOrCard: any): V2TypedAnswerSpec | null {
    if (!modelOrCard || typeof modelOrCard !== "object") return null;
    const card = (modelOrCard.card && typeof modelOrCard.card === "object") ? modelOrCard.card : modelOrCard;
    const variant = (card?.variantData && typeof card.variantData === "object")
        ? card.variantData
        : ((modelOrCard.v2VariantData && typeof modelOrCard.v2VariantData === "object") ? modelOrCard.v2VariantData : {});
    const source = (modelOrCard.source && typeof modelOrCard.source === "object") ? modelOrCard.source : {};
    const gen = (source.generationConfig && typeof source.generationConfig === "object")
        ? source.generationConfig as Record<string, unknown>
        : {};
    const template = (modelOrCard.template && typeof modelOrCard.template === "object")
        ? modelOrCard.template as Record<string, unknown>
        : {};
    const frontSpec = (template.frontSpec && typeof template.frontSpec === "object")
        ? template.frontSpec as Record<string, unknown>
        : {};
    const backSpec = (template.backSpec && typeof template.backSpec === "object")
        ? template.backSpec as Record<string, unknown>
        : {};

    const configs: Array<Record<string, unknown>> = [];
    for (const host of [gen, variant, frontSpec, backSpec, modelOrCard]) {
        for (const key of ["typedAnswer", "typedAnswerConfig", "answerCheck", "answerConfig", "typed"]) {
            const value = host?.[key];
            if (value && typeof value === "object" && !Array.isArray(value)) {
                configs.push(value as Record<string, unknown>);
            }
        }
    }

    const answers: string[] = [];
    for (const host of [...configs, gen, variant, frontSpec, backSpec, modelOrCard]) {
        for (const key of [
            "answers",
            "acceptedAnswers",
            "correctAnswers",
            "acceptableAnswers",
            "expectedAnswers",
            "expected",
            "answer",
        ]) {
            if (host && key in host) pushAnswerCandidate(answers, (host as Record<string, unknown>)[key]);
        }
    }

    const configOf = (key: string): unknown => {
        for (const cfg of configs) {
            if (cfg[key] !== undefined) return cfg[key];
        }
        for (const host of [gen, variant]) {
            if (host[key] !== undefined) return host[key];
        }
        return undefined;
    };

    const editDistance = Number(configOf("editDistance") ?? configOf("maxEditDistance") ?? 0);
    const fuzzy = readBoolean(configOf("fuzzy"), false)
        || readBoolean(configOf("allowFuzzy"), false)
        || (Number.isFinite(editDistance) && editDistance > 0);
    const spec: V2TypedAnswerSpec = {
        answers,
        caseSensitive: readBoolean(configOf("caseSensitive"), false),
        trim: readBoolean(configOf("trim"), readBoolean(configOf("trimWhitespace"), true)),
        collapseWhitespace: readBoolean(configOf("collapseWhitespace"), readBoolean(configOf("normalizeWhitespace"), true)),
        ignorePunctuation: readBoolean(configOf("ignorePunctuation"), false),
        ignoreToneMarks: readBoolean(configOf("ignoreToneMarks"), readBoolean(configOf("toneMarks"), false)),
        fuzzy,
    };
    if (answers.length === 0 && configs.length === 0) return null;
    return spec;
}

function normalizeTypedAnswer(raw: string, spec: V2TypedAnswerSpec): string {
    let text = String(raw ?? "");
    if (spec.trim) text = text.trim();
    if (!spec.caseSensitive) text = text.toLowerCase();
    if (spec.collapseWhitespace) text = text.replace(/\s+/g, " ");
    if (spec.ignoreToneMarks) {
        text = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    }
    if (spec.ignorePunctuation) {
        text = text.replace(/[\p{P}\p{S}]/gu, "");
    }
    return text.replace(/\s+/g, " ").trim();
}

/** 单字符编辑距离（短答案足够；避免为纯逻辑模块引入依赖）。 */
function editDistanceWithin(a: string, b: string, max: number): boolean {
    if (Math.abs(a.length - b.length) > max) return false;
    const rows = a.length + 1;
    const cols = b.length + 1;
    let prev = Array.from({ length: cols }, (_, j) => j);
    for (let i = 1; i < rows; i++) {
        const cur = [i];
        for (let j = 1; j < cols; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
        }
        if (Math.min(...cur) > max) return false;
        prev = cur;
    }
    return prev[cols - 1] <= max;
}

/** 按 TypedAnswerConfig 校验用户输入是否命中任一可接受答案（供打字判分接入）。 */
export function matchesV2TypedAnswer(input: string, spec: V2TypedAnswerSpec | null | undefined): boolean {
    if (!spec || spec.answers.length === 0) return false;
    const normalizedInput = normalizeTypedAnswer(input, spec);
    if (!normalizedInput) return false;
    return spec.answers.some((answer) => {
        const normalizedAnswer = normalizeTypedAnswer(answer, spec);
        if (!normalizedAnswer) return false;
        if (normalizedInput === normalizedAnswer) return true;
        return spec.fuzzy && editDistanceWithin(normalizedInput, normalizedAnswer, 1);
    });
}

/**
 * 为无块独立 V2 卡片（Anki / 插件卡 / 仅存于 V2 表的卡）构造安全正反面 HTML。
 * 正面缺失时使用中性占位，绝不回落到背面/答案字段（否则无块卡的答案会直接印在正面）。
 */
export function buildV2FallbackFaceHtml(modelOrCard: any): { frontHtml: string; backHtml: string; hasBack: boolean } | null {
    if (!modelOrCard || typeof modelOrCard !== "object") return null;
    const card = (modelOrCard.card && typeof modelOrCard.card === "object") ? modelOrCard.card : modelOrCard;
    const vd = (card?.variantData && typeof card.variantData === "object")
        ? card.variantData
        : ((modelOrCard.v2VariantData && typeof modelOrCard.v2VariantData === "object") ? modelOrCard.v2VariantData : {});
    const pluginData = (modelOrCard.source?.pluginData && typeof modelOrCard.source.pluginData === "object")
        ? modelOrCard.source.pluginData
        : {};
    const frontSpec = modelOrCard.template?.frontSpec;
    const backSpec = modelOrCard.template?.backSpec;

    const frontText =
        pickV2FieldText(modelOrCard.v2Front) ||
        pickV2FieldText(modelOrCard.front) ||
        pickV2FieldText(card?.front) ||
        pickV2FieldText(vd?.front) ||
        pickV2FieldText(vd?.question) ||
        pickV2FieldText(vd?.prompt) ||
        pickV2FieldText(pluginData?.front) ||
        pickV2FieldText(pluginData?.question) ||
        pickV2FieldText(frontSpec) ||
        pickV2FieldText(modelOrCard.v2SourceTitle) ||
        pickV2FieldText(modelOrCard.sourceTitle) ||
        pickV2FieldText(vd?.text);

    const backText =
        pickV2FieldText(modelOrCard.v2Back) ||
        pickV2FieldText(modelOrCard.back) ||
        pickV2FieldText(card?.back) ||
        pickV2FieldText(vd?.back) ||
        pickV2FieldText(vd?.answer) ||
        pickV2FieldText(pluginData?.back) ||
        pickV2FieldText(pluginData?.answer) ||
        pickV2FieldText(backSpec);

    const typed = resolveV2TypedAnswerSpec(modelOrCard);
    const typedAnswers = typed?.answers ?? [];

    if (!frontText && !backText && typedAnswers.length === 0) return null;

    const frontHtml = frontText
        ? textToSafeParagraphHtml(frontText)
        : '<div class="p"><p data-v2-face-empty="true">［ 本题无独立题干，点击或按空格揭晓答案 ］</p></div>';
    const backParts = [
        backText ? textToSafeParagraphHtml(backText) : "",
        typedAnswers.length > 0
            ? `<div class="p lv-v2-typed-answers" ${V2_ACCEPTED_ANSWERS_ATTR}="${escapeV2Html(JSON.stringify(typedAnswers))}">${
                typedAnswers.map(answer => `<p>${escapeV2Html(answer)}</p>`).join("")
            }</div>`
            : "",
    ].filter(Boolean);
    const backHtml = backParts.join("");
    return {
        frontHtml,
        backHtml,
        hasBack: Boolean(backHtml),
    };
}

// ---- 卡面引用分组 ----

const REF_ROLE_FRONT = new Set([
    "question",
    "questions",
    "prompt",
    "stem",
    "front",
    "title",
    "cloze",
    "content",
    "main",
    "body",
    "context",
    "text",
]);

const REF_ROLE_BACK = new Set([
    "answer",
    "answers",
    "back",
    "line",
    "lines",
    "step",
    "steps",
    "explanation",
    "explanations",
    "explain",
    "solution",
    "note",
    "notes",
    "extra",
    "option",
    "options",
    "option-item",
    "distractor",
    "distractors",
    "choice",
    "choices",
    "correct",
    "correct-answer",
]);

const MULTI_LINE_SOURCE_TYPES = new Set([
    "multi-line",
    "multilineall",
    "multilinesteps",
    "ordered",
    "orderedsingle",
    "orderedcards",
]);

const CHOICE_SOURCE_TYPES = new Set(["choice", "choicesingle", "choicemultiple", "multiple-choice"]);

/** 单选/多选卡的选项引用（role=`option:<optionID>`）。 */
export interface V2ChoiceOptionRef {
    optionID: string;
    blockID: string;
    /** 会话 optionOrder 中的位置（未知为 -1）。 */
    order: number;
}

function sortChoiceOptionsBySessionOrder(
    options: V2ChoiceOptionRef[],
    optionOrder: string[] | undefined,
): V2ChoiceOptionRef[] {
    if (!optionOrder || optionOrder.length === 0) return options;
    const orderIndex = new Map<string, number>();
    optionOrder.forEach((id, index) => orderIndex.set(String(id), index));
    return [...options].sort((a, b) => {
        const ai = orderIndex.has(a.optionID) ? orderIndex.get(a.optionID)! : Number.MAX_SAFE_INTEGER;
        const bi = orderIndex.has(b.optionID) ? orderIndex.get(b.optionID)! : Number.MAX_SAFE_INTEGER;
        return ai - bi;
    }).map((option) => ({
        ...option,
        order: orderIndex.has(option.optionID) ? orderIndex.get(option.optionID)! : -1,
    }));
}

interface ClassifiedRefs {
    front: string[];
    back: string[];
    options: V2ChoiceOptionRef[];
}

function classifyFaceReferences(
    sourceType: string,
    sortedRefs: any[],
    optionOrder: string[] | undefined,
): ClassifiedRefs {
    const lower = sourceType.toLowerCase();
    const isChoice = CHOICE_SOURCE_TYPES.has(lower) || lower.startsWith("choice");
    const isMultiLine = MULTI_LINE_SOURCE_TYPES.has(lower) || lower.startsWith("multi-line") || lower.startsWith("multiline");
    const isTyped = isV2TypedAnswerSourceType(lower);
    const front: string[] = [];
    const back: string[] = [];
    const options: V2ChoiceOptionRef[] = [];

    sortedRefs.forEach((ref, index) => {
        const target = resolveV2Reference(ref);
        const base = target.role.base;
        const isOptionRole = base === "option" || base === "distractor" || base === "choice" || base === "option-item";
        // role 前缀本身就是 3.9 的实体类型：即使拿不到块 ID，也要当作选项/答案元数据。
        if (!target.blockID) {
            if (isChoice && (isOptionRole || base === "answer" || base === "correct")) {
                options.push({
                    optionID: target.role.suffix || target.id,
                    blockID: "",
                    order: -1,
                });
            }
            return;
        }
        if (base && REF_ROLE_BACK.has(base)) {
            if (isChoice && (isOptionRole || base === "answer" || base === "correct")) {
                options.push({ optionID: target.role.suffix || target.blockID, blockID: target.blockID, order: -1 });
            }
            back.push(target.blockID);
            return;
        }
        if (base && REF_ROLE_FRONT.has(base)) {
            front.push(target.blockID);
            return;
        }
        // 无 role 或未知 role：3.9 多块卡/输入答案卡的默认语义是
        // 「首个引用=题干，其余引用=答案」（原生输入答案模式同此定义）。
        if (index === 0 && front.length === 0) {
            front.push(target.blockID);
            return;
        }
        if (isChoice || isMultiLine || isTyped || index > 0) {
            back.push(target.blockID);
        } else {
            front.push(target.blockID);
        }
    });

    const sortedOptions = sortChoiceOptionsBySessionOrder(options, optionOrder);
    const orderedBack = isChoice
        ? [
            ...sortedOptions.map(option => option.blockID).filter((blockID): blockID is string => Boolean(blockID)),
            ...back.filter(blockID => !sortedOptions.some(option => option.blockID === blockID)),
        ]
        : back;
    return {
        front: [...new Set(front)],
        back: [...new Set(orderedBack)],
        options: sortedOptions,
    };
}

// ---- 分组挖空 / 逐步遮挡的复数协议 ----

function asStringArray(value: unknown): string[] {
    const out: string[] = [];
    const push = (item: unknown) => {
        if (typeof item === "string" && item.trim()) {
            const clean = item.trim();
            if (!out.includes(clean)) out.push(clean);
            return;
        }
        if (typeof item === "number" && Number.isFinite(item)) {
            const clean = String(item);
            if (!out.includes(clean)) out.push(clean);
            return;
        }
        if (item && typeof item === "object") {
            const obj = item as Record<string, unknown>;
            for (const key of ["id", "groupID", "groupId", "stepID", "stepId", "occlusionID", "occlusionId", "shapeID", "shapeId"]) {
                const nested = obj[key];
                if (typeof nested === "string" && nested.trim()) {
                    const clean = nested.trim();
                    if (!out.includes(clean)) out.push(clean);
                    return;
                }
            }
        }
    };
    if (Array.isArray(value)) value.forEach(push);
    else push(value);
    return out;
}

function occlusionGroupIDsOf(occlusion: any): string[] {
    const out: string[] = [];
    for (const key of ["groupIDs", "groupIds", "groups"]) {
        out.push(...asStringArray(occlusion?.[key]));
    }
    for (const key of ["groupID", "groupId", "group"]) {
        out.push(...asStringArray(occlusion?.[key]));
    }
    return [...new Set(out)];
}

function groupRefMatches(groupIDs: string[], groupRefs: string[]): boolean {
    if (groupIDs.length === 0 || groupRefs.length === 0) return false;
    const loweredGroups = groupIDs.map(id => id.toLowerCase());
    for (const ref of groupRefs) {
        const cleanRef = String(ref ?? "").trim();
        if (!cleanRef) continue;
        const loweredRef = cleanRef.toLowerCase();
        for (let i = 0; i < groupIDs.length; i++) {
            const lowered = loweredGroups[i];
            if (lowered === loweredRef) return true;
            if (lowered === `g${loweredRef}` || `g${lowered}` === loweredRef) return true;
        }
    }
    return false;
}

function collectGroupRefs(gen: Record<string, any>, variantData: Record<string, any>): string[] {
    const out: string[] = [];
    const push = (value: unknown) => {
        for (const id of asStringArray(value)) {
            if (!out.includes(id)) out.push(id);
        }
    };
    push(variantData.groupID);
    push(variantData.groupId);
    push(variantData.groupIDs);
    push(variantData.groupIds);
    push(variantData.group);
    push(gen.groupID);
    push(gen.groupId);
    push(gen.groupIDs);
    push(gen.groupIds);
    push(gen.showGroups);
    push(gen.showGroupIDs);
    push(gen.showGroupIds);
    push(gen.activeGroupID);
    push(gen.activeGroupIDs);
    return out;
}

function collectStepRefs(gen: Record<string, any>, variantData: Record<string, any>, keys: string[]): string[] {
    const out: string[] = [];
    for (const host of [variantData, gen]) {
        for (const key of keys) {
            for (const id of asStringArray(host?.[key])) {
                if (!out.includes(id)) out.push(id);
            }
        }
    }
    return out;
}

interface V2OcclusionResolution {
    activeGroupIDs: string[];
    activeOcclusionIDs: string[];
    activeStepIDs: string[];
    contextStepIDs: string[];
}

/**
 * 收集当前卡要遮蔽的遮挡 ID：3.9 同时使用单数 `groupID` 与复数
 * `groupIDs/showGroups/occlusionIDs`，逐空卡再用 `stepIDs/contextStepIDs` 指定当前步。
 * 完全没有分组/步骤线索但存在 occlusions 时按「全遮」处理——宁可多遮，不可正面泄题。
 */
export function resolveV2OcclusionIDs(gen: Record<string, any>, variantData: Record<string, any>): V2OcclusionResolution {
    const groupRefs = collectGroupRefs(gen, variantData);
    const activeStepIDs = collectStepRefs(gen, variantData, [
        "stepID",
        "stepId",
        "stepIDs",
        "stepIds",
        "activeStepID",
        "activeStepId",
        "activeSteps",
        "currentStepID",
        "currentStepId",
    ]);
    const contextStepIDs = collectStepRefs(gen, variantData, [
        "contextStepIDs",
        "contextStepIds",
        "contextSteps",
        "contextStepID",
    ]);
    const occlusions: any[] = Array.isArray(gen.occlusions)
        ? gen.occlusions
        : (Array.isArray(gen.occlusionList) ? gen.occlusionList : []);
    const groups: any[] = Array.isArray(gen.groups) ? gen.groups : [];
    const steps: any[] = Array.isArray(gen.steps) ? gen.steps : [];

    const activeOcclusionIDs: string[] = [];
    const addOcclusion = (value: unknown) => {
        for (const id of asStringArray(value)) {
            if (!activeOcclusionIDs.includes(id)) activeOcclusionIDs.push(id);
        }
    };

    // ① 显式 ID 列表（视口/会话已算好当前组时直接给 occlusionIDs）。
    for (const key of [
        "occlusionIDs",
        "occlusionIds",
        "activeOcclusionIDs",
        "activeOcclusionIds",
        "showOcclusionIDs",
        "showOcclusions",
    ]) {
        addOcclusion(gen[key]);
        addOcclusion(variantData[key]);
    }
    addOcclusion(variantData.occlusionID);
    addOcclusion(variantData.occlusionId);

    // ② groups[].occlusionIDs：当前组的所有挖空。
    for (const group of groups) {
        const groupID = String(group?.id ?? "").trim();
        if (!groupID) continue;
        if (groupRefs.length > 0 && groupRefMatches([groupID], groupRefs)) {
            addOcclusion(group?.occlusionIDs ?? group?.occlusionIds ?? group?.shapeIDs);
        }
    }

    // ③ occlusions[]：按 groupIDs（复数）或 stepIDs 命中。
    for (const occlusion of occlusions) {
        const occlusionID = String(occlusion?.id ?? occlusion?.occlusionID ?? "").trim();
        if (!occlusionID) continue;
        const occlusionStepIDs = asStringArray(occlusion?.stepIDs ?? occlusion?.stepIds ?? occlusion?.stepID);
        const stepMatches = activeStepIDs.length > 0
            && occlusionStepIDs.some(stepID => activeStepIDs.includes(stepID));
        const groupMatches = groupRefs.length > 0
            && groupRefMatches(occlusionGroupIDsOf(occlusion), groupRefs);
        if (stepMatches || groupMatches) addOcclusion(occlusionID);
    }

    // ④ steps[]：当前步内的 occlusionIDs / shapeIDs。
    for (const step of steps) {
        const stepID = String(step?.id ?? step?.stepID ?? "").trim();
        if (!stepID || !activeStepIDs.includes(stepID)) continue;
        addOcclusion(step?.occlusionIDs ?? step?.occlusionIds);
        addOcclusion(step?.shapeIDs);
    }

    // ⑤ 解析不到任何当前组/当前步：存在 occlusions 就全遮（防「有红框、无遮罩」正面泄题）。
    //    hide-one 模式下非目标组本就是 other-open（透明），全遮不会误挡上下文。
    if (activeOcclusionIDs.length === 0) {
        for (const occlusion of occlusions) {
            const occlusionID = String(occlusion?.id ?? occlusion?.occlusionID ?? "").trim();
            if (occlusionID) addOcclusion(occlusionID);
        }
    }

    return {
        activeGroupIDs: groupRefs,
        activeOcclusionIDs,
        activeStepIDs,
        contextStepIDs,
    };
}

function collectExplanationBlockID(gen: Record<string, any>, variantData: Record<string, any>): string {
    const candidates: unknown[] = [
        variantData.explanationBlockID,
        variantData.explanationBlockId,
        gen.explanationBlockID,
        gen.explanationBlockId,
    ];
    const images = Array.isArray(gen.images) ? gen.images : [];
    for (const image of images) {
        candidates.push(image?.explanationBlockID, image?.explanationBlockId);
    }
    for (const key of ["imageConfig", "imageOcclusion", "occlusionConfig"]) {
        const nested = gen[key];
        if (nested && typeof nested === "object") {
            candidates.push((nested as Record<string, unknown>).explanationBlockID, (nested as Record<string, unknown>).explanationBlockId);
        }
    }
    for (const candidate of candidates) {
        if (isSiyuanBlockId(candidate)) return String(candidate).trim();
    }
    return "";
}

/** 3.9 原生卡的 generationConfig 结构（含多图 imageConfig 数组）。 */
export function buildV2FacePlan(model: any, sessionCard?: any): V2FacePlan {
    const sourceType = String(model?.source?.sourceType ?? "quick").trim() || "quick";
    const refs: any[] = Array.isArray(model?.references) ? model.references : [];
    const sortedRefs = [...refs].sort((a, b) => Number(a?.sort ?? 0) - Number(b?.sort ?? 0));
    const gen = (model?.source?.generationConfig && typeof model.source.generationConfig === "object")
        ? model.source.generationConfig as Record<string, any>
        : {};
    const variantData = (model?.card?.variantData && typeof model.card.variantData === "object")
        ? model.card.variantData as Record<string, any>
        : {};
    const variantKey = String(model?.card?.variantKey ?? "");
    const lowerSourceType = sourceType.toLowerCase();

    const sessionOptionOrder = Array.isArray(sessionCard?.optionOrder)
        ? sessionCard.optionOrder.map((value: unknown) => String(value))
        : undefined;

    const classified = classifyFaceReferences(sourceType, sortedRefs, sessionOptionOrder);
    let frontRefIDs = classified.front;
    let backRefIDs = classified.back;

    // 正反向问答：反向卡把答案块放正面、问题块放背面。
    const reversed = variantKey === "reverse" || variantData.direction === "backward";
    if ((lowerSourceType === "qa" || lowerSourceType === "basic") && reversed) {
        const swapped = frontRefIDs;
        frontRefIDs = backRefIDs;
        backRefIDs = swapped;
    }
    if (frontRefIDs.length === 0 && sortedRefs[0]) {
        const firstBlockID = resolveV2RefBlockID(sortedRefs[0]);
        if (firstBlockID) frontRefIDs = [firstBlockID];
    }

    const occlusion = resolveV2OcclusionIDs(gen, variantData);
    const typedAnswerConfig = isV2TypedAnswerSourceType(sourceType) || isV2TypedAnswerSourceType(lowerSourceType)
        ? (resolveV2TypedAnswerSpec(model) ?? undefined)
        : undefined;
    const explanationBlockID = collectExplanationBlockID(gen, variantData);
    if (explanationBlockID && !frontRefIDs.includes(explanationBlockID) && !backRefIDs.includes(explanationBlockID)) {
        backRefIDs = [...backRefIDs, explanationBlockID];
    }

    const choiceOptionIDs = classified.options
        .map(option => option.optionID || option.blockID)
        .filter(Boolean);

    return {
        sourceType,
        frontRefIDs,
        backRefIDs,
        activeGroupID: occlusion.activeGroupIDs[0],
        activeGroupIDs: occlusion.activeGroupIDs,
        activeOcclusionIDs: occlusion.activeOcclusionIDs,
        activeStepID: occlusion.activeStepIDs[0],
        activeStepIDs: occlusion.activeStepIDs,
        contextStepIDs: occlusion.contextStepIDs,
        choiceOptionOrder: sessionOptionOrder,
        choiceOptionIDs,
        choiceMode: gen.mode === "multiple" || lowerSourceType === "choicemultiple"
            ? "multiple"
            : (lowerSourceType.startsWith("choice") ? "single" : undefined),
        revealMode: gen.revealMode === "steps" || lowerSourceType === "multilinesteps"
            ? "steps"
            : (lowerSourceType.startsWith("multi") ? "all" : undefined),
        frontMode: gen.frontMode === "hideCurrent" ? "hideCurrent" : (lowerSourceType.includes("occlusion") ? "hideAllAnswerOne" : undefined),
        typedAnswers: typedAnswerConfig?.answers ?? [],
        ...(typedAnswerConfig ? { typedAnswerConfig } : {}),
        ...(explanationBlockID ? { explanationBlockID } : {}),
        isMultiBlock: sortedRefs.length > 1 || backRefIDs.length > 0,
    };
}

/**
 * 分组挖空卡 DOM 字符串脱敏：仅遮蔽 `activeOcclusionIDs` 命中的 `data-occlusion-id` 元素，
 * 保留其他分组的明文作为复习上下文。
 *
 * 必须走 `<template>` DOM 解析：旧实现用正则匹配「开始标签 → 首个闭合标签」，
 * 遇到嵌套标签（`<span data-occlusion-id><strong>答案</strong></span>`）会把 `</strong>`
 * 当成结束标签，剩余文本原样留在正面 → 直接泄题。DOM 解析按最外层命中元素整体挖空。
 * 遮蔽态不把答案写进 DOM（连 data-* 也不写），从根上避免复制/读屏泄题；
 * 答案面由调用方用 `reveal = true` 从同一份原始 HTML 重新生成。
 */
export function applyV2ClozeMaskToHtml(html: string, activeOcclusionIDs: string[], reveal = false): string {
    const raw = String(html ?? "");
    if (!raw || activeOcclusionIDs.length === 0) return raw;
    if (typeof document === "undefined") {
        // 无 DOM 环境（SSR/单测误用）无法安全解析：返回空白而不是原文，宁可不显示也不泄题。
        return "";
    }
    const template = document.createElement("template");
    template.innerHTML = raw;
    const active = new Set(activeOcclusionIDs.map(id => String(id).trim()).filter(Boolean));
    if (active.size === 0) return raw;
    const decorations = ".protyle-attr, .protyle-action, .protyle-gutters, .lv-card-badge-pill";
    const candidates = Array.from(template.content.querySelectorAll("[data-occlusion-id]"));
    const targets = candidates.filter((el) => {
        if (el.closest(decorations)) return false;
        const id = String(el.getAttribute("data-occlusion-id") ?? "").trim();
        if (!active.has(id)) return false;
        // 只处理最外层命中元素：内层命中元素随外层一起被遮蔽，避免重复包裹。
        let parent: Element | null = el.parentElement;
        while (parent) {
            const parentID = String(parent.getAttribute?.("data-occlusion-id") ?? "").trim();
            if (parentID && active.has(parentID)) return false;
            parent = parent.parentElement;
        }
        return true;
    });
    if (targets.length === 0) return template.innerHTML;

    for (const el of targets) {
        if (reveal) {
            el.classList.add("lv-v2-cloze-revealed");
            el.removeAttribute("aria-hidden");
            continue;
        }
        const blank = document.createElement("span");
        blank.className = "lv-v2-cloze-blank";
        blank.setAttribute("aria-label", "挖空遮蔽");
        blank.setAttribute("aria-hidden", "true");
        blank.textContent = "[…]";
        el.setAttribute("aria-hidden", "true");
        el.classList.add("lv-v2-cloze-masked");
        const isMedia = el.matches("img, svg, canvas, audio, video, input, textarea, [data-type='inline-math'], [data-type='math'], .katex");
        if (isMedia) {
            // 媒体/公式/输入框无法用子节点遮蔽：整元素替换，避免图片或公式本体留在正面。
            el.replaceWith(blank);
        } else {
            el.replaceChildren(blank);
        }
    }
    return template.innerHTML;
}

/** Preserve paragraph layout; a stale V2 group falls back to native cloze marks. */
export function buildV2SuperblockClozeFaces(html: string, activeOcclusionIDs: string[]) {
    if (!activeOcclusionIDs.length || typeof document === "undefined") return null;
    const template = document.createElement("template");
    template.innerHTML = html;
    const root = template.content.querySelector("[data-type='NodeSuperBlock'], .sb");
    if (!root) return null;
    const active = new Set(activeOcclusionIDs);
    const selector = "[data-occlusion-id]";
    const decorations = ".protyle-attr, .protyle-action, .protyle-gutters, .lv-card-badge-pill";
    const targets = Array.from(root.querySelectorAll(selector)).filter(el =>
        !el.closest(decorations) && active.has(el.getAttribute("data-occlusion-id") ?? ""));
    if (!targets.length) return null;
    targets.forEach(el => el.classList.add("lv-v2-cloze-revealed"));
    const answerHtml = template.innerHTML;
    targets.forEach((el, index) => {
        if (!root.contains(el)) return; // An enclosing occlusion already hid this target.
        const slot = document.createElement("span");
        slot.setAttribute("data-type", "mark");
        slot.setAttribute("data-cloze-idx", String(index + 1));
        const isMedia = el.matches("img, svg, canvas, audio, video, [data-type='inline-math'], [data-type='math'], .katex");
        const isBlock = el.hasAttribute("data-node-id") && !isMedia;
        const richHtml = isBlock || el.matches("mark, span[data-type='mark']") ? el.innerHTML : el.outerHTML;
        const answer = (el.textContent ?? "").trim() || el.getAttribute("data-content")?.trim() || el.getAttribute("alt")?.trim() || "";
        slot.setAttribute("data-real-answer", answer);
        if (richHtml.includes("<")) {
            const safeHtml = sanitizeReviewCardDomHtml(richHtml);
            if (safeHtml) slot.setAttribute("data-real-html", safeHtml);
        }
        slot.setAttribute("aria-hidden", "true");
        slot.className = "lv-v2-cloze-blank";
        slot.textContent = "[…]";
        el.classList.remove("lv-v2-cloze-revealed");
        // Preserve actual block nodes, but remove inline targets themselves (e.g. an image with src).
        if (isBlock) el.replaceChildren(slot);
        else el.replaceWith(slot);
    });
    return { frontHtml: template.innerHTML, answerHtml };
}

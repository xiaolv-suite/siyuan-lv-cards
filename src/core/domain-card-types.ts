import { sanitizeLvUserError } from "@/libs/lv-notice-kit";
/**
 * WO-13 轨 D：听写 / 手写 / 代码填空 三类「领域卡型」（3.9 原生 `plugin:*` 卡型）。
 *
 * 为什么单独成模块：`src/api/v2-plugin-types.ts` 的 `LV_PLUGIN_TYPE_NAMES` 白名单只含
 * attr-qa / exam-quiz / sequence（已完成交付，本轨不改它），`createPluginCardSource` 会按
 * 白名单直接拒绝域卡型，因此这里自带一份建源实现（顺序与内核要求完全一致）。
 *
 * 本模块保持「纯逻辑、零 siyuan 依赖」：只依赖同样是纯契约的 `../api/v2-plugin-types`
 * 与本地 `./field-diff`，所有网络动作经 `FlashcardPluginTransport` 注入，happy-dom 可单测。
 *
 * 3.9 内核硬约束（见 v2-plugin-types.ts 头部注释与频道记忆 channel/siyuan39-plugin-cardtypes）：
 * ① 卡源必带非空 `pluginData.textFallback`、`pluginNamespace`、`pluginDataVersion > 0`、
 *    非空 `generationConfig`、`status:"active"`、≥1 条 cardSourceRef；
 * ② 顺序不可换：schema + static 模板 + 卡源 + 引用同一 `mutateEntities` 批 → `reconcileSource`
 *    → 入组；卡片不能走 mutateEntities（内核："flashcard entity type [card] must use its
 *    dedicated API"）；
 * ③ `answerController.check()` 必须严格同步（内核用 thenable 检测判失败）；没有依据时返回
 *    `correct: null`，绝不假成功；
 * ④ 原生对 `plugin:*` 卡型关闭行内编辑与草稿预览，`registration.edit` 是唯一编辑入口；
 * ⑤ 渲染只读 `source.pluginData`，绝不改用户 Markdown / 块属性。
 */

import {
    LV_PLUGIN_NAMESPACE,
    PluginTypeContractError,
    buildPluginSourcePayload,
    parsePluginSourceType,
    pluginSourceTypeOf,
    validatePluginData,
    type FlashcardPluginCreateContext,
    type FlashcardPluginEditContext,
    type FlashcardPluginRenderContext,
    type FlashcardPluginRenderModel,
    type FlashcardPluginRenderResult,
    type FlashcardPluginTransport,
    type FlashcardPluginTypeRegistration,
    type FlashcardTypeHost,
} from "../api/v2-plugin-types";
import { charDiff } from "./field-diff";

/** 本轨三类领域卡型（顺序即原生卡型下拉展示顺序） */
export const DOMAIN_CARD_TYPE_NAMES = ["dictation", "handwriting", "code-fill"] as const;
export type DomainCardTypeName = (typeof DOMAIN_CARD_TYPE_NAMES)[number];

/** 单个用户输入字段的字符上限（外部输入先限长再落库，超限直接报错，不静默截断） */
const FIELD_MAX_CHARS = 20_000;
/** 单张代码填空卡的空数量上限（正则会逐空扫描，上限防炸） */
const MAX_CODE_BLANKS = 64;
/** `{{blankID}}` 占位语法：ID 只允许字母数字下划线连字符，与卡型名同一字符集 */
const BLANK_PLACEHOLDER_RE = /\{\{([A-Za-z0-9_-]{1,64})\}\}/g;
const BLANK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const DOMAIN_DISPLAY_NAMES: Record<DomainCardTypeName, string> = {
    dictation: "听写（小驴）",
    handwriting: "手写（小驴）",
    "code-fill": "代码填空（小驴）",
};

export function isDomainCardTypeName(v: unknown): v is DomainCardTypeName {
    return typeof v === "string" && (DOMAIN_CARD_TYPE_NAMES as readonly string[]).includes(v);
}

// ---------------------------------------------------------------------------
// 基础工具：类型守卫 / 限长 / 归一化比较
// ---------------------------------------------------------------------------

function asRecord(raw: unknown, typeName: string): Record<string, unknown> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new PluginTypeContractError(`${typeName} 的 pluginData 必须是对象`);
    }
    return raw as Record<string, unknown>;
}

/** 去空白的文本字段；非字符串一律当空（外部输入不信任 typeof） */
function trimmed(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

/** 原始文本（保留首尾空白，代码答案里空格有意义） */
function rawText(value: unknown): string {
    return typeof value === "string" ? value : "";
}

function pushTooLong(issues: string[], label: string, value: string): void {
    if (value.length > FIELD_MAX_CHARS) {
        issues.push(`${label} 超过 ${FIELD_MAX_CHARS} 字符上限（当前 ${value.length} 字符）`);
    }
}

/** 语速 clamp 到 0.5–2；非数字（含 NaN/字符串数字）回落 undefined 而不是写入脏值 */
function clampRate(value: unknown): number | undefined {
    const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
    if (!Number.isFinite(n)) return undefined;
    return Math.min(2, Math.max(0.5, n));
}

/** 听写比较口径：去首尾空白、折叠内部空白；按需忽略标点与大小写 */
function normalizeDictationText(
    value: string,
    options: { caseSensitive?: boolean; ignorePunctuation?: boolean },
): string {
    let out = value.trim().replace(/\s+/g, " ");
    if (options.ignorePunctuation !== false) {
        // \p{P} = Unicode 标点（中英文逗号/句号/问号等），保留数字与符号（避免把 +1 判错）
        out = out.replace(/\p{P}/gu, "");
    }
    if (options.caseSensitive !== true) out = out.toLowerCase();
    return out;
}

/** 代码填空比较口径：单行空内的空白默认折叠（缩进空格不参与判分），大小写按空配置 */
function normalizeBlankText(
    value: string,
    options: { caseSensitive?: boolean; ignoreWhitespace?: boolean },
): string {
    let out = value.trim();
    if (options.ignoreWhitespace !== false) out = out.replace(/\s+/g, " ");
    if (options.caseSensitive !== true) out = out.toLowerCase();
    return out;
}

/** normalize 的最后一关：textFallback 非空 + 体积上限（与内核同一判据，提前在插件侧抛） */
function assertPluginData(pluginData: Record<string, unknown>, typeName: string): void {
    const issues = validatePluginData(pluginData);
    if (issues.length > 0) {
        throw new PluginTypeContractError(`${typeName} 的 pluginData 不合法`, issues);
    }
}

function createID(): string {
    try {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
    } catch {
        // 受限环境兜底
    }
    return `lv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function dedupeBlockIDs(blockIDs: readonly unknown[] | undefined): string[] {
    return [...new Set((blockIDs ?? []).map(id => String(id ?? "").trim()).filter(Boolean))];
}

// ---------------------------------------------------------------------------
// pluginData 结构与 normalize
// ---------------------------------------------------------------------------

export interface DictationPluginData {
    textFallback: string;
    prompt: string;
    answer: string;
    language?: string;
    rate?: number;
    hint?: string;
    caseSensitive?: boolean;
    ignorePunctuation?: boolean;
}

export interface HandwritingPluginData {
    textFallback: string;
    prompt: string;
    reference?: string;
    judgement: "self" | "strokeCount";
    strokeCount?: number;
    guide?: string;
}

export interface CodeBlank {
    id: string;
    answer: string;
    hint?: string;
    caseSensitive?: boolean;
    ignoreWhitespace?: boolean;
}

export interface CodeFillPluginData {
    textFallback: string;
    language?: string;
    code: string;
    blanks: CodeBlank[];
    title?: string;
}

/**
 * 听写载荷：prompt / answer 都必填（缺任一即抛错，绝不让内核回退到半残的 textFallback 渲染）。
 * textFallback 由 prompt + answer 自动派生，保证非空。
 */
export function normalizeDictationData(raw: Record<string, unknown>): DictationPluginData {
    const rec = asRecord(raw, "dictation");
    const prompt = trimmed(rec.prompt);
    const answer = trimmed(rec.answer);
    const issues: string[] = [];
    if (!prompt) issues.push("prompt 为空（听写卡必须给出提示文本，例如单词/句子）");
    if (!answer) issues.push("answer 为空（听写卡必须给出可判定的答案）");
    pushTooLong(issues, "prompt", prompt);
    pushTooLong(issues, "answer", answer);
    if (issues.length > 0) throw new PluginTypeContractError("dictation 载荷不完整", issues);

    const data: DictationPluginData = {
        textFallback: trimmed(rec.textFallback) || `听写：${prompt} → ${answer}`,
        prompt,
        answer,
        language: trimmed(rec.language) || undefined,
        rate: clampRate(rec.rate),
        hint: trimmed(rec.hint) || undefined,
        caseSensitive: rec.caseSensitive === true,
        // 听写默认忽略标点（口述/听写场景下问号句号不参与判分）
        ignorePunctuation: rec.ignorePunctuation !== false,
    };
    assertPluginData(data as unknown as Record<string, unknown>, "dictation");
    return data;
}

/**
 * 手写载荷：judgement 缺省 "self"（自己判对错）；strokeCount 模式必须给正整数笔数，
 * 否则内核会把所有作答都判错，所以这里直接拒绝。
 */
export function normalizeHandwritingData(raw: Record<string, unknown>): HandwritingPluginData {
    const rec = asRecord(raw, "handwriting");
    const prompt = trimmed(rec.prompt);
    const reference = trimmed(rec.reference);
    const guide = trimmed(rec.guide);
    const judgementRaw = trimmed(rec.judgement);
    const judgement: HandwritingPluginData["judgement"] = judgementRaw === "strokeCount" ? "strokeCount" : "self";
    const issues: string[] = [];
    if (!prompt) issues.push("prompt 为空（手写卡必须给出题干）");
    if (judgementRaw && judgementRaw !== "self" && judgementRaw !== "strokeCount") {
        issues.push(`judgement 只能是 self 或 strokeCount，收到 ${judgementRaw}`);
    }
    pushTooLong(issues, "prompt", prompt);
    pushTooLong(issues, "reference", reference);
    let strokeCount: number | undefined;
    if (judgement === "strokeCount") {
        const n = typeof rec.strokeCount === "number" ? rec.strokeCount : Number(trimmed(rec.strokeCount));
        if (!Number.isInteger(n) || n <= 0) {
            issues.push("judgement=strokeCount 时必须给出正整数 strokeCount（否则任何作答都会被判错）");
        } else {
            strokeCount = n;
        }
    }
    if (issues.length > 0) throw new PluginTypeContractError("handwriting 载荷不完整", issues);

    const data: HandwritingPluginData = {
        textFallback: trimmed(rec.textFallback) || `${prompt} → ${reference || "（自评）"}`,
        prompt,
        reference: reference || undefined,
        judgement,
        strokeCount,
        guide: guide || undefined,
    };
    assertPluginData(data as unknown as Record<string, unknown>, "handwriting");
    return data;
}

function findPlaceholderIDs(code: string): string[] {
    const ids: string[] = [];
    // 每次新建正则：模块级 /g 正则的 lastIndex 会跨调用泄漏
    const re = new RegExp(BLANK_PLACEHOLDER_RE.source, "g");
    let match = re.exec(code);
    while (match !== null) {
        ids.push(match[1]);
        match = re.exec(code);
    }
    return ids;
}

/** 用答案回填占位（背面展示「完整代码」用；不做任何 HTML 解析，只做字符串替换） */
export function fillCodeTemplate(code: string, blanks: readonly CodeBlank[]): string {
    const byID = new Map(blanks.map(blank => [blank.id, blank.answer]));
    const re = new RegExp(BLANK_PLACEHOLDER_RE.source, "g");
    return String(code ?? "").replace(re, (whole, id: string) => byID.get(id) ?? whole);
}

interface CodeTemplatePart {
    kind: "text" | "blank";
    text: string;
    id?: string;
}

/** 把代码按 `{{id}}` 切成「文本片段 / 空」序列，渲染正面时逐段建 DOM */
function splitCodeTemplate(code: string): CodeTemplatePart[] {
    const parts: CodeTemplatePart[] = [];
    const re = new RegExp(BLANK_PLACEHOLDER_RE.source, "g");
    let cursor = 0;
    let match = re.exec(code);
    while (match !== null) {
        if (match.index > cursor) parts.push({ kind: "text", text: code.slice(cursor, match.index) });
        parts.push({ kind: "blank", text: match[0], id: match[1] });
        cursor = match.index + match[0].length;
        match = re.exec(code);
    }
    if (cursor < code.length) parts.push({ kind: "text", text: code.slice(cursor) });
    return parts;
}

/**
 * 代码填空载荷：code 必须含 `{{blankId}}` 占位、至少 1 个空、每个空都要有占位（双向一一对应），
 * 否则正面的输入框与答案对不上，宁可报错也不生成错卡。
 */
export function normalizeCodeFillData(raw: Record<string, unknown>): CodeFillPluginData {
    const rec = asRecord(raw, "code-fill");
    const code = rawText(rec.code).replace(/\r\n/g, "\n");
    const issues: string[] = [];
    if (!code.trim()) issues.push("code 为空（代码填空卡必须给出代码）");
    pushTooLong(issues, "code", code);

    const placeholders = findPlaceholderIDs(code);
    if (code.trim() && placeholders.length === 0) {
        issues.push("code 里没有任何 {{空ID}} 占位（用 {{b1}} 这类标记挖空）");
    }
    if (placeholders.length > MAX_CODE_BLANKS) {
        issues.push(`单卡最多 ${MAX_CODE_BLANKS} 个空（当前 ${placeholders.length} 个）`);
    }
    if (new Set(placeholders).size !== placeholders.length) {
        issues.push("code 里同一个空 ID 出现了多次（每个空只能有一个占位）");
    }

    const rawBlanks = Array.isArray(rec.blanks) ? rec.blanks : [];
    const blanks: CodeBlank[] = [];
    rawBlanks.forEach((item, index) => {
        const itemRec = (item ?? {}) as Record<string, unknown>;
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            issues.push(`第 ${index + 1} 个空不是对象`);
            return;
        }
        const id = trimmed(itemRec.id);
        const answer = rawText(itemRec.answer);
        if (!id) {
            issues.push(`第 ${index + 1} 个空缺少 id`);
            return;
        }
        if (!BLANK_ID_RE.test(id)) {
            issues.push(`空 ID 只允许字母、数字、下划线、连字符：${id}`);
            return;
        }
        if (!answer.trim()) {
            issues.push(`空 ${id} 缺少答案`);
            return;
        }
        pushTooLong(issues, `空 ${id} 的答案`, answer);
        blanks.push({
            id,
            answer,
            hint: trimmed(itemRec.hint) || undefined,
            caseSensitive: itemRec.caseSensitive === true,
            ignoreWhitespace: itemRec.ignoreWhitespace !== false,
        });
    });
    if (blanks.length === 0 && rawBlanks.length === 0) {
        issues.push("至少需要 1 个空（blanks 为空）");
    }

    const blankIDs = new Set(blanks.map(blank => blank.id));
    for (const placeholderID of new Set(placeholders)) {
        if (!blankIDs.has(placeholderID)) issues.push(`占位 {{${placeholderID}}} 没有对应的空定义`);
    }
    for (const id of blankIDs) {
        if (!placeholders.includes(id)) issues.push(`空 ${id} 在 code 里没有 {{${id}}} 占位`);
    }
    if (issues.length > 0) throw new PluginTypeContractError("code-fill 载荷不完整", issues);

    const language = trimmed(rec.language);
    const data: CodeFillPluginData = {
        textFallback: trimmed(rec.textFallback)
            || `代码填空${language ? `（${language}）` : ""}：\n${fillCodeTemplate(code, blanks)}`,
        language: language || undefined,
        code,
        blanks,
        title: trimmed(rec.title) || undefined,
    };
    assertPluginData(data as unknown as Record<string, unknown>, "code-fill");
    return data;
}

// ---------------------------------------------------------------------------
// 卡面样式（只注入 .lv-dct-* 命名空间，全部走 lv-kit 令牌，深浅主题自适应）
// ---------------------------------------------------------------------------

export const DOMAIN_CARD_STYLE_ID = "lv-domain-card-styles";

const DOMAIN_CARD_CSS = `
.lv-dct{display:flex;flex-direction:column;gap:var(--lv-space-unit,8px);font:inherit;color:var(--lv-color-text,inherit);}
.lv-dct__section{display:flex;flex-direction:column;gap:var(--lv-space-hairline,2px);}
.lv-dct__label{font-size:12px;line-height:1.4;color:var(--lv-color-text-muted,#8a8a8a);letter-spacing:.02em;}
.lv-dct__body{font-size:15px;line-height:1.65;white-space:pre-wrap;word-break:break-word;}
.lv-dct__meta{font-size:12px;color:var(--lv-color-text-muted,#8a8a8a);}
.lv-dct-input,.lv-dct-blank{min-height:36px;padding:6px 10px;font:inherit;font-family:var(--b3-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);color:var(--lv-color-text,inherit);background:var(--lv-color-surface,var(--b3-theme-background,#fff));border:1px solid var(--lv-border,var(--b3-border-color,#dcdcdc));border-radius:var(--lv-control-radius,6px);}
.lv-dct--dictation .lv-dct-input{width:100%;box-sizing:border-box;font-size:16px;}
.lv-dct-code{display:block;padding:10px 12px;margin:0;overflow:auto;font-family:var(--b3-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:14px;line-height:1.7;white-space:pre-wrap;word-break:break-word;background:var(--lv-color-surface-subtle,var(--b3-theme-surface-light,#f5f5f5));border:1px solid var(--lv-border,var(--b3-border-color,#dcdcdc));border-radius:var(--lv-control-radius,6px);}
.lv-dct-code__text{white-space:pre-wrap;}
.lv-dct-blank{width:8ch;min-width:6ch;margin:0 2px;padding:2px 6px;min-height:24px;font-size:13px;}
.lv-dct-hint{display:flex;flex-direction:column;gap:var(--lv-space-hairline,2px);}
.lv-dct-hint-toggle,.lv-dct-clear,.lv-dct-self{min-height:44px;padding:0 14px;font:inherit;color:var(--lv-color-text,inherit);background:var(--lv-color-surface,var(--b3-theme-background,#fff));border:1px solid var(--lv-border,var(--b3-border-color,#dcdcdc));border-radius:var(--lv-control-radius,6px);cursor:pointer;}
.lv-dct-hint-toggle{align-self:flex-start;min-height:36px;font-size:13px;}
.lv-dct-hint__text{font-size:13px;line-height:1.5;color:var(--lv-color-text-muted,#8a8a8a);white-space:pre-wrap;}
.lv-dct-hint__text[hidden]{display:none;}
.lv-dct-canvas{width:100%;max-width:640px;aspect-ratio:2/1;touch-action:none;background:var(--lv-color-surface,var(--b3-theme-background,#fff));border:1px dashed var(--lv-border,var(--b3-border-color,#dcdcdc));border-radius:var(--lv-control-radius,6px);}
.lv-dct-strokes{font-size:12px;color:var(--lv-color-text-muted,#8a8a8a);}
.lv-dct-actions{display:flex;gap:var(--lv-space-unit,8px);flex-wrap:wrap;}
.lv-dct-self[aria-pressed="true"]{border-color:var(--lv-color-brand,var(--b3-theme-primary,#3575f0));background:var(--lv-brand-soft,var(--b3-theme-primary-light,rgba(53,117,240,.12)));}
.lv-dct-guide__img{max-width:100%;border-radius:var(--lv-control-radius,6px);}
.lv-dct-verdict{font-size:15px;font-weight:600;color:var(--lv-color-text,inherit);}
.lv-dct-verdict[data-lv-dct-verdict="correct"]{color:var(--lv-color-success,#2e9e5b);}
.lv-dct-verdict[data-lv-dct-verdict="wrong"]{color:var(--lv-color-danger,#d64545);}
.lv-dct-diff{font-family:var(--b3-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:14px;line-height:1.7;white-space:pre-wrap;word-break:break-word;}
.lv-dct-diff__missing{text-decoration:underline;background:var(--lv-color-success-soft,rgba(46,158,91,.18));}
.lv-dct-diff__extra{text-decoration:line-through;background:var(--lv-color-danger-soft,rgba(214,69,69,.18));}
.lv-dct-blank-results{display:flex;flex-direction:column;gap:var(--lv-space-hairline,2px);margin:0;padding:0;list-style:none;font-size:13px;}
.lv-dct-blank-result[data-lv-dct-result="correct"]{color:var(--lv-color-success,#2e9e5b);}
.lv-dct-blank-result[data-lv-dct-result="wrong"]{color:var(--lv-color-danger,#d64545);}
`;

/** 幂等注入域卡型样式（每个文档只注入一次；类名统一 lv-dct-*，不污染全局基础类） */
export function ensureDomainCardStyles(doc?: Document): void {
    const target = doc ?? (typeof document !== "undefined" ? document : undefined);
    if (!target?.head) return;
    if (target.getElementById(DOMAIN_CARD_STYLE_ID)) return;
    const style = target.createElement("style");
    style.id = DOMAIN_CARD_STYLE_ID;
    style.textContent = DOMAIN_CARD_CSS;
    target.head.append(style);
}

/** 插件卸载时移除域卡型样式，避免热重载/停用后残留 <style>。 */
export function removeDomainCardStyles(doc?: Document): void {
    const target = doc ?? (typeof document !== "undefined" ? document : undefined);
    target?.getElementById(DOMAIN_CARD_STYLE_ID)?.remove();
}

// ---------------------------------------------------------------------------
// DOM 辅助（只用 textContent，绝不 innerHTML：用户文本永不按 HTML 解析）
// ---------------------------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    content?: string,
): HTMLElementTagNameMap[K] {
    if (typeof document === "undefined") {
        throw new PluginTypeContractError("当前环境没有 DOM，无法渲染域卡型");
    }
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
}

function shell(typeName: DomainCardTypeName, modifier?: string): HTMLElement {
    const node = el("div", `lv-dct lv-dct--${typeName}${modifier ? ` ${modifier}` : ""}`);
    node.setAttribute("data-lv-dct-type", typeName);
    return node;
}

function labeledBlock(label: string, body: string): HTMLElement {
    const wrap = el("div", "lv-dct__section");
    wrap.append(el("div", "lv-dct__label", label), el("div", "lv-dct__body", body));
    return wrap;
}

/** 取本卡型的 pluginData 并核对命名空间/类型名（错配直接抛，不用别的卡型的数据渲染） */
function readDomainPluginData(
    model: FlashcardPluginRenderModel | undefined,
    expected: DomainCardTypeName,
): Record<string, unknown> {
    const sourceType = String(model?.source?.sourceType ?? "");
    const parsed = parsePluginSourceType(sourceType);
    if (!parsed || parsed.namespace !== LV_PLUGIN_NAMESPACE || parsed.typeName !== expected) {
        throw new PluginTypeContractError(`卡源类型与渲染器不匹配：${sourceType || "(空)"}`, [
            `期望 ${pluginSourceTypeOf(expected)}`,
        ]);
    }
    const data = model?.source?.pluginData;
    const issues = validatePluginData(data);
    if (issues.length > 0) {
        throw new PluginTypeContractError("pluginData 不合法", issues);
    }
    return data as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 渲染器：听写 / 手写 / 代码填空（正面绝不泄漏答案）
// ---------------------------------------------------------------------------

/**
 * 听写：正面 prompt + 输入框 + 提示按钮（点击才显示），背面答案 + 逐字 diff 高亮。
 * check() 只读本卡渲染时闭包住的 input 元素，严格同步。
 */
export function renderDictation(ctx: FlashcardPluginRenderContext): FlashcardPluginRenderResult {
    ensureDomainCardStyles();
    const data = normalizeDictationData(readDomainPluginData(ctx.model, "dictation"));
    const compareOptions = { caseSensitive: data.caseSensitive, ignorePunctuation: data.ignorePunctuation };

    const front = shell("dictation", "lv-dct--front");
    front.append(labeledBlock("听写", data.prompt));
    const input = el("input", "lv-dct-input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("data-lv-dct-input", "");
    input.setAttribute("aria-label", "听写输入");
    front.append(input);
    if (data.language) {
        const meta = el("div", "lv-dct__meta", `语言：${data.language}`);
        front.append(meta);
    }
    if (data.hint) {
        // 提示默认隐藏：只在用户点击后显示，避免正面顺带泄漏答案
        const hintWrap = el("div", "lv-dct-hint");
        const toggle = el("button", "lv-dct-hint-toggle", "显示提示");
        toggle.type = "button";
        toggle.setAttribute("aria-expanded", "false");
        const hintText = el("div", "lv-dct-hint__text", data.hint);
        hintText.hidden = true;
        toggle.addEventListener("click", () => {
            const open = hintText.hidden;
            hintText.hidden = !open;
            toggle.textContent = open ? "隐藏提示" : "显示提示";
            toggle.setAttribute("aria-expanded", open ? "true" : "false");
        });
        hintWrap.append(toggle, hintText);
        front.append(hintWrap);
    }
    ctx.frontElement.replaceChildren(front);

    const back = shell("dictation", "lv-dct--back");
    back.append(labeledBlock("答案", data.answer));
    const diffBox = el("div", "lv-dct-diff");
    diffBox.setAttribute("data-lv-dct-diff", "");
    diffBox.textContent = "（作答后显示逐字对比）";
    back.append(diffBox);
    ctx.backElement.replaceChildren(back);

    /** 用当前输入与答案做逐字 diff：缺字 use <ins>，多字/错字 <del>（纯 DOM，无 innerHTML） */
    const renderDiff = (): void => {
        const typed = String(input.value ?? "");
        if (!typed.trim()) {
            diffBox.replaceChildren(document.createTextNode("（作答后显示逐字对比）"));
            return;
        }
        const segments = charDiff(typed, data.answer);
        const nodes: Node[] = [];
        for (const segment of segments) {
            if (segment.kind === "same") {
                nodes.push(document.createTextNode(segment.text));
                continue;
            }
            const tag = segment.kind === "add" ? "ins" : "del";
            nodes.push(el(tag, segment.kind === "add" ? "lv-dct-diff__missing" : "lv-dct-diff__extra", segment.text));
        }
        diffBox.replaceChildren(...nodes);
    };
    input.addEventListener("input", renderDiff);

    const answerController = {
        check: () => {
            const typed = String(input.value ?? "");
            renderDiff();
            if (!typed.trim()) {
                // 没有作答就没有判定依据：宁可 null，也不假成功
                return { correct: null as boolean | null, pending: true, typed, answer: data.answer, type: "dictation" };
            }
            const correct = normalizeDictationText(typed, compareOptions)
                === normalizeDictationText(data.answer, compareOptions);
            return { correct, typed, answer: data.answer, type: "dictation", language: data.language ?? null };
        },
    };

    return { hasAnswer: true, answerController };
}

const IMAGE_GUIDE_RE = /^(?:https?:\/\/|\/|assets\/|data:image\/)|\.(?:png|jpe?g|webp|gif|svg)(?:\?|#|$)/i;

/**
 * 手写：正面 prompt + canvas（pointer 事件记笔画数）+ 清空；背面参考（文本或 guide 图）。
 * 判分：self 模式未自评 → correct:null；strokeCount 模式笔数相等才 true（不等 false）。
 */
export function renderHandwriting(ctx: FlashcardPluginRenderContext): FlashcardPluginRenderResult {
    ensureDomainCardStyles();
    const data = normalizeHandwritingData(readDomainPluginData(ctx.model, "handwriting"));

    const state = { strokes: 0, drawing: false, selfVerdict: null as boolean | null };

    const front = shell("handwriting", "lv-dct--front");
    front.append(labeledBlock("手写", data.prompt));
    const canvas = el("canvas", "lv-dct-canvas");
    canvas.setAttribute("data-lv-dct-canvas", "");
    canvas.width = 640;
    canvas.height = 320;
    const strokeCountEl = el("div", "lv-dct-strokes", "笔画：0");
    strokeCountEl.setAttribute("data-lv-dct-strokes", "");
    const clear = el("button", "lv-dct-clear", "清空");
    clear.type = "button";
    front.append(canvas, strokeCountEl, clear);
    ctx.frontElement.replaceChildren(front);

    // 无 canvas 上下文（happy-dom / 受限环境）时只记笔画数，绝不让 getContext 异常冒泡
    let drawing: CanvasRenderingContext2D | null = null;
    try {
        drawing = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
    } catch {
        drawing = null;
    }

    const syncStrokes = (): void => {
        strokeCountEl.textContent = `笔画：${state.strokes}`;
    };
    const pointOf = (event: Event): { x: number; y: number } => {
        const pointer = event as PointerEvent;
        const rect = typeof canvas.getBoundingClientRect === "function" ? canvas.getBoundingClientRect() : null;
        const left = rect?.left ?? 0;
        const top = rect?.top ?? 0;
        return { x: Number(pointer.clientX ?? 0) - left, y: Number(pointer.clientY ?? 0) - top };
    };
    canvas.addEventListener("pointerdown", (event: Event) => {
        state.drawing = true;
        state.strokes += 1;
        syncStrokes();
        const p = pointOf(event);
        if (drawing) {
            drawing.beginPath();
            drawing.moveTo(p.x, p.y);
        }
        try {
            canvas.setPointerCapture?.((event as PointerEvent).pointerId);
        } catch {
            // 不支持指针捕获的旧内核：忽略，不影响笔画计数
        }
        event.preventDefault();
    });
    canvas.addEventListener("pointermove", (event: Event) => {
        if (!state.drawing) return;
        const p = pointOf(event);
        if (drawing) {
            drawing.lineTo(p.x, p.y);
            drawing.stroke();
        }
        event.preventDefault();
    });
    const endStroke = (): void => {
        state.drawing = false;
    };
    canvas.addEventListener("pointerup", endStroke);
    canvas.addEventListener("pointercancel", endStroke);
    canvas.addEventListener("pointerleave", endStroke);
    clear.addEventListener("click", () => {
        state.strokes = 0;
        state.drawing = false;
        syncStrokes();
        if (drawing) drawing.clearRect(0, 0, canvas.width, canvas.height);
    });

    const back = shell("handwriting", "lv-dct--back");
    if (data.reference) back.append(labeledBlock("参考", data.reference));
    if (data.guide) {
        const guideBox = el("div", "lv-dct-guide");
        if (IMAGE_GUIDE_RE.test(data.guide)) {
            const img = el("img", "lv-dct-guide__img");
            img.src = data.guide;
            img.alt = "手写参考图";
            img.loading = "lazy";
            guideBox.append(img);
        } else {
            guideBox.append(labeledBlock("笔顺提示", data.guide));
        }
        back.append(guideBox);
    }
    const verdict = el("div", "lv-dct-verdict", "—");
    verdict.setAttribute("data-lv-dct-verdict", "pending");
    back.append(verdict);

    const setVerdict = (correct: boolean | null): void => {
        verdict.textContent = correct === true ? "✓ 对" : correct === false ? "✗ 错" : "待自评";
        verdict.setAttribute("data-lv-dct-verdict", correct === true ? "correct" : correct === false ? "wrong" : "pending");
    };

    if (data.judgement === "self") {
        const actions = el("div", "lv-dct-actions");
        const makeSelfButton = (label: string, value: boolean): HTMLButtonElement => {
            const button = el("button", "lv-dct-self", label);
            button.type = "button";
            button.setAttribute("data-lv-dct-self", value ? "correct" : "wrong");
            button.setAttribute("aria-pressed", "false");
            button.addEventListener("click", () => {
                state.selfVerdict = value;
                for (const node of actions.querySelectorAll<HTMLButtonElement>("[data-lv-dct-self]")) {
                    node.setAttribute("aria-pressed", node === button ? "true" : "false");
                }
                setVerdict(value);
            });
            return button;
        };
        actions.append(makeSelfButton("✓ 对", true), makeSelfButton("✗ 错", false));
        back.append(actions);
    } else {
        back.append(el("div", "lv-dct__meta", `按笔画数判定：期望 ${data.strokeCount ?? 0} 笔`));
    }
    ctx.backElement.replaceChildren(back);
    setVerdict(null);

    const answerController = {
        check: () => {
            if (data.judgement === "strokeCount") {
                const drawn = state.strokes;
                const expected = data.strokeCount ?? 0;
                const correct = expected > 0 && drawn === expected;
                setVerdict(correct);
                return { correct, judgement: "strokeCount", drawn, expected, type: "handwriting" };
            }
            if (state.selfVerdict === null) {
                // 自评未作答：内核不应拿到「正确」
                setVerdict(null);
                return { correct: null as boolean | null, pending: true, judgement: "self", type: "handwriting" };
            }
            setVerdict(state.selfVerdict);
            return { correct: state.selfVerdict, judgement: "self", type: "handwriting" };
        },
    };

    return { hasAnswer: true, answerController };
}

/**
 * 代码填空：正面占位符切分后的片段 + 每空一个输入框（不含答案）；
 * 背面完整代码 + 每空对错。check() 逐空比较，全对才 true；都没填 → null。
 */
export function renderCodeFill(ctx: FlashcardPluginRenderContext): FlashcardPluginRenderResult {
    ensureDomainCardStyles();
    const data = normalizeCodeFillData(readDomainPluginData(ctx.model, "code-fill"));

    const front = shell("code-fill", "lv-dct--front");
    if (data.title) front.append(el("div", "lv-dct__label", data.title));
    const pre = el("pre", "lv-dct-code");
    pre.setAttribute("data-lv-dct-code", "");
    const inputs = new Map<string, HTMLInputElement>();
    let blankIndex = 0;
    for (const part of splitCodeTemplate(data.code)) {
        if (part.kind === "text") {
            pre.append(el("span", "lv-dct-code__text", part.text));
            continue;
        }
        blankIndex += 1;
        const input = el("input", "lv-dct-blank");
        input.type = "text";
        input.autocomplete = "off";
        input.spellcheck = false;
        input.dataset.lvDctBlank = String(part.id ?? "");
        // 只报「第几个空」：标签与宽度都不得暗示答案内容/长度
        input.setAttribute("aria-label", `第 ${blankIndex} 个空`);
        inputs.set(String(part.id ?? ""), input);
        pre.append(input);
    }
    front.append(pre);
    if (data.language) front.append(el("div", "lv-dct__meta", `语言：${data.language}`));
    ctx.frontElement.replaceChildren(front);

    const back = shell("code-fill", "lv-dct--back");
    back.append(el("div", "lv-dct__label", "完整代码"));
    const answerPre = el("pre", "lv-dct-code lv-dct-code--answer");
    const answerCode = el("code", "lv-dct-code__raw", fillCodeTemplate(data.code, data.blanks));
    answerPre.append(answerCode);
    const results = el("ul", "lv-dct-blank-results");
    const resultRows = new Map<string, HTMLElement>();
    data.blanks.forEach((blank, index) => {
        const row = el("li", "lv-dct-blank-result");
        row.setAttribute("data-lv-dct-result", "pending");
        row.setAttribute("data-lv-dct-result-id", blank.id);
        row.textContent = `空 ${index + 1}：期望「${blank.answer}」· 你的「（未作答）」`;
        results.append(row);
        resultRows.set(blank.id, row);
    });
    back.append(answerPre, results);
    ctx.backElement.replaceChildren(back);

    const answerController = {
        check: () => {
            const outcomes = data.blanks.map((blank, index) => {
                const input = inputs.get(blank.id);
                const typed = String(input?.value ?? "");
                const filled = typed.trim() !== "";
                const matched = filled
                    && normalizeBlankText(typed, blank) === normalizeBlankText(blank.answer, blank);
                const row = resultRows.get(blank.id);
                if (row) {
                    row.setAttribute("data-lv-dct-result", matched ? "correct" : filled ? "wrong" : "pending");
                    row.textContent = `空 ${index + 1}：期望「${blank.answer}」· 你的「${filled ? typed : "（未作答）"}」`;
                }
                return { id: blank.id, filled, matched };
            });
            const anyFilled = outcomes.some(outcome => outcome.filled);
            const correct = anyFilled ? outcomes.every(outcome => outcome.filled && outcome.matched) : null;
            return {
                correct: correct as boolean | null,
                pending: !anyFilled,
                blanks: outcomes,
                type: "code-fill",
                language: data.language ?? null,
            };
        },
    };

    return { hasAnswer: true, answerController };
}

// ---------------------------------------------------------------------------
// 原生创建：schema + static 模板 + 卡源 + 引用 → reconcileSource → 入组
// ---------------------------------------------------------------------------

export interface CreateDomainSourceInput {
    typeName: DomainCardTypeName;
    blockIDs: string[];
    reviewSetIDs?: string[];
    pluginData: Record<string, unknown>;
    newID?: () => string;
    now?: () => number;
}

export interface CreateDomainSourceResult {
    sourceID: string;
    schemaID: string;
    templateID: string;
    referenceIDs: string[];
    cardIDs: string[];
}

/**
 * 建一张域卡型 `plugin:*` 卡源（顺序与内核要求一致，任何一步失败都抛错，
 * 不留「有源无卡」或「有卡无组」的半成品）。
 */
export async function createDomainPluginSource(
    transport: FlashcardPluginTransport,
    input: CreateDomainSourceInput,
): Promise<CreateDomainSourceResult> {
    if (!isDomainCardTypeName(input.typeName)) {
        throw new PluginTypeContractError(`未知域卡型：${String(input.typeName)}`, [
            `只支持 ${DOMAIN_CARD_TYPE_NAMES.join(" / ")}`,
        ]);
    }
    const typeName = input.typeName;
    const blockIDs = dedupeBlockIDs(input.blockIDs);
    if (blockIDs.length === 0) {
        throw new PluginTypeContractError("域卡型创建至少需要 1 个块引用（原生约束①：≥1 条 CardSourceRef）");
    }
    const dataIssues = validatePluginData(input.pluginData);
    if (dataIssues.length > 0) {
        throw new PluginTypeContractError("域卡型 pluginData 不合规", dataIssues);
    }

    const newID = input.newID ?? createID;
    const now = input.now ?? (() => Date.now());
    const timestamp = now();
    const operationID = newID();
    const schemaID = newID();
    const fieldID = newID();
    const sourceID = newID();
    const templateID = newID();
    const refs = blockIDs.map((blockID, index) => ({
        id: newID(),
        blockID,
        role: index === 0 ? "content" : "detail",
        required: index === 0,
        sort: index,
    }));

    const mutations: Parameters<FlashcardPluginTransport["mutateEntities"]>[0]["mutations"] = [
        {
            entityType: "cardSchema",
            entityID: schemaID,
            requireAbsent: true,
            updatedAt: timestamp,
            deleted: false,
            payload: {
                id: schemaID,
                name: `${DOMAIN_DISPLAY_NAMES[typeName]} · 域卡型`,
                builtinType: "block-flashcard",
                fields: [{ id: fieldID, name: "Content", type: "block", required: true, sort: 0 }],
                templateIDs: [templateID],
                createdAt: timestamp,
                updatedAt: timestamp,
            },
        },
        {
            entityType: "cardTemplate",
            entityID: templateID,
            requireAbsent: true,
            updatedAt: timestamp,
            deleted: false,
            payload: {
                id: templateID,
                schemaID,
                name: DOMAIN_DISPLAY_NAMES[typeName],
                // 单条 static 模板 → reconcileSource 生成一张卡；variantKey 固定 `<type>:main`
                generationRule: { mode: "static", variantKey: `${typeName}:main` },
                // 与 3.9 兼容：正反面都按块引用渲染（插件 render 只读 pluginData）
                frontSpec: { side: "front", type: "block" },
                backSpec: { side: "back", type: "block" },
                answerMode: "auto",
                contextPolicy: { type: "block" },
                enabled: true,
            },
        },
        {
            entityType: "cardSource",
            entityID: sourceID,
            requireAbsent: true,
            updatedAt: timestamp,
            deleted: false,
            payload: {
                ...buildPluginSourcePayload({
                    typeName,
                    schemaID,
                    primaryRefID: refs[0].id,
                    pluginData: input.pluginData,
                }),
                id: sourceID,
            },
        },
        ...refs.map(ref => ({
            entityType: "cardSourceRef",
            entityID: ref.id,
            requireAbsent: true,
            updatedAt: timestamp,
            deleted: false,
            payload: {
                id: ref.id,
                sourceID,
                fieldID,
                entityType: "block",
                entityID: ref.blockID,
                role: ref.role,
                sort: ref.sort,
                required: ref.required,
            },
        })),
    ];

    const created = await transport.mutateEntities({ operationID, mutations });
    const sourceRevision = (created?.revisions ?? [])
        .find(revision => revision?.entityType === "cardSource")?.revisionID;

    const reconciled = await transport.reconcileSource({
        operationID: newID(),
        sourceID,
        expectedRevisionID: sourceRevision,
        updatedAt: now(),
    });
    const cardIDs = (reconciled?.batch?.changes ?? [])
        .map(change => change?.revision)
        .filter((revision): revision is { entityType?: string; entityID?: string } => !!revision && revision.entityType === "card")
        .map(revision => String(revision.entityID ?? ""))
        .filter(Boolean);
    if (cardIDs.length === 0) {
        throw new PluginTypeContractError("reconcileSource 未生成任何卡片，域卡源处于「有源无卡」状态", [
            `sourceID=${sourceID}`,
            "请检查模板 generationRule 是否为 static 且 enabled=true",
        ]);
    }

    for (const reviewSetID of [...new Set((input.reviewSetIDs ?? []).map(id => String(id ?? "").trim()).filter(Boolean))]) {
        await transport.setReviewSetMemberships({
            operationID: newID(),
            reviewSetID,
            cardIDs,
            mode: "include",
            changedAt: now(),
        });
    }

    return { sourceID, schemaID, templateID, referenceIDs: refs.map(ref => ref.id), cardIDs };
}

// ---------------------------------------------------------------------------
// 注册对象工厂与宿主注册
// ---------------------------------------------------------------------------

export interface DomainCardTypeDeps {
    transport: FlashcardPluginTransport;
    openEditor?: (ctx: {
        sourceType: string;
        typeName: DomainCardTypeName;
        model: FlashcardPluginRenderModel;
        doms?: unknown;
    }) => Promise<void> | void;
    derivePayload?: (typeName: DomainCardTypeName, blockIDs: string[]) => Promise<Record<string, unknown>>;
    newID?: () => string;
    now?: () => number;
}

type DomainNormalizer = (raw: Record<string, unknown>) => Record<string, unknown>;

const DOMAIN_NORMALIZERS: Record<DomainCardTypeName, DomainNormalizer> = {
    dictation: raw => normalizeDictationData(raw) as unknown as Record<string, unknown>,
    handwriting: raw => normalizeHandwritingData(raw) as unknown as Record<string, unknown>,
    "code-fill": raw => normalizeCodeFillData(raw) as unknown as Record<string, unknown>,
};

/** 注册自检样本：用最小合法载荷验证每个 normalize 能产出非空 textFallback */
const DOMAIN_SAMPLE_DATA: Record<DomainCardTypeName, Record<string, unknown>> = {
    dictation: { prompt: "apple", answer: "apple" },
    handwriting: { prompt: "写一遍：永" },
    "code-fill": { code: "const value = {{b1}};", blanks: [{ id: "b1", answer: "1" }] },
};

/**
 * 三类域卡型注册对象。
 * - render 只读 `source.pluginData`（不碰用户 Markdown）；
 * - create 走本地 `createDomainPluginSource`（V2 实体 + reconcileSource）；
 * - edit 必须由宿主注入弹窗，未注入直接抛错（绝不静默成功）。
 */
export function createDomainCardTypeRegistrations(deps: DomainCardTypeDeps): FlashcardPluginTypeRegistration[] {
    const makeCreate = (typeName: DomainCardTypeName) =>
        async (ctx: FlashcardPluginCreateContext): Promise<void> => {
            const blockIDs = dedupeBlockIDs(ctx?.blockIDs);
            const extra = ctx as unknown as { pluginData?: Record<string, unknown>; data?: Record<string, unknown> };
            let payload = extra?.pluginData ?? extra?.data;
            if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).length === 0) {
                if (!deps.derivePayload) {
                    throw new PluginTypeContractError(`域卡型 ${typeName} 缺少创建载荷`, [
                        "原生高级卡对话框只传 blockIDs：需注入 derivePayload 从块内容/属性推导，或由插件自有入口显式传入 pluginData",
                    ]);
                }
                payload = await deps.derivePayload(typeName, blockIDs);
            }
            const normalized = DOMAIN_NORMALIZERS[typeName](payload);
            await createDomainPluginSource(deps.transport, {
                typeName,
                blockIDs,
                reviewSetIDs: ctx?.reviewSetIDs ?? [],
                pluginData: normalized,
                newID: deps.newID,
                now: deps.now,
            });
        };

    const makeEdit = (typeName: DomainCardTypeName) =>
        async (ctx: FlashcardPluginEditContext): Promise<void> => {
            if (!deps.openEditor) {
                throw new PluginTypeContractError(`域卡型 ${typeName} 未注册编辑入口`, [
                    "3.9 对 plugin:* 卡型关闭原生双击行内编辑，registration.edit 是唯一编辑入口",
                ]);
            }
            const parsed = parsePluginSourceType(String(ctx?.sourceType ?? ""));
            if (!parsed || parsed.namespace !== LV_PLUGIN_NAMESPACE || parsed.typeName !== typeName) {
                throw new PluginTypeContractError(`编辑上下文卡源类型不匹配：${String(ctx?.sourceType ?? "(空)")}`, [
                    `期望 ${pluginSourceTypeOf(typeName)}`,
                ]);
            }
            await deps.openEditor({ sourceType: ctx.sourceType, typeName, model: ctx.model, doms: ctx.doms });
        };

    return DOMAIN_CARD_TYPE_NAMES.map(typeName => ({
        typeName,
        displayName: DOMAIN_DISPLAY_NAMES[typeName],
        render: typeName === "dictation" ? renderDictation : typeName === "handwriting" ? renderHandwriting : renderCodeFill,
        create: makeCreate(typeName),
        edit: makeEdit(typeName),
    }));
}

/** 注册前的结构自检：字段齐全 + 卡型名在白名单 + normalize 自检能导出非空 textFallback */
function validateDomainRegistrations(registrations: readonly FlashcardPluginTypeRegistration[]): string[] {
    const issues: string[] = [];
    const seen = new Set<string>();
    if (registrations.length !== DOMAIN_CARD_TYPE_NAMES.length) {
        issues.push(`注册对象数量应为 ${DOMAIN_CARD_TYPE_NAMES.length}，实际 ${registrations.length}`);
    }
    for (const registration of registrations) {
        const typeName = registration?.typeName;
        if (!isDomainCardTypeName(typeName)) {
            issues.push(`卡型名不在本轨白名单内：${String(typeName)}`);
            continue;
        }
        if (seen.has(typeName)) issues.push(`卡型名重复注册：${typeName}`);
        seen.add(typeName);
        for (const key of ["render", "create", "edit"] as const) {
            if (typeof registration[key] !== "function") issues.push(`${typeName}.${key} 必须是函数`);
        }
        try {
            const sample = DOMAIN_NORMALIZERS[typeName](DOMAIN_SAMPLE_DATA[typeName]);
            const fallback = sample?.textFallback;
            if (typeof fallback !== "string" || fallback.trim() === "") {
                issues.push(`${typeName}.normalize 自检未产出非空 textFallback`);
            }
        } catch (err) {
            issues.push(`${typeName}.normalize 自检抛错：${sanitizeLvUserError(err)}`);
        }
    }
    return issues;
}

/**
 * 把三类域卡型注册进 3.9 原生注册表。
 * - 宿主缺 `registerFlashcardType`（<3.9 / 测试宿主）→ no-op，`registered: []`，绝不假装成功；
 * - 任一注册失败 → 回收已成功的注册并抛 `PluginTypeContractError`（汇总全部失败原因）。
 */
export function registerDomainCardTypes(
    host: FlashcardTypeHost | null | undefined,
    deps: DomainCardTypeDeps,
): { dispose: () => void; registered: DomainCardTypeName[] } {
    const registrations = createDomainCardTypeRegistrations(deps);
    const issues = validateDomainRegistrations(registrations);
    if (issues.length > 0) {
        throw new PluginTypeContractError("域卡型注册对象不合法", issues);
    }
    if (!host || typeof host.registerFlashcardType !== "function") {
        return { dispose: () => {}, registered: [] };
    }

    const disposers: Array<() => void> = [];
    const registered: DomainCardTypeName[] = [];
    const failures: string[] = [];
    for (const registration of registrations) {
        try {
            const handle = host.registerFlashcardType(registration);
            if (typeof handle === "function") disposers.push(handle as () => void);
            registered.push(registration.typeName as DomainCardTypeName);
        } catch (err) {
            failures.push(`${registration.typeName}: ${sanitizeLvUserError(err)}`);
        }
    }
    if (failures.length > 0) {
        // 先回收已成功的注册，避免「半注册」状态（原生注册表键重复会直接 throw）
        for (const dispose of disposers.splice(0)) {
            try {
                dispose();
            } catch {
                // 回收失败不掩盖原始注册错误
            }
        }
        throw new PluginTypeContractError("域卡型注册失败", failures);
    }

    let disposed = false;
    return {
        dispose: () => {
            if (disposed) return;
            disposed = true;
            for (const dispose of disposers.splice(0)) {
                try {
                    dispose();
                } catch {
                    // 卸载阶段忽略单个回收异常
                }
            }
        },
        registered,
    };
}

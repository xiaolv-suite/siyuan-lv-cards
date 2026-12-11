/**
 * WO-12 ① LaTeX 公式局部挖空（纯逻辑 + 注入 IO，node 可单测）。
 *
 * 目标：只挖公式里的**选中片段**，正反面用同一份渲染产物（原生 cloze 的 `==...==` 遮蔽
 * 或原生 typed-answer 的「空孔 + 标准答案块」），正面绝不出现答案；取消/失败 0 残留。
 *
 * 两条真实落库路径（都只用 3.9 原生卡源，绝不改写用户 Markdown）：
 *  1. 行内公式 `$...$` 且选区两侧可安全拆分 → 原生 **cloze**：
 *        `$E =$ ==$mc^2$==`（把公式按选区切成前后两段，中间片段包进 `==`）
 *     原生内核按 `==` 遮蔽，正面只剩占位槽，背面同一份 HTML 揭晓 → 正反面天然一致。
 *  2. 行内公式选区跨数学项（`^`/`_` 悬空、`\frac{a}` 缺参、花括号不配对…）或块级公式
 *     `$$...$$` → 原生 **typed-answer**：问题块里把片段换成定宽空孔
 *     `\underline{\hspace{Nem}}`（问题块源码里**没有**答案明文），答案块单独放片段公式。
 *
 * 硬约束（单测逐条覆盖）：
 *  - 只挖公式内片段：选区必须完整落在某个公式体内，片段不得含 `$`；
 *  - 防泄题：`verifyFormulaClozeAntiLeak` 抹掉挖空标记后逐项比对答案明文，
 *    行内 cloze 要求「抹掉 `==...==` 后看不到答案」，typed 要求「问题块不含答案」；
 *  - 取消 0 残留：`commitFormulaCloze` 在 abort/未开始时不产生任何写入；
 *    中途失败按「先删卡源、再删本次新建块」逆序回滚，绝不留孤儿块/有源无卡；
 *  - 不改用户原文：派生块只写到调用方给的插件文档（parentID），原文块只读。
 *
 * 诚实边界：`\hspace` 宽度是估算值（按片段长度换算），只影响空孔视觉宽度，不影响判分；
 * 原生 typed-answer 判分由内核按 `typedConfig` 比较答案文本，LaTeX 写法差异（如 `\frac12`
 * 与 `\frac{1}{2}`）需用户在原生预设里调宽容度。
 */

// ---------------------------------------------------------------------------
// 公式定位
// ---------------------------------------------------------------------------

export type FormulaKind = "inline" | "block";

export interface FormulaSpan {
    kind: FormulaKind;
    /** 含 `$` / `$$` 定界符的起始下标 */
    start: number;
    /** 结束下标（含定界符），slice(start, end) 即完整公式 */
    end: number;
    /** 公式体起始（不含定界符） */
    bodyStart: number;
    /** 公式体结束（不含定界符） */
    bodyEnd: number;
    /** 公式体原文（不含定界符） */
    body: string;
}

export class FormulaClozeError extends Error {
    public readonly issues: string[];

    constructor(message: string, issues: string[] = []) {
        super(issues.length > 0 ? `${message}: ${issues.join("；")}` : message);
        this.name = "FormulaClozeError";
        this.issues = issues;
    }
}

/** 把围栏代码块与行内代码抹成等长空格（保留换行），避免把代码里的 `$` 当公式 */
function blankCode(markdown: string): string {
    let out = String(markdown ?? "");
    out = out.replace(/```[\s\S]*?(?:```|$)/g, (m) => m.replace(/[^\n]/g, " "));
    out = out.replace(/~~~[\s\S]*?(?:~~~|$)/g, (m) => m.replace(/[^\n]/g, " "));
    out = out.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
    return out;
}

/** 找出文本中所有公式区间（块级 `$$...$$` 优先，再行内 `$...$`），按出现顺序、互不重叠 */
export function findFormulaSpans(markdown: string): FormulaSpan[] {
    const raw = String(markdown ?? "");
    if (!raw) return [];
    const scan = blankCode(raw);
    const spans: FormulaSpan[] = [];
    const taken: Array<[number, number]> = [];
    const overlaps = (start: number, end: number) => taken.some(([s, e]) => start < e && end > s);

    // 1. 块级 $$...$$
    const blockRe = /\$\$([\s\S]+?)\$\$/g;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(scan))) {
        const start = m.index;
        const end = start + m[0].length;
        if (isEscaped(scan, start)) continue;
        spans.push({
            kind: "block",
            start,
            end,
            bodyStart: start + 2,
            bodyEnd: end - 2,
            body: raw.slice(start + 2, end - 2),
        });
        taken.push([start, end]);
    }

    // 2. 行内 $...$（排除 $$、转义 \$、以及已被块级占用/行内空白包裹的假公式）
    const inlineRe = /\$([^$\n]+?)\$/g;
    while ((m = inlineRe.exec(scan))) {
        const start = m.index;
        const end = start + m[0].length;
        const skip = (): void => {
            // 回退到起始 `$` 的下一位继续找，避免把后面真正的公式一起吞掉
            inlineRe.lastIndex = start + 1;
        };
        if (isEscaped(scan, start) || overlaps(start, end)) {
            skip();
            continue;
        }
        // 与 $$ 相邻的单个 $ 属于块级定界符，跳过
        if (scan[start + 1] === "$" || scan[end - 2] === "$") {
            skip();
            continue;
        }
        const inner = scan.slice(start + 1, end - 1);
        // 思源不把 `$ 5 $` 这类空白紧贴的写法当公式；也顺手排掉「$5 and $6」这种货币假阳性
        if (!inner.trim() || /^\s/.test(inner) || /\s$/.test(inner)) {
            skip();
            continue;
        }
        spans.push({
            kind: "inline",
            start,
            end,
            bodyStart: start + 1,
            bodyEnd: end - 1,
            body: raw.slice(start + 1, end - 1),
        });
        taken.push([start, end]);
    }

    return spans.sort((a, b) => a.start - b.start);
}

function isEscaped(text: string, index: number): boolean {
    let backslashes = 0;
    for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) backslashes += 1;
    return backslashes % 2 === 1;
}

// ---------------------------------------------------------------------------
// LaTeX 片段安全校验（决定能不能「拆公式」，以及片段本身是否完整）
// ---------------------------------------------------------------------------

const TWO_ARG_COMMANDS = new Set([
    "frac", "dfrac", "tfrac", "cfrac", "binom", "dbinom", "tbinom",
    "overset", "underset", "stackrel",
]);

/** 花括号是否配对（忽略转义 `\{` / `\}`） */
export function isBracesBalanced(latex: string): boolean {
    let depth = 0;
    const text = String(latex ?? "");
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === "\\") {
            i += 1;
            continue;
        }
        if (ch === "{") depth += 1;
        else if (ch === "}") {
            depth -= 1;
            if (depth < 0) return false;
        }
    }
    return depth === 0;
}

function countCommand(latex: string, command: string): number {
    const re = new RegExp(`\\\\${command}(?![A-Za-z])`, "g");
    return (String(latex ?? "").match(re) ?? []).length;
}

/** `\left` / `\right` 必须成对出现在同一段里，否则拆出来的两半都是非法公式 */
export function isDelimiterBalanced(latex: string): boolean {
    return countCommand(latex, "left") === countCommand(latex, "right");
}

/** 片段是否以「半条命令」结尾，例如 `\frac{a}`（缺第二参）、`\`、`^`、`_` */
export function endsWithIncompleteCommand(latex: string): boolean {
    const text = String(latex ?? "").replace(/\s+$/, "");
    if (!text) return false;
    if (text.endsWith("\\")) return true;
    if (/[\^_]$/.test(text)) return true;
    // 末尾命令：取最后一个 `\cmd` 及其后紧跟的 {...} 组
    const m = /\\[A-Za-z]+((?:\{[^{}]*\})*)$/.exec(text);
    if (!m) return false;
    const command = m[0].replace(/^\\/, "").replace(/\{.*$/s, "");
    const argGroups = (m[1].match(/\{/g) ?? []).length;
    if (TWO_ARG_COMMANDS.has(command) && argGroups < 2) return true;
    if (command === "sqrt" && argGroups < 1 && !/\\sqrt\s*\[/.test(text)) return true;
    return false;
}

/** 片段是否以悬空上下标/右花括号开头（拆出来会变成非法 LaTeX） */
export function startsWithDanglingToken(latex: string): boolean {
    const text = String(latex ?? "").replace(/^\s+/, "");
    if (!text) return false;
    return /^[\^_}]/.test(text);
}

/** 片段里 `\begin{x}` / `\end{x}` 必须自洽（不允许只带一半） */
export function isEnvironmentBalanced(latex: string): boolean {
    const begins = [...String(latex ?? "").matchAll(/\\begin\{([^{}]+)\}/g)].map((x) => x[1]).sort();
    const ends = [...String(latex ?? "").matchAll(/\\end\{([^{}]+)\}/g)].map((x) => x[1]).sort();
    return begins.length === ends.length && begins.every((name, i) => name === ends[i]);
}

/**
 * 公式片段本身是否是一个「完整项」：配平、无悬空上下标、不以半条命令结尾、环境自洽。
 * 片段越界（含 `$`）一律拒绝。
 */
export function validateFormulaFragment(fragment: string, issues: string[] = []): string[] {
    const text = String(fragment ?? "");
    if (!text.trim()) issues.push("选区为空：请先在公式里选中要挖空的片段");
    if (text.includes("$")) issues.push("选区包含公式定界符 `$`：请只选公式内部的片段");
    if (!isBracesBalanced(text)) issues.push("选区花括号不配对（`{` / `}`）：请把选区扩到完整项");
    if (startsWithDanglingToken(text)) issues.push("选区以 `^` / `_` / `}` 开头：拆出来是非法 LaTeX，请扩大选区");
    if (endsWithIncompleteCommand(text)) issues.push("选区以半条 LaTeX 命令结尾（如 `\\frac{a}`）：请扩大选区");
    if (!isDelimiterBalanced(text)) issues.push("选区把 `\\left` / `\\right` 拆开了：请扩大选区");
    if (!isEnvironmentBalanced(text)) issues.push("选区把 `\\begin` / `\\end` 环境拆开了：请扩大选区");
    return issues;
}

/** 拆分后每一段（去掉片段后的前后半段）都必须是能独立渲染的公式 */
export function validateSplitSegment(segment: string, label: string, issues: string[] = []): string[] {
    const text = String(segment ?? "");
    if (!text.trim()) return issues;
    if (!isBracesBalanced(text)) issues.push(`${label}花括号不配对：无法安全拆分`);
    if (startsWithDanglingToken(text)) issues.push(`${label}以悬空上下标开头：无法安全拆分`);
    if (endsWithIncompleteCommand(text)) issues.push(`${label}以半条命令结尾：无法安全拆分`);
    if (!isDelimiterBalanced(text)) issues.push(`${label}的 \\left/\\right 不成对：无法安全拆分`);
    if (!isEnvironmentBalanced(text)) issues.push(`${label}的 environment 不成对：无法安全拆分`);
    return issues;
}

// ---------------------------------------------------------------------------
// 挖空计划
// ---------------------------------------------------------------------------

export type FormulaClozeMode = "cloze" | "typedAnswer";

export interface FormulaClozeSelection {
    /** 选区起始偏移（相对整段 Markdown） */
    start: number;
    /** 选区结束偏移（不含） */
    end: number;
}

export interface FormulaClozePlan {
    mode: FormulaClozeMode;
    span: FormulaSpan;
    /** 被挖空的公式片段（trim 后原文） */
    answer: string;
    /** 片段左侧/右侧的原始公式体（含空白，已 trim） */
    before: string;
    after: string;
    /** 问题块 Markdown：cloze 为带 `==` 的公式串；typedAnswer 为带空孔的公式 */
    questionMarkdown: string;
    /** 答案块 Markdown：cloze 与问题块相同（同一份卡面）；typedAnswer 为片段公式块 */
    answerMarkdown: string;
    /** 正面可见文本（已抹掉挖空标记），用于防泄题自检与 UI 预览 */
    frontText: string;
    /** 背面可见文本（答案揭晓态） */
    backText: string;
    /** 正面空孔宽度（em），typedAnswer 用 */
    holeEm: number;
    warnings: string[];
}

export interface PlanFormulaClozeOptions {
    /**
     * auto（默认）：行内公式能安全拆分就用原生 cloze，否则退回 typedAnswer；
     * cloze：强制 cloze（拆不安全就抛错）；
     * typed：强制 typedAnswer。
     */
    prefer?: "auto" | "cloze" | "typed";
}

const CLOSE_MARK = "［空］";
const HOLE_TEXT = "⬚";

function trimEdges(text: string): { lead: string; core: string; trail: string } {
    const raw = String(text ?? "");
    const lead = (raw.match(/^\s+/) ?? [""])[0];
    const trail = (raw.match(/\s+$/) ?? [""])[0];
    return { lead, core: raw.slice(lead.length, raw.length - trail.length), trail };
}

/** 按片段长度估算空孔宽度（em），clamp 到 1–8em，保证正面不因空孔太窄而伪造宽度线索 */
export function estimateHoleEm(fragment: string): number {
    const len = Array.from(String(fragment ?? "").replace(/\\[A-Za-z]+/g, "x")).length;
    const em = Math.round((len * 0.5 + 0.5) * 10) / 10;
    return Math.min(8, Math.max(1, em));
}

function makeHole(holeEm: number): string {
    return `\\underline{\\hspace{${holeEm}em}}`;
}

/** 抹掉 cloze 标记后的可读文本：`==...==` → 占位符，再去掉 `$` */
export function stripFormulaClozeMarks(markdown: string): string {
    return String(markdown ?? "")
        .replace(/(?<!=)==((?:[^=]|=(?!=))+?)==(?!=)/g, (_m, _inner) => CLOSE_MARK)
        .replace(/\$\$?/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

function normalizeForLeakCheck(text: string): string {
    return String(text ?? "")
        .replace(/\$\$?/g, "")
        .replace(/\\[A-Za-z]+/g, "")
        .replace(/[\\{}^_\s]/g, "")
        .toLowerCase();
}

/**
 * 公式局部挖空规划（纯函数）。选区必须完整落在某个公式体内。
 * 行内公式优先走原生 cloze（同一份卡面遮蔽/揭晓）；拆不安全或块级公式走 typedAnswer。
 */
export function planFormulaCloze(
    markdown: string,
    selection: FormulaClozeSelection,
    options: PlanFormulaClozeOptions = {},
): FormulaClozePlan {
    const raw = String(markdown ?? "");
    if (!raw.trim()) throw new FormulaClozeError("没有可挖空的 Markdown 内容", ["markdown 为空"]);
    const start = Math.floor(Number(selection?.start));
    const end = Math.floor(Number(selection?.end));
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > raw.length || end <= start) {
        throw new FormulaClozeError("选区不合法", ["选区需要 0 ≤ start < end ≤ 文本长度"]);
    }

    const spans = findFormulaSpans(raw);
    const span = spans.find((s) => start >= s.bodyStart && end <= s.bodyEnd);
    if (!span) {
        throw new FormulaClozeError("选区不在公式内部", [
            "公式局部挖空只接受落在 `$...$` 或 `$$...$$` 公式体里的选区",
        ]);
    }

    const fragment = raw.slice(start, end).trim();
    const fragmentIssues = validateFormulaFragment(fragment);
    if (fragmentIssues.length > 0) throw new FormulaClozeError("选区不是完整的公式片段", fragmentIssues);

    const beforeRaw = raw.slice(span.bodyStart, start);
    const afterRaw = raw.slice(end, span.bodyEnd);
    const before = beforeRaw.trim();
    const after = afterRaw.trim();
    // 卡面保留同一行的上下文（题目句子），否则公式卡会只剩一个孤零零的公式，失去题干语义
    const lineStart = raw.lastIndexOf("\n", span.bodyStart - 1) + 1;
    const lineEndIndex = raw.indexOf("\n", span.bodyEnd);
    const lineEnd = lineEndIndex < 0 ? raw.length : lineEndIndex;
    const contextBefore = raw.slice(lineStart, span.start);
    const contextAfter = raw.slice(span.end, lineEnd);
    const warnings: string[] = [];
    const prefer = options.prefer ?? "auto";

    const wantsCloze = prefer === "cloze" || (prefer === "auto" && span.kind === "inline");
    if (wantsCloze) {
        const splitIssues: string[] = [];
        validateSplitSegment(before, "片段左侧", splitIssues);
        validateSplitSegment(after, "片段右侧", splitIssues);
        if (span.kind === "block") splitIssues.push("块级公式 `$$...$$` 不能拆成多个行内公式");
        if (splitIssues.length === 0) {
            const parts: string[] = [];
            if (before) parts.push(`$${before}$`);
            parts.push(`==$${fragment}$==`);
            if (after) parts.push(`$${after}$`);
            const masked = `${contextBefore}${parts.join(" ")}${contextAfter}`.trim();
            const frontText = stripFormulaClozeMarks(masked);
            const backText = masked.replace(/(?<!=)==((?:[^=]|=(?!=))+?)==(?!=)/g, "$1").replace(/\$\$?/g, "").replace(/\s+/g, " ").trim();
            return {
                mode: "cloze",
                span,
                answer: fragment,
                before,
                after,
                questionMarkdown: masked,
                answerMarkdown: masked,
                frontText,
                backText,
                holeEm: estimateHoleEm(fragment),
                warnings,
            };
        }
        if (prefer === "cloze") {
            throw new FormulaClozeError("该选区无法安全拆成行内公式", splitIssues);
        }
        warnings.push("选区跨数学项，已自动改用原生打字卡（正面空孔，背面标准答案）");
    }

    // typedAnswer：问题块保留整条公式，只把片段换成定宽空孔（问题块源码里没有答案明文）
    const holeEm = estimateHoleEm(fragment);
    const hole = makeHole(holeEm);
    const questionBody = `${beforeRaw}${hole}${afterRaw}`;
    const questionFormula = `${contextBefore}${wrapFormula(questionBody, span.kind)}${contextAfter}`.trim();
    const answerFormula = wrapFormula(fragment, span.kind);
    const frontText = stripFormulaClozeMarks(`${contextBefore}${questionBody}${contextAfter}`).trim() || HOLE_TEXT;
    const backText = stripFormulaClozeMarks(`${contextBefore}${beforeRaw}${fragment}${afterRaw}${contextAfter}`).trim();
    return {
        mode: "typedAnswer",
        span,
        answer: fragment,
        before,
        after,
        questionMarkdown: questionFormula,
        answerMarkdown: answerFormula,
        frontText,
        backText,
        holeEm,
        warnings,
    };
}

/** 行内公式首尾不允许紧贴空白（思源不把 `$ x $` 当公式），因此把空白提到定界符外面 */
function wrapFormula(body: string, kind: FormulaKind): string {
    if (kind === "block") return `$$${String(body ?? "").trim()}$$`;
    const { lead, core, trail } = trimEdges(body);
    if (!core) return `${lead}${trail}`.trim();
    return `${lead}$${core}$${trail}`.replace(/\s+$/, "");
}

/**
 * 防泄题自检：正面（揭晓前）绝不能出现答案明文。
 * cloze 抹掉 `==...==` 后比对；typedAnswer 直接比对问题块（其源码本就不含答案）。
 */
export function verifyFormulaClozeAntiLeak(plan: FormulaClozePlan): { ok: boolean; leaks: string[] } {
    const leaks: string[] = [];
    const answer = String(plan?.answer ?? "").trim();
    if (!answer) {
        leaks.push("答案片段为空");
        return { ok: false, leaks };
    }
    const normalizedAnswer = normalizeForLeakCheck(answer);
    const frontSource = plan.mode === "cloze"
        ? stripFormulaClozeMarks(plan.questionMarkdown)
        : plan.questionMarkdown;
    const normalizedFront = normalizeForLeakCheck(frontSource);
    if (normalizedAnswer && normalizedFront.includes(normalizedAnswer)) {
        leaks.push(`正面出现答案明文：${answer}`);
    }
    // 原文里同一片段若在公式外重复出现（例如题干复制了一遍答案），正面同样会泄题
    if (normalizedAnswer && plan.mode === "cloze") {
        const outside = normalizeForLeakCheck(String(plan.span?.body ?? "").replace(answer, ""));
        if (outside.includes(normalizedAnswer)) leaks.push("同一条公式里还有一份相同片段：正面会重复泄露答案");
    }
    if (!plan.questionMarkdown.trim()) leaks.push("问题块内容为空");
    if (plan.mode === "typedAnswer" && !plan.answerMarkdown.includes(answer)) {
        leaks.push("打字卡答案块没有带上答案片段");
    }
    return { ok: leaks.length === 0, leaks };
}

/** 防泄题硬门禁：不通过直接抛错（制卡前必须调用） */
export function assertFormulaClozeAntiLeak(plan: FormulaClozePlan): FormulaClozePlan {
    const verdict = verifyFormulaClozeAntiLeak(plan);
    if (!verdict.ok) throw new FormulaClozeError("公式挖空正面会泄题，已中止", verdict.leaks);
    return plan;
}

/** UI 一行摘要 */
export function describeFormulaCloze(plan: FormulaClozePlan): string {
    const where = plan.span.kind === "block" ? "块级公式" : "行内公式";
    const how = plan.mode === "cloze" ? "原生挖空" : "原生打字卡";
    return `${where} · ${how} · 挖空「${plan.answer}」`;
}

// ---------------------------------------------------------------------------
// 落库编排（取消 0 残留 / 失败回滚）
// ---------------------------------------------------------------------------

export interface FormulaClozeSourceInput {
    /** 派生块 ID（cloze 1 块、typedAnswer 2 块：问题块 + 答案块） */
    blockIDs: string[];
    mode: FormulaClozeMode;
    sourceID?: string;
    reviewSetIDs?: string[];
}

export interface FormulaClozeCommitIO {
    /** 追加派生块到插件自有文档，返回块 ID */
    appendBlock: (markdown: string, parentID: string) => Promise<string>;
    /** 建 3.9 原生卡源（cloze / typedAnswer） */
    createSource: (input: FormulaClozeSourceInput) => Promise<{ sourceID: string; cardIDs: string[] }>;
    setBlockAttrs?: (blockID: string, attrs: Record<string, string>) => Promise<void>;
    /** 回滚：删派生块 */
    removeBlock?: (blockID: string) => Promise<void>;
    /** 回滚：删卡源 */
    removeSource?: (sourceID: string) => Promise<void>;
    /** 入组（原生卡源创建后补成员关系） */
    enrollCards?: (cardIDs: string[], deckID: string) => Promise<void>;
}

export interface FormulaClozeCommitOptions {
    /** 插件自有落块文档（绝不写用户原文所在文档） */
    parentID: string;
    deckID?: string;
    sourceID?: string;
    now?: () => number;
    /** 取消信号：aborted 后不再产生新写入，并回滚本次已写入内容 */
    signal?: { aborted: boolean };
}

export interface FormulaClozeCommitResult {
    created: boolean;
    sourceID?: string;
    cardIDs: string[];
    blockIDs: string[];
    rolledBack: boolean;
    error?: string;
}

/** 稳定卡源 ID：同一块 + 同一模式重复制卡不漂移成两个源（幂等前提） */
export function formulaClozeSourceID(blockID: string, mode: FormulaClozeMode): string {
    const clean = String(blockID ?? "").replace(/[^A-Za-z0-9._-]/g, "");
    return clean ? `lv-fcloze-${mode === "cloze" ? "c" : "t"}-${clean}` : "";
}

/**
 * 制卡落库：追加派生块 → 建原生卡源 → 入组。
 * - 取消（signal.aborted）→ 立即返回 `created:false`，一次写入都不发生（0 残留）；
 * - 任一步失败 → 先删卡源再删本次新建块（逆序），返回 `rolledBack:true` 与原错误。
 */
export async function commitFormulaCloze(
    io: FormulaClozeCommitIO,
    plan: FormulaClozePlan,
    options: FormulaClozeCommitOptions,
): Promise<FormulaClozeCommitResult> {
    const blockIDs: string[] = [];
    let sourceID = "";
    let cardIDs: string[] = [];
    let appendedCount = 0;
    const rollback = async () => {
        if (sourceID && io.removeSource) await io.removeSource(sourceID).catch(() => {});
        for (const blockID of blockIDs.slice().reverse()) {
            if (io.removeBlock) await io.removeBlock(blockID).catch(() => {});
        }
    };

    if (options?.signal?.aborted) {
        return { created: false, cardIDs: [], blockIDs: [], rolledBack: false };
    }
    assertFormulaClozeAntiLeak(plan);

    try {
        const parentID = String(options?.parentID ?? "").trim();
        if (!parentID) throw new FormulaClozeError("缺少落块文档 ID", ["parentID 不能为空"]);
        const marks = plan.mode === "cloze" ? [plan.questionMarkdown] : [plan.questionMarkdown, plan.answerMarkdown];
        for (const markdown of marks) {
            if (options?.signal?.aborted) {
                await rollback();
                return { created: false, cardIDs: [], blockIDs, rolledBack: appendedCount > 0, error: "已取消" };
            }
            const blockID = await io.appendBlock(markdown, parentID);
            if (!blockID) throw new FormulaClozeError("落块失败：内核没有返回块 ID");
            blockIDs.push(blockID);
            appendedCount += 1;
        }
        if (io.setBlockAttrs) {
            await io.setBlockAttrs(blockIDs[0], {
                "custom-lv-formula-cloze": "true",
                "custom-lv-formula-cloze-mode": plan.mode,
            }).catch(() => {});
        }
        sourceID = String(options?.sourceID ?? "").trim() || formulaClozeSourceID(blockIDs[0], plan.mode);
        const created = await io.createSource({
            blockIDs,
            mode: plan.mode,
            sourceID,
            reviewSetIDs: options?.deckID ? [options.deckID] : [],
        });
        sourceID = String(created?.sourceID ?? sourceID);
        cardIDs = (created?.cardIDs ?? []).map((id) => String(id ?? "")).filter(Boolean);
        if (cardIDs.length === 0) throw new FormulaClozeError("原生卡源没有生成任何卡片", ["reconcile 结果为空"]);
        if (options?.deckID && io.enrollCards) {
            await io.enrollCards(cardIDs, options.deckID);
        }
        if (options?.signal?.aborted) {
            await rollback();
            return { created: false, cardIDs: [], blockIDs, rolledBack: true, error: "已取消" };
        }
        return { created: true, sourceID, cardIDs, blockIDs, rolledBack: false };
    } catch (err) {
        await rollback();
        return {
            created: false,
            sourceID: sourceID || undefined,
            cardIDs: [],
            blockIDs,
            rolledBack: appendedCount > 0 || Boolean(sourceID),
            error: err instanceof Error ? err.message : String(err ?? "unknown"),
        };
    }
}

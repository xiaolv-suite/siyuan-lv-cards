/**
 * 打印复习卷导出纯模块（Markdown + 自带 `@media print` 的 HTML）。
 *
 * 设计原则：
 * - **只读**：只消费传入的卡片文本，绝不改用户 Markdown/块属性；
 * - **不泄题**：`includeAnswers:false` 时答案文本（含附录）一个字符都不进产物；
 * - **题号连续**：题目区与答案区共用同一份编号（跳过空题干时两侧一起跳过，不留空号）；
 * - **安全**：正文一律 HTML 转义；`<script>` 这类未知标签按字面文本保留并转义，
 *   不会被当成可执行内容（本模块只剥「排版用」白名单标签）；
 * - **可打印**：A4、分页、题间留白、可选页码（CSS `@page`），深浅主题/移动端全靠 CSS 变量，
 *   颜色使用系统色（`Canvas`/`CanvasText`）与 `prefers-color-scheme`，不写死任何色值。
 */

export interface PrintSheetCard {
    id: string;
    question: string;
    answer: string;
    /** 预留：导出侧目前不打印标签（只在调用方做筛选/分组用） */
    tags?: string[];
}

export interface PrintSheetOptions {
    title?: string;
    deckName?: string;
    /** 缺省 true；false 时答案（含附录）完全不出现 */
    includeAnswers?: boolean;
    /** 缺省 true：答案集中在卷末附录；false：答案紧跟每题 */
    answerAppendix?: boolean;
    /** 题间强制分页（HTML 用 CSS break-after，Markdown 用分隔线） */
    pageBreakBetweenCards?: boolean;
    /** 日期文本；缺省当天本地日期 */
    date?: string;
    locale?: "zh" | "en";
    /** 正数上限；超出即截断并记 issue */
    maxCards?: number;
}

export interface PrintSheetResult {
    markdown: string;
    html: string;
    questionCount: number;
    answerCount: number;
    issues: string[];
}

interface PrintSheetLabels {
    defaultTitle: string;
    questions: string;
    answers: string;
    deck: string;
    date: string;
    total: (count: number) => string;
    missingAnswer: string;
    empty: string;
    answerPrefix: string;
}

const LABELS: Record<"zh" | "en", PrintSheetLabels> = {
    zh: {
        defaultTitle: "复习卷",
        questions: "题目",
        answers: "答案",
        deck: "卡组",
        date: "日期",
        total: (count: number) => `共 ${count} 题`,
        missingAnswer: "（本题未提供答案）",
        empty: "（没有可打印的卡片）",
        answerPrefix: "答案：",
    },
    en: {
        defaultTitle: "Review Sheet",
        questions: "Questions",
        answers: "Answers",
        deck: "Deck",
        date: "Date",
        total: (count: number) => `${count} question(s)`,
        missingAnswer: "(no answer provided)",
        empty: "(no printable cards)",
        answerPrefix: "Answer: ",
    },
};

interface SheetEntry {
    no: number;
    question: string;
    answer: string;
}

// ---------- 纯文本化 ----------

/**
 * 去 HTML 标签/风格化（思源富文本残留），保留可读文本。
 * 只剥**排版白名单**标签；`<script>`、`<style>` 等未知标签原样保留成字面文本，
 * 由输出层转义——这样既有可见证据（不会被静默吞掉），也不会被执行。
 * 公式（`$...$`/`$$...$$`）与挖空（`==...==`）的原文标记保持不变。
 */
export function stripToPlainForSheet(markdown: string): string {
    let text = String(markdown ?? "");
    if (!text) return "";

    // 1. 换行与媒体占位（图片/音视频在纸上无法播放，替换成可读占位符）
    text = text.replace(/<br\s*\/?>/gi, "\n");
    text = text.replace(/<\/?(?:img|audio|video|source|iframe|svg|canvas)\b[^>]*?\/?>/gi, (tag: string) => {
        if (tag.startsWith("</")) return "";
        const name = tag.match(/^<\s*([a-z]+)/i)?.[1]?.toLowerCase() ?? "";
        if (name === "img") return "[图片]";
        if (name === "audio") return "[音频]";
        if (name === "video") return "[视频]";
        return "";
    });
    text = text.replace(/\[sound\s*:\s*[^\]]+\]/gi, "[音频]");
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_whole: string, alt: string) => {
        const label = String(alt ?? "").trim();
        return label ? `[图片：${label}]` : "[图片]";
    });

    // 2. 块级标签 → 换行；行内样式标签 → 直接去掉（保留内部文字）
    text = text.replace(/<\/?(?:p|div|section|article|header|footer|figure|figcaption|details|summary|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|blockquote|h[1-6])\b[^>]*>/gi, "\n");
    text = text.replace(/<\/?(?:b|strong|i|em|u|s|del|mark|sub|sup|small|big|font|span|code|kbd|abbr|cite|q|pre)\b[^>]*>/gi, "");

    // 3. 基本实体解码（&amp; 最后处理，避免二次解码）
    text = text
        .replace(/&nbsp;/gi, " ")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&amp;/gi, "&");

    // 4. 空白收敛（保留段落结构）
    return text
        .replace(/[ \t]+\n/g, "\n")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

// ---------- 转义 ----------

/** Markdown 输出用：转义 HTML 元字符（`<script>` 等不会在渲染时变成真标签）。 */
function escapeMarkdownText(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** HTML 输出用：完整转义（含引号）。 */
export function escapeSheetHtml(text: string): string {
    return String(text ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

// ---------- 选项规整 ----------

function todayString(): string {
    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function normalizeMaxCards(raw: unknown, issues: string[]): number | null {
    if (raw === undefined || raw === null) return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
        issues.push(`选项 maxCards 非法（${String(raw)}），已忽略（按不截断处理）`);
        return null;
    }
    return Math.floor(value);
}

// ---------- 样式 ----------

const PRINT_SHEET_STYLES = `
:root {
    color-scheme: light dark;
    --lv-print-fg: CanvasText;
    --lv-print-bg: Canvas;
    --lv-print-muted: GrayText;
    --lv-print-line: color-mix(in srgb, CanvasText 18%, Canvas);
    --lv-print-accent: color-mix(in srgb, CanvasText 72%, Canvas);
    --lv-print-gap: 8mm;
    --lv-print-radius: 2mm;
    --lv-print-font: 11.5pt/1.65 "Noto Serif CJK SC", "Songti SC", "SimSun", Georgia, serif;
    --lv-print-ui-font: 10.5pt/1.45 "Noto Sans CJK SC", "PingFang SC", system-ui, sans-serif;
}
@media (prefers-color-scheme: dark) {
    :root {
        --lv-print-line: color-mix(in srgb, CanvasText 28%, Canvas);
        --lv-print-accent: color-mix(in srgb, CanvasText 86%, Canvas);
    }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body.lv-print-sheet {
    background: var(--lv-print-bg);
    color: var(--lv-print-fg);
    font: var(--lv-print-font);
    padding: var(--lv-print-gap);
}
.lv-print-head { margin-bottom: calc(var(--lv-print-gap) * 1.2); border-bottom: 1px solid var(--lv-print-line); padding-bottom: var(--lv-print-gap); }
.lv-print-title { margin: 0 0 2mm; font: 600 18pt/1.3 var(--lv-print-ui-font); }
.lv-print-meta { margin: 0; display: flex; flex-wrap: wrap; gap: 4mm; color: var(--lv-print-muted); font: var(--lv-print-ui-font); }
.lv-print-meta span { white-space: nowrap; }
.lv-print-section { margin-top: calc(var(--lv-print-gap) * 1.4); }
.lv-print-section-title { margin: 0 0 3mm; font: 600 13pt/1.3 var(--lv-print-ui-font); color: var(--lv-print-accent); }
.lv-print-list { margin: 0; padding: 0; list-style: none; }
.lv-print-item { display: grid; grid-template-columns: 9mm 1fr; gap: 2mm; padding: 3mm 0; border-bottom: 1px dashed var(--lv-print-line); break-inside: avoid; page-break-inside: avoid; }
.lv-print-no { font: 600 10.5pt/1.6 var(--lv-print-ui-font); color: var(--lv-print-muted); text-align: right; }
.lv-print-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.lv-print-inline-answer { grid-column: 2; margin-top: 1mm; color: var(--lv-print-accent); font-size: 0.95em; }
.lv-print-answers .lv-print-item { border-bottom-style: dotted; }
.lv-print-empty { color: var(--lv-print-muted); font: var(--lv-print-ui-font); }
@page {
    size: A4;
    margin: 16mm 14mm;
    @bottom-center { content: counter(page) " / " counter(pages); font-size: 8.5pt; color: var(--lv-print-muted); }
}
@media print {
    body.lv-print-sheet { padding: 0; }
    .lv-print-answers { break-before: page; page-break-before: always; }
    .lv-print-sheet--break .lv-print-item { break-after: page; page-break-after: always; }
    .lv-print-sheet--break .lv-print-item:last-child { break-after: auto; page-break-after: auto; }
}
@media screen and (max-width: 780px) {
    body.lv-print-sheet { padding: 4mm; }
    .lv-print-item { grid-template-columns: 7mm 1fr; }
}
`.trim();

// ---------- 产物构建 ----------

function buildMarkdown(
    entries: readonly SheetEntry[],
    labels: PrintSheetLabels,
    title: string,
    deckName: string,
    date: string,
    includeAnswers: boolean,
    answerAppendix: boolean,
    pageBreakBetweenCards: boolean,
): string {
    const header: string[] = [`# ${escapeMarkdownText(title)}`, ""];
    if (deckName) header.push(`- ${labels.deck}：${escapeMarkdownText(deckName)}`);
    header.push(`- ${labels.date}：${escapeMarkdownText(date)}`);
    header.push(`- ${labels.total(entries.length)}`);

    // 题号用显式文本（而不是 Markdown 有序列表）：
    // 列表一旦被分隔线/分页打断就会重新编号，题号连续性必须由内容本身保证。
    const separator = pageBreakBetweenCards ? "\n\n---\n\n" : "\n\n";
    const questionBlocks = entries.map((entry) => {
        const lines = [`**${entry.no}.** ${escapeMarkdownText(entry.question)}`];
        if (includeAnswers && !answerAppendix) {
            lines.push("", `↳ **${labels.answerPrefix}**${escapeMarkdownText(entry.answer || labels.missingAnswer)}`);
        }
        return lines.join("\n");
    });
    const answerBlocks = entries.map((entry) => `**${entry.no}.** ${escapeMarkdownText(entry.answer || labels.missingAnswer)}`);

    const parts = [...header, "", `## ${labels.questions}`, "", entries.length === 0 ? labels.empty : questionBlocks.join(separator)];
    if (includeAnswers && answerAppendix) {
        parts.push("", `## ${labels.answers}`, "", answerBlocks.join(separator));
    }
    return `${parts.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

function buildHtml(
    entries: readonly SheetEntry[],
    labels: PrintSheetLabels,
    title: string,
    deckName: string,
    date: string,
    includeAnswers: boolean,
    answerAppendix: boolean,
    pageBreakBetweenCards: boolean,
    locale: "zh" | "en",
): string {
    const meta: string[] = [];
    if (deckName) meta.push(`<span>${labels.deck}：${escapeSheetHtml(deckName)}</span>`);
    meta.push(`<span>${labels.date}：${escapeSheetHtml(date)}</span>`);
    meta.push(`<span>${labels.total(entries.length)}</span>`);

    const questionItems = entries.length === 0
        ? `<p class="lv-print-empty">${labels.empty}</p>`
        : `<ol class="lv-print-list" role="list">${entries.map((entry) => {
            const inline = includeAnswers && !answerAppendix
                ? `<div class="lv-print-inline-answer">${labels.answerPrefix}${escapeSheetHtml(entry.answer || labels.missingAnswer)}</div>`
                : "";
            return `<li class="lv-print-item" id="lv-print-q-${entry.no}">`
                + `<span class="lv-print-no" aria-hidden="true">${entry.no}.</span>`
                + `<div class="lv-print-text">${escapeSheetHtml(entry.question)}</div>`
                + inline
                + "</li>";
        }).join("")}</ol>`;

    const answerSection = includeAnswers && answerAppendix
        ? `<section class="lv-print-section lv-print-answers" aria-labelledby="lv-print-a-heading">`
            + `<h2 class="lv-print-section-title" id="lv-print-a-heading">${labels.answers}</h2>`
            + `<ol class="lv-print-list" role="list">${entries.map((entry) => (
                `<li class="lv-print-item" id="lv-print-a-${entry.no}">`
                + `<span class="lv-print-no" aria-hidden="true">${entry.no}.</span>`
                + `<div class="lv-print-text">${escapeSheetHtml(entry.answer || labels.missingAnswer)}</div>`
                + "</li>"
            )).join("")}</ol></section>`
        : "";

    return `<!DOCTYPE html>
<html lang="${locale === "en" ? "en" : "zh-CN"}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeSheetHtml(title)}</title>
<style>
${PRINT_SHEET_STYLES}
</style>
</head>
<body class="lv-print-sheet${pageBreakBetweenCards ? " lv-print-sheet--break" : ""}">
<header class="lv-print-head">
<h1 class="lv-print-title">${escapeSheetHtml(title)}</h1>
<p class="lv-print-meta">${meta.join("")}</p>
</header>
<main>
<section class="lv-print-section" aria-labelledby="lv-print-q-heading">
<h2 class="lv-print-section-title" id="lv-print-q-heading">${labels.questions}</h2>
${questionItems}
</section>
${answerSection}
</main>
</body>
</html>
`;
}

/**
 * 构建打印复习卷（Markdown + 可独立打印的 HTML）。
 * 空题干的卡会被跳过并记 issue（否则题号与答案区会错位）。
 */
export function buildPrintSheet(cards: PrintSheetCard[], options: PrintSheetOptions = {}): PrintSheetResult {
    if (!Array.isArray(cards)) {
        throw new Error("打印复习卷：cards 必须是数组");
    }
    const opts = options ?? {};
    const locale: "zh" | "en" = opts.locale === "en" ? "en" : "zh";
    const labels = LABELS[locale];
    const issues: string[] = [];
    const includeAnswers = opts.includeAnswers !== false;
    const answerAppendix = includeAnswers && opts.answerAppendix !== false;
    const deckName = String(opts.deckName ?? "").trim();
    const title = String(opts.title ?? "").trim() || (deckName ? `${labels.defaultTitle} · ${deckName}` : labels.defaultTitle);
    const date = String(opts.date ?? "").trim() || todayString();
    const pageBreakBetweenCards = opts.pageBreakBetweenCards === true;

    const maxCards = normalizeMaxCards(opts.maxCards, issues);
    let source = cards;
    if (maxCards !== null && cards.length > maxCards) {
        issues.push(`卡片数 ${cards.length} 超过上限 ${maxCards}，已截断（丢弃 ${cards.length - maxCards} 张）`);
        source = cards.slice(0, maxCards);
    }

    const entries: SheetEntry[] = [];
    source.forEach((card, index) => {
        const question = stripToPlainForSheet(String(card?.question ?? ""));
        if (!question) {
            issues.push(`第 ${index + 1} 张卡的正面为空，已跳过（题号保持连续，不留空号）`);
            return;
        }
        const answer = includeAnswers ? stripToPlainForSheet(String(card?.answer ?? "")) : "";
        const no = entries.length + 1;
        if (includeAnswers && !answer) {
            issues.push(`第 ${no} 题缺少答案文本，答案区以占位符打印`);
        }
        entries.push({ no, question, answer });
    });

    const markdown = buildMarkdown(entries, labels, title, deckName, date, includeAnswers, answerAppendix, pageBreakBetweenCards);
    const html = buildHtml(entries, labels, title, deckName, date, includeAnswers, answerAppendix, pageBreakBetweenCards, locale);
    return {
        markdown,
        html,
        questionCount: entries.length,
        answerCount: includeAnswers ? entries.length : 0,
        issues,
    };
}

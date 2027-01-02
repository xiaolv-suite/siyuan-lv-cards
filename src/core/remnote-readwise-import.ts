/**
 * RemNote / Readwise 外部导出导入解析（最小可用，逐条报错，绝不静默吞行）。
 *
 * 格式口径（写死在这里，不做猜测式扩展）：
 * - **RemNote**：Markdown 大纲，一行一条概念卡 `- 问题 :: 答案`（`::` 前后可有空格；
 *   `:::` 视为描述卡分隔符，取三冒号）。`####` 标题行与缩进层级里的同型行同样识别；
 *   `- ` 开头但没有分隔符的行是普通大纲项，不是卡、也不报错。
 *   只有「看起来想当卡」的行——含分隔符但某一侧为空——才进 errors。
 * - **Readwise Markdown**：`> 高亮`（可多行，连续的 `>` 行合并）后接 `— 书名`（em dash/en dash/`--`）
 *   或 `## 章节`；高亮=正面，紧随其后的备注行（Note）或书名=背面，备注优先。
 * - **Readwise CSV**：表头含 `Highlight`（必需）以及 `Note`/`Title`/`Author`/`URL`/`Tags` 之一；
 *   逐行解析，引号内逗号/换行/`""` 转义按 RFC 4180 处理，列数不符按行记 error。
 * - 单卡 front/back 去空白后为空 → 该条进 errors（不跳过、不静默）。
 * - 未知格式 → `detectExternalFormat` 返回 `unknown`，`parseExternalExport` 抛可读 Error。
 * - 体积上限 8 MiB（UTF-8 字节）：超过直接抛错，避免把整库塞进主线程。
 */

/** 外部导入体积上限：8 MiB（UTF-8 字节）。 */
export const EXTERNAL_IMPORT_MAX_BYTES = 8 * 1024 * 1024;

import { assertImportTextWithinLimits, sanitizeImportedMarkdown } from "./import-sanitize";

export interface ExternalImportCard {
    front: string;
    back: string;
    tags: string[];
    /** 来源书名/章节（Readwise 有，RemNote 无） */
    source?: string;
    /** 源文件中的行号（1 起） */
    line: number;
}

export interface ExternalImportError {
    line: number;
    reason: string;
    raw: string;
}

export interface ExternalImportResult {
    format: "remnote" | "readwise";
    cards: ExternalImportCard[];
    errors: ExternalImportError[];
    stats: { total: number; parsed: number; failed: number };
}

const textEncoder = new TextEncoder();

function formatBytes(bytes: number): string {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${bytes} 字节`;
}

/** 统一换行 + 体积校验；非字符串输入直接判错（读成二进制/空文件是常见误用）。 */
function normalizeInput(text: unknown): string {
    if (typeof text !== "string") {
        throw new Error("导入失败：文件内容必须是文本（请确认读取的是 Markdown/CSV，而不是二进制或空文件）");
    }
    const bytes = textEncoder.encode(text).length;
    if (bytes > EXTERNAL_IMPORT_MAX_BYTES) {
        throw new Error(
            `导入失败：文件 ${formatBytes(bytes)} 超过 ${formatBytes(EXTERNAL_IMPORT_MAX_BYTES)} 上限，请拆分后再导入`,
        );
    }
    const normalized = text.replace(/\r\n?/g, "\n");
    assertImportTextWithinLimits(normalized, "外部导出文件", { maxChars: EXTERNAL_IMPORT_MAX_BYTES });
    return normalized;
}

function emptyResult(format: "remnote" | "readwise"): ExternalImportResult {
    return { format, cards: [], errors: [], stats: { total: 0, parsed: 0, failed: 0 } };
}

function finalize(format: "remnote" | "readwise", cards: ExternalImportCard[], errors: ExternalImportError[]): ExternalImportResult {
    return { format, cards, errors, stats: { total: cards.length + errors.length, parsed: cards.length, failed: errors.length } };
}

// ---------- 格式探测 ----------

const READWISE_ATTRIBUTION_RE = /^\s*(?:—|–|--+)\s*(\S.*)$/;
const REMNOTE_BULLET_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const HEADING_RE = /^\s*#{1,6}\s+/;

function firstNonEmptyLine(text: string): string {
    for (const line of text.split("\n")) {
        if (line.trim()) return line;
    }
    return "";
}

function looksLikeReadwiseCsv(text: string): boolean {
    const header = firstNonEmptyLine(text);
    if (!header || !header.includes(",")) return false;
    if (!/(?:^|,|")\s*highlight\s*(?:"|,|$)/i.test(header)) return false;
    return /(?:note|title|author|book|url)/i.test(header);
}

/**
 * 没有 Highlight 表头、但首行就是逗号分隔表头的文本，也要走 CSV 分支：
 * 这样「显式指定 readwise 却是坏 CSV」会得到可读的缺列错误，而不是静默返回空结果。
 * 以 `>`（引用块）或 `#`（标题）开头的首行仍是 Markdown，不会被误判。
 */
function looksLikeCsvShape(text: string): boolean {
    const header = firstNonEmptyLine(text);
    if (!header || !header.includes(",")) return false;
    return !/^\s*[>#]/.test(header);
}

export function detectExternalFormat(text: string): "remnote" | "readwise" | "unknown" {
    if (typeof text !== "string" || !text.trim()) return "unknown";
    const source = text.replace(/\r\n?/g, "\n");
    if (looksLikeReadwiseCsv(source)) return "readwise";
    // Readwise Markdown：引用块 + 书名归属行
    const hasQuote = /^\s*>\s*\S/m.test(source);
    const hasAttribution = source.split("\n").some((line) => READWISE_ATTRIBUTION_RE.test(line));
    if (hasQuote && hasAttribution) return "readwise";
    // RemNote：大纲行/标题行带概念卡分隔符
    if (/^\s*(?:[-*+]|\d+[.)])\s+.*::/m.test(source)) return "remnote";
    if (/^\s*#{1,6}\s+.*::/m.test(source)) return "remnote";
    // 退化：行内存在「空白 :: 空白」的中文概念卡写法
    if (/\S\s+::\s+\S/.test(source)) return "remnote";
    return "unknown";
}

// ---------- RemNote ----------

/** 剥掉大纲符号与标题井号（可能叠用，如 `## - 问题 :: 答案`）。 */
function stripOutlinePrefix(line: string): string {
    let text = line;
    for (let guard = 0; guard < 4; guard++) {
        const before = text;
        text = text.replace(REMNOTE_BULLET_RE, "").replace(HEADING_RE, "");
        if (text === before) break;
    }
    return text.trim();
}

/**
 * 定位概念卡分隔符（`:::` 优先，其次 `::`）。
 * 前后紧贴 ASCII 词字符的 `::`（如 `std::vector`）不算分隔符——代码/命名空间不得被误切。
 */
function locateSeparator(body: string): { index: number; length: number } | null {
    const triple = /(?<![A-Za-z0-9_:]):::(?![A-Za-z0-9_])/.exec(body);
    if (triple) return { index: triple.index, length: 3 };
    const double = /(?<![A-Za-z0-9_:])::(?![A-Za-z0-9_])/.exec(body);
    if (double) return { index: double.index, length: 2 };
    return null;
}

function extractHashtags(text: string): string[] {
    const out: string[] = [];
    const pattern = /(?:^|\s)#([\p{L}\p{N}_/-]{1,64})/gu;
    for (const match of text.matchAll(pattern)) {
        const tag = match[1];
        if (tag && !out.includes(tag)) out.push(tag);
    }
    return out;
}

export function parseRemnoteExport(text: string): ExternalImportResult {
    const source = normalizeInput(text);
    if (!source.trim()) return emptyResult("remnote");
    const cards: ExternalImportCard[] = [];
    const errors: ExternalImportError[] = [];
    const lines = source.split("\n");

    for (let index = 0; index < lines.length; index++) {
        const raw = lines[index];
        const lineNo = index + 1;
        if (!raw.trim()) continue;
        const body = stripOutlinePrefix(raw);
        if (!body) continue;
        const separator = locateSeparator(body);
        if (!separator) continue; // 普通大纲项/标题/正文段落：不是卡，不报错
        const front = body.slice(0, separator.index).trim();
        const back = body.slice(separator.index + separator.length).trim();
        if (!front || !back) {
            errors.push({
                line: lineNo,
                reason: !front ? "概念卡的问题（分隔符左侧）为空" : "概念卡的答案（分隔符右侧）为空",
                raw,
            });
            continue;
        }
        cards.push({ front, back, tags: extractHashtags(body), line: lineNo });
    }
    return finalize("remnote", cards, errors);
}

// ---------- Readwise CSV ----------

interface CsvRecord {
    fields: string[];
    /** 记录起始行号（1 起） */
    line: number;
    raw: string;
}

/**
 * RFC 4180 风格的逐字符 CSV 解析：支持引号内逗号/换行/`""` 转义与 CRLF。
 * 返回每条记录的起始行号，供逐行报错定位。
 */
function parseCsvRecords(source: string): CsvRecord[] {
    const records: CsvRecord[] = [];
    let field = "";
    let fields: string[] = [];
    let line = 1;
    let recordStart = 1;
    let rawStart = 0;
    let inQuotes = false;
    let index = 0;

    const pushField = () => {
        fields.push(field);
        field = "";
    };
    const pushRecord = (end: number) => {
        pushField();
        records.push({ fields, line: recordStart, raw: source.slice(rawStart, end) });
        fields = [];
        recordStart = line + 1;
        rawStart = end + 1;
    };

    for (; index < source.length; index++) {
        const ch = source[index];
        if (inQuotes) {
            if (ch === '"') {
                if (source[index + 1] === '"') {
                    field += '"';
                    index++;
                } else {
                    inQuotes = false;
                }
                continue;
            }
            if (ch === "\n") line++;
            field += ch;
            continue;
        }
        if (ch === '"' && field === "") {
            inQuotes = true;
            continue;
        }
        if (ch === ",") {
            pushField();
            continue;
        }
        if (ch === "\n") {
            pushRecord(index);
            line++;
            continue;
        }
        field += ch;
    }
    if (field !== "" || fields.length > 0) {
        pushRecord(source.length);
    }
    return records;
}

function headerIndex(header: readonly string[], names: readonly string[]): number {
    for (const name of names) {
        const at = header.indexOf(name);
        if (at >= 0) return at;
    }
    return -1;
}

function cellOf(record: CsvRecord, index: number): string {
    if (index < 0) return "";
    return String(record.fields[index] ?? "");
}

function parseReadwiseCsv(source: string): ExternalImportResult {
    const records = parseCsvRecords(source);
    const cards: ExternalImportCard[] = [];
    const errors: ExternalImportError[] = [];
    if (records.length === 0) return emptyResult("readwise");
    const header = records[0].fields.map((name) => name.trim().toLowerCase().replace(/^\ufeff/, ""));
    const highlightAt = headerIndex(header, ["highlight"]);
    if (highlightAt < 0) {
        throw new Error("Readwise CSV 缺少 Highlight 列：请确认导出的 CSV 表头（至少需要 Highlight）");
    }
    const noteAt = headerIndex(header, ["note"]);
    const titleAt = headerIndex(header, ["title", "book title", "book"]);
    const authorAt = headerIndex(header, ["author"]);
    const tagsAt = headerIndex(header, ["tags", "tag"]);

    for (let index = 1; index < records.length; index++) {
        const record = records[index];
        if (record.fields.every((value) => !String(value).trim())) continue;
        if (record.fields.length !== header.length) {
            errors.push({
                line: record.line,
                reason: `列数不匹配（表头 ${header.length} 列，本行 ${record.fields.length} 列）`,
                raw: record.raw,
            });
            continue;
        }
        const front = cellOf(record, highlightAt).trim();
        const note = cellOf(record, noteAt).trim();
        const title = cellOf(record, titleAt).trim();
        const author = cellOf(record, authorAt).trim();
        const back = note || title;
        if (!front) {
            errors.push({ line: record.line, reason: "高亮（Highlight）为空", raw: record.raw });
            continue;
        }
        if (!back) {
            errors.push({ line: record.line, reason: "缺少 Note/书名（Title），背面为空", raw: record.raw });
            continue;
        }
        const tags = cellOf(record, tagsAt)
            .split(/[,;|]/)
            .map((tag) => tag.trim())
            .filter(Boolean);
        cards.push({ front, back, tags, source: title || author || undefined, line: record.line });
    }
    return finalize("readwise", cards, errors);
}

// ---------- Readwise Markdown ----------

interface HighlightBlock {
    lines: string[];
    line: number;
}

export function parseReadwiseExport(text: string): ExternalImportResult {
    const source = normalizeInput(text);
    if (!source.trim()) return emptyResult("readwise");
    if (looksLikeReadwiseCsv(source) || looksLikeCsvShape(source)) return parseReadwiseCsv(source);

    const cards: ExternalImportCard[] = [];
    const errors: ExternalImportError[] = [];
    let section = "";
    let highlight: HighlightBlock | null = null;
    let noteLines: string[] = [];
    let bookTitle = "";
    let blockClosed = false;

    const flush = () => {
        if (!highlight) {
            noteLines = [];
            bookTitle = "";
            blockClosed = false;
            return;
        }
        const block = highlight;
        highlight = null;
        const front = block.lines.join(" ").replace(/\s+/g, " ").trim();
        const note = noteLines.join(" ").replace(/\s+/g, " ").trim();
        noteLines = [];
        const back = note || bookTitle;
        const raw = block.lines.join("\n");
        if (!front) {
            errors.push({ line: block.line, reason: "高亮内容为空", raw });
        } else if (!back) {
            errors.push({ line: block.line, reason: "缺少备注（Note）与书名（— 书名），背面为空", raw });
        } else {
            cards.push({ front, back, tags: [], source: bookTitle || section || undefined, line: block.line });
        }
        bookTitle = "";
        blockClosed = false;
    };

    const lines = source.split("\n");
    for (let index = 0; index < lines.length; index++) {
        const raw = lines[index];
        const lineNo = index + 1;
        if (!raw.trim()) {
            if (highlight) blockClosed = true;
            continue;
        }
        // 分隔线（---/***/___）不是内容，忽略
        if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(raw)) continue;
        const quote = raw.match(/^\s*>\s?(.*)$/);
        if (quote) {
            let content = quote[1] ?? "";
            content = content.replace(/^\[![a-z]+\]\s*/i, "").trim();
            if (highlight && blockClosed) flush();
            if (!highlight) highlight = { lines: [], line: lineNo };
            if (content) highlight.lines.push(content);
            blockClosed = false;
            continue;
        }
        const heading = raw.match(/^\s*#{1,6}\s+(.*)$/);
        if (heading) {
            flush();
            section = (heading[1] ?? "").trim();
            continue;
        }
        const attribution = raw.match(READWISE_ATTRIBUTION_RE);
        if (attribution) {
            bookTitle = (attribution[1] ?? "").trim();
            if (highlight) blockClosed = true;
            continue;
        }
        if (!highlight) continue; // 前言/无关正文
        const note = raw.trim().replace(/^(?:notes?|备注)\s*[:：]\s*/i, "").trim();
        if (note) noteLines.push(note);
        blockClosed = true;
    }
    flush();
    return finalize("readwise", cards, errors);
}

// ---------- 统一入口 ----------

/**
 * 解析外部导出：显式 `format` 优先，否则探测；探测不出就抛可读错误（不返回空成功）。
 */
export function parseExternalExport(text: string, format?: "remnote" | "readwise"): ExternalImportResult {
    const source = normalizeInput(text);
    const resolved = format ?? detectExternalFormat(source);
    if (resolved === "remnote") return parseRemnoteExport(source);
    if (resolved === "readwise") return parseReadwiseExport(source);
    throw new Error(
        "无法识别的导入格式：支持 RemNote（`- 问题 :: 答案` 大纲）与 Readwise（`> 高亮` + `— 书名` 的 Markdown，"
        + "或表头含 Highlight 的 CSV）。请检查文件内容，或显式指定 format。",
    );
}

// ---------- 回写成可导入 Markdown ----------

/** 双等号是「答案」定界符：外部正文里的 `==` 降为单个 `=`，保证合成结果可被现有导入器识别。 */
function defuseClozeDelimiters(text: string): string {
    return text.replace(/={2,}/g, "=");
}

/**
 * 每卡一段：`问题` + 空行 + `==答案==`。
 * 该形态命中 `src/core/flashcard-quality.ts` 的 `hasMarkedAnswer`（与 `src/core/delimited-qa.ts`
 * 共用的挖空定界符口径），即现有导入链路认的「标准挖空卡」。
 * 空 front/back 的卡不产出半张残卡（调用方应先看 `errors`）。
 */
export function composeExternalImportMarkdown(cards: ExternalImportCard[]): string {
    if (!Array.isArray(cards)) {
        throw new Error("导出 Markdown 合成：cards 必须是数组");
    }
    const blocks: string[] = [];
    for (const card of cards) {
        const front = sanitizeImportedMarkdown(defuseClozeDelimiters(String(card?.front ?? "")).replace(/\s+/g, " ").trim());
        const back = sanitizeImportedMarkdown(defuseClozeDelimiters(String(card?.back ?? "")).replace(/\s+/g, " ").trim());
        if (!front || !back) continue;
        blocks.push(`${front}\n\n==${back}==`);
    }
    return blocks.join("\n\n");
}

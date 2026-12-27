import { hasDelimitedQa } from "./delimited-qa";
import { ATTR_LV_ATTR_SUBTYPE, extractCardAnswerAttr, extractCardQuestionAttr } from "./block-attributes";

export type QaDraftIssue = "empty-question" | "empty-answer" | "reserved-markup";

const INLINE_OR_BLOCK_CODE = /```([\s\S]*?)```|`([^`\n]+)`/g;
const LATEX_MATH = /\$\$([\s\S]*?)\$\$|\$([^$\n]+)\$/g;

/**
 * 不使用 `\p{L}` / `\p{N}` Unicode 属性转义（思源 3.9 goja 内核不可靠支持）：
 * 按码点判断常见文字/数字，排除中英文标点、空白与符号。
 */
function isWordOrNumCodePoint(cp: number): boolean {
    if ((cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5A) || (cp >= 0x61 && cp <= 0x7A)) return true;
    if (cp === 0xD7 || cp === 0xF7) return false;
    if (cp >= 0x00C0 && cp <= 0x02AF) return true;
    if (cp >= 0x0370 && cp <= 0x1FFF) return true;
    if (cp >= 0x3040 && cp <= 0x30FF) return true;
    if (cp >= 0x3400 && cp <= 0x4DBF) return true;
    if (cp >= 0x4E00 && cp <= 0x9FFF) return true;
    if (cp >= 0xAC00 && cp <= 0xD7AF) return true;
    if (cp >= 0xF900 && cp <= 0xFAFF) return true;
    if ((cp >= 0xFF10 && cp <= 0xFF19) || (cp >= 0xFF21 && cp <= 0xFF3A) || (cp >= 0xFF41 && cp <= 0xFF5A)) return true;
    if (cp >= 0x20000 && cp <= 0x2FA1F) return true;
    return false;
}

function hasUnicodeWordOrNum(text: string): boolean {
    for (const ch of text) {
        const cp = ch.codePointAt(0) ?? 0;
        if (isWordOrNumCodePoint(cp)) return true;
    }
    return false;
}

/**
 * 校验文本是否具备实质题面内容。
 * 阻断纯标点占位符（如 ???、。。。、—— 等），同时保护：
 * 1. 行内代码与代码块
 * 2. LaTeX 数学公式
 * 3. 任何语言的实质文字字符（汉字、字母等）与数字（如 DNA、CPU、3）
 */
export function hasMeaningfulPrompt(markdownOrText: string): boolean {
    const raw = String(markdownOrText ?? "").trim();
    if (!raw) return false;

    // 1. 如果包含非空行内代码或代码块，视为有内容
    if ([...raw.matchAll(INLINE_OR_BLOCK_CODE)].some(match => (match[1] ?? match[2] ?? "").trim())) return true;

    // 2. 如果包含非空 LaTeX 公式，视为有内容
    if ([...raw.matchAll(LATEX_MATH)].some(match => (match[1] ?? match[2] ?? "").trim())) return true;

    // 3. 清理 HTML 标签、实体和零宽字符
    const cleaned = raw
        // 图像地址和替代文字不能让无效图像冒充可见题面；有效图片由 hasImageContent 单独判定。
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/<[^>]*>/g, " ")
        .replace(/&(?:[a-z][a-z0-9]+|#\d+|#x[\da-f]+);/gi, " ")
        .replace(/[\u0000-\u001f\u007f-\u009f\u00a0\u200b-\u200d\u2060\ufeff]/g, " ")
        .replace(/[#*_`~>\[\]()]/g, " ")
        .trim();

    if (!cleaned) return false;

    // 4. 必须包含至少一个实质文字（字母、汉字、假名等）或数字
    return hasUnicodeWordOrNum(cleaned);
}

export function validateQaDraft(q: string, a: string): QaDraftIssue[] {
    const issues: QaDraftIssue[] = [];
    const trimmedQ = String(q ?? "").trim();
    const trimmedA = String(a ?? "").trim();
    if (!trimmedQ || (!hasMeaningfulPrompt(trimmedQ) && !hasImageContent(trimmedQ))) {
        issues.push("empty-question");
    }
    if (!trimmedA) issues.push("empty-answer");
    if (trimmedQ.includes("==") || trimmedA.includes("==")) issues.push("reserved-markup");
    return issues;
}

export function serializeQaCard(q: string, a: string): string {
    const issues = validateQaDraft(q, a);
    if (issues.length > 0) throw new Error(`invalid flashcard: ${issues.join(",")}`);
    return `${q.trim()} ==${a.trim()}==`;
}

export function hasMarkedAnswer(markdown: string): boolean {
    const text = String(markdown ?? "");
    // 挖空定界符规范：必须且仅能为连续两个等号（前后均不能紧挨等号），
    // 既能精准排除畸形标记（如 ===answer== 或 ==answer===），又天然保护代码中合法的 === 严格全等运算符
    const CLOZE_REGEX = /(?<!=)==(?!=)([\s\S]*?)(?<!=)==(?!=)/g;
    const matches = [...text.matchAll(CLOZE_REGEX)];
    if (matches.length === 0) return false;
    for (const match of matches) {
        const content = match[1];
        if (!content || !content.trim()) return false;
    }
    const withoutValidClozes = text.replace(CLOZE_REGEX, "");
    return !/(?<!=)==(?!=)/.test(withoutValidClozes);
}

/** Cloze export must hide every plain-text answer fragment, including extra fields. */
export function concealUnmarkedText(text: string): string {
    const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!normalized) return "";
    if (normalized.includes("==") && !hasMarkedAnswer(normalized)) {
        throw new Error("invalid flashcard: invalid cloze markup");
    }
    return normalized
        .split(/(==[\s\S]*?==)/g)
        .map(part => {
            if (!part) return "";
            if (part.startsWith("==") && part.endsWith("==") && part.length > 4) return part;
            const plain = part.trim().replace(/^\/\s*/, "").trim();
            return plain ? `==${plain}==` : "";
        })
        .filter(Boolean)
        .join(" ");
}

/**
 * 解析思源超级块闪卡 Markdown（`{{{row` 或 `{{{col` ... `}}}`）。
 * 遵循思源原生超级块闪卡规范：第 1 个非空子块为正面题干，第 2 个及后续非空子块为背面答案；
 * 分隔空行时跳过围栏代码块、多行公式块及嵌套子超级块内部的空行，并剥离顶层行级 `{: ...}` IAL 属性。
 */
export function parseSuperBlockMarkdown(markdown: string): { question: string; answers: string[] } | null {
    const trimmed = String(markdown ?? "").trim().replace(/\r\n/g, "\n");
    const lines = trimmed.split("\n");
    while (lines.length > 0 && /^\{:[^}\n]*\}$/.test(lines[lines.length - 1].trim())) {
        lines.pop();
    }
    if (lines.length < 3) return null;
    if (!/^\{\{\{(?:row|col)\b[^\n]*$/.test(lines[0].trim())) return null;
    if (!/^\}\}\}(?:\s*\{:[^}\n]*\})?$/.test(lines[lines.length - 1].trim())) return null;

    const innerLines = lines.slice(1, -1);
    const blocks: string[] = [];
    let current: string[] = [];
    let fence: string | null = null;
    let sbDepth = 0;

    for (const line of innerLines) {
        const t = line.trim();
        if (!fence && sbDepth === 0 && /^\{:\s[^}]*\}$/.test(t)) {
            if (current.length > 0) {
                const joined = current.join("\n").trim();
                if (joined) blocks.push(joined);
                current = [];
            }
            continue;
        }
        const fenceMatch = t.match(/^(```+|~~~+|\$\$)/);
        if (fenceMatch) {
            const token = fenceMatch[1].slice(0, 2);
            if (!fence) fence = token;
            else if (fence === token) fence = null;
            current.push(line);
            continue;
        }
        if (!fence) {
            if (/^\{\{\{(?:row|col)\b/.test(t)) {
                sbDepth++;
                current.push(line);
                continue;
            }
            if (sbDepth > 0 && /^\}\}\}(?:\s*\{:[^}\n]*\})?$/.test(t)) {
                sbDepth--;
                current.push(line);
                continue;
            }
        }
        if (!fence && sbDepth === 0 && t === "") {
            const joined = current.join("\n").trim();
            if (joined) blocks.push(joined);
            current = [];
            continue;
        }
        current.push(line);
    }
    const tail = current.join("\n").trim();
    if (tail) blocks.push(tail);

    if (blocks.length < 2) return null;
    return { question: blocks[0], answers: blocks.slice(1) };
}

const PLACEHOLDER_ANSWER_RE = /^(?:见(?:答案|详细|题库)?解析|见(?:下文|背面|详情)|参考解析见题库|参考答案见(?:解析|下文)|点击揭晓|暂无(?:答案|解析|内容)|（?主观作答题[，,]?\s*见解析）?|\(?主观作答题[，,]?\s*见解析\)?|略|无)$/;

export function isPlaceholderCardAnswer(value: string): boolean {
    const trimmed = String(value ?? "").trim();
    if (!trimmed) return false;
    return PLACEHOLDER_ANSWER_RE.test(trimmed);
}

export function isMeaningfulCardAnswerAttr(value: string): boolean {
    const trimmed = String(value ?? "").trim();
    if (!trimmed || isPlaceholderCardAnswer(trimmed)) return false;
    return hasMeaningfulPrompt(trimmed) || hasImageContent(trimmed);
}

/**
 * 门禁与复习共用的有效答案属性提取器：
 * 忽略纯标点占位（如 ??? / ... / &nbsp;），保证无效属性绝不覆盖有效正文。
 */
export function extractValidCardAnswerAttr(attrs?: Record<string, string> | null): string {
    return extractCardAnswerAttr(attrs, isMeaningfulCardAnswerAttr);
}

export function validateFlashcardMarkdown(
    markdown: string,
    attrs?: Record<string, string>,
): "empty-card" | "missing-answer" | "invalid-markup" | null {
    const text = String(markdown ?? "").trim();
    const a = attrs ?? {};
    const explicitSubtype = String(a[ATTR_LV_ATTR_SUBTYPE] || "").trim();
    const customQ = extractCardQuestionAttr(a);
    const customAttrA = extractValidCardAnswerAttr(a);
    const examFallbackA = isMeaningfulCardAnswerAttr(String(a["custom-exam-answer"] || ""))
        ? String(a["custom-exam-answer"] || "").trim()
        : "";
    const customA = String(customAttrA || examFallbackA).trim();
    const hasRawAttrA = Boolean(extractCardAnswerAttr(a) || String(a["custom-exam-answer"] || "").trim());
    if (!text && !hasRawAttrA) return "empty-card";

    // 1. 免侵入零标记属性问答 3 子型（与 card-entry-gate 共用显式子型与同一答案字段优先级）
    if (explicitSubtype === "direct") {
        if ((hasMeaningfulPrompt(text) || hasImageContent(text))
            && (hasMeaningfulPrompt(customAttrA) || hasImageContent(customAttrA))
            && (!text.includes("==") || hasMarkedAnswer(text))) {
            return null;
        }
    } else if (explicitSubtype === "recite" || explicitSubtype === "dual") {
        if (customQ && (hasMeaningfulPrompt(customQ) || hasImageContent(customQ))) {
            if (hasMeaningfulPrompt(text) || hasImageContent(text) || hasMeaningfulPrompt(customA) || hasImageContent(customA)) {
                return null;
            }
        }
    } else {
        if (customQ && (hasMeaningfulPrompt(customQ) || hasImageContent(customQ))) {
            if (hasMeaningfulPrompt(text) || hasImageContent(text) || hasMeaningfulPrompt(customA) || hasImageContent(customA)) {
                return null;
            }
        }
        if (!customQ
            && (hasMeaningfulPrompt(text) || hasImageContent(text))
            && (hasMeaningfulPrompt(customAttrA) || hasImageContent(customAttrA))
            && (!text.includes("==") || hasMarkedAnswer(text))) {
            return null;
        }
    }

    // 2. 选择题 / 判断题 / 填空题（块属性 custom-exam-type 须同时具备可解析答案属性，无答案属性时回落常规 Markdown 校验）
    const examA = String(
        a["custom-exam-answer"] || a["exam-answer"] || a["custom-card-answer"] || a["custom-riff-answer"] || a["custom-lv-answer"] || ""
    ).trim();
    if (a["custom-exam-type"]
        && (hasMeaningfulPrompt(text) || hasImageContent(text))
        && (hasMeaningfulPrompt(examA) || hasImageContent(examA))) {
        return null;
    }

    // 3. 阶梯列表卡（custom-lv-card-type="sequence"，含列表或要点内容）
    if (a["custom-lv-card-type"] === "sequence" && (hasMeaningfulPrompt(text) || hasImageContent(text))) {
        return null;
    }

    // 4. 思源块备注问答（memo / custom-memo）
    const memo = String(a.memo ?? a["custom-memo"] ?? "").trim();
    if (memo && (hasMeaningfulPrompt(text) || hasImageContent(text))) {
        return null;
    }

    if (!text) return "empty-card";
    const hasDelimiter = text.includes("==");
    if (hasDelimiter) {
        return hasMarkedAnswer(text) ? null : "invalid-markup";
    }
    const sb = parseSuperBlockMarkdown(text);
    if (sb && sb.answers.some(ans => hasMeaningfulPrompt(ans) || hasImageContent(ans))) {
        return null;
    }
    if (hasDelimitedQa(text)) {
        return null;
    }
    return "missing-answer";
}

/**
 * 判断挖空答案之外是否仍有可呈现的问题内容。
 * 纯 `==答案==` 或只有空白/排版标记、纯标点符号占位的块不能作为普通闪卡入组；
 * 保护合法公式、代码与短术语；图片卡要求有效资源地址；超级块以首子块作为问题态内容。
 */
export function hasQuestionContent(markdown: string): boolean {
    const text = String(markdown ?? "");
    const sb = parseSuperBlockMarkdown(text);
    if (sb && !text.includes("==")) {
        return hasImageContent(sb.question) || hasMeaningfulPrompt(sb.question);
    }
    const withoutAnswers = text.replace(/==[\s\S]*?==/g, " ");
    const hasMedia = hasQuestionMediaContent(text);
    return hasMedia || hasMeaningfulPrompt(withoutAnswers);
}

/** 可见于问题态的图片；答案挖空内部的图片不算题面内容。 */
export function hasQuestionMediaContent(markdown: string): boolean {
    return hasImageContent(String(markdown ?? "").replace(/==[\s\S]*?==/g, " "));
}

export function hasImageContent(markdown: string): boolean {
    const text = String(markdown ?? "");
    // Markdown 图像：!\[...\](url)，url 必须包含非空白有效地址
    const mdMatches = [...text.matchAll(/!\[[^\]]*\]\(\s*([^)\s]+)\s*\)/g)];
    for (const m of mdMatches) {
        const src = m[1]?.trim();
        if (src && src !== "#" && !/^javascript:/i.test(src)) return true;
    }

    // HTML 图像：<img ... src="..." ...>，src 必须包含非空白有效地址
    const htmlMatches = [...text.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"'\s]+)["'][^>]*>/gi)];
    for (const m of htmlMatches) {
        const src = m[1]?.trim();
        if (src && src !== "#" && !/^javascript:/i.test(src)) return true;
    }

    // SVG 矢量画布与 Excalidraw 画布（Issue #14）
    if (/<svg\b[^>]*>/i.test(text) || /<\/svg>/i.test(text) || /class=["'][^"']*excalidraw[^"']*["']/i.test(text)) {
        return true;
    }

    // 嵌入式矢量/挂件元素（embed / object / iframe）
    const embedMatches = [...text.matchAll(/<(?:embed|object|iframe)\b[^>]*\b(?:src|data)\s*=\s*["']([^"'\s]+)["'][^>]*>/gi)];
    for (const m of embedMatches) {
        const src = m[1]?.trim();
        if (src && src !== "#" && !/^javascript:/i.test(src)) return true;
    }

    // 思源挂件块中的 Excalidraw 画布
    if (/data-type=["']NodeWidget["']|data-subtype=["']widget["']/i.test(text) && /excalidraw/i.test(text)) {
        return true;
    }

    return false;
}

export {
    checkMinimumInformationPrinciple,
    inspectCardLearnability,
    proposeCardSplits,
    type OverloadInspection,
    type LearnabilityInspection,
    type LearnabilityIssue,
    type LearnabilityIssueKind,
    type CardSplitDraft,
} from "./incremental-learning";

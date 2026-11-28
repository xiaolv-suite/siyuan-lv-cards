/**
 * 沉睡知识挖掘仪（Dormant Knowledge Discovery Engine）
 *
 * 借鉴思源社区优秀知识沉淀与图谱挖掘设计：
 * 遍历或查询笔记本中带有 `==` 关键高亮标记但尚未加入任何闪卡组（无 custom-riff-decks 属性）的块，
 * 提取核心重点提炼为沉睡知识候选集，引导用户一键收纳进闪卡库，打破“只画线不复习”的知识沉睡孤岛。
 */

import { isBlockFlashcardExcluded, isBlockV2FlashcardSource } from "./block-attributes";

export interface DormantKnowledgeCandidate {
    blockID: string;
    markdown: string;
    highlightTexts: string[];
    excerpt: string;
}

const HIGHLIGHT_REGEX = /==([\s\S]*?)==/g;
const FENCED_CODE_REGEX = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const INLINE_CODE_REGEX = /`[^`\n]*`/g;

function stripCodeForHighlightScan(md: string): string {
    return String(md ?? "")
        .replace(FENCED_CODE_REGEX, " ")
        .replace(INLINE_CODE_REGEX, " ");
}

/**
 * 清理纯文本摘要
 */
function cleanExcerpt(md: string): string {
    return String(md ?? "")
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * 判定块是否已加入闪卡系统（已有任何 riff 或自定义闪卡属性）
 */
export function isBlockEnrolledAsCard(ial?: any, markdown?: string): boolean {
    const ialStr = typeof ial === "string" ? ial : (ial ? JSON.stringify(ial) : "");
    const mdStr = String(markdown ?? "");
    if (isBlockFlashcardExcluded(ialStr) || isBlockFlashcardExcluded(mdStr)) {
        return false;
    }
    if (isBlockV2FlashcardSource(ialStr) || isBlockV2FlashcardSource(mdStr)) {
        return true;
    }
    if (
        ialStr.includes("custom-riff-decks") ||
        ialStr.includes("custom-flashcard") ||
        ialStr.includes("custom-riff-title") ||
        ialStr.includes("custom-lv-question") ||
        ialStr.includes("custom-lv-answer") ||
        ialStr.includes("custom-riff-answer") ||
        ialStr.includes("custom-lv-card-type")
    ) {
        return true;
    }
    if (
        mdStr.includes("custom-riff-decks") ||
        mdStr.includes("custom-riff-title") ||
        mdStr.includes("custom-lv-question") ||
        mdStr.includes("custom-lv-answer") ||
        mdStr.includes("custom-riff-answer")
    ) {
        return true;
    }
    return false;
}

/**
 * 从候选块列表中识别所有包含高亮但尚未制卡的沉睡知识块（自动过滤代码块与行内代码比较符 ==）
 */
export function findDormantKnowledgeBlocks(
    blocks: Array<{ id: string; type?: string; markdown?: string; ial?: string }>,
    limit = 10,
    v2SourceBlockIDs?: ReadonlySet<string>,
): DormantKnowledgeCandidate[] {
    const candidates: DormantKnowledgeCandidate[] = [];

    for (const b of blocks) {
        if (!b.id) continue;
        if (b.type === "c") continue;
        const md = String(b.markdown ?? "").trim();
        if (!md) continue;
        // 整块围栏代码块直接跳过
        if (/^(?:```|~~~)/.test(md)) continue;

        // 尊重 SiYuan v3.9 data-flashcard-source="false" 显式排除标记，不误算入未制卡也不误制卡
        if (isBlockFlashcardExcluded(b.ial) || isBlockFlashcardExcluded(md)) {
            continue;
        }

        // 排除已制卡块（含 V2 内存卡源索引）
        if (v2SourceBlockIDs?.has(b.id) || isBlockEnrolledAsCard(b.ial, md)) {
            continue;
        }

        // 剥离行内代码与围栏代码块后再提取高亮，杜绝 `a == b` 等代码符号误判
        const scannable = stripCodeForHighlightScan(md);
        const highlights: string[] = [];
        let match: RegExpExecArray | null;
        const regex = new RegExp(HIGHLIGHT_REGEX);
        while ((match = regex.exec(scannable)) !== null) {
            const hit = (match[1] ?? "").trim();
            if (hit && !highlights.includes(hit)) {
                highlights.push(hit);
            }
        }

        if (highlights.length > 0) {
            candidates.push({
                blockID: b.id,
                markdown: md,
                highlightTexts: highlights,
                excerpt: cleanExcerpt(md).slice(0, 100),
            });
            if (candidates.length >= limit) {
                break;
            }
        }
    }

    return candidates;
}

/**
 * 将沉睡知识候选块格式化为 Markdown 导入清单（可直接送入制卡或收件箱）
 */
export function formatDormantCandidatesToCards(
    candidates: DormantKnowledgeCandidate[],
): Array<{ blockID: string; markdown: string }> {
    return candidates.map(c => ({
        blockID: c.blockID,
        markdown: c.markdown,
    }));
}

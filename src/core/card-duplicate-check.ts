/**
 * 候选卡片重复/近似重复检查（纯逻辑，复用维护队列的归一化与近似判定口径）。
 *
 * - exact：归一化全文完全相同（去挖空标记/标点/空白，与 detectDebts.duplicate 同口径）；
 * - near：题面近似（包含关系或字符 3-gram Jaccard ≥ 0.72，与 findApproximateDuplicateCandidates 同阈值）。
 */

import { parseDelimitedQa } from "./delimited-qa";
import {
    findApproximateDuplicateCandidates,
    normalizeCardText,
} from "./maintenance-queue";

export interface DuplicateExistingCard {
    cardID?: string;
    blockID: string;
    markdown: string;
}

export interface DuplicateMatch {
    cardID?: string;
    blockID: string;
    similarity: number;
    method: "exact" | "containment" | "ngram";
}

export interface DuplicateCheckResult {
    exact: DuplicateMatch[];
    near: DuplicateMatch[];
    scanned: number;
}

const CANDIDATE_BLOCK_ID = "__mcp_candidate__";

/**
 * 近似查重只看题面：`==答案==` 由 normalizeCardQuestion 剥离；
 * `题干 :: 答案` / `问：… 答：…` 这类分隔符问答先把答案包进 ==…== 再比较，
 * 否则题干相同但答案不同的两张卡会被整段答案文本拉低相似度而漏报。
 */
function maskAnswerForQuestionSimilarity(markdown: string): string {
    const raw = String(markdown ?? "").trim();
    if (!raw || /(?<!=)==(?!=)/.test(raw)) return raw;
    const parsed = parseDelimitedQa(raw);
    if (parsed && parsed.question && parsed.answer) {
        return `${parsed.question} ==${parsed.answer}==`;
    }
    return raw;
}

export function findCandidateDuplicates(
    candidateMarkdown: string,
    existing: readonly DuplicateExistingCard[],
    limit = 8,
): DuplicateCheckResult {
    const candidateMd = String(candidateMarkdown ?? "");
    const usable = (Array.isArray(existing) ? existing : [])
        .filter((card) => card && typeof card.markdown === "string" && card.markdown.trim().length > 0)
        .slice(0, 1000);
    const candidateFull = normalizeCardText(candidateMd);
    const exact: DuplicateMatch[] = [];
    const exactIndexes = new Set<number>();
    if (candidateFull.length >= 4) {
        usable.forEach((card, index) => {
            if (normalizeCardText(card.markdown) === candidateFull) {
                exactIndexes.add(index);
                exact.push({
                    ...(card.cardID ? { cardID: card.cardID } : {}),
                    blockID: card.blockID,
                    similarity: 1,
                    method: "exact",
                });
            }
        });
    }

    const near: DuplicateMatch[] = [];
    if (candidateMd.trim()) {
        const entries = usable.map((card, index) => ({ blockID: `__existing_${index}__`, md: maskAnswerForQuestionSimilarity(card.markdown) }));
        entries.push({ blockID: CANDIDATE_BLOCK_ID, md: maskAnswerForQuestionSimilarity(candidateMd) });
        const pairs = findApproximateDuplicateCandidates(entries);
        for (const pair of pairs) {
            const [left, right] = pair.blockIDs;
            const existingKey = left === CANDIDATE_BLOCK_ID ? right : (right === CANDIDATE_BLOCK_ID ? left : "");
            if (!existingKey) continue;
            const match = /^__existing_(\d+)__$/.exec(existingKey);
            if (!match) continue;
            const index = Number(match[1]);
            const card = usable[index];
            if (!card || exactIndexes.has(index)) continue;
            near.push({
                ...(card.cardID ? { cardID: card.cardID } : {}),
                blockID: card.blockID,
                similarity: pair.similarity,
                method: pair.method,
            });
        }
    }

    near.sort((a, b) => b.similarity - a.similarity);
    return {
        exact: exact.slice(0, limit),
        near: near.slice(0, limit),
        scanned: usable.length,
    };
}

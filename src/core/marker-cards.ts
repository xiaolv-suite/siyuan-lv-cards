/**
 * 标记符制卡扫描解析器（Marker Card Extraction）
 * 支持单行 `::`/`:::`、多行 `?`/`??` 问答、`？`/`?` 结尾的整块卡与 `==挖空==` 整块卡。
 *
 * 3.9 排雷（WO-04）：
 * - 旧实现把「`？` 结尾块」交给 `validateFlashcardMarkdown()` 把关，而这类块天然是
 *   `missing-answer`（没有 `==` 答案），于是**永远提取不到**——扫描 UI 上「？结尾」是死逻辑。
 *   现在改为：结尾问号/挖空 → 只要题面有实质内容就产出整块卡，答案交给内核自由回忆语义。
 * - 旧实现只认全角 `？`，半角 `?` 结尾（Obsidian/RemNote 迁移常见）被漏掉。
 * - 旧实现只处理「无换行」的单行 `::`，列表项/引述块里的 `术语 :: 定义` 全部漏扫；
 *   现在先剥掉列表/引述前缀再试单行语法。
 */
import { hasQuestionContent, validateFlashcardMarkdown } from "./flashcard-quality";
import { parseSrLine, parseSrMultiline, stripSrMarkers } from "./obsidian-sr";

export interface MarkerCardItem {
    blockID: string;
    /** qa：正反面分离的问答卡（写入新块）；whole：整块即卡面（原块直接入组） */
    kind: "qa" | "whole";
    front: string;
    back: string;
    /** `#flashcards/子/卡组` 提示（仅提示，实际卡组仍由弹窗决定） */
    deckHint?: string;
    /** whole 卡的触发原因，便于 UI 说明与单测断言 */
    reason?: "question-mark" | "cloze";
    /**
     * 双向语法：单行 `:::` 或多行 `??`（Obsidian SR 约定）。
     * 制卡时按「正反两块、两源」落库（见 core/dual-cards.ts），而不是只做正向一张。
     */
    reversed?: boolean;
    /** 双向语法的具体写法（单行 `:::` / 多行 `??`），仅用于展示与计划归因 */
    dualFormat?: "triple-colon" | "double-question";
}

/** 列表项/引述/任务列表前缀（SiYuan 'i'/'b' 块 markdown 可能带或不带） */
const LEADING_STRUCTURE = /^(?:[-*+]|\d+[.)]|\[[ xX]\]|>)+[ \t]*/;

/** 剥掉行尾的强调/行内代码标记，让 `**问题？**`、`` `问题？` `` 也能识别 */
function stripTrailingMarks(text: string): string {
    return text.replace(/[*_`~]+$/g, "").trimEnd();
}

/**
 * 判断一段块内容是否以问号结尾（全角 `？` 或半角 `?`）。
 * 多行块只认最后一行；最后一行只有 `?`/`??` 时是 Obsidian 多行分隔符，不算问号结尾。
 */
export function isQuestionMarkEnding(markdown: string): boolean {
    const text = String(markdown ?? "").trim();
    if (!text) return false;
    const lines = text.split(/\r?\n/);
    const last = stripTrailingMarks(lines[lines.length - 1] ?? "");
    if (!last) return false;
    if (/^\?{1,2}$/.test(last)) return false;
    return /[？?]$/.test(last);
}

/**
 * 扫描 Markdown 内容提取标记符制卡项（支持单行 ::、多行 ?/?? 问答、？/? 结尾整块与 ==挖空== 整块）
 */
export function extractMarkerCardItems(rows: Array<{ id?: string; markdown?: string }>): {
    items: MarkerCardItem[];
    wholeIds: string[];
} {
    const items: MarkerCardItem[] = [];
    const wholeIds: string[] = [];
    const seen = new Set<string>();

    const push = (item: MarkerCardItem) => {
        if (!item.blockID || seen.has(item.blockID)) return;
        seen.add(item.blockID);
        items.push(item);
        if (item.kind === "whole") wholeIds.push(item.blockID);
    };

    for (const r of rows) {
        const md = String(r.markdown ?? "").trim();
        if (!md || !r.id) {
            continue;
        }
        const blockID = String(r.id);

        // 单行 `::`/`:::`：先剥列表/引述前缀，再按行找（'i'/'b' 块常带前缀且可能多行）。
        // 判定顺序固定 `:::` > `::`（禁止前缀抢先）：一行里出现 `:::` 时只按三段解析，绝不再落回 `::`，
        // 否则 "A ::: B" 会被当成 "A :: : B" 的单向卡（6807 真机踩过）。
        const candidateLines = (md.includes("\n") ? md.split(/\r?\n/) : [md])
            .map((rawLine) => rawLine.trim().replace(LEADING_STRUCTURE, ""))
            .filter(Boolean);
        const tripleLine = candidateLines.find((line) => line.includes(":::"));
        const doubleLine = candidateLines.find((line) => line.includes("::") && !line.includes(":::"));
        const syntaxLine = tripleLine ?? doubleLine ?? "";
        let delimiterCard: MarkerCardItem | null = null;
        if (syntaxLine) {
            const sr = parseSrLine(syntaxLine);
            if (sr) {
                const front = stripSrMarkers(sr.front.replace(/#flashcards\S*/g, ""));
                const back = stripSrMarkers(sr.back.replace(/#flashcards\S*/g, ""));
                if (front && back) {
                    delimiterCard = {
                        blockID,
                        kind: "qa",
                        front,
                        back,
                        deckHint: sr.deckHint || undefined,
                        ...(sr.kind === "qa-reversed" ? { reversed: true, dualFormat: "triple-colon" as const } : {}),
                    };
                }
            }
        }
        if (delimiterCard) {
            push(delimiterCard);
            continue;
        }

        // 多行 `?` / `??` 问答块
        if (md.includes("\n")) {
            const multi = parseSrMultiline(md.split(/\r?\n/));
            if (multi) {
                const front = stripSrMarkers(multi.front.replace(/#flashcards\S*/g, ""));
                const back = stripSrMarkers(multi.back.replace(/#flashcards\S*/g, ""));
                if (front && back) {
                    push({
                        blockID,
                        kind: "qa",
                        front,
                        back,
                        deckHint: multi.deckHint || undefined,
                        ...(multi.kind === "qa-reversed" ? { reversed: true, dualFormat: "double-question" as const } : {}),
                    });
                    continue;
                }
            }
        }

        // `？`/`?` 结尾整块卡：只要题面有实质内容即产出（不再被 missing-answer 挡死）
        if (isQuestionMarkEnding(md) && hasQuestionContent(md)) {
            push({
                blockID,
                kind: "whole",
                front: stripSrMarkers(md.replace(/[*`#]/g, "")),
                back: "",
                reason: "question-mark",
            });
            continue;
        }

        // 含有效挖空的整块卡（内核按 cloze 渲染，答案不泄露）
        if (/(?<!=)==(?!=)/.test(md) && !validateFlashcardMarkdown(md)) {
            push({
                blockID,
                kind: "whole",
                front: md.replace(/[*`#]/g, ""),
                back: "",
                reason: "cloze",
            });
        }
    }

    return { items, wholeIds };
}

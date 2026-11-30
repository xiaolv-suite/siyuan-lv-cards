import { extractDecksFromIal } from "./deck-management";

export interface ParsedRiffBlocksResult {
    entries: any[];
    deckIDs: string[];
    hasCardRecord: boolean;
}

/**
 * 兼容解析思源内核 `/api/riff/getRiffCardsByBlockIDs` 的多种响应形态：
 * - 数组：`{ blocks: [{ id, ial, deckID, riffCard, ... }] }`
 * - 映射：`{ blocks: { [blockID]: [{ ... }] | { ... } } }`
 * 仅当存在明确卡组关联或 riffCard 记录时才认定 `hasCardRecord = true`，避免误判为已入组而跳过入组。
 */
export function parseRiffBlocksResponse(rawBlocks: unknown, targetBlockId: string): ParsedRiffBlocksResult {
    const entries: any[] = [];
    const deckSet = new Set<string>();
    let hasCardRecord = false;

    const collectEntry = (entry: any, keyHint?: string) => {
        if (!entry || typeof entry !== "object") return;
        const entryId = String(entry.id ?? entry.blockID ?? keyHint ?? "").trim();
        if (targetBlockId && entryId && entryId !== targetBlockId) return;
        entries.push(entry);

        if (typeof entry.ial === "string" && entry.ial.trim()) {
            for (const d of extractDecksFromIal(entry.ial)) {
                if (d) deckSet.add(d);
            }
        }
        if (typeof entry.deckID === "string" && entry.deckID.trim()) {
            deckSet.add(entry.deckID.trim());
        }
        if (Array.isArray(entry.deckIDs)) {
            for (const d of entry.deckIDs) {
                if (typeof d === "string" && d.trim()) deckSet.add(d.trim());
            }
        }
        const rc = entry.riffCard;
        if (rc && typeof rc === "object") {
            hasCardRecord = true;
            if (typeof rc.deckID === "string" && rc.deckID.trim()) {
                deckSet.add(rc.deckID.trim());
            }
            if (Array.isArray(rc.deckIDs)) {
                for (const d of rc.deckIDs) {
                    if (typeof d === "string" && d.trim()) deckSet.add(d.trim());
                }
            }
        }
        if (typeof entry.cardID === "string" && entry.cardID.trim()) {
            hasCardRecord = true;
        }
    };

    if (Array.isArray(rawBlocks)) {
        for (const item of rawBlocks) {
            collectEntry(item);
        }
    } else if (rawBlocks && typeof rawBlocks === "object") {
        const record = rawBlocks as Record<string, unknown>;
        const direct = targetBlockId ? record[targetBlockId] : undefined;
        if (direct !== undefined) {
            if (Array.isArray(direct)) {
                for (const item of direct) collectEntry(item, targetBlockId);
            } else {
                collectEntry(direct, targetBlockId);
            }
        } else {
            for (const [key, val] of Object.entries(record)) {
                if (Array.isArray(val)) {
                    for (const item of val) collectEntry(item, key);
                } else {
                    collectEntry(val, key);
                }
            }
        }
    }

    if (deckSet.size > 0) {
        hasCardRecord = true;
    }

    return {
        entries,
        deckIDs: Array.from(deckSet),
        hasCardRecord,
    };
}

/**
 * 清理单个块的 Kramdown，剥离尾部整行 `{: ...}` IAL 与内联 `id="..."` 属性，
 * 确保拼装为超级块 `{{{col ... }}}` 时不会引发重复 ID 或语法破坏。
 */
export function cleanSubBlockMarkdown(rawMarkdown: string): string {
    let text = String(rawMarkdown ?? "").replace(/\r\n/g, "\n").trim();
    if (!text) return "";

    // 剥离尾部独立 IAL 行
    const lines = text.split("\n");
    while (lines.length > 0 && /^\{:\s*[^}]*\}$/.test(lines[lines.length - 1].trim())) {
        lines.pop();
    }
    text = lines.join("\n").trim();

    // 剥离内联 IAL 中的 id="..."（保留其余非 id 的样式/属性语义或去除空 {: }）
    text = text.replace(/\{:([^}]*)\}/g, (_m, inner: string) => {
        const kept = String(inner || "")
            .replace(/\bid=(?:"[^"]*"|'[^']*'|[^\s}]+)/gi, "")
            .replace(/\s{2,}/g, " ")
            .trim();
        return kept ? `{: ${kept}}` : "";
    }).trim();

    return text;
}

/**
 * 将多个块 Markdown 包装为思源原生超级块语法（`{{{col ... }}}`）：
 * 第 1 个块为正面题干，第 2 个及后续块为背面答案。
 */
export function buildSuperblockMarkdown(blocks: string[], layout: "col" | "row" = "col"): string {
    const cleaned = blocks
        .map(cleanSubBlockMarkdown)
        .filter(Boolean);
    if (cleaned.length < 2) {
        throw new Error("构建超级块闪卡至少需要 2 个有效内容块（正面题干 + 背面答案）");
    }
    return `{{{${layout}\n${cleaned.join("\n\n")}\n}}}`;
}

export interface NextSiblingDomCandidate {
    id: string;
    text: string;
    isExcluded: boolean;
    isSuperBlock: boolean;
}

/**
 * 从 DOM 中查找当前块紧邻的下一个同级内容块（跳过文档根与非块辅助节点）。
 */
export function resolveNextSiblingCandidateFromDom(blockEl: Element | null | undefined): NextSiblingDomCandidate | null {
    if (!blockEl) return null;
    let cur: Element | null = blockEl.nextElementSibling;
    while (cur) {
        const id = cur.getAttribute("data-node-id") || "";
        const dataType = cur.getAttribute("data-type") || "";
        if (
            id
            && dataType !== "NodeDocument"
            && !cur.classList.contains("protyle-attr")
            && !cur.classList.contains("protyle-title")
        ) {
            const text = (cur.textContent ?? "").replace(/\s+/g, " ").trim();
            const isExcluded = String(cur.getAttribute("data-flashcard-source") || "").trim().toLowerCase() === "false";
            const isSuperBlock = dataType === "NodeSuperBlock" || cur.classList.contains("sb");
            return {
                id,
                text,
                isExcluded,
                isSuperBlock,
            };
        }
        cur = cur.nextElementSibling;
    }
    return null;
}

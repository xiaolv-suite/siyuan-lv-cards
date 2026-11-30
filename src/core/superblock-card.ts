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

function isDocRootBlockEl(el: Element | null | undefined): boolean {
    if (!el) return true;
    return el.classList.contains("protyle-wysiwyg")
        || el.classList.contains("protyle-title")
        || el.getAttribute("data-type") === "NodeDocument";
}

function findClosestContentBlockEl(node: Node | null | undefined): Element | null {
    const el = node && (node as Element).nodeType === 1
        ? (node as Element)
        : node?.parentElement;
    if (!el || typeof el.closest !== "function") return null;
    const candidate = el.closest(".protyle-wysiwyg [data-node-id]");
    if (!candidate || isDocRootBlockEl(candidate)) return null;
    return candidate;
}

function resolveScopedProtyleWysiwyg(doc: Document, hintBlockId?: string): Element | null {
    if (hintBlockId) {
        const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(hintBlockId)
            : hintBlockId.replace(/"/g, '\\"');
        const hintedEl = doc.querySelector(`.layout__wnd--active .protyle:not(.fn__none) .protyle-wysiwyg [data-node-id="${escaped}"]`)
            || doc.querySelector(`.protyle:not(.fn__none) .protyle-wysiwyg [data-node-id="${escaped}"]`)
            || doc.querySelector(`.protyle-wysiwyg [data-node-id="${escaped}"]`);
        const w = hintedEl?.closest?.(".protyle-wysiwyg");
        if (w) return w;
    }
    return doc.querySelector(".layout__wnd--active .protyle:not(.fn__none) .protyle-wysiwyg")
        || doc.querySelector(".protyle:not(.fn__none) .protyle-wysiwyg")
        || doc.querySelector(".protyle-wysiwyg");
}

function isRangeIntersectingBlock(
    range: Range,
    el: Element,
    startBlock: Element | null,
    endBlock: Element | null,
): boolean {
    if (el === startBlock || el === endBlock) {
        if (el === endBlock && range.endContainer === el && range.endOffset === 0) {
            return false;
        }
        return true;
    }
    if (typeof range.intersectsNode === "function") {
        try {
            return range.intersectsNode(el);
        } catch {
            // fallback below
        }
    }
    if (startBlock && endBlock) {
        const docPosStart = startBlock.compareDocumentPosition(el);
        const docPosEnd = el.compareDocumentPosition(endBlock);
        const afterStart = Boolean(docPosStart & 4);
        const beforeEnd = Boolean(docPosEnd & 4);
        return afterStart && beforeEnd;
    }
    return false;
}

export interface CollectSuperblockCandidateOptions {
    blockID?: string;
    batchIDs?: string[];
    doc?: Document | null;
    selection?: Selection | null;
    resolveBlockElement?: (id: string) => Element | null;
}

/**
 * 统一收集可用于超级块制卡的候选块 ID：
 * ① 显式传入的 batchIDs；
 * ② 编辑器多块框选（.protyle-wysiwyg--select[data-node-id]）；
 * ③ 活跃文本选区（window.getSelection()）跨多个兄弟 [data-node-id] 块的鼠标拖选；
 * 按文档序去重，并过滤已被父块覆盖的后代节点（支持 2..N 块任意数量合并）。
 */
export function collectSuperblockCandidateBlockIDs(options: CollectSuperblockCandidateOptions): string[] {
    const doc = options.doc ?? (typeof document !== "undefined" ? document : null);
    const selection = options.selection ?? (typeof window !== "undefined" ? window.getSelection?.() : doc?.getSelection?.()) ?? null;
    const primaryHint = String(options.blockID ?? "").trim();

    const explicitBatch: string[] = [];
    if (Array.isArray(options.batchIDs)) {
        for (const raw of options.batchIDs) {
            const id = String(raw || "").trim();
            if (id && !explicitBatch.includes(id)) {
                explicitBatch.push(id);
            }
        }
    }

    const candidateIDs: string[] = [];
    const addId = (id: string) => {
        const clean = String(id || "").trim();
        if (clean && !candidateIDs.includes(clean)) {
            candidateIDs.push(clean);
        }
    };

    for (const id of explicitBatch) addId(id);
    if (candidateIDs.length === 0 && primaryHint) addId(primaryHint);

    if (doc) {
        const firstId = primaryHint || candidateIDs[0] || "";
        const scopedWysiwyg = resolveScopedProtyleWysiwyg(doc, firstId);

        if (explicitBatch.length < 2) {
            const selectRoot: ParentNode = scopedWysiwyg || doc;
            const selectedEls = Array.from(selectRoot.querySelectorAll(".protyle-wysiwyg--select[data-node-id]"));
            const selectedIDs = selectedEls
                .filter(el => !isDocRootBlockEl(el))
                .map(el => el.getAttribute("data-node-id") || "")
                .filter(Boolean);
            const matchesHint = !firstId || selectedIDs.includes(firstId);
            if (selectedIDs.length >= 2 && matchesHint) {
                for (const id of selectedIDs) addId(id);
            }
        }

        if (explicitBatch.length < 2 && selection && selection.rangeCount > 0) {
            for (let rIdx = 0; rIdx < selection.rangeCount; rIdx++) {
                const range = selection.getRangeAt(rIdx);
                if (!range || range.collapsed) continue;
                const commonEl = range.commonAncestorContainer.nodeType === 1
                    ? (range.commonAncestorContainer as Element)
                    : range.commonAncestorContainer.parentElement;
                const rangeWysiwyg = commonEl?.closest?.(".protyle-wysiwyg") || null;
                if (!rangeWysiwyg || (scopedWysiwyg && rangeWysiwyg !== scopedWysiwyg)) continue;

                const startBlock = findClosestContentBlockEl(range.startContainer);
                const endBlock = findClosestContentBlockEl(range.endContainer);
                if (startBlock && endBlock && startBlock === endBlock) continue;

                const allBlocks = Array.from(rangeWysiwyg.querySelectorAll("[data-node-id]"));
                const draggedIDs: string[] = [];
                for (const el of allBlocks) {
                    if (isDocRootBlockEl(el)) continue;
                    // 若 el 同时严格包含 startBlock 与 endBlock（如在列表内拖拽多个列表项），跳过外层容器
                    if (
                        startBlock
                        && endBlock
                        && el !== startBlock
                        && el !== endBlock
                        && el.contains(startBlock)
                        && el.contains(endBlock)
                    ) {
                        continue;
                    }
                    if (isRangeIntersectingBlock(range, el, startBlock, endBlock)) {
                        const id = el.getAttribute("data-node-id") || "";
                        if (id) draggedIDs.push(id);
                    }
                }
                const matchesHint = !firstId
                    || draggedIDs.includes(firstId)
                    || Boolean(startBlock && endBlock && (
                        startBlock.getAttribute("data-node-id") === firstId
                        || endBlock.getAttribute("data-node-id") === firstId
                    ));
                if (draggedIDs.length >= 2 && matchesHint) {
                    for (const id of draggedIDs) addId(id);
                }
            }
        }
    }

    const resolveEl = (id: string): Element | null => {
        if (!doc) return null;
        if (options.resolveBlockElement) {
            const found = options.resolveBlockElement(id);
            if (found) return found;
        }
        const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(id)
            : id.replace(/"/g, '\\"');
        return doc.querySelector(`.layout__wnd--active .protyle:not(.fn__none) .protyle-wysiwyg [data-node-id="${escaped}"]`)
            || doc.querySelector(`.protyle:not(.fn__none) .protyle-wysiwyg [data-node-id="${escaped}"]`)
            || doc.querySelector(`[data-node-id="${escaped}"]`);
    };

    const docOrderMap = new Map<Element, number>();
    if (doc) {
        const orderRoot = resolveScopedProtyleWysiwyg(doc, primaryHint || candidateIDs[0] || "") || doc;
        orderRoot.querySelectorAll("[data-node-id]").forEach((el, idx) => {
            docOrderMap.set(el, idx);
        });
    }

    const entries: Array<{ id: string; el: Element | null; order: number; docOrder: number }> = [];
    for (let i = 0; i < candidateIDs.length; i++) {
        const id = candidateIDs[i];
        const el = resolveEl(id);
        if (el && isDocRootBlockEl(el)) continue;
        const docOrder = el && docOrderMap.has(el) ? docOrderMap.get(el)! : Number.MAX_SAFE_INTEGER;
        entries.push({ id, el, order: i, docOrder });
    }

    entries.sort((a, b) => {
        if (a.docOrder !== Number.MAX_SAFE_INTEGER && b.docOrder !== Number.MAX_SAFE_INTEGER) {
            return a.docOrder - b.docOrder;
        }
        return a.order - b.order;
    });

    const filtered: string[] = [];
    for (let i = 0; i < entries.length; i++) {
        const cur = entries[i];
        let coveredByAncestor = false;
        if (cur.el) {
            for (let j = 0; j < entries.length; j++) {
                if (i === j) continue;
                const other = entries[j];
                if (other.el && other.el !== cur.el && other.el.contains(cur.el)) {
                    coveredByAncestor = true;
                    break;
                }
            }
        }
        if (!coveredByAncestor && !filtered.includes(cur.id)) {
            filtered.push(cur.id);
        }
    }

    return filtered;
}

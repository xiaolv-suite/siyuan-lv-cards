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
 * 确保拼装为超级块 `{{{col ... }}}` 时不会引发重复 ID 或语法破坏（跳过围栏代码块与多行公式块）。
 */
export function cleanSubBlockMarkdown(rawMarkdown: string): string {
    const text = String(rawMarkdown ?? "").replace(/\r\n/g, "\n").trim();
    if (!text) return "";

    const lines = text.split("\n");
    // 仅当末尾确实不在围栏内时剥离块尾独立 IAL 行，避免误删跨代码块结尾的字面量
    const isLineInsideFence = (targetIdx: number): boolean => {
        let fc: "`" | "~" | "$" | null = null;
        let fl = 0;
        for (let i = 0; i <= targetIdx; i++) {
            const l = lines[i];
            const t = l.trim();
            if (fc === "$") {
                if (i === targetIdx) return true;
                if (/^\$\$+\s*$/.test(t)) { fc = null; fl = 0; }
                continue;
            }
            if (fc === "`" || fc === "~") {
                if (i === targetIdx) return true;
                if (new RegExp(`^${fc}{${fl},}\\s*$`).test(t)) { fc = null; fl = 0; }
                continue;
            }
            const oc = l.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
            if (oc) {
                const ch = oc[1][0] as "`" | "~";
                if (ch === "~" || !(oc[2] ?? "").includes(oc[1])) {
                    fc = ch;
                    fl = oc[1].length;
                    continue;
                }
            }
            if (/^\$\$/.test(t) && !/^\$\$[\s\S]+\$\$$/.test(t)) {
                fc = "$";
                fl = 2;
            }
        }
        return false;
    };

    while (
        lines.length > 0
        && /^\{:\s*[^}]*\}$/.test(lines[lines.length - 1].trim())
        && !isLineInsideFence(lines.length - 1)
    ) {
        lines.pop();
    }

    // 逐行处理：保护围栏代码块（``` / ~~~）与块级公式（$$），仅对其余内容中的 IAL 剥离 id="..."
    const outLines: string[] = [];
    let fenceChar: "`" | "~" | "$" | null = null;
    let fenceLen = 0;
    for (const line of lines) {
        const trimmed = line.trim();
        if (fenceChar === "$") {
            outLines.push(line);
            if (/^\$\$+\s*$/.test(trimmed)) { fenceChar = null; fenceLen = 0; }
            continue;
        }
        if (fenceChar === "`" || fenceChar === "~") {
            outLines.push(line);
            if (new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`).test(trimmed)) {
                fenceChar = null;
                fenceLen = 0;
            }
            continue;
        }
        const openCode = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
        if (openCode) {
            const ch = openCode[1][0] as "`" | "~";
            if (ch === "~" || !(openCode[2] ?? "").includes(openCode[1])) {
                fenceChar = ch;
                fenceLen = openCode[1].length;
                outLines.push(line);
                continue;
            }
        }
        if (/^\$\$/.test(trimmed)) {
            outLines.push(line);
            if (!/^\$\$[\s\S]+\$\$$/.test(trimmed)) {
                fenceChar = "$";
                fenceLen = 2;
            }
            continue;
        }

        const cleanedLine = line.replace(/\{:([^}]*)\}/g, (_m, inner: string) => {
            const kept = String(inner || "")
                .replace(/\bid=(?:"[^"]*"|'[^']*'|[^\s}]+)/gi, "")
                .replace(/\s{2,}/g, " ")
                .trim();
            return kept ? `{: ${kept}}` : "";
        });
        outLines.push(cleanedLine);
    }

    return outLines.join("\n").trim();
}

export interface MultiBlockCompatibilityResult {
    ok: boolean;
    reason?: "insufficient-blocks" | "table-cell" | "cross-parent" | "partial-list";
    message?: string;
    /** 合并后执行 updateBlock 的目标块 ID（整组列表全选时为父 NodeList ID，否则为首块 ID） */
    updateTargetId?: string;
    /** 合并写入并入组后需清理的剩余旧块 ID 列表 */
    deleteIds?: string[];
}

/**
 * 校验框选多块在合并为垂直超级块时的容器层级兼容性：
 * 1. 禁止直接合并表格行/单元格（NodeTableRow / NodeTableCell）；
 * 2. 禁止跨越不同父容器层级合并（如一边在引述/列表内、一边在外部）；
 * 3. 若框选的都是同一 NodeList 的列表项：全选整组列表时直接替换父列表 ID，仅部分选中时拦截并提示，防止破坏 SiYuan AST 或打乱顺序。
 */
export function validateMultiBlockSelectionCompatibility(
    elements: Array<{ id: string; el: Element | null }>,
): MultiBlockCompatibilityResult {
    if (elements.length < 2) {
        return { ok: false, reason: "insufficient-blocks", message: "至少需要选择 2 个块才能合并" };
    }
    const defaultResult: MultiBlockCompatibilityResult = {
        ok: true,
        updateTargetId: elements[0].id,
        deleteIds: elements.slice(1).map(e => e.id),
    };

    const withDom = elements.filter((e): e is { id: string; el: Element } => Boolean(e.el));
    if (withDom.length === 0) {
        return defaultResult;
    }

    for (const { el } of withDom) {
        const dt = el.getAttribute("data-type") || "";
        const tag = el.tagName?.toLowerCase() || "";
        if (dt === "NodeTableRow" || dt === "NodeTableCell" || tag === "tr" || tag === "td" || tag === "th") {
            return {
                ok: false,
                reason: "table-cell",
                message: "暂不支持将表格行或单元格直接合并为闪卡，请先将内容转为普通段落或列表",
            };
        }
    }

    if (withDom.length === elements.length) {
        const parents = new Set<Element>();
        for (const { el } of withDom) {
            if (el.parentElement) {
                parents.add(el.parentElement);
            }
        }
        if (parents.size > 1) {
            return {
                ok: false,
                reason: "cross-parent",
                message: "所选块跨越了不同容器层级（如引述/列表/超级块边界），请在同一层级内连续选择多个块后再合并",
            };
        }

        const sharedParent = parents.size === 1 ? Array.from(parents)[0] : null;
        const parentType = sharedParent?.getAttribute("data-type") || "";
        const isListParent = Boolean(sharedParent && (parentType === "NodeList" || sharedParent.classList.contains("list")));
        if (isListParent && sharedParent) {
            const listItems = Array.from(sharedParent.children).filter(
                (child) => child.getAttribute("data-type") === "NodeListItem" || child.classList.contains("li"),
            );
            const selectedSet = new Set(withDom.map(e => e.el));
            const allSelected = listItems.length > 0 && listItems.every(li => selectedSet.has(li));
            const parentListId = sharedParent.getAttribute("data-node-id") || "";
            if (allSelected && parentListId) {
                return {
                    ok: true,
                    updateTargetId: parentListId,
                    deleteIds: [],
                };
            }
            return {
                ok: false,
                reason: "partial-list",
                message: "所选列表项仅为当前列表的一部分，请选中整组列表或将列表项移出列表后再合并",
            };
        }
    }

    return defaultResult;
}

/**
 * 为「合并为属性问答闪卡」从首块生成简洁、安全的默认提问摘要。
 */
export function deriveDefaultAttrQaQuestion(rawMarkdown: string, fallbackEl?: Element | null, maxLen = 80): string {
    let text = String(rawMarkdown ?? "").replace(/\r\n/g, "\n").trim();
    if (!text && fallbackEl) {
        text = (fallbackEl.textContent ?? "").trim();
    }
    if (!text) return "";

    // 取首段首行非空内容
    const firstLine = text.split("\n").map(l => l.trim()).find(Boolean) || "";
    let cleaned = firstLine
        .replace(/\{:[^}]*\}/g, "")
        .replace(/^#{1,6}\s+/, "")
        .replace(/^(?:>\s*)+/, "")
        .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, "")
        .replace(/^\d+[.)]\s+/, "")
        .replace(/\(\(([^)\s]+)\s+["']([^"']+)["']\)\)/g, "$2")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/==([\s\S]*?)==/g, "$1")
        .replace(/[*_`~]/g, "")
        .replace(/\s+/g, " ")
        .trim();

    if (!cleaned) {
        cleaned = text.replace(/\s+/g, " ").trim();
    }
    const chars = Array.from(cleaned);
    if (chars.length > maxLen) {
        return chars.slice(0, maxLen).join("").trim() + "…";
    }
    return cleaned;
}

/**
 * 将多个块 Markdown 包装为思源原生垂直超级块语法（`{{{row ... }}}`）：
 * 第 1 个块为正面题干，第 2 个及后续块为背面答案。
 */
export function buildSuperblockMarkdown(blocks: string[], layout: "col" | "row" = "row"): string {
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

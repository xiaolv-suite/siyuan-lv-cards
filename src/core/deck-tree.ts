/**
 * 卡组树 Phase 1：纯数据模型与查询契约（不改思源原生卡组/卡片/复习记录）。
 *
 * 设计边界
 * - 卡组树只是插件侧元数据：`deckParentMap` 以 deckID 为键、父 deckID 为值。
 *   它不写 `custom-riff-decks`，不改卡组名称，也不参与 FSRS/复习记录。
 * - 树节点只放「卡组」；卡片是右侧列表的数据，不能成为树叶。一个 block 可以属于
 *   多个卡组（`custom-riff-decks` 逗号分隔），所以所有父子计数都必须按 blockID 去重。
 * - 父节点计数 = 该节点子树内（自身 + 全部后代）唯一 blockID 数，不是子节点计数之和；
 *   根节点「全部卡片」= 全树唯一 blockID 数。`RiffDeck.size` 会重复统计多组卡，不能用于
 *   子树求和；拿不到卡片明细时应显示占位，而不是把 size 相加。
 *
 * 防护
 * - 归一化只清洗形状：非字符串/空值/自环/超长/原型污染键直接丢弃。
 * - 建树时再做一次关系校验：父卡组不存在（孤儿）、自环、环都会退回根层并产生 warning，
 *   保证任何损坏的 settings 都不会让树丢节点或死循环。
 * - 修改父边时用 `setDeckParent`，它在写入前沿父链检查，拒绝制造新环。
 */

export interface DeckTreeDeck {
    id: string;
    name: string;
    /** 内核返回的本组卡片数。多组归属会重复计数，仅作单组展示，不用于子树合计。 */
    size?: number;
}

/** deckID -> parentDeckID。空对象表示全部平铺。 */
export type DeckParentMap = Record<string, string>;

/**
 * 同级排序：父 key（根层用空串 ""）-> 有序子 deckID 列表。
 * 只影响插件内卡组树的展示顺序，不改思源原生卡组、卡片或复习记录。
 */
export type DeckOrderMap = Record<string, string[]>;

export const DECK_PARENT_MAP_MAX_ENTRIES = 2000;
export const DECK_ORDER_MAP_MAX_ENTRIES = 500;
export const DECK_ORDER_LIST_MAX_LENGTH = 500;
export const DECK_ID_MAX_LENGTH = 128;

const FORBIDDEN_MAP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeId(value: string): boolean {
    return value.length > 0
        && value.length <= DECK_ID_MAX_LENGTH
        && !FORBIDDEN_MAP_KEYS.has(value)
        && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * 只做形状归一化，不依赖当前卡组列表（settings 加载时卡组列表可能尚未就绪）。
 * 未知卡组/未知父卡组会保留，等 `buildDeckTree` 用活跃卡组校验；这样删卡组后
 * 再恢复同名同 ID 卡组时，原树关系仍可复用。
 */
export function normalizeDeckParentMap(raw: unknown): DeckParentMap {
    return readParentMapEntries(raw, true);
}

/** @internal 建树时需要看到自环才能生成 warning；settings 归一化则直接丢弃自环。 */
function readParentMapEntries(raw: unknown, dropSelf: boolean): DeckParentMap {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: DeckParentMap = {};
    let count = 0;
    for (const [rawChild, rawParent] of Object.entries(raw as Record<string, unknown>)) {
        if (count >= DECK_PARENT_MAP_MAX_ENTRIES) break;
        if (typeof rawParent !== "string") continue;
        const childID = rawChild.trim();
        const parentID = rawParent.trim();
        if (!isSafeId(childID) || !isSafeId(parentID)) continue;
        if (dropSelf && childID === parentID) continue;
        out[childID] = parentID;
        count++;
    }
    return out;
}

/**
 * 同级排序归一化：只清洗形状（父 key 合法、数组、ID 去重/限长/限数量）。
 * 根层 key 固定为空串；未知卡组/未知父 key 保留，由建树时按活跃卡组过滤。
 */
export function normalizeDeckOrderMap(raw: unknown): DeckOrderMap {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: DeckOrderMap = {};
    let count = 0;
    for (const [rawKey, rawList] of Object.entries(raw as Record<string, unknown>)) {
        if (count >= DECK_ORDER_MAP_MAX_ENTRIES) break;
        const parentKey = rawKey.trim();
        if (parentKey !== "" && !isSafeId(parentKey)) continue;
        if (!Array.isArray(rawList)) continue;
        const ids: string[] = [];
        for (const rawID of rawList) {
            if (ids.length >= DECK_ORDER_LIST_MAX_LENGTH) break;
            const id = typeof rawID === "string" ? rawID.trim() : String(rawID ?? "").trim();
            if (!isSafeId(id) || ids.includes(id)) continue;
            ids.push(id);
        }
        if (ids.length === 0) continue;
        out[parentKey] = ids;
        count++;
    }
    return out;
}

export type DeckTreeWarningKind = "invalid-deck" | "duplicate-deck" | "self-parent" | "orphan-parent" | "cycle";

export interface DeckTreeWarning {
    kind: DeckTreeWarningKind;
    deckID: string;
    parentID?: string;
    /** 仅 cycle：检测到的环（按父链顺序）。 */
    cycle?: string[];
    message: string;
}

export interface DeckTreeNode<D extends DeckTreeDeck = DeckTreeDeck> {
    deck: D;
    /** 归一化后的卡组 ID（已 trim）。 */
    id: string;
    parentID: string | null;
    depth: number;
    /** 从根到自身的 ID 路径。 */
    path: string[];
    children: DeckTreeNode<D>[];
}

export interface DeckTree<D extends DeckTreeDeck = DeckTreeDeck> {
    roots: DeckTreeNode<D>[];
    byID: Map<string, DeckTreeNode<D>>;
    /** 稳定先序：父节点在前，兄弟节点按输入顺序。 */
    order: DeckTreeNode<D>[];
    warnings: DeckTreeWarning[];
    /** 仅包含当前活跃卡组、且已去掉自环/孤儿/环后的有效父子边。 */
    effectiveParentMap: DeckParentMap;
}

/**
 * 同级排序比较器（可传 buildDeckTree）：只决定同一父级下兄弟的先后，
 * 不会把子卡组提到父级之前，因此搜索过滤、缩进与层级结构保持不变。
 */
export type DeckSiblingComparator<D extends DeckTreeDeck = DeckTreeDeck> =
    (left: DeckTreeNode<D>, right: DeckTreeNode<D>) => number;

/**
 * 用活跃卡组 + 父子映射 + 同级排序建树。
 * - 重复 deckID 只保留第一条并告警。
 * - 父卡组不存在、父卡组是自身、父子成环：该边退回根层并告警，不丢节点。
 * - 兄弟顺序优先按 `siblingCompare`（视图层排序模式），相等时按 `orderMap`（用户手动顺序），
 *   未列入 `orderMap` 的按 `decks` 输入顺序，保证不同设备/两次加载结果稳定。
 * - 不传 `siblingCompare` / `orderMap` 时行为与旧版一致。
 */
export function buildDeckTree<D extends DeckTreeDeck>(
    decks: readonly D[],
    parentMap?: Readonly<DeckParentMap> | null,
    orderMap?: Readonly<DeckOrderMap> | null,
    siblingCompare?: DeckSiblingComparator<D> | null,
): DeckTree<D> {
    const byID = new Map<string, DeckTreeNode<D>>();
    const inputIndex = new Map<string, number>();
    const warnings: DeckTreeWarning[] = [];
    const normalizedParentMap = readParentMapEntries(parentMap ?? {}, false);

    for (const deck of decks ?? []) {
        const id = typeof deck?.id === "string" ? deck.id.trim() : "";
        if (!id) {
            warnings.push({
                kind: "invalid-deck",
                deckID: "",
                message: "忽略缺少卡组 ID 的条目。",
            });
            continue;
        }
        if (byID.has(id)) {
            warnings.push({
                kind: "duplicate-deck",
                deckID: id,
                message: `重复的卡组 ID「${id}」，仅保留第一条。`,
            });
            continue;
        }
        inputIndex.set(id, inputIndex.size);
        byID.set(id, {
            deck,
            id,
            parentID: null,
            depth: 0,
            path: [id],
            children: [],
        });
    }

    const parentOf = new Map<string, string>();
    for (const node of byID.values()) {
        if (!Object.prototype.hasOwnProperty.call(normalizedParentMap, node.id)) continue;
        const parentID = normalizedParentMap[node.id];
        if (parentID === node.id) {
            warnings.push({
                kind: "self-parent",
                deckID: node.id,
                parentID,
                message: `卡组「${node.id}」不能把自己设为父卡组，已在根层展示。`,
            });
            continue;
        }
        if (!byID.has(parentID)) {
            warnings.push({
                kind: "orphan-parent",
                deckID: node.id,
                parentID,
                message: `卡组「${node.id}」的父卡组「${parentID}」不存在，已在根层展示。`,
            });
            continue;
        }
        parentOf.set(node.id, parentID);
    }

    // 断开所有环：每轮找到第一条环，断开环内输入顺序最靠后的节点父边，然后重扫。
    // 每次断边都会减少一条有效边，最多 O(n) 轮，不会死循环。
    const inputOrder = [...byID.keys()];
    const maxCycleBreaks = inputOrder.length + 1;
    for (let round = 0; round < maxCycleBreaks; round++) {
        let broken = false;
        for (const startID of inputOrder) {
            const path: string[] = [];
            const indexInPath = new Map<string, number>();
            let cursor: string | null = startID;
            while (cursor) {
                const seenAt = indexInPath.get(cursor);
                if (seenAt !== undefined) {
                    const cycle = path.slice(seenAt);
                    let chosen = cycle[0];
                    for (const id of cycle) {
                        if ((inputIndex.get(id) ?? 0) > (inputIndex.get(chosen) ?? 0)) chosen = id;
                    }
                    const oldParent = parentOf.get(chosen);
                    parentOf.delete(chosen);
                    warnings.push({
                        kind: "cycle",
                        deckID: chosen,
                        parentID: oldParent,
                        cycle,
                        message: `检测到卡组父子环（${cycle.join(" → ")}），已断开「${chosen}」的父边。`,
                    });
                    broken = true;
                    break;
                }
                indexInPath.set(cursor, path.length);
                path.push(cursor);
                cursor = parentOf.get(cursor) ?? null;
            }
            if (broken) break;
        }
        if (!broken) break;
    }

    const roots: DeckTreeNode<D>[] = [];
    for (const node of byID.values()) {
        const parentID = parentOf.get(node.id) ?? null;
        node.parentID = parentID;
        if (parentID) {
            byID.get(parentID)!.children.push(node);
        } else {
            roots.push(node);
        }
    }

    // 同级排序：排序模式优先，其次用户设置的 orderMap，未命中的按输入顺序，保证稳定。
    const normalizedOrderMap = normalizeDeckOrderMap(orderMap ?? {});
    const sortSiblings = (siblings: DeckTreeNode<D>[], parentKey: string): void => {
        if (siblings.length < 2) return;
        const ids = normalizedOrderMap[parentKey];
        if (!siblingCompare && (!ids || ids.length === 0)) return;
        const rank = new Map<string, number>();
        if (ids && ids.length > 0) ids.forEach((id, index) => rank.set(id, index));
        siblings.sort((left, right) => {
            if (siblingCompare) {
                const byMode = siblingCompare(left, right);
                if (byMode !== 0) return byMode;
            }
            if (rank.size === 0) return (inputIndex.get(left.id) ?? 0) - (inputIndex.get(right.id) ?? 0);
            const leftRank = rank.get(left.id);
            const rightRank = rank.get(right.id);
            if (leftRank !== undefined && rightRank !== undefined && leftRank !== rightRank) {
                return leftRank - rightRank;
            }
            if (leftRank !== undefined) return -1;
            if (rightRank !== undefined) return 1;
            return (inputIndex.get(left.id) ?? 0) - (inputIndex.get(right.id) ?? 0);
        });
    };
    sortSiblings(roots, "");
    for (const node of byID.values()) {
        if (node.children.length > 1) sortSiblings(node.children, node.id);
    }

    const order: DeckTreeNode<D>[] = [];
    const visited = new Set<string>();
    const visitFrom = (root: DeckTreeNode<D>): void => {
        const stack: Array<{ node: DeckTreeNode<D>; depth: number; path: string[] }> = [
            { node: root, depth: 0, path: [root.id] },
        ];
        while (stack.length > 0) {
            const item = stack.pop()!;
            const node = item.node;
            if (visited.has(node.id)) continue;
            visited.add(node.id);
            node.depth = item.depth;
            node.path = item.path;
            order.push(node);
            for (let i = node.children.length - 1; i >= 0; i--) {
                const child = node.children[i];
                if (visited.has(child.id)) continue;
                stack.push({ node: child, depth: item.depth + 1, path: [...item.path, child.id] });
            }
        }
    };
    for (const root of roots) visitFrom(root);
    // 理论上不会走到这里；若未来有未覆盖的损坏边，仍然把节点作为根展示，避免丢数据。
    if (visited.size !== byID.size) {
        for (const node of byID.values()) {
            if (visited.has(node.id)) continue;
            node.parentID = null;
            roots.push(node);
            visitFrom(node);
        }
    }

    const effectiveParentMap: DeckParentMap = {};
    for (const node of byID.values()) {
        if (node.parentID) effectiveParentMap[node.id] = node.parentID;
    }

    return {
        roots,
        byID,
        order,
        warnings,
        effectiveParentMap,
    };
}

/**
 * 返回某卡组自身 + 全部后代的 ID（先序）。`null` 表示整棵树（全部卡片根）。
 * 未知卡组返回空数组，由调用方显示空态，而不是误展示全部卡片。
 */
export function getDeckSubtreeIDs<D extends DeckTreeDeck>(
    tree: DeckTree<D>,
    deckID: string | null,
): string[] {
    if (deckID === null || deckID === "") return tree.order.map(node => node.id);
    const root = tree.byID.get(deckID);
    if (!root) return [];
    const out: string[] = [];
    const stack: DeckTreeNode<D>[] = [root];
    while (stack.length > 0) {
        const node = stack.pop()!;
        out.push(node.id);
        for (let i = node.children.length - 1; i >= 0; i--) {
            stack.push(node.children[i]);
        }
    }
    return out;
}

/** 从根到该卡组的节点路径，用于面包屑。未知卡组返回空数组。 */
export function getDeckBreadcrumb<D extends DeckTreeDeck>(
    tree: DeckTree<D>,
    deckID: string,
): DeckTreeNode<D>[] {
    const node = tree.byID.get(deckID);
    if (!node) return [];
    const out: DeckTreeNode<D>[] = [];
    for (const id of node.path) {
        const item = tree.byID.get(id);
        if (item) out.push(item);
    }
    return out;
}

/** 原生 select / 轻量列表用的树形选项：按先序展开，用 em dash 表示层级。 */
export interface DeckOption {
    id: string;
    name: string;
    depth: number;
    size?: number;
    label: string;
}

/**
 * 把卡组树压成可直接渲染 `<option>` 的列表。
 * 层级只影响展示顺序与缩进，不改变卡组归属或卡片数据。
 */
export function buildDeckOptionList<D extends DeckTreeDeck>(
    decks: readonly D[],
    parentMap?: Readonly<DeckParentMap> | null,
    orderMap?: Readonly<DeckOrderMap> | null,
): DeckOption[] {
    return buildDeckTree(decks, parentMap, orderMap).order.map(node => ({
        id: node.id,
        name: node.deck.name,
        depth: node.depth,
        size: node.deck.size,
        label: `${"— ".repeat(node.depth)}${node.deck.name}`,
    }));
}

export type DeckParentMutationFailure = "invalid" | "self" | "cycle";

export type DeckParentMutationResult =
    | { ok: true; parentMap: DeckParentMap }
    | { ok: false; parentMap: DeckParentMap; reason: DeckParentMutationFailure; message: string };

/**
 * 修改一条父子边。`parentID === null` 表示移回根层。
 * 写入前沿父链检查，拒绝自环与成环；失败时返回原映射的副本，调用方不会写坏 settings。
 */
export function setDeckParent(
    parentMap: unknown,
    childID: string,
    parentID: string | null,
): DeckParentMutationResult {
    const current = normalizeDeckParentMap(parentMap);
    const child = typeof childID === "string" ? childID.trim() : "";
    if (!isSafeId(child)) {
        return { ok: false, parentMap: current, reason: "invalid", message: "卡组 ID 无效。" };
    }
    if (parentID === null) {
        delete current[child];
        return { ok: true, parentMap: current };
    }
    const parent = typeof parentID === "string" ? parentID.trim() : "";
    if (!isSafeId(parent)) {
        return { ok: false, parentMap: current, reason: "invalid", message: "父卡组 ID 无效。" };
    }
    if (child === parent) {
        return { ok: false, parentMap: current, reason: "self", message: "卡组不能把自己设为父卡组。" };
    }

    const seen = new Set<string>();
    let cursor: string | undefined = parent;
    while (cursor) {
        if (cursor === child) {
            return { ok: false, parentMap: current, reason: "cycle", message: "该移动会形成父子环。" };
        }
        if (seen.has(cursor)) break; // 已有坏环与本条边无关，交给建树时防护。
        seen.add(cursor);
        cursor = Object.prototype.hasOwnProperty.call(current, cursor) ? current[cursor] : undefined;
    }

    current[child] = parent;
    return { ok: true, parentMap: current };
}

/** 移除一条父子边（卡组删除/移回根层时使用）。 */
export function removeDeckParent(parentMap: unknown, childID: string): DeckParentMap {
    const current = normalizeDeckParentMap(parentMap);
    const child = typeof childID === "string" ? childID.trim() : "";
    if (child) delete current[child];
    return current;
}

/**
 * 清理已删除/孤儿卡组留下的映射。卡组删除、合并、跨设备同步后调用；
 * 只保留 child 与 parent 都仍在活跃卡组集合里的边。
 */
export function pruneDeckParentMap(
    parentMap: unknown,
    activeDeckIDs: Iterable<string>,
): DeckParentMap {
    const active = new Set<string>();
    for (const id of activeDeckIDs) {
        if (typeof id === "string" && id.trim()) active.add(id.trim());
    }
    const out: DeckParentMap = {};
    const normalized = normalizeDeckParentMap(parentMap);
    for (const [child, parent] of Object.entries(normalized)) {
        if (!active.has(child) || !active.has(parent)) continue;
        out[child] = parent;
    }
    return out;
}

/** 拖拽落点分区：行中部/上半「放入」，底部 1/3「移到该分组之后」。 */
export type DeckDropZone = "inside" | "after";

/**
 * 依据指针 Y 与行矩形判定落点分区。拿不到有效矩形/坐标时退回 inside（旧行为），
 * 避免在测试/无布局环境里把普通放入误判成排序。
 */
export function resolveDeckDropZone(
    clientY: number,
    rect: { top: number; height: number } | null | undefined,
): DeckDropZone {
    if (!rect || !Number.isFinite(clientY) || !Number.isFinite(rect.height) || rect.height <= 0) return "inside";
    return clientY >= rect.top + rect.height * (2 / 3) ? "after" : "inside";
}

export type DeckMoveFailure = "invalid" | "self" | "cycle";

export type DeckMoveResult =
    | { ok: true; parentMap: DeckParentMap; orderMap: DeckOrderMap }
    | { ok: false; parentMap: DeckParentMap; orderMap: DeckOrderMap; reason: DeckMoveFailure; message: string };

/**
 * 规划一次卡组拖拽：
 * - zone=inside → 放进 target 的子级末尾（target 为 null 表示根层）；
 * - zone=after  → 放到 target 的**同级之后**（与 target 同父级）。
 * 同时维护 parentMap 与 orderMap；失败时返回原映射副本，不写坏 settings。
 */
export function moveDeckInTree(input: {
    parentMap: unknown;
    orderMap: unknown;
    movedID: string;
    /** null = 根容器 */
    targetID: string | null;
    zone: DeckDropZone;
    /** 目标父级的当前同级顺序（来自当前树）；orderMap 尚无该父级记录时用它做插入基准。 */
    siblingIDs?: readonly string[];
}): DeckMoveResult {
    const currentParentMap = normalizeDeckParentMap(input.parentMap);
    const currentOrderMap = normalizeDeckOrderMap(input.orderMap);
    const movedID = String(input.movedID ?? "").trim();
    const targetID = input.targetID === null ? null : String(input.targetID ?? "").trim();

    if (!isSafeId(movedID)) {
        return { ok: false, parentMap: currentParentMap, orderMap: currentOrderMap, reason: "invalid", message: "卡组 ID 无效。" };
    }
    if (targetID !== null && !isSafeId(targetID)) {
        return { ok: false, parentMap: currentParentMap, orderMap: currentOrderMap, reason: "invalid", message: "目标卡组 ID 无效。" };
    }
    if (targetID === movedID && input.zone === "after") {
        // 拖到自己下方：顺序不变，视为 no-op。
        return { ok: true, parentMap: currentParentMap, orderMap: currentOrderMap };
    }

    const parentID = targetID === null
        ? null
        : (input.zone === "after" ? (currentParentMap[targetID] ?? null) : targetID);
    const parentResult = setDeckParent(currentParentMap, movedID, parentID);
    if (parentResult.ok === false) {
        return {
            ok: false,
            parentMap: currentParentMap,
            orderMap: currentOrderMap,
            reason: parentResult.reason,
            message: parentResult.message,
        };
    }

    const orderMap: DeckOrderMap = {};
    for (const [key, list] of Object.entries(currentOrderMap)) {
        const nextList = list.filter(id => id !== movedID);
        if (nextList.length > 0) orderMap[key] = nextList;
    }
    const key = parentID ?? "";
    const stored = orderMap[key] ?? [];
    // 以调用方传入的当前可见顺序为准（它包含新建/未列入 orderMap 的兄弟）；
    // 仅在没有 siblingIDs 时才回退到持久化列表，避免目标不在 stored 时被 push 到最前。
    const visibleSiblings = (input.siblingIDs ?? [])
        .map(id => String(id ?? "").trim())
        .filter(id => id && id !== movedID);
    const storedSiblings = stored
        .map(id => String(id ?? "").trim())
        .filter(id => id && id !== movedID);
    const base = visibleSiblings.length > 0 ? visibleSiblings : storedSiblings;
    if (input.zone === "after" && targetID) {
        const at = base.indexOf(targetID);
        if (at >= 0) base.splice(at + 1, 0, movedID);
        else base.push(movedID);
    } else {
        base.push(movedID);
    }
    orderMap[key] = base.slice(0, DECK_ORDER_LIST_MAX_LENGTH);

    return { ok: true, parentMap: parentResult.parentMap, orderMap };
}

/**
 * 跨窗口保存前重放一次移动：以宿主最新层级为基线，叠加本次 movedID 的目标位置。
 * 这样窗口 A 不会用挂载时的旧快照覆盖窗口 B 刚建立的父子边。
 */
export function replayDeckMoveOnLatest<D extends DeckTreeDeck>(input: {
    latestParentMap: Readonly<DeckParentMap>;
    latestOrderMap: Readonly<DeckOrderMap>;
    decks: readonly D[];
    movedID: string;
    targetID: string | null;
    zone: DeckDropZone;
}): DeckMoveResult {
    const latestParentMap = normalizeDeckParentMap(input.latestParentMap);
    const latestOrderMap = normalizeDeckOrderMap(input.latestOrderMap);
    const tree = buildDeckTree(input.decks, latestParentMap, latestOrderMap);
    const targetParentID = input.targetID
        ? (latestParentMap[input.targetID] ?? null)
        : null;
    const siblingParentID = input.zone === "after" ? targetParentID : input.targetID;
    const siblingIDs = siblingParentID === null
        ? tree.roots.map(node => node.id)
        : tree.byID.get(siblingParentID)?.children.map(node => node.id) ?? [];
    return moveDeckInTree({
        parentMap: latestParentMap,
        orderMap: latestOrderMap,
        movedID: input.movedID,
        targetID: input.targetID,
        zone: input.zone,
        siblingIDs,
    });
}

export interface DeckCardMembership {
    deckID: string;
    blockID: string;
}

export interface DeckTreeCardCounts {
    /** 本卡组自身（同一 blockID 只算一次）。 */
    own: number;
    /** 本卡组 + 全部后代（按 blockID 去重），父节点展示用。 */
    subtree: number;
    /** 本卡组中同时属于至少两个卡组的卡片数，用于「多组」标记。 */
    multiDeck: number;
}

export interface DeckTreeCardCountResult {
    byDeckID: Map<string, DeckTreeCardCounts>;
    /** 全树唯一卡片数，用于「全部卡片」根节点。 */
    allCards: number;
    /** 各卡组 own 之和（多组卡会重复），仅用于诊断，不能当总数展示。 */
    membershipCount: number;
}

/**
 * 按 blockID 统计卡组树。父节点 `subtree` 是子树并集，不是子节点求和：
 *
 *   root: [c1]
 *   ├─ A: [c1, c2]
 *   └─ B: [c2, c3]
 *
 * root.subtree = 3（c1/c2/c3），不是 1+2+2=5；root.multiDeck = 1（c1 同时在 root/A）。
 * `allCards` 同样按 blockID 去重。传给本函数的 memberships 可以来自一次子树查询，
 * 此时 `multiDeck` 只统计本次提供的卡组集合内的多组关系。
 */
export function buildDeckTreeCardCounts<D extends DeckTreeDeck>(
    tree: DeckTree<D>,
    memberships: Iterable<DeckCardMembership>,
): DeckTreeCardCountResult {
    const ownSets = new Map<string, Set<string>>();
    const cardDecks = new Map<string, Set<string>>();

    for (const item of memberships) {
        if (!item) continue;
        const deckID = typeof item.deckID === "string" ? item.deckID.trim() : "";
        const blockID = typeof item.blockID === "string" ? item.blockID.trim() : "";
        if (!deckID || !blockID || !tree.byID.has(deckID)) continue;
        let own = ownSets.get(deckID);
        if (!own) {
            own = new Set<string>();
            ownSets.set(deckID, own);
        }
        own.add(blockID);
        let decks = cardDecks.get(blockID);
        if (!decks) {
            decks = new Set<string>();
            cardDecks.set(blockID, decks);
        }
        decks.add(deckID);
    }

    // 每张卡沿父链向上累加，得到每个节点的子树并集，避免把子节点重复的卡片相加。
    const subtreeSets = new Map<string, Set<string>>();
    for (const [deckID, cards] of ownSets) {
        const guard = new Set<string>();
        let cursor: string | null = deckID;
        while (cursor && !guard.has(cursor)) {
            guard.add(cursor);
            let union = subtreeSets.get(cursor);
            if (!union) {
                union = new Set<string>();
                subtreeSets.set(cursor, union);
            }
            for (const blockID of cards) union.add(blockID);
            cursor = tree.byID.get(cursor)?.parentID ?? null;
        }
    }

    const byDeckID = new Map<string, DeckTreeCardCounts>();
    let membershipCount = 0;
    for (const node of tree.order) {
        const own = ownSets.get(node.id) ?? new Set<string>();
        let multiDeck = 0;
        for (const blockID of own) {
            if ((cardDecks.get(blockID)?.size ?? 0) > 1) multiDeck++;
        }
        membershipCount += own.size;
        byDeckID.set(node.id, {
            own: own.size,
            subtree: subtreeSets.get(node.id)?.size ?? 0,
            multiDeck,
        });
    }

    return {
        byDeckID,
        allCards: cardDecks.size,
        membershipCount,
    };
}

/** 一页卡组卡片。只要求 blockID；其余字段由 UI 适配层保留。 */
export interface DeckCardPage {
    blockIDs: readonly string[];
    /** 本组卡片总数（若内核提供）。 */
    total?: number;
    /** 本组页数（若内核提供）。 */
    pageCount?: number;
}

/**
 * 查询契约：UI/适配层只需实现这一条分页读取，不必知道 Riff/V2 的差异。
 * 实现方可忽略 signal，但必须在每次 fetch 前检查 `options.signal`（由本模块完成）。
 */
export interface DeckCardPageSource {
    fetchDeckCardPage(
        deckID: string,
        page: number,
        pageSize: number,
        signal?: AbortSignal,
    ): Promise<DeckCardPage>;
}

export interface CollectDeckSubtreeCardsOptions {
    /** 每页数量，默认 100，钳制在 1..1000。 */
    pageSize?: number;
    /** 每个卡组最多翻页数，默认 2000，钳制在 1..100000，防止坏数据死循环。 */
    maxPagesPerDeck?: number;
    signal?: AbortSignal;
}

export interface DeckSubtreeCard {
    blockID: string;
    /** 本次子树内包含该卡的卡组，按子树先序；同一卡组只出现一次。 */
    deckIDs: string[];
}

export interface DeckSubtreeCardsResult {
    /** null 表示「全部卡片」根。 */
    scopeDeckID: string | null;
    /** 本次查询覆盖的卡组 ID（先序）。 */
    deckIDs: string[];
    /** 按 blockID 去重后的卡片，顺序为首次出现顺序。 */
    cards: DeckSubtreeCard[];
    /** 命中 maxPagesPerDeck 上限、可能还有后续页的卡组。 */
    truncatedDeckIDs: string[];
    /** 作用域卡组不存在；此时 cards/deckIDs 为空。 */
    unknownScope: boolean;
}

function throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const error = new Error("Aborted");
    error.name = "AbortError";
    throw error;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(n)));
}

/**
 * 读取一个卡组作用域（自身 + 后代）的全部卡片，并按 blockID 去重。
 *
 * 契约要点
 * - `scopeDeckID === null` 表示全部卡组；未知卡组返回 unknownScope 空结果。
 * - 逐卡组、逐页读取；同一卡出现在多个卡组时只保留一条 `DeckSubtreeCard`，
 *   并在 `deckIDs` 里记录全部来源卡组，供右侧列表显示「多组」标签。
 * - 每页重复返回相同 blockID 时视为到页尾，避免坏 API 导致死循环。
 * - 超过 maxPagesPerDeck 时把卡组记入 `truncatedDeckIDs`；调用方应显示「部分加载」
 *   而不是把不完整计数当作最终数。
 * - 读取失败直接 reject；调用方保留当前选择并显示可重试错误，不静默显示 0 张。
 */
export async function collectDeckSubtreeCards<D extends DeckTreeDeck>(
    source: DeckCardPageSource,
    tree: DeckTree<D>,
    scopeDeckID: string | null,
    options: CollectDeckSubtreeCardsOptions = {},
): Promise<DeckSubtreeCardsResult> {
    const pageSize = clampInt(options.pageSize, 100, 1, 1000);
    const maxPages = clampInt(options.maxPagesPerDeck, 2000, 1, 100000);
    const signal = options.signal;
    throwIfAborted(signal);

    const unknownScope = scopeDeckID !== null && scopeDeckID !== "" && !tree.byID.has(scopeDeckID);
    if (unknownScope) {
        return {
            scopeDeckID,
            deckIDs: [],
            cards: [],
            truncatedDeckIDs: [],
            unknownScope: true,
        };
    }

    const deckIDs = getDeckSubtreeIDs(tree, scopeDeckID);
    const cardsByBlock = new Map<string, Set<string>>();
    const truncatedDeckIDs: string[] = [];

    for (const deckID of deckIDs) {
        throwIfAborted(signal);
        const seenInDeck = new Set<string>();
        let page = 1;
        let finished = false;

        while (page <= maxPages) {
            throwIfAborted(signal);
            const response = await source.fetchDeckCardPage(deckID, page, pageSize, signal);
            throwIfAborted(signal);
            const ids = Array.isArray(response?.blockIDs) ? response.blockIDs : [];
            let added = 0;
            for (const raw of ids) {
                const blockID = typeof raw === "string" ? raw.trim() : "";
                if (!blockID || seenInDeck.has(blockID)) continue;
                seenInDeck.add(blockID);
                added++;
                let decks = cardsByBlock.get(blockID);
                if (!decks) {
                    decks = new Set<string>();
                    cardsByBlock.set(blockID, decks);
                }
                decks.add(deckID);
            }

            if (ids.length === 0) {
                finished = true;
                break;
            }

            const pageCount = Number(response?.pageCount);
            if (Number.isFinite(pageCount) && pageCount > 0) {
                if (page >= pageCount) {
                    finished = true;
                    break;
                }
            } else {
                const total = Number(response?.total);
                if (Number.isFinite(total) && total >= 0 && seenInDeck.size >= total) {
                    finished = true;
                    break;
                }
                if (ids.length < pageSize) {
                    finished = true;
                    break;
                }
            }

            if (added === 0) {
                // 同一页重复返回：按到页尾处理，避免无限翻页。
                finished = true;
                break;
            }
            page++;
        }

        if (!finished && page > maxPages) truncatedDeckIDs.push(deckID);
    }

    return {
        scopeDeckID,
        deckIDs,
        cards: [...cardsByBlock.entries()].map(([blockID, deckSet]) => ({
            blockID,
            deckIDs: [...deckSet],
        })),
        truncatedDeckIDs,
        unknownScope: false,
    };
}

/**
 * 键盘 / 移动端交互约束（Phase 1 只交付数据契约，不落 UI）。
 * 采用 WAI-ARIA Tree View + roving tabindex；数值来自 Fitts 定律与思源 390×844 移动端约束。
 * 视觉稿与 deck-manager/manager 实现必须按此执行，避免树控件只能鼠标操作或移动端挤压卡片列表。
 */
export const DECK_TREE_INTERACTION_CONTRACT = {
    roles: {
        tree: "tree",
        item: "treeitem",
        group: "group",
    },
    aria: {
        expanded: "aria-expanded",
        level: "aria-level",
        selected: "aria-selected",
        busy: "aria-busy",
        live: "aria-live",
    },
    keyboard: {
        rovingTabindex: true,
        /** 树整体只占一个 Tab 停靠点；方向键在树内移动焦点。 */
        tabStops: 1,
        keys: ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "Enter", "Space", "Escape"],
        arrowUpDown: "在可见节点间移动焦点，跳过折叠节点的子项。",
        arrowRight: "展开折叠的父节点；已展开时移动到第一个子节点；叶子节点不响应。",
        arrowLeft: "折叠已展开的父节点；已折叠或叶子时移动到父节点。",
        homeEnd: "Home/End 跳到第一个/最后一个可见节点。",
        enterSpace: "Enter/Space 选中当前卡组作用域并加载右侧卡片列表，不切换展开状态；展开只由方向键或独立箭头按钮触发。",
        typeahead: "连续输入可打印字符时，在可见节点中跳到名称以该前缀开头的下一个节点；500ms 内视为同一次输入。",
        escape: "移动端先关闭卡组抽屉；桌面端把焦点还给当前选中节点；不得直接关闭整个管理页。",
        focusVisible: "键盘焦点必须有可见 outline，不能只靠颜色变化。",
    },
    mobile: {
        drawerBreakpointPx: 768,
        referenceViewport: "390x844",
        minTouchTargetPx: 44,
        minRowHeightPx: 44,
        minExpandTogglePx: 44,
        drawerMode: "卡组树收进抽屉，由 44×44 按钮打开；不保留常驻侧栏，避免挤压卡片列表。",
        cardList: "右侧卡片列表单列；超过 200 行分页或虚拟化，保持作用域面包屑吸顶。",
        gesture: "点按选择、点按独立箭头展开；不得只提供双击/长按/拖拽才能完成的操作。",
        dragAlternative: "Phase 2 若加拖拽移动，必须同时提供菜单中的「移动到…」作为键盘/触控替代。",
        safeArea: "抽屉底部和卡片列表需考虑安全区，不能贴住系统手势区。",
    },
    feedback: {
        selectionFeedbackMs: 100,
        skeletonAfterMs: 100,
        progressAfterMs: 1000,
        emptyState: "明确显示「此卡组暂无卡片」，提供切回全部卡片或新建卡片的入口。",
        errorState: "保留当前选择，显示失败原因与重试按钮，不把计数静默变成 0。",
        liveRegion: "选择卡组后，用 aria-live=polite 播报加载完成的卡片数；加载中用 aria-busy。",
    },
    reducedMotion: "prefers-reduced-motion 下展开/抽屉动画改为即时切换，不影响操作。",
} as const;

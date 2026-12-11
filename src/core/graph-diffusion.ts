/**
 * WO-12 知识图谱扩散复习（1–2 跳反链 / 引用扩展）——纯逻辑、零依赖、零副作用，node 可单测。
 *
 * 契约：
 *  - 输入是「种子块」+ 注入的邻居加载器 `loadNeighbors(nodeID, hop)`；`hop` 参数 =
 *    本次要产出的邻居所在跳数（种子扩展时为 1，一跳节点扩展时为 2）。
 *  - 输出是可直接喂给原生复习 / 工作台复习的命中集合：每个节点带 hop、完整来源路径（path）、
 *    路径上的边类型（via，与 path 对齐，长度 = path.length - 1）与人类可读路径（pathLabel），
 *    便于 UI 标注「为什么要复习这张卡」。
 *  - 去重口径：同一 nodeID 只出现一次（重复种子、重复邻居、种子又当邻居都只保留一次）；
 *    同一节点有多条可达路径时按「hop 更小 > 路径边权重和更大 > path 字典序更小」择优。
 *    字典序用 UTF-16 码元序比较（不用 localeCompare，避免受宿主 locale 影响）。
 *  - 硬门禁（本模块存在的意义：绝不允许把整库拉进来）：
 *      ① hub 剪枝：某节点一次返回的**可用**邻居数（合法、非自环、同 id 已按最大权合并）超过
 *         hubDegreeLimit（默认 30）即判定为 hub，该节点只按边权取前 perHop 个邻居继续，
 *         节点 id 进 hubPruned（稳定排序），并置 truncated=true；
 *      ② 每层上限：每一跳最多收集 perHop 个新节点（路径边权重和降序、同权按 nodeID 升序稳定裁剪）；
 *      ③ 总量上限：扩散命中最多 maxCards（默认 40；种子另计，见下），超出裁剪并置 truncated=true；
 *      ④ minEdgeWeight：边权小于阈值直接丢弃（未给 weight 视为 1）。
 *  - includeSeeds（默认 false）：true 时种子以 hop 0 出现在 hits 最前（顺序 = 传入顺序，
 *    重复 id 去重后保持首次出现顺序），其 path 只有自己一节、via 为空数组。种子由用户显式
 *    指定，始终全部保留；`includeSeeds` 为 true 时种子计入 maxCards 预算（预算不足时不再扩展，
 *    并置 truncated=true），为 false 时 maxCards 全部留给扩散出来的节点。
 *  - 容错：自环（id === 当前节点）、空 id、非字符串 id 一律忽略；loader 抛错时该节点视为无邻居，
 *    不中断整体扩散；参数非法（hops 非 1/2、数值选项非整数/越界、loader 非函数等）→
 *    `GraphDiffusionError`（带 issues 列表）。
 *  - 稳定可复现：同一输入 → 同一输出；无随机、无当前时间、无隐式全局状态、无并发顺序依赖。
 *
 * 边界：
 *  - 不 import `siyuan` / 不 fetch / 不碰 DOM / 不读写存储；真实 IO（反链、引用查询）由调用方注入；
 *  - 本模块只产出「复习请求的原料」（卡片 ID / 块 ID / 来源路径），不改内核调度、不写用户 Markdown、
 *    不产生第二套排期；模式（native / workbench）由调用方决定，本模块只做字段整理。
 */

// ------------- 硬门禁常量 -------------

/** 最大跳数（产品口径：只看 1–2 跳，再远基本是整库噪音）。 */
export const GRAPH_MAX_HOPS = 2;
/** 扩散集合的卡片总数上限（默认值）。 */
export const GRAPH_DEFAULT_MAX_CARDS = 40;
/** 每一跳收集的新节点上限（默认值）。 */
export const GRAPH_DEFAULT_PER_HOP = 20;
/** hub 节点判定阈值：一次返回的可用邻居数超过该值即视为 hub（默认值）。 */
export const GRAPH_HUB_DEGREE_LIMIT = 30;

// ------------- 类型 -------------

export type GraphEdgeKind = "ref" | "backlink";

export interface GraphEdge {
    id: string;
    kind: GraphEdgeKind;
    /** 边权（越大越相关）；缺省视为 1 */
    weight?: number;
    /**
     * 目标节点对应的原生卡片 ID（可选）。带上的边扩散出来的命中就带 cardID，
     * `buildDiffusionReviewRequest` 才能直接交给原生复习；不带则该节点只作为块路径展示。
     */
    cardID?: string;
}

/** 邻居加载器：`hop` = 本次要产出的邻居所在跳数（1 = 种子的一跳邻居，2 = 二跳） */
export type GraphNeighborLoader = (nodeID: string, hop: number) => GraphEdge[] | Promise<GraphEdge[]>;

export interface GraphDiffusionSeed {
    id: string;
    label?: string;
    cardID?: string;
}

export interface GraphDiffusionOptions {
    hops?: 1 | 2;
    maxCards?: number;
    perHop?: number;
    hubDegreeLimit?: number;
    minEdgeWeight?: number;
    includeSeeds?: boolean;
}

export interface GraphDiffusionHit {
    nodeID: string;
    cardID?: string;
    /** 1 = 直接邻居，2 = 二跳；种子命中为 0 */
    hop: number;
    /** 从种子到本节点的完整路径（node id 数组，首元素是种子 id） */
    path: string[];
    /** 路径上每条边的类型，与 path 对齐（长度 = path.length - 1） */
    via: GraphEdgeKind[];
    /** 人类可读来源路径，例如 "seed-1 →(反链) b2 →(引用) b3" */
    pathLabel: string;
    label?: string;
}

export interface GraphDiffusionStats {
    seeds: number;
    visited: number;
    expanded: number;
    depthReached: number;
    truncated: boolean;
    /** 被 hub 剪枝（邻居数超过 hubDegreeLimit）的节点 id，稳定排序 */
    hubPruned: string[];
    /** 每个 hop 实际收集到的节点数（index 0 = 去重后的种子数） */
    perHopCount: number[];
}

export interface GraphDiffusionResult {
    hits: GraphDiffusionHit[];
    stats: GraphDiffusionStats;
}

export class GraphDiffusionError extends Error {
    issues: string[];

    constructor(message: string, issues: string[] = []) {
        super(message);
        this.name = "GraphDiffusionError";
        this.issues = issues.slice();
    }
}

// ------------- 内部工具 -------------

/** UTF-16 码元序（不用 localeCompare：保证跨宿主可复现）。 */
function compareText(a: string, b: string): number {
    if (a === b) return 0;
    return a < b ? -1 : 1;
}

/** 路径字典序：逐段比较，前缀更短者更小。 */
function comparePath(a: readonly string[], b: readonly string[]): number {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
        const diff = compareText(a[i], b[i]);
        if (diff !== 0) return diff;
    }
    return a.length - b.length;
}

interface FrontierNode {
    nodeID: string;
    hop: number;
    cardID?: string;
    path: string[];
    via: GraphEdgeKind[];
    /** 路径上所有边的权重和（未给 weight 的边按 1 计） */
    weightSum: number;
}

/** 路径择优：hop 更小 > 路径边权重和更大 > path 字典序更小。 */
function isBetterPath(next: FrontierNode, current: FrontierNode): boolean {
    if (next.hop !== current.hop) return next.hop < current.hop;
    if (next.weightSum !== current.weightSum) return next.weightSum > current.weightSum;
    return comparePath(next.path, current.path) < 0;
}

interface NormalizedNeighbor {
    id: string;
    kind: GraphEdgeKind;
    weight: number;
    cardID?: string;
}

/**
 * 邻居归一化：剔除自环 / 空 id / 非字符串 id / 低于 minEdgeWeight 的边；
 * 同一邻居出现多次时只保留权重最大的一条（同权按 kind 码元序取先者），保证与返回顺序无关。
 * kind 只区分 backlink 与「其它」（其它一律按引用计，避免 UI 传 reference 之类的别名时整批丢失）。
 */
function normalizeNeighbors(raw: unknown, selfID: string, minEdgeWeight: number): NormalizedNeighbor[] {
    if (!Array.isArray(raw)) return [];
    const byID = new Map<string, NormalizedNeighbor>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const edge = item as Partial<GraphEdge>;
        const id = typeof edge.id === "string" ? edge.id.trim() : "";
        if (!id || id === selfID) continue; // 空 id / 非字符串 id / 自环
        const weight = typeof edge.weight === "number" && Number.isFinite(edge.weight) ? edge.weight : 1;
        if (weight < minEdgeWeight) continue;
        const kind: GraphEdgeKind = edge.kind === "backlink" ? "backlink" : "ref";
        const cardID = typeof edge.cardID === "string" && edge.cardID.trim() ? edge.cardID.trim() : undefined;
        const prev = byID.get(id);
        if (!prev || weight > prev.weight || (weight === prev.weight && compareText(kind, prev.kind) < 0)) {
            byID.set(id, { id, kind, weight, ...(cardID ? { cardID } : {}) });
        } else if (!prev.cardID && cardID) {
            prev.cardID = cardID;
        }
    }
    return [...byID.values()];
}

/** 邻居排序：权重降序，同权按 id 升序。 */
function rankNeighbors(list: readonly NormalizedNeighbor[]): NormalizedNeighbor[] {
    return [...list].sort((a, b) => (b.weight - a.weight) || compareText(a.id, b.id));
}

/** 每层候选排序：路径边权重和降序，同权按 nodeID 升序（= 裁剪口径）。 */
function rankNodes(list: readonly FrontierNode[]): FrontierNode[] {
    return [...list].sort((a, b) => (b.weightSum - a.weightSum) || compareText(a.nodeID, b.nodeID));
}

function globalIssues(issues: readonly string[]): GraphDiffusionError {
    return new GraphDiffusionError(`图谱扩散参数非法：${issues.join("；")}`, [...issues]);
}

function readIntegerOption(raw: unknown, name: string, fallback: number, min: number, issues: string[]): number {
    if (raw === undefined || raw === null) return fallback;
    if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)) {
        issues.push(`${name} 必须是整数（收到 ${String(raw)}）`);
        return fallback;
    }
    if (raw < min) {
        issues.push(`${name} 不能小于 ${min}（收到 ${raw}）`);
        return fallback;
    }
    return raw;
}

function normalizeSeed(seed: GraphDiffusionSeed): { id: string; label?: string; cardID?: string } | null {
    if (!seed || typeof seed !== "object") return null;
    const id = typeof seed.id === "string" ? seed.id.trim() : "";
    if (!id) return null;
    const out: { id: string; label?: string; cardID?: string } = { id };
    if (typeof seed.label === "string" && seed.label.trim()) out.label = seed.label.trim();
    if (typeof seed.cardID === "string" && seed.cardID.trim()) out.cardID = seed.cardID.trim();
    return out;
}

// ------------- 路径描述 -------------

/** 人类可读来源路径：path 首段 + 每条边 "(反链)/(引用) 下一段"；hop 0 只返回节点 id。 */
export function describeDiffusionPath(hit: GraphDiffusionHit): string {
    const path = Array.isArray(hit?.path) ? hit.path.filter(item => typeof item === "string") : [];
    const nodeID = typeof hit?.nodeID === "string" ? hit.nodeID : "";
    const chain = path.length > 0 ? path : nodeID ? [nodeID] : [];
    const via = Array.isArray(hit?.via) ? hit.via : [];
    if (chain.length === 0) return "";
    let out = chain[0];
    for (let i = 1; i < chain.length; i += 1) {
        const label = via[i - 1] === "backlink" ? "反链" : "引用";
        out += ` →(${label}) ${chain[i]}`;
    }
    return out;
}

// ------------- 扩散主流程 -------------

/**
 * 沿反链 / 引用把种子块扩展到 1–2 跳（BFS，逐层裁剪）。
 * IO 由调用方注入（`loadNeighbors`），本函数只在内存里做去重、择优、限深、限量与来源路径标注。
 */
export async function expandGraphDiffusion(
    seeds: readonly GraphDiffusionSeed[],
    loadNeighbors: GraphNeighborLoader,
    options: GraphDiffusionOptions = {},
): Promise<GraphDiffusionResult> {
    const issues: string[] = [];
    if (!Array.isArray(seeds)) issues.push("seeds 必须是 GraphDiffusionSeed 数组");
    if (typeof loadNeighbors !== "function") issues.push("loadNeighbors 必须是函数（IO 由调用方注入）");

    const rawOptions = (options && typeof options === "object" ? options : {}) as GraphDiffusionOptions;

    let hopLimit: 1 | 2 = GRAPH_MAX_HOPS;
    const hopsRaw: unknown = rawOptions.hops;
    if (hopsRaw !== undefined && hopsRaw !== null) {
        if (hopsRaw === 1 || hopsRaw === 2) hopLimit = hopsRaw;
        else issues.push(`hops 只允许 1 或 2（收到 ${String(hopsRaw)}）`);
    }

    const maxCards = readIntegerOption(rawOptions.maxCards, "maxCards", GRAPH_DEFAULT_MAX_CARDS, 0, issues);
    const perHop = readIntegerOption(rawOptions.perHop, "perHop", GRAPH_DEFAULT_PER_HOP, 0, issues);
    const hubDegreeLimit = readIntegerOption(
        rawOptions.hubDegreeLimit,
        "hubDegreeLimit",
        GRAPH_HUB_DEGREE_LIMIT,
        0,
        issues,
    );

    let minEdgeWeight = -Infinity;
    const minEdgeWeightRaw: unknown = rawOptions.minEdgeWeight;
    if (minEdgeWeightRaw !== undefined && minEdgeWeightRaw !== null) {
        if (typeof minEdgeWeightRaw !== "number" || !Number.isFinite(minEdgeWeightRaw)) {
            issues.push(`minEdgeWeight 必须是有限数字（收到 ${String(minEdgeWeightRaw)}）`);
        } else {
            minEdgeWeight = minEdgeWeightRaw;
        }
    }

    let includeSeeds = false;
    const includeSeedsRaw: unknown = rawOptions.includeSeeds;
    if (includeSeedsRaw !== undefined && includeSeedsRaw !== null) {
        if (typeof includeSeedsRaw !== "boolean") issues.push("includeSeeds 必须是布尔值");
        else includeSeeds = includeSeedsRaw;
    }

    if (issues.length > 0) throw globalIssues(issues);

    // 种子归一化 + 去重（保持首次出现顺序）
    const uniqueSeeds: { id: string; label?: string; cardID?: string }[] = [];
    const seedSeen = new Set<string>();
    for (const seed of seeds) {
        const next = normalizeSeed(seed);
        if (!next || seedSeen.has(next.id)) continue;
        seedSeen.add(next.id);
        uniqueSeeds.push(next);
    }

    const hits: GraphDiffusionHit[] = [];
    const hubPruned: string[] = [];
    const visited = new Set<string>(uniqueSeeds.map(seed => seed.id));
    const acceptedOrder: FrontierNode[] = [];
    let truncated = false;
    let expanded = 0;

    // 种子层（hop 0）：用户显式指定，始终全部保留；计入 maxCards 预算仅当 includeSeeds
    if (includeSeeds) {
        for (const seed of uniqueSeeds) {
            const hit: GraphDiffusionHit = {
                nodeID: seed.id,
                hop: 0,
                path: [seed.id],
                via: [],
                pathLabel: "",
            };
            if (seed.cardID) hit.cardID = seed.cardID;
            if (seed.label) hit.label = seed.label;
            hit.pathLabel = describeDiffusionPath(hit);
            hits.push(hit);
        }
    }

    let budget = Math.max(0, maxCards - (includeSeeds ? uniqueSeeds.length : 0));
    let frontier: FrontierNode[] = uniqueSeeds.map(seed => ({
        nodeID: seed.id,
        hop: 0,
        path: [seed.id],
        via: [],
        weightSum: 0,
    }));

    while (frontier.length > 0 && frontier[0].hop < hopLimit) {
        const nextHop = frontier[0].hop + 1;
        const candidates = new Map<string, FrontierNode>();

        for (const parent of frontier) {
            expanded += 1;
            let raw: unknown;
            try {
                raw = await loadNeighbors(parent.nodeID, nextHop);
            } catch {
                raw = []; // 单点失败视为无邻居，不中断整体扩散
            }
            const neighbors = normalizeNeighbors(raw, parent.nodeID, minEdgeWeight);
            let kept = neighbors;
            // hub 剪枝：一次返回的可用邻居数超过阈值 → 只按权重保留前 perHop 个，硬性阻止整库扩散
            if (neighbors.length > hubDegreeLimit) {
                hubPruned.push(parent.nodeID);
                truncated = true;
                kept = rankNeighbors(neighbors).slice(0, perHop);
            }
            for (const edge of kept) {
                if (visited.has(edge.id)) continue; // 已入列（含种子）不再重复入列
                const candidate: FrontierNode = {
                    nodeID: edge.id,
                    hop: nextHop,
                    path: [...parent.path, edge.id],
                    via: [...parent.via, edge.kind],
                    weightSum: parent.weightSum + edge.weight,
                    ...(edge.cardID ? { cardID: edge.cardID } : {}),
                };
                const prev = candidates.get(edge.id);
                if (!prev || isBetterPath(candidate, prev)) {
                    if (!candidate.cardID && prev?.cardID) candidate.cardID = prev.cardID;
                    candidates.set(edge.id, candidate);
                }
            }
        }

        const ranked = rankNodes([...candidates.values()]);
        const cap = Math.min(perHop, budget);
        if (ranked.length > cap) truncated = true;
        const take = ranked.slice(0, cap);
        for (const node of take) {
            visited.add(node.nodeID);
            acceptedOrder.push(node);
        }
        budget -= take.length;
        frontier = take;
    }

    for (const node of acceptedOrder) {
        const hit: GraphDiffusionHit = {
            nodeID: node.nodeID,
            hop: node.hop,
            path: node.path.slice(),
            via: node.via.slice(),
            pathLabel: "",
        };
        if (node.cardID) hit.cardID = node.cardID;
        hit.pathLabel = describeDiffusionPath(hit);
        hits.push(hit);
    }

    const perHopCount: number[] = new Array(hopLimit + 1).fill(0) as number[];
    perHopCount[0] = uniqueSeeds.length;
    let depthReached = 0;
    for (const node of acceptedOrder) {
        perHopCount[node.hop] += 1;
        if (node.hop > depthReached) depthReached = node.hop;
    }

    return {
        hits,
        stats: {
            seeds: uniqueSeeds.length,
            visited: visited.size,
            expanded,
            depthReached,
            truncated,
            hubPruned: [...hubPruned].sort(compareText),
            perHopCount,
        },
    };
}

// ------------- 复习请求 -------------

/**
 * 把扩散结果整理成复习请求：只带卡片 ID 与块 ID，模式由调用方决定。
 * 只收集 `cardID` 非空的命中（去重保序）；`blockIDs` 是全部命中的 nodeID（去重保序）。
 * 没有任何可用卡片时直接抛错——绝不给原生 / 工作台一个空复习请求。
 */
export function buildDiffusionReviewRequest(
    result: GraphDiffusionResult,
    mode: "native" | "workbench",
): { mode: "native" | "workbench"; cardIDs: string[]; blockIDs: string[] } {
    if (mode !== "native" && mode !== "workbench") {
        throw new GraphDiffusionError(`复习模式只允许 native / workbench（收到 ${String(mode)}）`, [
            `复习模式只允许 native / workbench（收到 ${String(mode)}）`,
        ]);
    }
    const hits = Array.isArray(result?.hits) ? result.hits : [];
    const cardIDs: string[] = [];
    const blockIDs: string[] = [];
    const cardSeen = new Set<string>();
    const blockSeen = new Set<string>();
    for (const hit of hits) {
        if (!hit || typeof hit !== "object") continue;
        const nodeID = typeof hit.nodeID === "string" ? hit.nodeID.trim() : "";
        if (nodeID && !blockSeen.has(nodeID)) {
            blockSeen.add(nodeID);
            blockIDs.push(nodeID);
        }
        const cardID = typeof hit.cardID === "string" ? hit.cardID.trim() : "";
        if (cardID && !cardSeen.has(cardID)) {
            cardSeen.add(cardID);
            cardIDs.push(cardID);
        }
    }
    if (cardIDs.length === 0) {
        throw new GraphDiffusionError("扩散集合没有可用卡片", ["扩散集合没有可用卡片：所有命中都缺少 cardID"]);
    }
    return { mode, cardIDs, blockIDs };
}

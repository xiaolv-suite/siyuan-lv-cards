/**
 * R57 文档内伴生微复习浮窗（Doc Micro Review）纯逻辑：
 * - 只读入口判定 / doc:<rootID> 到期 QueryAST / 计数上限与徽章文案 / 队列过滤 / 状态机转移。
 * 不依赖 DOM、Svelte 或网络，供 adapter / host / 组件 / 测试共用。
 */

export const DOC_MICRO_COUNT_CAP = 200;

export interface DocMicroCount {
    /** 当前可复习（内核未排除冲突）的到期张数（可超过 cap，用于计算徽章 N+） */
    eligibleCount: number;
    /** 内核因未解决同步冲突排除的到期张数（差分估算/只读预览） */
    conflictCount: number;
    /** eligibleCount > cap，徽章显示 `${cap}+` */
    capped: boolean;
    /** 徽章展示数字（最多 cap） */
    badgeCount: number;
    /** 徽章展示文本：数字或 `${cap}+` */
    countLabel: string;
}

const nonNegInt = (n: unknown): number => {
    const v = Number(n);
    return Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;
};

export function normalizeDocMicroCount(eligibleTotal: unknown, conflictTotal: unknown = 0, cap: number = DOC_MICRO_COUNT_CAP): DocMicroCount {
    const safeCap = Math.max(1, Math.trunc(Number(cap) || DOC_MICRO_COUNT_CAP));
    const eligible = nonNegInt(eligibleTotal);
    const conflicts = nonNegInt(conflictTotal);
    const capped = eligible > safeCap;
    const badgeCount = Math.min(eligible, safeCap);
    return {
        eligibleCount: eligible,
        conflictCount: conflicts,
        capped,
        badgeCount,
        countLabel: capped ? `${safeCap}+` : String(badgeCount),
    };
}

export type DocMicroEntryReason =
    | "ok"
    | "disabled"
    | "v2-inactive"
    | "no-doc"
    | "encrypted"
    | "readonly"
    | "main-active";

export interface DocMicroEntryInput {
    enabled: boolean;
    v2Active: boolean;
    hasActiveDoc: boolean;
    encrypted: boolean;
    readOnly: boolean;
    mainSessionActive: boolean;
}

/**
 * 入口状态：
 * - 开关关/非 V2/无活动文档/加密/只读：不显示徽章、不可打开；
 * - 主复习正常会话进行中：徽章仍显示（D2 提示「主复习进行中」），但点击拦截不可打开；
 * - 其余显示徽章且可打开。
 */
export function resolveDocMicroEntryState(input: DocMicroEntryInput): { showBadge: boolean; canOpen: boolean; reason: DocMicroEntryReason } {
    if (!input.enabled) return { showBadge: false, canOpen: false, reason: "disabled" };
    if (!input.v2Active) return { showBadge: false, canOpen: false, reason: "v2-inactive" };
    if (!input.hasActiveDoc) return { showBadge: false, canOpen: false, reason: "no-doc" };
    if (input.encrypted) return { showBadge: false, canOpen: false, reason: "encrypted" };
    if (input.readOnly) return { showBadge: false, canOpen: false, reason: "readonly" };
    if (input.mainSessionActive) return { showBadge: true, canOpen: false, reason: "main-active" };
    return { showBadge: true, canOpen: true, reason: "ok" };
}

const predicate = (field: string, comparator: string, value: unknown) => ({
    operator: "predicate",
    field,
    comparator,
    value,
});

/**
 * 文档范围只读到期 QueryAST：rootID == docRootID AND 基础准入
 * （due <= now、非 editLater、非 suspended、非 buried、priority != paused）。
 * 与 R56 智能牌组基础准入同口径；不含任何 reviewSet/写操作。
 */
export function compileDocDueQuery(rootID: string, now: number = Date.now()): Record<string, unknown> {
    const rootId = String(rootID ?? "").trim();
    const children: Array<Record<string, unknown>> = [];
    if (rootId) children.push(predicate("rootID", "equal", rootId));
    const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    children.push(
        predicate("due", "lessOrEqual", ts),
        predicate("editLater", "equal", false),
        predicate("suspended", "equal", false),
        predicate("buried", "equal", false),
        predicate("priority", "notEqual", "paused"),
    );
    return {
        version: 1,
        root: children.length === 1 ? children[0] : { operator: "and", children },
    };
}

/** 过滤本场已评/已跳过的卡（队列顺序保持内核顺序）。 */
export function filterDocMicroQueue<T extends { cardID: string }>(
    cards: readonly T[],
    reviewedIDs: readonly string[] = [],
    skippedIDs: readonly string[] = [],
): T[] {
    const excluded = new Set([...reviewedIDs, ...skippedIDs].map((id) => String(id ?? "").trim()).filter(Boolean));
    return (cards || []).filter((card) => card && card.cardID && !excluded.has(String(card.cardID)));
}

export type DocMicroPhase =
    | "loading"
    | "question"
    | "revealed"
    | "submitting"
    | "done"
    | "empty"
    | "conflict"
    | "blocked"
    | "error"
    | "closed";

export type DocMicroEvent =
    | "loaded"
    | "empty"
    | "conflict"
    | "blocked"
    | "error"
    | "reveal"
    | "rate"
    | "rated"
    | "next"
    | "done"
    | "retry"
    | "close";

/** 纯状态机：非法转移保持原相（组件层只做额外 UI 标志如 showAnswer/errorMsg）。 */
export function transitionDocMicroPhase(phase: DocMicroPhase, event: DocMicroEvent): DocMicroPhase {
    switch (event) {
        case "loaded":
            return phase === "loading" || phase === "empty" || phase === "error" || phase === "blocked" ? "question" : phase;
        case "empty":
            return phase === "loading" || phase === "question" || phase === "error" ? "empty" : phase;
        case "conflict":
            return phase === "loading" || phase === "question" || phase === "error" ? "conflict" : phase;
        case "blocked":
            return phase === "loading" || phase === "error" ? "blocked" : phase;
        case "error":
            return phase === "loading" || phase === "question" || phase === "submitting" ? "error" : phase;
        case "reveal":
            return phase === "question" ? "revealed" : phase;
        case "rate":
            return phase === "revealed" ? "submitting" : phase;
        case "rated":
            return phase === "submitting" ? "question" : phase;
        case "next":
            return phase === "submitting" || phase === "question" || phase === "revealed" ? "question" : phase;
        case "done":
            return phase === "submitting" || phase === "question" || phase === "revealed" || phase === "loading" ? "done" : phase;
        case "retry":
            return phase === "loading" || phase === "error" || phase === "blocked" || phase === "empty" || phase === "conflict" ? "loading" : phase;
        case "close":
            return "closed";
        default:
            return phase;
    }
}

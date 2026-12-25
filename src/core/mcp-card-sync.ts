/**
 * MCP 写后刷新通知契约（内核 capability 广播 ↔ 前端监听）。
 *
 * 内核通过 `siyuan.rpc.broadcast(event, notice)` 向已连接的插件 RPC WebSocket 客户端推送通知；
 * 前端在插件 onload 时 `kernel.rpc.bind(event, handler)`，收到后统一失效到期缓存、刷新顶栏计数与
 * V2 块索引，并广播 `storesChanged` 让总览/管理器/学习页/统计页重读原生卡组与队列。
 *
 * 该模块零 DOM / 零 IO，可同时被内核 goja bundle 与浏览器前端复用。
 */

export const MCP_CARDS_CHANGED_EVENT = "siyuan-lv-cards.mcp-cards-changed";

export type McpCardsChangedAction = "create_card" | "rollback_create_card";

export interface McpCardsChangedNotice {
    schema: 1;
    source: "mcp";
    action: McpCardsChangedAction;
    cardIDs: string[];
    sourceIDs: string[];
    deckID: string;
    blockIDs: string[];
    docID?: string;
    changedAt: number;
}

export interface McpCardsChangedInput {
    action: McpCardsChangedAction;
    cardIDs?: readonly string[];
    sourceIDs?: readonly string[];
    deckID?: string;
    blockIDs?: readonly string[];
    docID?: string;
    changedAt?: number;
}

function cleanId(value: unknown, maxLength = 128): string {
    return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function cleanIdList(values: readonly unknown[] | undefined, maxItems = 20): string[] {
    const out: string[] = [];
    if (!Array.isArray(values)) return out;
    for (const raw of values) {
        const id = cleanId(raw);
        if (id && !out.includes(id)) out.push(id);
        if (out.length >= maxItems) break;
    }
    return out;
}

export function buildMcpCardsChangedNotice(input: McpCardsChangedInput): McpCardsChangedNotice {
    const changedAt = Number(input?.changedAt ?? Date.now());
    const docID = cleanId(input?.docID);
    return {
        schema: 1,
        source: "mcp",
        action: input?.action === "rollback_create_card" ? "rollback_create_card" : "create_card",
        cardIDs: cleanIdList(input?.cardIDs),
        sourceIDs: cleanIdList(input?.sourceIDs),
        deckID: cleanId(input?.deckID),
        blockIDs: cleanIdList(input?.blockIDs),
        ...(docID ? { docID } : {}),
        changedAt: Number.isFinite(changedAt) && changedAt > 0 ? Math.floor(changedAt) : Date.now(),
    };
}

function isStringArray(value: unknown, maxItems = 20): value is string[] {
    return Array.isArray(value)
        && value.length <= maxItems
        && value.every((item) => typeof item === "string" && item.length > 0 && item.length <= 128);
}

export function isMcpCardsChangedNotice(value: unknown): value is McpCardsChangedNotice {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const notice = value as Partial<McpCardsChangedNotice>;
    return notice.schema === 1
        && notice.source === "mcp"
        && (notice.action === "create_card" || notice.action === "rollback_create_card")
        && isStringArray(notice.cardIDs)
        && isStringArray(notice.sourceIDs)
        && typeof notice.deckID === "string"
        && notice.deckID.length <= 128
        && isStringArray(notice.blockIDs)
        && (notice.docID === undefined || (typeof notice.docID === "string" && notice.docID.length <= 128))
        && typeof notice.changedAt === "number"
        && Number.isFinite(notice.changedAt)
        && notice.changedAt > 0;
}

export interface McpCardsSyncDeps {
    getKernel?: () => any;
    invalidateDueCache: () => void;
    refreshDueBadge: () => void;
    refreshV2SourceIndexSoon?: () => Promise<void> | void;
    emitStoresChanged: () => void;
}

/**
 * 前端监听服务：收到有效 MCP 写后通知时刷新计数/缓存/V2 索引并通知页面重读。
 * 内核广播是旁路通知：任何依赖抛错都不得影响插件其余生命周期。
 */
export class McpCardsSyncService {
    private bound = false;

    constructor(private readonly deps: McpCardsSyncDeps) {}

    public get isBound(): boolean {
        return this.bound;
    }

    public onCardsChanged = (notice: unknown): void => {
        if (!isMcpCardsChangedNotice(notice)) return;
        try { this.deps.invalidateDueCache(); } catch { /* ignore */ }
        try { this.deps.refreshDueBadge(); } catch { /* ignore */ }
        try {
            const pending = this.deps.refreshV2SourceIndexSoon?.();
            if (pending && typeof (pending as Promise<void>).catch === "function") {
                void (pending as Promise<void>).catch(() => undefined);
            }
        } catch { /* ignore */ }
        try { this.deps.emitStoresChanged(); } catch { /* ignore */ }
    };

    public bind(): void {
        if (this.bound) return;
        try {
            const rpc = this.deps.getKernel?.()?.rpc;
            if (rpc && typeof rpc.bind === "function") {
                rpc.bind(MCP_CARDS_CHANGED_EVENT, this.onCardsChanged);
                this.bound = true;
            }
        } catch {
            this.bound = false;
        }
    }

    public unbind(): void {
        try {
            const rpc = this.deps.getKernel?.()?.rpc;
            if (rpc && typeof rpc.unbind === "function") {
                rpc.unbind(MCP_CARDS_CHANGED_EVENT, this.onCardsChanged);
            }
        } catch { /* ignore */ }
        this.bound = false;
    }
}

export function createMcpCardsSyncService(deps: McpCardsSyncDeps): McpCardsSyncService {
    return new McpCardsSyncService(deps);
}

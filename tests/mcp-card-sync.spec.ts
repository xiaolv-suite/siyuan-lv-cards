import { describe, expect, it, vi } from "vitest";
import {
    MCP_CARDS_CHANGED_EVENT,
    McpCardsSyncService,
    buildMcpCardsChangedNotice,
    createMcpCardsSyncService,
    isMcpCardsChangedNotice,
} from "../src/core/mcp-card-sync";

describe("MCP 写后刷新通知契约", () => {
    it("builds and validates a bounded notice without tokens/secrets", () => {
        const notice = buildMcpCardsChangedNotice({
            action: "create_card",
            cardIDs: ["card-1", "card-1", "card-2", ""],
            sourceIDs: ["src-1"],
            deckID: "deck-1",
            blockIDs: ["blk-1"],
            docID: "doc-1",
            changedAt: 1700000000000,
        });
        expect(notice).toEqual({
            schema: 1,
            source: "mcp",
            action: "create_card",
            cardIDs: ["card-1", "card-2"],
            sourceIDs: ["src-1"],
            deckID: "deck-1",
            blockIDs: ["blk-1"],
            docID: "doc-1",
            changedAt: 1700000000000,
        });
        expect(isMcpCardsChangedNotice(notice)).toBe(true);
        expect(isMcpCardsChangedNotice(buildMcpCardsChangedNotice({ action: "rollback_create_card", cardIDs: ["card-1"], deckID: "deck-1" }))).toBe(true);
        expect(JSON.stringify(notice)).not.toMatch(/token|secret|authorization/i);
    });

    it("rejects malformed notices", () => {
        expect(isMcpCardsChangedNotice(null)).toBe(false);
        expect(isMcpCardsChangedNotice({})).toBe(false);
        expect(isMcpCardsChangedNotice({ schema: 2, source: "mcp", action: "create_card", cardIDs: [], sourceIDs: [], deckID: "", blockIDs: [], changedAt: 1 })).toBe(false);
        expect(isMcpCardsChangedNotice({ schema: 1, source: "other", action: "create_card", cardIDs: [], sourceIDs: [], deckID: "", blockIDs: [], changedAt: 1 })).toBe(false);
        expect(isMcpCardsChangedNotice({ schema: 1, source: "mcp", action: "delete_everything", cardIDs: [], sourceIDs: [], deckID: "", blockIDs: [], changedAt: 1 })).toBe(false);
        expect(isMcpCardsChangedNotice({ schema: 1, source: "mcp", action: "create_card", cardIDs: ["x".repeat(129)], sourceIDs: [], deckID: "", blockIDs: [], changedAt: 1 })).toBe(false);
        expect(isMcpCardsChangedNotice({ schema: 1, source: "mcp", action: "create_card", cardIDs: [], sourceIDs: [], deckID: "", blockIDs: [], changedAt: 0 })).toBe(false);
    });

    it("binds/unbinds the frontend listener once and refreshes cache, badge, index and pages on notice", () => {
        const handlers = new Map<string, (...args: any[]) => any>();
        const kernel = {
            rpc: {
                bind: vi.fn((event: string, handler: (...args: any[]) => any) => handlers.set(event, handler)),
                unbind: vi.fn((event: string) => handlers.delete(event)),
            },
        };
        const invalidateDueCache = vi.fn();
        const refreshDueBadge = vi.fn();
        const refreshV2SourceIndexSoon = vi.fn(async () => undefined);
        const pageReload = vi.fn();
        const emitStoresChanged = vi.fn(() => pageReload()); // 模拟 dashboard/manager 的 onStoresChanged → refresh
        const service = new McpCardsSyncService({
            getKernel: () => kernel,
            invalidateDueCache,
            refreshDueBadge,
            refreshV2SourceIndexSoon,
            emitStoresChanged,
        });

        expect(service.isBound).toBe(false);
        service.bind();
        service.bind();
        expect(service.isBound).toBe(true);
        expect(kernel.rpc.bind).toHaveBeenCalledTimes(1);
        expect(kernel.rpc.bind).toHaveBeenCalledWith(MCP_CARDS_CHANGED_EVENT, service.onCardsChanged);
        expect(handlers.has(MCP_CARDS_CHANGED_EVENT)).toBe(true);

        const notice = buildMcpCardsChangedNotice({
            action: "create_card",
            cardIDs: ["card-1"],
            sourceIDs: ["src-1"],
            deckID: "deck-1",
            blockIDs: ["blk-1"],
        });
        handlers.get(MCP_CARDS_CHANGED_EVENT)!(notice);
        expect(invalidateDueCache).toHaveBeenCalledTimes(1);
        expect(refreshDueBadge).toHaveBeenCalledTimes(1);
        expect(refreshV2SourceIndexSoon).toHaveBeenCalledTimes(1);
        expect(emitStoresChanged).toHaveBeenCalledTimes(1);
        expect(pageReload).toHaveBeenCalledTimes(1);

        service.unbind();
        expect(service.isBound).toBe(false);
        expect(kernel.rpc.unbind).toHaveBeenCalledWith(MCP_CARDS_CHANGED_EVENT, service.onCardsChanged);
        expect(handlers.has(MCP_CARDS_CHANGED_EVENT)).toBe(false);
    });

    it("ignores invalid notices and contains dependency failures", () => {
        const invalidateDueCache = vi.fn(() => { throw new Error("cache failed"); });
        const refreshDueBadge = vi.fn();
        const refreshV2SourceIndexSoon = vi.fn(async () => { throw new Error("index failed"); });
        const emitStoresChanged = vi.fn();
        const service = createMcpCardsSyncService({
            invalidateDueCache,
            refreshDueBadge,
            refreshV2SourceIndexSoon,
            emitStoresChanged,
        });
        service.onCardsChanged({ schema: 1, source: "mcp", action: "create_card" });
        expect(invalidateDueCache).not.toHaveBeenCalled();
        expect(refreshDueBadge).not.toHaveBeenCalled();
        expect(emitStoresChanged).not.toHaveBeenCalled();

        service.onCardsChanged(buildMcpCardsChangedNotice({ action: "rollback_create_card", cardIDs: ["card-1"], deckID: "deck-1" }));
        expect(invalidateDueCache).toHaveBeenCalledTimes(1);
        expect(refreshDueBadge).toHaveBeenCalledTimes(1);
        expect(refreshV2SourceIndexSoon).toHaveBeenCalledTimes(1);
        expect(emitStoresChanged).toHaveBeenCalledTimes(1);
    });

    it("bind tolerates missing kernel.rpc", () => {
        const service = createMcpCardsSyncService({
            getKernel: () => ({}),
            invalidateDueCache: vi.fn(),
            refreshDueBadge: vi.fn(),
            emitStoresChanged: vi.fn(),
        });
        expect(() => service.bind()).not.toThrow();
        expect(service.isBound).toBe(false);
        expect(() => service.unbind()).not.toThrow();
    });
});

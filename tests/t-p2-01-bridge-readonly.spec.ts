import { describe, expect, it, vi } from "vitest";
import {
    bridgeFrontExcerpt,
    endBridgeSession,
    getBridgeSessionResult,
    mapBridgeCardsResult,
    normalizeBridgeCardsQuery,
    queryBridgeCards,
    recordBridgeSessionRating,
    recordBridgeSessionStart,
    setupBridgeRead,
} from "../src/core/bridge-read-service";
import { SessionResultLedger } from "../src/core/session-result-ledger";

describe("T-P2-01 / T-NC-01 公开只读桥支撑", () => {
    it("SessionResultLedger 按会话累计四档计数与时长，非法输入忽略且容量有界", () => {
        const ledger = new SessionResultLedger();
        ledger.recordStart("s-1", 1_000);
        ledger.recordRating("s-1", 1, 1_500);
        ledger.recordRating("s-1", 2, 2_000);
        ledger.recordRating("s-1", 3, 2_500);
        ledger.recordRating("s-1", 4, 3_000);
        ledger.recordRating("s-1", 9, 3_100);
        ledger.recordRating("s-1", 3.5, 3_100);
        expect(ledger.get("s-1")).toEqual({
            sessionID: "s-1",
            reviewed: 4,
            again: 1,
            hard: 1,
            good: 1,
            easy: 1,
            durationMs: 2_000,
        });
        const ended = ledger.recordEnd("s-1", 6_000);
        expect(ended?.durationMs).toBe(5_000);
        expect(ledger.get("s-1")?.reviewed).toBe(4);

        expect(ledger.recordEnd("")).toBeNull();
        expect(ledger.get("missing")).toBeNull();
        // 未开始直接评分也能建立会话（只有评分无 session-started 的兜底）
        ledger.recordRating("s-auto", 3, 10_000);
        expect(ledger.get("s-auto")).toMatchObject({ reviewed: 1, good: 1, durationMs: 0 });

        for (let i = 0; i < 80; i++) ledger.recordStart(`cap-${i}`, 1_000 + i);
        expect(ledger.get("cap-0")).toBeNull();
        expect(ledger.get("cap-79")).not.toBeNull();
    });

    it("normalizeBridgeCardsQuery 默认值、上限与错误码", () => {
        expect(normalizeBridgeCardsQuery(undefined)).toEqual({
            docID: "",
            tagID: "",
            status: undefined,
            page: 1,
            pageSize: 20,
        });
        expect(normalizeBridgeCardsQuery({
            docID: " doc-1 ",
            tagID: "tag-1",
            status: "review",
            page: 2,
            pageSize: 100,
        })).toEqual({
            docID: "doc-1",
            tagID: "tag-1",
            status: "review",
            page: 2,
            pageSize: 100,
        });
        const invalidCases: Array<[unknown, string]> = [
            [[], "invalid-argument"],
            [{ page: 0 }, "invalid-argument"],
            [{ page: 1.5 }, "invalid-argument"],
            [{ pageSize: 0 }, "invalid-argument"],
            [{ pageSize: 101 }, "invalid-argument"],
            [{ status: "due" }, "invalid-argument"],
            [{ docID: 123 }, "invalid-argument"],
            [{ tagID: {} }, "invalid-argument"],
        ];
        for (const [input, code] of invalidCases) {
            let caught: any = null;
            try {
                normalizeBridgeCardsQuery(input);
            } catch (error) {
                caught = error;
            }
            expect(caught?.bridgeCode).toBe(code);
        }
    });

    it("mapBridgeCardsResult 只输出 id/front/state/due 最小字段并转义摘要", () => {
        const result = mapBridgeCardsResult({
            cards: [
                {
                    card: { id: "card-1", variantData: { front: "==关键== <b>题干</b>\n补充" } },
                    reviewState: { state: "review", due: 123456, suspended: false },
                },
                {
                    card: { id: "card-2", variantData: { question: "**问题**" } },
                    reviewState: { state: "learning", due: 10, suspended: true },
                },
                {
                    card: { id: "card-3" },
                    preview: "预览文本",
                    reviewState: { state: "relearning", due: "bad", suspended: false },
                },
                {
                    card: { id: "card-4" },
                    sourceTitle: "来源标题",
                    reviewState: { state: "new", due: 999, suspended: false },
                },
            ],
            total: 9,
        }, 2, 2);
        expect(result.page).toBe(2);
        expect(result.pageSize).toBe(2);
        expect(result.total).toBe(9);
        expect(result.hasMore).toBe(true);
        expect(result.items).toEqual([
            { id: "card-1", front: "关键 题干 补充", state: "review", due: 123456 },
            { id: "card-2", front: "问题", state: "suspended", due: 10 },
            { id: "card-3", front: "预览文本", state: "relearning", due: null },
            { id: "card-4", front: "来源标题", state: "new", due: 999 },
        ]);
        for (const item of result.items) {
            expect(Object.keys(item).sort()).toEqual(["due", "front", "id", "state"]);
        }
        expect(bridgeFrontExcerpt("a".repeat(300))).toHaveLength(120);
    });

    it("queryBridgeCards 构造原生 queryCards 只读 AST 与分页参数", async () => {
        const queryImpl = vi.fn(async () => ({
            cards: [
                {
                    card: { id: "c-1", variantData: { front: "Native front" } },
                    reviewState: { state: "review", due: 42, suspended: false },
                },
            ],
            total: 1,
        }));
        const res = await queryBridgeCards("Active", { docID: "doc-9", tagID: "tag-x", status: "review", page: 1, pageSize: 10 }, queryImpl as any);
        expect(res).toEqual({
            items: [{ id: "c-1", front: "Native front", state: "review", due: 42 }],
            total: 1,
            page: 1,
            pageSize: 10,
            hasMore: false,
        });
        expect(queryImpl).toHaveBeenCalledTimes(1);
        const [payload, options] = queryImpl.mock.calls[0] as any[];
        expect(payload.query).toEqual({
            version: 1,
            root: {
                operator: "and",
                children: [
                    { operator: "predicate", field: "rootID", comparator: "equal", value: "doc-9" },
                    { operator: "predicate", field: "tagID", comparator: "equal", value: "tag-x" },
                    { operator: "predicate", field: "reviewState", comparator: "equal", value: "review" },
                ],
            },
        });
        expect(payload.options).toMatchObject({
            includeInactive: false,
            includeConflicts: true,
            groupBySource: false,
            limit: 10,
            offset: 0,
        });
        expect(options).toEqual({ latestKey: "bridge:query-cards" });
    });

    it("queryBridgeCards 非 V2 Active 返回空结果且不查询内核；挂起筛选用 suspended 谓词", async () => {
        const queryImpl = vi.fn(async () => ({ cards: [], total: 0 }));
        const idle = await queryBridgeCards("Legacy", { page: 1, pageSize: 5 }, queryImpl as any);
        expect(idle).toEqual({ items: [], total: 0, page: 1, pageSize: 5, hasMore: false });
        expect(queryImpl).not.toHaveBeenCalled();

        await queryBridgeCards("Active", { status: "suspended" }, queryImpl as any);
        const [payload] = queryImpl.mock.calls[0] as any[];
        expect(payload.query.root).toEqual({ operator: "predicate", field: "suspended", comparator: "equal", value: true });
    });

    it("bridge-read chunk 会话记录与 session-ended 广播", () => {
        const dispatchSpy = vi.spyOn(window, "dispatchEvent");
        try {
            recordBridgeSessionStart("sess-chunk-1", 10_000);
            recordBridgeSessionRating("sess-chunk-1", 1, 10_500);
            recordBridgeSessionRating("sess-chunk-1", 4, 11_000);
            expect(getBridgeSessionResult("sess-chunk-1")).toEqual({
                sessionID: "sess-chunk-1",
                reviewed: 2,
                again: 1,
                hard: 0,
                good: 0,
                easy: 1,
                durationMs: 1_000,
            });
            expect(endBridgeSession("sess-chunk-1", "native", 13_000)).toMatchObject({ reviewed: 2, durationMs: 3_000 });
            expect(endBridgeSession("", "plugin")).toBeNull();
            const ended = dispatchSpy.mock.calls.find((call) => (call[0] as CustomEvent).type === "lv-cards:session-ended")?.[0] as CustomEvent;
            expect(ended).toBeDefined();
            expect(ended.detail).toMatchObject({
                plugin: "lv-cards",
                v: 1,
                sessionID: "sess-chunk-1",
                reviewed: 2,
                again: 1,
                hard: 0,
                good: 0,
                easy: 1,
                durationMs: 3_000,
                source: "native",
            });
        } finally {
            dispatchSpy.mockRestore();
        }
    });

    it("bridge-read lazy chunk 按 __lvChunks 命名空间键注册导出", async () => {
        delete (window as any).__lvChunks?.["siyuan-lv-cards:bridge-read"];
        await import("../src/chunks/bridge-read");
        const mod = (window as any).__lvChunks?.["siyuan-lv-cards:bridge-read"];
        expect(typeof mod?.queryBridgeCards).toBe("function");
        expect(typeof mod?.recordBridgeSessionStart).toBe("function");
        expect(typeof mod?.getBridgeSessionResult).toBe("function");
        expect(typeof mod?.setupBridgeRead).toBe("function");
    });

    it("setupBridgeRead 订阅 reviewed/stores-changed/cards-created 并派发 cards-changed，注销后停止；会话结果落 session-results.json 缓存", () => {
        const handlers = new Map<string, Function[]>();
        let dispose: Function | null = null;
        const save = vi.fn(async () => undefined);
        const fakePlugin = {
            eventBus: {
                on: (name: string, fn: Function) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
                off: (name: string, fn: Function) => handlers.set(name, (handlers.get(name) ?? []).filter((f) => f !== fn)),
            },
            storageCoordinator: { save },
            disposerRegistry: { register: (fn: Function) => { dispose = fn; } },
        };
        const dispatchSpy = vi.spyOn(window, "dispatchEvent");
        try {
            const off = setupBridgeRead(fakePlugin);
            expect(typeof off).toBe("function");
            expect(handlers.get("lv-cards:reviewed")).toHaveLength(1);
            expect(handlers.get("lv-cards:stores-changed")).toHaveLength(1);
            expect(handlers.get("lv-cards:cards-created")).toHaveLength(1);
            for (const fn of handlers.get("lv-cards:reviewed") ?? []) fn({});
            const changed = dispatchSpy.mock.calls.find((call) => (call[0] as CustomEvent).type === "lv-cards:cards-changed")?.[0] as CustomEvent;
            expect(changed?.detail).toMatchObject({ plugin: "lv-cards", v: 1, reason: "stores-changed", source: "plugin" });
            recordBridgeSessionStart("sess-persist", 20_000);
            recordBridgeSessionRating("sess-persist", 2, 21_000);
            endBridgeSession("sess-persist", "plugin", 23_000);
            expect(save).toHaveBeenCalled();
            const [key, payload] = save.mock.calls.at(-1) as any[];
            expect(key).toBe("session-results.json");
            expect(payload.version).toBe(1);
            expect(payload.sessions.find((s: any) => s.sessionID === "sess-persist")).toMatchObject({
                reviewed: 1,
                hard: 1,
                durationMs: 3_000,
            });
            off();
            expect(handlers.get("lv-cards:reviewed")).toHaveLength(0);
            expect(typeof dispose).toBe("function");
        } finally {
            dispatchSpy.mockRestore();
        }
    });
});

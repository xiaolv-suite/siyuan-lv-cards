/**
 * 12.41 Phase 1 · 闪卡 V2 读路径统一探针与 summarizeReviewSets 聚合回归。
 * 覆盖：V2 类型矩阵（quick/multi-block/occlusion/conflict）、分页边界、includeConflicts 计数、
 * 3.8.x/Legacy/Unknown 0 次 V2 请求、V2 404 回退 riff、fallbackOnEmpty、聚合分片与冲突 included 兜底。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import * as riffApi from "../src/api/riff";
import {
    probeCardsByBlocks,
    probeV2CardsByBlocks,
    summarizeReviewSetsAggregate,
} from "../src/api/v2-adapter";
import { checkDuplicateCards } from "../src/core/card-operations";

type Captured = { url: string; payload: any };

const NOW = 1_800_000_000_000;
const B = {
    quick: "20261201000001-quick01",
    multi1: "20261201000002-multi01",
    multi2: "20261201000003-multi02",
    occ: "20261201000004-occ0001",
    conf: "20261201000005-conf001",
    prim: "20261201000006-prim001",
    primRef: "20261201000007-primref",
};

function fixtureCards(now = NOW) {
    return [
        {
            card: { id: "c-quick", sourceID: "src-quick", flag: 2 },
            sourceType: "quick",
            sourceBlockID: B.quick,
            reviewState: { cardID: "c-quick", state: "review", due: now - 60_000, suspended: false, stateRevisionID: "sr-quick" },
            reviewSetIDs: ["rs-a"],
        },
        {
            card: { id: "c-multi", sourceID: "src-multi" },
            sourceType: "multi-block",
            sourceBlockID: B.multi1,
            references: [
                { entityID: B.multi1, entityType: "block", role: "question" },
                { entityID: B.multi2, entityType: "block", role: "cloze" },
            ],
            reviewState: { cardID: "c-multi", state: "learning", due: now - 10_000, suspended: false, stateRevisionID: "sr-multi" },
            reviewSetIDs: ["rs-a", "rs-b"],
        },
        {
            card: { id: "c-occ", sourceID: "src-occ" },
            sourceType: "occlusion",
            sourceBlockID: B.occ,
            reviewState: { cardID: "c-occ", state: "new", due: now, suspended: false, stateRevisionID: "sr-occ" },
            reviewSetIDs: ["rs-b"],
        },
        {
            card: { id: "c-conf", sourceID: "src-conf" },
            sourceType: "block",
            sourceBlockID: B.conf,
            hasUnresolvedConflict: true,
            reviewState: { cardID: "c-conf", state: "review", due: now - 5_000, suspended: false, stateRevisionID: "sr-conf" },
            reviewSetIDs: ["rs-a"],
        },
        {
            card: { id: "c-prim", sourceID: "src-prim" },
            sourceType: "cloze",
            sourceBlockID: B.prim,
            primaryRefID: B.primRef,
            reviewState: { cardID: "c-prim", state: "review", due: now + 3600_000, suspended: true, stateRevisionID: "sr-prim" },
            reviewSetIDs: ["rs-a"],
        },
    ];
}

function cardMatchesField(raw: any, field: string, values: string[]): boolean {
    const set = new Set(values);
    if (field === "primaryBlockID") {
        return set.has(String(raw.primaryRefID ?? raw.card?.primaryBlockID ?? ""));
    }
    if (set.has(String(raw.sourceBlockID ?? ""))) return true;
    if (set.has(String(raw.card?.blockID ?? raw.blockID ?? ""))) return true;
    const refs = Array.isArray(raw.references) ? raw.references : [];
    return refs.some((ref: any) => set.has(String(ref?.entityID ?? "")));
}

function installKernelMock(captured: Captured[], opts: { ignoreOffset?: boolean; queryMode?: "ok" | "404" | "throw" | "empty"; riffBlocks?: (ids: string[]) => any[] } = {}) {
    const cards = fixtureCards();
    const riffCalls: string[][] = [];
    vi.spyOn(riffApi, "getRiffCardsByBlockIDs").mockImplementation(async (ids: string[]) => {
        const clean = (Array.isArray(ids) ? ids : []).map(String);
        riffCalls.push(clean);
        if (opts.riffBlocks) {
            return { blocks: opts.riffBlocks(clean) } as any;
        }
        return {
            blocks: clean.map(id => ({
                id,
                ial: 'custom-riff-decks="legacy-deck-1"',
                deckID: "legacy-deck-1",
                riffCard: { id: `riff-${id}`, cardID: `riff-${id}`, deckIDs: ["legacy-deck-1"], deckID: "legacy-deck-1" },
            })),
        } as any;
    });
    vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
        captured.push({ url, payload });
        if (url === "/api/riff/getRiffCardsByBlockIDs") {
            return { code: 0, data: { blocks: [] } } as any;
        }
        if (url === "/api/flashcard/queryCards") {
            if (opts.queryMode === "throw") throw new Error("network down");
            if (opts.queryMode === "404") return { code: 404, msg: "not found", data: null } as any;
            if (opts.queryMode === "empty") return { code: 0, data: { cards: [], total: 0 } } as any;
            const options = payload?.options ?? {};
            const root = payload?.query?.root ?? {};
            const field = String(root.field ?? "");
            const values: string[] = Array.isArray(root.value) ? root.value.map(String) : [String(root.value ?? "")];
            let rows = cards.filter(raw => cardMatchesField(raw, field, values));
            if (options.includeConflicts !== true) {
                rows = rows.filter(raw => !raw.hasUnresolvedConflict);
            }
            const total = rows.length;
            const offset = opts.ignoreOffset ? 0 : Math.max(0, Number(options.offset ?? 0));
            const limit = Math.max(1, Number(options.limit ?? 20));
            return { code: 0, data: { cards: rows.slice(offset, offset + limit), total } } as any;
        }
        if (url === "/api/flashcard/summarizeReviewSets") {
            const ids: string[] = Array.isArray(payload?.reviewSetIDs) ? payload.reviewSetIDs.map(String) : [];
            const summaries: Record<string, any> = {};
            for (const id of ids) {
                if (id === "rs-conflict-zero") {
                    summaries[id] = { reviewSetID: id, cards: 0, due: 2, included: 5, excluded: 1 };
                } else if (id.startsWith("rs-fail")) {
                    throw new Error("summarize exploded");
                } else {
                    summaries[id] = { reviewSetID: id, cards: 2, due: 1, included: 2, excluded: 0 };
                }
            }
            return { code: 0, data: { summaries } } as any;
        }
        return { code: 0, data: {} } as any;
    });
    return { riffCalls };
}

beforeEach(() => {
    vi.restoreAllMocks();
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("12.41 Phase 1 · probeV2CardsByBlocks 类型矩阵/分页/冲突", () => {
    it("返回 cardID/sourceID/sourceType/reviewSetIDs/stateRevisionID，并按多块引用聚合 byBlock", async () => {
        const captured: Captured[] = [];
        installKernelMock(captured);
        const res = await probeV2CardsByBlocks(Object.values(B), { now: NOW, pageSize: 2 });

        expect(res.readable).toBe(true);
        expect(res.complete).toBe(true);
        expect(res.includeConflicts).toBe(true);
        expect(res.cards).toHaveLength(5);
        const byID = new Map(res.cards.map(c => [c.cardID, c]));
        expect(byID.get("c-quick")).toMatchObject({
            sourceID: "src-quick",
            sourceType: "quick",
            reviewSetIDs: ["rs-a"],
            stateRevisionID: "sr-quick",
        });
        expect(byID.get("c-occ")).toMatchObject({ sourceType: "occlusion", reviewSetIDs: ["rs-b"], stateRevisionID: "sr-occ" });
        expect(byID.get("c-conf")).toMatchObject({ conflict: true, stateRevisionID: "sr-conf" });
        expect(byID.get("c-prim")).toMatchObject({ primaryBlockID: B.primRef, sourceType: "cloze", suspended: true });
        expect(res.byBlock.get(B.multi1)?.map(c => c.cardID)).toEqual(["c-multi"]);
        expect(res.byBlock.get(B.multi2)?.map(c => c.cardID)).toEqual(["c-multi"]);
        expect(res.byBlock.get(B.quick)?.map(c => c.cardID)).toEqual(["c-quick"]);

        const queries = captured.filter(c => c.url === "/api/flashcard/queryCards");
        expect(queries.length).toBeGreaterThanOrEqual(3);
        expect(queries.every(c => c.payload?.options?.includeConflicts === true)).toBe(true);
        expect(queries.every(c => c.payload?.options?.limit === 2)).toBe(true);
        expect(queries.map(c => c.payload.query.root.field)).toContain("blockID");
        expect(queries.map(c => c.payload.query.root.field)).toContain("primaryBlockID");
        expect(queries.map(c => c.payload.query.root.comparator)).toContain("in");
        expect(queries.some(c => c.payload.options.offset > 0), "分页边界：应翻页取完").toBe(true);
    });

    it("includeConflicts:false 时冲突卡不返回（计数少 1）且查询显式携带 false", async () => {
        const captured: Captured[] = [];
        installKernelMock(captured);
        const res = await probeV2CardsByBlocks([B.conf, B.quick], { now: NOW, includeConflicts: false });
        expect(res.cards.map(c => c.cardID)).toEqual(["c-quick"]);
        expect(res.byBlock.has(B.conf)).toBe(false);
        expect(captured.filter(c => c.url === "/api/flashcard/queryCards").every(c => c.payload.options.includeConflicts === false)).toBe(true);
    });

    it("内核忽略 offset 时首尾签名防死循环：仍返回且请求次数有界", async () => {
        const captured: Captured[] = [];
        installKernelMock(captured, { ignoreOffset: true });
        const res = await probeV2CardsByBlocks([B.quick, B.multi1, B.occ], { now: NOW, pageSize: 2 });
        expect(res.cards.length).toBeGreaterThan(0);
        expect(captured.filter(c => c.url === "/api/flashcard/queryCards").length).toBeLessThanOrEqual(4);
    });

    it("分页上限耗尽：complete=false 且保留已取到的 partial 结果", async () => {
        const captured: Captured[] = [];
        installKernelMock(captured);
        const res = await probeV2CardsByBlocks(Object.values(B), { now: NOW, pageSize: 2, maxPages: 1 });
        expect(res.readable).toBe(true);
        expect(res.complete).toBe(false);
        expect(res.cards.length).toBeGreaterThan(0);

        // 双轨层：riff 回退为空时仍保留 partial V2 结果（degraded=true，track=v2）
        const captured2: Captured[] = [];
        const { riffCalls } = installKernelMock(captured2);
        const dual = await probeCardsByBlocks(Object.values(B), { v2State: "Active", now: NOW, pageSize: 2, maxPages: 1 });
        expect(riffCalls.length).toBeGreaterThan(0);
        expect(dual.track).toBe("v2");
        expect(dual.degraded).toBe(true);
        expect(dual.cards.length).toBeGreaterThan(0);
        expect(dual.byBlock.get(B.quick)?.some(c => c.cardID === "c-quick")).toBe(true);
    });

    it("部分字段失败：保留已成功的 V2 字段命中；riff 为空或抛错时不丢弃 partial V2 结果", async () => {
        for (const riffMode of ["empty", "throw"] as const) {
            const captured: Captured[] = [];
            const queryMock = vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
                captured.push({ url, payload });
                if (url !== "/api/flashcard/queryCards") return { code: 0, data: {} } as any;
                const field = payload?.query?.root?.field;
                if (field === "primaryBlockID") throw new Error("primary probe failed");
                return {
                    code: 0,
                    data: {
                        total: 1,
                        cards: [{
                            card: { id: "c-partial", sourceID: "src-partial" },
                            sourceType: "quick",
                            sourceBlockID: B.quick,
                            reviewSetIDs: ["rs-a"],
                            reviewState: { state: "review", stateRevisionID: "sr-partial" },
                        }],
                    },
                } as any;
            });
            expect(queryMock).toBeTruthy();
            const riffSpy = vi.spyOn(riffApi, "getRiffCardsByBlockIDs").mockImplementation(async () => {
                if (riffMode === "throw") throw new Error("riff down");
                return { blocks: [] } as any;
            });
            expect(riffSpy).toBeTruthy();
            const res = await probeCardsByBlocks([B.quick], { v2State: "Active", now: NOW });
            expect(res.track, riffMode).toBe("v2");
            expect(res.readable, riffMode).toBe(true);
            expect(res.degraded, riffMode).toBe(true);
            expect(res.byBlock.get(B.quick)?.map(c => c.cardID), riffMode).toEqual(["c-partial"]);
            expect(res.cards[0]?.stateRevisionID, riffMode).toBe("sr-partial");
        }
    });
});

describe("12.41 Phase 1 · probeCardsByBlocks 双轨与 3.8.x/404 回退", () => {
    it.each(["Legacy", "Unknown", null, undefined] as const)("状态 %s：0 次 V2 请求，直接走 riff 并映射 reviewSetIDs", async (state) => {
        const captured: Captured[] = [];
        const { riffCalls } = installKernelMock(captured);
        const res = await probeCardsByBlocks([B.quick, B.occ], { v2State: state });
        expect(res.track).toBe("riff");
        expect(res.degraded).toBe(false);
        expect(captured.some(c => c.url.startsWith("/api/flashcard/"))).toBe(false);
        expect(riffCalls).toEqual([[B.quick, B.occ]]);
        expect(res.byBlock.get(B.quick)?.[0]).toMatchObject({
            cardID: B.quick,
            origin: "riff",
            reviewSetIDs: ["legacy-deck-1"],
            hasCardRecord: true,
        });
        expect(res.byBlock.get(B.occ)).toHaveLength(1);
    });

    it("Active：只走 queryCards，不回退 riff；不用时结果不缓存（写入后立即可见）", async () => {
        const captured: Captured[] = [];
        const { riffCalls } = installKernelMock(captured);
        const first = await probeCardsByBlocks([B.quick], { v2State: "Active", now: NOW });
        expect(first.track).toBe("v2");
        expect(first.cards[0]?.cardID).toBe("c-quick");
        expect(riffCalls).toHaveLength(0);
        expect(captured.every(c => c.url !== "/api/riff/getRiffCardsByBlockIDs")).toBe(true);

        // 再次查询仍发起新请求（无陈旧缓存）；返回同样的卡
        const before = captured.filter(c => c.url === "/api/flashcard/queryCards").length;
        const second = await probeCardsByBlocks([B.quick], { v2State: "Active", now: NOW });
        expect(second.cards[0]?.cardID).toBe("c-quick");
        expect(captured.filter(c => c.url === "/api/flashcard/queryCards").length).toBeGreaterThan(before);
    });

    it("Active 但 queryCards 404/抛错：回退 riff 并标记 degraded", async () => {
        for (const mode of ["404", "throw"] as const) {
            const captured: Captured[] = [];
            const { riffCalls } = installKernelMock(captured, { queryMode: mode });
            const res = await probeCardsByBlocks([B.quick], { v2State: "Active" });
            expect(res.track, mode).toBe("riff");
            expect(res.degraded, mode).toBe(true);
            expect(riffCalls, mode).toEqual([[B.quick]]);
            expect(res.byBlock.get(B.quick)?.[0]?.cardID, mode).toBe(B.quick);
        }
    });

    it("fallbackOnEmpty：V2 可读但 0 命中时按调用口径回落 riff / 不回落", async () => {
        const captured: Captured[] = [];
        const { riffCalls } = installKernelMock(captured, { queryMode: "empty" });
        const noFallback = await probeCardsByBlocks([B.quick], { v2State: "Active" });
        expect(noFallback.track).toBe("v2");
        expect(noFallback.cards).toHaveLength(0);
        expect(riffCalls).toHaveLength(0);

        const withFallback = await probeCardsByBlocks([B.quick], { v2State: "Active", fallbackOnEmpty: true });
        expect(withFallback.track).toBe("riff");
        expect(withFallback.degraded).toBe(false);
        expect(withFallback.cards[0]?.cardID).toBe(B.quick);
        expect(riffCalls).toEqual([[B.quick]]);
    });

    it("checkDuplicateCards 双轨：Active 冲突卡计入且不调用 riff；旧轨保持 riff 计数", async () => {
        const captured: Captured[] = [];
        const { riffCalls } = installKernelMock(captured);
        await expect(checkDuplicateCards([B.conf, B.quick, B.occ], "Active")).resolves.toBe(3);
        expect(riffCalls).toHaveLength(0);

        const legacyCaptured: Captured[] = [];
        const legacy = installKernelMock(legacyCaptured);
        await expect(checkDuplicateCards([B.quick, B.occ], "Legacy")).resolves.toBe(2);
        expect(legacy.riffCalls).toEqual([[B.quick, B.occ]]);
        expect(legacyCaptured.some(c => c.url.startsWith("/api/flashcard/"))).toBe(false);
    });
});

describe("12.41 Phase 1 · summarizeReviewSetsAggregate 聚合", () => {
    it("分片请求（100/片）+ 冲突卡 cards=0 用 included-excluded 兜底 + 汇总 total", async () => {
        const captured: Captured[] = [];
        installKernelMock(captured);
        const ids = ["rs-conflict-zero", ...Array.from({ length: 119 }, (_, i) => `rs-normal-${i}`)];
        const res = await summarizeReviewSetsAggregate(ids, { v2State: "Active", now: NOW });
        expect(res.degraded).toBe(false);
        const calls = captured.filter(c => c.url === "/api/flashcard/summarizeReviewSets");
        expect(calls).toHaveLength(2);
        expect(calls[0].payload.reviewSetIDs).toHaveLength(100);
        expect(calls[1].payload.reviewSetIDs).toHaveLength(20);
        expect(res.perSet["rs-conflict-zero"]).toMatchObject({ cards: 4, due: 2, included: 5, excluded: 1 });
        expect(res.totalCards).toBe(4 + 119 * 2);
        expect(res.totalDue).toBe(2 + 119 * 1);
    });

    it("非 Active 状态 0 次请求并显式 degraded；分片失败不抛错但 degraded", async () => {
        const captured: Captured[] = [];
        installKernelMock(captured);
        const inactive = await summarizeReviewSetsAggregate(["rs-a"], { v2State: "Legacy" });
        expect(inactive.degraded).toBe(true);
        expect(captured).toHaveLength(0);

        const partial = await summarizeReviewSetsAggregate(["rs-fail-1", "rs-normal-1"], { v2State: "Active", chunkSize: 1 });
        expect(partial.degraded).toBe(true);
        expect(partial.perSet["rs-normal-1"]).toMatchObject({ cards: 2, due: 1 });
    });
});

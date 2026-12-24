/**
 * 12.41 Phase 3 · 闪卡 V2 来源历史/恢复数据层回归：
 * 正常分页/规范化、3.8.x/Legacy 0 请求降级、404 不支持降级、409 冲突不静默、幂等 operationID、
 * expectedRevisionID 缺失时经 getEntity(cardSource) 读取、读不到即中止不裸写。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as siyuanMod from "siyuan";
import {
    fetchSourceHistoryDualTrack,
    restoreSourceHistoryDualTrack,
} from "../src/api/v2-adapter";

type Captured = { url: string; payload: any };

function installV2Mock(captured: Captured[], handlers: Record<string, (payload: any) => any> = {}) {
    vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
        captured.push({ url, payload });
        const handler = handlers[url.replace("/api/flashcard/", "")];
        if (handler) return handler(payload) as any;
        return { code: 0, data: {} } as any;
    });
}

beforeEach(() => {
    vi.restoreAllMocks();
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("12.41 Phase 3 · fetchSourceHistoryDualTrack", () => {
    it("Active：先 getEntity(cardSource) 取当前 revisionID，再 getSourceHistory 分页并规范化历史条目", async () => {
        const captured: Captured[] = [];
        installV2Mock(captured, {
            getEntity: () => ({
                code: 0,
                data: { found: true, revision: { entityID: "src-1", entityType: "cardSource", revisionID: "rev-current" } },
            }),
            getSourceHistory: () => ({
                code: 0,
                data: {
                    currentRevisionID: "rev-current",
                    total: 3,
                    hasMore: true,
                    revisions: [
                        {
                            revisionID: "rev-current",
                            updatedAt: 1_800_000_000_000,
                            operationID: "op-1",
                            sourceType: "quick",
                            primaryRefID: "20261201000001-quick01",
                            payload: { preview: "当前版本内容", sourceID: "src-1" },
                        },
                        {
                            revisionId: "rev-old",
                            changedAt: 1_799_999_000_000,
                            payload: { sourceType: "quick", title: "旧版本标题", excerpt: "旧版本预览" },
                        },
                        { id: "", updatedAt: 1 }, // 无 revisionID 的脏条目应被过滤
                    ],
                },
            }),
        });

        const res = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1", limit: 2, offset: 0 });
        expect(res.supported).toBe(true);
        expect(res.degraded).toBe(false);
        expect(res.currentRevisionID).toBe("rev-current");
        expect(res.revisions).toHaveLength(2);
        expect(res.revisions[0]).toMatchObject({
            revisionID: "rev-current",
            updatedAt: 1_800_000_000_000,
            operationID: "op-1",
            sourceType: "quick",
            primaryRefID: "20261201000001-quick01",
            preview: "当前版本内容",
        });
        expect(res.revisions[1]).toMatchObject({
            revisionID: "rev-old",
            updatedAt: 1_799_999_000_000,
            sourceType: "quick",
            title: "旧版本标题",
            preview: "旧版本预览",
        });
        expect(res.total).toBe(3);
        expect(res.hasMore).toBe(true);
        expect(res.nextOffset).toBe(2);

        const entityCall = captured.find(c => c.url === "/api/flashcard/getEntity");
        expect(entityCall?.payload).toMatchObject({ entityType: "cardSource", entityID: "src-1" });
        const historyCall = captured.find(c => c.url === "/api/flashcard/getSourceHistory");
        // P0：列表请求绝不默认携带 revisionID（即使 getEntity 已有当前 revision），否则 3.9 返回详情对象导致列表恒空；
        // P2：limit+1 探测下一页（请求 limit=2 → 发送 3）。
        expect(historyCall?.payload).toMatchObject({ sourceID: "src-1", limit: 3, offset: 0 });
        expect(historyCall?.payload.revisionID).toBeUndefined();
    });

    it("显式 revisionID 详情：单独请求带 revisionID，并将 {revision} 详情归一为单条历史", async () => {
        const captured: Captured[] = [];
        installV2Mock(captured, {
            getEntity: () => ({ code: 0, data: { found: true, revision: { revisionID: "rev-current" } } }),
            getSourceHistory: () => ({
                code: 0,
                data: {
                    revision: {
                        revisionID: "rev-detail",
                        updatedAt: 1_800_000_000_000,
                        payload: { preview: "详情版本内容", sourceType: "quick" },
                    },
                    references: [],
                    modes: [],
                    documents: [],
                },
            }),
        });
        const res = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1", revisionID: "rev-detail" });
        expect(res.supported).toBe(true);
        expect(res.degraded).toBe(false);
        expect(res.revisions.map(r => r.revisionID)).toEqual(["rev-detail"]);
        expect(res.revisions[0]?.preview).toBe("详情版本内容");
        expect(res.hasMore).toBe(false);
        const historyCall = captured.find(c => c.url === "/api/flashcard/getSourceHistory");
        expect(historyCall?.payload).toMatchObject({ sourceID: "src-1", revisionID: "rev-detail" });
    });

    it("传 offset/revisionID 时原样透传并对齐下一页", async () => {
        const captured: Captured[] = [];
        installV2Mock(captured, {
            getEntity: () => ({ code: 0, data: { found: true, revision: { revisionID: "rev-current" } } }),
            getSourceHistory: () => ({ code: 0, data: { revisions: [{ revisionID: "rev-3" }], total: 3, hasMore: false } }),
        });
        const res = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1", revisionID: "rev-2", limit: 2, offset: 2 });
        expect(res.revisions.map(r => r.revisionID)).toEqual(["rev-3"]);
        expect(res.hasMore).toBe(false);
        expect(res.nextOffset).toBeUndefined();
        const historyCall = captured.find(c => c.url === "/api/flashcard/getSourceHistory");
        expect(historyCall?.payload).toMatchObject({ revisionID: "rev-2", limit: 3, offset: 2 });
    });

    it.each(["Legacy", "Unknown", "Preparing", "LegacyDiverged", null, undefined] as const)("状态 %s：0 次 V2 请求且优雅降级", async (state) => {
        const captured: Captured[] = [];
        installV2Mock(captured);
        const res = await fetchSourceHistoryDualTrack({ v2State: state, sourceID: "src-1" });
        expect(captured).toHaveLength(0);
        expect(res.supported).toBe(false);
        expect(res.degraded).toBe(true);
        expect(res.reason).toBe("v2-inactive");
        expect(res.revisions).toEqual([]);
        expect(res.message).toBeTruthy();
    });

    it("getEntity / getSourceHistory 404 → supported:false reason:unsupported 不抛错", async () => {
        // 1) getEntity 404（端点不支持）
        const c1: Captured[] = [];
        installV2Mock(c1, { getEntity: () => ({ code: 404, msg: "not found" }) });
        const r1 = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1" });
        expect(r1.supported).toBe(false);
        expect(r1.reason).toBe("unsupported");
        expect(c1.some(c => c.url === "/api/flashcard/getSourceHistory")).toBe(false);

        // 2) getEntity 空成功但 getSourceHistory 404（旧 3.9 无历史接口）
        const c2: Captured[] = [];
        installV2Mock(c2, {
            getEntity: () => ({ code: 0, data: {} }),
            getSourceHistory: () => ({ code: 404, msg: "unknown endpoint" }),
        });
        const r2 = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1" });
        expect(r2.supported).toBe(false);
        expect(r2.reason).toBe("unsupported");
        expect(r2.message).toContain("不支持");
    });

    it("getEntity found:false → reason:not-found，不再发 getSourceHistory 请求", async () => {
        const captured: Captured[] = [];
        installV2Mock(captured, {
            getEntity: () => ({ code: 0, data: { found: false } }),
            getSourceHistory: () => ({ code: 0, data: { revisions: [{ revisionID: "rev-x" }] } }),
        });
        const res = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1" });
        expect(res.supported).toBe(false);
        expect(res.degraded).toBe(true);
        expect(res.reason).toBe("not-found");
        expect(res.message).toContain("来源不存在");
        expect(captured.some(c => c.url === "/api/flashcard/getSourceHistory")).toBe(false);
    });

    it("expectedRevisionID 基准优先保留 cardSource 实体 revisionID，不被 history 返回的 currentRevisionID 覆盖", async () => {
        const captured: Captured[] = [];
        installV2Mock(captured, {
            getEntity: () => ({ code: 0, data: { found: true, revision: { revisionID: "entity-rev-1" } } }),
            getSourceHistory: () => ({
                code: 0,
                data: { currentRevisionID: "history-rev-different", revisions: [{ revisionID: "rev-old" }], total: 1 },
            }),
        });
        const res = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1" });
        expect(res.supported).toBe(true);
        expect(res.currentRevisionID).toBe("entity-rev-1");
    });

    it("其它读取错误：degraded 返回错误信息且不抛", async () => {
        const captured: Captured[] = [];
        installV2Mock(captured, {
            getEntity: () => ({ code: 0, data: {} }),
            getSourceHistory: () => ({ code: 500, msg: "boom" }),
        });
        const res = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1" });
        expect(res.supported).toBe(true);
        expect(res.degraded).toBe(true);
        expect(res.reason).toBe("error");
        expect(res.message).toContain("boom");
    });
    it("墓碑修订 deleted:true 被过滤跳过，不进入可选列表；不伪造 total", async () => {
        const captured: Captured[] = [];
        installV2Mock(captured, {
            getEntity: () => ({ code: 0, data: { found: true, revision: { revisionID: "rev-current" } } }),
            getSourceHistory: () => ({
                code: 0,
                data: {
                    versions: [
                        { revisionID: "rev-current", updatedAt: 3, payload: { preview: "当前" } },
                        { revisionID: "rev-tombstone", deleted: true, updatedAt: 2, payload: { preview: "墓碑" } },
                        { revisionID: "rev-old", updatedAt: 1, payload: { preview: "旧版" } },
                    ],
                },
            }),
        });
        const res = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1" });
        expect(res.supported).toBe(true);
        expect(res.revisions.map(r => r.revisionID)).toEqual(["rev-current", "rev-old"]);
        expect(res.total).toBeUndefined();
        expect(res.hasMore).toBe(false);
    });

    it("分页 limit+1 探测：上游仅返回 versions 无 total 时，恰好 limit 条→hasMore=false；limit+1 条→hasMore=true 且只展示 limit 条", async () => {
        const makeVersions = (count: number) => Array.from({ length: count }, (_, i) => ({
            revisionID: `rev-${i + 1}`,
            updatedAt: 1_800_000_000_000 - i * 1000,
            payload: { preview: `版本 ${i + 1}` },
        }));

        // 恰好 limit 条：不误判“还有更多”
        const c1: Captured[] = [];
        installV2Mock(c1, {
            getEntity: () => ({ code: 0, data: { found: true, revision: { revisionID: "rev-1" } } }),
            getSourceHistory: () => ({ code: 0, data: { versions: makeVersions(20) } }),
        });
        const exact = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1", limit: 20, offset: 0 });
        expect(exact.revisions).toHaveLength(20);
        expect(exact.hasMore).toBe(false);
        expect(exact.nextOffset).toBeUndefined();
        expect(exact.total).toBeUndefined();
        expect(c1.find(c => c.url === "/api/flashcard/getSourceHistory")?.payload).toMatchObject({ limit: 21, offset: 0 });

        // limit+1 条：探测到还有下一页，截断为 limit 条，nextOffset 按页大小推进
        const c2: Captured[] = [];
        installV2Mock(c2, {
            getEntity: () => ({ code: 0, data: { found: true, revision: { revisionID: "rev-1" } } }),
            getSourceHistory: () => ({ code: 0, data: { versions: makeVersions(21) } }),
        });
        const more = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1", limit: 20, offset: 0 });
        expect(more.revisions).toHaveLength(20);
        expect(more.revisions.map(r => r.revisionID)[0]).toBe("rev-1");
        expect(more.revisions.map(r => r.revisionID)[19]).toBe("rev-20");
        expect(more.hasMore).toBe(true);
        expect(more.nextOffset).toBe(20);
        expect(more.total).toBeUndefined();

        // limit=100 上限：探测仍不超过 100
        const c3: Captured[] = [];
        installV2Mock(c3, {
            getEntity: () => ({ code: 0, data: { found: true, revision: { revisionID: "rev-1" } } }),
            getSourceHistory: () => ({ code: 0, data: { versions: makeVersions(100) } }),
        });
        await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1", limit: 100, offset: 0 });
        expect(c3.find(c => c.url === "/api/flashcard/getSourceHistory")?.payload.limit).toBe(100);
    });

    it("P2 边界：首 20 行含 1 墓碑 + 第 21 行 live 时先切片再过滤——首页不含第 21 行，第二页无重复 revisionID", async () => {
        // 模拟上游按原始行 offset/limit 分页（limit+1 探测）；第 6 行为墓碑，第 21 行（index 20）为 live 探测项
        const rows = Array.from({ length: 21 }, (_, i) => ({
            revisionID: `rev-${i + 1}`,
            updatedAt: 1_800_000_000_000 - i * 1000,
            payload: { preview: `版本 ${i + 1}` },
            ...(i === 5 ? { deleted: true } : {}),
        }));
        const captured: Captured[] = [];
        installV2Mock(captured, {
            getEntity: () => ({ code: 0, data: { found: true, revision: { revisionID: "rev-1" } } }),
            getSourceHistory: (payload) => ({
                code: 0,
                data: { versions: rows.slice(payload.offset, payload.offset + payload.limit) },
            }),
        });

        const first = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1", limit: 20, offset: 0 });
        expect(first.revisions).toHaveLength(19);
        expect(first.revisions.map(r => r.revisionID)).not.toContain("rev-21");
        expect(first.revisions.map(r => r.revisionID)).not.toContain("rev-6"); // 墓碑被过滤
        expect(first.hasMore).toBe(true);
        expect(first.nextOffset).toBe(20);
        expect(first.total).toBeUndefined();

        const second = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1", limit: 20, offset: 20 });
        expect(second.revisions.map(r => r.revisionID)).toEqual(["rev-21"]);
        expect(second.hasMore).toBe(false);
        expect(second.nextOffset).toBeUndefined();

        const calls = captured.filter(c => c.url === "/api/flashcard/getSourceHistory");
        expect(calls.map(c => c.payload)).toMatchObject([
            { sourceID: "src-1", limit: 21, offset: 0 },
            { sourceID: "src-1", limit: 21, offset: 20 },
        ]);
        const merged = [...first.revisions, ...second.revisions].map(r => r.revisionID);
        expect(new Set(merged).size).toBe(merged.length);
        expect(merged).toHaveLength(20);
    });

    it("上游 code:-1 业务错误分类：flashcard entity was not found → not-found（非 unsupported）；真实冲突文案 → conflict", async () => {
        // 读取历史遇到实体不存在（业务错误 code=-1）
        const c1: Captured[] = [];
        installV2Mock(c1, {
            getEntity: () => ({ code: 0, data: { found: true, revision: { revisionID: "rev-current" } } }),
            getSourceHistory: () => ({ code: -1, msg: "flashcard entity was not found" }),
        });
        const fetchRes = await fetchSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1" });
        expect(fetchRes.supported).toBe(false);
        expect(fetchRes.degraded).toBe(true);
        expect(fetchRes.reason).toBe("not-found");
        expect(fetchRes.message).toContain("不存在");
    });
});

describe("12.41 Phase 3 · restoreSourceHistoryDualTrack", () => {
    it("正常恢复：payload 带 operationID/sourceID/revisionID/expectedRevisionID/updatedAt，返回新 currentRevisionID", async () => {
        const captured: Captured[] = [];
        installV2Mock(captured, {
            restoreSourceHistory: () => ({ code: 0, data: { revision: { revisionID: "rev-restored" } } }),
        });
        const res = await restoreSourceHistoryDualTrack({
            v2State: "Active",
            sourceID: "src-1",
            revisionID: "rev-old",
            expectedRevisionID: "rev-current",
            operationID: "op-fixed-1",
            updatedAt: 123456,
        });
        expect(res).toMatchObject({
            ok: true,
            sourceID: "src-1",
            revisionID: "rev-old",
            operationID: "op-fixed-1",
            currentRevisionID: "rev-restored",
        });
        const call = captured.find(c => c.url === "/api/flashcard/restoreSourceHistory");
        expect(call?.payload).toEqual({
            operationID: "op-fixed-1",
            sourceID: "src-1",
            revisionID: "rev-old",
            expectedRevisionID: "rev-current",
            updatedAt: 123456,
        });
    });

    it("幂等 operationID：失败重试复用同一 operationID，两次请求 payload 相同；成功后返回", async () => {
        const captured: Captured[] = [];
        let attempt = 0;
        installV2Mock(captured, {
            restoreSourceHistory: () => {
                attempt += 1;
                return attempt === 1 ? { code: 500, msg: "transient" } : { code: 0, data: { stateRevisionID: "rev-new" } };
            },
        });
        const first = await restoreSourceHistoryDualTrack({
            v2State: "Active", sourceID: "src-1", revisionID: "rev-old", expectedRevisionID: "rev-current", operationID: "op-idem-1", updatedAt: 111,
        });
        expect(first.ok).toBe(false);
        expect(first.code).toBe("error");
        expect(first.operationID).toBe("op-idem-1");
        const second = await restoreSourceHistoryDualTrack({
            v2State: "Active", sourceID: "src-1", revisionID: "rev-old", expectedRevisionID: "rev-current", operationID: "op-idem-1", updatedAt: 111,
        });
        expect(second.ok).toBe(true);
        expect(second.currentRevisionID).toBe("rev-new");
        const calls = captured.filter(c => c.url === "/api/flashcard/restoreSourceHistory");
        expect(calls).toHaveLength(2);
        expect(calls[0].payload.operationID).toBe("op-idem-1");
        expect(calls[1].payload.operationID).toBe("op-idem-1");
        expect(calls[0].payload).toEqual(calls[1].payload);
    });

    it("409 冲突：结构化返回 code:conflict 且不重试、不静默成功", async () => {
        const captured: Captured[] = [];
        installV2Mock(captured, {
            restoreSourceHistory: () => ({ code: 409, msg: "expectedRevisionID mismatch" }),
        });
        const res = await restoreSourceHistoryDualTrack({
            v2State: "Active", sourceID: "src-1", revisionID: "rev-old", expectedRevisionID: "rev-current", operationID: "op-409",
        });
        expect(res.ok).toBe(false);
        expect(res.code).toBe("conflict");
        expect(res.message).toContain("版本冲突");
        expect(captured.filter(c => c.url === "/api/flashcard/restoreSourceHistory")).toHaveLength(1);
    });

    it("404 不支持：code:unsupported；非 Active 状态 0 请求 code:not-supported", async () => {
        const captured: Captured[] = [];
        installV2Mock(captured, {
            restoreSourceHistory: () => ({ code: 404, msg: "unknown endpoint" }),
        });
        const unsupported = await restoreSourceHistoryDualTrack({
            v2State: "Active", sourceID: "src-1", revisionID: "rev-old", expectedRevisionID: "rev-current",
        });
        expect(unsupported.ok).toBe(false);
        expect(unsupported.code).toBe("unsupported");

        const legacyCaptured: Captured[] = [];
        installV2Mock(legacyCaptured);
        const legacy = await restoreSourceHistoryDualTrack({ v2State: "Legacy", sourceID: "src-1", revisionID: "rev-old", expectedRevisionID: "rev-current" });
        expect(legacy.ok).toBe(false);
        expect(legacy.code).toBe("not-supported");
        expect(legacyCaptured).toHaveLength(0);
    });

    it("缺 expectedRevisionID：先 getEntity 读取当前 revisionID；读不到/来源不存在即 conflict 中止不裸写", async () => {
        const captured: Captured[] = [];
        installV2Mock(captured, {
            getEntity: () => ({ code: 0, data: { found: true, revision: { revisionID: "rev-auto" } } }),
            restoreSourceHistory: () => ({ code: 0, data: {} }),
        });
        const ok = await restoreSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1", revisionID: "rev-old", operationID: "op-auto" });
        expect(ok.ok).toBe(true);
        const restoreCall = captured.find(c => c.url === "/api/flashcard/restoreSourceHistory");
        expect(restoreCall?.payload.expectedRevisionID).toBe("rev-auto");

        const c2: Captured[] = [];
        installV2Mock(c2, { getEntity: () => ({ code: 0, data: { found: false } }) });
        const conflict = await restoreSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1", revisionID: "rev-old" });
        expect(conflict.ok).toBe(false);
        expect(conflict.code).toBe("conflict");
        expect(c2.some(c => c.url === "/api/flashcard/restoreSourceHistory")).toBe(false);

        const c3: Captured[] = [];
        installV2Mock(c3, { getEntity: () => ({ code: 0, data: { found: true, revision: {} } }) });
        const noRev = await restoreSourceHistoryDualTrack({ v2State: "Active", sourceID: "src-1", revisionID: "rev-old" });
        expect(noRev.ok).toBe(false);
        expect(noRev.code).toBe("conflict");
        expect(c3.some(c => c.url === "/api/flashcard/restoreSourceHistory")).toBe(false);
    });

    it("上游 code:-1：flashcard entity was not found → not-found（不被误报 unsupported）；两条真实冲突文案均 → conflict", async () => {
        const c1: Captured[] = [];
        installV2Mock(c1, {
            restoreSourceHistory: () => ({ code: -1, msg: "flashcard entity was not found" }),
        });
        const notFound = await restoreSourceHistoryDualTrack({
            v2State: "Active", sourceID: "src-1", revisionID: "rev-tombstone", expectedRevisionID: "rev-current", operationID: "op-nf",
        });
        expect(notFound.ok).toBe(false);
        expect(notFound.code).toBe("not-found");
        expect(notFound.message).not.toContain("不支持");
        expect(notFound.message).toContain("不存在");

        for (const msg of ["flashcard entity revision conflict", "flashcard operation ID has conflicting content"]) {
            const c: Captured[] = [];
            installV2Mock(c, { restoreSourceHistory: () => ({ code: -1, msg }) });
            const res = await restoreSourceHistoryDualTrack({
                v2State: "Active", sourceID: "src-1", revisionID: "rev-old", expectedRevisionID: "rev-current", operationID: "op-c",
            });
            expect(res.ok, msg).toBe(false);
            expect(res.code, msg).toBe("conflict");
            expect(c.filter(x => x.url === "/api/flashcard/restoreSourceHistory"), msg).toHaveLength(1);
        }
    });
});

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
        expect(historyCall?.payload).toMatchObject({ sourceID: "src-1", revisionID: "rev-current", limit: 2, offset: 0 });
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
        expect(historyCall?.payload).toMatchObject({ revisionID: "rev-2", limit: 2, offset: 2 });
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
});

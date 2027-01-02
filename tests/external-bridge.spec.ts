import { beforeEach, describe, expect, it, vi } from "vitest";

const loadChunkMock = vi.hoisted(() => vi.fn());
vi.mock("@/libs/chunk-loader", async (importOriginal) => ({
    ...(await importOriginal() as any),
    loadChunk: loadChunkMock,
}));
import * as bridgeReadService from "../src/core/bridge-read-service";

import {
    buildCardsBridge,
    CARDS_BRIDGE_NAME,
    CARDS_BRIDGE_PROTOCOL,
    dispatchCardReviewedEvent,
    mountCardsBridge,
    type CardsBridgeHost,
} from "../src/api/external-bridge";
import { dispatchCardsChangedEvent, dispatchSessionEndedEvent } from "../src/core/bridge-read-service";

describe("小驴闪卡对外窗口桥与事件总线（Epoch 6）", () => {
    beforeEach(() => {
        loadChunkMock.mockReset();
        loadChunkMock.mockImplementation(async () => bridgeReadService);
    });
    const makeHost = (overrides: Partial<CardsBridgeHost> = {}): CardsBridgeHost => ({
        getStats: () => ({
            todayReviews: 12,
            todayNew: 5,
            todayForget: 2,
            streak: 7,
            dueCount: 15,
            historyDays: 30,
        }),
        getDueSummary: async () => ({
            unreviewedCount: 15,
            unreviewedNewCardCount: 5,
            unreviewedOldCardCount: 10,
            updatedAt: "2026-10-19T08:00:00.000Z",
        }),
        openHub: vi.fn(),
        openReview: vi.fn(),
        ...overrides,
    });

    it("协议常量与契约元数据对齐", () => {
        expect(CARDS_BRIDGE_PROTOCOL).toBe(1);
        expect(CARDS_BRIDGE_NAME).toBe("xiaolv-cards");

        const bridge = buildCardsBridge(makeHost());
        expect(bridge.protocol).toBe(1);
        expect(bridge.protocolName).toBe("xiaolv-cards");
        expect(bridge.capabilities).toContain("whenReady");
        expect(bridge.capabilities).toContain("stats");
        expect(bridge.capabilities).toContain("due");
        expect(bridge.capabilities).toContain("openHub");
        expect(bridge.capabilities).toContain("openReview");
        expect(bridge.capabilities).toContain("hasCapability");
        expect(bridge.capabilities).toContain("getOverview");
        expect(bridge.hasCapability("stats")).toBe(true);
        expect(bridge.hasCapability("unknown-xyz")).toBe(false);
        const overview = bridge.getOverview() as Record<string, unknown>;
        expect(overview.name).toBe("siyuan-lv-cards");
        expect(overview.maturity).toBe("stable");
    });

    it("whenReady：探针就绪直接返回 true", async () => {
        const bridge = buildCardsBridge(makeHost());
        const ready = await bridge.whenReady();
        expect(ready).toBe(true);
    });

    it("getStats：正常返回数据信封与异常防御", async () => {
        const bridge = buildCardsBridge(makeHost());
        const res = await bridge.getStats();
        expect(res.ok).toBe(true);
        if (res.ok) {
            expect(res.data.todayReviews).toBe(12);
            expect(res.data.streak).toBe(7);
            expect(res.data.dueCount).toBe(15);
        }

        // 异常防御
        const brokenBridge = buildCardsBridge(makeHost({
            getStats: () => { throw new Error("db fault"); },
        }));
        const fail = await brokenBridge.getStats();
        expect(fail.ok).toBe(false);
        if (!fail.ok) {
            expect(fail.code).toBe("stats-error");
            expect(fail.message).toContain("db fault");
        }
    });

    it("getDueSummary：获取到期卡汇总与异常保护", async () => {
        const bridge = buildCardsBridge(makeHost());
        const res = await bridge.getDueSummary();
        expect(res.ok).toBe(true);
        if (res.ok) {
            expect(res.data.unreviewedCount).toBe(15);
            expect(res.data.unreviewedNewCardCount).toBe(5);
            expect(res.data.unreviewedOldCardCount).toBe(10);
            expect(res.data.updatedAt).toBe("2026-10-19T08:00:00.000Z");
        }

        const brokenBridge = buildCardsBridge(makeHost({
            getDueSummary: async () => { throw new Error("network timeout"); },
        }));
        const fail = await brokenBridge.getDueSummary();
        expect(fail.ok).toBe(false);
        if (!fail.ok) {
            expect(fail.code).toBe("due-error");
            expect(fail.message).toContain("network timeout");
        }
    });

    it("openHub 与 openReview：成功调用并安全回执", async () => {
        const openHubSpy = vi.fn();
        const openReviewSpy = vi.fn();
        const bridge = buildCardsBridge(makeHost({
            openHub: openHubSpy,
            openReview: openReviewSpy,
        }));

        const hubRes = await bridge.openHub("manage");
        expect(hubRes.ok).toBe(true);
        expect(openHubSpy).toHaveBeenCalledWith("manage");

        const reviewRes = await bridge.openReview({ scope: "deck-123", cram: true });
        expect(reviewRes.ok).toBe(true);
        expect(openReviewSpy).toHaveBeenCalledWith({ scope: "deck-123", cram: true });
    });

    it("mountCardsBridge：挂载四命名空间别名，遵循首实例独占与安全卸载", () => {
        const fakeWindow: Record<string, unknown> = {};
        const host = makeHost();

        const unmount = mountCardsBridge(host, fakeWindow as any);
        expect(fakeWindow.xiaolvCards).toBeDefined();
        expect(fakeWindow.lvCards).toBeDefined();
        expect(fakeWindow.LvCards).toBeDefined();
        expect(fakeWindow.siyuanCards).toBeDefined();
        expect(fakeWindow.xiaolvCards).toBe(fakeWindow.lvCards);
        expect(fakeWindow.LvCards).toBe(fakeWindow.siyuanCards);

        // 重复挂载不覆盖已存在的桥（首个实例独占）
        const secondHost = makeHost({ openHub: vi.fn() });
        const unmountSecond = mountCardsBridge(secondHost, fakeWindow as any);
        expect(fakeWindow.xiaolvCards).toBe(fakeWindow.lvCards);

        // 卸载
        unmount();
        expect(fakeWindow.xiaolvCards).toBeUndefined();
        expect(fakeWindow.lvCards).toBeUndefined();
        expect(fakeWindow.LvCards).toBeUndefined();
        expect(fakeWindow.siyuanCards).toBeUndefined();

        // 次级 unmount 不应误删已清空的环境
        unmountSecond();
    });

    it("generateDailyTaskMarkdown：支持为任务视界/任务插件生成每日复习微任务 Markdown", async () => {
        const host = makeHost({
            getDueSummary: async () => ({
                unreviewedCount: 40,
                unreviewedNewCardCount: 10,
                unreviewedOldCardCount: 30,
                updatedAt: "2026-10-28T00:00:00.000Z",
            }),
        });
        const bridge = buildCardsBridge(host);
        const taskRes = await bridge.generateDailyTaskMarkdown();
        expect(taskRes.ok).toBe(true);
        if (!taskRes.ok) return;

        expect(taskRes.data.dueCount).toBe(40);
        expect(taskRes.data.markdown).toBe("- [ ] 记忆复习：今日待复习 40 张闪卡");

        // 今日已完成状态（due = 0）
        const completeHost = makeHost({
            getDueSummary: async () => ({
                unreviewedCount: 0,
                unreviewedNewCardCount: 0,
                unreviewedOldCardCount: 0,
                updatedAt: "2026-10-28T00:00:00.000Z",
            }),
        });
        const completeBridge = buildCardsBridge(completeHost);
        const doneTaskRes = await completeBridge.generateDailyTaskMarkdown();
        expect(doneTaskRes.ok).toBe(true);
        if (!doneTaskRes.ok) return;
        expect(doneTaskRes.data.markdown).toBe("- [x] 记忆复习：今日已无待复习闪卡");
    });

    it("receiveExtract：支持接收小驴拾遗等外部推送的渐进摘录", async () => {
        const receiveExtractSpy = vi.fn().mockResolvedValue({ ok: true, data: { createdBlockID: "b-123", blockID: "b-123", kind: "extract", enrolled: false } });
        const host = makeHost({
            receiveExtract: receiveExtractSpy,
        });
        const bridge = buildCardsBridge(host);
        const res = await bridge.receiveExtract({
            content: "渐进高亮核心内容",
            sourceBlockId: "b-123",
            sourceTitle: "参考文档",
        });

        expect(res.ok).toBe(true);
        if (res.ok) {
            expect(res.data.enrolled).toBe(false);
            expect(res.data.blockID).toBe("b-123");
        }
        expect(receiveExtractSpy).toHaveBeenCalledWith({
            content: "渐进高亮核心内容",
            sourceBlockId: "b-123",
            sourceTitle: "参考文档",
        });

        // host 未实现时优雅降级
        const noExtractBridge = buildCardsBridge(makeHost());
        const unsupportedRes = await noExtractBridge.receiveExtract({
            content: "某内容",
            sourceBlockId: "b-999",
        });
        expect(unsupportedRes.ok).toBe(false);
        if (!unsupportedRes.ok) {
            expect(unsupportedRes.code).toBe("not-supported");
        }
    });

    it("createCard：结构化考试题透传题型/选项/答案/解析并保留选项换行", async () => {
        const createCard = vi.fn(async () => ({
            ok: true as const,
            data: { kind: "atomic", createdBlockID: "blk-exam-1", blockID: "blk-exam-1", enrolled: true, ok: true },
        }));
        const bridge = buildCardsBridge(makeHost({ createCard }));
        const res = await bridge.createCard!({
            front: "【多选示例】答错一道题后，哪些做法有助于复盘？\nA. 记录具体错因\nB. 重做一道相似题\nC. 只抄答案，不思考原因\nD. 过一段时间再次尝试独立作答",
            back: "ABD\n\n解析",
            qid: "q-1",
            deckName: "测试库",
            tags: ["学习方法"],
            examType: "multiple",
            options: ["记录具体错因", "重做一道相似题", "只抄答案，不思考原因", "过一段时间再次尝试独立作答"],
            answerKeys: "ABD",
            analysis: "解析",
        });
        expect(res.ok).toBe(true);
        const input = createCard.mock.calls[0][0] as any;
        expect(input.content).toContain("\nA. 记录具体错因\nB. 重做一道相似题");
        expect(input.content).not.toContain("==");
        expect(input.cardAttrs).toMatchObject({
            "custom-exam-type": "multiple",
            "custom-exam-answer": "ABD",
            "custom-exam-analysis": "解析",
            "custom-exam-card-qid": "q-1",
        });
        expect(input.cardAttrs["custom-lv-attr-subtype"]).toBeUndefined();
    });

    it("createCard：判断题结构化字段写 custom-exam-type=judge 与对错答案", async () => {
        const createCard = vi.fn(async () => ({
            ok: true as const,
            data: { kind: "atomic", createdBlockID: "blk-judge-1", blockID: "blk-judge-1", enrolled: true, ok: true },
        }));
        const bridge = buildCardsBridge(makeHost({ createCard }));
        await bridge.createCard!({
            front: "【判断示例】计算增长率时，应以基期数值作为分母。",
            back: "对",
            qid: "q-judge",
            examType: "judge",
            judgeAnswer: "对",
            analysis: "增长率公式",
        });
        const input = createCard.mock.calls[0][0] as any;
        expect(input.content).toBe("【判断示例】计算增长率时，应以基期数值作为分母。");
        expect(input.cardAttrs).toMatchObject({
            "custom-exam-type": "judge",
            "custom-exam-answer": "对",
            "custom-exam-analysis": "增长率公式",
        });
    });

    it("createCard：结构化缺答案/脏答案/越界答案拒绝生成，Answer: B 归一为 B", async () => {
        const createCard = vi.fn(async () => ({
            ok: true as const,
            data: { kind: "atomic", createdBlockID: "blk-ok", blockID: "blk-ok", enrolled: true, ok: true },
        }));
        const bridge = buildCardsBridge(makeHost({ createCard }));

        const missing = await bridge.createCard!({
            front: "【单选】题干\nA. 3.14\nB. 3.15",
            qid: "q-missing",
            examType: "single",
            options: ["3.14", "3.15"],
        });
        expect(missing.ok).toBe(false);
        if (!missing.ok) expect(missing.code).toBe("invalid-structured-card");

        const outOfRange = await bridge.createCard!({
            front: "【单选】题干\nA. 3.14\nB. 3.15",
            qid: "q-range",
            examType: "single",
            options: ["3.14", "3.15"],
            answerKeys: "C",
        });
        expect(outOfRange.ok).toBe(false);

        const badJudge = await bridge.createCard!({
            front: "【判断】题干",
            qid: "q-judge-bad",
            examType: "judge",
            judgeAnswer: "maybe",
        });
        expect(badJudge.ok).toBe(false);
        expect(createCard).not.toHaveBeenCalled();

        const dirty = await bridge.createCard!({
            front: "【单选】题干\nA. 3.14\nB. 3.15",
            qid: "q-dirty",
            examType: "single",
            options: ["3.14", "3.15"],
            answerKeys: "Answer: B",
        });
        expect(dirty.ok).toBe(true);
        expect(createCard).toHaveBeenCalledTimes(1);
        expect((createCard.mock.calls[0][0] as any).cardAttrs["custom-exam-answer"]).toBe("B");
    });

    it("T-P2-01 queryCards/getSessionResult/subscribe：只读桥扩展、最小返回与错误语义", async () => {
        loadChunkMock.mockReset();
        const queryBridgeCards = vi.fn(async () => ({
            items: [{ id: "card-1", front: "题干", state: "review" as const, due: 123 }],
            total: 1,
            page: 1,
            pageSize: 20,
            hasMore: false,
        }));
        const getBridgeSessionResult = vi.fn((sessionID: string) => sessionID === "s-1" ? {
            sessionID,
            reviewed: 3,
            again: 1,
            hard: 0,
            good: 2,
            easy: 0,
            durationMs: 5000,
        } : null);
        loadChunkMock.mockResolvedValue({ queryBridgeCards, getBridgeSessionResult });
        const bridge = buildCardsBridge(makeHost({ plugin: { flashcardV2: { state: "Active" } } }));

        expect(bridge.capabilities).toContain("queryCards");
        expect(bridge.capabilities).toContain("getSessionResult");
        expect(bridge.capabilities).toContain("subscribe");
        expect(bridge.hasCapability("queryCards")).toBe(true);

        const queryRes = await bridge.queryCards({ docID: "doc-1", page: 1 });
        expect(queryRes.ok).toBe(true);
        if (queryRes.ok) {
            expect(queryRes.protocol).toBe(1);
            expect(queryRes.data.items).toHaveLength(1);
            expect(queryRes.data.items[0].id).toBe("card-1");
        }
        expect(queryBridgeCards).toHaveBeenCalledWith("Active", { docID: "doc-1", page: 1 });

        const sessionRes = await bridge.getSessionResult("  s-1  ");
        expect(sessionRes.ok).toBe(true);
        if (sessionRes.ok) {
            expect(sessionRes.data).toMatchObject({ sessionID: "s-1", reviewed: 3, good: 2, durationMs: 5000 });
        }
        expect(getBridgeSessionResult).toHaveBeenCalledWith("s-1");

        const emptyID = await bridge.getSessionResult("   ");
        expect(emptyID.ok).toBe(false);
        if (!emptyID.ok) {
            expect(emptyID.code).toBe("invalid-argument");
            expect(emptyID.protocol).toBe(1);
            expect(emptyID.error).toEqual({ code: "invalid-argument", message: emptyID.message });
        }
        const notFound = await bridge.getSessionResult("unknown");
        expect(notFound.ok).toBe(false);
        if (!notFound.ok) expect(notFound.code).toBe("session-not-found");

        // 服务校验失败抛出的 bridgeCode 应原样映射到固定错误码；chunk 加载失败也要可读降级
        loadChunkMock.mockResolvedValueOnce({
            queryBridgeCards: async () => {
                const err = new Error("pageSize too large") as Error & { bridgeCode?: string };
                err.bridgeCode = "invalid-argument";
                throw err;
            },
        });
        const invalidRes = await bridge.queryCards({ pageSize: 101 });
        expect(invalidRes.ok).toBe(false);
        if (!invalidRes.ok) expect(invalidRes.code).toBe("invalid-argument");
        loadChunkMock.mockRejectedValueOnce(new Error("chunk missing"));
        const chunkFail = await bridge.queryCards();
        expect(chunkFail.ok).toBe(false);
        if (!chunkFail.ok) expect(chunkFail.code).toBe("query-cards-failed");

        // subscribe 订阅/取消/未知事件/异常监听隔离
        const listeners = new Map<string, Function[]>();
        const fakeWin = {
            addEventListener: (name: string, handler: Function) => {
                listeners.set(name, [...(listeners.get(name) ?? []), handler]);
            },
            removeEventListener: (name: string, handler: Function) => {
                listeners.set(name, (listeners.get(name) ?? []).filter((fn) => fn !== handler));
            },
        };
        const eventBridge = buildCardsBridge(makeHost(), fakeWin);
        const seen: any[] = [];
        const unsub = eventBridge.subscribe("cards-changed", (detail) => seen.push(detail));
        eventBridge.subscribe("session-ended", () => { throw new Error("consumer boom"); });
        for (const handler of listeners.get("lv-cards:cards-changed") ?? []) handler({ detail: { ts: 1, reason: "reviewed" } });
        for (const handler of listeners.get("lv-cards:session-ended") ?? []) handler({ detail: { sessionID: "s-1", reviewed: 1 } });
        expect(seen).toEqual([{ ts: 1, reason: "reviewed" }]);
        unsub();
        unsub();
        for (const handler of listeners.get("lv-cards:cards-changed") ?? []) handler({ detail: { ts: 2 } });
        expect(seen).toHaveLength(1);
        const noop = eventBridge.subscribe("unknown" as any, () => {});
        expect(typeof noop).toBe("function");
        noop();
    });

    it("dispatchCardsChangedEvent / dispatchSessionEndedEvent：窗口事件信封与字段", () => {
        const dispatchSpy = vi.spyOn(window, "dispatchEvent");
        try {
            dispatchCardsChangedEvent({ reason: "reviewed", cardIDs: ["c-1", ""], deckID: "d-1", source: "plugin" });
            dispatchSessionEndedEvent({
                sessionID: "s-1",
                reviewed: 2,
                again: 1,
                hard: 0,
                good: 1,
                easy: 0,
                durationMs: 800,
                source: "plugin",
            });
            expect(dispatchSpy).toHaveBeenCalledTimes(2);
            const changed = dispatchSpy.mock.calls[0][0] as CustomEvent;
            expect(changed.type).toBe("lv-cards:cards-changed");
            expect(changed.detail).toMatchObject({
                plugin: "lv-cards",
                v: 1,
                reason: "reviewed",
                source: "plugin",
                cardIDs: ["c-1"],
                deckID: "d-1",
            });
            expect(typeof changed.detail.ts).toBe("number");
            const ended = dispatchSpy.mock.calls[1][0] as CustomEvent;
            expect(ended.type).toBe("lv-cards:session-ended");
            expect(ended.detail).toMatchObject({
                plugin: "lv-cards",
                v: 1,
                sessionID: "s-1",
                reviewed: 2,
                again: 1,
                hard: 0,
                good: 1,
                easy: 0,
                durationMs: 800,
                source: "plugin",
            });
        } finally {
            dispatchSpy.mockRestore();
        }
    });

    it("dispatchCardReviewedEvent：通过 window.dispatchEvent 派发标准生态事件", () => {
        const dispatchSpy = vi.spyOn(window, "dispatchEvent");
        try {
            dispatchCardReviewedEvent({
                cardID: "card-999",
                deckID: "deck-111",
                blockID: "block-888",
                rating: 3,
                source: "plugin",
                ts: 1791045009999,
            });

            expect(dispatchSpy).toHaveBeenCalledTimes(1);
            const callArg = dispatchSpy.mock.calls[0][0] as CustomEvent;
            expect(callArg.type).toBe("lv-cards:reviewed");
            expect(callArg.detail).toEqual({
                plugin: "lv-cards",
                v: 1,
                ts: 1791045009999,
                cardID: "card-999",
                deckID: "deck-111",
                blockID: "block-888",
                rating: 3,
                source: "plugin",
                occurredAt: new Date(1791045009999).toISOString(),
                idempotencyKey: "card-999:1791045009999",
            });
        } finally {
            dispatchSpy.mockRestore();
        }
    });
});

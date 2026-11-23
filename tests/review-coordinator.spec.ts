import { describe, it, expect, vi } from "vitest";
import { createReviewCoordinator, ReviewCoordinator } from "../src/core/review-coordinator";
import { createDeckExamSyncService, DeckExamSyncService } from "../src/core/deck-exam-sync-service";
import { emptyEntryContexts } from "../src/core/entry-context";
import { createExamPlansChangedNotice } from "../src/core/exam-plan-sync";

describe("S6: 复习与牌组协同服务解耦 (ReviewCoordinator & DeckExamSyncService)", () => {
    describe("ReviewCoordinator 复习范围与 CramMode 协同", () => {
        it("openReviewScope 正确解析 scopeKey 并传递 cram 模式", () => {
            let openedOptions: any = null;
            const entryContexts = emptyEntryContexts();

            const coordinator = createReviewCoordinator({
                getEntryContexts: () => entryContexts,
                saveEntryContexts: async () => {},
                openReviewTab: (opts) => {
                    openedOptions = opts;
                },
            });

            // 1. 普通范围打开
            coordinator.openReviewScope("deck", "deck-123", false);
            expect(openedOptions).toEqual({
                scope: "deck:deck-123",
                cram: false,
                entry: undefined,
            });

            // 2. 考前冲刺 (CramMode) 打开，确保 cram 标记独立传递
            coordinator.openReviewScope("doc", "doc-456", true);
            expect(openedOptions).toEqual({
                scope: "doc:doc-456",
                cram: true,
                entry: undefined,
            });

            // 3. 带入口来源 (entrySourceID) 记录上下文并导航
            coordinator.openReviewScope("all", false, false, "report-789");
            expect(openedOptions.scope).toBe("all");
            expect(openedOptions.cram).toBe(false);
            expect(openedOptions.entry).toEqual({
                entryKind: "report",
                sourceID: "report-789",
                returnPoint: "hub:exam",
            });
            expect(entryContexts.contexts.some((c) => c.sourceID === "report-789")).toBe(true);
        });
    });

    describe("DeckExamSyncService 备考协同与广播同步", () => {
        it("bind 与 unbind 正确挂载及注销 RPC 与事件监听", () => {
            let rpcBound = false;
            let rpcUnbound = false;
            let busOn = false;
            let busOff = false;
            let reloaded = false;

            const mockKernel = {
                rpc: {
                    bind: vi.fn(() => { rpcBound = true; }),
                    unbind: vi.fn(() => { rpcUnbound = true; }),
                },
                state: { code: 0 },
            };
            const mockEventBus = {
                on: vi.fn(() => { busOn = true; }),
                off: vi.fn(() => { busOff = true; }),
            };

            const service = createDeckExamSyncService({
                getKernel: () => mockKernel,
                getEventBus: () => mockEventBus,
                getSourceID: () => "source-self",
                reloadExamPlans: () => { reloaded = true; },
            });

            const unbindFn = service.bind();
            expect(rpcBound).toBe(true);
            expect(busOn).toBe(true);

            unbindFn();
            expect(rpcUnbound).toBe(true);
            expect(busOff).toBe(true);
        });

        it("onExamPlansChanged 正确识别外部通知并触发重载", () => {
            let reloadedFiles: string[] = [];
            const service = createDeckExamSyncService({
                getKernel: () => null,
                getEventBus: () => null,
                getSourceID: () => "my-source-id",
                reloadExamPlans: (files) => { reloadedFiles = files; },
            });

            // 1. 本地自身发出的通知，忽略重载
            service.onExamPlansChanged(createExamPlansChangedNotice("my-source-id", 1));
            expect(reloadedFiles).toEqual([]);

            // 2. 外部插件（如小驴考试）发出的通知，必须触发 reload
            service.onExamPlansChanged(createExamPlansChangedNotice("foreign-exam-plugin", 2));
            expect(reloadedFiles).toContain("exam-plans.json");
        });
    });
});

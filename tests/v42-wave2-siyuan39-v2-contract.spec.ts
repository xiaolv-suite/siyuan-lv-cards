import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import * as siyuanMod from "siyuan";
import * as siyuanApi from "../src/api/siyuan";
import * as riffApi from "../src/api/riff";
import * as dialogLib from "../src/libs/dialog";
import {
    createReviewSetOrRiffDeck,
    fetchV2StatisticsSafe,
    finishV2SessionSafe,
    listDecksDualTrack,
    loadDueQueueDualTrack,
    mergeV2DetailFields,
    queryCardsDualTrack,
    removeReviewSetOrRiffDeck,
    removeV2CardsByBlockIDs,
    renameReviewSetOrRiffDeck,
    rescheduleV2CardsSafe,
    setV2ReviewSetMembershipsSafe,
    skipV2SessionCardSafe,
    summarizeV2OverviewDualTrack,
    V2_SKIP_REASON,
} from "../src/api/v2-adapter";
import {
    enrollCardsDualTrack,
    getDueCardsDualTrack,
    invalidateDueCache,
    setActiveReviewSessionProvider,
    setDueV2StateProvider,
} from "../src/api/due-shared";
import { removeCardsFromDeckFlow } from "../src/core/card-operations";
import { buildV2FacePlan, resolveV2BlockID } from "../src/core/v2-face-renderer";
import { V2SourceIndex, V2_SOURCE_TYPES } from "../src/core/v2-source-index";
import { removePluginCardsFromDeck, verifyAndEnsureEnrolled } from "../src/bootstrap/editor-qa-init";
import Manager from "../src/ui/manager.svelte";
import zh from "../public/i18n/zh-CN.json";
import type { CardRelationsData } from "../src/core/card-relations";

describe("v4.2 Wave 2 · 小驴闪卡 SiYuan v3.9.0-beta.1 V2 协议全对齐专项回归", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        setDueV2StateProvider(null);
        setActiveReviewSessionProvider(null);
        invalidateDueCache();
        document.body.innerHTML = "";
        localStorage.clear();
        Object.defineProperty(window, "siyuan", {
            configurable: true,
            value: {
                languages: { confirm: "确认", cancel: "取消" },
                config: { flashcard: { newCardLimit: 20, reviewCardLimit: 200 } },
            },
        });
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        setDueV2StateProvider(null);
        setActiveReviewSessionProvider(null);
        invalidateDueCache();
    });

    it("1. [P0] enrollCardsDualTrack / setV2ReviewSetMembershipsSafe / verifyAndEnsureEnrolled 严格对齐 createQuickSources + setReviewSetMemberships 协议", async () => {
        vi.spyOn(siyuanApi, "sqlQuery").mockResolvedValue([
            { id: "blk-1", markdown: "什么是幂等性？ ==多次执行结果一致==", ial: '{: id="blk-1"}' },
        ]);
        const captured: Array<{ url: string; payload: any }> = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/createQuickSources") {
                return {
                    code: 0,
                    data: {
                        sourceIDs: ["src-1"],
                        cardIDs: ["card-1"],
                        action: "created",
                        markedBlockIDs: ["blk-1"],
                    },
                } as any;
            }
            if (url === "/api/flashcard/setReviewSetMemberships") {
                return {
                    code: 0,
                    data: {
                        memberships: { "card-1": { id: "mem-1", reviewSetID: payload.reviewSetID, cardID: "card-1", mode: payload.mode } },
                        clearedCardIDs: [],
                    },
                } as any;
            }
            return { code: 0, data: {} } as any;
        });

        const enrollRes = await enrollCardsDualTrack({
            v2State: "Active",
            deckID: "rs-custom-1",
            blockIDs: ["blk-1"],
        });

        const createCall = captured.find(c => c.url === "/api/flashcard/createQuickSources");
        expect(createCall).toBeTruthy();
        expect(createCall!.payload.createdAt).toBeGreaterThan(0);
        expect(createCall!.payload.reviewSetIDs).toBeUndefined();
        expect(createCall!.payload.blockIDs).toEqual(["blk-1"]);

        const membershipCall = captured.find(c => c.url === "/api/flashcard/setReviewSetMemberships");
        expect(membershipCall).toBeTruthy();
        expect(membershipCall!.payload).toMatchObject({
            reviewSetID: "rs-custom-1",
            cardIDs: ["card-1"],
            mode: "include",
        });
        expect(membershipCall!.payload.sourceIDs).toBeUndefined();
        expect(membershipCall!.payload.action).toBeUndefined();

        // verifyAndEnsureEnrolled 兼容 { sourceIDs, cardIDs }，不误落入旧 getRiffCardsByBlockIDs
        const riffSpy = vi.spyOn(riffApi, "getRiffCardsByBlockIDs");
        const verified = await verifyAndEnsureEnrolled({
            blockID: "blk-1",
            deckID: "rs-custom-1",
            deckName: "自定义 V2 卡包",
            enrollResult: enrollRes,
            v2State: "Active",
        });
        expect(verified).toEqual({ ok: true });
        expect(riffSpy).not.toHaveBeenCalled();

        const verifiedEmpty = await verifyAndEnsureEnrolled({
            blockID: "blk-1",
            deckID: "rs-custom-1",
            deckName: "自定义 V2 卡包",
            enrollResult: { sourceIDs: [], cardIDs: [] },
            v2State: "Active",
        });
        expect(verifiedEmpty.ok).toBe(false);

        // setV2ReviewSetMembershipsSafe 直接校验 mode 与 cardIDs
        captured.length = 0;
        await setV2ReviewSetMembershipsSafe("rs-custom-1", ["card-1", "card-2"], "automatic");
        expect(captured[0].payload).toMatchObject({
            reviewSetID: "rs-custom-1",
            cardIDs: ["card-1", "card-2"],
            mode: "automatic",
        });
        expect(captured[0].payload.sourceIDs).toBeUndefined();
        expect(captured[0].payload.action).toBeUndefined();
    });

    it("2. [P0] queryCardsDualTrack 卡包查询走 previewReviewSet；有 sortBy 时强制 groupBySource=false 且绝不传 reviewSetID 谓词", async () => {
        const captured: Array<{ url: string; payload: any }> = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/previewReviewSet") {
                return {
                    code: 0,
                    data: {
                        total: 1,
                        cardIDs: ["card-in-set"],
                        cards: [{
                            card: { id: "card-in-set", sourceID: "src-qa-1" },
                            sourceType: "qa",
                            reviewState: { cardID: "card-in-set", state: "review", due: Date.now() - 1000, reps: 2, lapses: 0 },
                        }],
                    },
                } as any;
            }
            if (url === "/api/flashcard/queryCards") {
                // 校验：绝不允许出现 field: "reviewSetID" 或 groupBySource: true + sortBy
                const queryJson = JSON.stringify(payload?.query ?? {});
                expect(queryJson).not.toContain("reviewSetID");
                if (payload?.options?.sortBy) {
                    expect(payload.options.groupBySource).toBe(false);
                }
                return {
                    code: 0,
                    data: {
                        total: 1,
                        cards: [{
                            card: { id: "card-in-set", sourceID: "src-qa-1" },
                            sourceType: "qa",
                            sourceBlockID: "blk-real-qa-1",
                            sourceTitle: "真实问答块",
                            references: [{ entityID: "blk-real-qa-1", entityType: "block", role: "question" }],
                            reviewState: { cardID: "card-in-set", state: "review", due: Date.now() - 1000, reps: 2, lapses: 0 },
                        }],
                    },
                } as any;
            }
            if (url === "/api/flashcard/listEntities") {
                return { code: 0, data: { entities: [{ entityID: "rs-1", entityType: "reviewSet", payload: { name: "卡包1" } }] } } as any;
            }
            if (url === "/api/flashcard/summarizeReviewSets") {
                return { code: 0, data: { summaries: { "rs-1": { reviewSetID: "rs-1", cards: 1, due: 1 } } } } as any;
            }
            if (url === "/api/flashcard/getStatistics") {
                return { code: 0, data: { overview: { currentCards: 1, reviewStates: { new: 0, review: 1 } }, dashboard: { pastDue: 1 } } } as any;
            }
            return { code: 0, data: {} } as any;
        });

        // 2a. 卡包维度 + sortBy=due -> previewReviewSet，不触发 field: "reviewSetID"，且补齐 sourceBlockID
        const deckDue = await getDueCardsDualTrack("deck:rs-1", "Active");
        const previewCall = captured.find(c => c.url === "/api/flashcard/previewReviewSet");
        expect(previewCall).toBeTruthy();
        expect(previewCall!.payload.reviewSetID).toBe("rs-1");
        expect(previewCall!.payload.options.returnCards).toBe(true);
        expect(previewCall!.payload.options.groupBySource).toBe(false);
        expect(previewCall!.payload.options.sortBy).toBe("due");
        expect(deckDue.cards[0]).toMatchObject({ cardID: "card-in-set", blockID: "blk-real-qa-1", deckID: "rs-1" });

        // 2b. 全局维度 + sortBy=due -> queryCards groupBySource=false
        captured.length = 0;
        await queryCardsDualTrack({ v2State: "Active", sortBy: "due", state: "review" });
        const qSortedCall = captured.find(c => c.url === "/api/flashcard/queryCards");
        expect(qSortedCall!.payload.options.groupBySource).toBe(false);
        expect(qSortedCall!.payload.options.sortBy).toBe("due");
        expect(JSON.stringify(qSortedCall!.payload.query)).toContain('"field":"reviewState"');

        // 2c. 全局维度无 sortBy -> groupBySource=true
        captured.length = 0;
        await queryCardsDualTrack({ v2State: "Active" });
        expect(captured[0].payload.options.groupBySource).toBe(true);
    });

    it("3. [P0] 卡包 CRUD 改调 mutateEntities 与 deleteReviewSet，彻底废弃不存在的 saveEntity", async () => {
        const captured: Array<{ url: string; payload: any }> = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/mutateEntities") {
                return {
                    code: 0,
                    data: {
                        revisions: [{
                            entityType: "reviewSet",
                            entityID: payload.mutations[0].entityID,
                            revisionID: "rev-rs-2",
                            payload: payload.mutations[0].payload,
                        }],
                    },
                } as any;
            }
            if (url === "/api/flashcard/getEntity") {
                return {
                    code: 0,
                    data: {
                        found: true,
                        revision: {
                            entityType: "reviewSet",
                            entityID: payload.entityID,
                            revisionID: "rev-rs-1",
                            payload: {
                                id: payload.entityID,
                                name: "旧卡包名",
                                newLimit: 35,
                                reviewLimit: 180,
                                defaultReviewMode: "reinforcement",
                                order: { mode: "due" },
                            },
                        },
                    },
                } as any;
            }
            if (url === "/api/flashcard/deleteReviewSet") {
                return { code: 0, data: {} } as any;
            }
            return { code: 0, data: {} } as any;
        });

        const created = await createReviewSetOrRiffDeck("Active", "高数冲刺");
        expect(created?.name).toBe("高数冲刺");
        const createMut = captured.find(c => c.url === "/api/flashcard/mutateEntities");
        expect(createMut).toBeTruthy();
        expect(createMut!.payload.mutations[0]).toMatchObject({
            entityType: "reviewSet",
            requireAbsent: true,
            deleted: false,
            payload: { name: "高数冲刺", newLimit: 20, reviewLimit: 200, defaultReviewMode: "normal" },
        });

        await renameReviewSetOrRiffDeck("Active", created!.id, "高数终极冲刺");
        const renameMut = captured.filter(c => c.url === "/api/flashcard/mutateEntities")[1];
        expect(renameMut.payload.mutations[0]).toMatchObject({
            entityType: "reviewSet",
            entityID: created!.id,
            expectedRevisionID: "rev-rs-1",
            payload: {
                id: created!.id,
                name: "高数终极冲刺",
                newLimit: 35,
                reviewLimit: 180,
                defaultReviewMode: "reinforcement",
            },
        });

        await removeReviewSetOrRiffDeck("Active", created!.id);
        const delCall = captured.find(c => c.url === "/api/flashcard/deleteReviewSet");
        expect(delCall).toBeTruthy();
        expect(delCall!.payload).toMatchObject({
            reviewSetID: created!.id,
            expectedRevisionID: "rev-rs-1",
        });
        expect(delCall!.payload.deletedAt).toBeGreaterThan(0);
        expect(captured.some(c => c.url === "/api/flashcard/saveEntity")).toBe(false);
    });

    it("4 & 5 & 7. [P0/P1] manageCards 合法枚举(setDue/resume/remove)、finishSession(status+endedAt) 与 summarizeV2Overview(dashboard:true + currentCards/pastDue)", async () => {
        const captured: Array<{ url: string; payload: any }> = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/listEntities") {
                return {
                    code: 0,
                    data: {
                        entities: [
                            { entityID: "rs-manual", entityType: "reviewSet", payload: { name: "手动集", legacyDeckID: " legacy-old-id " } },
                            { entityID: "rs-dyn", entityType: "reviewSet", payload: { name: "动态集", queryAST: { version: 1, root: { operator: "matchAll" } } } },
                        ],
                    },
                } as any;
            }
            if (url === "/api/flashcard/summarizeReviewSets") {
                return {
                    code: 0,
                    data: {
                        summaries: {
                            "rs-manual": { reviewSetID: "rs-manual", cards: 10, due: 4 },
                            "rs-dyn": { reviewSetID: "rs-dyn", cards: 20, due: 6 },
                        },
                    },
                } as any;
            }
            if (url === "/api/flashcard/getStatistics") {
                return {
                    code: 0,
                    data: {
                        overview: {
                            currentCards: 30,
                            deletedCards: 2,
                            reviewStates: { new: 3, learning: 2, review: 5, relearning: 0 },
                        },
                        dashboard: { pastDue: 10 },
                    },
                } as any;
            }
            return { code: 0, data: {} } as any;
        });

        // Item 4: reschedule -> setDue
        await rescheduleV2CardsSafe({ v2State: "Active", cardIDs: ["c-1"], dueMs: 1800000000000 });
        const manageSetDue = captured.find(c => c.url === "/api/flashcard/manageCards");
        expect(manageSetDue!.payload).toMatchObject({ action: "setDue", cardIDs: ["c-1"], due: 1800000000000 });

        // Item 5: finishSession -> status + endedAt (no finishedAt)
        await finishV2SessionSafe("Active", "sess-99", { status: "abandoned" });
        const finishCall = captured.find(c => c.url === "/api/flashcard/finishSession");
        expect(finishCall!.payload).toMatchObject({ sessionID: "sess-99", status: "abandoned" });
        expect(finishCall!.payload.endedAt).toBeGreaterThan(0);
        expect(finishCall!.payload.finishedAt).toBeUndefined();

        await finishV2SessionSafe("Active", "sess-100");
        const finishDefault = captured.filter(c => c.url === "/api/flashcard/finishSession")[1];
        expect(finishDefault.payload.status).toBe("completed");

        // Item 7: dashboard: true + currentCards / reviewStates / pastDue
        const stats = await fetchV2StatisticsSafe();
        expect(stats).toBeTruthy();
        const statsCall = captured.find(c => c.url === "/api/flashcard/getStatistics");
        expect(statsCall!.payload.dashboard).toBe(true);

        const decks = await listDecksDualTrack("Active");
        expect(decks.find(d => d.id === "rs-manual")?.legacyDeckID).toBe("legacy-old-id");
        expect(decks.find(d => d.id === "rs-dyn")?.legacyDeckID).toBeUndefined();
        expect((decks.find(d => d.id === "rs-dyn") as any)?.isDynamic).toBe(true);
        expect((decks.find(d => d.id === "rs-manual") as any)?.isDynamic).toBeUndefined();

        const overview = await summarizeV2OverviewDualTrack("Active", decks);
        expect(overview.totalCards).toBe(30);
        expect(overview.dueCount).toBe(10);
        expect(overview.newCount).toBe(3);
        expect(overview.oldCount).toBe(7);
    });

    it("4c. [P0] skipV2SessionCardSafe 的 updateSessionCard 请求必须携带非空 skipReason（3.9 内核 skipped 校验）", async () => {
        const captured: Array<{ url: string; payload: any }> = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            return { code: 0, data: {} } as any;
        });

        const ok = await skipV2SessionCardSafe({ v2State: "Active", sessionID: "sess-skip-1", cardID: "card-skip-1" });
        expect(ok).toBe(true);

        const call = captured.find(c => c.url === "/api/flashcard/updateSessionCard");
        expect(call).toBeTruthy();
        expect(call!.payload).toMatchObject({
            sessionID: "sess-skip-1",
            cardID: "card-skip-1",
            status: "skipped",
            skipReason: V2_SKIP_REASON,
        });
        // 内核只校验非空：显式守卫，防止后续改成空串/undefined 又静默回归
        expect(typeof call!.payload.skipReason).toBe("string");
        expect(call!.payload.skipReason.trim().length).toBeGreaterThan(0);
        expect(call!.payload.updatedAt).toBeGreaterThan(0);
        // operationID 仍保留，保证写入幂等语义不回退
        expect(typeof call!.payload.operationID).toBe("string");
        expect(call!.payload.operationID.length).toBeGreaterThan(0);
    });

    it("4b. [P0] manager.svelte 在 V2 Active 下恢复走 resume、全局删除走 remove、集内移卡传真实 cardIDs + include/automatic/exclude", async () => {
        const captured: Array<{ url: string; payload: any }> = [];
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/listEntities") {
                return {
                    code: 0,
                    data: {
                        entities: [
                            { entityID: "rs-manual", entityType: "reviewSet", payload: { name: "手动集" } },
                            { entityID: "rs-dyn", entityType: "reviewSet", payload: { name: "动态集", queryAST: { version: 1, root: { operator: "matchAll" } } } },
                        ],
                    },
                } as any;
            }
            if (url === "/api/flashcard/summarizeReviewSets") {
                return {
                    code: 0,
                    data: { summaries: { "rs-manual": { reviewSetID: "rs-manual", cards: 1, due: 1 }, "rs-dyn": { reviewSetID: "rs-dyn", cards: 1, due: 1 } } },
                } as any;
            }
            if (url === "/api/flashcard/previewReviewSet" || url === "/api/flashcard/queryCards") {
                return {
                    code: 0,
                    data: {
                        total: 1,
                        cards: [{
                            card: { id: "real-card-id-1", sourceID: "src-1" },
                            sourceType: "qa",
                            sourceBlockID: "blk-row-1",
                            sourceTitle: "测试卡一",
                            references: [{ entityID: "blk-row-1", entityType: "block" }],
                            reviewState: { cardID: "real-card-id-1", state: "review", reps: 1, lapses: 0, suspended: true },
                        }],
                    },
                } as any;
            }
            return { code: 0, data: {} } as any;
        });

        vi.spyOn(dialogLib, "confirmDialog").mockImplementation((opts: any) => {
            void opts?.confirm?.(document.createElement("div"));
        });
        const ctx: any = {
            i18n: zh,
            app: {},
            uiMode: "advanced",
            getV2State: () => "Active",
            savedFilters: () => [],
            saveFilter: vi.fn(),
            deleteFilter: vi.fn(),
            getLeechCards: () => [],
            isNewBlock: () => false,
            getLapsesMap: () => ({}),
            getDueBlockIDs: vi.fn().mockResolvedValue([]),
            deckScope: { id: "rs-manual", name: "手动集" },
        };

        render(Manager, { ctx });
        await screen.findByRole("button", { name: /测试卡一/ });

        // 1) 恢复卡片 -> manageCards action="resume" (绝不传 "unsuspend")
        await fireEvent.click(screen.getByRole("checkbox", { name: /blk-row-1/ }));
        await fireEvent.click(screen.getByRole("button", { name: /恢复/ }));
        await waitFor(() => {
            const resumeCall = captured.find(c => c.url === "/api/flashcard/manageCards");
            expect(resumeCall).toBeTruthy();
            expect(resumeCall!.payload.action).toBe("resume");
            expect(resumeCall!.payload.cardIDs).toEqual(["real-card-id-1"]);
        });

        await waitFor(() => {
            const rowBtn = screen.getByRole("button", { name: /测试卡一/ }) as HTMLButtonElement;
            expect(rowBtn.disabled).toBe(false);
        });

        // 2) 移动卡包 -> 目标包 include + 来源手动包 automatic + 传真实 cardIDs
        captured.length = 0;
        await fireEvent.click(screen.getByRole("checkbox", { name: /blk-row-1/ }));
        await fireEvent.click(screen.getByRole("button", { name: /移动到卡组/ }));
        const modal = await screen.findByRole("dialog");
        const select = modal.querySelector("select") as HTMLSelectElement;
        await fireEvent.change(select, { target: { value: "rs-dyn" } });
        await fireEvent.click(screen.getByRole("button", { name: "确认" }));
        await waitFor(() => {
            const memCalls = captured.filter(c => c.url === "/api/flashcard/setReviewSetMemberships");
            expect(memCalls).toHaveLength(2);
            expect(memCalls[0].payload).toMatchObject({ reviewSetID: "rs-dyn", cardIDs: ["real-card-id-1"], mode: "include" });
            expect(memCalls[1].payload).toMatchObject({ reviewSetID: "rs-manual", cardIDs: ["real-card-id-1"], mode: "automatic" });
        });
        // 等待批量移动真正收口（关弹窗 + 列表刷新）后再做下一次选择；
        // 仅等待请求被捕获会在写请求 resolve 前提前进入下一步，导致 selected 被清空。
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

        await waitFor(() => {
            const rowBtn = screen.getByRole("button", { name: /测试卡一/ }) as HTMLButtonElement;
            expect(rowBtn.disabled).toBe(false);
        });

        // 3) 批量移除自手动包 -> setReviewSetMemberships mode="automatic" + cardIDs=["real-card-id-1"]
        captured.length = 0;
        await fireEvent.click(screen.getByRole("checkbox", { name: /blk-row-1/ }));
        await fireEvent.click(screen.getByRole("button", { name: zh.manager.batchRemove }));
        await waitFor(() => {
            const removeMem = captured.find(c => c.url === "/api/flashcard/setReviewSetMemberships");
            expect(removeMem).toBeTruthy();
            expect(removeMem!.payload).toMatchObject({
                reviewSetID: "rs-manual",
                cardIDs: ["real-card-id-1"],
                mode: "automatic",
            });
        });

        cleanup();

        // 4) 动态集移除走 mode="exclude"；全库视图删卡走 manageCards action="remove" (绝不传 "delete")
        captured.length = 0;
        render(Manager, {
            ctx: {
                ...ctx,
                deckScope: { id: "rs-dyn", name: "动态集", isDynamic: true },
            },
        });
        await screen.findByRole("button", { name: /测试卡一/ });
        await fireEvent.click(screen.getByRole("checkbox", { name: /blk-row-1/ }));
        await fireEvent.click(screen.getByRole("button", { name: zh.manager.batchRemove }));
        await waitFor(() => {
            const excludeMem = captured.find(c => c.url === "/api/flashcard/setReviewSetMemberships");
            expect(excludeMem!.payload).toMatchObject({ reviewSetID: "rs-dyn", cardIDs: ["real-card-id-1"], mode: "exclude" });
        });

        cleanup();
        captured.length = 0;
        render(Manager, { ctx: { ...ctx, deckScope: { id: "rs-manual", name: "手动集" } } });
        const rowMainBtn = await screen.findByRole("button", { name: /测试卡一/ });
        await fireEvent.keyDown(rowMainBtn, { key: "Delete" });
        await waitFor(() => {
            const removeOneMem = captured.find(c => c.url === "/api/flashcard/setReviewSetMemberships");
            expect(removeOneMem).toBeTruthy();
            expect(removeOneMem!.payload).toMatchObject({
                reviewSetID: "rs-manual",
                cardIDs: ["real-card-id-1"],
                mode: "automatic",
            });
        });

        cleanup();
        captured.length = 0;
        render(Manager, { ctx: { ...ctx, deckScope: undefined } });
        await screen.findByRole("button", { name: /测试卡一/ });
        await fireEvent.click(screen.getByRole("checkbox", { name: /blk-row-1/ }));
        await fireEvent.click(screen.getByRole("button", { name: zh.manager.batchRemove }));
        await waitFor(() => {
            const rmCall = captured.find(c => c.url === "/api/flashcard/manageCards");
            expect(rmCall!.payload).toMatchObject({ action: "remove", cardIDs: ["real-card-id-1"] });
        });
        expect(captured.some(c => c.url === "/api/flashcard/manageCards" && c.payload?.action === "delete")).toBe(false);
    });

    it("6. [P1] V2 sourceType 完整枚举对齐及 buildV2FacePlan 正确分流 qa / basic 正反面", () => {
        for (const requiredType of [
            "block",
            "multi-block",
            "qa",
            "cloze",
            "ordered",
            "image-occlusion",
            "choice",
            "multi-line",
            "typed-answer",
            "anki",
            "av-row",
            "plugin",
        ] as const) {
            expect(V2_SOURCE_TYPES).toContain(requiredType);
        }

        const qaForward = buildV2FacePlan({
            card: { id: "c-qa-1", variantKey: "forward", variantData: {} },
            source: { sourceType: "qa" },
            references: [
                { entityID: "blk-q", entityType: "block", role: "question", sort: 0 },
                { entityID: "blk-a", entityType: "block", role: "answer", sort: 1 },
            ],
        });
        expect(qaForward.frontRefIDs).toEqual(["blk-q"]);
        expect(qaForward.backRefIDs).toEqual(["blk-a"]);
        expect(qaForward.isMultiBlock).toBe(true);

        const qaReverse = buildV2FacePlan({
            card: { id: "c-qa-2", variantKey: "reverse", variantData: { direction: "backward" } },
            source: { sourceType: "qa" },
            references: [
                { entityID: "blk-q", entityType: "block", role: "question", sort: 0 },
                { entityID: "blk-a", entityType: "block", role: "answer", sort: 1 },
            ],
        });
        expect(qaReverse.frontRefIDs).toEqual(["blk-a"]);
        expect(qaReverse.backRefIDs).toEqual(["blk-q"]);
    });

    it("8. [高价值闭环] V2 Active 移卡闭环：组内移出走 setReviewSetMemberships，无 deckID 只退组保留卡源并回读，3.8.x Classic 保持不变", async () => {
        const captured: Array<{ url: string; payload: any }> = [];
        const riffSpy = vi.spyOn(riffApi, "removeRiffCards").mockResolvedValue(null);
        const getRiffByBlockSpy = vi.spyOn(riffApi, "getRiffCardsByBlockIDs").mockResolvedValue({ blocks: [] });
        // 模拟内核真实状态：删除动作执行前 queryCards 能查到卡，执行后查不到。
        let v2CardPresent = true;
        // V2 review set 归属：无 deckID 时只解除成员关系，卡与源保留。
        let membershipPresent = true;
        const v2CardRow = {
            card: { id: "c-v2-del-1", sourceID: "src-v2-del-1" },
            sourceType: "block",
            sourceBlockID: "blk-v2-del-1",
            references: [{ entityID: "blk-v2-del-1", entityType: "block" }],
        };

        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/queryCards") {
                return {
                    code: 0,
                    data: { cards: v2CardPresent ? [v2CardRow] : [] },
                } as any;
            }
            if (url === "/api/flashcard/listEntities") {
                return {
                    code: 0,
                    data: { entities: [{ entityID: "rs-all", entityType: "reviewSet", payload: { name: "默认组" } }] },
                } as any;
            }
            if (url === "/api/flashcard/previewReviewSet") {
                return {
                    code: 0,
                    data: { cards: membershipPresent ? [v2CardRow] : [], total: membershipPresent ? 1 : 0 },
                } as any;
            }
            if (url === "/api/flashcard/setReviewSetMemberships") {
                membershipPresent = false;
                return { code: 0, data: {} } as any;
            }
            if (url === "/api/flashcard/manageCards" && payload?.action === "remove") {
                v2CardPresent = false;
                return { code: 0, data: {} } as any;
            }
            if (url === "/api/flashcard/manageSourceLifecycle") {
                v2CardPresent = false;
                return { code: 0, data: {} } as any;
            }
            if (url === "/api/flashcard/getEntity") {
                return {
                    code: 0,
                    data: {
                        found: true,
                        revision: {
                            entityType: "reviewSet",
                            entityID: payload.entityID,
                            revisionID: "rev-1",
                            payload: payload.entityID === "rs-dyn"
                                ? { id: "rs-dyn", name: "动态", queryAST: { version: 1, root: { operator: "matchAll" } } }
                                : { id: "rs-man", name: "手动" },
                        },
                    },
                } as any;
            }
            return { code: 0, data: {} } as any;
        });

        const relations: CardRelationsData = {
            version: 1,
            relations: [{ from: "blk-v2-del-1", to: "blk-other", type: "prerequisite" }],
        };
        const mutateRelations = vi.fn(async (cb: (next: CardRelationsData) => void) => cb(relations));

        // 8a. 从手动自定义卡包移卡 -> mode: "automatic"，不删 relations
        const resManual = await removeCardsFromDeckFlow(["blk-v2-del-1"], relations, mutateRelations, {
            deckID: "rs-man",
            v2State: "Active",
        });
        expect(resManual.hadCards).toBe(true);
        expect(captured.find(c => c.url === "/api/flashcard/setReviewSetMemberships")?.payload).toMatchObject({
            reviewSetID: "rs-man",
            cardIDs: ["c-v2-del-1"],
            mode: "automatic",
        });
        expect(riffSpy).not.toHaveBeenCalled();
        expect(getRiffByBlockSpy).not.toHaveBeenCalled();
        expect(relations.relations).toHaveLength(1);

        // 8b. 从动态自定义卡包移卡 -> mode: "exclude"
        captured.length = 0;
        await removeCardsFromDeckFlow(["blk-v2-del-1"], relations, mutateRelations, {
            deckID: "rs-dyn",
            v2State: "Active",
        });
        expect(captured.find(c => c.url === "/api/flashcard/setReviewSetMemberships")?.payload).toMatchObject({
            reviewSetID: "rs-dyn",
            cardIDs: ["c-v2-del-1"],
            mode: "exclude",
        });

        // 8c. 块菜单不传 deckID -> 只解除卡组归属、保留卡源与块；回读确认归属已清（孙堃 Ruling msg#13855）
        captured.length = 0;
        v2CardPresent = true;
        membershipPresent = true;
        const markBlockRemoved = vi.fn();
        const plugin: any = {
            flashcardV2: { state: "Active" },
            cardRelations: relations,
            cardRelationsMutations: mutateRelations,
            v2SourceIndex: { markBlockRemoved },
            i18n: zh,
            showNotice: vi.fn(),
        };
        const pluginRes = await removePluginCardsFromDeck(plugin, ["blk-v2-del-1"]);
        expect(pluginRes.success).toBe(true);
        // 不删源、不删卡：只调用成员关系移除
        expect(captured.some(c => c.url === "/api/flashcard/manageSourceLifecycle")).toBe(false);
        expect(captured.some(c => c.url === "/api/flashcard/manageCards")).toBe(false);
        expect(captured.find(c => c.url === "/api/flashcard/setReviewSetMemberships")?.payload).toMatchObject({
            reviewSetID: "rs-all",
            cardIDs: ["c-v2-del-1"],
            mode: "automatic",
        });
        // 回读发生：previewReviewSet 在移除后再次调用
        expect(captured.filter(c => c.url === "/api/flashcard/previewReviewSet").length).toBeGreaterThanOrEqual(2);
        // 卡仍保留在库，不能把本地索引标记为已移除
        expect(markBlockRemoved).not.toHaveBeenCalled();
        expect(plugin.showNotice).toHaveBeenCalledWith(zh.deckRemovedKeepCard, 2400, "info");
        expect(relations.relations).toHaveLength(1);
        expect(riffSpy).not.toHaveBeenCalled();

        // 8c-2. manageSourceLifecycle 返回成功但实际未删：不得当作成功，必须回落 manageCards(remove)
        captured.length = 0;
        v2CardPresent = true;
        const origImpl = vi.spyOn(siyuanMod, "fetchSyncPost").getMockImplementation()!;
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            if (url === "/api/flashcard/manageSourceLifecycle") {
                // 返回 code:0，但不清空 v2CardPresent —— 模拟内核忽略删除
                captured.push({ url, payload });
                return { code: 0, data: {} } as any;
            }
            return origImpl(url, payload);
        });
        const fallbackDelRes = await removeV2CardsByBlockIDs({ blockIDs: ["blk-v2-del-1"] });
        expect(fallbackDelRes.hadCards).toBe(true);
        expect(fallbackDelRes.verified).toBe(true);
        expect(captured.find(c => c.url === "/api/flashcard/manageSourceLifecycle")?.payload).toMatchObject({
            sourceID: "src-v2-del-1",
            action: "delete",
        });
        expect(captured.find(c => c.url === "/api/flashcard/manageCards")?.payload).toMatchObject({
            action: "remove",
            cardIDs: ["c-v2-del-1"],
        });

        // 8c-3. 成员接口返回成功但实际未解除归属：回读仍命中 -> 报「移除未生效」，绝不提示已移出
        captured.length = 0;
        v2CardPresent = true;
        membershipPresent = true;
        const failingPlugin: any = {
            flashcardV2: { state: "Active" },
            cardRelations: { version: 1, relations: [] },
            cardRelationsMutations: vi.fn(async () => {}),
            v2SourceIndex: { markBlockRemoved: vi.fn() },
            i18n: zh,
            showNotice: vi.fn(),
        };
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            captured.push({ url, payload });
            if (url === "/api/flashcard/listEntities") {
                return { code: 0, data: { entities: [{ entityID: "rs-all", entityType: "reviewSet", payload: { name: "默认组" } }] } } as any;
            }
            if (url === "/api/flashcard/previewReviewSet") {
                // 内核忽略成员移除：回读仍是这张卡
                return { code: 0, data: { cards: [v2CardRow], total: 1 } } as any;
            }
            if (url === "/api/flashcard/setReviewSetMemberships") return { code: 0, data: {} } as any;
            return origImpl(url, payload);
        });
        const failedRes = await removePluginCardsFromDeck(failingPlugin, ["blk-v2-del-1"]);
        expect(failedRes.success).toBe(false);
        expect(failedRes.removedCount).toBe(0);
        expect(failingPlugin.showNotice).toHaveBeenCalledWith(zh.deckRemoveFailed, 3200, "error");
        expect(failingPlugin.v2SourceIndex.markBlockRemoved).not.toHaveBeenCalled();

        // 8d. 3.8.x Classic Riff 回退不受影响
        captured.length = 0;
        getRiffByBlockSpy.mockResolvedValueOnce({
            blocks: [{ id: "blk-legacy-1", ial: '{: custom-riff-decks="d-old"}' }],
        } as any);
        const legacyRes = await removeCardsFromDeckFlow(["blk-legacy-1"], { version: 1, relations: [] }, vi.fn(async () => {}), {
            v2State: null,
        });
        expect(legacyRes.hadCards).toBe(true);
        expect(riffSpy).toHaveBeenCalledWith("d-old", ["blk-legacy-1"]);
        expect(captured.some(c => c.url.startsWith("/api/flashcard/"))).toBe(false);
    });

    it("9. [3.9.0-beta.2] loadDueQueueDualTrack 区分 V2 Source UUID 与真实思源块 ID，V2SourceIndex 同步优先提取 sourceBlockID", async () => {
        const UUID_SRC_BLOCK = "11111111-2222-4333-8444-555555555551";
        const UUID_SRC_ANKI = "11111111-2222-4333-8444-555555555552";
        const REAL_BLOCK = "20261203120000-realb2k";

        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            if (url === "/api/flashcard/startSession") {
                return { code: 0, data: { session: { id: payload.sessionID } } } as any;
            }
            if (url === "/api/flashcard/getSessionQueue") {
                return {
                    code: 0,
                    data: {
                        cards: [
                            {
                                card: { id: "c-real-1", sourceID: UUID_SRC_BLOCK },
                                reviewState: { cardID: "c-real-1", state: "new", reps: 0, lapses: 0 },
                                sessionCard: { id: "sc-1", cardID: "c-real-1", sessionID: payload.sessionID, status: "queued" },
                            },
                            {
                                card: { id: "c-anki-2", sourceID: UUID_SRC_ANKI, variantData: { front: "Q", back: "A" } },
                                reviewState: { cardID: "c-anki-2", state: "review", reps: 2, lapses: 0 },
                                sessionCard: { id: "sc-2", cardID: "c-anki-2", sessionID: payload.sessionID, status: "queued" },
                            },
                        ],
                    },
                } as any;
            }
            if (url === "/api/flashcard/queryCards") {
                return {
                    code: 0,
                    data: {
                        total: 2,
                        cards: [
                            {
                                card: { id: "c-real-1", sourceID: UUID_SRC_BLOCK },
                                sourceType: "quick",
                                sourceBlockID: REAL_BLOCK,
                                references: [{ entityID: REAL_BLOCK, entityType: "block", role: "content" }],
                            },
                            {
                                card: { id: "c-anki-2", sourceID: UUID_SRC_ANKI, variantData: { front: "Q", back: "A" } },
                                sourceType: "anki",
                                references: [],
                            },
                        ],
                    },
                } as any;
            }
            return { code: 0, data: {} } as any;
        });

        const due = await loadDueQueueDualTrack({ v2State: "Active", scopeKey: "" });
        expect(due.cards).toHaveLength(2);
        expect(due.cards[0]).toMatchObject({
            cardID: "c-real-1",
            blockID: REAL_BLOCK,
            v2SourceID: UUID_SRC_BLOCK,
            v2HasBlockRef: true,
            v2SourceType: "quick",
        });
        expect(due.cards[1]).toMatchObject({
            cardID: "c-anki-2",
            blockID: UUID_SRC_ANKI,
            v2SourceID: UUID_SRC_ANKI,
            v2HasBlockRef: false,
            v2SourceType: "anki",
            v2Front: "Q",
            v2Back: "A",
        });

        const idx = new V2SourceIndex();
        idx.ingestCards([
            {
                card: { id: "c-real-1", sourceID: UUID_SRC_BLOCK },
                sourceType: "quick",
                sourceBlockID: REAL_BLOCK,
            },
        ]);
        expect(idx.hasBlock(REAL_BLOCK)).toBe(true);
        expect(idx.hasBlock(UUID_SRC_BLOCK)).toBe(false);
        expect(idx.getBlockIDByCardID("c-real-1")).toBe(REAL_BLOCK);
    });

    it("10. [audit-cards-v2-fix] fetchV2CardDetailsMap 短 deadline 并发受限不拖慢队列，mergeV2DetailFields 字段级深度合并", async () => {
        // 10a. 500 张缺引用卡（5 批 queryFlashcards）全部挂起/超时 -> 受短 deadline 保护快速降级返回原始队列
        let queryBatchCount = 0;
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            if (url === "/api/flashcard/startSession") {
                return { code: 0, data: { session: { id: payload.sessionID } } } as any;
            }
            if (url === "/api/flashcard/getSessionQueue") {
                const cards = Array.from({ length: 500 }, (_, i) => ({
                    card: { id: `c-hang-${i}`, sourceID: `uuid-hang-${i}` },
                    reviewState: { cardID: `c-hang-${i}`, state: "new", reps: 0, lapses: 0 },
                    sessionCard: { id: `sc-${i}`, cardID: `c-hang-${i}`, sessionID: payload.sessionID, status: "queued" },
                }));
                return { code: 0, data: { cards } } as any;
            }
            if (url === "/api/flashcard/queryCards") {
                queryBatchCount++;
                if (queryBatchCount === 1) {
                    return {
                        code: 0,
                        data: {
                            cards: [{
                                card: { id: "c-hang-0", sourceID: "uuid-hang-0" },
                                sourceBlockID: "20261203120000-fast001",
                            }],
                        },
                    } as any;
                }
                // 其余批次模拟挂起，验证总 deadline 兜底不阻塞
                return new Promise(() => {}) as any;
            }
            return { code: 0, data: {} } as any;
        });

        const t0 = Date.now();
        const hungRes = await loadDueQueueDualTrack({
            v2State: "Active",
            scopeKey: "",
            detailEnrichDeadlineMs: 120,
        });
        const elapsedMs = Date.now() - t0;
        expect(elapsedMs).toBeLessThan(1000);
        expect(queryBatchCount).toBeLessThanOrEqual(4); // 首批迅速完成 + 最多 3 路并发挂起即触及 deadline
        expect(hungRes.cards).toHaveLength(500);
        expect(hungRes.cards[0].blockID).toBe("20261203120000-fast001");
        expect(hungRes.cards[1].blockID).toBe("uuid-hang-1");

        // 10b. 字段级深度合并：session item 已带不完整 source:{sourceType} 与空 references:[]，detail 通过 source.primaryRefID / references 补齐真实块 ID
        vi.spyOn(siyuanMod, "fetchSyncPost").mockImplementation(async (url: string, payload?: any) => {
            if (url === "/api/flashcard/startSession") {
                return { code: 0, data: { session: { id: payload.sessionID } } } as any;
            }
            if (url === "/api/flashcard/getSessionQueue") {
                return {
                    code: 0,
                    data: {
                        cards: [
                            {
                                card: { id: "c-deep-1", sourceID: "uuid-deep-1" },
                                source: { sourceType: "block" },
                                references: [],
                                reviewState: { cardID: "c-deep-1", state: "new", reps: 0, lapses: 0 },
                                sessionCard: { id: "sc-d1", cardID: "c-deep-1", sessionID: payload.sessionID, status: "queued" },
                            },
                            {
                                card: { id: "c-deep-2", sourceID: "uuid-deep-2" },
                                source: { sourceType: "plugin" },
                                references: [],
                                reviewState: { cardID: "c-deep-2", state: "new", reps: 0, lapses: 0 },
                                sessionCard: { id: "sc-d2", cardID: "c-deep-2", sessionID: payload.sessionID, status: "queued" },
                            },
                        ],
                    },
                } as any;
            }
            if (url === "/api/flashcard/queryCards") {
                return {
                    code: 0,
                    data: {
                        cards: [
                            {
                                card: { id: "c-deep-1", sourceID: "uuid-deep-1" },
                                source: {
                                    primaryRefID: "20261203120000-deep001",
                                    pluginData: { front: "深度正面", back: "深度背面" },
                                },
                            },
                            {
                                card: { id: "c-deep-2", sourceID: "uuid-deep-2" },
                                references: [{ entityID: "20261203120000-deep002", entityType: "block", role: "content" }],
                            },
                        ],
                    },
                } as any;
            }
            return { code: 0, data: {} } as any;
        });

        const deepRes = await loadDueQueueDualTrack({ v2State: "Active", scopeKey: "" });
        expect(deepRes.cards[0]).toMatchObject({
            cardID: "c-deep-1",
            blockID: "20261203120000-deep001",
            v2SourceID: "uuid-deep-1",
            v2HasBlockRef: true,
            v2SourceType: "block",
            v2Front: "深度正面",
            v2Back: "深度背面",
        });
        expect(deepRes.cards[1]).toMatchObject({
            cardID: "c-deep-2",
            blockID: "20261203120000-deep002",
            v2SourceID: "uuid-deep-2",
            v2HasBlockRef: true,
            v2SourceType: "plugin",
        });

        // 直接单测 mergeV2DetailFields + resolveV2BlockID
        const itemSample: any = {
            card: { id: "c-s", sourceID: "uuid-s" },
            source: { sourceType: "qa", pluginData: { extra: "keep" } },
            references: [],
        };
        mergeV2DetailFields(itemSample, {
            source: { primaryRefID: "20261203120000-merged1", pluginData: { front: "F" } },
            references: [{ entityID: "20261203120000-merged1", entityType: "block" }],
        });
        expect(itemSample.source.sourceType).toBe("qa");
        expect(itemSample.source.pluginData).toEqual({ extra: "keep", front: "F" });
        expect(resolveV2BlockID(itemSample)).toBe("20261203120000-merged1");
    });
});

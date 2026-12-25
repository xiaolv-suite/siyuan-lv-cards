/**
 * topic#180 W1 · review.svelte 复习链路回归：
 * 1) 撤销必须等内核回执（await 前不本地回滚/恢复；失败保留现场不报成功）
 * 2) undoBlocked 时诚实提示，不调用 undoReview、不本地假撤销
 * 3) 消费 getSessionQueue.repeatDue 进入等候页并显示倒计时；提前作答经 learnAhead 评分
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";

const mocks = vi.hoisted(() => ({
    fetchSyncPost: vi.fn(),
    getBlockDOM: vi.fn(),
    getBlockAttrs: vi.fn(),
    sqlQuery: vi.fn(),
    getNotebooks: vi.fn(),
    showMessage: vi.fn(),
}));

vi.mock("svelte/transition", () => ({ fade: () => ({ duration: 0, css: () => "" }) }));
vi.mock("siyuan", () => ({
    openTab: vi.fn(),
    showMessage: mocks.showMessage,
    fetchSyncPost: mocks.fetchSyncPost,
}));
vi.mock("@/api/siyuan", () => ({
    getNotebooks: mocks.getNotebooks,
    getBlockAttrs: mocks.getBlockAttrs,
    getBlockDOM: mocks.getBlockDOM,
    setBlockAttrs: vi.fn().mockResolvedValue(undefined),
    sqlQuery: mocks.sqlQuery,
    fetchKernelBlockBreadcrumbs: vi.fn().mockResolvedValue([]),
    canOpenMobileFile: () => false,
    openMobileFile: vi.fn(),
    createSiYuanProtyle: vi.fn(() => null),
}));
vi.mock("@/api/due-shared", () => ({
    dueCache: { get: vi.fn().mockResolvedValue({ unreviewedCount: 1 }) },
    invalidateDueCache: vi.fn(),
}));

import Review from "../src/ui/review.svelte";
import zh from "../public/i18n/zh-CN.json";

function makeCtx(overrides: Record<string, any> = {}) {
    return {
        i18n: zh,
        app: {},
        getV2State: () => "Active",
        settings: () => ({
            ratingStyle: "four",
            timeoutMode: "off",
            timeoutSeconds: 60,
            randomOrder: false,
            cardMaxWidth: 720,
            typingEnabled: false,
            typingStrict: false,
            choiceEnabled: false,
            mixedRotation: false,
            ttsEnabled: false,
            ttsRate: 1,
            ttsVoice: "",
            batchLimit: 0,
            dictationEnabled: false,
            requeueAgain: false,
            dailyReviewTarget: 20,
            cardFontScale: 1,
            ratingDensity: "cozy",
            sfxEnabled: false,
            sfxStyle: "chime",
            hideMetaUntilAnswer: false,
            reverseOrder: false,
            answerTimeCapSec: 60,
            leechThreshold: 4,
            dailyTipEnabled: false,
        }),
        appendRevlog: vi.fn(),
        rollbackRevlog: vi.fn(),
        getRevlog: () => ({ version: 1, entries: [], days: {} }),
        isSuspendedToday: () => false,
        suspendToday: vi.fn(),
        openDashboard: vi.fn(),
        onScopePersist: vi.fn(),
        getSessionState: () => null,
        saveSessionState: vi.fn(),
        clearSessionState: vi.fn(),
        emitSessionFinished: vi.fn(),
        getContextBlocks: vi.fn().mockResolvedValue([]),
        ...overrides,
    } as any;
}

const pendingCard = (id: string, sourceID: string, reviewState: Record<string, any> = {}) => ({
    card: { id, sourceID },
    reviewState: { cardID: id, state: "review", reps: 2, lapses: 0, stability: 8, difficulty: 5, stateRevisionID: `rev-${id}`, ...reviewState },
    sessionCard: { id: `sc-${id}`, cardID: id, status: "queued" },
});

function baseHandlers(overrides: Record<string, (payload: any) => any> = {}) {
    return {
        listEntities: () => ({ code: 0, data: { entities: [{ entityID: "rs-1", payload: { name: "V2卡组" } }, { entityID: "rs-2", payload: { name: "目标卡组" } }] } }),
        summarizeReviewSets: () => ({ code: 0, data: { summaries: { "rs-1": { reviewSetID: "rs-1", cards: 2, due: 2 } } } }),
        getStatistics: () => ({ code: 0, data: { overview: { currentCards: 2, reviewStates: { new: 0, learning: 0, review: 2, relearning: 0 } }, dashboard: { pastDue: 2 } } }),
        startSession: (payload: any) => ({ code: 0, data: { session: { id: payload.sessionID } } }),
        getRenderModel: (payload: any) => {
            if (payload.cardID === "card-v2-1") {
                return {
                    code: 0,
                    data: {
                        card: { id: "card-v2-1", sourceID: "blk-front" },
                        source: { sourceType: "basic" },
                        reviewState: { cardID: "card-v2-1", state: "review", reps: 2, lapses: 0, stability: 8, difficulty: 5 },
                        references: [
                            { entityID: "blk-front", entityType: "block", role: "question", sort: 0 },
                            { entityID: "blk-back", entityType: "block", role: "answer", sort: 1 },
                        ],
                    },
                };
            }
            return {
                code: 0,
                data: {
                    card: { id: payload.cardID, sourceID: "blk-next" },
                    source: { sourceType: "basic" },
                    reviewState: { cardID: payload.cardID, state: "review", reps: 1, lapses: 0, stability: 5, difficulty: 5 },
                    references: [{ entityID: "blk-next", entityType: "block", role: "question", sort: 0 }],
                },
            };
        },
        ...overrides,
    };
}

function installFetch(handlers: Record<string, (payload: any) => any>, captured?: Array<{ url: string; payload: any }>) {
    mocks.fetchSyncPost.mockImplementation(async (url: string, payload?: any) => {
        captured?.push({ url, payload });
        const key = url.replace("/api/flashcard/", "");
        const h = handlers[key];
        if (h) return h(payload) as any;
        return { code: 0, data: {} } as any;
    });
}

describe("topic#180 W1 · review.svelte 撤销回执 / undoBlocked / repeatDue + learnAhead", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getNotebooks.mockResolvedValue([]);
        mocks.getBlockAttrs.mockResolvedValue({});
        mocks.sqlQuery.mockImplementation(async (stmt: string) => {
            if (stmt.includes("hpath")) return [{ hpath: "/数学/极限" }];
            if (stmt.includes("markdown FROM blocks")) {
                return [
                    { id: "blk-front", markdown: "多块卡正面题干" },
                    { id: "blk-next", markdown: "下一张 ==答案==" },
                ];
            }
            return [];
        });
        mocks.getBlockDOM.mockImplementation(async (id: string) => {
            if (id === "blk-front") return `<div data-node-id="blk-front" class="p"><div contenteditable="true">多块卡正面题干</div></div>`;
            if (id === "blk-back") return `<div data-node-id="blk-back" class="p"><div contenteditable="true">多块卡隐藏背面答案</div></div>`;
            return `<div data-node-id="${id}" class="p"><div contenteditable="true">下一张 <span data-type="mark">答案</span></div></div>`;
        });
    });

    afterEach(() => cleanup());

    it("撤销必须等 undoReview 内核回执：回执前不 rollbackRevlog、不恢复旧卡；回执成功后才恢复", async () => {
        let resolveUndo!: (value: any) => void;
        const undoDeferred = new Promise(resolve => { resolveUndo = resolve; });
        let reviewDone = false;
        const captured: Array<{ url: string; payload: any }> = [];
        installFetch(baseHandlers({
            getSessionQueue: () => ({
                code: 0,
                data: {
                    cards: reviewDone
                        ? [pendingCard("card-v2-2", "blk-next")]
                        : [pendingCard("card-v2-1", "blk-front"), pendingCard("card-v2-2", "blk-next")],
                },
            }),
            reviewCard: () => {
                reviewDone = true;
                return { code: 0, data: { event: { eventID: "evt-undo-1" }, buriedSiblingIDs: [], reviewState: { stateRevisionID: "rev-a" } } };
            },
            undoReview: () => undoDeferred,
        }), captured);

        const ctx = makeCtx();
        render(Review, { ctx });
        const content = await screen.findByTestId("review-card-content");
        expect(content.textContent).toContain("多块卡正面题干");
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("多块卡隐藏背面答案"));
        await fireEvent.click(screen.getByRole("button", { name: /良好/ }));
        await waitFor(() => expect(ctx.appendRevlog).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("下一张"));

        const undoBtn = await screen.findByRole("button", { name: /撤销上一步/ }) as HTMLButtonElement;
        await waitFor(() => expect(undoBtn.disabled).toBe(false));
        await fireEvent.click(undoBtn);
        await waitFor(() => expect(captured.some(c => c.url === "/api/flashcard/undoReview")).toBe(true));
        const undoCall = captured.find(c => c.url === "/api/flashcard/undoReview")!;
        expect(undoCall.payload).toMatchObject({ reviewEventID: "evt-undo-1", cardID: "card-v2-1" });
        // 回执尚未返回：绝不回滚本地 revlog / 恢复旧卡 / 报撤销成功
        expect(ctx.rollbackRevlog).not.toHaveBeenCalled();
        expect(screen.getByTestId("review-card-content").textContent).toContain("下一张");
        expect(mocks.showMessage).not.toHaveBeenCalledWith(zh.review.undoDone, expect.anything(), "info");

        resolveUndo({ code: 0, data: {} });
        await waitFor(() => expect(ctx.rollbackRevlog).toHaveBeenCalledWith("card-v2-1"));
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("多块卡正面题干"));
        expect(mocks.showMessage).toHaveBeenCalledWith(zh.review.undoDone, 1500, "info");
    });

    it("undoBlocked：内核标记本轮移出卡包的卡不可撤销，界面诚实报错、不调用 undoReview、不回滚本地", async () => {
        vi.clearAllMocks();
        mocks.getNotebooks.mockResolvedValue([]);
        mocks.getBlockAttrs.mockResolvedValue({});
        mocks.sqlQuery.mockImplementation(async (stmt: string) => {
            if (stmt.includes("hpath")) return [{ hpath: "/数学/极限" }];
            if (stmt.includes("markdown FROM blocks")) return [{ id: "blk-front", markdown: "多块卡正面题干" }, { id: "blk-next", markdown: "下一张 ==答案==" }];
            return [];
        });
        mocks.getBlockDOM.mockImplementation(async (id: string) => {
            if (id === "blk-front") return `<div data-node-id="blk-front" class="p"><div contenteditable="true">多块卡正面题干</div></div>`;
            if (id === "blk-back") return `<div data-node-id="blk-back" class="p"><div contenteditable="true">多块卡隐藏背面答案</div></div>`;
            return `<div data-node-id="${id}" class="p"><div contenteditable="true">下一张 <span data-type="mark">答案</span></div></div>`;
        });
        const captured: Array<{ url: string; payload: any }> = [];
        let reviewDone = false;
        installFetch(baseHandlers({
            getSessionQueue: () => ({
                code: 0,
                data: {
                    cards: [
                        pendingCard("card-v2-1", "blk-front"),
                        pendingCard("card-v2-2", "blk-next"),
                        {
                            card: { id: "card-v2-1", sourceID: "blk-front" },
                            reviewState: { cardID: "card-v2-1", state: "review", reps: 3, stateRevisionID: "rev-card-v2-1" },
                            sessionCard: { id: "sc-card-v2-1", cardID: "card-v2-1", status: "reviewed" },
                            undoBlocked: true,
                        },
                    ],
                },
            }),
            reviewCard: () => {
                reviewDone = true;
                return { code: 0, data: { event: { eventID: "evt-blocked" }, buriedSiblingIDs: [], reviewState: { stateRevisionID: "rev-card-v2-1" } } };
            },
            undoReview: () => ({ code: 0, data: {} }),
        }), captured);

        const ctx = makeCtx();
        render(Review, { ctx });
        const content = await screen.findByTestId("review-card-content");
        expect(content.textContent).toContain("多块卡正面题干");
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("多块卡隐藏背面答案"));
        await fireEvent.click(screen.getByRole("button", { name: /良好/ }));
        await waitFor(() => expect(ctx.appendRevlog).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("下一张"));

        const undoBtn = await screen.findByRole("button", { name: /撤销上一步/ }) as HTMLButtonElement;
        await waitFor(() => expect(undoBtn.disabled).toBe(false));
        await fireEvent.click(undoBtn);
        await waitFor(() => expect(mocks.showMessage).toHaveBeenCalledWith(zh.review.undoBlocked, 3600, "error"));
        expect(captured.some(c => c.url === "/api/flashcard/undoReview")).toBe(false);
        expect(ctx.rollbackRevlog).not.toHaveBeenCalled();
        expect(screen.getByTestId("review-card-content").textContent).toContain("下一张");
    });

    it("复习中「调整所属卡组」：目标 include + 来源 automatic，复用 setV2ReviewSetMembershipsSafe，不中断当前卡", async () => {
        const captured: Array<{ url: string; payload: any }> = [];
        const c1 = pendingCard("card-v2-1", "blk-front");
        (c1.card as any).reviewSetID = "rs-1";
        installFetch(baseHandlers({
            getSessionQueue: () => ({ code: 0, data: { cards: [c1] } }),
            reviewCard: () => ({ code: 0, data: { event: { eventID: "evt-move" }, buriedSiblingIDs: [] } }),
        }), captured);

        const ctx = makeCtx();
        render(Review, { ctx });
        await screen.findByTestId("review-card-content");
        await fireEvent.click(screen.getByText(/更多/));
        await fireEvent.click(screen.getByTestId("review-menu-adjust-deck-btn"));
        const currentOpt = screen.getByTestId("review-deck-option-rs-1") as HTMLButtonElement;
        expect(currentOpt.disabled).toBe(true);
        await fireEvent.click(screen.getByTestId("review-deck-option-rs-2"));

        await waitFor(() => expect(mocks.showMessage).toHaveBeenCalledWith("已调整所属卡组为「目标卡组」", 2400, "info"));
        const moveCalls = captured.filter(c => c.url === "/api/flashcard/setReviewSetMemberships");
        expect(moveCalls.length).toBe(2);
        expect(moveCalls[0]!.payload).toMatchObject({ reviewSetID: "rs-2", cardIDs: ["card-v2-1"], mode: "include" });
        expect(moveCalls[1]!.payload).toMatchObject({ reviewSetID: "rs-1", cardIDs: ["card-v2-1"], mode: "automatic" });
        // 当前卡仍在复习现场，无需退出
        expect(screen.getByTestId("review-card-content").textContent).toContain("多块卡正面题干");
    });

    it("消费 getSessionQueue.repeatDue：等候页倒计时来自内核 repeatDue，提前作答经 learnAhead 评分", async () => {
        let reviewCount = 0;
        const repeatDue = Date.now() + 60_000;
        const captured: Array<{ url: string; payload: any }> = [];
        installFetch(baseHandlers({
            getSessionQueue: () => {
                if (reviewCount === 0) {
                    return { code: 0, data: { cards: [pendingCard("card-v2-1", "blk-front")] } };
                }
                if (reviewCount === 1) {
                    return {
                        code: 0,
                        data: {
                            cards: [{
                                card: { id: "card-v2-1", sourceID: "blk-front" },
                                reviewState: { cardID: "card-v2-1", state: "relearning", reps: 3, lapses: 1, stability: 6, difficulty: 5, stateRevisionID: "rev-after-good" },
                                sessionCard: { id: "sc-card-v2-1", cardID: "card-v2-1", status: "reviewed" },
                                repeatDue,
                            }],
                        },
                    };
                }
                return { code: 0, data: { cards: [] } };
            },
            reviewCard: () => {
                reviewCount += 1;
                return { code: 0, data: { event: { eventID: `evt-repeat-${reviewCount}` }, buriedSiblingIDs: [], reviewState: { stateRevisionID: `rev-after-${reviewCount}` } } };
            },
        }), captured);

        const ctx = makeCtx();
        render(Review, { ctx });
        await screen.findByTestId("review-card-content");
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("多块卡隐藏背面答案"));
        await fireEvent.click(screen.getByRole("button", { name: /良好/ }));
        await waitFor(() => expect(ctx.appendRevlog).toHaveBeenCalledTimes(1));

        const waiting = await screen.findByTestId("review-requeue-waiting");
        expect(waiting.textContent).toContain(zh.review.requeueWaitingTitle);
        expect(waiting.textContent).toMatch(/[1-9]\d*\s*秒/);
        const earlyBtn = await screen.findByTestId("review-requeue-learn-ahead-btn");
        await fireEvent.click(earlyBtn);
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("多块卡正面题干"));
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("多块卡隐藏背面答案"));
        await fireEvent.click(screen.getByRole("button", { name: /良好/ }));
        await waitFor(() => expect(captured.filter(c => c.url === "/api/flashcard/reviewCard").length).toBe(2));
        const secondReview = captured.filter(c => c.url === "/api/flashcard/reviewCard")[1]!;
        expect(secondReview.payload).toMatchObject({
            cardID: "card-v2-1",
            learnAhead: true,
            stateRevisionID: "rev-after-good",
        });
        expect(secondReview.payload.reviewEventID).toBeUndefined();
    });
});

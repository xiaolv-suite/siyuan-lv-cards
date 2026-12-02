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
}));
vi.mock("@/api/due-shared", () => ({
    dueCache: { get: vi.fn().mockResolvedValue({ unreviewedCount: 1 }) },
    invalidateDueCache: vi.fn(),
}));

import Review from "../src/ui/review.svelte";
import zh from "../public/i18n/zh-CN.json";

describe("V3 Wave 1 · review.svelte V2 RenderModel + 间隔预报 + 真撤销 + 记忆状态微条", () => {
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

    it("V2 Active 下接通 RenderModel（多块卡正面不泄题）、评分间隔预报、记忆状态微条与真撤销 undoReview", async () => {
        const calls: Array<{ url: string; data: any }> = [];
        let reviewCompleted = false;

        mocks.fetchSyncPost.mockImplementation(async (url: string, data?: any) => {
            calls.push({ url, data });
            if (url === "/api/flashcard/listEntities") {
                return { code: 0, data: { entities: [{ entityID: "rs-1", payload: { name: "V2卡组" } }] } };
            }
            if (url === "/api/flashcard/summarizeReviewSets") {
                return { code: 0, data: { summaries: { "rs-1": { reviewSetID: "rs-1", cards: 2, due: 2 } } } };
            }
            if (url === "/api/flashcard/getStatistics") {
                return {
                    code: 0,
                    data: {
                        overview: { currentCards: 2, reviewStates: { new: 1, learning: 0, review: 1, relearning: 0 } },
                        dashboard: { pastDue: 2 },
                    },
                };
            }
            if (url === "/api/flashcard/startSession") {
                return { code: 0, data: { session: { id: data.sessionID } } };
            }
            if (url === "/api/flashcard/getSessionQueue") {
                return {
                    code: 0,
                    data: {
                        cards: reviewCompleted ? [] : [
                            {
                                card: { id: "card-v2-1", sourceID: "blk-front" },
                                reviewState: { cardID: "card-v2-1", state: "review", reps: 4, lapses: 1, stability: 12.5, difficulty: 4.8, stateRevisionID: "rev-1" },
                                sessionCard: { id: "sc-1", cardID: "card-v2-1", sessionID: data.sessionID, status: "queued" },
                            },
                            {
                                card: { id: "card-v2-2", sourceID: "blk-next" },
                                reviewState: { cardID: "card-v2-2", state: "new", reps: 0, lapses: 0, stateRevisionID: "rev-2" },
                                sessionCard: { id: "sc-2", cardID: "card-v2-2", sessionID: data.sessionID, status: "queued" },
                            },
                        ],
                    },
                };
            }
            if (url === "/api/flashcard/getRenderModel") {
                if (data.cardID === "card-v2-1") {
                    return {
                        code: 0,
                        data: {
                            ratingIntervals: { again: "10分钟", hard: "2天", good: "6天", easy: "15天" },
                            card: { id: "card-v2-1", sourceID: "blk-front" },
                            source: { sourceType: "basic" },
                            reviewState: { cardID: "card-v2-1", state: "review", reps: 4, lapses: 1, stability: 12.5, difficulty: 4.8, retrievability: 0.91 },
                            references: [
                                { entityID: "blk-front", entityType: "block", role: "question", sort: 0 },
                                { entityID: "blk-back", entityType: "block", role: "answer", sort: 1 },
                            ],
                        },
                    };
                }
                return { code: 0, data: { card: { id: data.cardID }, source: { sourceType: "quick" }, references: [] } };
            }
            if (url === "/api/flashcard/reviewCard") {
                reviewCompleted = true;
                return { code: 0, data: { event: { eventID: "v2-evt-555" }, buriedSiblingIDs: [], leechTagged: false, reviewState: { stateRevisionID: "rev-1b" } } };
            }
            if (url === "/api/flashcard/undoReview") {
                return { code: 0, data: {} };
            }
            return { code: 0, data: {} };
        });

        const appendRevlog = vi.fn();
        const rollbackRevlog = vi.fn();
        const ctx: any = {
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
            appendRevlog,
            rollbackRevlog,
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
        };

        render(Review, { ctx });

        // 正面只出现 blk-front，严禁泄出 blk-back 答案
        const content = await screen.findByTestId("review-card-content");
        expect(content.textContent).toContain("多块卡正面题干");
        expect(content.textContent).not.toContain("多块卡隐藏背面答案");

        // 记忆状态微条透明呈现 S / D / 保持率
        const strip = await screen.findByTestId("review-memory-status-strip");
        expect(strip.textContent).toContain("13 天");
        expect(strip.textContent).toContain("4.8/10");
        expect(strip.textContent).toContain("91%");

        // 揭晓答案：显示背面 blk-back，且 4 档评分按钮显示间隔预报
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("多块卡隐藏背面答案"));
        expect(screen.getByText("10分钟")).toBeTruthy();
        expect(screen.getByText("2天")).toBeTruthy();
        expect(screen.getByText("6天")).toBeTruthy();
        expect(screen.getByText("15天")).toBeTruthy();

        // 评分良好（3）：保存 eventID 并调 reviewCard，等待切到下一张（submitting 释放）
        await fireEvent.click(screen.getByRole("button", { name: /良好/ }));
        await waitFor(() => expect(appendRevlog).toHaveBeenCalledTimes(1));
        await screen.findByText("2 / 2");
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("下一张"));
        expect(calls.some(c => c.url === "/api/flashcard/reviewCard")).toBe(true);

        // 点击撤销按钮（等待 submitting 释放后启用）：真调用 /api/flashcard/undoReview 且携带 v2-evt-555
        const undoBtn = await screen.findByRole("button", { name: /撤销上一步/ }) as HTMLButtonElement;
        await waitFor(() => expect(undoBtn.disabled).toBe(false));
        await fireEvent.click(undoBtn);
        await waitFor(() => {
            const undoCall = calls.find(c => c.url === "/api/flashcard/undoReview");
            expect(undoCall).toBeTruthy();
            expect(undoCall!.data.reviewEventID).toBe("v2-evt-555");
            expect(undoCall!.data.cardID).toBe("card-v2-1");
        });
        expect(rollbackRevlog).toHaveBeenCalledWith("card-v2-1");
    });
});

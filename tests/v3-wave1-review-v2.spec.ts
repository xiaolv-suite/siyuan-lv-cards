import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { openTab } from "siyuan";
import { fetchKernelBlockBreadcrumbs } from "@/api/siyuan";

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
        await waitFor(() => expect(rollbackRevlog).toHaveBeenCalledWith("card-v2-1"));
    });

    it("3.9 原生 image-occlusion 卡（块上无 custom-lv-occlusion 属性）：正面盖上遮罩，显示答案后才揭示", async () => {
        const BLOCK_ID = "20261210181014-dw3vy5d";
        const CARD_ID = "occl-card-native";
        const cards = [{
            card: {
                id: CARD_ID,
                sourceID: "71fb403e-fcd1-43b9-be8a-2d6086d71e4d",
                variantKey: "group:g2",
                variantData: { frontMode: "hideAllAnswerOne", groupID: "g2", shapeIDs: ["s2"] },
            },
            reviewState: { cardID: CARD_ID, state: "new", reps: 0, lapses: 0, stateRevisionID: "rev-occl" },
            sessionCard: { id: "sc-occl", cardID: CARD_ID, sessionID: "session-occl", status: "queued" },
        }];

        mocks.sqlQuery.mockImplementation(async (stmt: string) => {
            if (stmt.includes("hpath")) return [{ hpath: "/走查/遮挡长图" }];
            if (stmt.includes("markdown FROM blocks")) {
                return [{ id: BLOCK_ID, markdown: "![遮挡长图](assets/walk-cards-exam-long.png)", ial: `{: id="${BLOCK_ID}"}` }];
            }
            return [];
        });
        // 原生卡：块属性里没有 custom-lv-occlusion，只有内核 imageConfig 携带几何。
        mocks.getBlockAttrs.mockResolvedValue({});
        mocks.getBlockDOM.mockResolvedValue(
            `<div data-node-id="${BLOCK_ID}" class="p"><div contenteditable="true"><img src="assets/walk-cards-exam-long.png" /></div></div>`,
        );

        mocks.fetchSyncPost.mockImplementation(async (url: string, data?: any) => {
            switch (url) {
                case "/api/flashcard/listEntities":
                    return { code: 0, data: { entities: [{ entityID: "rs-occl", payload: { name: "遮挡卡组" } }] } };
                case "/api/flashcard/startSession":
                    return { code: 0, data: { session: { id: data.sessionID } } };
                case "/api/flashcard/getSessionQueue":
                    return { code: 0, data: { cards } };
                case "/api/flashcard/getRenderModel":
                    return {
                        code: 0,
                        data: {
                            card: cards[0].card,
                            source: {
                                id: "71fb403e-fcd1-43b9-be8a-2d6086d71e4d",
                                primaryRefID: BLOCK_ID,
                                sourceType: "image-occlusion",
                                generationConfig: {
                                    assetID: "assets/walk-cards-exam-long.png",
                                    frontMode: "hideAllAnswerOne",
                                    shapes: [
                                        { id: "s1", type: "rectangle", x: 0.05, y: 0.05, width: 0.8, height: 0.06 },
                                        { id: "s2", type: "rectangle", x: 0.1, y: 0.5, width: 0.2, height: 0.1, answer: "乙" },
                                    ],
                                    groups: [
                                        { id: "g1", displayOrder: 0, shapeIDs: ["s1"] },
                                        { id: "g2", displayOrder: 1, shapeIDs: ["s2"] },
                                    ],
                                },
                            },
                            references: [{ entityID: BLOCK_ID, entityType: "block", role: "image", sort: 0 }],
                        },
                    };
                default:
                    return { code: 0, data: {} };
            }
        });

        render(Review, {
            ctx: {
                app: {}, i18n: zh, getV2State: () => "Active", isSuspendedToday: () => false,
                settings: () => ({ timeoutMode: "off", choiceEnabled: false, typingEnabled: false, sfxEnabled: false, randomOrder: false }),
                getRevlog: () => ({ version: 1, entries: [], days: {} }), getSessionState: () => null,
                saveSessionState: vi.fn(), onScopePersist: vi.fn(), openDashboard: vi.fn(), appendRevlog: vi.fn(),
            } as any,
        });

        await screen.findByTestId("review-card-content");
        // 关键回归：正面必须出现遮挡覆盖层（旧实现只认块属性 → DOM 里只有 Protyle 原块，答案裸露）。
        const overlay = await screen.findByTestId("review-occl-overlay");
        expect(overlay.getAttribute("data-occl-mode")).toBe("hide-all-guess-one");

        const shape1 = screen.getByTestId("review-occl-rect-0");
        const shape2 = screen.getByTestId("review-occl-rect-1");
        expect(shape1.getAttribute("data-revealed")).toBe("false");
        expect(shape2.getAttribute("data-revealed")).toBe("false");
        // 未揭晓时遮挡框完全不透明，图片里的答案不透出。
        expect(shape1.getAttribute("opacity")).toBe("1");
        expect(shape2.getAttribute("opacity")).toBe("1");
        // 本卡是第二组：考核组来自 variantData.groupID，而不是默认第一组。
        expect(shape2.getAttribute("data-occl-role")).toBe("target");
        expect(shape1.getAttribute("data-occl-role")).toBe("other");
        expect(screen.getByTestId("review-occl-recall-bar")).toBeTruthy();

        await fireEvent.click(screen.getByTestId("review-reveal-btn"));

        await waitFor(() => expect(screen.getByTestId("review-occl-rect-0").getAttribute("data-revealed")).toBe("true"));
        expect(screen.getByTestId("review-occl-rect-1").getAttribute("data-revealed")).toBe("true");
        expect(screen.getByTestId("review-occl-rect-1").getAttribute("opacity")).toBe("0.12");
        expect(screen.getByTestId("review-occl-rect-0").getAttribute("opacity")).toBe("0.04");
    });

    it("SiYuan 3.9.0-beta.2 V2 sourceID 为 UUID 且 SQLite blocks 表无该 UUID 行时，能映射真实块并正常复习与评分（含独立 V2 卡兜底）", async () => {
        const REAL_BLOCK_ID = "20261203120000-abc1234";
        const V2_SOURCE_UUID_1 = "550e8400-e29b-41d4-a716-446655440001";
        const V2_SOURCE_UUID_2 = "550e8400-e29b-41d4-a716-446655440002";
        const calls: Array<{ url: string; data: any }> = [];

        mocks.sqlQuery.mockImplementation(async (stmt: string) => {
            if (stmt.includes("hpath")) return [{ hpath: "/计算机/V2测试" }];
            if (stmt.includes("markdown FROM blocks")) {
                // SQLite blocks 表仅包含真实 14-7 思源块 ID，绝无 V2 Source UUID
                if (stmt.includes(REAL_BLOCK_ID)) {
                    return [{ id: REAL_BLOCK_ID, markdown: "3.9 beta.2 ==真实块答案==", ial: `{: id="${REAL_BLOCK_ID}"}` }];
                }
                return [];
            }
            return [];
        });
        mocks.getBlockAttrs.mockImplementation(async (id: string) => {
            if (id === REAL_BLOCK_ID) return {};
            throw new Error(`block not found: ${id}`);
        });
        mocks.getBlockDOM.mockImplementation(async (id: string) => {
            if (id === REAL_BLOCK_ID) {
                return `<div data-node-id="${REAL_BLOCK_ID}" class="p"><div contenteditable="true">3.9 beta.2 <span data-type="mark">真实块答案</span></div></div>`;
            }
            throw new Error(`block not found: ${id}`);
        });

        mocks.fetchSyncPost.mockImplementation(async (url: string, data?: any) => {
            calls.push({ url, data });
            if (url === "/api/flashcard/listEntities") {
                return { code: 0, data: { entities: [{ entityID: "rs-b2", payload: { name: "Beta2 卡组" } }] } };
            }
            if (url === "/api/flashcard/summarizeReviewSets") {
                return { code: 0, data: { summaries: { "rs-b2": { reviewSetID: "rs-b2", cards: 2, due: 2 } } } };
            }
            if (url === "/api/flashcard/getStatistics") {
                return {
                    code: 0,
                    data: {
                        overview: { currentCards: 2, reviewStates: { new: 2, learning: 0, review: 0, relearning: 0 } },
                        dashboard: { pastDue: 2 },
                    },
                };
            }
            if (url === "/api/flashcard/startSession") {
                return { code: 0, data: { session: { id: data.sessionID } } };
            }
            if (url === "/api/flashcard/getSessionQueue") {
                // 3.9.0-beta.2 真实行为：getSessionQueue 仅返回 card/reviewState/sessionCard，其中 sourceID 为 V2 Source UUID
                return {
                    code: 0,
                    data: {
                        cards: [
                            {
                                card: { id: "card-b2-1", sourceID: V2_SOURCE_UUID_1 },
                                reviewState: { cardID: "card-b2-1", state: "new", reps: 0, lapses: 0, stateRevisionID: "rev-b2-1" },
                                sessionCard: { id: "sc-b2-1", cardID: "card-b2-1", sessionID: data.sessionID, status: "queued" },
                            },
                            {
                                card: {
                                    id: "card-b2-2",
                                    sourceID: V2_SOURCE_UUID_2,
                                    variantData: { front: "独立 V2 卡正面题干", back: "独立 V2 卡背面答案" },
                                },
                                reviewState: { cardID: "card-b2-2", state: "new", reps: 0, lapses: 0, stateRevisionID: "rev-b2-2" },
                                sessionCard: { id: "sc-b2-2", cardID: "card-b2-2", sessionID: data.sessionID, status: "queued" },
                            },
                        ],
                    },
                };
            }
            if (url === "/api/flashcard/queryCards") {
                return {
                    code: 0,
                    data: {
                        total: 2,
                        cards: [
                            {
                                card: { id: "card-b2-1", sourceID: V2_SOURCE_UUID_1 },
                                sourceType: "cloze",
                                sourceBlockID: REAL_BLOCK_ID,
                                references: [{ entityID: REAL_BLOCK_ID, entityType: "block", role: "content" }],
                            },
                            {
                                card: {
                                    id: "card-b2-2",
                                    sourceID: V2_SOURCE_UUID_2,
                                    variantData: { front: "独立 V2 卡正面题干", back: "独立 V2 卡背面答案" },
                                },
                                sourceType: "anki",
                                references: [],
                            },
                        ],
                    },
                };
            }
            if (url === "/api/flashcard/getRenderModel") {
                if (data.cardID === "card-b2-1") {
                    return {
                        code: 0,
                        data: {
                            ratingIntervals: { again: "10分钟", hard: "1天", good: "4天", easy: "8天" },
                            card: { id: "card-b2-1", sourceID: V2_SOURCE_UUID_1 },
                            source: { id: V2_SOURCE_UUID_1, primaryRefID: REAL_BLOCK_ID, sourceType: "cloze" },
                            references: [{ entityID: REAL_BLOCK_ID, entityType: "block", role: "content", sort: 0 }],
                        },
                    };
                }
                return {
                    code: 0,
                    data: {
                        ratingIntervals: { again: "10分钟", hard: "1天", good: "4天", easy: "8天" },
                        card: {
                            id: "card-b2-2",
                            sourceID: V2_SOURCE_UUID_2,
                            variantData: { front: "独立 V2 卡正面题干", back: "独立 V2 卡背面答案" },
                        },
                        source: { id: V2_SOURCE_UUID_2, sourceType: "anki" },
                        references: [],
                    },
                };
            }
            if (url === "/api/flashcard/reviewCard") {
                return { code: 0, data: { event: { eventID: `evt-${data.cardID}` }, buriedSiblingIDs: [], reviewState: { stateRevisionID: "rev-next" } } };
            }
            return { code: 0, data: {} };
        });

        const appendRevlog = vi.fn();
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
        };

        render(Review, { ctx });

        // 第 1 张（有真实思源块 ID）：绝不被误隔离，正常上屏并评分
        const content1 = await screen.findByTestId("review-card-content");
        expect(content1.textContent).toContain("3.9 beta.2");
        expect(screen.queryByTestId("review-quality-excluded")).toBeNull();
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await fireEvent.click(screen.getByRole("button", { name: /良好/ }));
        await waitFor(() => expect(appendRevlog).toHaveBeenCalledTimes(1));

        // 第 2 张（无块独立 V2 卡）：正常展示正反面并完成评分
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("独立 V2 卡正面题干"));
        expect(screen.getByTestId("review-card-content").textContent).not.toContain("独立 V2 卡背面答案");
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("独立 V2 卡背面答案"));
        await fireEvent.click(screen.getByRole("button", { name: /良好/ }));
        await waitFor(() => expect(appendRevlog).toHaveBeenCalledTimes(2));

        const reviewCalls = calls.filter(c => c.url === "/api/flashcard/reviewCard");
        expect(reviewCalls.map(c => c.data.cardID)).toEqual(["card-b2-1", "card-b2-2"]);
    });

    it.each(["click", "space"])("V2 多行挖空逐空揭晓公式时立即调用 KaTeX (%s)", async (method) => {
        const id = "20261205153000-abcdefg";
        const card = { id: "cloze-card", sourceID: id, variantData: { groupID: "current" } };
        mocks.getBlockDOM.mockResolvedValue(`<div data-node-id="${id}" data-type="NodeSuperBlock" class="sb" data-sb-layout="row">
            <div data-node-id="p1" data-type="NodeParagraph">第一段上下文</div>
            <div data-node-id="p2" data-type="NodeParagraph">第二段上下文</div>
            <div data-node-id="p3" data-type="NodeParagraph">第三段 <span data-occlusion-id="formula" data-type="inline-math" data-content="x^2"></span> 和 <span data-occlusion-id="text">尚未显示的答案</span></div>
        </div>`);
        mocks.sqlQuery.mockImplementation(async (sql: string) => sql.includes("markdown FROM blocks")
            ? [{ id, markdown: "{{{row\n第一段\n\n第二段\n\n第三段 ==公式== 和 ==答案==\n}}}" }] : []);
        mocks.fetchSyncPost.mockImplementation(async (url: string, data: any) => {
            switch (url) {
                case "/api/flashcard/listEntities": return { code: 0, data: { entities: [{ entityID: "rs", payload: { name: "卡组" } }] } };
                case "/api/flashcard/startSession": return { code: 0, data: { session: { id: data.sessionID } } };
                case "/api/flashcard/getSessionQueue": return { code: 0, data: { cards: [{
                    card, reviewState: { cardID: card.id, state: "new", reps: 0, lapses: 0 },
                    sessionCard: { id: "sc", cardID: card.id, sessionID: data.sessionID, status: "queued" },
                }] } };
                case "/api/flashcard/getRenderModel": return { code: 0, data: {
                    card, source: { sourceType: "cloze", primaryRefID: id, generationConfig: { occlusions: [
                        { id: "formula", groupIDs: ["current"] }, { id: "text", groupIDs: ["current"] },
                    ] } }, references: [{ entityID: id, entityType: "block", role: "content" }],
                } };
                default: return { code: 0, data: {} };
            }
        });
        const katexRender = vi.fn((source: string, node: HTMLElement) => { node.textContent = `rendered:${source}`; });
        const initKaTeX = vi.fn();
        vi.stubGlobal("siyuan", { ...(window as any).siyuan, initKaTeX });
        vi.stubGlobal("katex", { render: katexRender });
        try {
            render(Review, { ctx: {
                app: {}, i18n: zh, getV2State: () => "Active", isSuspendedToday: () => false,
                settings: () => ({ timeoutMode: "off", choiceEnabled: false, typingEnabled: false, sfxEnabled: false, randomOrder: false }),
                getRevlog: () => ({ version: 1, entries: [], days: {} }), getSessionState: () => null,
                saveSessionState: vi.fn(), onScopePersist: vi.fn(), openDashboard: vi.fn(),
            } as any });
            const face = await screen.findByTestId("review-card-content");
            expect(face.querySelector("[data-type='inline-math']")).toBeNull();
            // Drain the initial card render before revealing; it must not mask a missing reveal hook.
            await waitFor(() => expect(initKaTeX).toHaveBeenCalledWith(face));
            expect(katexRender).not.toHaveBeenCalled();
            const blanks = face.querySelectorAll<HTMLElement>("[data-cloze-idx]");
            expect(blanks).toHaveLength(2);
            if (method === "click") await fireEvent.click(blanks[0]);
            else await fireEvent.keyDown(face, { key: " ", code: "Space" });
            await waitFor(() => expect(katexRender).toHaveBeenCalledWith("x^2", expect.any(HTMLElement), expect.any(Object)));
            expect(face.textContent).toContain("rendered:x^2");
            expect(face.textContent).not.toContain("尚未显示的答案");
        } finally {
            cleanup();
            vi.unstubAllGlobals();
        }
    });

    it("来源面包屑默认开临时预览并隔离评分/触摸，Esc 回焦，只有显式打开才导航", async () => {
        const docId = "20261205160000-docview";
        const headingId = "20261205160000-heading";
        const card = { id: "preview-card", sourceID: docId, variantData: { groupID: "current" } };
        vi.mocked(fetchKernelBlockBreadcrumbs).mockResolvedValue([
            { id: docId, title: "来源文档", type: "d", level: 0, sort: 0 },
            { id: headingId, title: "第三段", type: "h", level: 3, sort: 1 },
        ] as any);
        mocks.getBlockDOM.mockResolvedValue(`<div data-node-id="${docId}" data-type="NodeSuperBlock" class="sb" data-sb-layout="row">
            <div data-node-id="p1" data-type="NodeParagraph">第一段上下文</div>
            <div data-node-id="p2" data-type="NodeParagraph">第二段上下文</div>
            <div data-node-id="p3" data-type="NodeParagraph">第三段 <span data-type="mark">隐藏答案</span></div>
        </div>`);
        mocks.sqlQuery.mockImplementation(async (stmt: string) => stmt.includes("hpath") ? [{ hpath: "/学习/来源文档" }] : []);
        mocks.fetchSyncPost.mockImplementation(async (url: string, data: any) => {
            switch (url) {
                case "/api/flashcard/listEntities": return { code: 0, data: { entities: [{ entityID: "rs-preview", payload: { name: "卡组" } }] } };
                case "/api/flashcard/startSession": return { code: 0, data: { session: { id: "session-preview" } } };
                case "/api/flashcard/getSessionQueue": return { code: 0, data: { cards: [{
                    card,
                    reviewState: { cardID: card.id, state: "new", reps: 0, lapses: 0 },
                    sessionCard: { id: "sc-preview", cardID: card.id, sessionID: "session-preview", status: "queued" },
                }] } };
                case "/api/flashcard/getRenderModel": return { code: 0, data: {
                    card,
                    source: { sourceType: "cloze", primaryRefID: docId, generationConfig: { occlusions: [] } },
                    references: [{ entityID: docId, entityType: "block", role: "content" }],
                } };
                default: return { code: 0, data: {} };
            }
        });
        const appendRevlog = vi.fn();
        const ctx: any = {
            app: {}, i18n: zh, getV2State: () => "Active", isSuspendedToday: () => false,
            settings: () => ({ timeoutMode: "off", choiceEnabled: false, typingEnabled: false, sfxEnabled: false, randomOrder: false }),
            getRevlog: () => ({ version: 1, entries: [], days: {} }), getSessionState: () => null,
            saveSessionState: vi.fn(), onScopePersist: vi.fn(), openDashboard: vi.fn(), appendRevlog,
        };
        vi.mocked(openTab).mockClear();
        render(Review, { ctx });

        const face = await screen.findByTestId("review-card-content");
        const breadcrumb = await screen.findByTestId("review-breadcrumbs-btn");
        const heading = await within(breadcrumb).findByText("第三段");

        await fireEvent.click(heading);
        await waitFor(() => expect(openTab).toHaveBeenCalledWith(expect.objectContaining({
            doc: expect.objectContaining({ id: headingId, action: ["cb-get-hl"] }),
            position: "right",
            keepCursor: false,
        })));
        expect(screen.queryByTestId("review-source-preview-panel")).toBeNull();
        expect(face.textContent).not.toContain("隐藏答案");

        // topic#89 / msg#11097：默认点击在右侧分屏打开整篇；只读预览改由眼睛按钮进入
        vi.mocked(openTab).mockClear();
        const eyeBtn = within(breadcrumb).getByTestId("review-preview-source-btn");
        await fireEvent.click(eyeBtn);
        const panel = await screen.findByTestId("review-source-preview-panel");
        expect(panel.textContent).toContain("来源文档");
        expect(openTab).not.toHaveBeenCalled();
        expect(face.textContent).not.toContain("隐藏答案");

        // 预览打开时，复习的评分键、点击与触摸不得穿透。
        await fireEvent.keyDown(window, { key: "1" });
        await fireEvent.click(panel);
        await fireEvent.touchEnd(panel, { changedTouches: [{ clientX: 0, clientY: 0 }] });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(appendRevlog).not.toHaveBeenCalled();
        expect(face.textContent).not.toContain("隐藏答案");

        // Esc 只关预览并回焦来源面包屑按钮。
        await fireEvent.keyDown(panel, { key: "Escape" });
        await waitFor(() => expect(screen.queryByTestId("review-source-preview-panel")).toBeNull());
        await waitFor(() => expect(document.activeElement).toBe(eyeBtn));

        // 只有显式「在思源中打开」才导航；眼睛预览定位的是卡片来源块（doc），不是面包屑标题节点。
        await fireEvent.click(within(breadcrumb).getByTestId("review-preview-source-btn"));
        await screen.findByTestId("review-source-preview-panel");
        await fireEvent.click(screen.getByTestId("review-source-preview-open"));
        await waitFor(() => expect(openTab).toHaveBeenCalledWith(expect.objectContaining({
            doc: expect.objectContaining({ id: docId, action: ["cb-get-hl"] }),
        })));

        // FIX 3：分屏失败回退到只读面板，复习卡面/答案状态不变。
        vi.mocked(openTab).mockClear();
        vi.mocked(openTab).mockRejectedValueOnce(new Error("split unsupported"));
        await fireEvent.click(heading);
        const fallbackPanel = await screen.findByTestId("review-source-preview-panel");
        expect(openTab).toHaveBeenCalledTimes(1);
        expect(fallbackPanel.textContent).toContain("来源文档");
        expect(face.textContent).not.toContain("隐藏答案");
        expect(screen.getByTestId("review-card-content")).toBeTruthy();
        await fireEvent.keyDown(fallbackPanel, { key: "Escape" });
        await waitFor(() => expect(screen.queryByTestId("review-source-preview-panel")).toBeNull());

        // 移动端：直接底部 sheet，不调用 openTab。
        cleanup();
        vi.mocked(openTab).mockClear();
        render(Review, { ctx: { ...ctx, isMobile: true } });
        const mobileFace = await screen.findByTestId("review-card-content");
        const mobileBreadcrumb = await screen.findByTestId("review-breadcrumbs-btn");
        const mobileHeading = await within(mobileBreadcrumb).findByText("第三段");
        await fireEvent.click(mobileHeading);
        const mobilePanel = await screen.findByTestId("review-source-preview-panel");
        expect(mobilePanel.closest(".lv-source-preview-layer")?.classList.contains("is-mobile")).toBe(true);
        expect(openTab).not.toHaveBeenCalled();
        expect(mobileFace.textContent).not.toContain("隐藏答案");
    });

});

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
    getRiffDecks: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/api/due-shared", () => ({
    dueCache: { get: vi.fn().mockResolvedValue({ unreviewedCount: 2 }) },
    invalidateDueCache: vi.fn(),
    deductCardsFromDueCache: vi.fn(),
    resolveDueV2State: () => "Active",
    getDueCardsDualTrack: vi.fn(),
}));
vi.mock("@/libs/focus-trap", () => ({ trapFocus: () => ({ destroy() {} }) }));

import Review from "../src/ui/review.svelte";
import SmartDeckDialog from "../src/ui/SmartDeckDialog.svelte";
import zh from "../public/i18n/zh-CN.json";
import { normalizeSmartDeck, type SmartDeckRule } from "../src/core/smart-deck";

const NOW = 1_800_000_000_000;

function makeRule(): SmartDeckRule {
    return normalizeSmartDeck({
        id: "sd-ui",
        name: "错题重练",
        scope: { decks: "all" },
        match: "all",
        conditions: [{ type: "lapses", op: "gte", value: 2 }],
        order: "dueAsc",
        limit: 2,
        createdAt: 1,
        updatedAt: 2,
    })!;
}

describe("R56 SmartDeckDialog", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.fetchSyncPost.mockImplementation(async (url: string, payload?: any) => {
            if (url === "/api/flashcard/listEntities") return { code: 0, data: { entities: [] } };
            if (url === "/api/flashcard/queryCards") {
                if (payload?.options?.limit === 1) return { code: 0, data: { cards: [], total: 2 } };
                return {
                    code: 0,
                    data: {
                        total: 2,
                        cards: [{
                            card: { id: "c-preview-1", sourceID: "src-1", generationStatus: "active" },
                            reviewState: { cardID: "c-preview-1", state: "review", due: Date.now() - 1000, reps: 2, lapses: 2 },
                            hasUnresolvedConflict: false,
                        }],
                    },
                };
            }
            return { code: 0, data: {} };
        });
    });
    afterEach(() => cleanup());

    it("template → editor live preview (300ms) → save & start normalizes rule", async () => {
        const onSave = vi.fn().mockResolvedValue(undefined);
        const onStart = vi.fn();
        render(SmartDeckDialog, {
            t: zh,
            v2State: "Active",
            reviewEngine: "plugin",
            decks: [],
            rules: [],
            onSave,
            onStart,
            onClose: vi.fn(),
        });
        const template = screen.getByRole("button", { name: /错题重练/ });
        await fireEvent.click(template);
        await waitFor(() => expect((screen.getByPlaceholderText("如：错题重练") as HTMLInputElement).value).toBe("错题重练"));
        await waitFor(() => expect(screen.getByTestId("smart-deck-preview").textContent).toContain("当前可复习 1 张"), { timeout: 2500 });
        expect(screen.getByTestId("smart-deck-preview").textContent).toContain("规则命中 2 张");
        await fireEvent.click(screen.getByRole("button", { name: "保存并开始" }));
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
        const saved = onSave.mock.calls[0][0] as SmartDeckRule[];
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ name: "错题重练", limit: 30, order: "dueAsc", conditions: [{ type: "lapses", op: "gte", value: 2 }] });
        expect(onStart.mock.calls[0][0].id).toBe(saved[0].id);
    });

    it("T-P0-06 native query editor: invalid expression blocks preview/save, valid expression previews count and persists rule.query", async () => {
        const onSave = vi.fn().mockResolvedValue(undefined);
        const onStart = vi.fn();
        render(SmartDeckDialog, {
            t: zh,
            v2State: "Active",
            reviewEngine: "plugin",
            decks: [],
            rules: [],
            onSave,
            onStart,
            onClose: vi.fn(),
        });
        await fireEvent.click(screen.getByRole("button", { name: new RegExp(zh.c1254_cards_0006) }));
        const nameInput = screen.getByPlaceholderText(zh.c1254_cards_0016) as HTMLInputElement;
        await fireEvent.input(nameInput, { target: { value: "原生 Query 牌组" } });

        const textarea = screen.getByTestId("smart-deck-native-query-input") as HTMLTextAreaElement;
        await fireEvent.input(textarea, {
            target: { value: JSON.stringify({ version: 1, root: { operator: "predicate", field: "bogus", comparator: "equal", value: 1 } }) },
        });
        await waitFor(() => expect(screen.getByTestId("smart-deck-native-query-error")).toBeTruthy());
        expect(screen.getByTestId("smart-deck-preview").textContent).toContain("Query 表达式无效");
        await fireEvent.click(screen.getByRole("button", { name: zh.c1254_cards_0070 }));
        await waitFor(() => expect(screen.getAllByText(/Query 表达式无效/).length).toBeGreaterThanOrEqual(2));
        expect(onSave).not.toHaveBeenCalled();

        const validQuery = { version: 1 as const, root: { operator: "predicate" as const, field: "content", comparator: "contains", value: "药理" } };
        await fireEvent.input(textarea, { target: { value: JSON.stringify(validQuery) } });
        await waitFor(() => expect(screen.getByTestId("smart-deck-native-query-ok")).toBeTruthy());
        await waitFor(() => expect(screen.getByTestId("smart-deck-preview").textContent).toContain("当前可复习 1 张"), { timeout: 2500 });
        const queryCall = mocks.fetchSyncPost.mock.calls
            .filter(([url]) => url === "/api/flashcard/queryCards")
            .map(([, payload]) => payload)
            .find((payload) => payload?.options?.limit === 1000);
        expect(queryCall).toBeTruthy();
        expect(JSON.stringify(queryCall.query.root)).toContain('"field":"content","comparator":"contains","value":"药理"');

        await fireEvent.click(screen.getByRole("button", { name: zh.c1254_cards_0071 }));
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
        const saved = onSave.mock.calls[0][0] as SmartDeckRule[];
        expect(saved).toHaveLength(1);
        expect(saved[0].query).toEqual(validQuery);
    });

    it("validation: empty new rule is blocked with name/rule hints; unavailable engine shows notice", async () => {
        render(SmartDeckDialog, {
            t: zh,
            v2State: "Active",
            reviewEngine: "plugin",
            decks: [],
            rules: [],
            onSave: vi.fn(),
            onStart: vi.fn(),
            onClose: vi.fn(),
        });
        await fireEvent.click(screen.getByRole("button", { name: /新建智能牌组/ }));
        await fireEvent.click(screen.getByRole("button", { name: "保存" }));
        await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("请填写智能牌组名称"));
        cleanup();
        render(SmartDeckDialog, {
            t: zh,
            v2State: "Legacy",
            reviewEngine: "native",
            decks: [],
            rules: [],
            onSave: vi.fn(),
            onStart: vi.fn(),
            onClose: vi.fn(),
        });
        expect(screen.getByRole("status").textContent).toContain("原生复习引擎");
        expect((screen.getByRole("button", { name: /新建智能牌组/ }) as HTMLButtonElement).disabled).toBe(true);
    });
});

describe("R56 Review smart-deck session + undo re-rate revision", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getNotebooks.mockResolvedValue([]);
        mocks.getBlockAttrs.mockResolvedValue({});
        mocks.sqlQuery.mockImplementation(async (stmt: string) => {
            if (stmt.includes("hpath")) return [];
            if (stmt.includes("markdown FROM blocks")) {
                return [
                    { id: "blk-smart-a", markdown: "智能卡 A\n\n答案 A", ial: `{: id="blk-smart-a"}` },
                    { id: "blk-smart-b", markdown: "智能卡 B\n\n答案 B", ial: `{: id="blk-smart-b"}` },
                ];
            }
            return [];
        });
        mocks.getBlockDOM.mockImplementation(async (id: string) => `<div data-node-id="${id}" class="p"><div contenteditable="true">${id === "blk-smart-a" ? "智能卡 A" : "智能卡 B"}</div></div>`);
    });
    afterEach(() => cleanup());

    function makeCtx(): any {
        return {
            i18n: zh,
            app: {},
            getV2State: () => "Active",
            getSmartDecks: () => [makeRule()],
            getDeckParentMap: () => ({}),
            settings: () => ({
                ratingStyle: "four", timeoutMode: "off", timeoutSeconds: 60, randomOrder: false, cardMaxWidth: 720,
                typingEnabled: false, typingStrict: false, choiceEnabled: false, mixedRotation: false, ttsEnabled: false,
                ttsRate: 1, ttsVoice: "", batchLimit: 0, dictationEnabled: false, requeueAgain: false, dailyReviewTarget: 20,
                cardFontScale: 1, ratingDensity: "cozy", sfxEnabled: false, sfxStyle: "chime", hideMetaUntilAnswer: false,
                reverseOrder: false, answerTimeCapSec: 60, leechThreshold: 4, dailyTipEnabled: false,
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
        };
    }

    function mockCommonRoutes(overrides: { queryCards?: (payload: any) => any; startSession?: (payload: any) => any } = {}) {
        const calls: Array<{ url: string; payload: any }> = [];
        mocks.fetchSyncPost.mockImplementation(async (url: string, payload?: any) => {
            calls.push({ url, payload });
            if (url === "/api/flashcard/listEntities") {
                return { code: 0, data: { entities: [{ entityID: "rs-1", entityType: "reviewSet", payload: { name: "普通卡组" } }] } };
            }
            if (url === "/api/flashcard/summarizeReviewSets") return { code: 0, data: { summaries: { "rs-1": { reviewSetID: "rs-1", cards: 1, due: 1 } } } };
            if (url === "/api/flashcard/getStatistics") return { code: 0, data: { overview: { currentCards: 1, reviewStates: { new: 0, learning: 0, review: 1, relearning: 0 } }, dashboard: { pastDue: 1 } } };
            if (url === "/api/flashcard/queryCards") return overrides.queryCards?.(payload) ?? { code: 0, data: { total: 0, cards: [] } };
            if (url === "/api/flashcard/startSession") return overrides.startSession?.(payload) ?? { code: 0, data: { session: { id: "sess-empty" } } };
            if (url === "/api/flashcard/getSessionQueue") return { code: 0, data: { cards: [] } };
            return { code: 0, data: {} };
        });
        return calls;
    }

    it("shows smart header/notice, only sends eligible cardIDs, undo restores current with compensation stateRevisionID for re-rate", async () => {
        const calls: Array<{ url: string; payload: any }> = [];
        const serverQueue = [
            {
                card: { id: "card-smart-a", sourceID: "blk-smart-a" },
                reviewState: { cardID: "card-smart-a", state: "review", reps: 3, lapses: 2, stability: 5, difficulty: 4, due: NOW - 1000, stateRevisionID: "rev-orig-a" },
                sessionCard: { id: "sc-a", cardID: "card-smart-a", sessionID: "sess-smart", status: "queued" },
                sourceBlockID: "blk-smart-a",
                sourceTitle: "智能卡 A",
            },
            {
                card: { id: "card-smart-b", sourceID: "blk-smart-b" },
                reviewState: { cardID: "card-smart-b", state: "review", reps: 2, lapses: 2, stability: 4, difficulty: 5, due: NOW - 500, stateRevisionID: "rev-orig-b" },
                sessionCard: { id: "sc-b", cardID: "card-smart-b", sessionID: "sess-smart", status: "queued" },
                sourceBlockID: "blk-smart-b",
                sourceTitle: "智能卡 B",
            },
        ];
        mocks.fetchSyncPost.mockImplementation(async (url: string, payload?: any) => {
            calls.push({ url, payload });
            if (url === "/api/flashcard/listEntities") {
                return { code: 0, data: { entities: [{ entityID: "rs-1", entityType: "reviewSet", payload: { name: "普通卡组" } }] } };
            }
            if (url === "/api/flashcard/summarizeReviewSets") return { code: 0, data: { summaries: { "rs-1": { reviewSetID: "rs-1", cards: 2, due: 2 } } } };
            if (url === "/api/flashcard/getStatistics") return { code: 0, data: { overview: { currentCards: 2, reviewStates: { new: 0, learning: 0, review: 2, relearning: 0 } }, dashboard: { pastDue: 2 } } };
            if (url === "/api/flashcard/queryCards") {
                if (payload?.options?.limit === 1) return { code: 0, data: { cards: [], total: 5 } };
                return {
                    code: 0,
                    data: {
                        total: 3,
                        cards: [
                            { card: { id: "card-smart-a", sourceID: "blk-smart-a" }, reviewState: { cardID: "card-smart-a", due: NOW - 1000, state: "review" }, hasUnresolvedConflict: false },
                            { card: { id: "card-smart-b", sourceID: "blk-smart-b" }, reviewState: { cardID: "card-smart-b", due: NOW - 500, state: "review" }, hasUnresolvedConflict: false },
                            { card: { id: "card-conflict", sourceID: "blk-conflict" }, reviewState: { cardID: "card-conflict", due: NOW - 200, state: "review" }, hasUnresolvedConflict: true },
                        ],
                    },
                };
            }
            if (url === "/api/flashcard/startSession") {
                return { code: 0, data: { session: { id: payload.sessionID }, sessionCards: serverQueue.map((c) => c.sessionCard), presetDailyLimited: true } };
            }
            if (url === "/api/flashcard/getSessionQueue") {
                return { code: 0, data: { cards: serverQueue.map((c) => ({ ...c, sessionCard: { ...c.sessionCard, sessionID: payload.sessionID } })) } };
            }
            if (url === "/api/flashcard/getRenderModel") {
                const id = String(payload.cardID);
                const blockID = id === "card-smart-a" ? "blk-smart-a" : "blk-smart-b";
                return {
                    code: 0,
                    data: {
                        ratingIntervals: { again: "10分钟", hard: "2天", good: "6天", easy: "15天" },
                        card: { id, sourceID: blockID },
                        source: { sourceType: "basic" },
                        reviewState: { cardID: id, state: "review", reps: 2, lapses: 2, stability: 5, difficulty: 4, retrievability: 0.9 },
                        references: [
                            { entityID: blockID, entityType: "block", role: "question", sort: 0 },
                            { entityID: `${blockID}-answer`, entityType: "block", role: "answer", sort: 1 },
                        ],
                    },
                };
            }
            if (url === "/api/flashcard/reviewCard") {
                return { code: 0, data: { event: { eventID: "evt-smart-rate" }, buriedSiblingIDs: [], leechTagged: false, reviewState: { stateRevisionID: "rev-after-rate" } } };
            }
            if (url === "/api/flashcard/undoReview") {
                return { code: 0, data: { restoredState: { stateRevisionID: "rev-compensated" } } };
            }
            return { code: 0, data: {} };
        });

        const appendRevlog = vi.fn();
        const rollbackRevlog = vi.fn();
        const ctx: any = {
            ...makeCtx(),
            appendRevlog,
            rollbackRevlog,
        };
        render(Review, { ctx, initialScope: "all", initialSmartDeckId: "sd-ui" });
        const content = await screen.findByTestId("review-card-content");
        expect(content.textContent).toContain("智能卡 A");
        expect(screen.getByTestId("review-head-row").getAttribute("data-scope-label")).toBe("智能 · 错题重练");
        // R56 验收：智能牌组非空复习页头部需可见显示「智能 · 规则名」（不仅 data 属性/仅空态可见）
        const headScope = screen.getByTestId("review-head-scope");
        expect(headScope.textContent).toBe("智能 · 错题重练");
        expect(headScope.className).toContain("lv-head-scope");
        const notice = await screen.findByTestId("smart-deck-notice");
        expect(notice.textContent).toContain("本场实际可复习 2 张");
        expect(notice.textContent).toContain("另有 1 张因未解决同步冲突");
        const startCall = calls.find((c) => c.url === "/api/flashcard/startSession")!;
        expect(startCall.payload.cardIDs).toEqual(["card-smart-a", "card-smart-b"]);
        expect(startCall.payload.reviewMode).toBe("normal");
        expect(startCall.payload.reviewSetID).toBeUndefined();
        expect(startCall.payload.reviewSetIDs).toBeUndefined();

        // rate first card
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await fireEvent.click(screen.getByRole("button", { name: /良好/ }));
        await waitFor(() => expect(calls.some((c) => c.url === "/api/flashcard/reviewCard")).toBe(true));
        const firstRate = calls.find((c) => c.url === "/api/flashcard/reviewCard")!;
        expect(firstRate.payload.reviewSetID).toBeUndefined();
        expect(firstRate.payload.stateRevisionID).toBe("rev-orig-a");
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("智能卡 B"));

        // undo, then re-rate the restored card: must use compensation stateRevisionID
        const undoBtn = await screen.findByRole("button", { name: /撤销上一步/ }) as HTMLButtonElement;
        await waitFor(() => expect(undoBtn.disabled).toBe(false));
        await fireEvent.click(undoBtn);
        await waitFor(() => expect(calls.some((c) => c.url === "/api/flashcard/undoReview")).toBe(true));
        await waitFor(() => expect(screen.getByTestId("review-card-content").textContent).toContain("智能卡 A"));
        await fireEvent.click(screen.getByTestId("review-reveal-btn"));
        await fireEvent.click(screen.getByRole("button", { name: /良好/ }));
        await waitFor(() => expect(calls.filter((c) => c.url === "/api/flashcard/reviewCard").length).toBe(2));
        const secondRate = calls.filter((c) => c.url === "/api/flashcard/reviewCard")[1]!;
        expect(secondRate.payload.stateRevisionID).toBe("rev-compensated");
        expect(secondRate.payload.reviewSetID).toBeUndefined();
    });

    it("all matching cards in unresolved conflict → rule-level empty state with conflict guide, no startSession", async () => {
        const calls = mockCommonRoutes({
            queryCards: (payload) => payload?.options?.limit === 1
                ? { code: 0, data: { cards: [], total: 1 } }
                : {
                    code: 0,
                    data: {
                        total: 1,
                        cards: [{ card: { id: "card-conflict-only", sourceID: "blk-c" }, reviewState: { cardID: "card-conflict-only", due: NOW - 1000, state: "review" }, hasUnresolvedConflict: true }],
                    },
                },
        });
        render(Review, { ctx: makeCtx(), initialScope: "all", initialSmartDeckId: "sd-ui" });
        const empty = await screen.findByTestId("smart-deck-empty-state");
        expect(empty.textContent).toContain("规则匹配的 1 张卡片存在未解决冲突，暂不能复习");
        expect(empty.textContent).toContain("管理闪卡 → 冲突");
        expect(calls.some((c) => c.url === "/api/flashcard/startSession")).toBe(false);
    });

    it("daily preset limit exhausted → rule-level empty state + presetDailyLimited notice", async () => {
        const calls = mockCommonRoutes({
            queryCards: (payload) => payload?.options?.limit === 1
                ? { code: 0, data: { cards: [], total: 2 } }
                : {
                    code: 0,
                    data: {
                        total: 2,
                        cards: [{ card: { id: "card-limit-a", sourceID: "blk-limit-a" }, reviewState: { cardID: "card-limit-a", due: NOW - 1000, state: "review" }, hasUnresolvedConflict: false }],
                    },
                },
            startSession: (payload) => ({ code: 0, data: { session: { id: payload.sessionID }, sessionCards: [], presetDailyLimited: true } }),
        });
        render(Review, { ctx: makeCtx(), initialScope: "all", initialSmartDeckId: "sd-ui" });
        const empty = await screen.findByTestId("smart-deck-empty-state");
        expect(empty.textContent).toContain("今日新卡/复习额度已用完");
        expect(empty.textContent).toContain("规则可复习 1 张");
        const notice = await screen.findByTestId("smart-deck-notice");
        expect(notice.textContent).toContain("今日新卡/复习上限限制");
        expect(notice.textContent).toContain("本场实际可复习 0 张");
        const startCall = calls.find((c) => c.url === "/api/flashcard/startSession")!;
        expect(startCall.payload.cardIDs).toEqual(["card-limit-a"]);
    });
});

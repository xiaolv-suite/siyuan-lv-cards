import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/svelte";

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
    dueCache: { get: vi.fn().mockResolvedValue({ unreviewedCount: 1 }) },
    invalidateDueCache: vi.fn(),
    deductCardsFromDueCache: vi.fn(),
    resolveDueV2State: () => "Active",
    getDueCardsDualTrack: vi.fn(),
    setActiveReviewSessionProvider: vi.fn(),
}));
vi.mock("@/libs/focus-trap", () => ({ trapFocus: () => ({ destroy() {} }) }));

import Review from "../src/ui/review.svelte";
import zh from "../public/i18n/zh-CN.json";
import {
    getActiveReviewSession,
    registerReviewSession,
    resetReviewSessionCoordinatorForTests,
} from "@/api/review-session-coordinator";

function makeCtx(): any {
    return {
        i18n: zh,
        app: {},
        getV2State: () => "Active",
        getSmartDecks: () => [],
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

describe("R57 Review session mutual exclusion (real review.svelte mount)", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resetReviewSessionCoordinatorForTests();
        mocks.getNotebooks.mockResolvedValue([]);
        mocks.getBlockAttrs.mockResolvedValue({});
        mocks.getBlockDOM.mockResolvedValue('<div data-node-id="blk-1" class="p"><div contenteditable="true">题面</div></div>');
        mocks.sqlQuery.mockResolvedValue([]);
        mocks.fetchSyncPost.mockImplementation(async (url: string, payload?: any) => {
            if (url === "/api/flashcard/listEntities") return { code: 0, data: { entities: [] } };
            if (url === "/api/flashcard/summarizeReviewSets") return { code: 0, data: { summaries: {} } };
            if (url === "/api/flashcard/getStatistics") return { code: 0, data: { overview: { currentCards: 1, reviewStates: {} }, dashboard: { pastDue: 1 } } };
            if (url === "/api/flashcard/queryCards") return { code: 0, data: { cards: [], total: 1 } };
            if (url === "/api/flashcard/startSession") {
                return {
                    code: 0,
                    data: {
                        session: { id: payload.sessionID },
                        sessionCards: [{ id: "sc-1", cardID: "card-1", sessionID: payload.sessionID, status: "queued" }],
                    },
                };
            }
            if (url === "/api/flashcard/getSessionQueue") {
                return {
                    code: 0,
                    data: {
                        cards: [{
                            card: { id: "card-1", sourceID: "blk-1" },
                            reviewState: { cardID: "card-1", state: "review", reps: 1, lapses: 0, due: Date.now() - 1000, stateRevisionID: "rev-1" },
                            sessionCard: { id: "sc-1", cardID: "card-1", sessionID: payload.sessionID, status: "queued" },
                            sourceBlockID: "blk-1",
                        }],
                    },
                };
            }
            if (url === "/api/flashcard/getRenderModel") {
                return {
                    code: 0,
                    data: {
                        card: { id: "card-1", sourceID: "blk-1" },
                        source: { sourceType: "basic" },
                        reviewState: { cardID: "card-1", state: "review", reps: 1, lapses: 0 },
                        references: [
                            { entityID: "blk-1", entityType: "block", role: "question", sort: 0 },
                            { entityID: "blk-1", entityType: "block", role: "answer", sort: 1 },
                        ],
                    },
                };
            }
            return { code: 0, data: {} };
        });
    });

    afterEach(() => {
        cleanup();
        resetReviewSessionCoordinatorForTests();
    });

    it("doc-micro active: main review shows blocked message, never calls startSession, and leaves micro session untouched", async () => {
        registerReviewSession("doc-micro", { scopeKey: "doc:doc-1", reviewedIDs: ["c1"], skippedIDs: [], remainingCards: ["c2"] });
        render(Review, { ctx: makeCtx(), initialScope: "all" });
        await waitFor(() => expect(screen.getByText(zh.docMicro.mainReviewBlocked)).toBeTruthy(), { timeout: 5000 });
        const calls = mocks.fetchSyncPost.mock.calls.map((c) => c[0]);
        expect(calls).not.toContain("/api/flashcard/startSession");
        expect(mocks.showMessage).toHaveBeenCalledWith(zh.docMicro.mainReviewBlocked, 3600, "info");
        // Micro session remains active; main review did not kill or refresh it.
        expect(getActiveReviewSession("doc-micro")).toMatchObject({ scopeKey: "doc:doc-1" });
        expect(getActiveReviewSession("main")).toBeNull();
    });

    it("native active: main review shows native blocked message, never calls startSession, leaves native session intact", async () => {
        registerReviewSession("native", { scopeKey: "native-1", sessionID: "native-1", reviewedIDs: [], skippedIDs: [] });
        render(Review, { ctx: makeCtx(), initialScope: "all" });
        await waitFor(() => expect(screen.getByText(zh.docMicro.nativeReviewBlocked)).toBeTruthy(), { timeout: 5000 });
        const calls = mocks.fetchSyncPost.mock.calls.map((c) => c[0]);
        expect(calls).not.toContain("/api/flashcard/startSession");
        expect(mocks.showMessage).toHaveBeenCalledWith(zh.docMicro.nativeReviewBlocked, 3600, "info");
        expect(getActiveReviewSession("native")).toMatchObject({ sessionID: "native-1" });
        expect(getActiveReviewSession("main")).toBeNull();
    });

    it("normal main review registers owner=main while active and releases on unmount", async () => {
        const { unmount } = render(Review, { ctx: makeCtx(), initialScope: "all" });
        await waitFor(() => expect(screen.getByTestId("review-card-content")).toBeTruthy(), { timeout: 8000 });
        await waitFor(() => expect(getActiveReviewSession("main")).not.toBeNull());
        expect(getActiveReviewSession("main")?.scopeKey).toBe("all");
        unmount();
        await waitFor(() => expect(getActiveReviewSession("main")).toBeNull());
    });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import {
    normalizeNativeAnswerRevealed,
    normalizeNativeRatingSubmitted,
    normalizeNativeSessionEnded,
    normalizeNativeSessionStarted,
    setupNativeReviewEvents,
} from "../src/core/native-review-events";
import {
    getActiveReviewSession,
    getOtherActiveReviewSession,
    registerReviewSession,
    resetReviewSessionCoordinatorForTests,
} from "../src/api/review-session-coordinator";
import { getBridgeSessionResult } from "../src/core/bridge-read-service";

function makePlugin() {
    const handlers = new Map<string, Function[]>();
    let dispose: Function | null = null;
    const plugin = {
        eventBus: {
            on: (name: string, fn: Function) => {
                handlers.set(name, [...(handlers.get(name) ?? []), fn]);
            },
            off: (name: string, fn: Function) => {
                handlers.set(name, (handlers.get(name) ?? []).filter((f) => f !== fn));
            },
        },
        disposerRegistry: { register: (fn: Function) => { dispose = fn; } },
    };
    const emit = (name: string, detail: unknown) => {
        for (const fn of handlers.get(name) ?? []) fn(new CustomEvent(name, { detail }));
    };
    return { plugin, handlers, emit, getDispose: () => dispose };
}

describe("T-P2-01 / T-NC-02 原生复习 4 事件互斥与统一会话结果", () => {
    afterEach(() => {
        resetReviewSessionCoordinatorForTests();
        vi.restoreAllMocks();
    });

    it("4 个补充事件宽容归一化，旧版/缺字段不崩溃", () => {
        expect(normalizeNativeSessionStarted(null)).toBeNull();
        expect(normalizeNativeSessionStarted({ session: { id: "s-1" }, reviewMode: "reinforcement", reviewSetID: "deck-1" }, 1000)).toEqual({
            sessionID: "s-1",
            reviewMode: "reinforcement",
            reviewSetID: "deck-1",
            ts: 1000,
        });
        expect(normalizeNativeSessionStarted({ sessionID: "s-2" }, 2000)).toMatchObject({ sessionID: "s-2", reviewMode: "normal", reviewSetID: "", ts: 2000 });

        expect(normalizeNativeAnswerRevealed({ sessionId: "s-1", card: { id: "c-1" } }, 3000)).toEqual({
            sessionID: "s-1",
            cardID: "c-1",
            ts: 3000,
        });
        expect(normalizeNativeAnswerRevealed({}, 3001)).toMatchObject({ sessionID: "", cardID: "", ts: 3001 });

        expect(normalizeNativeRatingSubmitted({ sessionID: "s-1", cardID: "c-1", rating: "good", eventID: "e-1", operationID: "op-1" }, 4000)).toEqual({
            sessionID: "s-1",
            cardID: "c-1",
            rating: 3,
            eventID: "e-1",
            operationID: "op-1",
            ts: 4000,
        });
        expect(normalizeNativeRatingSubmitted({ rating: 2 }, 4001)?.rating).toBe(2);
        expect(normalizeNativeRatingSubmitted({ rating: 9 }, 4002)?.rating).toBeNull();
        expect(normalizeNativeRatingSubmitted(null)).toBeNull();

        expect(normalizeNativeSessionEnded({ session: { id: "s-1" }, summary: { reviewed: 4, again: 1, hard: 1, good: 2, easy: 0, durationMs: 12000 } }, 5000)).toEqual({
            sessionID: "s-1",
            reviewed: 4,
            again: 1,
            hard: 1,
            good: 2,
            easy: 0,
            durationMs: 12000,
            ts: 5000,
        });
        expect(normalizeNativeSessionEnded({ sessionID: "s-2", reviewed: -1, durationMS: 900 }, 5001)).toMatchObject({
            sessionID: "s-2",
            reviewed: 0,
            durationMs: 900,
            ts: 5001,
        });
    });

    it("session-started 登记 native 互斥；rating-completed/ended 统一进台账并广播 session-ended", () => {
        const fake = makePlugin();
        const dispatchSpy = vi.spyOn(window, "dispatchEvent");
        const off = setupNativeReviewEvents(fake.plugin);
        try {
            expect(fake.handlers.get("flashcard-review-session-started")).toHaveLength(1);
            expect(fake.handlers.get("flashcard-review-answer-revealed")).toHaveLength(1);
            expect(fake.handlers.get("flashcard-review-rating-submitted")).toHaveLength(1);
            expect(fake.handlers.get("flashcard-review-session-ended")).toHaveLength(1);

            fake.emit("flashcard-review-session-started", { sessionID: "native-sess-1", reviewMode: "normal", reviewSetID: "deck-1", ts: 10_000 });
            expect(getActiveReviewSession("native")).toMatchObject({ scopeKey: "native-sess-1", sessionID: "native-sess-1" });
            expect(getOtherActiveReviewSession("main")?.owner).toBe("native");
            expect(getBridgeSessionResult("native-sess-1")).toMatchObject({ reviewed: 0, durationMs: 0 });

            fake.emit("flashcard-review-answer-revealed", { sessionID: "native-sess-1", cardID: "card-1" });
            fake.emit("flashcard-review-rating-submitted", { sessionID: "native-sess-1", cardID: "card-1", rating: "good" });
            fake.emit("flashcard-review-rating-completed", { sessionID: "native-sess-1", cardID: "card-1", rating: "good", eventID: "evt-1", ts: 11_000 });
            fake.emit("flashcard-review-rating-completed", { sessionID: "native-sess-1", cardID: "card-2", rating: 1, eventID: "evt-2", ts: 11_500 });
            expect(getBridgeSessionResult("native-sess-1")).toMatchObject({ reviewed: 2, again: 1, good: 1, durationMs: 1_500 });

            fake.emit("flashcard-review-session-ended", { sessionID: "native-sess-1", ts: 13_000 });
            expect(getActiveReviewSession("native")).toBeNull();
            expect(getOtherActiveReviewSession("main")).toBeNull();
            expect(getBridgeSessionResult("native-sess-1")).toMatchObject({ reviewed: 2, again: 1, good: 1, durationMs: 3_000 });
            const ended = dispatchSpy.mock.calls
                .map((call) => call[0] as CustomEvent)
                .find((ev) => ev?.type === "lv-cards:session-ended");
            expect(ended?.detail).toMatchObject({
                plugin: "lv-cards",
                v: 1,
                sessionID: "native-sess-1",
                reviewed: 2,
                again: 1,
                hard: 0,
                good: 1,
                easy: 0,
                durationMs: 3_000,
                source: "native",
            });
            off();
            expect(fake.handlers.get("flashcard-review-session-started")).toHaveLength(0);
        } finally {
            off();
            dispatchSpy.mockRestore();
        }
    });

    it("本插件 main/doc-micro 会话不被误判为 native，避免双计与自锁", () => {
        const fake = makePlugin();
        const off = setupNativeReviewEvents(fake.plugin);
        try {
            registerReviewSession("main", { scopeKey: "all", sessionID: "plugin-sess-1", reviewedIDs: [], skippedIDs: [] });
            fake.emit("flashcard-review-session-started", { sessionID: "plugin-sess-1", ts: 20_000 });
            expect(getActiveReviewSession("native")).toBeNull();
            fake.emit("flashcard-review-rating-completed", { sessionID: "plugin-sess-1", cardID: "card-1", rating: "easy", eventID: "evt-p1", ts: 21_000 });
            expect(getBridgeSessionResult("plugin-sess-1")).toBeNull();
            fake.emit("flashcard-review-session-ended", { sessionID: "plugin-sess-1", ts: 22_000 });
            expect(getActiveReviewSession("native")).toBeNull();
            expect(getBridgeSessionResult("plugin-sess-1")).toBeNull();
        } finally {
            off();
        }
    });

    it("session-ended 缺字段时回退 detail 汇总并清理 native 互斥；重复结束幂等", () => {
        const fake = makePlugin();
        const dispatchSpy = vi.spyOn(window, "dispatchEvent");
        const off = setupNativeReviewEvents(fake.plugin);
        try {
            fake.emit("flashcard-review-session-started", { sessionID: "native-sess-2", ts: 30_000 });
            fake.emit("flashcard-review-session-ended", {
                sessionID: "native-sess-2",
                summary: { reviewed: 3, again: 2, hard: 1, good: 0, easy: 0, durationMs: 2_500 },
                ts: 32_500,
            });
            expect(getActiveReviewSession("native")).toBeNull();
            const ended = dispatchSpy.mock.calls
                .map((call) => call[0] as CustomEvent)
                .filter((ev) => ev?.type === "lv-cards:session-ended");
            expect(ended).toHaveLength(1);
            expect(ended[0].detail).toMatchObject({ sessionID: "native-sess-2", reviewed: 3, again: 2, hard: 1, durationMs: 2_500, source: "native" });
            fake.emit("flashcard-review-session-ended", { sessionID: "native-sess-2", ts: 33_000 });
            expect(dispatchSpy.mock.calls.filter((call) => (call[0] as CustomEvent)?.type === "lv-cards:session-ended")).toHaveLength(1);
        } finally {
            off();
            dispatchSpy.mockRestore();
        }
    });

    it("review 评分入口 300ms 幂等锁与进度环样式、原生互斥提示文案均就位", async () => {
        const fs = await import("node:fs");
        const path = await import("node:path");
        const root = path.resolve(import.meta.dirname, "..");
        const review = fs.readFileSync(path.join(root, "src/ui/review.svelte"), "utf8");
        const bar = fs.readFileSync(path.join(root, "src/ui/review/ReviewRatingBar.svelte"), "utf8");
        const zh = JSON.parse(fs.readFileSync(path.join(root, "public/i18n/zh-CN.json"), "utf8"));
        const en = JSON.parse(fs.readFileSync(path.join(root, "public/i18n/en.json"), "utf8"));
        expect(review).toContain("rateLockUntil = Date.now() + 300");
        expect(review).toContain("rateLockKey === lockKey && rateLockShownAt === lockShownAt");
        expect(review).toContain("docMicro.nativeReviewBlocked");
        expect(review).toContain('otherSession?.owner === "native"');
        expect(review).toContain('otherSession?.owner === "doc-micro"');
        expect(bar).toContain('.lv-btn-rate[aria-busy="true"]::after');
        expect(bar).toContain("lv-rate-busy-spin");
        expect(zh.docMicro.nativeReviewBlocked).toBeTruthy();
        expect(en.docMicro.nativeReviewBlocked).toBeTruthy();
        expect(zh.docMicro.nativeActiveTitle).toBeTruthy();
        expect(en.docMicro.nativeActiveTitle).toBeTruthy();
    });
});

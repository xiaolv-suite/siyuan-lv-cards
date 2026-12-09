import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    clearDocReviewIntent,
    consumeDocReviewIntent,
    requestDocReview,
} from "../src/core/doc-review-intent";

describe("doc-review-intent：懒加载复习页的待处理温故意图", () => {
    beforeEach(() => {
        clearDocReviewIntent();
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
    });

    afterEach(() => {
        clearDocReviewIntent();
        vi.useRealTimers();
    });

    it("消费一次后清空，避免重复加载", () => {
        requestDocReview("doc-1");
        expect(consumeDocReviewIntent()).toEqual(expect.objectContaining({ docId: "doc-1" }));
        expect(consumeDocReviewIntent()).toBeNull();
    });

    it("支持只打开温故而不指定 docId", () => {
        requestDocReview();
        const intent = consumeDocReviewIntent();
        expect(intent?.docId).toBeUndefined();
    });

    it("超过 30 秒的旧意图不再生效", () => {
        requestDocReview("doc-old");
        expect(consumeDocReviewIntent(Date.now() + 30_001)).toBeNull();
    });
});
